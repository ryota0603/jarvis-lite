import { google } from 'googleapis';
import { readFile, writeFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CREDENTIALS_PATH = path.join(__dirname, 'secrets', 'gcp-oauth.keys.json');
const TOKEN_PATH = path.join(__dirname, 'secrets', 'calendar-token.json');

let cachedClient = null;

// google.auth.OAuth2は期限切れのaccess_tokenをrefresh_tokenで自動更新するが、
// ディスクへの永続化は自分でやる必要がある。'tokens'イベントで更新分を書き戻す。
async function persistTokens(existingTokens, newTokens) {
  const merged = { ...existingTokens, ...newTokens };
  await writeFile(TOKEN_PATH, JSON.stringify({ normal: merged }, null, 2), 'utf-8').catch(
    (e) => console.error('token persist failed:', e)
  );
}

export async function getCalendarClient() {
  if (cachedClient) return cachedClient;

  const credentials = JSON.parse(await readFile(CREDENTIALS_PATH, 'utf-8'));
  const { client_id, client_secret, redirect_uris } = credentials.installed;
  const oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);

  // @cocal/google-calendar-mcpのauthコマンドが書き出したトークン形式(normalキー配下)をそのまま再利用
  const tokenFile = JSON.parse(await readFile(TOKEN_PATH, 'utf-8'));
  const tokens = tokenFile.normal;
  oAuth2Client.setCredentials(tokens);

  oAuth2Client.on('tokens', (newTokens) => {
    persistTokens(tokens, newTokens);
  });

  cachedClient = google.calendar({ version: 'v3', auth: oAuth2Client });
  return cachedClient;
}
