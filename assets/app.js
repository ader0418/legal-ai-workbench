/**
 * app.js — 介面邏輯：設定、檔案佇列、書籤預覽／下載、法律問答。
 */
import {
  DEFAULT_SETTINGS,
  analyzePdf,
  writeBookmarks,
  downloadBytes,
  suggestOutputName,
  pingEndpoint,
  buildUrl,
  CancelledError,
} from './pdf-bookmark.js';
import { normalizeBookmarks } from './pdf-outline.js';

const SETTINGS_KEY = 'legal-ai-workbench.settings.v1';
const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) if (c != null) node.append(c);
  return node;
};

/* ------------------------------------------------------------------ 設定 */
function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
function saveSettings(s) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    /* 私密視窗等情況忽略 */
  }
}
let settings = loadSettings();

const SETTING_FIELDS = ['baseUrl', 'bookmarkPath', 'qaPath', 'token', 'batchSize', 'concurrency', 'mode', 'imageMaxSide', 'jpegQuality', 'textThreshold'];
const NUMERIC = new Set(['batchSize', 'concurrency', 'imageMaxSide', 'jpegQuality', 'textThreshold']);

const dialog = $('#settings-dialog');
function openSettings() {
  for (const f of SETTING_FIELDS) $(`#s-${f}`).value = settings[f] ?? '';
  $('#test-result').textContent = '';
  dialog.showModal();
}
$('#btn-settings').addEventListener('click', openSettings);
$('#btn-cancel-settings').addEventListener('click', () => dialog.close());
$('#settings-form').addEventListener('submit', () => {
  const next = { ...settings };
  for (const f of SETTING_FIELDS) {
    const v = $(`#s-${f}`).value;
    next[f] = NUMERIC.has(f) ? Number(v) || DEFAULT_SETTINGS[f] : v.trim();
  }
  settings = next;
  saveSettings(settings);
  setConn('unknown', '● 未測試');
});
$('#btn-test').addEventListener('click', async () => {
  const out = $('#test-result');
  const tmp = { ...settings };
  for (const f of ['baseUrl', 'bookmarkPath', 'qaPath', 'token']) tmp[f] = $(`#s-${f}`).value.trim();
  out.textContent = '測試中…';
  const results = [];
  for (const [label, path] of [['書籤', tmp.bookmarkPath], ['問答', tmp.qaPath]]) {
    try {
      const r = await pingEndpoint(tmp, path);
      results.push(`${label}：${r.pong ? '✅ 正常' : '⚠️ 回應格式不符'}`);
    } catch (e) {
      results.push(`${label}：❌ ${e.message}`);
    }
  }
  out.textContent = results.join('　');
  setConn(results.every((r) => r.includes('✅')) ? 'ok' : 'bad', results.every((r) => r.includes('✅')) ? '● 已連線' : '● 連線異常');
});
function setConn(state, text) {
  const c = $('#conn-status');
  c.className = `conn ${state}`;
  c.textContent = text;
}

/* ------------------------------------------------------------------ 分頁 */
for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('.tab')) {
      const active = t === tab;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', String(active));
    }
    for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== `tab-${tab.dataset.tab}`;
  });
}

function ensureConfigured() {
  if (!settings.baseUrl || !settings.token) {
    openSettings();
    $('#test-result').textContent = '請先填寫 n8n 網址與存取密碼。';
    return false;
  }
  return true;
}

/* ------------------------------------------------------------------ 檔案佇列 */
/** @type {Map<string, FileJob>} */
const jobs = new Map();
let jobSeq = 0;
let queueRunning = false;

class FileJob {
  constructor(file) {
    this.id = `job-${++jobSeq}`;
    this.file = file;
    this.status = 'queued'; // queued | running | review | done | error | cancelled
    this.progress = 0;
    this.message = '等待開始';
    this.result = null;
    this.bookmarks = [];
    this.abort = null;
    this.card = null;
    this.render();
  }

  render() {
    const card = el('li', { class: 'file-card', id: this.id });
    card.innerHTML = `
      <div class="file-head">
        <span class="file-name"></span>
        <span class="file-meta"></span>
        <span class="badge"></span>
        <div class="file-actions"></div>
      </div>
      <div class="progress"><div></div></div>
      <div class="status-line"></div>
      <div class="review"></div>`;
    $('.file-name', card).textContent = this.file.name;
    $('.file-meta', card).textContent = `${(this.file.size / 1024 / 1024).toFixed(1)} MB`;
    this.card = card;
    this.update();
    return card;
  }

