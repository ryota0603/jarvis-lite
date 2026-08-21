# jarvis-lite: 音声アシスタント プロトタイプの設計メモ

作業場所: `C:\Users\ryota\projects\jarvis-lite`(2026-08-10時点、Gitリポジトリ化前)
関連: 別セッションで進行中の本実装(ジャービス)への設計アイデアの取り込み用

## 目的とスコープ
「JARVIS的な音声アシスタント」を、追加課金ゼロ・最小構成で成立させるための技術検証プロトタイプ。本実装への移植を前提に、Phase 0として組んだもの。

## 全体構成
```
ブラウザ(Web Speech API: STT+読み上げ再生)
   ↕ HTTP (localhost, Node.js標準httpのみ、フレームワーク無し)
server.js
   ↕ child_process.spawn (shell:false, 配列引数)
claude.exe -p "<text>" --output-format text   ← 頭脳。既存のClaude Codeサブスクリプションをそのまま使用、追加API課金なし
   ↕ --mcp-config (条件付き)
Google Calendar MCP (@cocal/google-calendar-mcp, npx経由)
   ↕
node-edge-tts (Microsoft Edgeの内部TTSサービスを直接叩く、OSの音声インストール状況に非依存)
```

## 主要な設計判断とその理由

### 1. 頭脳は自作LLM呼び出しではなく `claude.exe` をヘッドレス起動
- `child_process.spawn(CLAUDE_EXE, args, { shell: false })` で配列引数のまま渡し、シェルインジェクションのリスクを構造的に排除(音声由来のテキストが引数に入るため)。
- `@anthropic-ai/claude-code` のnpmパッケージは `bin/claude.exe` という**ネイティブexe**を同梱しており、.cmdラッパーのシェル経由呼び出しを避けられる。

### 2. 会話の状態management: CLI側に持たせる vs アプリ側で持つ
- `-c/--continue` でclaude.exe自身にcwd単位の会話履歴をディスク永続化させる方式を採用(アプリ側は文脈を一切保持しない)。
- **トレードオフとして判明した問題**: 履歴が肥大化するとターンごとの応答が遅くなる(実測: 会話が伸びるにつれ6秒→35秒まで悪化)。
- **対策**: 20分アイドルで次回は`-c`を外して新規セッション化(`shouldContinueSession()`)。手動リセットの`/reset`エンドポイント+UIボタンも用意。
- Claude Code自身のauto-memory機能(`~/.claude/projects/<cwd-encoded>/memory/`)は会話履歴と別にファイルへ永続化されるため、履歴をリセットしても重要な事実は残る。

### 3. 音声UI向けの人格を `--append-system-prompt` で注入
- 素のclaude.exeは「コーディングエージェント」の人格が強く、「アプリ作りたい」のような発言に対して5項目の仕様確認リストを返すなど、音声には不向きな長い応答をしがちだった。
- 短文回答・単一質問での聞き返し・カレンダー追加前の復唱確認をシステムプロンプトで明示。

### 4. ツール許可は最小権限(ヘッドレスモードは対話承認ができないため)
- `--allowedTools` に含めたのは `WebSearch`, `WebFetch`, カレンダーの一部ツールのみ。
- **`delete-event`は意図的に除外**。音声誤認識で予定が消えるのが一番被害の大きい失敗モードのため。
- `Bash`/`Write`/`Edit`等の破壊的ツールも同様の理由で完全に除外。
- カレンダー書き込みは「確認してから実行」をシステムプロンプトで指示しているが、これは**ハードな技術的ガードではない**(ヘッドレスモードにOSレベルの強制確認機構がないため、LLMが指示に従う前提の運用)という限界は要認識。

### 5. カレンダーMCPは条件付きロード(レイテンシ対策)
- `--mcp-config`を毎回付けると、雑談ですらMCPサーバー起動コスト(npx経由で6〜8秒以上)を払うことが実測で判明。
- カレンダー関連キーワード(正規表現)を含む発言、または直前のジャービスの返答が「カレンダー追加の確認待ち」だった場合のみMCPを読み込むよう分岐。
- 後者の「確認待ち状態の引き継ぎ」フラグが無いと、「はい」とだけ答えた時にMCPが読み込まれず確認フローが機能しない、という罠があった。
- **未解決**: カレンダーが絡むターン自体の起動コストはまだ高い(実測20〜44秒)。根本対策には「ターンごとにclaude.exeを起動し直す」設計自体の見直し(常駐プロセス化 / Claude Agent SDKへの移行)が必要で、これは本実装側でより本腰を入れて検討する価値がある。

