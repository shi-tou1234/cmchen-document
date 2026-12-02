'use strict';
/*
 * PDF 原生批注导入（v29 新增）。
 *
 * 只做一件事：把 PDF 文件里已经存在的标准批注对象（/Annots）读出来，映射成
 * Trove 自己的标注形状，交给现有的保存 / 列表 / 导出链路，不另建一套数据。
 *
 * 映射范围（第一版）：
 *   Highlight / Underline / Squiggly / StrikeOut → mark（带 kind 区分子类型）
 *   Text（便签图标）                            → note
 *   FreeText                                   → text
 *   Ink（手绘）                                 → pen，一条笔画一个形状
 *   Square                                     → rect
 *   Line                                       → line
 *
 * 刻意不做的：
 *   - 已经扁平化进页面内容的“批注”无法从 /Annots 恢复，getAnnotations() 读不到；
 *   - 回复关系（/IRT）按 id 记成 shape.replyTo，列表里显示「↳ 回复」标记；
 *     不重排成嵌套树；
 *   - Popup / Stamp / Polygon / Circle 等第一版跳过，计入 skipped 而不是静默丢弃。
 *
 * v1.6：扁平化那一半补上了。Trove 自己导出的「带标注副本」会把原始 shapes 作为
 * 附件写进 PDF（trove-annotations.json），导入时先读这份附件——数据是我们写的，
 * id / 颜色 / 评论 / 子类型都在，不需要从绘制结果里反推。外部工具扁平化的 PDF
 * 仍然只能靠 /Annots，那部分确实无法恢复。
 *
 * 坐标：PDF 用户空间（左下原点）→ 页面单位坐标（左上原点），统一走
 * PageViewport.convertToViewportPoint，页面旋转和
 * CropBox 由 PDF.js 自己处理，不手写三角函数。
 */
