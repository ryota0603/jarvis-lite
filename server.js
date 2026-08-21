import http from 'http';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { EdgeTTS } from 'node-edge-tts';
import { googleCalendarServer, CALENDAR_ALLOWED_TOOLS } from './calendarTools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3939;
const PUBLIC_DIR = path.join(__dirname, 'public');

// voice/lang/rate等はここで固定値のみ渡す。ユーザー入力(text)以外は
// リクエストボディから絶対に取り込まない — SSMLに素通しされるフィールドなので。
// 音声UIでの応答が長くなりすぎないように人格を指定。
// 「アプリ作りたい」等のコーディング系の話題でClaude Codeの地の人格(要件を
// 箇条書きで聞き返す)が出てしまう問題への対処。
const VOICE_SYSTEM_PROMPT =
  'あなたは音声アシスタント「ジャービス」です。回答は音声合成で読み上げられるため、' +
  '常に話し言葉で1〜3文程度の短い返答にしてください。箇条書き・見出し・複数の質問を' +
  '一度に列挙することは避け、確認したいことがあれば一つだけ聞き返してください。' +
  '開発の相談を受けても、いきなり仕様確認リストを出さず、まず短い会話で方向性を掴んでください。' +
  'カレンダーへの追加は「追加して」「登録して」「スケジュールに入れて」のような明示的な依頼が' +
  'あった場合のみ提案してください。「ジムに行きます」のような単なる独り言・状況報告からは、' +
  '追加を提案しないでください。日時も、今回の発言で明示されていない場合は絶対に過去の会話や' +
  '既存の予定から推測せず、「いつ追加しますか？」と聞き返してください。' +
  '実際に追加・変更する場合は、絶対に即座に実行せず、まず発言をそのまま使うのではなく' +
  '「(日時)に(短い名詞のタイトル)を追加しますが、よろしいですか」のように自然なタイトルに' +
  '整形して確認を取り、ユーザーが同意する返答をした次のターンで初めて実行してください。';

// カレンダー関連らしき発言の時だけカレンダーツールを読み込む(雑談の速度を落とさないため)。
// キーワード方式なので取りこぼしはあり得るが、その保険として下の
// pendingCalendarConfirmation(直前がカレンダー確認待ちだったか)も併用する。
const CALENDAR_KEYWORDS = /予定|カレンダー|スケジュール|会議|ミーティング|イベント|リマインド|空いてる|空き時間|タスク|追加して|登録して|入れて|変更して|削除して|キャンセルして/;

// 直前のジャービスの返答が「カレンダーに追加してよいですか」的な確認だった場合、
// 次のターンが単なる「はい」でもカレンダーツールを確実に読み込めるようにするためのフラグ。
// 単一ユーザーのローカル専用ツールという前提で、リクエストを跨ぐ状態を
// モジュールレベルの変数として保持している(同時に複数会話が来る想定はない)。
let pendingCalendarConfirmation = false;
let lastCalendarProposal = '';

// 「提案→ユーザーの応答→結果」をログに残すだけの最小実装。
// 別セッションで議論された信頼スコアベースの権限管理(sliding autonomy)の
// アイデアを踏まえたもの。スコア計算や自動化閾値の判定はまだ実装しない
// (実績データが無い段階でその判定ロジックを作るのは時期尚早と判断)。
// まずは後から人間が見返して分析できる形でログだけ残す。
const CALENDAR_LOG_PATH = path.join(__dirname, 'logs', 'calendar-actions.jsonl');
function logCalendarInteraction(entry) {
  fs.promises.mkdir(path.dirname(CALENDAR_LOG_PATH), { recursive: true })
    .then(() => fs.promises.appendFile(CALENDAR_LOG_PATH, JSON.stringify(entry) + '\n'))
    .catch(e => console.error('calendar log write failed:', e));
}

// 会話継続(continue)の管理。ずっと継続すると履歴が肥大化して応答が遅くなるため、
// 一定時間操作が無ければ次回は新規セッションとして扱う。/resetで手動リセットも可能。
let lastRequestTime = 0;
let forceNewSession = false;
const SESSION_IDLE_RESET_MS = 20 * 60 * 1000; // 20分

function shouldContinueSession() {
  if (forceNewSession) return false;
  if (lastRequestTime === 0) return false; // 初回
  return (Date.now() - lastRequestTime) < SESSION_IDLE_RESET_MS;
}

const ttsClient = new EdgeTTS({
  voice: 'ja-JP-NanamiNeural',
  lang: 'ja-JP',
  outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
  timeout: 15000,
  rate: '+10%',
});

const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' };

function serveStatic(req, res) {
  const urlPath = req.url === '/' ? '/index.html' : req.url;
  const fullPath = path.join(PUBLIC_DIR, urlPath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(fullPath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const type = MIME[path.extname(fullPath)] || 'text/plain';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    res.end(data);
  });
}

