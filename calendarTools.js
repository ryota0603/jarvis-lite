import { z } from 'zod';
import { tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { getCalendarClient } from './googleAuth.js';

const TIMEZONE = 'Asia/Tokyo';

function errorResult(prefix, e) {
  return { content: [{ type: 'text', text: `${prefix}: ${e.message || String(e)}` }], isError: true };
}

function summarizeEvent(ev) {
  const start = ev.start?.dateTime || ev.start?.date;
  const end = ev.end?.dateTime || ev.end?.date;
  return `${ev.id} | ${ev.summary || '(無題)'} | ${start} 〜 ${end}`;
}

const listCalendars = tool(
  'list-calendars',
  'カレンダーの一覧を取得する',
  {},
  async () => {
    try {
      const calendar = await getCalendarClient();
      const res = await calendar.calendarList.list();
      const lines = (res.data.items || []).map((c) => `${c.id} | ${c.summary}`);
      return { content: [{ type: 'text', text: lines.join('\n') || 'カレンダーが見つかりませんでした' }] };
    } catch (e) {
      return errorResult('カレンダー一覧の取得に失敗', e);
    }
  },
  { annotations: { readOnlyHint: true } }
);

const listEvents = tool(
  'list-events',
  '指定期間の予定一覧を取得する',
  {
    timeMin: z.string().describe('ISO 8601形式の開始日時(例: 2026-08-14T00:00:00+09:00)'),
    timeMax: z.string().describe('ISO 8601形式の終了日時'),
    maxResults: z.number().int().min(1).max(50).default(20),
  },
  async ({ timeMin, timeMax, maxResults }) => {
    try {
      const calendar = await getCalendarClient();
      const res = await calendar.events.list({
        calendarId: 'primary',
        timeMin,
        timeMax,
        maxResults,
        singleEvents: true,
        orderBy: 'startTime',
      });
      const lines = (res.data.items || []).map(summarizeEvent);
      return { content: [{ type: 'text', text: lines.join('\n') || '予定はありませんでした' }] };
    } catch (e) {
      return errorResult('予定一覧の取得に失敗', e);
    }
  },
  { annotations: { readOnlyHint: true } }
);

const searchEvents = tool(
  'search-events',
  'キーワードで予定を検索する',
  {
    query: z.string().describe('検索キーワード'),
    timeMin: z.string().optional().describe('ISO 8601形式、検索範囲の開始(省略可)'),
    timeMax: z.string().optional().describe('ISO 8601形式、検索範囲の終了(省略可)'),
  },
  async ({ query, timeMin, timeMax }) => {
    try {
      const calendar = await getCalendarClient();
      const res = await calendar.events.list({
        calendarId: 'primary',
        q: query,
        timeMin,
        timeMax,
        singleEvents: true,
        orderBy: 'startTime',
      });
      const lines = (res.data.items || []).map(summarizeEvent);
      return { content: [{ type: 'text', text: lines.join('\n') || '該当する予定はありませんでした' }] };
    } catch (e) {
      return errorResult('予定の検索に失敗', e);
    }
  },
  { annotations: { readOnlyHint: true } }
);

const getFreeBusy = tool(
  'get-freebusy',
  '指定期間の空き時間・埋まっている時間を確認する',
  {
    timeMin: z.string().describe('ISO 8601形式の開始日時'),
    timeMax: z.string().describe('ISO 8601形式の終了日時'),
  },
  async ({ timeMin, timeMax }) => {
    try {
      const calendar = await getCalendarClient();
      const res = await calendar.freebusy.query({
        requestBody: { timeMin, timeMax, items: [{ id: 'primary' }] },
      });
      const busy = res.data.calendars?.primary?.busy || [];
      const text = busy.length
        ? busy.map((b) => `${b.start} 〜 ${b.end}`).join('\n')
        : 'その期間は空いています';
      return { content: [{ type: 'text', text }] };
    } catch (e) {
      return errorResult('空き時間の確認に失敗', e);
    }
  },
  { annotations: { readOnlyHint: true } }
);

const createEvent = tool(
  'create-event',
  '新しい予定を作成する。実行前に必ずユーザーへ内容を確認してから呼び出すこと',
  {
    summary: z.string().describe('予定のタイトル(短い名詞句で)'),
    startDateTime: z.string().describe(`ISO 8601形式(タイムゾーンなし可、${TIMEZONE}として解釈される)例: 2026-08-14T11:00:00`),
    endDateTime: z.string().describe('ISO 8601形式の終了日時'),
    description: z.string().optional(),
  },
  async ({ summary, startDateTime, endDateTime, description }) => {
    try {
      const calendar = await getCalendarClient();
      const res = await calendar.events.insert({
        calendarId: 'primary',
        requestBody: {
          summary,
          description,
          start: { dateTime: startDateTime, timeZone: TIMEZONE },
          end: { dateTime: endDateTime, timeZone: TIMEZONE },
        },
      });
      return { content: [{ type: 'text', text: `作成しました: ${summarizeEvent(res.data)}` }] };
    } catch (e) {
      return errorResult('予定の作成に失敗', e);
    }
  },
  { annotations: { readOnlyHint: false, destructiveHint: false } }
);

const updateEvent = tool(
  'update-event',
  '既存の予定を変更する。対象のeventIdはlist-eventsかsearch-eventsで先に調べること。実行前に必ずユーザーへ内容を確認してから呼び出すこと',
  {
    eventId: z.string(),
    summary: z.string().optional(),
    startDateTime: z.string().optional().describe(`ISO 8601形式(${TIMEZONE})`),
    endDateTime: z.string().optional(),
  },
  async ({ eventId, summary, startDateTime, endDateTime }) => {
    try {
      const calendar = await getCalendarClient();
      const requestBody = {};
      if (summary) requestBody.summary = summary;
      if (startDateTime) requestBody.start = { dateTime: startDateTime, timeZone: TIMEZONE };
      if (endDateTime) requestBody.end = { dateTime: endDateTime, timeZone: TIMEZONE };
      const res = await calendar.events.patch({ calendarId: 'primary', eventId, requestBody });
      return { content: [{ type: 'text', text: `変更しました: ${summarizeEvent(res.data)}` }] };
    } catch (e) {
      return errorResult('予定の変更に失敗', e);
    }
  },
  { annotations: { readOnlyHint: false, destructiveHint: false } }
);

const respondToEvent = tool(
  'respond-to-event',
  '他人から招待された予定への出欠を返答する。実行前に必ずユーザーへ内容を確認してから呼び出すこと',
  {
    eventId: z.string(),
    response: z.enum(['accepted', 'declined', 'tentative']),
  },
  async ({ eventId, response }) => {
    try {
      const calendar = await getCalendarClient();
      const ev = await calendar.events.get({ calendarId: 'primary', eventId });
      const attendees = (ev.data.attendees || []).map((a) =>
        a.self ? { ...a, responseStatus: response } : a
      );
      const res = await calendar.events.patch({
        calendarId: 'primary',
        eventId,
        requestBody: { attendees },
      });
      return { content: [{ type: 'text', text: `返答しました(${response}): ${summarizeEvent(res.data)}` }] };
    } catch (e) {
      return errorResult('出欠の返答に失敗', e);
    }
  },
  { annotations: { readOnlyHint: false, destructiveHint: false } }
);

// delete系のツールは意図的に定義していない。
// 音声の誤認識で予定が消えるのが一番被害の大きい失敗モードのため
// (server.jsの安全設計に関するコメントと同じ方針)。
export const googleCalendarServer = createSdkMcpServer({
  name: 'google-calendar',
  version: '1.0.0',
  tools: [listCalendars, listEvents, searchEvents, getFreeBusy, createEvent, updateEvent, respondToEvent],
});

export const CALENDAR_ALLOWED_TOOLS = [
  'mcp__google-calendar__list-calendars',
  'mcp__google-calendar__list-events',
  'mcp__google-calendar__search-events',
  'mcp__google-calendar__get-freebusy',
  'mcp__google-calendar__create-event',
  'mcp__google-calendar__update-event',
  'mcp__google-calendar__respond-to-event',
];