const NativeAnnos = window.NativeAnnos = (() => {
  const TEXTUAL = new Set(['Highlight', 'Underline', 'Squiggly', 'StrikeOut']);
  const KIND = { Underline: 'underline', Squiggly: 'squiggly', StrikeOut: 'strike' };
  const DEFAULTS = {
    Highlight: '#ffd84d', Underline: '#e05a4f', Squiggly: '#e05a4f', StrikeOut: '#e05a4f',
    Text: '#ffe082', FreeText: '#3b3b3b', Ink: '#d64541', Square: '#8a7f6a', Line: '#8a7f6a',
  };
  const MAX_SHAPES = 5000;

  function hexOf(c) {
    if (!c || !c.length) return '';
    return '#' + [0, 1, 2].map((i) => ('0' + Math.max(0, Math.min(255, c[i] | 0)).toString(16)).slice(-2)).join('');
  }

  function boxOf(points) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const p of points) {
      if (!p || !isFinite(p.x) || !isFinite(p.y)) continue;
      if (p.x < x1) x1 = p.x;
      if (p.y < y1) y1 = p.y;
      if (p.x > x2) x2 = p.x;
      if (p.y > y2) y2 = p.y;
    }
    if (x1 === Infinity) return null;
    return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
  }

  function viewportPoints(vp, points) {
    const convert = (x, y) => {
      const [left, top] = vp.convertToViewportPoint(x, y);
      return { x: left, y: top };
    };
    if (!points?.length) return [];
    if (typeof points[0] !== 'number') return points.map((point) => convert(point.x, point.y));
    const result = [];
    for (let i = 0; i + 1 < points.length; i += 2) result.push(convert(points[i], points[i + 1]));
    return result;
  }

  function overlap(a, b) {
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return ox > 0.5 && oy > 0.5;
  }

  // 文本项 → 页面单位坐标里的外框。PDF.js 的 transform 是「文本空间 → PDF 用户空间」，
  // 乘 viewport 的变换才是屏幕坐标；高度取变换后的字号，宽度 PDF.js 已按字号展开。
  function itemBox(it, vp, pdfjsLib) {
    const tr = it.transform;
    if (!tr || tr.length < 6) return null;
    const h = Math.hypot(tr[2], tr[3]) || it.height || 0;
    const x = tr[4], y = tr[5] - h;
    const w = Math.abs(it.width || 0);
    if (!(w > 0 && h > 0)) return null;
    let a, b;
    try {
      if (pdfjsLib && pdfjsLib.Util && pdfjsLib.Util.transform) {
        const m = pdfjsLib.Util.transform(vp.transform, tr);
        const vh = Math.hypot(m[2], m[3]);
        const p1 = { x: m[4], y: m[5] - vh };
        const p2 = { x: m[4] + w * (vp.scale || 1), y: m[5] };
        return { x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y), w: Math.abs(p2.x - p1.x), h: Math.abs(p2.y - p1.y) };
      }
      const p1 = vp.convertToViewportPoint(x, y);
      const p2 = vp.convertToViewportPoint(x + w, y + h);
      a = p1; b = p2;
    } catch (_) { return null; }
    return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1]) };
  }

  // 高亮底下的原文：拿 PDF.js 的文本层按矩形相交取，取不到就留空（不阻断导入）
  function textUnder(rects, tc, vp, pdfjsLib) {
    if (!tc || !Array.isArray(tc.items) || !rects.length) return '';
    const parts = [];
    for (const it of tc.items) {
      if (!it || !it.str) continue;
      const b = itemBox(it, vp, pdfjsLib);
      if (!b) continue;
      if (rects.some((r) => overlap(r, b))) parts.push(it.str);
    }
    return parts.join('').replace(/\s+/g, ' ').trim();
  }

  function convertOne(a, vp, tc, pdfjsLib) {
    const sub = a.subtype;
    if (!sub) return null;
    const color = hexOf(a.color) || DEFAULTS[sub] || '#ffd84d';
    const rects = () => {
      const points = a.quadPoints;
      const quads = [];
      if (typeof points?.[0] === 'number') {
        for (let i = 0; i + 7 < points.length; i += 8) quads.push(points.subarray?.(i, i + 8) || points.slice(i, i + 8));
      } else if (Array.isArray(points)) quads.push(...points);
      const boxes = quads.map((quad) => boxOf(viewportPoints(vp, quad))).filter((box) => box?.w > 0.5 && box.h > 0.5);
      if (boxes.length) return boxes;
      const box = boxOf(viewportPoints(vp, a.rect));
      return box?.w > 0.5 && box.h > 0.5 ? [box] : [];
    };
    // PDF.js 3.x 把评论 / 作者放在 contentsObj / titleObj 里（不是 contents / title），
    // 两者都兼容一下，老版本或自定义探针传进来的扁平字段也能读。
    const contentsObj = a.contentsObj && a.contentsObj.str;
    const comment = String(contentsObj || a.contents || '').trim();
    const authorObj = a.titleObj && a.titleObj.str;
    const author = String(authorObj || a.title || '').trim();
    if (TEXTUAL.has(sub)) {
      const rs = rects();
      if (!rs.length) return null;
      const text = textUnder(rs, tc, vp, pdfjsLib);
      const sh = {
        tool: 'mark', color, rects: rs, text, comment, tags: [],
        nativeId: String(a.id || ''), nativeType: sub,
      };
      if (KIND[sub]) sh.kind = KIND[sub];
      return sh;
    }
    if (sub === 'Text') {
      const rect = boxOf(viewportPoints(vp, a.rect));
      if (!rect) return null;
      return {
        tool: 'note', color, width: 1, at: { x: rect.x, y: rect.y },
        text: comment, tags: [], nativeId: String(a.id || ''), nativeType: sub,
      };
    }
    if (sub === 'FreeText') {
      const rect = boxOf(viewportPoints(vp, a.rect));
      if (!rect) return null;
      const { x, y, h } = rect;
      return {
        tool: 'text', color, at: { x, y: y + Math.min(4, h * 0.1) },
        size: Math.max(8, Math.min(36, Math.round(h * 0.7) || 14)),
        text: comment, tags: [], nativeId: String(a.id || ''), nativeType: sub,
      };
    }
    if (sub === 'Ink') {
      const strokes = Array.isArray(a.inkLists) && a.inkLists.length ? a.inkLists : [];
      const w = (a.borderStyle && a.borderStyle.width) || 2;
      const shapes = [];
      strokes.forEach((stroke, i) => {
        const pts = viewportPoints(vp, stroke).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
        if (!pts.length) return;
        shapes.push({
          tool: 'pen', color, width: Math.max(1, Math.min(12, w)), pts, tags: [],
          nativeId: String(a.id || '') + (strokes.length > 1 ? '#' + i : ''), nativeType: sub,
        });
      });
      return shapes.length ? shapes : null;
    }
    if (sub === 'Square') {
      const rect = boxOf(viewportPoints(vp, a.rect));
      if (!rect) return null;
      return {
        tool: 'rect', color, width: (a.borderStyle && a.borderStyle.width) || 2,
        a: { x: rect.x, y: rect.y },
        b: { x: rect.x + rect.w, y: rect.y + rect.h },
        tags: [], nativeId: String(a.id || ''), nativeType: sub,
      };
    }
    if (sub === 'Line' && a.lineCoordinates?.length >= 4) {
      const p1 = vp.convertToViewportPoint(a.lineCoordinates[0], a.lineCoordinates[1]);
      const p2 = vp.convertToViewportPoint(a.lineCoordinates[2], a.lineCoordinates[3]);
      return {
        tool: 'line', color, width: (a.borderStyle && a.borderStyle.width) || 2,
        a: { x: p1[0], y: p1[1] }, b: { x: p2[0], y: p2[1] },
        tags: [], nativeId: String(a.id || ''), nativeType: sub,
      };
    }
    return null;
  }

  async function scanPage(pdfDoc, n, pdfjsLib) {
    const page = await pdfDoc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const raw = await page.getAnnotations({ intent: 'display' });
    const list = (raw || []).filter((a) => a && !a.hidden);
    let tc = null;
    if (list.some((a) => TEXTUAL.has(a.subtype))) {
      try { tc = await page.getTextContent(); } catch (_) { tc = null; }
    }
    const shapes = [];
    const counts = {};
    let skipped = 0;
    for (const a of list) {
      let got;
      try { got = convertOne(a, vp, tc, pdfjsLib); } catch (_) { got = null; }
      const arr = Array.isArray(got) ? got : (got ? [got] : []);
      if (!arr.length) { skipped++; continue; }
      counts[a.subtype] = (counts[a.subtype] || 0) + arr.length;
      const author = String((a.titleObj && a.titleObj.str) || a.title || '').trim();
      for (const sh of arr) {
        // 作者与原生时间戳只用于展示，不参与布局
        if (author) sh.author = author;
        if (a.modificationDate) sh.nativeDate = String(a.modificationDate);
        // 回复关系（/IRT）：PDF.js 把它解析成父批注的 id（与 nativeId 同一套 ref 格式），
        // 存下这层关系，批注列表 / 标注库就能显示「回复」层级。
        if (a.inReplyTo) sh.replyTo = String(a.inReplyTo);
        shapes.push(sh);
        if (shapes.length >= MAX_SHAPES) break;
      }
      if (shapes.length >= MAX_SHAPES) break;
    }
    return { page: n, shapes, counts, skipped };
  }

  async function scan(pdfDoc, opts) {
    const o = opts || {};
    if (!pdfDoc) return { pages: [], counts: {}, total: 0, skipped: 0, pagesScanned: 0 };
    const pdfjsLib = window.pdfjsLib;
    const max = Math.min(pdfDoc.numPages, o.maxPages || pdfDoc.numPages);
    const pages = [];
    const counts = {};
    let total = 0, skipped = 0;
    for (let n = 1; n <= max; n++) {
      // 调用方传入的 stale()（文档已切换 / 已关闭）：立即停手，别再解析后面的页
      if (o.stale && o.stale()) break;
      let r;
      try { r = await scanPage(pdfDoc, n, pdfjsLib); } catch (_) { continue; }
      skipped += r.skipped;
      for (const k of Object.keys(r.counts)) counts[k] = (counts[k] || 0) + r.counts[k];
      if (r.shapes.length) { pages.push({ page: n, shapes: r.shapes }); total += r.shapes.length; }
      if (total >= MAX_SHAPES) break;
    }
    return { pages, counts, total, skipped, pagesScanned: max };
  }

  function existingIds(annos) {
    const set = new Set();
    for (const list of annos.values()) {
      for (const sh of (list || [])) {
        if (!sh) continue;
        if (sh.nativeId) set.add(sh.nativeId);
        // 稳定 id 也要算：从「带内嵌数据的副本」恢复时，形状是我们自己写的，
        // 未必有 nativeId；只按 nativeId 去重会让同一批批注导一次多一份。
        if (sh.id) set.add('id:' + sh.id);
      }
    }
    return set;
  }

  function merge(scanned, annos) {
    const seen = existingIds(annos);
    let added = 0, skipped = 0;
    for (const entry of (scanned.pages || [])) {
      const arr = annos.get(entry.page) || [];
      for (const sh of entry.shapes) {
        const keys = [];
        if (sh.nativeId) keys.push(sh.nativeId);
        if (sh.id) keys.push('id:' + sh.id);
        if (keys.some((k) => seen.has(k))) { skipped++; continue; }
        for (const k of keys) seen.add(k);
        arr.push(sh);
        added++;
      }
      if (arr.length) annos.set(entry.page, arr);
    }
    return { added, skipped };
  }

  // ---------- 扁平化批注的恢复 ----------
  // 「带标注副本」导出时会把原始 shapes 作为附件塞进 PDF（trove-annotations.json）。
  // 扁平化之后 /Annots 是空的，但那批数据还在文件里，所以副本是可恢复的——
  // 这正是原生导入一直做不到的那一半。
  const EMBED_NAME = 'trove-annotations.json';

  async function readEmbedded(pdfDoc) {
    if (!pdfDoc || typeof pdfDoc.getAttachments !== 'function') return null;
    let files = null;
    try { files = await pdfDoc.getAttachments(); } catch (_) { return null; }
    if (!files) return null;
    const entries = files instanceof Map ? [...files] : Object.entries(files);
    const found = entries.find(([id]) => id === EMBED_NAME)
      || entries.find(([, file]) => /^trove-annotations/.test(String(file?.filename || '')));
    if (!found) return null;
    const [id, file] = found;
    try {
      const bytes = file.content || await pdfDoc.getAttachmentContent(id);
      if (!bytes) return null;
      const text = new TextDecoder('utf-8').decode(bytes);
      const data = JSON.parse(text);
      if (!data || !Array.isArray(data.pages)) return null;
      const pages = [];
      let total = 0;
      for (const entry of data.pages) {
        const n = Math.max(1, Math.round(Number(entry && entry.page) || 0));
        const shapes = (Array.isArray(entry && entry.shapes) ? entry.shapes : [])
          .filter((sh) => sh && typeof sh === 'object' && sh.tool);
        if (!shapes.length) continue;
        pages.push({ page: n, shapes });
        total += shapes.length;
      }
      if (!total) return null;
      return { pages, total, exportedAt: data.exportedAt || '', sourcePath: data.sourcePath || '' };
    } catch (_) { return null; }
  }

  // 真正写进当前文档：扫描 → 合并 → 重绘 → 落盘。返回统计，供界面与回归断言使用。
  async function run(opts) {
    const s = window.App && App.state;
    if (!s || !s.pdfDoc || s.mode !== 'pdf') return { ok: false, error: '没有打开的 PDF' };
    // R01：App.state 是共享单例——扫描的 await 期间用户可能切到别的文档，
    // 之后 s.pdfDoc / s.annos / s.filePath 已经是别人的了。开始时钉住这份文档的
    // 身份，之后每一步 await 都核对；不匹配就取消，绝不把 A 的批注并进 B 的
    // 内存标注或写到 B 的 sidecar。
    const ownerDoc = s.pdfDoc;
    const ownerPath = s.filePath;
    const ownerAnnos = s.annos;
    const stale = () => s.pdfDoc !== ownerDoc || s.filePath !== ownerPath || s.annos !== ownerAnnos;

    // 先看是不是我们自己导出的副本：里面有完整的原始数据，比猜 /Annots 准得多
    const embedded = await readEmbedded(ownerDoc);
    if (stale()) {
      return { ok: false, canceled: true, error: '导入期间文档已切换，已取消；请回到原文档重新导入' };
    }

    let scanned;
    let source = 'native';
    if (embedded) {
      source = 'embedded';
      scanned = {
        pages: embedded.pages.map((p) => ({ page: Math.min(s.numPages, p.page), shapes: p.shapes })),
        counts: {}, total: embedded.total, skipped: 0, pagesScanned: embedded.pages.length,
      };
      for (const entry of scanned.pages) {
        for (const sh of entry.shapes) scanned.counts[sh.tool] = (scanned.counts[sh.tool] || 0) + 1;
      }
    } else {
      scanned = await scan(s.pdfDoc, Object.assign({}, opts, { stale }));
      if (stale()) {
        return { ok: false, canceled: true, error: '导入期间文档已切换，已取消；请回到原文档重新导入' };
      }
    }
    if (!scanned.total) return { ok: true, added: 0, skipped: 0, total: 0, counts: scanned.counts, pages: 0, source };
    const merged = merge(scanned, s.annos);
    if (merged.added) {
      for (const entry of scanned.pages) if (window.Anno && Anno.renderPage) Anno.renderPage(entry.page);
      if (window.App && App.notifyAnnoChanged) App.notifyAnnoChanged();
      else if (window.App && App.flushAnnos) App.flushAnnos();
    }
    return {
      ok: true, added: merged.added, skipped: merged.skipped + scanned.skipped,
      total: scanned.total, counts: scanned.counts, pages: scanned.pages.length, source,
    };
  }

  // 打开文档后的提示：只扫描前若干页，避免 400 页文档一打开就全量解析。
  // 不自动写入，等用户点「导入 PDF 批注」。
  async function hint() {
    const s = window.App && App.state;
    if (!s || !s.pdfDoc || s.mode !== 'pdf') return { ok: false };
    const key = s.filePath || s.fileName;
    if (!key || (hint.seen && hint.seen.has(key))) return { ok: false };
    if (!hint.seen) hint.seen = new Set();
    hint.seen.add(key);
    const ownerDoc = s.pdfDoc;
    const ownerPath = s.filePath;
    const stale = () => s.pdfDoc !== ownerDoc || s.filePath !== ownerPath;
    // 内嵌数据优先：这是 Trove 自己导出的副本，恢复能力比 /Annots 强
    const embedded = await readEmbedded(ownerDoc);
    if (stale()) return { ok: false };
    if (embedded) {
      if (window.App && App.toast) {
        App.toast('这份副本内嵌了 ' + embedded.total + ' 条批注数据（导出时留下的），点「导入 PDF 批注」可完整恢复', 6000);
      }
      return { ok: true, total: embedded.total, source: 'embedded' };
    }
    const scanned = await scan(s.pdfDoc, { maxPages: Math.min(30, s.numPages), stale });
    // 提示只属于原文档（R01）：扫描期间切走了就不 toast，别把 A 的批注提示盖到 B 上
    if (stale()) return { ok: false };
    if (!scanned.total) return { ok: true, total: 0 };
    const kinds = Object.keys(scanned.counts).map((k) => k + ' ' + scanned.counts[k]).join('、');
    if (window.App && App.toast) App.toast('这份 PDF 自带 ' + scanned.total + ' 条批注（' + kinds + '），可在「批注」面板点「导入 PDF 批注」', 6000);
    return { ok: true, total: scanned.total, counts: scanned.counts, source: 'native' };
  }

  return { scan, merge, import: run, hint, readEmbedded, _convertOne: convertOne, _textUnder: textUnder };
})();