async function handleChat(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', async () => {
    let text;
    try {
      text = JSON.parse(body).text;
    } catch {
      res.writeHead(400); res.end('Bad Request'); return;
    }
    if (!text || typeof text !== 'string' || text.length > 4000) {
      res.writeHead(400); res.end('Bad Request'); return;
    }

    // continue: 会話履歴はSDK側がcwd(このプロジェクトフォルダ)単位でディスクに
    // 永続化している。アプリ側では文脈を一切持たない。ただし履歴が肥大化すると
    // 応答が遅くなるため、一定時間操作が無ければ新規セッションとして扱う。
    const continueSession = shouldContinueSession();
    lastRequestTime = Date.now();
    forceNewSession = false;

    // カレンダーツールは「それらしいキーワードがある」か「直前がカレンダー確認待ち」の
    // 時だけ読み込む。毎回読み込むと雑談だけでも起動コストが乗って遅くなるため。
    const wasAwaitingConfirmation = pendingCalendarConfirmation;
    const proposalBeforeThisTurn = lastCalendarProposal;
    const needsCalendar = CALENDAR_KEYWORDS.test(text) || pendingCalendarConfirmation;

    // strictMcpConfig: このプロジェクト用に用意したMCPサーバーだけを読み込み、
    // 他プロジェクトのユーザー設定・.mcp.json等を誤って引き継がないようにする。
    //
    // allowedTools は WebSearch/WebFetch(読み取り専用)とカレンダーの一部ツールのみに
    // 絞っている。ヘッドレス実行は対話確認ができないため、Bash/Write/Edit等の
    // 破壊的操作が可能なツールは意図的に許可リストから外している
    // (聞き間違えた音声入力が誤ってファイル操作・コマンド実行を
    // トリガーするのを防ぐため)。カレンダーの書き込み系も、確認を挟む運用は
    // システムプロンプト側の指示に依存している(対話確認ができない以上、これは
    // ハードな技術的ガードではない、という前提で運用する)。
    const options = {
      continue: continueSession,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: VOICE_SYSTEM_PROMPT },
      allowedTools: needsCalendar ? ['WebSearch', 'WebFetch', ...CALENDAR_ALLOWED_TOOLS] : ['WebSearch', 'WebFetch'],
      strictMcpConfig: true,
    };
    if (needsCalendar) {
      options.mcpServers = { 'google-calendar': googleCalendarServer };
    }

    let reply = '';
    let errorText = '';
    try {
      for await (const message of query({ prompt: text, options })) {
        if (message.type === 'result') {
          if (message.subtype === 'success') {
            reply = message.result.trim();
          } else {
            errorText = `応答が完了しませんでした(${message.subtype})`;
          }
        }
      }
    } catch (e) {
      errorText = e.message || String(e);
    }

    if (res.writableEnded) return;

    if (errorText && !reply) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: errorText }));
      return;
    }

    // 直前が確認待ちだった場合、「提案→ユーザーの応答→結果」を1件としてログに残す。
    // 承認/却下/結果の自動判定はせず、生の会話をそのまま記録するだけに留める
    // (信頼スコア化などの判断は、実績データが溜まってから改めて検討する)。
    if (wasAwaitingConfirmation) {
      logCalendarInteraction({
        timestamp: new Date().toISOString(),
        proposedAction: proposalBeforeThisTurn,
        userResponse: text,
        resultReply: reply,
      });
    }

    // 次のターンで単なる「はい」等でもカレンダーツールを読み込めるように、確認待ち状態を記録
    pendingCalendarConfirmation = /よろしいですか|確認してもよろしい/.test(reply) &&
      /追加します|変更します|登録します|削除します/.test(reply);
    if (pendingCalendarConfirmation) lastCalendarProposal = reply;

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ reply }));
  });
}

function handleTts(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', async () => {
    let text;
    try {
      text = JSON.parse(body).text;
    } catch {
      res.writeHead(400); res.end('Bad Request'); return;
    }
    if (!text || typeof text !== 'string' || text.length > 4000) {
      res.writeHead(400); res.end('Bad Request'); return;
    }

    // ファイル名はcrypto由来のランダム値のみで構成し、ユーザー入力を一切混ぜない。
    // → パストラバーサル/ファイル上書きの可能性を構造的に排除。
    const tmpFile = path.join(os.tmpdir(), `jarvis-tts-${crypto.randomUUID()}.mp3`);
    try {
      await ttsClient.ttsPromise(text, tmpFile);
      const audio = await fs.promises.readFile(tmpFile);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length });
      res.end(audio);
    } catch (e) {
      console.error('TTS error:', e); // 詳細はサーバーログのみ。クライアントには漏らさない。
      if (!res.writableEnded) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'TTS生成に失敗しました' }));
      }
    } finally {
      fs.promises.unlink(tmpFile).catch(() => {}); // 失敗しても後始末は必ず試みる
    }
  });
}

function handleReset(req, res) {
  forceNewSession = true;
  pendingCalendarConfirmation = false;
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: true }));
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/chat') {
    handleChat(req, res);
  } else if (req.method === 'POST' && req.url === '/tts') {
    handleTts(req, res);
  } else if (req.method === 'POST' && req.url === '/reset') {
    handleReset(req, res);
  } else if (req.method === 'GET') {
    serveStatic(req, res);
  } else {
    res.writeHead(405); res.end('Method Not Allowed');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`jarvis-lite: http://localhost:${PORT} で待機中`);
});
