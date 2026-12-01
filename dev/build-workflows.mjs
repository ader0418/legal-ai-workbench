#!/usr/bin/env node
/**
 * 產生 n8n/*.json 工作流檔案。
 * 把 Code 節點的程式碼寫在這裡比較好維護；執行 `node dev/build-workflows.mjs` 重新輸出。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'n8n');

const ANTHROPIC_VERSION = '2026-10-21';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/* ------------------------------------------------------------------ 共用節點 */
const uid = (() => {
  let i = 0;
  return (p) => `${p}-${String(++i).padStart(4, '0')}`;
})();

function webhookNode(pathName) {
  return {
    parameters: {
      httpMethod: 'POST',
      path: pathName,
      responseMode: 'responseNode',
      options: {
        allowedOrigins: '*',
      },
    },
    id: uid('webhook'),
    name: 'Webhook',
    type: 'n8n-nodes-base.webhook',
    typeVersion: 2,
    position: [0, 0],
    webhookId: uid('wh'),
    notes:
      '把「Allowed Origins (CORS)」改成你的 GitHub Pages 網址（例如 https://你的帳號.github.io），避免其他網站呼叫。',
  };
}

function setNode(assignments) {
  return {
    parameters: {
      assignments: {
        assignments: assignments.map((a) => ({ id: uid('asg'), name: a.name, value: a.value, type: a.type })),
      },
      includeOtherFields: true,
      options: {},
    },
    id: uid('set'),
    name: '設定',
    type: 'n8n-nodes-base.set',
    typeVersion: 3.4,
    position: [240, 0],
    notes: '請在這裡修改 accessToken（存取密碼）、模型等參數。',
  };
}

function codeNode(name, code, x) {
  return {
    parameters: { jsCode: code },
    id: uid('code'),
    name,
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: [x, 0],
  };
}