  update() {
    const badge = $('.badge', this.card);
    const labels = { queued: '等待中', running: '處理中', review: '待確認', done: '已完成', error: '錯誤', cancelled: '已取消' };
    badge.textContent = labels[this.status];
    badge.className = `badge ${{ running: 'run', review: 'ok', done: 'ok', error: 'err' }[this.status] || ''}`;
    $('.progress > div', this.card).style.width = `${Math.round(this.progress * 100)}%`;
    const line = $('.status-line', this.card);
    line.textContent = this.message;
    line.classList.toggle('err', this.status === 'error');

    const actions = $('.file-actions', this.card);
    actions.replaceChildren();
    if (this.status === 'queued') actions.append(el('button', { class: 'btn small', onclick: () => this.start() }, '▶ 開始'));
    if (this.status === 'running') actions.append(el('button', { class: 'btn small', onclick: () => this.cancel() }, '⏹ 取消'));
    if (this.status === 'error' || this.status === 'cancelled') actions.append(el('button', { class: 'btn small', onclick: () => this.start() }, '↻ 重試'));
    if (this.status !== 'running') actions.append(el('button', { class: 'btn small danger', onclick: () => this.remove() }, '✕ 移除'));
    updateGlobalButtons();
  }

  async start() {
    if (!ensureConfigured()) return;
    if (this.status === 'running') return;
    this.status = 'running';
    this.progress = 0;
    this.message = '讀取 PDF…';
    this.result = null;
    $('.review', this.card).replaceChildren();
    this.update();
    this.abort = new AbortController();

    let pageTotal = 0;
    let extractDone = 0;
    let batches = { planned: 0, done: 0 };
    const refresh = () => {
      // 進度：抽頁 40%，批次辨識 60%
      const extractPart = pageTotal ? extractDone / pageTotal : 0;
      const batchPart = batches.planned ? batches.done / batches.planned : 0;
      this.progress = Math.min(0.99, extractPart * 0.4 + batchPart * 0.6 * (extractPart >= 1 ? 1 : extractPart));
      this.message = `讀取頁面 ${extractDone}/${pageTotal || '?'}　｜　AI 辨識批次 ${batches.done}/${batches.planned}`;
      this.update();
    };

    try {
      const result = await analyzePdf(this.file, settings, {
        signal: this.abort.signal,
        hints: $('#hints').value.trim(),
        onProgress: (p) => {
          if (p.phase === 'start') pageTotal = p.total;
          if (p.phase === 'extract') extractDone = p.page;
          if (p.phase === 'batch') batches = { planned: p.planned, done: p.done };
          refresh();
        },
      });
      this.result = result;
      this.bookmarks = result.bookmarks;
      this.progress = 1;
      const tokens = `tokens 輸入 ${result.usage.input_tokens.toLocaleString()} / 輸出 ${result.usage.output_tokens.toLocaleString()}`;
      this.message = `共 ${result.pageCount} 頁，辨識出 ${result.bookmarks.length} 個書籤（${result.usage.requests} 次請求，${tokens}${result.model ? `，${result.model}` : ''}）${result.truncated ? '　⚠️ 有批次輸出被截斷，請檢查' : ''}`;
      if (!result.bookmarks.length) {
        this.status = 'review';
        this.message += '　— 沒有辨識到任何文件起始頁，可手動新增後下載。';
        this.update();
        this.renderReview();
      } else if ($('#auto-download').checked) {
        await this.finish();
      } else {
        this.status = 'review';
        this.update();
        this.renderReview();
      }
    } catch (e) {
      if (e instanceof CancelledError) {
        this.status = 'cancelled';
        this.message = '已取消';
      } else {
        this.status = 'error';
        this.message = `失敗：${e.message}`;
        console.error(e);
      }
      this.update();
    } finally {
      this.abort = null;
    }
  }

  cancel() {
    this.abort?.abort();
  }