### 6. Googleカレンダー連携の認証
- OAuth「デスクトップアプリ」タイプのクライアントIDを使用(Webアプリタイプだとリダイレクト設定で詰まる)。
- 認証情報・トークンは`secrets/`配下に隔離し`.gitignore`で保護。
- `npx @cocal/google-calendar-mcp auth` による一回限りの対話認証で事前にトークンを取得しておき、ヘッドレス実行時は保存済みトークンを使う設計。

### 7. TTSはOS音声ではなくMicrosoft Edgeの内部サービスを直接利用
- Windows標準の音声合成は既定でレガシー品質(Ayumi/Haruka/Ichiro/Sayaka)のみで、高品質な「Natural」音声は別途Windows Update経由のダウンロードが必要かつ本環境では失敗した。
- `node-edge-tts`(OSS)がMicrosoft EdgeのReadAloud機能と同じ内部エンドポイントを叩く実装のため、OS側の音声インストール状況に一切依存せず、無料でNatural品質(`ja-JP-NanamiNeural`)の音声を得られる。
- ライブラリのソースを読み、SSMLインジェクション対策(`escapeXml`)がされていることを確認済み。
- 一時ファイルはcrypto由来のランダム名のみで構成しパストラバーサル対策、`try/finally`で確実に後始末。

## 検討中のアイデア: 権限管理を信頼スコアベースに拡張する(別セッション由来)

**出典**: 別セッション(JARVIS全体構想の検討)で議論した設計。詳細は `C:\Users\ryota\OneDrive\JARVIS\01_decisions\0001-sliding-autonomy-trust-model.md`(なぜこの方式にしたか)と `C:\Users\ryota\OneDrive\JARVIS\02_design\sliding-autonomy-trust-model.md`(計算式・ログスキーマ・セーフガードの詳細)を参照。**アイデア段階、本実装での採用可否は未決定。**

- 現状(上記4.)の `--allowedTools` は静的な許可/拒否リスト。`delete-event`は無条件除外、カレンダー書き込みの「確認してから実行」もシステムプロンプト任せでハードな技術的保証がない、という限界がある。
- 別セッションでの提案: 静的リストの代わりに、タスクカテゴリごとに**信頼スコア**を持たせ、「提案→人間の承認/却下/修正→実行後の結果」の履歴から動的に確認要否を切り替える(sliding autonomy)。承認されたかより「結果が良かったか」を信頼の主根拠にする設計。
- jarvis-liteへの適用イメージ:
  - カテゴリ例: `calendar.read`(低リスク→早期に自動化候補)/ `calendar.write`(中リスク)/ `calendar.delete`(高リスク)
  - `reversibility`(取り消せるか)と`blast_radius`(影響範囲)が低いカテゴリほど、信頼スコアが低くても自動実行の閾値に届きやすくする設計。`calendar.delete`のような不可逆・被害大きめのカテゴリは、スコアに関わらず常時確認必須にするハードセーフガードを設ける想定(現状の「delete-event除外」という運用と方向性は一致する)。
  - 着手には、現状の確認フロー(音声での復唱確認)に承認/却下/結果のログを残す仕組みを足すだけで最小実装できそう。
- **注意点**: ヘッドレスモードにOSレベルの強制確認機構がないという現状の限界(上記4.)は、この方式に変えても解消しない。「LLMが指示に従う前提」という土台は変わらないため、この限界がある以上、不可逆操作は信頼スコアに関係なく確認必須にするハードセーフガードの設計がむしろ重要度を増す。

### jarvis-lite側での判断(2026-08-10)
信頼スコア方式そのものの採用は**見送り**。理由:
1. 上記の「注意点」の通り根本の脆弱性(ヘッドレスモードは対話確認不可)を解決しない
2. スコアを機能させるための実績データがまだ無い(実運用がまだ数十ターン程度)
3. 「結果が良かったか」を自動判定する具体的な方法が未定義のまま導入すると、弱いシグナルでスコアが動く恐れがある

代わりに、この提案の**「最小実装できそう」という部分だけ**を採用した: スコア計算やsliding autonomyのロジックは作らず、`logs/calendar-actions.jsonl`に「提案内容→ユーザーの応答→結果」を1件ずつ記録する仕組みだけ実装(`server.js`の`logCalendarInteraction()`)。承認/却下/結果の自動分類はせず、生ログを人間が後から見返せる形で残すだけに留めている。実績が溜まって本当に確認の煩わしさが問題になったら、このログを元に信頼スコア方式を再検討する。

