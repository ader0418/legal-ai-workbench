/**
 * pdf-outline.js
 * 以 pdf-lib 的低階 API 在 PDF 中寫入書籤（Outline）。
 * pdf-lib 本身沒有提供書籤 API，所以這裡手動建立 /Outlines 物件樹。
 *
 * 用法：
 *   addOutline(PDFLib, pdfDoc, [
 *     { page: 1,  title: '起訴書', level: 1 },
 *     { page: 5,  title: '警詢筆錄－王○○', level: 1 },
 *     { page: 12, title: '附件：扣押物品目錄表', level: 2 },
 *   ]);
 *
 * - page：1 起算的頁碼（超出範圍會被夾到合法範圍）
 * - level：1 為最上層，2、3 為子層；跳層會自動修正
 * 同一份檔案若原本已有書籤，會被整個取代。
 */
export function normalizeBookmarks(bookmarks, pageCount) {
  const cleaned = [];
  for (const raw of bookmarks || []) {
    if (!raw) continue;
    const page = Math.round(Number(raw.page));
    const title = String(raw.title ?? '').replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(page) || !title) continue;
    const level = Math.min(3, Math.max(1, Math.round(Number(raw.level) || 1)));
    cleaned.push({
      page: Math.min(Math.max(page, 1), Math.max(pageCount, 1)),
      title: title.slice(0, 200),
      level,
    });
  }
  // 依頁碼排序（同頁時依層級，父層在前）
  cleaned.sort((a, b) => a.page - b.page || a.level - b.level);
  // 同一頁、同一標題只保留一筆
  const seen = new Set();
  return cleaned.filter((b) => {
    const key = `${b.page}|${b.level}|${b.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 將扁平清單依 level 組成樹狀結構 */
export function buildTree(bookmarks) {
  const root = { children: [] };
  const stack = [root]; // stack[i] 是目前第 i 層（root 為第 0 層）的最後一個節點
  for (const b of bookmarks) {
    const node = { ...b, children: [] };
    // 不允許跳層：若目前只有到第 k 層，level 最多為 k+1
    const level = Math.min(b.level, stack.length);
    while (stack.length > level) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root;
}

export function addOutline(PDFLib, pdfDoc, bookmarks, { openLevels = 1 } = {}) {
  const { PDFName, PDFNumber, PDFHexString, PDFNull } = PDFLib;
  const ctx = pdfDoc.context;
  const pages = pdfDoc.getPages();
  const normalized = normalizeBookmarks(bookmarks, pages.length);
  if (!normalized.length) return 0;

  const tree = buildTree(normalized);
  const outlinesRef = ctx.nextRef();

  // 遞迴建立項目，回傳 { first, last, count }
  function build(parentRef, nodes, depth) {
    const refs = nodes.map(() => ctx.nextRef());
    let visible = 0;
    nodes.forEach((n, i) => {
      const dict = ctx.obj({});
      dict.set(PDFName.of('Title'), PDFHexString.fromText(n.title)); // UTF-16BE，支援中文
      dict.set(PDFName.of('Parent'), parentRef);
      if (i > 0) dict.set(PDFName.of('Prev'), refs[i - 1]);
      if (i < nodes.length - 1) dict.set(PDFName.of('Next'), refs[i + 1]);

      const page = pages[n.page - 1];
      // /XYZ left top zoom：跳到該頁最上方，維持目前縮放
      dict.set(
        PDFName.of('Dest'),
        ctx.obj([page.ref, PDFName.of('XYZ'), PDFNull, PDFNumber.of(page.getHeight()), PDFNull]),
      );

      if (n.children.length) {
        const sub = build(refs[i], n.children, depth + 1);
        dict.set(PDFName.of('First'), sub.first);
        dict.set(PDFName.of('Last'), sub.last);
        // 正數 = 預設展開，負數 = 預設收合
        const open = depth < openLevels;
        dict.set(PDFName.of('Count'), PDFNumber.of(open ? sub.count : -sub.count));
        if (open) visible += sub.count;
      }
      ctx.assign(refs[i], dict);
      visible += 1;
    });
    return { first: refs[0], last: refs[refs.length - 1], count: visible };
  }

  const top = build(outlinesRef, tree.children, 0);
  const outlines = ctx.obj({ Type: 'Outlines', First: top.first, Last: top.last, Count: top.count });
  ctx.assign(outlinesRef, outlines);

  pdfDoc.catalog.set(PDFName.of('Outlines'), outlinesRef);
  pdfDoc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
  return normalized.length;
}