  renderReview() {
    const box = $('.review', this.card);
    box.replaceChildren();
    const table = el('table', { class: 'bm-table' });
    table.innerHTML = '<thead><tr><th style="width:90px">頁碼</th><th style="width:80px">層級</th><th>書籤名稱</th><th style="width:40px"></th></tr></thead><tbody></tbody>';
    const tbody = $('tbody', table);
    const rows = () =>
      [...tbody.children].map((tr) => ({
        page: Number($('.c-page', tr).value),
        level: Number($('.c-level', tr).value),
        title: $('.c-title', tr).value,
      }));
    const addRow = (b) => {
      const tr = el('tr', { class: `lv${b.level}` });
      tr.append(
        el('td', {}, el('input', { type: 'number', class: 'c-page', min: 1, max: this.result.pageCount, value: b.page })),
        el('td', {}, (() => {
          const s = el('select', { class: 'c-level', onchange: () => (tr.className = `lv${s.value}`) });
          for (const l of [1, 2, 3]) s.append(el('option', { value: l, selected: l === b.level }, String(l)));
          return s;
        })()),
        el('td', {}, el('input', { type: 'text', class: 'c-title', value: b.title })),
        el('td', {}, el('button', { type: 'button', class: 'btn small ghost', title: '刪除', onclick: () => tr.remove() }, '✕')),
      );
      tbody.append(tr);
    };
    for (const b of this.bookmarks) addRow(b);

    const foot = el('div', { class: 'bm-foot' }, [
      el('button', { class: 'btn small', onclick: () => addRow({ page: 1, level: 1, title: '' }) }, '＋ 新增一列'),
      el('button', { class: 'btn small', onclick: () => { tbody.replaceChildren(); for (const b of this.bookmarks) addRow(b); } }, '↺ 還原 AI 結果'),
      el('div', { class: 'grow' }),
      el('button', {
        class: 'btn primary small',
        onclick: async () => {
          this.bookmarks = normalizeBookmarks(rows(), this.result.pageCount);
          await this.finish();
        },
      }, '⬇ 寫入書籤並下載'),
    ]);
    box.append(table, foot);
  }

  async finish() {
    if (!this.result?.bytes) {
      this.status = 'error';
      this.message = '原始檔案已清除，請重新加入檔案。';
      this.update();
      return;
    }
    try {
      this.message = '寫入書籤中…';
      this.update();
      const out = await writeBookmarks(this.result.bytes, this.bookmarks);
      downloadBytes(out, suggestOutputName(this.file.name));
      this.status = 'done';
      this.message = `已下載 ${suggestOutputName(this.file.name)}（${this.bookmarks.length} 個書籤）。檔案已從瀏覽器記憶體清除。`;
      // 立刻釋放：原始位元組、結果、File 參考
      this.result.bytes = null;
      this.result = null;
      this.file = new File([], this.file.name);
      $('.review', this.card).replaceChildren();
      this.update();
    } catch (e) {
      this.status = 'error';
      this.message = `寫入書籤失敗：${e.message}`;
      this.update();
    }
  }

  remove() {
    this.cancel();
    this.result = null;
    this.file = null;
    jobs.delete(this.id);
    this.card.remove();
    updateGlobalButtons();
  }
}

function addFiles(files) {
  for (const f of files) {
    if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') continue;
    const job = new FileJob(f);
    jobs.set(job.id, job);
    $('#file-list').append(job.card);
  }
  updateGlobalButtons();
}

function updateGlobalButtons() {
  $('#btn-start-all').disabled = ![...jobs.values()].some((j) => j.status === 'queued' || j.status === 'error' || j.status === 'cancelled');
  $('#btn-clear-all').disabled = jobs.size === 0;
}

async function runQueue() {
  if (queueRunning) return;
  if (!ensureConfigured()) return;
  queueRunning = true;
  try {
    for (;;) {
      const next = [...jobs.values()].find((j) => j.status === 'queued');
      if (!next) break;
      await next.start(); // 檔案逐一處理；檔案內部的批次會平行送出
    }
  } finally {
    queueRunning = false;
    updateGlobalButtons();
  }
}

$('#btn-start-all').addEventListener('click', () => {
  for (const j of jobs.values()) if (j.status === 'error' || j.status === 'cancelled') { j.status = 'queued'; j.update(); }
  runQueue();
});
$('#btn-clear-all').addEventListener('click', () => {
  for (const j of [...jobs.values()]) j.remove();
});