function ifNode(x) {
  return {
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
        conditions: [
          {
            id: uid('cond'),
            leftValue: '={{ $json.ok === true && !!$json.request }}',
            rightValue: '',
            operator: { type: 'boolean', operation: 'true', singleValue: true },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
    id: uid('if'),
    name: '需要呼叫 Claude？',
    type: 'n8n-nodes-base.if',
    typeVersion: 2.2,
    position: [x, 0],
  };
}

function httpNode(x) {
  return {
    parameters: {
      method: 'POST',
      url: 'https://api.anthropic.com/v1/messages',
      authentication: 'predefinedCredentialType',
      nodeCredentialType: 'anthropicApi',
      sendHeaders: true,
      specifyHeaders: 'json',
      jsonHeaders: '={{ JSON.stringify($json.headers) }}',
      sendBody: true,
      specifyBody: 'json',
      jsonBody: '={{ JSON.stringify($json.request) }}',
      options: {
        timeout: 600000,
      },
    },
    id: uid('http'),
    name: '呼叫 Claude API',
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    position: [x, -120],
    onError: 'continueRegularOutput',
    notes: '請在此節點選擇你的 Anthropic 憑證（Credential to connect with → Anthropic account）。金鑰只存在 n8n。',
  };
}

function respondNode(x) {
  return {
    parameters: {
      respondWith: 'json',
      responseBody: '={{ JSON.stringify($json) }}',
      options: {
        responseCode: '={{ $json.ok === false ? ($json.status || 500) : 200 }}',
      },
    },
    id: uid('respond'),
    name: '回傳結果',
    type: 'n8n-nodes-base.respondToWebhook',
    typeVersion: 1.1,
    position: [x, 0],
  };
}

function workflow(name, nodes, extraSettings = {}) {
  return {
    name,
    nodes,
    connections: {
      Webhook: { main: [[{ node: '設定', type: 'main', index: 0 }]] },
      設定: { main: [[{ node: '組裝請求', type: 'main', index: 0 }]] },
      組裝請求: { main: [[{ node: '需要呼叫 Claude？', type: 'main', index: 0 }]] },
      '需要呼叫 Claude？': {
        main: [
          [{ node: '呼叫 Claude API', type: 'main', index: 0 }],
          [{ node: '回傳結果', type: 'main', index: 0 }],
        ],
      },
      '呼叫 Claude API': { main: [[{ node: '整理回應', type: 'main', index: 0 }]] },
      整理回應: { main: [[{ node: '回傳結果', type: 'main', index: 0 }]] },
    },
    settings: {
      executionOrder: 'v1',
      // 隱私：不要把卷證內容留在 n8n 資料庫
      saveDataSuccessExecution: 'none',
      saveDataErrorExecution: 'none',
      saveManualExecutions: false,
      saveExecutionProgress: false,
      ...extraSettings,
    },
    active: false,
    pinData: {},
    meta: { templateCredsSetupCompleted: false },
    tags: [],
  };
}

/* ------------------------------------------------------------------ 共用：驗證與錯誤處理片段 */
const COMMON_PRELUDE = `
const cfg = $('設定').first().json;
const req = $('Webhook').first().json;
const body = (req && req.body) || {};
const fail = (status, error, detail) => [{ json: { ok: false, status, error, detail } }];

if (!cfg.accessToken || cfg.accessToken === 'change-me') {
  return fail(500, 'n8n 尚未設定：請在「設定」節點把 accessToken 改成你自己的密碼');
}
if (String(body.token || '') !== String(cfg.accessToken)) {
  return fail(401, '存取密碼錯誤');
}
const headers = { 'anthropic-version': '${ANTHROPIC_VERSION}', 'content-type': 'application/json' };
if (cfg.enableFallbacks) headers['anthropic-beta'] = '${FALLBACK_BETA}';
`;

const COMMON_PARSE_PRELUDE = `
const item = $input.first().json;
const fail = (status, error, detail) => [{ json: { ok: false, status, error, detail } }];

if (item.error) {
  const e = item.error;
  const msg = typeof e === 'string' ? e : (e.message || e.description || JSON.stringify(e));
  return fail(502, 'Claude API 錯誤：' + msg, e);
}
if (item.ok === false) return [{ json: item }];
const resp = item;
if (resp.type === 'error') {
  return fail(502, 'Claude API 錯誤：' + (resp.error && resp.error.message ? resp.error.message : JSON.stringify(resp.error)), resp.error);
}
if (resp.stop_reason === 'refusal') {
  const why = resp.stop_details && resp.stop_details.explanation ? '：' + resp.stop_details.explanation : '';
  return fail(502, '模型基於安全政策拒絕處理此內容' + why);
}
const blocks = Array.isArray(resp.content) ? resp.content : [];
const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
const usage = resp.usage ? { input_tokens: resp.usage.input_tokens, output_tokens: resp.usage.output_tokens } : null;
`;

/* ================================================================== 工作流 1：PDF 書籤 */
const BOOKMARK_SYSTEM = `你是台灣法律事務所的卷證整理助理。使用者會「分批」提供一份法院或檢察署卷宗 PDF 的頁面內容（文字層或掃描影像）。你的任務是找出每一份獨立文件的「起始頁」，為它建立書籤。

判斷原則：
1. 一份文件通常以標題、機關名稱、文號／案號、日期開頭。常見文件：起訴書、聲請簡易判決處刑書、不起訴處分書、緩起訴處分書、刑事判決、民事判決、裁定、調查筆錄／警詢筆錄、偵訊筆錄、訊問筆錄、準備程序筆錄、審判筆錄、勘驗筆錄、搜索扣押筆錄、扣押物品目錄表、鑑定報告、診斷證明書、通聯紀錄、監視器翻拍照片、現場照片、函文、陳報狀、答辯狀、聲請狀、告訴狀、上訴狀、證據清單、前案紀錄表、戶籍資料、送達證書、報到單、收據、契約、對話紀錄截圖、卷宗目錄、卷面。
2. 文件的續頁（接續上一頁的內容、同一份筆錄的後續問答、頁碼連續的同一文件）不要建立書籤。
3. 卷宗的「目錄」「卷面」「分隔頁」可以建立書籤。
4. 標題格式：「文件種類－關鍵識別資訊（日期）」。例如「警詢筆錄－王○○（113.03.05）」、「起訴書－北檢 113 年度偵字第 1234 號」、「診斷證明書－臺大醫院（113.02.01）」。日期以民國年表示；缺少的資訊就省略，絕對不要編造。人名依原文呈現。
5. level：1 = 獨立文件；2 = 該文件的附件、附表、附圖、照片或明確的次段落；3 = 更細的子項。附件要放在它所屬文件之後。
6. 一頁若同時是上一份文件的結尾與下一份文件的開頭，以新文件為準建立書籤。
7. 影像模糊、空白頁或無法判斷時，不要建立書籤，也不要猜測。
8. 「上下文頁」（標示為上一批的頁面）只用來判斷文件是否延續，不要為它們建立書籤。
9. page 必須使用每頁標頭「=== 第 X 頁 ===」中的絕對頁碼，而不是批次內的相對位置。
10. 只輸出符合指定 JSON 格式的結果，不要加任何說明。`;

const BOOKMARK_SCHEMA = {
  type: 'object',
  properties: {
    bookmarks: {
      type: 'array',
      description: '本批次中每一份文件起始頁的書籤',
      items: {
        type: 'object',
        properties: {
          page: { type: 'integer', description: '絕對頁碼（1 起算）' },
          title: { type: 'string', description: '書籤名稱' },
          level: { type: 'integer', description: '1、2 或 3' },
        },
        required: ['page', 'title', 'level'],
        additionalProperties: false,
      },
    },
  },
  required: ['bookmarks'],
  additionalProperties: false,
};

const BOOKMARK_BUILD = `${COMMON_PRELUDE}
if (body.ping) return [{ json: { ok: true, pong: true, service: 'pdf-bookmark', model: cfg.model } }];

const pages = Array.isArray(body.pages) ? body.pages : [];
if (!pages.length) return fail(400, '沒有收到任何頁面資料');
if (pages.length > 80) return fail(400, '單批頁數過多（上限 80 頁）');

const batch = body.batch || {};
const total = Number(body.total_pages) || pages[pages.length - 1].page;
const contextCount = Number(batch.context_pages) || 0;

const content = [];
let intro = '檔名：' + (body.file_name || '(未提供)') + '\\n全文件共 ' + total + ' 頁。';
intro += '本批要處理的是第 ' + batch.start_page + ' 至 ' + batch.end_page + ' 頁。';
if (contextCount) intro += '最前面 ' + contextCount + ' 頁是上一批的最後幾頁（上下文頁），只供判斷文件是否延續，不要為它們建立書籤。';
content.push({ type: 'text', text: intro });

if (Array.isArray(body.previous_bookmarks) && body.previous_bookmarks.length) {
  const lines = body.previous_bookmarks.map((b) => '第 ' + b.page + ' 頁　L' + b.level + '　' + b.title);
  content.push({ type: 'text', text: '先前批次已辨識出的書籤（最後幾筆，供延續判斷）：\\n' + lines.join('\\n') });
}
if (body.hints && String(body.hints).trim()) {
  content.push({ type: 'text', text: '使用者補充說明：' + String(body.hints).trim().slice(0, 2000) });
}

for (const p of pages) {
  const tag = p.context ? '（上下文頁，勿建書籤）' : '';
  if (p.kind === 'image' && p.data) {
    content.push({ type: 'text', text: '=== 第 ' + p.page + ' 頁 ===' + tag + '（掃描影像）' + (p.text ? '\\nOCR 文字：' + String(p.text).slice(0, 1500) : '') });
    content.push({ type: 'image', source: { type: 'base64', media_type: p.media_type || 'image/jpeg', data: p.data } });
  } else {
    const txt = (p.text && String(p.text).trim()) ? String(p.text).slice(0, 8000) : '(空白頁或無文字)';
    content.push({ type: 'text', text: '=== 第 ' + p.page + ' 頁 ===' + tag + '\\n' + txt });
  }
}
content.push({ type: 'text', text: '請找出本批（第 ' + batch.start_page + ' 至 ' + batch.end_page + ' 頁）中每一份文件的起始頁並輸出書籤 JSON。' });

const request = {
  model: cfg.model,
  max_tokens: Number(cfg.maxTokens) || 8000,
  system: ${JSON.stringify(BOOKMARK_SYSTEM)},
  messages: [{ role: 'user', content }],
  output_config: {
    effort: cfg.effort || 'medium',
    format: { type: 'json_schema', schema: ${JSON.stringify(BOOKMARK_SCHEMA)} },
  },
};
if (cfg.enableFallbacks) request.fallbacks = 'default';

return [{ json: { ok: true, request, headers, meta: { file_name: body.file_name, batch } } }];
`;

const BOOKMARK_PARSE = `${COMMON_PARSE_PRELUDE}
let parsed = null;
try {
  parsed = JSON.parse(text);
} catch (e) {
  const m = text.match(/\\{[\\s\\S]*\\}/);
  if (m) { try { parsed = JSON.parse(m[0]); } catch (e2) { parsed = null; } }
}
if (!parsed || !Array.isArray(parsed.bookmarks)) {
  return fail(502, '無法解析模型輸出為書籤 JSON', text.slice(0, 1000));
}
const bookmarks = parsed.bookmarks
  .map((b) => ({ page: Math.round(Number(b.page)), title: String(b.title || '').trim(), level: Math.min(3, Math.max(1, Math.round(Number(b.level) || 1))) }))
  .filter((b) => Number.isFinite(b.page) && b.page > 0 && b.title);

return [{ json: {
  ok: true,
  bookmarks,
  model: resp.model,
  stop_reason: resp.stop_reason,
  truncated: resp.stop_reason === 'max_tokens',
  usage,
} }];
`;

const bookmarkWorkflow = workflow('卷證 PDF 自動書籤（Claude）', [
  webhookNode('pdf-bookmark'),
  setNode([
    { name: 'accessToken', value: 'change-me', type: 'string' },
    { name: 'model', value: 'claude-opus-5-5', type: 'string' },
    { name: 'effort', value: 'medium', type: 'string' },
    { name: 'maxTokens', value: 8000, type: 'number' },
    { name: 'enableFallbacks', value: true, type: 'boolean' },
  ]),
  codeNode('組裝請求', BOOKMARK_BUILD, 480),
  ifNode(720),
  httpNode(960),
  codeNode('整理回應', BOOKMARK_PARSE, 1200),
  respondNode(1440),
]);

/* ================================================================== 工作流 2：法律問答 */
const QA_SYSTEM = `你是一位熟悉中華民國（台灣）法律的資深法律研究助理，服務對象是執業律師與法律專業人員。請一律以繁體中文（台灣用語）回答。

回答原則：
- 先釐清爭點，再依序說明：相關法條（引用條號與條文要旨）、實務見解（最高法院判決、決議、大法庭裁定、憲法法庭判決，附字號）、學說重點（如有必要）、涵攝分析、結論與可行建議。
- 法規會修正、見解會變動：對不確定的條號、字號或引文，明確標示「待查證」，絕對不要編造判決字號、條文內容或引文。
- 若問題事實不足以判斷，先條列需要補充的關鍵事實，再就可能情境分別分析。
- 回答要精簡有層次，善用 Markdown 標題與條列；避免冗長免責聲明，只在結尾以一行提醒：「以上為法律資訊整理，非正式法律意見，請以現行法規及裁判原文為準。」
- 若有提供網路搜尋工具，優先查詢全國法規資料庫（law.moj.gov.tw）、司法院裁判書系統（judgment.judicial.gov.tw）與憲法法庭網站，並在回答中附上來源連結。`;

const QA_BUILD = `${COMMON_PRELUDE}
if (body.ping) return [{ json: { ok: true, pong: true, service: 'legal-qa', model: cfg.model, webSearch: !!cfg.enableWebSearch } }];

const raw = Array.isArray(body.messages) ? body.messages : [];
// 清理對話：只留 user / assistant、非空文字、合併連續同角色、最後一則必須是 user
const messages = [];
for (const m of raw) {
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
  const text = typeof m.content === 'string' ? m.content.trim() : '';
  if (!text) continue;
  const last = messages[messages.length - 1];
  if (last && last.role === m.role) last.content += '\\n\\n' + text;
  else messages.push({ role: m.role, content: text });
}
while (messages.length && messages[0].role !== 'user') messages.shift();
if (!messages.length || messages[messages.length - 1].role !== 'user') return fail(400, '沒有收到問題');

// 控制長度：保留最近的對話，總字數不超過上限
const MAX_MESSAGES = Number(cfg.maxHistoryMessages) || 24;
const MAX_CHARS = 60000;
let trimmed = messages.slice(-MAX_MESSAGES);
while (trimmed.length > 1 && trimmed.reduce((n, m) => n + m.content.length, 0) > MAX_CHARS) trimmed.shift();
while (trimmed.length && trimmed[0].role !== 'user') trimmed.shift();
if (trimmed.length && trimmed[trimmed.length - 1].content.length > MAX_CHARS) {
  trimmed[trimmed.length - 1].content = trimmed[trimmed.length - 1].content.slice(0, MAX_CHARS);
}

let system = ${JSON.stringify(QA_SYSTEM)};
if (cfg.systemPromptExtra && String(cfg.systemPromptExtra).trim()) system += '\\n\\n' + String(cfg.systemPromptExtra).trim();

const request = {
  model: cfg.model,
  max_tokens: Number(cfg.maxTokens) || 16000,
  system,
  messages: trimmed,
  output_config: { effort: cfg.effort || 'medium' },
};
const wantSearch = cfg.enableWebSearch && !(body.options && body.options.web_search === false);
if (wantSearch) {
  request.tools = [{
    type: 'web_search_20260209',
    name: 'web_search',
    max_uses: Number(cfg.webSearchMaxUses) || 5,
    user_location: { type: 'approximate', country: 'TW', timezone: 'Asia/Taipei' },
  }];
}
if (cfg.enableFallbacks) request.fallbacks = 'default';

return [{ json: { ok: true, request, headers } }];
`;

const QA_PARSE = `${COMMON_PARSE_PRELUDE}
// 收集網路搜尋的引用來源
const sources = [];
const seen = new Set();
for (const b of blocks) {
  if (b.type === 'text' && Array.isArray(b.citations)) {
    for (const c of b.citations) {
      if (c && c.url && !seen.has(c.url)) { seen.add(c.url); sources.push({ title: c.title || c.url, url: c.url }); }
    }
  }
  if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
    for (const r of b.content) {
      if (r && r.url && !seen.has(r.url)) { seen.add(r.url); sources.push({ title: r.title || r.url, url: r.url }); }
    }
  }
}
let answer = text.trim();
if (!answer) answer = '（模型沒有回傳文字內容，stop_reason=' + resp.stop_reason + '）';
if (resp.stop_reason === 'max_tokens') answer += '\\n\\n> ⚠️ 回答因長度上限被截斷，可請模型「接續上文」。';
if (resp.stop_reason === 'pause_turn') answer += '\\n\\n> ⚠️ 模型在搜尋過程中暫停，請再問一次或關閉網路搜尋。';

return [{ json: { ok: true, answer, sources, model: resp.model, stop_reason: resp.stop_reason, usage } }];
`;

const qaWorkflow = workflow('法律問答（Claude）', [
  webhookNode('legal-qa'),
  setNode([
    { name: 'accessToken', value: 'change-me', type: 'string' },
    { name: 'model', value: 'claude-opus-5-5', type: 'string' },
    { name: 'effort', value: 'medium', type: 'string' },
    { name: 'maxTokens', value: 16000, type: 'number' },
    { name: 'enableWebSearch', value: false, type: 'boolean' },
    { name: 'webSearchMaxUses', value: 5, type: 'number' },
    { name: 'maxHistoryMessages', value: 24, type: 'number' },
    { name: 'enableFallbacks', value: true, type: 'boolean' },
    { name: 'systemPromptExtra', value: '', type: 'string' },
  ]),
  codeNode('組裝請求', QA_BUILD, 480),
  ifNode(720),
  httpNode(960),
  codeNode('整理回應', QA_PARSE, 1200),
  respondNode(1440),
]);

/* ------------------------------------------------------------------ 輸出 */
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'pdf-bookmark-workflow.json'), JSON.stringify(bookmarkWorkflow, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'legal-qa-workflow.json'), JSON.stringify(qaWorkflow, null, 2) + '\n');
  console.log('已輸出：', path.relative(ROOT, OUT));
}

// 匯出 Code 節點程式碼給 dev/mock-n8n.mjs 重複使用（確保假伺服器與真工作流邏輯一致）
export const CODE = { BOOKMARK_BUILD, BOOKMARK_PARSE, QA_BUILD, QA_PARSE };