## レイテンシ改善の試み(2026-08-21): CLI spawn → Claude Agent SDK移行

### 背景
実運用でカレンダー連携ターンが20〜44秒かかる問題が発覚。原因は2つ:
1. `claude.exe -p`をターンごとに毎回spawnし直している(エンジン再起動コスト)
2. `--mcp-config`でGoogleカレンダーMCPをnpx経由の外部プロセスとして毎回起動していた(MCPサーバー起動コスト、単体で6〜14秒)

### 検討した選択肢
- **A. インプロセス化**: 外部MCPサーバー(npx)をやめ、`googleapis`を直接叩く自作ツールをClaude Agent SDKの「SDK MCP server」として登録。CLIのspawnも、同SDKの`query()`関数呼び出しに置き換え。Node.js/TypeScriptのまま、新しいランタイムは持ち込まない
- **B. Python常駐化**: Python版SDKの`ClaudeSDKClient`(真の持続接続クライアントオブジェクト)でエンジン自体を常駐化。TypeScript版にはこれに相当するAPIが無いことを公式ドキュメントで確認済み(`query()`は結局セッションを都度continueする形で、CLIのspawnと構造的に近い)
- 却下: `claude.exe --bare`によるCLI側の軽量化 → OAuthログインが使えずAPIキー課金必須になるため、「追加課金ゼロ」の前提と矛盾し却下

**方針決定**: まずAを実装し、それでも不足ならBを検討する、という段階的な進め方で合意(2026-08-10〜11のやり取り)。

### Aの実装内容
- `googleAuth.js`: 既存のOAuthトークン(`secrets/calendar-token.json`)を`googleapis`のOAuth2Clientで再利用する認証ヘルパー
- `calendarTools.js`: `list-calendars`/`list-events`/`search-events`/`get-freebusy`/`create-event`/`update-event`/`respond-to-event`を`tool()`+`createSdkMcpServer()`でインプロセス実装(delete系は前回同様、意図的に未実装)
- `server.js`: `child_process.spawn`を`@anthropic-ai/claude-agent-sdk`の`query()`に全面置き換え。`--append-system-prompt`→`systemPrompt:{type:'preset',preset:'claude_code',append:...}`、`-c`→`continue: boolean`、`--strict-mcp-config`→`strictMcpConfig: true`に対応するオプションで移植。プロジェクト全体をESM化(`"type":"module"`)
- 会話継続の20分アイドルリセット、`/reset`、カレンダー確認待ちの引き継ぎ(`pendingCalendarConfirmation`)、承認ログ(`logs/calendar-actions.jsonl`)は全てそのまま移植済み

### 測定結果と結論
| ケース | 旧方式(CLI spawn) | 新方式(Agent SDK) |
|---|---|---|
| 雑談(カレンダー無し) | 6〜13秒 | 15〜23秒(**改善せず、むしろ悪化した回もあり**) |
| カレンダー関連 | 20〜44秒 | 14〜15秒(**大幅改善**) |

**狙い通りだった点**: 「カレンダーだけ極端に遅い」という不公平さは解消。カレンダー関連ターンと雑談ターンの所要時間がほぼ同じになった(=MCPサーバーの起動コストは実際に消えた)。

**未解決の点**: 雑談自体の所要時間は改善しなかった。TypeScript版`query()`はPython版`ClaudeSDKClient`のような真の持続接続を提供しておらず、ターンごとにエンジンを再起動するコスト(CLIのspawnとほぼ同質)がそのまま残っている、またはSDK自体のオーバーヘッドが上乗せされている可能性がある。

**次の一手(未着手・別セッションでの検討を歓迎)**:
- B(Python + `ClaudeSDKClient`常駐化)を本格的に検討するタイミングに来ている可能性がある。ただしNode.js単一ランタイムを崩す大きな決断であることは変わらず
- 代替案: 「単純な受け答えはAIを呼ばずに固定ロジックで即答するルーター層」を前段に置く案(Phase 3のモデル階層化の前倒し)。AI呼び出し自体を速くするのではなく、呼び出す頻度を減らす方向のアプローチで、Bと排反ではなく併用可能

## 未着手・今後の検討事項
- ウェイクワード/常時待機化(今はプッシュトゥトークのみ)
- 自発発話(常時待機とMCP拡充が前提になるため後回し)
- 複数モデルの階層化(Haiku高速判定 + Sonnet/Opus実行、など)
- **雑談自体のレイテンシ改善(未解決、上記参照)**
- カレンダーMCPの起動コスト削減(常駐プロセス化)
- 削除系操作を許可する場合の追加確認フロー設計
