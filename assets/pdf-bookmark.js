/**
 * pdf-bookmark.js
 * 瀏覽器端的卷證 PDF 處理流程：
 *   1. 以 pdf.js 逐頁抽取文字；沒有文字層（掃描檔）的頁面改渲染成 JPEG 影像
 *   2. 分批把頁面內容 POST 到 n8n webhook（n8n 再呼叫 Claude API）
 *   3. 合併各批回傳的書籤
 *   4. 以 pdf-lib 把書籤寫入「原始檔案」並提供下載
 *
 * PDF 檔案本身從頭到尾都留在瀏覽器記憶體中，不會上傳到任何伺服器；
 * 送出去的只有每頁的文字或縮圖。
 */
import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';
import { addOutline, normalizeBookmarks } from './pdf-outline.js';

const PDFJS_BASE = new URL('../vendor/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', PDFJS_BASE).href;

export const DEFAULT_SETTINGS = {
  baseUrl: 'http://localhost:5678',
  bookmarkPath: 'webhook/pdf-bookmark',
  qaPath: 'webhook/legal-qa',
  token: '',
  batchSize: 15, // 每批送出的頁數
  concurrency: 2, // 同時進行的批次數
  mode: 'auto', // auto | text | image
  textThreshold: 40, // 文字少於此字數的頁面視為掃描頁
  imageMaxSide: 1400, // 掃描頁縮圖長邊像素
  jpegQuality: 0.72,
  maxBatchChars: 6_000_000, // 單批 JSON 大小上限（字元數，約 6 MB）
  contextPages: 1, // 每批額外附上前一批最後幾頁，供判斷文件是否延續
  autoDownload: true,
  requestTimeoutMs: 10 * 60 * 1000,
};

export function buildUrl(baseUrl, path) {
  return `${String(baseUrl || '').replace(/\/+$/, '')}/${String(path || '').replace(/^\/+/, '')}`;
}

