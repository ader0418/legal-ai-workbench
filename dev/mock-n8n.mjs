#!/usr/bin/env node
/**
 * 本機測試用伺服器（不需要 n8n）：
 *   - 以靜態方式提供本專案網頁（http://localhost:5678/）
 *   - 模擬兩個 n8n Webhook：POST /webhook/pdf-bookmark、POST /webhook/legal-qa
 *   - 直接執行與 n8n 工作流相同的 Code 節點程式碼，確保兩者邏輯一致
 *
 * 用法：
 *   node dev/mock-n8n.mjs                       # 假回應（不呼叫 Claude）
 *   ANTHROPIC_API_KEY=sk-ant-... node dev/mock-n8n.mjs   # 真的呼叫 Claude API
 *
 * 環境變數：PORT（預設 5678）、ACCESS_TOKEN（預設 test-token）、MODEL（預設 claude-opus-5-5）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODE } from './build-workflows.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 5678;
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || 'test-token';
const API_KEY = process.env.ANTHROPIC_API_KEY || '';

const SETTINGS = {
  'pdf-bookmark': { accessToken: ACCESS_TOKEN, model: process.env.MODEL || 'claude-opus-5-5', effort: 'medium', maxTokens: 8000, enableFallbacks: true },
  'legal-qa': {
    accessToken: ACCESS_TOKEN, model: process.env.MODEL || 'claude-opus-5-5', effort: 'medium', maxTokens: 16000,
    enableWebSearch: process.env.WEB_SEARCH === '1', webSearchMaxUses: 5, maxHistoryMessages: 24, enableFallbacks: true, systemPromptExtra: '',
  },
};

/** 以最小的 n8n 相容環境執行 Code 節點程式碼 */
function runCodeNode(code, { settings, webhook, input }) {
  const nodes = { 設定: settings, Webhook: webhook };
  const $ = (name) => ({ first: () => ({ json: nodes[name] }) });
  const $input = { first: () => ({ json: input }) };
  const fn = new Function('$', '$input', code);
  const out = fn($, $input);
  return out[0].json;
}

/** 沒有 API 金鑰時的假 Claude 回應 */
function fakeClaude(service, request) {
  if (service === 'pdf-bookmark') {
    const content = request.messages[0].content;
    const pageTexts = content.filter((b) => b.type === 'text' && /^=== 第 (\d+) 頁 ===/.test(b.text) && !b.text.includes('上下文頁'));
    const bookmarks = pageTexts
      .map((b, i) => ({ b, i }))
      .filter(({ i }) => i % 3 === 0)
      .map(({ b, i }) => ({ page: Number(b.text.match(/第 (\d+) 頁/)[1]), title: `測試文件 ${i / 3 + 1}（假資料）`, level: i % 2 === 0 ? 1 : 2 }));
    return { model: 'mock', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ bookmarks }) }], usage: { input_tokens: 1234, output_tokens: 56 } };
  }
  const last = request.messages[request.messages.length - 1].content;
  return {
    model: 'mock', stop_reason: 'end_turn', usage: { input_tokens: 321, output_tokens: 99 },
    content: [{ type: 'text', text: `## 測試回覆\n\n你問的是：**${last.slice(0, 80)}**\n\n- 這是假伺服器的回應，沒有呼叫 Claude。\n- 設定 \`ANTHROPIC_API_KEY\` 後重新啟動即可取得真實回答。\n\n以上為法律資訊整理，非正式法律意見。` }],
  };
}

async function realClaude(request, headers) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { ...headers, 'x-api-key': API_KEY },
    body: JSON.stringify(request),
  });
  const json = await res.json();
  if (!res.ok) return { error: { message: json?.error?.message || `HTTP ${res.status}`, httpCode: res.status } };
  return json;
}

async function handleWebhook(service, body) {
  const settings = SETTINGS[service];
  const build = service === 'pdf-bookmark' ? CODE.BOOKMARK_BUILD : CODE.QA_BUILD;
  const parse = service === 'pdf-bookmark' ? CODE.BOOKMARK_PARSE : CODE.QA_PARSE;
  const webhook = { body, headers: {} };
  const built = runCodeNode(build, { settings, webhook, input: settings });
  if (!(built.ok === true && built.request)) return built; // ping / 錯誤
  const apiResp = API_KEY ? await realClaude(built.request, built.headers) : fakeClaude(service, built.request);
  return runCodeNode(parse, { settings, webhook, input: apiResp });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.icc': 'application/octet-stream', '.svg': 'image/svg+xml' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();

  const m = url.pathname.match(/^\/webhook(?:-test)?\/(pdf-bookmark|legal-qa)$/);
  if (m && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const out = await handleWebhook(m[1], body);
      const status = out.ok === false ? out.status || 500 : 200;
      console.log(`[${new Date().toISOString()}] ${m[1]} → ${status}${body.batch ? ` batch ${body.batch.index} p${body.batch.start_page}-${body.batch.end_page} (text ${body.pages.filter((p) => p.kind === 'text').length} / image ${body.pages.filter((p) => p.kind === 'image').length} / ctx ${body.pages.filter((p) => p.context).length})` : ''}${out.error ? ` ${out.error}` : ''}`);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(out));
    } catch (e) {
      console.error(e);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  // 靜態檔案
  let filePath = path.join(ROOT, decodeURIComponent(url.pathname));
  if (url.pathname === '/') filePath = path.join(ROOT, 'index.html');
  if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, () => {
  console.log(`網頁：http://localhost:${PORT}/`);
  console.log(`Webhook：http://localhost:${PORT}/webhook/pdf-bookmark、/webhook/legal-qa`);
  console.log(`存取密碼：${ACCESS_TOKEN}　模式：${API_KEY ? '真實 Claude API' : '假回應（未設定 ANTHROPIC_API_KEY）'}`);
});