const dz = $('#dropzone');
const input = $('#file-input');
$('#btn-browse').addEventListener('click', (e) => { e.stopPropagation(); input.click(); });
dz.addEventListener('click', () => input.click());
dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') input.click(); });
input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
for (const ev of ['dragenter', 'dragover']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); });
for (const ev of ['dragleave', 'drop']) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); });
dz.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

window.addEventListener('beforeunload', (e) => {
  if ([...jobs.values()].some((j) => j.status === 'running')) {
    e.preventDefault();
    e.returnValue = '';
  }
});

/* ------------------------------------------------------------------ 法律問答 */
const chatLog = $('#chat-log');
const chatInput = $('#chat-input');
/** @type {{role:'user'|'assistant', content:string}[]} */
let history = [];
let sending = false;

function renderMarkdown(md) {
  const html = globalThis.marked ? globalThis.marked.parse(md, { breaks: true, gfm: true }) : md.replace(/</g, '&lt;');
  return globalThis.DOMPurify ? globalThis.DOMPurify.sanitize(html, { ADD_ATTR: ['target'] }) : html;
}

function appendMessage(role, content, extra = {}) {
  const node = el('div', { class: `msg ${role}` });
  if (role === 'assistant') {
    const md = el('div', { class: 'md' });
    md.innerHTML = renderMarkdown(content);
    for (const a of md.querySelectorAll('a')) { a.target = '_blank'; a.rel = 'noopener'; }
    node.append(md);
    if (extra.sources?.length) {
      const src = el('div', { class: 'sources' }, '來源：');
      extra.sources.forEach((s, i) => {
        src.append(i ? '、' : '', el('a', { href: s.url, target: '_blank', rel: 'noopener' }, s.title || s.url));
      });
      node.append(src);
    }
    const meta = el('div', { class: 'meta' });
    if (extra.model) meta.append(el('span', {}, extra.model));
    if (extra.usage) meta.append(el('span', {}, `tokens ${extra.usage.input_tokens ?? '?'} / ${extra.usage.output_tokens ?? '?'}`));
    meta.append(el('button', { class: 'link', type: 'button', onclick: () => navigator.clipboard?.writeText(content) }, '複製'));
    node.append(meta);
  } else {
    node.textContent = content;
  }
  chatLog.append(node);
  chatLog.scrollTop = chatLog.scrollHeight;
  return node;
}

async function sendQuestion(text) {
  if (!ensureConfigured()) return;
  if (sending) return;
  sending = true;
  $('#btn-send').disabled = true;
  history.push({ role: 'user', content: text });
  appendMessage('user', text);
  const typing = el('div', { class: 'msg assistant typing' }, '思考中…');
  chatLog.append(typing);
  chatLog.scrollTop = chatLog.scrollHeight;

  try {
    const res = await fetch(buildUrl(settings.baseUrl, settings.qaPath), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: settings.token,
        messages: history.slice(-24),
        options: { web_search: $('#qa-web-search').checked },
      }),
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch { /* 非 JSON */ }
    if (!res.ok || !data || data.ok === false) throw new Error(data?.error || `HTTP ${res.status} ${raw.slice(0, 200)}`);
    typing.remove();
    const answer = String(data.answer || '').trim() || '（模型沒有回傳文字）';
    history.push({ role: 'assistant', content: answer });
    appendMessage('assistant', answer, { sources: data.sources, usage: data.usage, model: data.model });
  } catch (e) {
    typing.remove();
    history.pop(); // 失敗的提問不留在歷史，方便重送
    const msg = e instanceof TypeError ? `無法連線到 n8n。請確認 n8n 已啟動、工作流已啟用，且允許此網站來源（CORS）。` : e.message;
    appendMessage('error', `發生錯誤：${msg}`);
    chatInput.value = text;
  } finally {
    sending = false;
    $('#btn-send').disabled = false;
    chatInput.focus();
  }
}

$('#chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  chatInput.value = '';
  sendQuestion(text);
});
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('#chat-form').requestSubmit();
  }
});
$('#btn-new-chat').addEventListener('click', () => {
  history = [];
  for (const m of chatLog.querySelectorAll('.msg:not(.system)')) m.remove();
  chatInput.focus();
});

/* ------------------------------------------------------------------ 啟動 */
if (!settings.baseUrl || !settings.token) {
  // 第一次使用：提示設定
  setTimeout(openSettings, 300);
}