export class CancelledError extends Error {
  constructor() {
    super('已取消');
    this.name = 'CancelledError';
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new CancelledError();
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** 把 pdf.js 的文字項目串成可讀文字（中文不插空白，行尾換行） */
function joinTextItems(items) {
  let out = '';
  for (const it of items) {
    if (!('str' in it)) continue;
    const s = it.str;
    if (s) {
      // 英數字之間補空白，避免單字黏在一起；中文字直接相連
      if (out && /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(s)) out += ' ';
      out += s;
    }
    if (it.hasEOL) out += '\n';
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 逐頁抽取內容。回傳 async generator，每次產生一個 { page, kind, text | data }。
 */
async function* extractPages(pdf, settings, signal, onProgress) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  const total = pdf.numPages;

  for (let p = 1; p <= total; p++) {
    throwIfAborted(signal);
    const page = await pdf.getPage(p);
    let entry;
    try {
      let text = '';
      if (settings.mode !== 'image') {
        const tc = await page.getTextContent();
        text = joinTextItems(tc.items);
      }
      const meaningful = text.replace(/\s/g, '').length;
      const useText = settings.mode === 'text' || (settings.mode === 'auto' && meaningful >= settings.textThreshold);

      if (useText) {
        entry = { page: p, kind: 'text', text: text.slice(0, 8000) };
      } else {
        const vp0 = page.getViewport({ scale: 1 });
        const scale = Math.min(3, settings.imageMaxSide / Math.max(vp0.width, vp0.height));
        const vp = page.getViewport({ scale });
        canvas.width = Math.ceil(vp.width);
        canvas.height = Math.ceil(vp.height);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', settings.jpegQuality));
        entry = { page: p, kind: 'image', media_type: 'image/jpeg', data: await blobToBase64(blob) };
        if (text) entry.text = text.slice(0, 2000); // 少量 OCR 文字也一併附上
      }
    } finally {
      page.cleanup();
    }
    onProgress?.({ phase: 'extract', page: p, total });
    yield entry;
  }
  canvas.width = canvas.height = 0;
}

function entrySize(e) {
  return (e.text?.length || 0) + (e.data?.length || 0) + 80;
}

/** 把頁面串流切成批次。每批附帶前一批最後 contextPages 頁作為上下文。 */
async function* makeBatches(pageIter, settings) {
  let current = [];
  let currentSize = 0;
  let tail = []; // 上一批的最後幾頁
  let index = 0;

  const flush = () => {
    const batch = {
      index: index++,
      context: tail.map((e) => ({ ...e, context: true })),
      pages: current,
      startPage: current[0].page,
      endPage: current[current.length - 1].page,
    };
    tail = current.slice(-Math.max(0, settings.contextPages));
    current = [];
    currentSize = 0;
    return batch;
  };

  for await (const entry of pageIter) {
    const size = entrySize(entry);
    if (current.length && (current.length >= settings.batchSize || currentSize + size > settings.maxBatchChars)) {
      yield flush();
    }
    current.push(entry);
    currentSize += size;
  }
  if (current.length) yield flush();
}

async function postJson(url, payload, { signal, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('請求逾時')), timeoutMs);
  const onAbort = () => ctrl.abort(new CancelledError());
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const textBody = await res.text();
    let data = null;
    try {
      data = textBody ? JSON.parse(textBody) : null;
    } catch {
      data = null;
    }
    if (!res.ok || !data || data.ok === false) {
      const msg = data?.error || data?.message || `HTTP ${res.status}${textBody ? `：${textBody.slice(0, 200)}` : ''}`;
      const err = new Error(msg);
      err.status = res.status;
      err.retryable = res.status >= 500 || res.status === 429;
      throw err;
    }
    return data;
  } catch (e) {
    if (e instanceof CancelledError || signal?.aborted) throw new CancelledError();
    if (e.name === 'AbortError') throw new Error('請求逾時');
    if (e instanceof TypeError) {
      const err = new Error(`無法連線到 n8n（${url}）。請確認 n8n 已啟動、工作流已啟用，且 Webhook 節點已允許此網站來源（CORS）。`);
      err.retryable = true;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function pingEndpoint(settings, path) {
  const url = buildUrl(settings.baseUrl, path);
  return postJson(url, { token: settings.token, ping: true }, { timeoutMs: 15000 });
}

/**
 * 主流程：分析一個 PDF 檔案並回傳書籤。
 * @param {File} file
 * @param {object} settings
 * @param {{ signal?: AbortSignal, onProgress?: Function, hints?: string }} opts
 */
export async function analyzePdf(file, settings, { signal, onProgress, hints } = {}) {
  settings = { ...DEFAULT_SETTINGS, ...settings };
  const url = buildUrl(settings.baseUrl, settings.bookmarkPath);
  const original = new Uint8Array(await file.arrayBuffer());
  // pdf.js 會把資料轉移到 worker，所以給它一份副本
  const loadingTask = pdfjsLib.getDocument({
    data: original.slice(),
    cMapUrl: `${PDFJS_BASE}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
    wasmUrl: `${PDFJS_BASE}wasm/`,
    iccUrl: `${PDFJS_BASE}iccs/`,
    isEvalSupported: false,
  });
  const pdf = await loadingTask.promise;

  const total = pdf.numPages;
  onProgress?.({ phase: 'start', total });

  const results = []; // 每批的結果 { index, startPage, bookmarks }
  const usage = { input_tokens: 0, output_tokens: 0, requests: 0 };
  let batchesPlanned = 0;
  let batchesDone = 0;
  let firstError = null;
  const inflight = new Set();

  const sendBatch = async (batch) => {
    const previous = results
      .filter((r) => r.index < batch.index)
      .flatMap((r) => r.bookmarks)
      .sort((a, b) => a.page - b.page)
      .slice(-8);
    const payload = {
      token: settings.token,
      file_name: file.name,
      total_pages: total,
      batch: {
        index: batch.index,
        start_page: batch.startPage,
        end_page: batch.endPage,
        context_pages: batch.context.length,
      },
      previous_bookmarks: previous,
      hints: hints || '',
      pages: [...batch.context, ...batch.pages],
    };
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        const data = await postJson(url, payload, { signal, timeoutMs: settings.requestTimeoutMs });
        const bookmarks = normalizeBookmarks(data.bookmarks, total).filter(
          (b) => b.page >= batch.startPage && b.page <= batch.endPage,
        );
        if (data.usage) {
          usage.input_tokens += data.usage.input_tokens || 0;
          usage.output_tokens += data.usage.output_tokens || 0;
        }
        usage.requests++;
        results.push({ index: batch.index, startPage: batch.startPage, bookmarks, truncated: !!data.truncated, model: data.model });
        return;
      } catch (e) {
        if (e instanceof CancelledError || attempt >= 2 || !e.retryable) throw e;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  };

  const runBatch = (batch) => {
    batchesPlanned++;
    onProgress?.({ phase: 'batch', planned: batchesPlanned, done: batchesDone, batch });
    const p = sendBatch(batch)
      .then(() => {
        batchesDone++;
        onProgress?.({ phase: 'batch', planned: batchesPlanned, done: batchesDone, batch });
      })
      .catch((e) => {
        firstError ??= e;
      })
      .finally(() => inflight.delete(p));
    inflight.add(p);
  };

  try {
    const pageIter = extractPages(pdf, settings, signal, onProgress);
    for await (const batch of makeBatches(pageIter, settings)) {
      if (firstError) break;
      while (inflight.size >= settings.concurrency) await Promise.race(inflight);
      runBatch(batch);
    }
    await Promise.all(inflight);
  } finally {
    await loadingTask.destroy();
  }
  if (firstError) throw firstError;
  throwIfAborted(signal);

  // 合併與整理
  results.sort((a, b) => a.index - b.index);
  const batchStarts = new Set(results.map((r) => r.startPage));
  let merged = normalizeBookmarks(results.flatMap((r) => r.bookmarks), total);
  // 批次邊界常見的重複：同標題緊接在批次起始頁再出現一次
  merged = merged.filter((b, i) => {
    const prev = merged[i - 1];
    return !(prev && prev.title === b.title && prev.level === b.level && batchStarts.has(b.page) && b.page - prev.page <= settings.batchSize);
  });

  return {
    fileName: file.name,
    pageCount: total,
    bookmarks: merged,
    usage,
    truncated: results.some((r) => r.truncated),
    model: results.find((r) => r.model)?.model,
    bytes: original, // 保留原始位元組供寫入書籤；下載後請清除
  };
}

/** 把書籤寫進原始 PDF，回傳新的 Uint8Array */
export async function writeBookmarks(bytes, bookmarks) {
  const PDFLib = globalThis.PDFLib;
  if (!PDFLib) throw new Error('pdf-lib 尚未載入');
  const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const count = addOutline(PDFLib, doc, bookmarks);
  if (!count) throw new Error('沒有可寫入的書籤');
  return doc.save({ useObjectStreams: false });
}

export function suggestOutputName(name) {
  return name.replace(/\.pdf$/i, '') + '_書籤.pdf';
}

/** 觸發下載，並在瀏覽器接手後釋放 Blob */
export function downloadBytes(bytes, filename) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 3000);
}
