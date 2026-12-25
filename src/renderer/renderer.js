'use strict';

// 进入文献库时延后加载 PDF.js，第一个 PDF 打开时共用一次初始化。
let pdfJsLoading;
function loadPdfJs() {
  if (!pdfJsLoading) {
    pdfJsLoading = import('./pdfjs/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL('pdfjs/pdf.worker.min.mjs', document.baseURI).href;
      window.pdfjsLib = lib;
      return lib;
    }).catch((err) => { pdfJsLoading = null; throw err; });
  }
  return pdfJsLoading;
}

function pdfDocumentOptions(data) {
  const assets = new URL('../../node_modules/pdfjs-dist/', document.baseURI);
  return {
    data,
    cMapUrl: new URL('cmaps/', assets).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('standard_fonts/', assets).href,
    iccUrl: new URL('iccs/', assets).href,
    wasmUrl: new URL('wasm/', assets).href,
    canvasMaxAreaInBytes: 48 * 1024 * 1024,
  };
}

const $ = (id) => document.getElementById(id);

// 工具快捷键（v18：工具常驻一排，顺手给每个工具一个字母键）
const TOOL_KEYS = {
  v: 'image', p: 'pen', h: 'highlight', l: 'line',
  r: 'rect', a: 'arrow', t: 'text', n: 'note', e: 'eraser',
  o: 'ellipse', d: 'triangle', s: 'smart',   // 圆 / 三角 / 一笔成型；印章已从工具栏退役
};

const App = window.App = {
  state: {
    pdfDoc: null,
    mode: 'pdf',         // v27：pdf = PDF.js；rich = 其它文档转成的安全 HTML
    richPages: null,     // 富文档页面 [{title,html}]
    itemKey: '',
    item: null,          // 从文献库打开时带出的条目（复制引用用）
    citation: '',
    sourceBytes: null,   // Uint8Array，导出副本时回传给主进程
    numPages: 0,
    currentPage: 1,
    scaleMode: 'page-width',
    scale: 1,            // 已解析的实际缩放倍数
    unitMaxW: 1, unitMaxH: 1,
    fileName: '',
    filePath: '',
    viewMode: 'scroll',    // v22：scroll 连续滚动 / page 单页翻页 / spread 双页对开
    perPageZoom: false,    // 双页模式下两页各自缩放（只缩放鼠标所指的那一页）
    pageZoom: new Map(),   // pageNum -> 页级缩放倍数（仅对开 + perPageZoom 时有效）
    rotation: 0,           // v34：整篇文档的视图旋转 0/90/180/270（只改显示，不改原文件）
    split: false,          // v34：分屏参考视图（用户偏好，富文档时自动隐藏）
    refPage: 1,            // v34：参考视图页码
    refPath: '',           // 2026-10-29：对照视图挂的另一篇文献（空 = 用当前文档的另一页）
    refName: '',
    refAlign: false,
    refDoc: null,          // 对照文档的 PDFDocumentProxy（与主文档相互独立）
    refDocPages: 0,
    annos: new Map(),    // pageNum -> shape[]
    rendered: new Map(), // pageNum -> bool
    visible: new Set(),  // 当前视口内的页
    textCache: new Map(), // pageNum -> TextItem[]
    ocrPages: null,
    ocrRestore: null,
    pdfSource: null,
    styleCache: new Map(), // pageNum -> textContent.styles（取 ascent / fontFamily 用）
    search: { query: '', results: [], rects: new Map(), hits: [], hitIndex: -1 }, // rects: pageNum -> [{x,y,w,h}]
    sj: { byPage: new Map(), builtTo: 0 },  // 智能跳转：按页存的跨页行缓存 page → [{page,text,x,y,w,h,idx}]
    manualRefs: {},
    bookmarks: [],   // 用户书签 [{page, at, label}]，存标注 sidecar
    bookmarksReady: null,   // 这一份文档的书签读盘 promise（首次操作前要等它）
    // 这一份文档的标注读盘结果：{ status: 'unknown'|'ok'|'missing'|'broken', annoPath, error }
    // broken 时必须禁止自动保存与归档——内存里现在这份「空标注」并不是磁盘上的真相，
    // 拿它去 flush 等于把还能人工修复的原文件换掉（第六轮审核 R6-01）。
    annoState: { status: 'unknown', annoPath: '', error: '' },
  },
  tabs: [],          // v12：多标签页会话（内存里保留原始字节，切换不重新读盘）
  activeTabId: null,
  tabSeq: 0,
  els: {},
  io: null,   // 预渲染观察器（视口上下 600px 提前渲染）
  vo: null,   // 可见性观察器（真实视口，决定「当前页」）
  richVO: null, // 富文档的当前页观察器
  pageEl: (n) => document.getElementById('page-' + n),
};

// ---------- 尺寸 / 缩放 ----------
function availW() { return Math.max(200, App.els.viewer.clientWidth - 32); }
function availH() { return Math.max(200, App.els.viewer.clientHeight - 32); }

// 没有打开文档时，页宽 / 页高还是占位值 1，算缩放会得到 941 倍这种废数
function hasDoc(s) { return !!(s.pdfDoc || (s.richPages && s.richPages.length)); }

// ---------- 视图旋转（v34） ----------
// 约定：标注、选区、搜索高亮、图片位置全部仍按「未旋转页面坐标」存。
// 旋转只发生在 .page-rot 这一层：画布 / 文本层 / 两个标注层一起转。
// 因此：改旋转 = 换布局槽尺寸 + 换 CSS transform，数据层一行都不用动。
function normRot(r) {
  const n = Math.round((Number(r) || 0) / 90) * 90;
  return ((n % 360) + 360) % 360;
}
// 旋转 90/270 时页面外框宽高互换；缩放必须按互换后的尺寸算，否则「适应宽度」会算出界
function effDims(w, h, rot) {
  return normRot(rot) % 180 ? { w: h, h: w } : { w, h };
}
// 未旋转页面坐标 → 旋转后布局槽内的偏移（不依赖 DOM，用于平滑滚动期间的定位）
function unitToSlotOffset(pageEl, ux, uy) {
  const u = pageEl._unit || { w: 0, h: 0 };
  const s = App.state.scale || 1;
  const rot = normRot(App.state.rotation);
  if (rot === 90) return { x: (u.h - uy) * s, y: ux * s };
  if (rot === 180) return { x: (u.w - ux) * s, y: (u.h - uy) * s };
  if (rot === 270) return { x: uy * s, y: (u.w - ux) * s };
  return { x: ux * s, y: uy * s };
}

// 客户端坐标 → 页面单位坐标。PDF 页走标注 SVG 的逆 CTM：缩放、CSS 旋转都自动算进去。
// 富文档没有旋转，仍按页面矩形 + CSS zoom 换算（getScreenCTM 对 zoom 的处理各版本不一致，别赌）。
function clientToUnit(pageEl, clientX, clientY) {
  if (!pageEl) return { x: 0, y: 0 };
  const s = App.state;
  if (s.mode !== 'rich') {
    const svg = pageEl.querySelector('.anno') || pageEl.querySelector('.anno-base');
    const ctm = svg && svg.getScreenCTM ? svg.getScreenCTM() : null;
    if (ctm) {
      const p = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
      return { x: p.x, y: p.y };
    }
  }
  const r = pageEl.getBoundingClientRect();
  const z = s.scale || 1;
  return { x: (clientX - r.left) / z, y: (clientY - r.top) / z };
}
App.clientToUnit = clientToUnit;
App.unitToSlotOffset = (pageEl, ux, uy) => unitToSlotOffset(pageEl, ux, uy);

// ---------- 页级缩放（双页各自放大） ----------
// 全局 scale 是「按窗口算出来的基准」，pageZoom 是「这一页在基准上再乘多少」。
// 单页 / 连续模式一律当 1，只有「双页对开 + 独立缩放」时才会出现非 1 的值。
function pageZoomOf(n) {
  const z = App.state.pageZoom.get(n);
  return Number.isFinite(z) && z > 0 ? z : 1;
}
function pageScale(n) { return (App.state.scale || 1) * pageZoomOf(n); }
App.pageScale = pageScale;
App.pageZoomOf = pageZoomOf;

function perPageZoomActive() {
  const s = App.state;
  return !!s.perPageZoom && s.mode !== 'rich' && effectiveViewMode() === 'spread';
}
App.perPageZoomActive = perPageZoomActive;

function clearPageZoom() {
  if (App.state.pageZoom.size) App.state.pageZoom.clear();
}
App.clearPageZoom = clearPageZoom;

function computeScale() {
  const s = App.state;
  if (!hasDoc(s)) return 1;
  if (s.mode === 'rich') {
    if (s.scaleMode === 'page-actual') return 1;
    if (s.scaleMode === 'page-width') return availW() / 900;
    if (s.scaleMode === 'page-fit') return Math.min(availW() / 900, availH() / 1200);
    return parseFloat(s.scaleMode) || 1;
  }
  if (s.scaleMode === 'page-actual') return 1;
  const d = effDims(s.unitMaxW, s.unitMaxH, s.rotation);
  // 双页对开：两页并排，一页只占约半幅宽（再扣掉页间距）
  const half = (s.viewMode === 'spread') ? Math.max(160, (availW() - 24) / 2) : availW();
  if (s.scaleMode === 'page-width') return half / d.w;
  if (s.scaleMode === 'page-fit') return Math.min(half / d.w, availH() / d.h);
  return parseFloat(s.scaleMode) || 1;
}

// 「当前这一版布局是按多高的视口算出来的」。
// 尺寸连续变化时（拖窗口边缘），ResizeObserver 会连报好几个尺寸，但页面尺寸要等重排才变；
// 这段时间里视口高度已经变了、页面还是旧的 —— 算视线中心必须用「布局所属的那一版高度」，
// 用最新高度会算到一个并不存在的中间状态上，连续拖动就会越拖越偏。
let layoutViewerH = 0;

// 布局：设置每页 CSS 尺寸（占位稳定，滚动不跳动），重排已渲染页
function applyLayout() {
  const s = App.state;
  if (!hasDoc(s)) { App.els.zoom.textContent = '—'; return; }
  s.scale = computeScale();
  if (s.mode === 'rich') {
    // 富文档用 CSS zoom：字号、表格、图片一起缩放，滚动高度由浏览器自动算
    const host = $('doc-view');
    if (host) host.style.zoom = String(s.scale);
    App.els.zoom.textContent = Math.round(s.scale * 100) + '%';
    return;
  }
  const mode = effectiveViewMode();
  for (let n = 1; n <= s.numPages; n++) {
    const el = App.pageEl(n);
    if (!el) continue;
    const u = el._unit;
    const d = effDims(u.w, u.h, s.rotation);
    // 页级缩放：双页独立缩放时两页可以各是各的大小，所以尺寸必须逐页算
    const ps = pageScale(n);
    const w = Math.round(d.w * ps), h = Math.round(d.h * ps);
    // 外层 .page = 旋转后的布局槽；内层 .page-rot = 未旋转的页面本体
    el.style.width = w + 'px';
    el.style.height = h + 'px';
    const rotEl = el.querySelector('.page-rot');
    if (rotEl) {
      rotEl.style.width = Math.round(u.w * ps) + 'px';
      rotEl.style.height = Math.round(u.h * ps) + 'px';
      // 不旋转时（绝大多数场合）不要挂 transform：一个 transform 会让每页多出一个
      // 合成层，滚动时要为它单独做一次合成；旋转 0° 时居中偏移本来就是 0，
      // 直接摆到页面左上角，画出来的位置一模一样。
      if (normRot(s.rotation) === 0) {
        rotEl.style.left = '0px';
        rotEl.style.top = '0px';
        rotEl.style.transform = 'none';
      } else {
        rotEl.style.left = '50%';
        rotEl.style.top = '50%';
        rotEl.style.transform = 'translate(-50%, -50%) rotate(' + normRot(s.rotation) + 'deg)';
      }
    }
    const base = el.querySelector('.anno-base'), anno = el.querySelector('.anno');
    for (const svg of [base, anno]) { if (svg) { svg.style.width = Math.round(u.w * ps) + 'px'; svg.style.height = Math.round(u.h * ps) + 'px'; } }
    // 文本层 / 搜索高亮层 / 朗读高亮层与 SVG 同策略：内部用单位坐标，外层用 scale 拉伸
    for (const cls of ['.textlayer', '.hl-layer', '.speech-layer', '.sj-layer']) {
      const ly = el.querySelector(cls);
      if (ly) { ly.style.width = u.w + 'px'; ly.style.height = u.h + 'px'; ly.style.transform = 'scale(' + ps + ')'; }
    }
    // 单页 / 对开模式只重渲染「正在显示」的页：给几百个隐藏页重排位图既慢又没意义
    // （隐藏页真要显示时由 scrollToPage 的 ensurePageRendered 按需补渲染）
    if (s.rendered.get(n) && (mode === 'scroll' || el.classList.contains('is-current'))) {
      if (Math.abs((el._renderScale || 0) - ps) > 1e-4) renderPageNum(n);
    }
  }
  App.els.zoom.textContent = Math.round(s.scale * 100) + '%';
  layoutViewerH = App.els.viewer ? App.els.viewer.clientHeight : 0;
}

// ---------- 懒渲染 ----------
// 正在渲染的页（任务未结束）。回收不能只看 rendered=true：
// 快速跳页时上一组的任务还在跑，rendered 仍是 false，但它们已经分配了画布（R02）。
const activeRenders = new Set();
const rasterSizes = new Map();
const MAX_PAGE_PIXELS = 8_000_000;
const MAX_CACHED_PIXELS = 26_000_000;
let rasterPixels = 0;

function pageRaster(viewport, budget = MAX_PAGE_PIXELS) {
  const scale = Math.min(window.devicePixelRatio || 1,
    Math.sqrt(budget / (viewport.width * viewport.height)), 8192 / Math.max(viewport.width, viewport.height));
  return {
    width: Math.max(1, Math.floor(viewport.width * scale)),
    height: Math.max(1, Math.floor(viewport.height * scale)),
    transform: scale === 1 ? null : [scale, 0, 0, scale, 0, 0],
  };
}

function untrackRaster(n) {
  rasterPixels -= rasterSizes.get(n) || 0;
  rasterSizes.delete(n);
}

function trackRaster(n, pixels) {
  untrackRaster(n);
  if (rasterPixels + pixels > MAX_CACHED_PIXELS && App.state.viewMode === 'scroll') {
    const view = App.els.viewer.getBoundingClientRect();
    for (const page of rasterSizes.keys()) {
      if (activeRenders.has(page) || page === App.state.currentPage) continue;
      const bounds = App.pageEl(page)?.getBoundingClientRect();
      if (bounds && (bounds.bottom <= view.top || bounds.top >= view.bottom)) freePage(page);
      if (rasterPixels + pixels <= MAX_CACHED_PIXELS) break;
    }
  }
  rasterSizes.set(n, pixels);
  rasterPixels += pixels;
}

function clearRasters() {
  activeRenders.clear();
  rasterSizes.clear();
  rasterPixels = 0;
}

/*
 * 渲染串行化（滚动流畅度的关键）。
 * 早先滚动时观察器一回调就直接开渲染：连续滚动会同时挂起好几页的 pdf.js 任务，
 * 每页都要同步改一次画布尺寸（分配 + 清空几百万像素）再开画 —— 主线程被几份工作
 * 交替抢用，滚轮就变成「一卡一卡」。
 * 现在统一排进队列，最多两页并行，并按「离视口最近」优先。
 * 页面盒子（.page 的宽高）是布局时就定死的，晚几十毫秒出图不会让页脚跳动。
 */
const renderQueue = [];
let renderRunning = 0;
// 同时在画的上限：1 会让「当前页 + 搭档页」这类场景排成串（低帧率环境下两页要等两轮），
// 3 以上又会回到多份光栅化抢主线程的老问题。2 是这两头的折中。
const RENDER_MAX_CONCURRENT = 2;

function renderPageNum(n) {
  const s = App.state;
  if (s.mode !== 'pdf') return;
  const el = App.pageEl(n);
  if (!el || !el._pdfPage) return;
  if (el._task) return;                                  // 这一页已经在画了
  if (renderQueue.indexOf(n) < 0) renderQueue.push(n);
  pumpRenderQueue();
}

function pumpRenderQueue() {
  while (renderQueue.length && renderRunning < RENDER_MAX_CONCURRENT) {
    // 队列里可能积压了好几页（快速滚动 / 快速跳页时）：先画「离视口最近」的那一页。
    // 用视口距离而不是 currentPage：后者来自观察器，切换模式或快速滚动时会滞后，
    // 拿它排序会把用户正看着的那一页排到最后。
    const vr = App.els.viewer ? App.els.viewer.getBoundingClientRect() : null;
    const dist = (n) => {
      const el = App.pageEl(n);
      if (!el) return Infinity;
      if (vr) {
        const r = el.getBoundingClientRect();
        if (r.bottom < vr.top) return vr.top - r.bottom;
        if (r.top > vr.bottom) return r.top - vr.bottom;
        return 0;   // 在视口里
      }
      return Math.abs(n - (App.state.currentPage || 1));
    };
    let bi = 0;
    for (let i = 1; i < renderQueue.length; i++) {
      if (dist(renderQueue[i]) < dist(renderQueue[bi])) bi = i;
    }
    const n = renderQueue.splice(bi, 1)[0];
    const el = App.pageEl(n);
    if (!el || !el._pdfPage || el._task) continue;
    renderRunning++;
    startRender(n, el);                                  // 完成回调里继续 pump
  }
}

function startRender(n, el) {
  const s = App.state;
  const ps = pageScale(n);
  const viewport = el._pdfPage.getViewport({ scale: ps });
  const canvas = el.querySelector('canvas');
  const raster = pageRaster(viewport);
  trackRaster(n, raster.width * raster.height);
  canvas.width = raster.width;
  canvas.height = raster.height;
  canvas.style.width = Math.floor(viewport.width) + 'px';
  canvas.style.height = Math.floor(viewport.height) + 'px';
  const ctx = canvas.getContext('2d');
  if (el._task) { try { el._task.cancel(); } catch (_) {} }
  const gen = loadSeq;   // 切文档后旧任务的回写必须作废，否则会把新文档的页标成已渲染（空白页）
  const task = el._pdfPage.render({
    canvasContext: ctx, viewport,
    transform: raster.transform,
  });
  el._task = task;
  activeRenders.add(n);
  if (n === s.currentPage) buildTextLayer(n);
  task.promise.then(() => {
    // 过期任务（页面已被释放 / 已被新一轮渲染替换 / 已换文档）：不许把离屏页重新标成已渲染
    if (el._task !== task || gen !== loadSeq) return;
    el._task = null;
    activeRenders.delete(n);
    s.rendered.set(n, true);
    el._renderScale = ps;   // 记下这张位图是按多大的缩放画的，缩放变了要重画
    scheduleTextLayer(n, el);   // 预渲染页的文字层留到空闲时间
    paintSearchHl(n);       // 若该页有搜索命中，画高亮
  }).catch((err) => {
    if (el._task === task && gen === loadSeq) { el._task = null; activeRenders.delete(n); }
    // 只把「主动取消」当正常；其余错误必须冒出来，否则会出现「页面永远空白」这类静默故障
    const msg = err && err.message ? err.message : String(err);
    if (!/cancel/i.test(msg)) console.error('[render] page ' + n + ' failed:', msg);
  }).then(() => {
    // 无论成功、取消还是换文档，都必须把名额还回去，否则后面的页永远排不上
    renderRunning = Math.max(0, renderRunning - 1);
    pumpRenderQueue();
  });
}

// 诊断用：渲染队列的实时状态（探针 / 排障时看「某一页为什么一直没画出来」）
App.renderQueueState = () => ({
  running: renderRunning,
  queue: renderQueue.slice(),
  queued: renderQueue.length,
  active: Array.from(activeRenders),
  freePending: Array.from(freeTimers.keys()),
  bitmapPixels: rasterPixels,
});

// 文本层（可选中 / 可朗读的透明文字）延后一点点铺：一页几百个 span + 一次强制重排，
// 铺在渲染完成的同一个回调里，等于「刚出图又卡一下」，连续滚动时尤其明显。
// 延后上限 200ms：空闲就立刻铺，正忙也不会拖到用户想选字时还没铺上。
function scheduleTextLayer(n, page) {
  const run = () => { if (App.pageEl(n) === page) buildTextLayer(n); };
  if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 200 });
  else setTimeout(run, 120);
}

function freePage(n) {
  if (App.state.mode !== 'pdf') return;
  const q = renderQueue.indexOf(n);
  if (q >= 0) renderQueue.splice(q, 1);   // 还没开始画就不用画了
  cancelFreePage(n);
  const el = App.pageEl(n);
  if (!el) return;
  if (el._task) { try { el._task.cancel(); } catch (_) {} el._task = null; }
  activeRenders.delete(n);
  untrackRaster(n);
  const canvas = el.querySelector('canvas');
  if (canvas) { canvas.width = 0; canvas.height = 0; }
  el._renderScale = 0;
  App.state.rendered.set(n, false);
}

/*
 * 位图的延迟回收（回滚抖动）。
 * 早先一离开 600px 预渲染区就立刻 canvas.width = 0。小幅来回滚动（回看上一行、
 * 滚过页边界又退回来）会让同一页反复「释放 → 重新渲染」，每次都是一次完整光栅化，
 * 手感就是滚动时断断续续地卡。
 * 现在晚 900ms 再放，期间这一页回到视野就直接取消释放。
 */
const freeTimers = new Map();
function freePageSoon(n) {
  if (freeTimers.has(n)) return;
  freeTimers.set(n, setTimeout(() => {
    freeTimers.delete(n);
    // 到点再确认一次，三条都要挡住（每一条都是「这页现在还在用」的正当理由）：
    //   1) 单页 / 对开模式下由 freePagesExcept 统一管回收，别在这里插手；
    //   2) 观察器可能已经不更新了（刚切过模式），inView 会过期 —— 正在显示的页不能放；
    //   3) 已经排队或在画：放掉画布等于把刚开的任务取消，页面就永远空白。
    if (App.state.viewMode !== 'scroll') return;
    if (activeRenders.has(n)) { freePageSoon(n); return; }
    const el = App.pageEl(n);
    if (el && (el.dataset.inView === '1' || el.classList.contains('is-current'))) return;
    if (renderQueue.indexOf(n) >= 0) return;
    freePage(n);
  }, 900));
}
function cancelFreePage(n) {
  const t = freeTimers.get(n);
  if (t) { clearTimeout(t); freeTimers.delete(n); }
}

// 「这一页现在以正确尺寸渲染好了吗」：位图被释放过、或缩放变了（页级缩放各不相同），
// 都要补一次。只看 rendered 标志会留下「切回双页时这一页还是旧的清晰度」的空白/糊字。
function ensurePageRendered(n) {
  const el = App.pageEl(n);
  if (!el || !el._pdfPage) return;
  const ps = pageScale(n);
  if (!App.state.rendered.get(n) || Math.abs((el._renderScale || 0) - ps) > 1e-4) renderPageNum(n);
}

// 两个观察器分工明确，不能混用：
//   App.io —— 预渲染：视口上下 600px 内的页块提前渲染，远离时释放位图内存
//   App.vo —— 当前页：以真实视口(rootMargin 0)为准，取视口里最靠上的一页
// 早先只有一个观察器，既预渲染又更新页码，于是「还在 600px 预渲染区里」的下一页
// 也把页码带跑了：状态栏页码提前跳、记住的阅读位置也跟着错。
function setupObserver() {
  App.io = new IntersectionObserver((entries) => {
    // 单页 / 双页对开模式下不用观察器管渲染（隐藏/显示的快照乱序会把刚渲染的页又释放掉），
    // 那边由 scrollToPage 自己负责。
    if (App.state.viewMode !== 'scroll') return;
    for (const e of entries) {
      const n = +e.target.dataset.page;
      if (e.isIntersecting) {
        e.target.dataset.inView = '1';
        cancelFreePage(n);
        if (!App.state.rendered.get(n)) renderPageNum(n);
      } else {
        e.target.dataset.inView = '0';
        // 远离视口的页释放位图内存（标注在 SVG 层，不受影响）—— 延迟放，避免来回滚动时反复重画
        freePageSoon(n);
      }
    }
  }, { root: App.els.viewer, rootMargin: '600px 0px' });

  App.vo = new IntersectionObserver((entries) => {
    if (App.state.viewMode !== 'scroll') return;
    for (const e of entries) {
      const n = +e.target.dataset.page;
      if (e.isIntersecting) App.state.visible.add(n);
      else App.state.visible.delete(n);
    }
    syncCurrentPage();
  }, { root: App.els.viewer, rootMargin: '0px 0px' });
}

// 把视口附近的页渲染出来（从单页模式切回连续滚动时用）
function renderVisiblePages() {
  const vr = App.els.viewer.getBoundingClientRect();
  for (let n = 1; n <= App.state.numPages; n++) {
    const el = App.pageEl(n);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom < vr.top - 900 || r.top > vr.bottom + 900) continue;
    if (!App.state.rendered.get(n)) renderPageNum(n);
  }
}

// 当前页 = 视口内最靠上的一页（上一页还露着边就仍算上一页，与常见阅读器一致）
function syncCurrentPage() {
  const s = App.state;
  if (!s.visible.size) return;
  let top = Infinity;
  for (const n of s.visible) if (n < top) top = n;
  if (top !== Infinity) updateCurrentPage(top);
}

function updateCurrentPage(n) {
  if (n !== App.state.currentPage) {
    App.state.currentPage = n;
    App.els.pageInput.value = String(n);
    syncActiveTab();
    schedulePageReport();
    markCurrentThumb();
    scheduleManualReference();
    scheduleRefFollow();   // v34：分屏跟随模式下参考页 = 正文下一页
    scheduleTranslationScroll();
  }
}

// 连续滚动时页码变化很密，去抖后再写盘，避免每次换页都落一次文件
let pageReportTimer = null;
let pendingPageReport = null;
function flushPageReport() {
  clearTimeout(pageReportTimer);
  const report = pendingPageReport;
  pendingPageReport = null;
  if (report && window.pdfBridge?.reportPage) {
    window.pdfBridge.reportPage(report.path, report.page, report.total);
  }
}
function schedulePageReport() {
  clearTimeout(pageReportTimer);
  const { filePath, currentPage, numPages } = App.state;
  pendingPageReport = filePath ? { path: filePath, page: currentPage, total: numPages || 0 } : null;
  pageReportTimer = setTimeout(() => {
    flushPageReport();
    saveSessionNow();
  }, 500);
}

// ---------- 阅读时长统计（Calibre reading stats 式；纯逻辑在 src/readingstats.js） ----------
// 心跳制：每 15 秒记一次「当前文档在读」，增量攒在内存，每 10 次心跳 / 手动触发时
// 与磁盘合并落盘（userData/reading-stats.json，不进 library.json）。
const readingTracker = { pending: null, ticks: 0, lastTick: 0, timer: null, flushing: false };

function readingActive() {
  const s = App.state;
  if (!hasDoc(s) || !s.filePath) return false;
  if (document.hidden || document.visibilityState !== 'visible') return false;
  if (window.LibraryUI && LibraryUI.isOpen()) return false;   // 库覆盖层盖着时不算在读
  return true;
}

function readingTick() {
  const now = Date.now();
  const wasActive = readingActive();
  if (!wasActive) { readingTracker.lastTick = now; return; }
  if (!window.ReadingStats) return;
  const delta = Math.max(0, Math.min(30, Math.round((now - readingTracker.lastTick) / 1000)));
  readingTracker.lastTick = now;
  if (!delta) return;
  if (!readingTracker.pending) readingTracker.pending = ReadingStats.empty();
  ReadingStats.addSpan(readingTracker.pending, now, App.state.filePath, delta);
  if (++readingTracker.ticks % 10 === 0) readingFlush();
}

async function readingFlush() {
  if (readingTracker.flushing || !readingTracker.pending || !window.pdfBridge || !pdfBridge.readingStatsMerge) return;
  readingTracker.flushing = true;
  const pending = readingTracker.pending;
  readingTracker.pending = null;
  let r = null;
  try { r = await pdfBridge.readingStatsMerge(pending); } catch (err) { r = { ok: false, error: String(err && err.message || err) }; }
  if (r && r.ok === false) {
    // 落盘失败：把这段增量合回待写队列，下次心跳继续带上，别直接丢掉
    if (window.ReadingStats && ReadingStats.merge) {
      readingTracker.pending = ReadingStats.merge(readingTracker.pending || ReadingStats.empty(), pending);
    }
    if (!readingTracker.warned) {
      readingTracker.warned = true;
      toast('阅读时长暂时没能保存，稍后会自动重试', 4000);
    }
  } else {
    readingTracker.warned = false;
  }
  readingTracker.flushing = false;
}
// 统计面板打开前先把内存里的增量落盘，别让界面比实际少一段（默认 10 次心跳才落一次）
App.readingFlushNow = () => readingFlush();

function startReadingTracker() {
  if (readingTracker.timer) return;
  readingTracker.lastTick = Date.now();
  readingTracker.timer = setInterval(readingTick, 15000);
  document.addEventListener('visibilitychange', () => {
    // 切走/切回都重置心跳锚点：被遮挡的半段不计入，宁可少记不算错
    readingTracker.lastTick = Date.now();
    if (document.visibilityState !== 'visible') readingFlush();
  });
  window.addEventListener('beforeunload', () => { readingFlush(); });
}

// 测试钩子：直接给当前文档记 N 秒 + 立即落盘，返回合并后的统计
App._readingAddForTest = async function (seconds) {
  const s = App.state;
  if (!s.filePath || !window.ReadingStats) return { ok: false };
  if (!readingTracker.pending) readingTracker.pending = ReadingStats.empty();
  ReadingStats.addSpan(readingTracker.pending, Date.now(), s.filePath, seconds);
  await readingFlush();
  const r = await pdfBridge.readingStatsLoad();
  return { ok: true, stats: r && r.stats };
};
App._readingStatsAgg = function (stats, today) {
  return window.ReadingStats ? ReadingStats.aggregate(stats || ReadingStats.empty(), { nDays: 84, today: today || undefined }) : null;
};

// ---------- 阅读会话（v33：restoreTabs） ----------
// 标签变动 / 翻页 / 关窗时把轻量清单（路径 + 页码，不含文档字节）交给主进程存 session.json。
// 页码恢复以库 / 最近打开里记的为准，这里只是兜底。
function sessionTabs() {
  const tabs = [];
  for (const t of App.tabs) {
    if (!t.filePath) continue;
    tabs.push({
      path: t.filePath, name: t.fileName || '',
      kind: t.kind === 'rich' ? 'rich' : 'pdf',
      itemKey: t.itemKey || '', page: Math.max(1, Math.floor(+t.page || 1)),
      rotation: normRot(t.rotation || 0),
      refPage: Math.max(1, Math.floor(+t.refPage || 1)),
      refPath: t.refPath || '', refName: t.refName || '', refAlign: !!t.refAlign,
    });
  }
  const cur = currentTab();
  return { tabs, active: (cur && cur.filePath) || App.state.filePath || '' };
}
function saveSessionNow() {
  try {
    // R06：启动恢复进行中不能写会话——标签只开了一半时渲染/翻页触发的保存，
    // 会把「部分恢复」的清单写回源快照，丢掉还没恢复的记录。
    if (sessionRestoring) return;
    if (window.pdfBridge && window.pdfBridge.saveSession) window.pdfBridge.saveSession(sessionTabs());
  } catch (_) {}
}
let sessionSaveTimer = null;
let sessionRestoring = false;
function scheduleSessionSave() {
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(saveSessionNow, 600);
}
function saveReadingPositionNow() {
  flushPageReport();
  saveSessionNow();
}
window.addEventListener('pagehide', saveReadingPositionNow);

// ---------- 载入 PDF ----------
// 载入代际号：快速切标签/连续打开时，两个 loadPdf 可能交错。
// 旧的那次 await 晚回来时会把新文档 destroy 掉再把自己设成当前文档。
let loadSeq = 0;
let displayedTabId = null;
const pdfOcrBySource = new WeakMap();  // 当前打开的标签复用 OCR 结果，磁盘缓存随索引管理
const pdfOcrLoaded = new WeakSet();

function restorePdfOcr(s, source, seq) {
  if (!s.filePath || !s.pdfSource || pdfOcrLoaded.has(source)) return null;
  const pages = s.ocrPages;
  return window.pdfBridge.readPdfOcr({ path: s.filePath, source: s.pdfSource }).then((saved) => {
    if (seq !== loadSeq || pages !== s.ocrPages) return;
    pdfOcrLoaded.add(source);
    for (const [key, items] of Object.entries(saved || {})) {
      const n = Number(key);
      if (pages.has(n) || n < 1 || n > s.numPages || !Array.isArray(items)) continue;
      pages.set(n, { items, styles: null });
      s.textCache.delete(n);
      const el = App.pageEl(n);
      if (el && s.rendered.get(n)) {
        Promise.resolve(el._textPromise).then(() => {
          if (seq !== loadSeq || App.pageEl(n) !== el) return;
          el._textPromise = null;
          return buildTextLayer(n);
        }).catch(() => {});
      }
    }
  }).catch(() => {});
}
// 搜索代际号：清空/换词后，旧的异步搜索必须立刻作废，
// 否则它会在 await 之后把结果写回已经清空的状态（幽灵高亮 + 旧结果）。
let searchSeq = 0;
async function loadPdf(data, fileName, smoke, meta) {
  const s = App.state;
  const m = meta || {};
  const my = ++loadSeq;
  // 换文档就把在跑的重排任务作废：它读的是上一份的页，留着只会串内容
  if (reflow.busy || reflow.open) reflowCancel();
  // 这里**不**重置 s.annoState：此刻屏幕上的还是上一份文档，它的标注状态仍然有效。
  // 提前重置会让「打开下一份」时被保存保护判成「标注还没读完」而取消（R-v1.6c-02）；
  // 真正的重置发生在 startAnnoRestore()——新文档成为当前文档的那一刻。
  // 这次加载是为哪个标签开的：结尾回写标签时要用它，不能拿「此刻的活动标签」凑合
  const tabId = App.activeTabId;
  // v9：切文档前先停掉朗读，别让上一篇的声音念着新一篇的文字
  if (App.speakStop) App.speakStop();
  let task;
  try {
    setStatus('解析中…');
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    // PDF.js 会把传入 data 的底层 ArrayBuffer 转移给 worker，转移后原数组变成 detached。
    // 「导出副本」还要在主线程拿原始字节，所以传给 pdfjs 一份副本，bytes 自己留着。
    const pdfjs = await loadPdfJs();
    if (my !== loadSeq) return;
    task = pdfjs.getDocument(pdfDocumentOptions(bytes.slice()));
    const pdfDoc = await task.promise;
    // 已经有更新的载入开始了：这份文档直接丢弃，别去 destroy 新文档
    if (my !== loadSeq) { try { await pdfDoc.loadingTask.destroy(); } catch (_) {} return; }
    // 销毁是异步的，而 await 期间共享的 s.pdfDoc / s.refDoc 可能已经被更新的载入换成别的文档。
    // 所以先把「要销毁的旧实例」抓在手里，恢复后不再从共享状态读它们。
    const prevPdf = s.pdfDoc;
    const prevRef = s.refDoc;
    // 切主文档时对照文档也要换：先作废还在跑的对照加载（它们要挂的是即将消失的旧文档），
    // 再销毁旧对照。放在销毁等待之前，新的主文档加载会自己再 ++，不会被这一跳误伤。
    refLoadSeq++;
    if (prevPdf) { try { await prevPdf.loadingTask.destroy(); } catch (_) {} }
    // 关键：销毁等待结束后必须再校验一次代际。等待期间用户可能又打开了 C 并已完成加载，
    // 旧调用在这里不退出的话会把已经显示的 C 换回 B，结尾的 syncActiveTab 还会把
    // C 的标签路径改成 B（第三轮审核 P2）。
    if (my !== loadSeq) { try { await pdfDoc.loadingTask.destroy(); } catch (_) {} return; }
    if (prevRef) { try { await prevRef.loadingTask.destroy(); } catch (_) {} }
    if (my !== loadSeq) { try { await pdfDoc.loadingTask.destroy(); } catch (_) {} return; }
    // 目标标签已经没了（关掉了它、或关掉了最后一个标签）：这次加载没有归宿。
    // 代际检查挡不住「关标签」——关标签不一定递增 loadSeq，所以这里再确认一次（R-v1.6d-03）。
    if (tabId && !tabById(tabId)) { try { await pdfDoc.loadingTask.destroy(); } catch (_) {} return; }
    s.refDoc = null;
    s.refDocPages = 0;
    ref.live = null;

    // 重置
    displayedTabId = tabId;
    s.mode = 'pdf';
    s.richPages = null;
    s.pdfDoc = pdfDoc;
    s.sourceBytes = bytes;
    const source = tabById(tabId)?.data || bytes;
    s.ocrPages = pdfOcrBySource.get(source) || new Map();
    pdfOcrBySource.set(source, s.ocrPages);
    s.numPages = pdfDoc.numPages;
    s.currentPage = 1;
    s.rotation = normRot(m.rotation || 0);   // v34：标签 / 会话里记的视图旋转
    s.refPage = Math.max(1, Math.floor(+m.refPage || +m.startPage || 1));
    s.refPath = m.refPath || '';
    s.refName = m.refName || '';
    s.refAlign = !!m.refAlign;
    s.fileName = fileName || '';
    s.filePath = m.filePath || '';
    s.pdfSource = tabById(tabId)?.source || m.source || null;
    s.ocrRestore = null;
    s.itemKey = m.itemKey || '';
    s.item = m.item || null;
    s.citation = m.citation || '';
    s.annos = new Map();
    s.rendered = new Map();
    s.pageZoom = new Map();   // 页级缩放属于上一份文档，不能跨文档
    clearRasters();   // 上一份文档的渲染任务随 pdfDoc 作废，别留在回收名单里
    s.visible = new Set();
    s.textCache = new Map();
    s.styleCache = new Map();
    s.ocrRestore = restorePdfOcr(s, source, my);
    s.search = { query: '', results: [], rects: new Map(), hits: [], hitIndex: -1 };
    s.sj = { byPage: new Map(), builtTo: 0 };   // 智能跳转行缓存随文档作废
    s.bookmarks = [];
    s.manualRefs = {};
    s.bookmarksReady = null;
    searchSeq++;              // 作废上一份文档还在跑的搜索
    if (window.Anno && Anno.reset) Anno.reset();  // 撤销栈不能跨文档
    $('sb-outline')._done = false;
    $('sb-thumbs')._docId = null;
    document.body.classList.add('has-doc');
    document.body.classList.remove('rich-doc');
    const rv = $('doc-view');
    if (rv) { rv.hidden = true; rv.innerHTML = ''; }
    if (App.els.pages) App.els.pages.hidden = false;
    App.els.pageCount.textContent = '/ ' + pdfDoc.numPages;
    App.els.pageInput.max = String(pdfDoc.numPages);
    App.els.fileName.textContent = s.fileName;
    if (window.pdfBridge.setTitle) window.pdfBridge.setTitle(s.fileName);
    if (App.io) App.io.disconnect();
    if (App.vo) App.vo.disconnect();
    // 上一份文档遗留的渲染队列 / 待释放定时器一律作废：它们的页码指向的是旧文档的页。
    // renderRunning 不在这里复位——在跑的那个任务结束时自己会还名额（提前复位会让
    // 新旧两份文档的渲染同时进行）。
    renderQueue.length = 0;
    for (const t of freeTimers.values()) clearTimeout(t);
    freeTimers.clear();
    // 观察器必须先于页面块建立：buildPageBlocks 里会对每个页块调用 observe()，
    // 早先顺序颠倒导致首次加载时 App.io 仍为 null —— 一个元素都没被观察，
    // 滚轮滚动时后续页面永不渲染（◀▶/页码框因 scrollToPage 内部会强制渲染而看不出来）。
    setupObserver();
    // 建页块本身也有 await（逐页 getPage）。期间又开了别的文档时，页面容器已经被
    // 新加载接管，这里必须立刻收手，别把旧文档的页块塞进新文档的容器里。
    const built = await buildPageBlocks(pdfDoc, my);
    if (!built || my !== loadSeq) return;
    if (s.filePath) window.pdfBridge.warmReadingTranslation?.();
    syncSplitPane({ relayout: false });   // 先定分屏宽度，再算「适应宽度」，避免首屏缩放跳一下
    applyLayout();
    // 阅读方式（连续滚动 / 单页 / 对开）跟着设置走
    applyViewModeClass();
    applyPageVisibility(s.currentPage);
    const start = Math.min(pdfDoc.numPages, Math.max(1, m.startPage || 1));
    s.startPage = start;
    scrollToPage(start, true);
    setStatus(`${s.fileName} · 共 ${pdfDoc.numPages} 页`);
    // 打开了文档，说明用户已经上手了，把那条提示收掉
    const hint = $('hint-bar');
    if (hint && !hint.hidden) {
      hint.hidden = true;
      try { window.pdfBridge.setSettings && window.pdfBridge.setSettings({ hintSeen: true }); } catch (_) {}
    }
    if (start > 1) toast(`已回到上次阅读的第 ${start} 页`);
    if (start > 1 && window.pdfBridge.reportPage) window.pdfBridge.reportPage(s.filePath, start);
    if (window.LibraryUI) window.LibraryUI.hide(); // 进入阅读，收起库覆盖层
    updateViewModeUI();  // 阅读方式按钮的激活态 / 双页独立缩放是否可用
    updateToLibButton(); // 这份文档在不在库里
    startAnnoRestore(s.filePath);   // 恢复该文件上次保存的标注（异步，不阻塞首屏）
    // v29：PDF 自带的批注不自动写入，只提示一次；用户点「导入 PDF 批注」才合并
    if (window.NativeAnnos) NativeAnnos.hint().catch(() => {});
    refreshSidebar();           // 侧栏若开着，立刻按新文档重建

    // 只回写给「这次加载」对应的标签：拿 currentTab() 凑合时，
    // 一旦活动标签已经不是它，就会把别人的路径改成这份文档的。
    if (!tabId || App.activeTabId === tabId) {
      syncActiveTab({ page: start, fileName: s.fileName, filePath: s.filePath });
    }
    renderTabs();
    if (smoke) runSmoke(fileName);
  } catch (err) {
    if (task && s.pdfDoc?.loadingTask !== task) await task.destroy().catch(() => {});
    // 已经被更新的加载取代：失败信息不要盖掉新文档的状态栏
    if (my !== loadSeq) return;
    App.lastLoadError = String(err && err.stack || err);
    console.error(err);
    setStatus('打开失败：' + (err && err.message ? err.message : err));
    if (smoke) window.pdfBridge.reportSmoke({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

// ---------- 载入富文档（v27：Word / PPT / Excel / Markdown / EPUB 等） ----------
// 主进程已经把文档转成安全 HTML；这里只负责分页展示、缩放、搜索与页码。
function richPageHtml(p, i, total) {
  const title = String(p.title || '');
  return '<article class="doc-page" id="page-' + (i + 1) + '" data-page="' + (i + 1) + '">' +
    (title ? '<header class="doc-page-title">' + escHtml(title) + '</header>' : '') +
    '<div class="doc-page-body">' + String(p.html || '') + '</div>' +
    '<footer class="doc-page-foot">' + (i + 1) + ' / ' + total + '</footer>' +
    '</article>';
}

function setupRichObserver() {
  if (App.richVO) { try { App.richVO.disconnect(); } catch (_) {} }
  App.richVO = new IntersectionObserver((entries) => {
    if (effectiveViewMode() !== 'scroll') return;
    for (const e of entries) {
      const n = +e.target.dataset.page;
      if (e.isIntersecting) App.state.visible.add(n);
      else App.state.visible.delete(n);
    }
    syncCurrentPage();
  }, { root: App.els.viewer, rootMargin: '0px 0px' });
  for (let n = 1; n <= App.state.numPages; n++) {
    const el = App.pageEl(n);
    if (el) App.richVO.observe(el);
  }
}

function loadRichDoc(payload) {
  const s = App.state;
  const my = ++loadSeq;
  const tabId = App.activeTabId;
  if (reflow.busy || reflow.open) reflowCancel();   // 重排只服务 PDF，切到富文档就收掉
  s.annoState = { status: 'unknown', annoPath: '', error: '' };
  s.annoBrokenNotified = false;
  try {
    if (s.pdfDoc) { s.pdfDoc.loadingTask.destroy().catch(() => {}); }
    // 富文档没有分屏：对照文档一并释放，别让它挂在内存里
    refLoadSeq++;
    if (s.refDoc) { s.refDoc.loadingTask.destroy().catch(() => {}); }
    s.refDoc = null; s.refDocPages = 0; s.refPath = ''; s.refName = ''; s.refAlign = false;
    if (App.io) { try { App.io.disconnect(); } catch (_) {} }
    if (App.vo) { try { App.vo.disconnect(); } catch (_) {} }

    const pages = Array.isArray(payload.pages) ? payload.pages : [];
    displayedTabId = tabId;
    s.mode = 'rich';
    s.pdfDoc = null;
    s.sourceBytes = null;
    s.ocrPages = null;
    s.ocrRestore = null;
    s.pdfSource = null;
    s.rotation = 0;   // 旋转只对 PDF 生效；富文档保持正向
    s.richPages = pages;
    s.numPages = Math.max(1, pages.length);
    s.currentPage = 1;
    s.fileName = payload.fileName || '';
    s.filePath = payload.filePath || '';
    s.itemKey = payload.itemKey || '';
    s.item = payload.item || null;
    s.citation = payload.citation || '';
    s.annos = new Map();
    s.rendered = new Map();
    s.pageZoom = new Map();
    clearRasters();   // 上一份文档的渲染任务随 pdfDoc 作废，别留在回收名单里
    s.visible = new Set();
    s.textCache = new Map();
    s.styleCache = new Map();
    s.search = { query: '', results: [], rects: new Map(), hits: [], hitIndex: -1 };
    searchSeq++;
    if (window.Anno && Anno.reset) Anno.reset();
    $('sb-outline')._done = false;
    $('sb-thumbs')._docId = null;

    document.body.classList.add('has-doc', 'rich-doc');
    const pagesHost = $('pages');
    if (pagesHost) { pagesHost.hidden = true; pagesHost.innerHTML = ''; }
    const host = $('doc-view');
    if (host) {
      host.hidden = false;
      host.innerHTML = pages.map((p, i) => richPageHtml(p, i, pages.length)).join('');
      // v9.5：富文档页也挂标注层（和 PDF 页同一套两个 SVG）。
      // 不设 viewBox → 用户单位就是页面 CSS 像素；页面因图片加载变高时标注不会漂，
      // 缩放由 #doc-view 的 CSS zoom 统一处理，标注天然跟着放大缩小。
      for (const pageEl of host.querySelectorAll('.doc-page')) {
        const n = +pageEl.dataset.page;
        const base = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        base.setAttribute('class', 'anno-base');
        const anno = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        anno.setAttribute('class', 'anno');
        pageEl.appendChild(base);
        pageEl.appendChild(anno);
        if (window.Anno) window.Anno.attachPage(pageEl, n, anno);
        pageEl._unit = { w: pageEl.offsetWidth || 900, h: pageEl.offsetHeight || 1200 };
      }
    }
    App.els.pageCount.textContent = '/ ' + s.numPages;
    App.els.pageInput.max = String(s.numPages);
    App.els.fileName.textContent = s.fileName;
    if (window.pdfBridge.setTitle) window.pdfBridge.setTitle(s.fileName);

    setupRichObserver();
    syncSplitPane({ relayout: false });   // 富文档不显示参考视图，把宽度还给正文
    applyLayout();
    applyViewModeClass();
    applyPageVisibility(s.currentPage);
    const start = Math.min(s.numPages, Math.max(1, +payload.startPage || 1));    s.startPage = start;
    // 等页面插入后再定位，scrollIntoView 才有布局可算（隐藏窗口里 rAF 不触发，用 setTimeout 兜底）
    setTimeout(() => {
      if (my === loadSeq) scrollToPage(start, true);
    }, 0);
    setStatus(`${s.fileName} · ${payload.format || '文档'} · 共 ${s.numPages} 页`);
    const hint = $('hint-bar');
    if (hint && !hint.hidden) {
      hint.hidden = true;
      try { window.pdfBridge.setSettings && window.pdfBridge.setSettings({ hintSeen: true }); } catch (_) {}
    }
    if (start > 1) toast(`已回到上次阅读的第 ${start} 页`);
    if (start > 1 && window.pdfBridge.reportPage) window.pdfBridge.reportPage(s.filePath, start);
    if (window.LibraryUI) window.LibraryUI.hide();
    updateViewModeUI();  // 富文档没有对开：把双页按钮弱化、藏起独立缩放
    updateToLibButton();
    startAnnoRestore(s.filePath);   // 富文档的标注也按文件路径存取，和 PDF 一致
    refreshSidebar();
    syncActiveTab({ page: start, fileName: s.fileName, filePath: s.filePath });
    renderTabs();
  } catch (err) {
    App.lastLoadError = String(err && err.stack || err);
    console.error(err);
    setStatus('打开失败：' + (err && err.message ? err.message : err));
  }
}

// ---------- 多标签页（v12） ----------
// 每个标签保留原始字节和页码；切换时重载当前阅读区，不重新读盘。
// 关闭标签只关阅读会话，不删 PDF、不删标注文件。
function tabById(id) { return App.tabs.find((t) => t.id === id) || null; }
// 注意：侧栏也有一个 activeTab()（返回 outline/thumbs/annos），这里用 currentTab() 区分。
function currentTab() { return tabById(App.activeTabId); }

function syncActiveTab(extra) {
  // 新标签开始加载时，画面和页码仍可能属于刚离开的标签。
  const t = tabById(displayedTabId);
  if (!t) return;
  t.page = Math.max(1, App.state.currentPage || t.page || 1);
  if (App.state.fileName) t.fileName = App.state.fileName;
  if (App.state.filePath) t.filePath = App.state.filePath;
  t.rotation = normRot(App.state.rotation || 0);
  if (App.state.split) t.refPage = Math.max(1, App.state.refPage || 1);
  t.refPath = App.state.refPath || '';
  t.refName = App.state.refName || '';
  t.refAlign = !!App.state.refAlign;
  if (extra) Object.assign(t, extra);
}

function makeTab(payload) {
  if (payload.kind === 'rich' || (Array.isArray(payload.pages) && !payload.data)) {
    return {
      id: 'tab-' + (++App.tabSeq),
      kind: 'rich',
      deferred: !!payload.deferred,
      fileName: payload.fileName || '未命名文档',
      filePath: payload.filePath || '',
      itemKey: payload.itemKey || '',
      item: payload.item || null,
      citation: payload.citation || '',
      pages: payload.pages || [],
      format: payload.format || '',
      page: Math.max(1, Math.floor(+payload.startPage || 1)),
      rotation: 0,
      refPage: Math.max(1, Math.floor(+payload.startPage || 1)),
      refPath: payload.refPath || '',
      refName: payload.refName || '',
      refAlign: !!payload.refAlign,
    };
  }
  const raw = payload.data;
  const data = payload.deferred ? null : (raw instanceof Uint8Array ? raw : new Uint8Array(raw));
  return {
    id: 'tab-' + (++App.tabSeq),
    kind: 'pdf',
    source: payload.source || null,
    deferred: !!payload.deferred,
    fileName: payload.fileName || '未命名.pdf',
    filePath: payload.filePath || '',
    itemKey: payload.itemKey || '',
    item: payload.item || null,
    citation: payload.citation || '',
    data,
    page: Math.max(1, Math.floor(+payload.startPage || 1)),
    rotation: normRot(payload.rotation || 0),
    refPage: Math.max(1, Math.floor(+payload.refPage || payload.startPage || 1)),
    refPath: payload.refPath || '',
    refName: payload.refName || '',
    refAlign: !!payload.refAlign,
  };
}

function renderTabs() {
  const bar = $('tabbar'), host = $('tabs');
  if (!bar || !host) return;
  bar.hidden = App.tabs.length === 0;
  host.innerHTML = App.tabs.map((t) =>
    '<div class="tab' + (t.id === App.activeTabId ? ' active' : '') + '" data-tab-id="' + t.id + '" title="' + escHtml(t.filePath || t.fileName) + '">' +
    '<span class="tab-title">' + escHtml(t.fileName || '未命名.pdf') + '</span>' +
    '<button class="tab-x" data-tab-close="' + t.id + '" title="关闭标签页">✕</button>' +
    '</div>').join('');
  scheduleSessionSave();   // v33：标签增删 / 切换后同步会话清单
}

async function loadTab(tab) {
  if (!tab) return;
  App.activeTabId = tab.id;
  if (tab.deferred) {
    const my = ++loadSeq;
    setStatus('正在打开 ' + tab.fileName + '…');
    let payload;
    try {
      payload = await window.pdfBridge.openDocPath({ path: tab.filePath, page: tab.page });
    } catch (error) {
      payload = { ok: false, error: error.message };
    }
    if (my !== loadSeq || tab.id !== App.activeTabId || tabById(tab.id) !== tab) return;
    if (!payload?.ok) {
      const previous = tabById(displayedTabId);
      if (previous) App.activeTabId = previous.id;
      const message = '打开失败：' + (payload?.error || '文档不可读');
      setStatus(message);
      toast(message);
      renderTabs();
      return;
    }
    tab.deferred = false;
    tab.itemKey = payload.itemKey || '';
    tab.item = payload.item || null;
    tab.citation = payload.citation || '';
    tab.format = payload.format || '';
    tab.pages = payload.pages;
    tab.data = payload.data;
    tab.source = payload.source || null;
  }
  if (tab.kind === 'rich') {
    loadRichDoc({
      ok: true, kind: 'rich', pages: tab.pages, fileName: tab.fileName, filePath: tab.filePath,
      itemKey: tab.itemKey, item: tab.item, citation: tab.citation, format: tab.format,
      startPage: tab.page,
    });
    return;
  }
  loadPdf(tab.data, tab.fileName, false, {
    filePath: tab.filePath, itemKey: tab.itemKey, item: tab.item, citation: tab.citation,
    startPage: tab.page, rotation: tab.rotation, refPage: tab.refPage,
    refPath: tab.refPath || '', refName: tab.refName || '', refAlign: !!tab.refAlign,
  });
}

async function switchTab(id, page) {
  const t = tabById(id);
  if (!t) return;
  if (id === App.activeTabId) {
    if (t.deferred) {
      if (page) t.page = Math.max(1, Math.floor(+page || 1));
      return loadTab(t);
    }
    if (page) scrollToPage(page, false, true);
    return;
  }
  syncActiveTab();
  const previous = App.activeTabId;
  if (!(await flushBeforeLeave('切换标签')) || previous !== App.activeTabId || !tabById(id)) return;
  if (page) t.page = Math.max(1, Math.floor(+page || 1));
  loadTab(t);
}

function closeDocument() {
  const s = App.state;
  if (reflow.busy || reflow.open) reflowCancel();
  // 作废还没落地的加载：closeDocument 之后又有一份文档「加载完成」是最坏的情况——
  // 标签已经没了，正文却重新出现（R-v1.6d-03）。代际一加，所有在途的加载都会在
  // 下一个 await 检查点自行退出。
  loadSeq++;
  displayedTabId = null;
  // 关掉文档：会话一并注销，之后的在途请求不再被解析到任何路径上；
  // 凭据也一起清空，免得「已经关掉的文档」还能被当成当前文档放行保存。
  dropAnnoSession(annoRestore);
  dropAnnoSession(annoDoc);
  annoDoc = { path: '', gen: -1, sid: '', paths: null };
  annoRestore = { gen: -1, path: '', sid: '', paths: null, promise: null };
  s.annoState = { status: 'unknown', annoPath: '', error: '' };
  s.annoBrokenNotified = false;
  if (s.pdfDoc) { s.pdfDoc.loadingTask.destroy().catch(() => {}); }
  refLoadSeq++;
  if (s.refDoc) { s.refDoc.loadingTask.destroy().catch(() => {}); }
  s.refDoc = null; s.refDocPages = 0; s.refPath = ''; s.refName = ''; s.refAlign = false;
  if (App.io) { try { App.io.disconnect(); } catch (_) {} }
  if (App.vo) { try { App.vo.disconnect(); } catch (_) {} }
  if (App.richVO) { try { App.richVO.disconnect(); } catch (_) {} }
  if (window.Anno && Anno.reset) Anno.reset();   // 撤销栈不能跨文档
  if (App.speakStop) App.speakStop();            // v9：关文档别再念上一篇
  searchSeq++;
  s.pdfDoc = null; s.sourceBytes = null; s.ocrPages = null; s.ocrRestore = null; s.pdfSource = null; s.numPages = 0; s.currentPage = 1;
  s.mode = 'pdf'; s.richPages = null; s.itemKey = ''; s.item = null; s.citation = '';
  s.fileName = ''; s.filePath = ''; s.startPage = 1;
  s.rotation = 0; s.refPage = 1;
  s.annos = new Map(); s.rendered = new Map(); s.pageZoom = new Map(); clearRasters(); s.visible = new Set(); s.textCache = new Map(); s.styleCache = new Map();
  s.search = { query: '', results: [], rects: new Map(), hits: [], hitIndex: -1 };
  if (App.els.pages) { App.els.pages.innerHTML = ''; App.els.pages.hidden = false; }
  const rv = $('doc-view');
  if (rv) { rv.hidden = true; rv.innerHTML = ''; rv.style.zoom = ''; }
  document.body.classList.remove('has-doc', 'rich-doc');
  // 侧栏三个面板是按文档缓存的，关文档必须一起清空——否则回到空白阅读页
  // 还挂着上一篇的缩略图/目录/批注（refreshSidebar 没有 doc 会直接 return，清不到）。
  const so = $('sb-outline'), st = $('sb-thumbs'), sa = $('sb-annos');
  if (so) { so.innerHTML = ''; so._done = false; }
  if (st) { st.innerHTML = ''; st._docId = null; }
  if (thumbIO) { try { thumbIO.disconnect(); } catch (_) {} thumbIO = null; }
  if (sa) {
    const sr = $('sb-search-results');   // 搜索结果容器是 initSidebar 挂进去的，要保留
    sa.innerHTML = '';
    if (sr) { sr.hidden = true; sr.innerHTML = ''; sa.appendChild(sr); }
  }
  annoQuery = '';
  if (App.els.pageCount) App.els.pageCount.textContent = '/ 0';
  if (App.els.pageInput) { App.els.pageInput.value = '1'; App.els.pageInput.max = '1'; }
  if (App.els.fileName) App.els.fileName.textContent = '';
  if (App.els.zoom) App.els.zoom.textContent = '—';
  syncSplitPane({ relayout: false });   // 没有文档了，参考视图收起（偏好保留）
  updateViewModeUI();
  updateToLibButton();
  setStatus('就绪');
  renderTabs();
  if (window.LibraryUI && window.pdfBridge.isApp) window.LibraryUI.show();
}

async function closeTab(id) {
  let idx = App.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const wasActive = App.tabs[idx].id === App.activeTabId;
  if (wasActive) {
    syncActiveTab();
    if (!(await flushBeforeLeave('切换标签')) || App.activeTabId !== id) return;
    idx = App.tabs.findIndex(t => t.id === id);
    if (idx < 0) return;
  }
  App.tabs.splice(idx, 1);
  if (!App.tabs.length) {
    App.activeTabId = null;
    closeDocument();
    return;
  }
  if (wasActive) {
    const next = App.tabs[Math.min(idx, App.tabs.length - 1)];
    loadTab(next);
  } else renderTabs();
}

// 文献库/菜单/拖拽统一入口。同一路径已经打开时直接切过去，避免开一堆重复标签。
async function openDocument(payload, opts) {
  const o = opts || {};
  if (!payload || !payload.ok) return;
  if (payload.smoke) { loadPdf(payload.data, payload.fileName, true, payload); return; }
  const rich = payload.kind === 'rich' || (Array.isArray(payload.pages) && !payload.data);
  const p = payload.filePath || '';
  const same = p ? App.tabs.find((t) => t.filePath === p) : null;
  if (same && !o.forceNew) {
    if (same.id === App.activeTabId && !same.deferred) {
      if (payload.startPage) scrollToPage(payload.startPage, false, true);
    } else switchTab(same.id, payload.startPage);
    return;
  }
  if (App.state.filePath) {
    const previous = App.activeTabId;
    if (!(await flushBeforeLeave('打开另一份文档')) || previous !== App.activeTabId) return;
    syncActiveTab();
  }
  let tab;
  if (!o.newTab && currentTab()) {
    tab = currentTab();
    if (rich) {
      tab.kind = 'rich';
      tab.pages = payload.pages || [];
      tab.format = payload.format || '';
      tab.data = null;
    } else {
      tab.kind = 'pdf';
      const raw = payload.data;
      tab.data = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      tab.pages = null;
    }
    tab.deferred = false;
    tab.source = rich ? null : (payload.source || null);
    tab.fileName = payload.fileName || tab.fileName;
    tab.filePath = p;
    tab.itemKey = payload.itemKey || '';
    tab.item = payload.item || null;
    tab.citation = payload.citation || '';
    tab.page = Math.max(1, Math.floor(+payload.startPage || 1));
    tab.rotation = normRot(payload.rotation || 0);
    tab.refPage = Math.max(1, Math.floor(+payload.refPage || payload.startPage || 1));
  } else {
    tab = makeTab(payload);
    App.tabs.push(tab);
  }
  App.activeTabId = tab.id;
  if (rich) {
    loadRichDoc(Object.assign({}, payload, {
      startPage: tab.page, filePath: tab.filePath, itemKey: tab.itemKey,
      fileName: tab.fileName, item: tab.item, citation: tab.citation,
    }));
    return;
  }
  loadPdf(tab.data, tab.fileName, false, Object.assign({}, payload, {
    startPage: tab.page, filePath: tab.filePath, itemKey: tab.itemKey,
    item: tab.item, citation: tab.citation,
    rotation: tab.rotation, refPage: tab.refPage,
  }));
}
App.openDocument = openDocument;
App.switchTab = switchTab;
App.closeTab = closeTab;
App.renderTabs = renderTabs;


// 每批读取有限数量的页尺寸，减少长文档与 PDF worker 间的往返等待。
async function buildPageBlocks(pdfDoc, seq) {
  const s = App.state;
  const host = App.els.pages;
  host.replaceChildren();
  const dims = [];
  const batchSize = 16;
  let maxW = 1, maxH = 1;
  for (let n = 1; n <= pdfDoc.numPages; n += batchSize) {
    if (seq !== loadSeq) return false;
    const count = Math.min(batchSize, pdfDoc.numPages - n + 1);
    const pages = await Promise.all(Array.from({ length: count }, (_, i) => pdfDoc.getPage(n + i)));
    if (seq !== loadSeq) return false;
    for (const page of pages) {
      const { width: w, height: h } = page.getViewport({ scale: 1 });
      dims.push({ page, w, h });
      maxW = Math.max(maxW, w);
      maxH = Math.max(maxH, h);
    }
  }
  s.unitMaxW = maxW;
  s.unitMaxH = maxH;
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < dims.length; i++) {
    const n = i + 1, { page, w, h } = dims[i];
    const el = document.createElement('div');
    el.className = 'page';
    el.id = 'page-' + n;
    el.dataset.page = String(n);
    el.style.width = w + 'px'; el.style.height = h + 'px';
    const canvas = document.createElement('canvas');
    const base = mkSvg('anno-base', w, h);
    const anno = mkSvg('anno', w, h);
    const textlayer = document.createElement('div');
    textlayer.className = 'textlayer';
    textlayer.style.width = w + 'px'; textlayer.style.height = h + 'px';
    const hlLayer = document.createElement('div');
    hlLayer.className = 'hl-layer';
    hlLayer.style.width = w + 'px'; hlLayer.style.height = h + 'px';
    // v34：朗读的句级高亮单独一层，不和搜索高亮抢 DOM
    const speechLayer = document.createElement('div');
    speechLayer.className = 'speech-layer';
    speechLayer.style.width = w + 'px'; speechLayer.style.height = h + 'px';
    // 智能跳转的目标高亮层（点引用标记 → 参考文献条目的落点标记）
    const sjLayer = document.createElement('div');
    sjLayer.className = 'sj-layer';
    sjLayer.style.width = w + 'px'; sjLayer.style.height = h + 'px';
    // v34：所有页面内容放进旋转层，.page 只负责占位（旋转 90° 时宽高互换）
    const rot = document.createElement('div');
    rot.className = 'page-rot';
    rot.style.width = w + 'px'; rot.style.height = h + 'px';
    rot.appendChild(canvas); rot.appendChild(base); rot.appendChild(textlayer); rot.appendChild(hlLayer);
    rot.appendChild(speechLayer); rot.appendChild(sjLayer); rot.appendChild(anno);
    el.appendChild(rot);
    el._pdfPage = page; el._unit = { w, h }; el._task = null;
    Anno.attachPage(el, n, anno);
    fragment.appendChild(el);
  }
  host.appendChild(fragment);
  for (const el of host.children) {
    App.io.observe(el);
    if (App.vo) App.vo.observe(el);
  }
  return true;
}

function mkSvg(cls, unitW, unitH) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('viewBox', `0 0 ${unitW} ${unitH}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  return svg;
}

// ---------- 文本层（选中/复制）与全文搜索 ----------
// 取一页的 PDFPageProxy：不要求这一页已经渲染出 DOM。
// 智能跳转/参考文献入库要扫文末的页，而用户此刻多半停在第 1 页——那些页的元素根本
// 还没建，只按 App.pageEl 拿就会一律返回空，参考文献入库于是永远报「没读到参考文献
// （扫描版）」，这是假警报。pdfDoc.getPage 是异步且被 PDF.js 自己缓存的。
async function pdfPageAt(n) {
  const el = App.pageEl(n);
  if (el && el._pdfPage) return el._pdfPage;
  const s = App.state;
  if (!s.pdfDoc) return null;
  try { return await s.pdfDoc.getPage(n); } catch (_) { return null; }
}

async function getTextContent(n) {
  const s = App.state;
  const ocr = s.ocrPages?.get(n);
  if (ocr?.styles) {
    s.styleCache.set(n, ocr.styles);
    return ocr.items;
  }
  if (s.textCache.has(n)) return s.textCache.get(n);
  const doc = s.pdfDoc;
  // 已渲染的页走快路径（一个 tick 都不多等），没渲染的页才去 pdfDoc 现取
  const el = App.pageEl(n);
  let pg = el && el._pdfPage;
  if (!pg) pg = await pdfPageAt(n);
  if (!pg || s.pdfDoc !== doc) return [];
  const tc = await pg.getTextContent();
  if (s.pdfDoc !== doc) return [];
  const recognized = s.ocrPages?.get(n);
  const items = recognized?.items || tc?.items || [];
  s.textCache.set(n, items);
  // styles 里带 ascent（字体上升高度，比例）与 fontFamily：文本层要按它摆盒子，不然盒子会和字错位
  if (recognized && !recognized.styles) recognized.styles = tc?.styles || {};
  if (s.styleCache) s.styleCache.set(n, recognized?.styles || tc?.styles || {});
  return items;
}

function pdfTextBox(item, style, viewport) {
  const tx = window.pdfjsLib.Util.transform(viewport.transform, item.transform);
  const height = Math.hypot(tx[2], tx[3]);
  if (!height || !Number.isFinite(height)) return null;
  let ascent = 0.8;
  if (style && Number.isFinite(style.ascent) && style.ascent > 0) {
    const total = style.ascent + Math.abs(style.descent || 0);
    if (style.descent && total > 0) ascent = style.ascent / total;
    else if (style.ascent <= 1) ascent = style.ascent;
  }
  const angle = Math.atan2(tx[1], tx[0]) + (style?.vertical ? Math.PI / 2 : 0);
  return { left: tx[4] + height * ascent * Math.sin(angle),
    top: tx[5] - height * ascent * Math.cos(angle), height, angle,
    width: Math.max(0, +(style?.vertical ? item.height : item.width) || 0) * viewport.scale };
}

// 铺设可选中文本：span 用单位坐标定位在 .textlayer 里（层本身被 scale 拉伸），
// color 透明 → 平时不挡视觉，浏览器原生选中/Ctrl+C 直接可用。
// 返回 Promise：朗读需要等文本层就绪后按 span 建 Range 做句级高亮。
//
// 几何必须和 PDF 里真实字宽/基线对齐（v36）：
// 只设 font-size 时，回退字体的字宽和 PDF 记录的 advance 能差 10% 以上——span 的盒子
// 要么探出正文，要么只盖住一行的前半段。鼠标按在没有盒子的那半行上，浏览器就当成
// 「按在空白处」，把选区锚点丢到文档开头，于是拖选变成「从第一行一路选到光标处」。
// 所以：宽度用 item.width 反算 scaleX 贴齐，顶边用字体 ascent 摆基线，行高锁 1。
function buildTextLayer(n) {
  const el = App.pageEl(n);
  if (!el || !el._pdfPage) return Promise.resolve();
  if (el._textPromise) return el._textPromise;
  el._textPromise = (async () => {
    try {
      const host = el.querySelector('.textlayer');
      if (!host) return;
      const vp = el._pdfPage.getViewport({ scale: 1 });
      const items = await getTextContent(n);
      if (App.pageEl(n) !== el) return;
      const styles = (App.state.styleCache && App.state.styleCache.get(n)) || {};
      host.classList.toggle('has-text-spacers', !!App.state.ocrPages?.has(n));
      const frag = document.createDocumentFragment();
      const made = [];   // 插进 DOM 之后才量得出自然宽度，先攒着
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (typeof item?.str !== 'string') continue;
        if (!item.str) {
          if (item.hasEOL) frag.appendChild(document.createElement('br'));
          continue;
        }
        const st = styles[item.fontName];
        const box = pdfTextBox(item, st, vp);
        if (!box) continue;
        const span = document.createElement('span');
        span.textContent = item.str;
        span.dataset.item = String(i);   // 朗读按 item 序号回查 span
        if (st && st.fontFamily) span.style.fontFamily = st.fontFamily;
        if (item.dir === 'rtl' || item.dir === 'ltr') span.dir = item.dir;
        span.style.left = box.left + 'px';
        span.style.top = box.top + 'px';
        span.style.fontSize = box.height + 'px';
        span._pdfW = box.width;
        span._ang = box.angle;
        if (!item.str.trim() && box.width > box.height * 1.5) {
          span.classList.add('text-spacer');
          host.classList.add('has-text-spacers');
        }
        frag.appendChild(span);
        if (item.hasEOL) frag.appendChild(document.createElement('br'));
        made.push(span);
      }
      host.replaceChildren(frag);
      // 先一起读自然字宽，再一起改 transform，避免逐字触发布局。
      const widths = made.map((span) => span.offsetWidth);
      for (const [index, span] of made.entries()) {
        const target = span._pdfW;
        const nat = widths[index];
        const sx = target > 0.5 && nat > 0.5 ? target / nat : 1;
        span._hitWidth = target > 0.5 ? target : nat;
        const ang = span._ang;
        const parts = [];
        if (Math.abs(ang) > 0.001) parts.push('rotate(' + ang + 'rad)');
        if (Math.abs(sx - 1) > 0.002) parts.push('scaleX(' + sx.toFixed(4) + ')');
        if (parts.length) span.style.transform = parts.join(' ');
      }
    } catch (error) {
      el._textPromise = null;
      if (App.pageEl(n) === el) console.warn('[text-layer] page ' + n, error);
    }
  })();
  return el._textPromise;
}

// 表格的列间距可能被 PDF.js 作为一个很宽的空格返回，Chromium 的原生拖选在这些页
// 容易跳到错误的行。把鼠标位置先投到实际文本行的中线，再让浏览器求字符偏移。
function pdfTableCaret(page, clientX, clientY, allowGap) {
  const host = page?.querySelector('.textlayer');
  const matrix = page?.querySelector('.anno-base')?.getScreenCTM();
  if (!host || !matrix) return null;
  const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
  const direct = document.elementFromPoint(clientX, clientY)?.closest('span[data-item]:not(.text-spacer)');
  let best;
  const candidates = direct && host.contains(direct) ? [direct]
    : host.querySelectorAll('span[data-item]:not(.text-spacer)');
  for (const span of candidates) {
    if (!span.textContent.trim() || !span._hitWidth) continue;
    const left = parseFloat(span.style.left), top = parseFloat(span.style.top);
    const height = parseFloat(span.style.fontSize), width = span._hitWidth;
    const cos = Math.cos(span._ang), sin = Math.sin(span._ang);
    const dx = point.x - left, dy = point.y - top;
    const along = dx * cos + dy * sin, down = dy * cos - dx * sin;
    const inline = Math.min(width, Math.max(0, along));
    const distance = Math.abs(inline - along) + 3 * Math.max(0, -down, down - height);
    if (!best || distance < best.distance) best = { span, inline, left, top, cos, sin, width, height, distance };
  }
  if (!best) return null;
  if (!allowGap) {
    const scale = Math.hypot(matrix.a, matrix.b);
    // 字旁可起拖的范围随字号放大，仍限制在靠近字形的一小段。
    const tolerance = Math.max(4, Math.min(12, best.height * scale * 0.6));
    if (best.distance * scale > tolerance) return null;
  }
  const { span, inline, left, top, cos, sin, width, height } = best;
  const node = span.firstChild;
  const rtl = span.dir === 'rtl';
  if (inline <= 0) return { node, offset: rtl ? node.length : 0 };
  if (inline >= width) return { node, offset: rtl ? 0 : node.length };
  const middle = height / 2;
  const projected = new DOMPoint(left + inline * cos - middle * sin,
    top + inline * sin + middle * cos).matrixTransform(matrix);
  const caret = document.caretRangeFromPoint(projected.x, projected.y);
  if (caret?.startContainer === node) return { node, offset: caret.startOffset };
  const fraction = rtl ? 1 - inline / width : inline / width;
  return { node, offset: Math.round(fraction * node.length) };
}

// 画当前页的搜索命中高亮（rect 存单位坐标）
function paintSearchHl(n) {
  const el = App.pageEl(n);
  if (!el) return;
  const host = el.querySelector('.hl-layer');
  if (!host) return;
  host.innerHTML = '';
  const rects = App.state.search.rects.get(n) || [];
  for (const r of rects) {
    const d = document.createElement('div');
    d.className = 'hl';
    d.style.left = r.x + 'px'; d.style.top = r.y + 'px';
    d.style.width = r.w + 'px'; d.style.height = r.h + 'px';
    host.appendChild(d);
  }
  // 重画会冲掉「当前命中」的标记，这里补回来
  markCurrentHit();
}

// PDF 的一句话可能被分到多个文本项。拼接后检索，并保留区间指向原来的排版。
function findPdfPageMatches(items, query, viewport) {
  let text = '';
  const runs = [];
  for (const item of items) {
    if (typeof item?.str !== 'string') continue;
    let chunk = item.str.replace(/\s+/g, ' ');
    if (text.endsWith(' ') && chunk.startsWith(' ')) chunk = chunk.slice(1);
    const start = text.length;
    text += chunk;
    if (chunk.trim()) runs.push({ item, start, end: text.length });
    if (item.hasEOL && !text.endsWith(' ')) text += ' ';
  }
  const matches = [];
  const folded = text.toLowerCase();
  let first = 0;
  for (let at = folded.indexOf(query); at !== -1; at = folded.indexOf(query, at + query.length)) {
    while (first < runs.length && runs[first].end <= at) first++;
    const end = at + query.length;
    const rects = [];
    for (let i = first; i < runs.length && runs[i].start < end; i++) {
      const { item, start: from, end: to } = runs[i];
      const tx = window.pdfjsLib.Util.transform(viewport.transform, item.transform);
      const height = Math.hypot(tx[2], tx[3]);
      if (!height) continue;
      const width = item.width || (to - from) * height * 0.5;
      const start = Math.max(at, from) - from;
      const stop = Math.min(end, to) - from;
      const offset = item.dir === 'rtl' ? to - from - stop : start;
      const sliceWidth = Math.max(1, width * (stop - start) / (to - from));
      const sliceOffset = width * offset / (to - from);
      rects.push(item.ocr ? PdfOcr.hitRect(tx, sliceOffset, sliceWidth, height)
        : { x: tx[4] + sliceOffset, y: tx[5] - height, w: sliceWidth, h: height * 1.25 });
    }
    if (rects.length) {
      const begin = Math.max(0, at - 30), finish = Math.min(text.length, end + 30);
      const snippet = (begin ? '…' : '') + text.slice(begin, finish).trim() + (finish < text.length ? '…' : '');
      matches.push({ rects, snippet });
    }
  }
  return matches;
}

App.doSearch = async function (queryRaw, preferredPage = 0) {
  const s = App.state;
  const q = String(queryRaw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  // 从文献库点全文结果进来时是程序化调用，把词回填到搜索框，让用户看到「在搜什么」
  const sbx = $('search-box');
  if (sbx && sbx.value.trim() !== String(queryRaw || '').trim()) sbx.value = String(queryRaw || '');
  const seq = ++searchSeq;          // 本次搜索的代号：后面的 await 都要先验它
  if (s.mode === 'rich') {
    richSearch(queryRaw, seq);
    if (preferredPage > 0) selectSearchHitOnPage(preferredPage);
    return;
  }
  s.search = { query: q, results: [], rects: new Map(), hits: [], hitIndex: -1 };
  if (!q || !s.pdfDoc) {
    clearSearchHl();                // 清空时必须把已经画上的高亮擦掉
    renderSearchResults();
    refreshAnnoPane();
    return;
  }
  clearSearchHl();
  $('sb-search-results')?.replaceChildren();
  setStatus('搜索中…');
  if (s.ocrRestore) await s.ocrRestore;
  for (let n = 1; n <= s.numPages; n++) {
    if (seq !== searchSeq) return;  // 已被新的搜索/清空取代，直接放弃
    const el = App.pageEl(n);
    if (!el || !el._pdfPage) continue;
    const vp = el._pdfPage.getViewport({ scale: 1 });
    let items;
    try { items = await getTextContent(n); } catch (_) { continue; }
    if (seq !== searchSeq) return;
    const matches = findPdfPageMatches(items, q, vp);
    if (!matches.length) continue;
    const list = [];
    for (const { rects, snippet } of matches) {
      list.push(...rects);
      s.search.hits.push({ page: n, rect: rects[0], rects });
      s.search.results.push({ page: n, snippet });
    }
    s.search.rects.set(n, list);
  }
  if (seq !== searchSeq) return;
  // 重画所有已渲染页的高亮
  for (const [n, v] of s.rendered) { if (v) paintSearchHl(n); }
  renderSearchResults();
  setStatus(`「${queryRaw}」共 ${s.search.results.length} 处命中`);
  if (s.search.hits.length) selectSearchHitOnPage(preferredPage);
};

// 擦掉所有页面上已经画出的搜索高亮（清空搜索 / 换文档时调用）
function clearSearchHl() {
  if (App.state.mode === 'rich') { clearRichSearchMarks(); return; }
  for (const el of document.querySelectorAll('#pages .page')) {
    const host = el.querySelector('.hl-layer');
    if (host) host.innerHTML = '';
  }
}

// ---------- 富文档搜索：直接包裹 DOM 文本节点 ----------
// 不把整页 innerHTML 重新拼字符串，避免破坏表格/图片结构。
function clearRichSearchMarks() {
  const host = $('doc-view');
  if (!host) return;
  for (const m of host.querySelectorAll('mark.doc-hit')) {
    const parent = m.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(m.textContent || ''), m);
    parent.normalize();
  }
}

function richSearch(queryRaw, seq) {
  const s = App.state;
  const q = String(queryRaw || '').trim();
  const ql = q.toLowerCase();
  clearRichSearchMarks();
  s.search = { query: ql, results: [], rects: new Map(), hits: [], hitIndex: -1 };
  if (!q || !s.richPages) {
    renderSearchResults();
    refreshAnnoPane();
    return;
  }
  setStatus('搜索中…');
  const hits = [];
  for (let n = 1; n <= s.numPages; n++) {
    if (seq !== searchSeq) return;
    const pageEl = App.pageEl(n);
    const body = pageEl && pageEl.querySelector('.doc-page-body');
    if (!body) continue;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const v = node.nodeValue || '';
        if (!v.trim()) return NodeFilter.FILTER_REJECT;
        if (node.parentElement && node.parentElement.closest('mark.doc-hit')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    let cur;
    while ((cur = walker.nextNode())) nodes.push(cur);
    for (const node of nodes) {
      const text = node.nodeValue || '';
      const hay = text.toLowerCase();
      if (hay.indexOf(ql) < 0) continue;
      const frag = document.createDocumentFragment();
      let at = 0, idx;
      while ((idx = hay.indexOf(ql, at)) >= 0) {
        if (idx > at) frag.appendChild(document.createTextNode(text.slice(at, idx)));
        const mark = document.createElement('mark');
        mark.className = 'doc-hit';
        mark.dataset.page = String(n);
        mark.textContent = text.slice(idx, idx + q.length);
        frag.appendChild(mark);
        const start = Math.max(0, idx - 40);
        const end = Math.min(text.length, idx + q.length + 70);
        let snippet = text.slice(start, end).replace(/\s+/g, ' ').trim();
        if (start > 0) snippet = '…' + snippet;
        if (end < text.length) snippet += '…';
        hits.push({ page: n, mark, snippet });
        at = idx + q.length;
      }
      if (at < text.length) frag.appendChild(document.createTextNode(text.slice(at)));
      if (node.parentNode) node.parentNode.replaceChild(frag, node);
    }
  }
  if (seq !== searchSeq) return;
  s.search.hits = hits;
  s.search.results = hits.map((h) => ({ page: h.page, snippet: h.snippet }));
  renderSearchResults();
  setStatus(`「${q}」共 ${hits.length} 处命中`);
}

// 搜索结果渲染进批注面板上方（侧栏切到批注标签可见）；同时刷新批注列表
function renderSearchResults() {
  const host = document.getElementById('sb-search-results');
  if (!host) return;
  const s = App.state;
  if (!s.search.query) { host.innerHTML = ''; host.hidden = true; return; }
  host.hidden = false;
  if (!s.search.results.length) { host.innerHTML = '<div class="sb-empty">无命中</div>'; return; }
  host.innerHTML = s.search.results.slice(0, 200).map((r, i) =>
    '<div class="search-result" data-search-hit="' + i + '"><span class="pg">P' + r.page + '</span>' +
    '<span class="snip">' + escHtml(r.snippet) + '</span></div>').join('');
}
function escHtml(t) {
  return String(t == null ? '' : t).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- 搜索命中上下跳（F3 / Shift+F3） ----------
function markCurrentHit() {
  const s = App.state;
  if (s.mode === 'rich') {
    for (const el of document.querySelectorAll('#doc-view mark.doc-hit.is-current')) el.classList.remove('is-current');
    const h = s.search.hits && s.search.hits[s.search.hitIndex];
    if (h && h.mark && h.mark.isConnected) h.mark.classList.add('is-current');
    return;
  }
  for (const el of document.querySelectorAll('#pages .page .hl-layer .hl.is-current')) {
    el.classList.remove('is-current');
  }
  const hits = s.search.hits || [];
  const i = s.search.hitIndex == null ? -1 : s.search.hitIndex;
  if (i < 0 || !hits.length) return;
  const h = hits[i];
  if (!h) return;
  const pageEl = App.pageEl(h.page);
  if (!pageEl) return;
  const list = s.search.rects.get(h.page) || [];
  const nodes = pageEl.querySelectorAll('.hl-layer .hl');
  for (const rect of h.rects || [h.rect]) {
    nodes[list.indexOf(rect)]?.classList.add('is-current');
  }
}

function selectSearchHitOnPage(page) {
  const search = App.state.search;
  const index = page > 0 ? search.hits.findIndex((hit) => hit.page === page) : 0;
  if (index < 0) return;
  search.hitIndex = index - 1;
  gotoSearchHit(1);
}

function gotoSearchHit(step) {
  const s = App.state;
  const hits = s.search.hits || [];
  if (!hits.length) { toast('没有搜索命中'); return; }
  let i = (s.search.hitIndex == null ? -1 : s.search.hitIndex);
  i = i + step;
  if (i < 0) i = hits.length - 1;
  if (i >= hits.length) i = 0;
  s.search.hitIndex = i;
  const h = hits[i];
  if (s.mode === 'rich') {
    scrollToPage(h.page, true, true);
    if (h.mark && h.mark.isConnected) {
      h.mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    markCurrentHit();
    setStatus('第 ' + (i + 1) + ' / ' + hits.length + ' 处命中 · ' + s.search.query);
    return;
  }
  scrollToPage(h.page, true, true);
  const pageEl = App.pageEl(h.page);
  if (pageEl) {
    const vr = App.els.viewer.getBoundingClientRect();
    const pr = pageEl.getBoundingClientRect();
    // v34：按旋转后的槽内偏移定位；90/270 时命中的「纵向」其实是屏幕横向
    const off = unitToSlotOffset(pageEl, h.rect.x + h.rect.w / 2, h.rect.y + h.rect.h / 2);
    const targetTop = Math.max(pr.top, pr.top + off.y - vr.height * 0.3);
    App.els.viewer.scrollTop += targetTop - vr.top;
    if (normRot(App.state.rotation) !== 0) {
      // 旋转后命中的横向位置也变了（90/270 是纵向变横向，180 是左右镜像）
      App.els.viewer.scrollLeft += (pr.left + off.x) - vr.left - vr.width / 2;
    }
  }
  markCurrentHit();
  setStatus('第 ' + (i + 1) + ' / ' + hits.length + ' 处命中 · ' + s.search.query);
}

// ---------- 智能跳转（Smart Jump，逻辑在 src/smartjump.js） ----------
// 点正文里的引用标记（[12] / [Smith, 2020]）跳到参考文献条目；点参考文献条目反查正文标记。
// 引用几乎都没有超链接，只能按文字识别；参考 Sioyek 的 Smart Jump。
function SJ() { return window.SmartJump; }

function sjClearHl() {
  for (const host of document.querySelectorAll('#pages .page .sj-layer')) host.innerHTML = '';
}

// 在页面单位坐标系里画智能跳转落点标记（与搜索高亮同层策略，互不干扰）
function sjPaint(pageN, rects) {
  const el = App.pageEl(pageN);
  const host = el && el.querySelector('.sj-layer');
  if (!host) return;
  for (const r of rects) {
    const d = document.createElement('div');
    d.className = 'sj-hl';
    d.style.left = r.x + 'px'; d.style.top = r.y + 'px';
    d.style.width = r.w + 'px'; d.style.height = r.h + 'px';
    host.appendChild(d);
  }
}

// 行矩形（单位坐标）：行内条目取并集，纵向按基线-字高到基线+0.25 字高
function sjLineRect(items, line) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const ix of line.idx) {
    const it = items[ix];
    if (!it) continue;
    x0 = Math.min(x0, it.x); y0 = Math.min(y0, it.y - it.fh);
    x1 = Math.max(x1, it.x + it.w); y1 = Math.max(y1, it.y + it.fh * 0.25);
  }
  if (!isFinite(x0)) return null;
  return { x: x0, y: y0, w: Math.max(6, x1 - x0), h: Math.max(6, y1 - y0) };
}

// 归一化一页的文本项（scale=1 视口坐标，与搜索高亮同坐标系）
async function sjPageItems(n) {
  const pg = await pdfPageAt(n);
  if (!pg) return [];
  const vp = pg.getViewport({ scale: 1 });
  let items;
  try { items = await getTextContent(n); } catch (_) { return []; }
  const norm = [];
  for (const item of items) {
    if (!item || !item.str) continue;
    const tx = window.pdfjsLib.Util.transform(vp.transform, item.transform);
    const fh = Math.hypot(tx[2], tx[3]);
    if (!fh || !isFinite(fh)) continue;
    norm.push({ str: item.str, x: tx[4], y: tx[5], w: Math.max(4, item.width || item.str.length * fh * 0.5), fh });
  }
  return norm;
}

// 增量构建跨页行缓存（参考文献通常在当前页之后，先往后扫）。
// 缓存按页存（byPage: page → 行数组）：用户可能先跳着点某一页，若把点击页追加到
// 数组开头，行序就不再是文档序，参考文献标题/条目的前后判断会全错（B09）。
// 需要「整篇行序」时用 sjOrderedLines() 按页号重新拼，定位用页号 + 行对象，不用裸下标。
async function sjEnsureLines(toPage) {
  const s = App.state;
  const sj = s.sj;
  const limit = Math.min(s.numPages, Math.max(0, toPage | 0));
  for (let n = sj.builtTo + 1; n <= limit; n++) {
    // 该页可能已经被「跳着点」单独补进缓存：不能再建一份，
    // 否则点击时拿到的行对象会脱离缓存，行序定位就失效了。
    if (!sj.byPage.has(n)) {
      const norm = await sjPageItems(n);
      if (norm.length) sj.byPage.set(n, SJ().buildLines(norm).map((ln) => Object.assign({ page: n }, ln)));
    }
    sj.builtTo = Math.max(sj.builtTo, n);
  }
  return sj;
}

// 按页序拼出整篇行数组（第 1 页在前）
function sjOrderedLines(sj) {
  const out = [];
  for (let n = 1; n <= (App.state.numPages || 0); n++) {
    const rows = sj.byPage.get(n);
    if (rows) for (const ln of rows) out.push(ln);
  }
  return out;
}

// 行对象在整篇行序里的下标：页号之前的页行数之和 + 页内位置。
// 页内找不到同一个对象时按「文本 + 基线」回退匹配，绝不返回一个错位的下标。
function sjLineIndex(sj, page, line) {
  let idx = 0;
  for (let n = 1; n < page; n++) {
    const rows = sj.byPage.get(n);
    if (rows) idx += rows.length;
  }
  const rows = sj.byPage.get(page) || [];
  let at = rows.indexOf(line);
  if (at < 0 && line) {
    at = rows.findIndex((r) => r.text === line.text && Math.abs(r.y - line.y) < 1);
  }
  return at < 0 ? idx : idx + at;
}

// 点击点 → 所在行 + 行内偏移。返回 { page, line, caret, lineText } 或 null
function sjLocateClick(pageN, unitX, unitY) {
  const s = App.state;
  const sj = s.sj;
  const rows = sj.byPage.get(pageN) || [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const ln = rows[i];
    const top = ln.y - ln.h, bottom = ln.y + ln.h * 0.4;
    if (unitY < top || unitY > bottom) continue;
    if (unitX < ln.x - 2 || unitX > ln.x + ln.w + 2) continue;
    // 行内偏移：按各条目的 x 区间估字符位（宽度近似，够定位标记用）
    const pageItems = sj._itemsCache && sj._itemsCache[pageN] ? sj._itemsCache[pageN] : null;
    let caret = 0, acc = 0;
    for (const ix of ln.idx) {
      const it = pageItems ? pageItems[ix] : null;
      const w = it ? it.w : 8, str = it ? it.str : '';
      if (!it || unitX <= it.x + w) {
        caret = acc + (it ? Math.max(0, Math.min(str.length, Math.round((unitX - it.x) / Math.max(2, w / Math.max(1, str.length))))) : 0);
        break;
      }
      acc += str.length;
      caret = acc;
    }
    return { page: pageN, line: ln, caret, lineText: ln.text };
  }
  return null;
}

// 点击位置直接驱动的入口（真实 click 事件与测试探针共用）。
// pageElHint：测试时直接指定目标页（隐藏窗口里平滑滚动会让屏幕坐标对不上元素）。
App._smartJumpAt = async function (clientX, clientY, pageElHint) {
  const s = App.state;
  if (s.mode !== 'pdf' || !s.pdfDoc || !SJ()) return null;
  const el = document.elementFromPoint(clientX, clientY);
  const pageEl = pageElHint || (el && el.closest ? el.closest('#pages .page') : null);
  if (!pageEl) return null;
  const pageN = parseInt(pageEl.dataset.page, 10) || 1;
  const p = clientToUnit(pageEl, clientX, clientY);
  const items = await sjPageItems(pageN);
  s.sj._itemsCache = s.sj._itemsCache || {};
  s.sj._itemsCache[pageN] = items;
  if (!s.sj.byPage.has(pageN)) {
    // 该页行还没进缓存（用户跳着点）：把这一页按页号补进去，不动其他页
    s.sj.byPage.set(pageN, SJ().buildLines(items).map((ln) => Object.assign({ page: pageN }, ln)));
  }
  const loc = sjLocateClick(pageN, p.x, p.y);
  if (!loc) return null;
  return await sjExecute(loc);
};

App._smartJumpLast = function () { return App.state._sjLast || null; };

// ---------- 跨文档 Portal（v36） ----------
// 置信度不足就不开：宁可只是「跳到参考文献」，也不要把不相干的一篇怼到对开栏里。
const portal = { ready: null };

function portalEnabled() {
  return !(portal.off === true);
}

async function portalFollow(entry) {
  const s = App.state;
  const text = String(entry || '').trim();
  // 不管最后找没找到，都先把这条条目记下来：Overview 的手动入口随时可调用，
  // 用户不必为了改一篇再点回去把 Smart Jump 跑一遍。
  overview.pending = text;
  if (!text || !s.filePath) return null;
  if (!window.pdfBridge || !pdfBridge.portalTarget) return null;
  if (!portalEnabled()) return null;
  let r = null;
  try { r = await pdfBridge.portalTarget({ entry: text, path: s.filePath }); } catch (_) { return null; }
  if (!r || !r.ok || !r.found) { portalHint(true); return null; }
  if (r.path && s.filePath && String(r.path) === String(s.filePath)) return null;
  if ((r.score || 0) < 0.75) {
    // 弱匹配只提示、不动作：跳错一篇比不跳更让人困惑。
    // 但「不猜」不该等于「没得选」——右下角挂一个入口让用户自己挑。
    setStatus('库里可能有这条引用：' + r.title + '（把握不大 → Alt+O 或点「挑一篇」自己选）');
    portalHint(true);
    return null;
  }
  portalHint(false);
  if (!s.split) App.setSplitView(true);
  const ok = await loadRefDoc(r.path, r.title, { page: r.page || 1 });
  if (!ok) return null;
  setStatus('引用跟随：已在对开栏打开 ' + r.title + ' · 第 ' + (r.page || 1) + ' 页');
  toast('引用跟随：' + r.title, 2600);
  return r;
}

/* ---------- Overview：机器没把握时，由用户自己挑（仿 Sioyek 的 Overview） ----------
 * Smart Jump 与 Portal 的判定原则是「够不到阈值就不猜」——跳错一篇比不跳更让人困惑，
 * 这条不能动。但「不猜」的代价是：用户明明知道自己要哪一篇，却没处说。
 * 这里不改变判定策略，只补一个落口：把机器排过序的候选摆出来，点一下就走自动 Portal
 * 那条完全相同的路径（同样的 setSplitView + loadRefDoc + findStartPage）。
 * 候选为空也不算失败——下面还有整库的标题/作者搜索，手挑永远能做到。
 */
const overview = { pending: '', cands: [], candError: '', libItems: [], libError: '', timer: 0, seq: 0 };

function overviewPending() {
  return String(overview.pending || '').trim();
}

// 右下角那个「挑一篇」：弱匹配时才出现，避免常态占着状态栏
function portalHint(show) {
  const b = $('portal-cand');
  clearTimeout(overview.timer);
  if (!b) return;
  if (show) {
    b.hidden = false;
    overview.timer = setTimeout(() => { b.hidden = true; }, 45000);
  } else {
    b.hidden = true;
  }
}

function ovScoreHtml(c) {
  const pct = Math.round((c.score || 0) * 100);
  const cls = (c.score || 0) >= 0.75 ? ' strong' : ((c.score || 0) >= 0.5 ? ' mid' : '');
  return '<span class="ov-score' + cls + '" title="' + escHtml(c.why || '') + '">' + pct + '%</span>';
}

function ovRowHtml(it, opts) {
  const o = opts || {};
  const meta = [it.authors, it.year].filter(Boolean).join(' · ');
  // data-ov-cand：区分「机器排出来的候选」和「全库列表」，界面上行距一致，语义不同
  return '<button class="ov-item" data-ov-key="' + escHtml(it.key) + '"'
    + (o.cand ? ' data-ov-cand="1"' : '')
    + ' data-ov-title="' + escHtml(it.title) + '">'
    + '<span class="ov-title">' + escHtml(it.title) + '</span>'
    + '<span class="ov-meta">' + escHtml(meta || '—')
    + (o.why && it.why ? ' · ' + escHtml(it.why) : '') + '</span>'
    + (o.score ? ovScoreHtml(it) : '')
    + '</button>';
}

function closeOverview() {
  const m = $('overview-picker');
  if (m) m.hidden = true;
}

function ovMatch(it, q) {
  if (!q) return true;
  return (String(it.title || '') + ' ' + String(it.authors || '') + ' ' + String(it.year || ''))
    .toLowerCase().indexOf(q) >= 0;
}

function renderOverview() {
  const list = $('overview-list');
  if (!list) return;
  const q = String(($('overview-q') || {}).value || '').trim().toLowerCase();
  const out = [];
  const cand = q ? overview.cands.filter((c) => ovMatch(c, q)) : overview.cands.slice();
  if (cand.length) {
    if (!q) out.push('<div class="ov-sec">机器觉得可能是这几篇（按把握排序）</div>');
    for (const c of cand) out.push(ovRowHtml(c, { score: true, why: true, cand: true }));
  }
  const shown = new Set(cand.map((c) => c.key));
  const pool = overview.libItems.filter((x) => ovMatch(x, q) && (q || !shown.has(x.key)));
  if (overview.libError) {
    out.push('<button class="ov-empty" data-ov-retry="1">库列表读取失败：'
      + escHtml(overview.libError) + '（点击重试）</button>');
  } else if (overview.candError && !overview.cands.length) {
    out.push('<button class="ov-empty" data-ov-retry="1">候选读取失败：'
      + escHtml(overview.candError) + '（点击重试）</button>');
  } else if (pool.length) {
    out.push('<div class="ov-sec">' + (q ? '库里匹配到的（' + pool.length + ' 篇）' : '库里其余 PDF（打几个字按标题 / 作者缩小范围）') + '</div>');
    for (const x of pool.slice(0, q ? 120 : 60)) out.push(ovRowHtml(x, {}));
    if (pool.length > (q ? 120 : 60)) out.push('<div class="ov-empty">还有 ' + (pool.length - (q ? 120 : 60)) + ' 篇没列出，继续打字缩小范围</div>');
  } else if (!cand.length) {
    out.push('<div class="ov-empty">' + (q ? '没有匹配「' + escHtml(q) + '」的条目' : '库里还没有带 PDF 附件的条目') + '</div>');
  }
  list.innerHTML = out.join('');
}

async function loadOverviewCandidates(text) {
  // 代际号：快速连续打开（或刚切换了当前文档）时，上一轮的响应可能晚到一步，
  // 直接用会把「上一次的结果」盖回到列表里。这里和对开栏 loadRefDoc 同一个手法。
  const my = overview.seq;
  let r = null;
  try {
    r = await window.pdfBridge.portalCandidates({ entry: text, path: App.state.filePath || '' });
  } catch (err) { r = { ok: false, error: err && err.message }; }
  if (my !== overview.seq) return;
  if (r && r.ok && Array.isArray(r.candidates)) {
    overview.cands = r.candidates;
    overview.candError = '';
  } else {
    overview.cands = [];
    overview.candError = (r && r.error) || '未知错误';
  }
  renderOverview();
}

async function loadOverviewLib() {
  const my = overview.seq;
  let r = null;
  try { r = await window.pdfBridge.lib.pdfList(); }
  catch (err) { r = { ok: false, error: err && err.message }; }
  if (my !== overview.seq) return;
  if (r && r.ok && Array.isArray(r.items)) {
    const cur = String(App.state.filePath || '');
    overview.libItems = r.items.filter((x) => !cur || String(x.path) !== cur);
    overview.libError = '';
  } else {
    overview.libItems = [];
    overview.libError = (r && r.error) || '未知错误';
  }
  renderOverview();
}

async function openOverview(entry) {
  const modal = $('overview-picker');
  if (!modal) return;
  const text = String(entry === undefined ? overviewPending() : (entry || '')).trim();
  overview.seq++;
  if (text) overview.pending = text;
  overview.cands = []; overview.candError = '';
  overview.libItems = []; overview.libError = '';
  const box = $('overview-entry');
  if (box) {
    box.textContent = overviewPending()
      ? (overviewPending().length > 240 ? overviewPending().slice(0, 240) + '…' : overviewPending())
      : '（还没点过参考文献条目；直接在下面搜标题 / 作者也行）';
  }
  const q = $('overview-q');
  if (q) q.value = '';
  modal.hidden = false;
  portalHint(false);
  renderOverview();
  setTimeout(() => { try { if (q) q.focus(); } catch (_) {} }, 30);
  await Promise.all([loadOverviewCandidates(overviewPending()), loadOverviewLib()]);
}
App.openOverview = openOverview;

async function pickOverview(key, title) {
  closeOverview();
  if (!key) return;
  if (!window.pdfBridge || !window.pdfBridge.portalPick) return;
  let r = null;
  try { r = await window.pdfBridge.portalPick({ key }); }
  catch (err) { r = { ok: false, error: err && err.message }; }
  if (!r || !r.ok) { toast('打不开这篇：' + ((r && r.error) || '未知错误')); return; }
  if (r.path && String(r.path) === String(App.state.filePath)) {
    closeRefPicker();
    App.clearRefDoc();
    toast('这篇就是当前在读的文档');
    return;
  }
  if (!App.state.split) App.setSplitView(true);
  const ok = await loadRefDoc(r.path, r.title || title || '', { page: r.page || 1 });
  if (ok) {
    setStatus('手动选定：' + (r.title || '') + ' · 第 ' + (r.page || 1) + ' 页');
    toast('对照文献：' + (r.title || '已载入'));
  }
}
App.pickOverview = pickOverview;

// 设置里读到 portal=false 就关掉（默认开）
function portalLoadPref() {
  try {
    const p = window.pdfBridge && window.pdfBridge.getSettings ? window.pdfBridge.getSettings() : null;
    Promise.resolve(p).then((st) => { portal.off = !!(st && st.portal === false); }).catch(() => {});
  } catch (_) {}
}
App.portalFollow = portalFollow;


async function sjExecute(loc) {
  const s = App.state;
  const sjMod = SJ();
  // 扫描要读很多页文本，期间用户可能已经切了文档：每个 await 之后都要重新确认归属，
  // 否则会把旧文档的高亮和跳页画到新文档上。
  const gen = loadSeq;
  const stale = () => gen !== loadSeq;
  const cite = sjMod.extractCitation(loc.lineText, loc.caret);
  // 既不是引用标记、也不像参考文献条目（无编号、无姓氏+年份）时直接返回：
  // 不必为了确认「这里不是引用」把整篇 PDF 的文本都扫一遍。
  const entryGuess = cite ? null : sjParseEntry(loc.lineText);
  if (!cite && !entryGuess) {
    sjClearHl();
    s._sjLast = { kind: 'none', fromPage: loc.page, found: false };
    return s._sjLast;
  }
  await sjEnsureLines(s.numPages);
  if (stale()) return { kind: 'none', fromPage: loc.page, found: false, stale: true };
  const lines = sjOrderedLines(s.sj);
  const myLineIdx = sjLineIndex(s.sj, loc.page, loc.line);
  // 参考文献起点：从当前行往后找（参考文献表在正文之后；找不到再从头扫一遍）
  let bibStart = sjMod.findBibStartIndex(lines, myLineIdx);
  if (bibStart < 0) bibStart = sjMod.findBibStartIndex(lines, 0);
  const inBib = bibStart >= 0 && myLineIdx > bibStart;

  sjClearHl();
  const result = { kind: cite ? cite.kind : (inBib ? 'entry' : 'none'), fromPage: loc.page };
  if (cite) {
    const entryIdx = bibStart >= 0 ? sjMod.findEntryLine(lines, bibStart, cite) : -1;
    result.target = cite; result.found = entryIdx >= 0;
    if (entryIdx >= 0) {
      const ln = lines[entryIdx];
      const entryItems = await sjPageItems(ln.page);
      if (stale()) return { kind: cite.kind, fromPage: loc.page, found: true, stale: true };
      s.sj._itemsCache[ln.page] = entryItems;
      const built = sjMod.buildLines(entryItems);
      const row = built.find((r) => r.text === ln.text) || built[0];
      const rect = sjLineRect(entryItems, row || ln);
      scrollToPage(ln.page, false, true);   // 记入导航历史，Alt+← 能回来
      setTimeout(() => sjScrollToRect(ln.page, rect), 60);
      sjPaint(ln.page, rect ? [rect] : []);
      result.toPage = ln.page; result.entryText = ln.text.slice(0, 80);
      setStatus('引用 ' + (cite.numbers ? '[' + cite.numbers.join(',') + ']' : cite.surname + ' ' + cite.year) + ' → 参考文献');
      // Portal：把这条参考文献整段（可能跨行）交给主进程，在库里找那一篇并开到对开栏。
      // 不 await：跳转本身已经完成了，找库慢不该让页面卡在这里。
      const entryFull = (window.Portal && window.Portal.entryAt)
        ? window.Portal.entryAt(lines, entryIdx, { maxLines: 6 })
        : ln.text;
      portalFollow(entryFull).catch(() => {});
    } else {
      setStatus('没找到对应的参考文献条目');
    }
  } else if (inBib) {
    // 反向：参考文献行 → 正文里的引用标记
    const target = sjParseEntry(loc.lineText);
    result.target = target; result.found = !!target;
    if (target) {
      const marks = [];
      for (let n = 1; n <= s.numPages && marks.length < 40; n++) {
        const items = await sjPageItems(n);
        if (stale()) return { kind: 'entry', fromPage: loc.page, found: !!target, stale: true };
        if (!items.length) continue;
        const pageText = items.map((it) => it.str).join('');
        const poses = sjMod.findMarkerPositions(pageText, target, 40);
        for (const pos of poses) {
          // 字符位置 → 文本项：按条目累计长度回查，高亮整个文本项
          let acc = 0, hit = null;
          for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (pos.start < acc + it.str.length) { hit = it; break; }
            acc += it.str.length;
          }
          if (hit) marks.push({ page: n, rect: { x: hit.x, y: hit.y - hit.fh, w: hit.w, h: hit.fh * 1.3 } });
        }
      }
      result.markers = marks.length;
      if (marks.length) {
        scrollToPage(marks[0].page, false, true);
        setTimeout(() => sjScrollToRect(marks[0].page, marks[0].rect), 60);
        for (const mk of marks) sjPaint(mk.page, [mk.rect]);
        result.toPage = marks[0].page;
        setStatus('正文里找到 ' + marks.length + ' 处引用标记');
      } else {
        setStatus('正文里没有找到这条的引用标记');
      }
    }
  } else {
    result.found = false;
  }
  s._sjLast = result;
  return result;
}

// 从参考文献条目行解析出可反查的目标（行号或姓氏+年份）
function sjParseEntry(text) {
  const t = String(text || '').trim();
  const num = /^\s*[\[（(]?(\d{1,3})[\].）、)]?\s+/.exec(t) || /^\s*(\d{1,3})[.、)）]\s*/.exec(t);
  if (num) return { numbers: [parseInt(num[1], 10)] };
  // 作者-年份条目：第一个大写开头的词当姓氏 + 行里的 4 位年份
  const year = /(19|20)\d{2}/.exec(t);
  const name = /[A-Z][A-Za-z'’\-]+/.exec(t);
  if (year && name) return { surname: name[0], year: year[0] };
  return null;
}

// 把目标行滚到视口上部 30% 处（复用搜索命中的定位算法）
function sjScrollToRect(pageN, rect) {
  if (!rect) return;
  const pageEl = App.pageEl(pageN);
  if (!pageEl) return;
  const vr = App.els.viewer.getBoundingClientRect();
  const pr = pageEl.getBoundingClientRect();
  const off = unitToSlotOffset(pageEl, rect.x + rect.w / 2, rect.y + rect.h / 2);
  App.els.viewer.scrollTop += (pr.top + off.y) - vr.top - vr.height * 0.3;
  if (normRot(App.state.rotation) !== 0) {
    App.els.viewer.scrollLeft += (pr.left + off.x) - vr.left - vr.width / 2;
  }
}

// ---------- 参考文献表批量入库（v36） ----------
// 交互只有三步：从文末往前找到「参考文献 / References」→ 把那一节的行交给主进程解析 →
// 列表逐条过目（默认只勾「新增且认得出」的）→ 导入。可联网按 DOI 补全题录。
// 这一层不写任何东西：写库发生在用户点「导入」之后、由主进程做。
const refi = {
  open: false, busy: false, lines: [], entries: [], picked: new Set(),
  info: null, seq: 0,
};

function refiSetStatus(text, cls) {
  const el = $('refi-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'refi-status' + (cls ? ' ' + cls : '');
}

// 参考文献区的行（按阅读顺序）。标题找不到时退回最后两页，并把这件事写在界面上。
async function refiScanLines() {
  const s = App.state;
  const total = s.numPages || 0;
  if (!total || !SJ()) return { lines: [], page: 0, found: false };
  const look = Math.min(total, 20);   // 参考文献再长，标题也不会离文末太远
  const ensure = async (n) => {
    if (s.sj.byPage.has(n)) return s.sj.byPage.get(n);
    const items = await sjPageItems(n);
    const rows = items.length ? SJ().buildLines(items).map((ln) => Object.assign({ page: n }, ln)) : [];
    s.sj.byPage.set(n, rows);
    return rows;
  };
  let startPage = 0, startIdx = 0, misses = 0;
  for (let n = total; n > total - look && n >= 1; n--) {
    const rows = await ensure(n);
    const at = rows.findIndex((ln) => SJ().isBibHeading(ln.text));
    if (at >= 0) { startPage = n; startIdx = at; misses = 0; }
    else if (startPage) { misses++; if (misses >= 2) break; }
  }
  const found = startPage > 0;
  if (!found) { startPage = Math.max(1, total - 1); startIdx = 0; }
  const out = [];
  for (let n = startPage; n <= total; n++) {
    const rows = n === startPage ? (await ensure(n)).slice(startIdx) : await ensure(n);
    for (const ln of rows) {
      const t = String(ln.text || '').trim();
      if (t) out.push(t);
    }
  }
  return { lines: out, page: startPage, found };
}

const REFI_CONF = {
  meta: ['补全', 'ok'], id: ['可补全', 'id'], parsed: ['仅标题', 'parsed'], weak: ['认不出', 'weak'],
};

function refiRowHtml(e) {
  const on = refi.picked.has(e.no);
  const dup = e.status === 'dup';
  const conf = REFI_CONF[e.confidence] || REFI_CONF.weak;
  const badge = dup ? ['已有', 'dup'] : conf;
  const meta = [];
  if (e.creators && e.creators.length) meta.push(e.creators.join(', ') + (e.creators.length >= 6 ? ' 等' : ''));
  if (e.year) meta.push(e.year);
  if (e.publication) meta.push(e.publication);
  const vip = [e.volume && ('vol. ' + e.volume), e.issue && ('no. ' + e.issue), e.pages].filter(Boolean).join(', ');
  if (vip) meta.push(vip);
  const id = e.doi ? ('DOI ' + e.doi) : (e.arxiv ? ('arXiv ' + e.arxiv) : '');
  return '<label class="refi-row' + (dup || e.confidence === 'weak' ? ' refi-dim' : '') + '" data-refi-no="' + e.no + '">' +
    '<input type="checkbox" data-refi-pick="' + e.no + '"' + (on ? ' checked' : '') + ' />' +
    '<span class="refi-main">' +
      '<span class="refi-title">' + escHtml(e.title || '（没认出标题）') + '</span>' +
      '<span class="refi-meta">' + escHtml(meta.join(' · ') || '—') + '</span>' +
      '<span class="refi-raw">' + escHtml(e.rawText || '') + '</span>' +
      (id ? '<span class="refi-id">' + escHtml(id) + '</span>' : '') +
    '</span>' +
    '<span class="refi-badge refi-badge-' + badge[1] + '" title="' + escHtml(e.why || '') + '">' + escHtml(badge[0]) + '</span>' +
  '</label>';
}

function refiRender() {
  const list = $('refi-list');
  if (!list) return;
  if (!refi.entries.length) {
    list.innerHTML = '<div class="refi-empty">没认出条目。可能是：① 参考文献是图片（扫描版 PDF，没有文字层）；'
      + '② 标题不叫 References / 参考文献（程序认不出从哪开始）；'
      + '③ 文末确实没有参考文献表。</div>';
  } else {
    list.innerHTML = refi.entries.map(refiRowHtml).join('');
  }
  const add = refi.entries.filter((e) => e.status === 'new').length;
  const dup = refi.entries.filter((e) => e.status === 'dup').length;
  const weak = refi.entries.filter((e) => e.status === 'weak' || e.confidence === 'weak').length;
  const cnt = $('refi-count');
  if (cnt) cnt.textContent = '共 ' + refi.entries.length + ' 条 · 新增 ' + add + ' · 已有 ' + dup + ' · 认不出 ' + weak;
  const go = $('refi-go');
  if (go) {
    go.disabled = refi.busy || !refi.picked.size;
    go.textContent = refi.picked.size ? '导入 ' + refi.picked.size + ' 条' : '导入选中';
  }
}

function refiDefaultPick(entries, confident) {
  // 默认只勾「库里没有、并且认得出」的：既不会重复入库，也不会把切错的残句塞进去。
  // 标题行没找到时（confident=false）整节的可信度不够，只勾「有 DOI / arXiv」的那些——
  // 没有编号可核对的条目让用户自己挑，别替他做主。
  for (const e of entries) {
    if (e.status !== 'new') continue;
    if (e.confidence === 'weak') continue;
    if (!confident && e.confidence !== 'id' && e.confidence !== 'meta') continue;
    refi.picked.add(e.no);
  }
}

async function openRefImport() {
  const s = App.state;
  if (!s.pdfDoc || s.mode !== 'pdf') { toast('先打开一份 PDF'); return; }
  const box = $('refi-modal');
  if (!box) return;
  const seq = ++refi.seq;
  refi.open = true;
  refi.entries = [];
  refi.lines = [];
  refi.picked = new Set();
  refi.busy = false;
  box.hidden = false;
  refiSetStatus('正在读取参考文献…');
  const list = $('refi-list');
  if (list) list.innerHTML = '';
  const cnt = $('refi-count');
  if (cnt) cnt.textContent = '';

  let scan = null;
  try { scan = await refiScanLines(); } catch (_) { scan = null; }
  if (seq !== refi.seq) return;   // 期间关掉了弹窗 / 换了文档
  if (!scan || !scan.lines.length) {
    refiSetStatus('没读到参考文献：这份 PDF 可能没有文字层（扫描版）。', 'refi-warn');
    refiRender();
    return;
  }
  refi.lines = scan.lines;
  refiSetStatus('已取到 ' + scan.lines.length + ' 行，正在解析…（第 ' + scan.page + ' 页起）');
  let r = null;
  try {
    r = await pdfBridge.importReferences({ lines: scan.lines, dryRun: true });
  } catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
  if (seq !== refi.seq) return;
  if (!r || !r.ok) {
    refiSetStatus('解析失败：' + ((r && r.error) || '未知错误'), 'refi-warn');
    refiRender();
    return;
  }
  refi.entries = r.entries || [];
  refi.info = r;
  refi.picked = new Set();
  const confident = !!(scan.found || r.heading);
  refiDefaultPick(refi.entries, confident);
  const hint = [];
  if (!confident) {
    hint.push('没找到「参考文献 / References」标题，这是文末几页的解析结果，'
      + '只勾了带 DOI / arXiv 的条目，其余请逐条核对。');
  }
  if (r.dropped) hint.push('已略过 ' + r.dropped + ' 段不像参考文献的文字。');
  if (r.truncated) hint.push('条目太多，只解析了前 ' + refi.entries.length + ' 条。');
  refiSetStatus((hint.length ? hint.join(' ') + ' ' : '') + '（第 ' + scan.page + ' 页起）', hint.length ? 'refi-warn' : '');
  refiRender();
}

function closeRefImport() {
  const box = $('refi-modal');
  refi.seq++;
  refi.open = false;
  refi.busy = false;
  if (box) box.hidden = true;
}

async function refiGo() {
  if (refi.busy || !refi.picked.size) return;
  refi.busy = true;
  refiRender();
  refiSetStatus('正在入库…');
  const picks = refi.entries.filter((e) => refi.picked.has(e.no)).map((e) => e.no);
  const fetchOn = $('refi-fetch') ? $('refi-fetch').checked : true;
  let r = null;
  try {
    r = await pdfBridge.importReferences({ lines: refi.lines, dryRun: false, pick: picks, fetch: fetchOn });
  } catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
  refi.busy = false;
  if (!r || !r.ok) {
    refiSetStatus('导入失败：' + ((r && r.error) || '未知错误'), 'refi-warn');
    refiRender();
    return;
  }
  const bits = ['已入库 ' + r.added + ' 条'];
  if (r.fetched) bits.push('联网补全 ' + r.fetched + ' 条');
  if (r.skipped) bits.push('跳过重复 ' + r.skipped + ' 条');
  if (r.failures && r.failures.length) bits.push('补全失败 ' + r.failures.length + ' 条');
  refiSetStatus(bits.join('，'), r.added ? 'refi-ok' : 'refi-warn');
  toast('参考文献入库：' + bits.join('，'), 3200);
  // 导入后这些条目已在库里：原地把它们标成「已有」，按钮置灰，避免第二次点成重复导入
  const done = new Set(picks);
  refi.entries = refi.entries.map((e) => done.has(e.no) ? Object.assign({}, e, { status: 'dup', why: '本次已导入' }) : e);
  refi.picked = new Set();
  refiRender();
  if (r.failures && r.failures.length) {
    const el = $('refi-status');
    if (el) el.title = r.failures.map((f) => (f.title || '') + ' → ' + (f.doi || '')).join('\n');
  }
}

// ---------- 当前文档直接入库 ----------
/*
 * 场景：在阅读器里读一篇临时打开的 PDF，想把它收进库里，原来的路径是
 * 「回文献库 → 添加文档 → 在文件对话框里再找一遍这个文件」——同一份文件找了两次。
 * 现在工具栏一个按钮就够：把当前路径交给主进程走同一条导入链（识别 DOI / 题录、查重）。
 */
function updateToLibButton() {
  const b = $('btn-to-lib');
  if (!b) return;
  const s = App.state;
  const hasFile = !!s.filePath;
  const inLib = !!s.itemKey;
  b.dataset.state = inLib ? 'in' : (hasFile ? 'out' : 'none');
  b.classList.toggle('is-disabled', !hasFile);
  // 提示要短：这是「选一种导入方式」的入口，具体做什么在弹窗里说
  b.title = !hasFile ? '导入文献库（先打开文档）'
    : inLib ? '已在文献库中，点开条目'
      : '导入文献库';
}
App.updateToLibButton = updateToLibButton;

// ---------- 导入文献库（阅读界面一个入口，两种来路） ----------
// 之前「存入文献库」是纯图标、藏在顶栏里，「参考文献表批量入库」又埋在文献库的
// 添加菜单里，读着论文想顺手收进来得来回找。现在一个按钮给两张选择卡，
// 点进去再决定：收当前这篇，还是把它的参考文献一批收进来。
const importLib = { open: false, opener: null };

function openImportLib() {
  const box = $('import-lib-modal');
  if (!box || importLib.open) return;
  importLib.open = true;
  importLib.opener = document.activeElement;
  box.hidden = false;
  const btn = $('btn-to-lib');
  if (btn) btn.setAttribute('aria-expanded', 'true');
  setTimeout(() => { const first = $('import-lib-current'); if (first) first.focus(); }, 30);
}
function closeImportLib() {
  const box = $('import-lib-modal');
  if (!box || !importLib.open) return;
  importLib.open = false;
  box.hidden = true;
  const btn = $('btn-to-lib');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  const back = importLib.opener;
  importLib.opener = null;
  if (back && back.focus) { try { back.focus(); } catch (_) {} }
}
App.openImportLib = openImportLib;

function initImportLib() {
  const box = $('import-lib-modal');
  if (!box) return;
  $('import-lib-x') && $('import-lib-x').addEventListener('click', closeImportLib);
  box.addEventListener('click', (e) => { if (e.target === box) closeImportLib(); });
  const current = $('import-lib-current');
  if (current) current.addEventListener('click', () => {
    closeImportLib();
    // 已在库里就直接打开条目，不用再选一次
    saveCurrentToLibrary();
  });
  const refs = $('import-lib-refs');
  if (refs) refs.addEventListener('click', () => {
    closeImportLib();
    openRefImport();          // 下面会自己检查「是不是 PDF / 有没有文字层」
  });
}

async function saveCurrentToLibrary() {
  const s = App.state;
  if (s.itemKey) {
    // 已在库中：直接打开条目详情，别让人自己去库里翻
    if (window.LibraryUI) {
      window.LibraryUI.show();
      if (LibraryUI.openDetail) LibraryUI.openDetail(s.itemKey);
    }
    return;
  }
  if (!s.filePath) { toast('这份文档还没保存到本地，先另存再入库', 3000); return; }
  if (!window.pdfBridge || !pdfBridge.lib || !pdfBridge.lib.addPdf) { toast('当前环境不支持入库'); return; }
  const btn = $('btn-to-lib');
  if (btn) btn.classList.add('busy');
  let r = null;
  try { r = await window.pdfBridge.lib.addPdf(s.filePath, { dedupe: true }); }
  catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
  finally { if (btn) btn.classList.remove('busy'); }
  if (!r || !r.ok) { toast('入库失败：' + ((r && r.error) || '未知错误'), 3200); return; }
  const item = r.item || null;
  if (item) { s.itemKey = item.key; s.item = item; }
  // 题录识别结果直接写进状态栏：用户能立刻看出「识别到了什么」，而不是只看到「已入库」
  const title = (item && item.title) || s.fileName || '这份文档';
  const bits = [r.deduped ? '这份文档已在文献库中' : '已存入文献库'];
  if (r.identified && r.identified.source) bits.push('题录来自 ' + r.identified.source);
  else if (r.identifyError) bits.push('题录未补全（' + r.identifyError + '）');
  toast(bits.join('，') + '：' + title, 3400);
  setStatus(bits.join('，') + '：' + title);
  updateToLibButton();
  if (window.LibraryUI && LibraryUI.refresh) { try { await LibraryUI.refresh(); } catch (_) {} }
}
App.saveCurrentToLibrary = saveCurrentToLibrary;

// ---------- 侧栏：目录 / 缩略图 / 批注 ----------
function initSidebar() {
  const sb = $('sidebar');
  if (!sb || sb._inited) return;
  sb._inited = true;
  $('btn-sidebar').addEventListener('click', () => {
    // 侧栏显隐改变 viewer 宽度，「适应宽度」要重排。重排前后必须把阅读位置锚回来，
    // 否则页面按新宽度重排、scrollTop 却不动 —— 正在读的那一行被推走，看着就是「页面跳了」。
    // 锚点要在改 hidden 之前取：改完宽度就变了，那时再取已经晚了。
    const anchor = hasDoc(App.state) ? captureScrollAnchor() : null;
    sb.hidden = !sb.hidden;
    if (!sb.hidden) refreshSidebar();
    setTimeout(() => {
      applyLayout();
      restoreScrollAnchor(anchor);
    }, 30);
  });
  for (const tab of document.querySelectorAll('.sb-tab')) {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.sb-tab').forEach((t) => t.classList.toggle('active', t === tab));
      for (const pane of ['outline', 'thumbs', 'annos']) {
        $('sb-' + pane).hidden = pane !== tab.dataset.tab;
      }
      refreshSidebar();
    });
  }
  // 搜索结果点击跳转（委托）
  $('sb-annos').addEventListener('click', (e) => {
    const result = e.target.closest('[data-search-hit]');
    if (result) {
      App.state.search.hitIndex = Number(result.dataset.searchHit) - 1;
      gotoSearchHit(1);
      return;
    }
    const r = e.target.closest('[data-goto]');
    if (r) { scrollToPage(+r.dataset.goto, false, true); return; }
    const del = e.target.closest('[data-anno-del]');
    if (del) { deleteAnno(+del.dataset.annoPage, +del.dataset.annoIdx); return; }
    const cmt = e.target.closest('[data-anno-comment]');
    if (cmt) { editAnnoComment(+cmt.dataset.annoPage, +cmt.dataset.annoIdx); return; }
    const tagBtn = e.target.closest('[data-anno-tag]');
    if (tagBtn) { e.stopPropagation(); addAnnoTag(tagBtn, +tagBtn.dataset.annoPage, +tagBtn.dataset.annoIdx); return; }
    const jump = e.target.closest('[data-anno-jump]');
    if (jump) scrollToPage(+jump.dataset.annoJump, false, true);
    const ex = e.target.closest('[data-note-fmt]');
    if (ex) exportAnnoNote(ex.dataset.noteFmt);
  });
  // 搜索结果容器挂在批注面板顶部
  const sr = document.createElement('div');
  sr.id = 'sb-search-results'; sr.hidden = true;
  $('sb-annos').prepend(sr);
}

function activeTab() {
  const t = document.querySelector('.sb-tab.active');
  return t ? t.dataset.tab : 'outline';
}

// ---------- 用户书签（B 键 / 侧栏目录页顶部的「我的书签」块） ----------
// 并发约定（R01/R05，在 B01/B03 之上）：
//   1) 同一文档（按路径）一条串行队列：后一次基于前一次「已成功落盘」的结果构造候选，
//      不会出现两次操作各写各的、最后只剩一条。同页连续 toggle 两次 = 加 → 删。
//   2) 队列按**文件路径**跨加载代际共享：重新打开同一份文档时沿用同一条链，
//      只把工作副本换成新代际读到的磁盘内容，避免新旧两条队列并行覆盖磁盘（R05）。
//   3) 任务真正开始时（发 IPC 之前）再校验一次路径 + 加载代际：切走 / 关闭 / 重新打开后，
//      尚未发送的旧任务直接取消，不再写盘。
//   4) 落盘成功就是磁盘真相：即使代际已过期也推进队列工作副本（但不动界面），
//      否则新代际会基于过期副本覆盖刚写成功的内容。
//   5) 界面更新只按代际过滤；首次操作前等这一份文档的书签读盘完成。
// 这段代码被 scripts/test-audit-fixes.js 直接切出来做受控时序验证：
// 保持「状态声明在前、App.bookmarkToggle 赋值在末尾」的结构。
const bookmarkQueues = new Map();   // 当前路径 → { path, chain, list, gen, pending }

function bookmarkQueueFor(path, gen, seed) {
  const initial = (Array.isArray(seed) ? seed : []).slice();
  let q = bookmarkQueues.get(path);
  if (!q) {
    q = { path, chain: Promise.resolve(), list: initial, gen, pending: 0 };
    bookmarkQueues.set(path, q);
  } else if (q.gen !== gen) {
    // 新代际：以这次读盘的结果为基线，但继续排在同一条链上
    q.gen = gen;
    q.list = initial;
  }
  return q;
}

// 队列空了且已经不属于当前文档：把条目丢掉，别让 Map 随会话一直长
function bookmarkQueueSweep(path, q) {
  if (q.pending > 0) return;
  const currentPath = q.path || path;
  if (q.gen === loadSeq && App.state.filePath === currentPath) return;
  if (bookmarkQueues.get(currentPath) === q) bookmarkQueues.delete(currentPath);
}

// 同一份文档改名，队列及其已提交副本跟着迁移，不能按新路径另建一条链（K01）。
function retargetBookmarkQueue(oldPath, newPath) {
  const q = bookmarkQueues.get(oldPath);
  if (!q) return;
  bookmarkQueues.delete(oldPath);
  q.path = newPath;
  bookmarkQueues.set(newPath, q);
}

// 离开前等已发出的书签写完，才能注销文档会话或确认关窗（K02）。
async function flushBookmarkQueue() {
  const path = App.state.filePath;
  const gen = loadSeq;
  for (let round = 0; round < 5; round++) {
    if (gen !== loadSeq || !annoDocAtPath(path)) return false;
    const q = bookmarkQueues.get(App.state.filePath);
    if (!q || q.pending === 0) return true;
    await q.chain;
  }
  const q = bookmarkQueues.get(App.state.filePath);
  return !q || q.pending === 0;
}

// 一次书签提交：候选 → 落盘 → 成功后提交工作副本；失败只回滚界面，不动工作副本
async function bookmarkCommit(q, path, gen, page) {
  // 真正开始执行时再确认一次归属：切走 / 关闭 / 重新打开后，未发送的任务不再写盘（R05）。
  // 这份文档刚改名不算「切走」——它还开着，只是路径换了（J03 同一族问题）。
  if (gen !== loadSeq || !annoDocAtPath(path)) {
    return { ok: false, canceled: true, error: '文档已切换，未保存' };
  }
  const current = () => gen === loadSeq && annoDocAtPath(path);
  const i = q.list.findIndex((b) => b.page === page);
  const next = q.list.filter((b, k) => k !== i);
  if (i < 0) next.push({ page, at: Date.now(), label: '' });
  next.sort((a, b) => a.page - b.page);
  let r;
  try {
    const sid = annoSessionId();
    r = await pdfBridge.bookmarksSave(path, next, sid ? { sessionId: sid } : undefined);
  } catch (err) {
    r = { ok: false, error: String((err && err.message) || err) };
  }
  if (r && r.ok) {
    q.list = (Array.isArray(r.bookmarks) ? r.bookmarks : next).slice();
    if (current()) {
      App.state.bookmarks = q.list.slice();
      renderBookmarks();
      toast(i >= 0 ? '已删除第 ' + page + ' 页书签' : '已给第 ' + page + ' 页加书签');
    }
  } else if (current()) {
    App.state.bookmarks = q.list.slice();
    renderBookmarks();
    toast('书签保存失败：' + ((r && r.error) || '未知错误') + '（第 ' + page + ' 页未改动，可重试）', 5000);
  }
  return r;
}

async function bookmarkToggle(page) {
  const s = App.state;
  if (!hasDoc(s) || !s.filePath || !window.pdfBridge.bookmarksSave) {
    return { ok: false, error: '当前文档没有可保存的书签位置' };
  }
  const path = s.filePath;
  const gen = loadSeq;
  const n = Math.min(s.numPages, Math.max(1, page || s.currentPage));
  // 书签还在读盘：先等它，别拿空数组覆盖磁盘上已有的书签
  if (s.bookmarksReady) { try { await s.bookmarksReady; } catch (_) {} }
  if (gen !== loadSeq || !annoDocAtPath(path)) return { ok: false, error: '文档已切换' };
  // 等读盘时可能刚改过名；取当前路径加入已迁移的同一条队列。
  const q = bookmarkQueueFor(s.filePath, gen, App.state.bookmarks);
  q.pending++;
  const op = q.chain.then(() => bookmarkCommit(q, path, gen, n));
  // 无论成功、失败还是取消，都要减计数并可能回收队列；失败也继续排队，不能断链
  const settled = op.then((r) => { q.pending--; bookmarkQueueSweep(path, q); return r; },
    (err) => { q.pending--; bookmarkQueueSweep(path, q); throw err; });
  q.chain = settled.then(() => {}, () => {});
  return settled;
}
App.bookmarkToggle = bookmarkToggle;

function renderBookmarks() {
  const host = $('sb-outline');
  if (!host) return;
  const old = document.getElementById('bm-block');
  if (old) old.remove();
  if (App.state.mode === 'rich') return;
  const s = App.state;
  const block = document.createElement('div');
  block.id = 'bm-block';
  const cur = (s.bookmarks || []).some((b) => b.page === s.currentPage);
  const head = document.createElement('div');
  head.className = 'bm-head';
  head.innerHTML = '<span class="lib-side-title" style="margin:0">我的书签' + ((s.bookmarks || []).length ? ' · ' + s.bookmarks.length : '') + '</span>'
    + '<button class="tbtn bm-toggle" title="给当前页加 / 删书签（B）">' + (cur ? '★' : '☆') + '</button>';
  head.querySelector('.bm-toggle').addEventListener('click', () => bookmarkToggle(s.currentPage));
  block.appendChild(head);
  for (const b of (s.bookmarks || [])) {
    const row = document.createElement('div');
    row.className = 'bm-row';
    row.innerHTML = '<span class="bm-page">P' + b.page + '</span><span class="bm-when">'
      + (b.at ? new Date(b.at).toLocaleDateString('zh-CN') : '') + '</span>';
    row.addEventListener('click', () => scrollToPage(b.page, false, true));
    const del = document.createElement('button');
    del.className = 'bm-del';
    del.textContent = '✕';
    del.title = '删除这个书签';
    del.addEventListener('click', (e) => { e.stopPropagation(); bookmarkToggle(b.page); });
    row.appendChild(del);
    block.appendChild(row);
  }
  if (!(s.bookmarks || []).length) {
    const hint = document.createElement('div');
    hint.className = 'sb-empty';
    hint.textContent = '按 B 给当前页加书签';
    block.appendChild(hint);
  }
  host.insertBefore(block, host.firstChild);
}

function refreshSidebar() {
  const sb = $('sidebar');
  if (!sb || sb.hidden) return;
  if (!App.state.pdfDoc && App.state.mode !== 'rich') return;
  const tab = activeTab();
  if (tab === 'outline') buildOutlinePane();
  else if (tab === 'thumbs') buildThumbsPane();
  else refreshAnnoPane();
}

// 目录：pdfDoc.getOutline() → 解析目标页 → 可点击树
async function buildOutlinePane() {
  const host = $('sb-outline');
  if (host._done) { renderBookmarks(); return; }
  host._done = true;
  const s = App.state;
  if (s.mode === 'rich') {
    host.innerHTML = '';
    if (!s.richPages || !s.richPages.length) {
      host.innerHTML = '<div class="sb-empty">此文档没有目录</div>';
      return;
    }
    s.richPages.forEach((p, i) => {
      const n = i + 1;
      const btn = document.createElement('button');
      btn.className = 'outline-node';
      const title = document.createElement('span');
      title.className = 'otitle';
      title.textContent = p.title || ('第 ' + n + ' 页');
      btn.appendChild(title);
      const pg = document.createElement('span');
      pg.className = 'opg';
      pg.textContent = 'P' + n;
      btn.appendChild(pg);
      btn.addEventListener('click', () => scrollToPage(n, false, true));
      host.appendChild(btn);
      // 页内标题也列出来，长文档找小节更快
      const pageEl = document.getElementById('page-' + n);
      const heads = pageEl ? pageEl.querySelectorAll('.doc-page-body h1, .doc-page-body h2, .doc-page-body h3') : [];
      for (const h of heads) {
        const sub = document.createElement('button');
        sub.className = 'outline-node outline-sub';
        const st = document.createElement('span');
        st.className = 'otitle';
        st.textContent = (h.textContent || '').trim().slice(0, 80);
        sub.appendChild(st);
        sub.addEventListener('click', () => {
          scrollToPage(n, true, true);
          h.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        host.appendChild(sub);
      }
    });
    return;
  }
  host.innerHTML = '<div class="sb-empty">载入目录…</div>';
  let outline = null;
  try { outline = await s.pdfDoc.getOutline(); } catch (_) {}
  if (!outline || !outline.length) {
    host.innerHTML = '<div class="sb-empty">此文档没有目录</div>';
    renderBookmarks();   // 没有目录也要有书签块
    return;
  }
  const destPage = async (dest) => {
    try {
      let d = dest;
      if (typeof d === 'string') d = await s.pdfDoc.getDestination(d);
      if (!Array.isArray(d) || !d[0]) return null;
      if (typeof d[0] === 'object' && d[0] !== null) return (await s.pdfDoc.getPageIndex(d[0])) + 1;
      if (typeof d[0] === 'number') return d[0] + 1;
    } catch (_) {}
    return null;
  };
  const build = async (nodes, depth) => {
    const wrap = document.createElement('div');
    if (depth > 0) wrap.className = 'outline-kids';
    for (const node of nodes) {
      const btn = document.createElement('button');
      btn.className = 'outline-node';
      const title = document.createElement('span');
      title.className = 'otitle';
      title.textContent = node.title || '(无标题)';
      btn.appendChild(title);
      const pg = await destPage(node.dest);
      if (pg) {
        // 顺手标上页码，找章节时不用来回滚
        const p = document.createElement('span');
        p.className = 'opg';
        p.textContent = 'P' + pg;
        btn.appendChild(p);
        btn.addEventListener('click', () => scrollToPage(pg, false, true));
      }
      wrap.appendChild(btn);
      if (node.items && node.items.length) wrap.appendChild(await build(node.items, depth + 1));
    }
    return wrap;
  };
  host.innerHTML = '';
  host.appendChild(await build(outline, 0));
  renderBookmarks();   // 目录重建会把书签块冲掉，这里补回来（书签块插在目录上方）
}

// 缩略图：占位 + IntersectionObserver 懒渲染（1200 页文档也只画看得见的那几张）
let thumbIO = null;
function buildThumbsPane() {
  const host = $('sb-thumbs');
  if (App.state.mode === 'rich') {
    const key = 'rich:' + App.state.fileName + ':' + App.state.numPages;
    if (host._docId === key) { markCurrentThumb(); return; }
    host._docId = key;
    host.innerHTML = '';
    if (thumbIO) { thumbIO.disconnect(); thumbIO = null; }
    for (let n = 1; n <= App.state.numPages; n++) {
      const p = App.state.richPages[n - 1] || {};
      const d = document.createElement('div');
      d.className = 'thumb doc-thumb';
      d.dataset.page = String(n);
      d.innerHTML = '<div class="doc-thumb-card"><span class="tno">' + n + '</span>' +
        '<span class="doc-thumb-title">' + escHtml(p.title || ('第 ' + n + ' 页')) + '</span></div>';
      d.addEventListener('click', () => scrollToPage(n, false, true));
      host.appendChild(d);
    }
    markCurrentThumb();
    return;
  }
  if (host._docId === App.state.fileName + App.state.numPages + ':' + normRot(App.state.rotation)) { markCurrentThumb(); return; }
  host._docId = App.state.fileName + App.state.numPages + ':' + normRot(App.state.rotation);
  host.innerHTML = '';
  if (thumbIO) thumbIO.disconnect();
  thumbIO = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) { thumbIO.unobserve(e.target); renderThumb(+e.target.dataset.page); }
    }
  }, { root: $('sb-panel'), rootMargin: '200px 0px' });
  for (let n = 1; n <= App.state.numPages; n++) {
    const d = document.createElement('div');
    d.className = 'thumb';
    d.dataset.page = String(n);
    d.innerHTML = '<div class="tph"></div><div class="tno">' + n + '</div>';
    d.addEventListener('click', () => scrollToPage(n, false, true));
    host.appendChild(d);
    thumbIO.observe(d);
  }
  markCurrentThumb();
}
async function renderThumb(n) {
  const el = App.pageEl(n);
  const holder = $('sb-thumbs').querySelector('.thumb[data-page="' + n + '"] .tph');
  if (!el || !el._pdfPage || !holder || holder._done) return;
  holder._done = true;
  try {
    // v34：缩略图跟着视图旋转走，旋转 90° 时按页面高度算宽度，保证缩略图宽度仍是 130
    const rot = normRot(App.state.rotation);
    const baseW = rot % 180 ? el._unit.h : el._unit.w;
    const vp = el._pdfPage.getViewport({ scale: 130 / baseW, rotation: (el._pdfPage.rotate + rot) % 360 });
    const cv = document.createElement('canvas');
    cv.width = Math.floor(vp.width); cv.height = Math.floor(vp.height);
    await el._pdfPage.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
    holder.replaceWith(cv);
  } catch (err) { console.error('[thumb] page ' + n + ' failed:', err && err.message ? err.message : err); /* 取消/失败留占位 */ }
}
function markCurrentThumb() {
  const host = $('sb-thumbs');
  // 缩略图面板没打开时直接返回：滚动换页会频繁走到这里，
  // 对几百个缩略图逐个 toggle class 纯属白烧主线程（正是滚动卡顿的一部分）。
  if (!host || host.hidden || host.offsetParent === null) return;
  const cur = App.state.currentPage;
  for (const t of host.querySelectorAll('.thumb')) t.classList.toggle('current', +t.dataset.page === cur);
}

// 批注面板：当前文档全部标注列表（点击跳页 / 单条删除 / 加标签 / 搜索 / 导出）
let annoQuery = '';

function annoTagsOf(sh) {
  return Array.isArray(sh && sh.tags) ? sh.tags.filter(Boolean) : [];
}

function refreshAnnoPane() {
  const host = $('sb-annos');
  if (!host) return;
  renderSearchResults();
  if (App.state.mode === 'rich') {
    host.innerHTML = '<div class="sb-empty">富文档暂不支持画标注。<br>选中文字可以直接复制，或摘录到阅读笔记。</div>';
    return;
  }
  const list = host.querySelector('#anno-list');
  if (!list) {
    const l = document.createElement('div');
    l.id = 'anno-list';
    const search = document.createElement('input');
    search.id = 'anno-search';
    search.type = 'search';
    search.className = 'anno-search';
    search.placeholder = '搜批注 / 评论';
    search.addEventListener('input', (e) => {
      annoQuery = String(e.target.value || '').trim().toLowerCase();
      refreshAnnoPane();
    });
    // v19：批注导出可挑格式
    const bar = document.createElement('div');
    bar.className = 'anno-export-bar';
    bar.innerHTML =
      '<span class="anno-export-label">导出批注</span>' +
      '<button class="tbtn sb-export-note" data-note-fmt="md" title="导出为 Markdown（可直接贴进笔记软件）">MD</button>' +
      '<button class="tbtn sb-export-note" data-note-fmt="csv" title="导出为 CSV（表格）">CSV</button>' +
      '<button class="tbtn sb-export-note" data-note-fmt="txt" title="导出为纯文本">TXT</button>' +
      // v26：原来挂在「文件」菜单里，现在放在这儿 —— 汇总所有文档的批注
      '<button class="tbtn sb-export-note" data-note-fmt="all" title="把所有文档的批注汇总成一份 Markdown">全部</button>';
    // v29：把 PDF 文件里自带的批注（高亮 / 下划线 / 便签 / 手绘）读进当前标注层。
    // 只在 PDF 模式下出现；重复点不会产生副本（按原生 id 去重）。
    const nbar = document.createElement('div');
    nbar.className = 'anno-export-bar anno-native-bar';
    nbar.innerHTML = '<span class="anno-export-label">PDF 自带</span>' +
      '<button class="tbtn" id="anno-import-native" title="导入这份 PDF 里已有的标准批注；如果这份是 Trove 导出的副本，会从内嵌数据完整恢复（含颜色、评论、子类型）">导入 PDF 批注</button>' +
      '<span class="anno-native-state" id="anno-native-state"></span>';
    nbar.querySelector('#anno-import-native').addEventListener('click', async () => {
      const btn = nbar.querySelector('#anno-import-native');
      const state = nbar.querySelector('#anno-native-state');
      if (!App.state.pdfDoc) { toast('先打开一份 PDF'); return; }
      btn.disabled = true;
      state.textContent = '扫描中…';
      try {
        const r = window.NativeAnnos ? await window.NativeAnnos.import() : { ok: false };
        if (!r.ok) { state.textContent = ''; toast(r.error || '导入失败', 4000); return; }
        if (!r.total) { state.textContent = '没有自带批注'; toast('这份 PDF 没有可导入的批注（也没有 Trove 副本里的内嵌数据）', 3500); return; }
        state.textContent = r.added ? '已恢复 ' + r.added + ' 条' : '已是全部导入';
        toast(r.added
          ? (r.source === 'embedded'
            ? '已从副本内嵌数据恢复 ' + r.added + ' 条批注' + (r.skipped ? '，跳过 ' + r.skipped + ' 条（已存在）' : '')
            : '已导入 ' + r.added + ' 条 PDF 原有批注' + (r.skipped ? '，跳过 ' + r.skipped + ' 条（已存在或不支持）' : ''))
          : '没有新批注可导入（已存在 ' + r.skipped + ' 条）', 4500);
        refreshAnnoPane();
      } finally {
        btn.disabled = false;
      }
    });
    host.appendChild(search);
    host.appendChild(l);
    host.appendChild(nbar);
    host.appendChild(bar);
  }
  const s = App.state;
  const rows = [];
  const toolName = { pen: '画笔', highlight: '荧光', line: '直线', rect: '矩形', arrow: '箭头', text: '文字', note: '便签', mark: '选区高亮' };
  const q = annoQuery;
  for (const [n, shapes] of s.annos) {
    shapes.forEach((sh, i) => {
      let label;
      if (sh.tool === 'mark') {
        const kindLabel = sh.kind === 'quote' ? '摘录：' : sh.kind === 'underline' ? '下划线：'
          : sh.kind === 'strike' ? '删除线：' : sh.kind === 'squiggly' ? '波浪线：' : '';
        label = kindLabel + (sh.text || '选区高亮').slice(0, 90);
        if (sh.comment) label += ' · 评论：' + sh.comment;
      } else if (sh.tool === 'text' || sh.tool === 'note') {
        label = (sh.replyTo ? '↳ 回复：' : '') + (sh.text || '(空)');
      } else {
        label = toolName[sh.tool] || sh.tool;
      }
      const tags = annoTagsOf(sh);
      // 搜索：批注文字、评论、标签都参与匹配
      if (q) {
        const hay = (String(label) + ' ' + String(sh.comment || '') + ' ' + tags.join(' ')).toLowerCase();
        if (hay.indexOf(q) < 0) return;
      }
      rows.push({ n, i, sh, label, tags });
    });
  }
  const l2 = host.querySelector('#anno-list');
  if (!rows.length) {
    l2.innerHTML = '<div class="sb-empty">' + (q ? '没有匹配的批注' : '还没有标注。选中文字可高亮 / 评论，或用标注工具栏的画笔、荧光笔和「更多」里的工具画点什么。') + '</div>';
    return;
  }
  l2.innerHTML = rows.map((r) =>
    '<div class="anno-item" data-anno-jump="' + r.n + '" title="跳到第 ' + r.n + ' 页">' +
    '<span class="dot" style="background:' + r.sh.color + '"></span>' +
    '<span class="txt">' + escHtml(r.label) + '</span>' +
    (r.tags.length ? '<span class="anno-tags">' + r.tags.map((t) => '<span class="anno-tag">' + escHtml(t) + '</span>').join('') + '</span>' : '') +
    '<span class="pg">P' + r.n + '</span>' +
    (r.sh.tool === 'mark'
      ? '<button class="edit" data-anno-comment="1" data-anno-page="' + r.n + '" data-anno-idx="' + r.i + '" title="编辑评论">✎</button>'
      : '') +
    '<button class="tagbtn" data-anno-tag="1" data-anno-page="' + r.n + '" data-anno-idx="' + r.i + '" title="给这条批注加标签">🏷</button>' +
    '<button class="del" data-anno-del="1" data-anno-page="' + r.n + '" data-anno-idx="' + r.i + '" title="删除这条">✕</button>' +
    '</div>').join('');
}

// 给一条批注加标签（点 🏷 弹出小输入框）
function addAnnoTag(anchor, page, idx) {
  const arr = App.state.annos.get(page);
  const sh = arr && arr[idx];
  if (!sh) return;
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'anno-tag-input';
  inp.placeholder = '标签，回车确认';
  const done = (commit) => {
    if (commit) {
      const v = inp.value.trim();
      if (v) {
        const tags = annoTagsOf(sh);
        if (tags.indexOf(v) < 0) {
          tags.push(v);
          Anno.updateShape(page, idx, { tags });
          App.toast && App.toast('已加标签：' + v);
        }
      }
    }
    if (inp.isConnected) inp.replaceWith(anchor);
    refreshAnnoPane();
  };
  anchor.replaceWith(inp);
  inp.focus();
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); done(true); }
    else if (e.key === 'Escape') { e.preventDefault(); done(false); }
  });
  inp.addEventListener('blur', () => done(false));
}

// 选区高亮的评论可随时补写/修改；空评论等于纯高亮
function editAnnoComment(page, idx) {
  const arr = App.state.annos.get(page);
  const sh = arr && arr[idx];
  if (!sh || sh.tool !== 'mark') return;
  if (!window.SelectionUI) return;
  window.SelectionUI.openComment(sh.comment || '', (text) => {
    Anno.updateShape(page, idx, { comment: text });
    toast(text ? '评论已更新' : '已清空评论');
  }, { title: '编辑高亮评论', quote: sh.text || '' });
}
function deleteAnno(page, idx) {
  Anno.removeShape(page, idx);
}

// 「导出批注为笔记」的纯文本内容：按页排列，供导出与回归断言共用
App.buildNoteText = function buildNoteText(fmt) {
  const f = fmt || 'txt';
  if (f === 'md') return buildNoteMd();
  if (f === 'csv') return buildNoteCsv();
  const s = App.state;
  const lines = [];
  const toolName = { pen: '画笔', highlight: '荧光', line: '直线', rect: '矩形', arrow: '箭头', text: '文字', note: '便签', mark: '选区高亮' };
  const pages = [...s.annos.keys()].filter((n) => (s.annos.get(n) || []).length).sort((a, b) => a - b);
  lines.push('# ' + (s.fileName || '文档') + ' 批注笔记');
  lines.push('');
  for (const n of pages) {
    lines.push('── 第 ' + n + ' 页 ──');
    for (const sh of s.annos.get(n)) {
      if (sh.tool === 'mark') {
        lines.push('[选区高亮] ' + String(sh.text || '').replace(/\n/g, ' / '));
        if (sh.comment) lines.push('  评论：' + String(sh.comment).replace(/\n/g, ' / '));
      } else if (sh.tool === 'text' || sh.tool === 'note') {
        lines.push('[' + toolName[sh.tool] + '] ' + String(sh.text || '').replace(/\n/g, ' / '));
      } else lines.push('[' + (toolName[sh.tool] || sh.tool) + ']');
    }
    lines.push('');
  }
  return lines.join('\n');
};

// 批注导出：Markdown 版（给 Obsidian / Logseq 这类笔记软件用）
// 格式按 Zotero 的引用习惯来：原文用引用块，评论另起一行，页码用小节标题，标签写成 #标签
function buildNoteMd() {
  const s = App.state;
  const toolName = { pen: '画笔', highlight: '荧光', line: '直线', rect: '矩形', arrow: '箭头', text: '文字', note: '便签', mark: '选区高亮' };
  const pages = [...s.annos.keys()].filter((n) => (s.annos.get(n) || []).length).sort((a, b) => a - b);
  const total = pages.reduce((sum, n) => sum + (s.annos.get(n) || []).length, 0);
  const out = [];
  out.push('# ' + (s.fileName || '文档') + ' 批注笔记');
  out.push('');
  out.push('> 导出时间：' + new Date().toLocaleString('zh-CN', { hour12: false }) +
    ' · 共 ' + total + ' 条批注，' + pages.length + ' 页');
  out.push('');
  for (const n of pages) {
    out.push('## 第 ' + n + ' 页');
    out.push('');
    for (const sh of s.annos.get(n)) {
      const tags = Array.isArray(sh.tags) ? sh.tags.filter(Boolean) : [];
      if (sh.tool === 'mark') {
        // 原文用引用块
        out.push(String(sh.text || '').split('\n').map((x) => '> ' + x).join('\n'));
        if (sh.comment) out.push('', '**评论**：' + String(sh.comment).split('\n').join(' '));
      } else if (sh.tool === 'text' || sh.tool === 'note') {
        out.push('- **' + toolName[sh.tool] + '**：' + String(sh.text || '').split('\n').join(' '));
      } else {
        out.push('- **' + (toolName[sh.tool] || sh.tool) + '**' + (sh.color ? '（' + colorName(sh.color) + '）' : ''));
      }
      if (tags.length) out.push('  **标签**：' + tags.map((t) => '#' + t).join(' '));
      out.push('');
    }
  }
  return out.join('\n');
}

// 批注导出：CSV 版（给 Excel / 表格工具用）
function buildNoteCsv() {
  const s = App.state;
  const toolName = { pen: '画笔', highlight: '荧光', line: '直线', rect: '矩形', arrow: '箭头', text: '文字', note: '便签', mark: '选区高亮' };
  const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
  const rows = [['页码', '类型', '颜色', '内容/引用', '评论'].map(q).join(',')];
  const pages = [...s.annos.keys()].filter((n) => (s.annos.get(n) || []).length).sort((a, b) => a - b);
  for (const n of pages) {
    for (const sh of s.annos.get(n)) {
      const isText = sh.tool === 'mark' || sh.tool === 'text' || sh.tool === 'note';
      rows.push([
        q(n), q(toolName[sh.tool] || sh.tool), q(sh.color || ''),
        q(isText ? (sh.text || '') : ''), q(sh.tool === 'mark' ? (sh.comment || '') : ''),
      ].join(','));
    }
  }
  return '﻿' + rows.join('\n');
}

// 标注颜色的中文名（认不出来的就退回色值本身）
function colorName(hex) {
  const map = {
    '#e53935': '红', '#ff5252': '红', '#f44336': '红',
    '#ffd54f': '黄', '#ffeb3b': '黄', '#ffca28': '黄',
    '#81c784': '绿', '#4caf50': '绿', '#43a047': '绿',
    '#64b5f6': '蓝', '#2196f3': '蓝', '#42a5f5': '蓝',
    '#ba68c8': '紫', '#9c27b0': '紫', '#ab47bc': '紫',
    '#ff8a65': '橙', '#ff9800': '橙',
    '#9e9e9e': '灰', '#607d8b': '灰蓝', '#795548': '棕',
    '#000000': '黑', '#ffffff': '白',
  };
  const k = String(hex || '').toLowerCase();
  return map[k] || k;
}

// 「导出批注为笔记」：纯文本 / Markdown / CSV，按页排列
async function exportAnnoNote(fmt) {
  const s = App.state;
  // v26：汇总所有文档的批注（原来挂在「文件」菜单里）
  if (fmt === 'all') {
    const r = await window.pdfBridge.exportAllNotes();
    if (r && r.ok) { toast('已导出全部批注'); setStatus('全部批注已导出：' + r.path); }
    else if (r && r.canceled) setStatus('已取消导出');
    else { toast('导出失败'); setStatus('导出失败：' + (r && r.error ? r.error : '未知错误')); }
    return;
  }
  const pages = [...s.annos.keys()].filter((n) => (s.annos.get(n) || []).length);
  if (!pages.length) { toast('还没有标注'); return; }
  const f = fmt || 'txt';
  const res = await window.pdfBridge.exportNote({ fileName: s.fileName, text: App.buildNoteText(f), fmt: f });
  if (res && res.ok) { toast('批注已导出'); setStatus('批注已导出：' + res.path); }
  else if (res && res.canceled) setStatus('已取消导出');
  else setStatus('导出失败：' + (res && res.error ? res.error : '未知错误'));
}

// ---------- 看图模式：点页面里的内嵌位图，弹灯箱看原图 ----------
// 灯箱的缩放/拖拽/捏合/翻页那套交互移植自博客站点的 markdown-image-lightbox
// （D:\项目\博客站点\src\components\misc\Markdown.astro）。
const pageImageCache = new WeakMap();

function getPageImages(pdfPage) {
  let pending = pageImageCache.get(pdfPage);
  if (!pending) {
    pending = PdfImages.collect(pdfPage).catch(() => {
      pageImageCache.delete(pdfPage);
      return [];
    });
    pageImageCache.set(pdfPage, pending);
  }
  return pending;
}

// 抽不到原图时的兜底：把这一块按较高分辨率渲染到局部画布
// （矢量手写/插图不是位图时走这条：矢量重渲染是清晰的，放大不糊）
// targetW：期望的像素宽度（多层合成时传各层原始像素宽，保证合成图不比原图糊）
async function renderImageRegion(pdfPage, rect, targetW) {
  try {
    const vp1 = pdfPage.getViewport({ scale: 1 });
    const pw = Math.max(1, vp1.width), ph = Math.max(1, vp1.height);
    let scale;
    if (targetW && targetW > 0) scale = Math.min(8, targetW / Math.max(1, rect.w));
    else scale = Math.min(5, Math.max(2, 1200 / Math.max(1, rect.w)));
    const cap = Math.sqrt(12e6 / (pw * ph));
    if (scale > cap) scale = cap;
    if (!(scale > 0)) scale = 1;
    const viewport = pdfPage.getViewport({ scale });
    const left = Math.round(rect.x * scale);
    const top = Math.round(rect.y * scale);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(rect.w * scale));
    canvas.height = Math.max(1, Math.round(rect.h * scale));
    const ctx = canvas.getContext('2d');
    // 边缘的区域可能伸出页面，保留页面外的透明像素。
    ctx.beginPath();
    ctx.rect(-left, -top, Math.ceil(viewport.width), Math.ceil(viewport.height));
    ctx.clip();
    ctx.beginPath();
    await pdfPage.render({
      canvasContext: ctx,
      viewport,
      transform: [1, 0, 0, 1, -left, -top],
    }).promise;
    return canvas;
  } catch (_) {
    return null;
  }
}

// v8：从标注生成笔记用的页面截图 —— 按标注包围盒裁一块页面图像，
// 选区高亮（mark）以半透明色块叠在截图上，和阅读器里看到的一致。
function annoShapeBBox(sh) {
  if (!sh) return null;
  if (sh.tool === 'mark' && Array.isArray(sh.rects) && sh.rects.length) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of sh.rects) {
      x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + (r.w || 0)); y1 = Math.max(y1, r.y + (r.h || 0));
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  if (sh.a && sh.b) {
    return {
      x: Math.min(sh.a.x, sh.b.x), y: Math.min(sh.a.y, sh.b.y),
      w: Math.abs(sh.b.x - sh.a.x), h: Math.abs(sh.b.y - sh.a.y),
    };
  }
  if (Array.isArray(sh.pts) && sh.pts.length) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of sh.pts) {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
  }
  if (sh.at) {
    const size = sh.size || 14;
    const lines = String(sh.text || '').split('\n');
    const w = Math.max(24, Math.max(...lines.map((l) => l.length)) * size * 0.62);
    return { x: sh.at.x, y: sh.at.y - size, w, h: Math.max(size * 1.4, lines.length * size * 1.25) };
  }
  return null;
}

App.renderAnnoSnapshot = async function (pageNum, shapes) {
  const el = App.pageEl(pageNum);
  const pdfPage = el && el._pdfPage;
  if (!pdfPage) return null;
  const list = Array.isArray(shapes) ? shapes.filter(Boolean) : [];
  const boxes = list.map(annoShapeBBox).filter(Boolean);
  if (!boxes.length) return null;
  const vp = pdfPage.getViewport({ scale: 1 });
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  const pad = 16;
  const rect = {
    x: Math.max(0, x0 - pad), y: Math.max(0, y0 - pad),
    w: Math.min(vp.width, x1 + pad) - Math.max(0, x0 - pad),
    h: Math.min(vp.height, y1 + pad) - Math.max(0, y0 - pad),
  };
  if (!(rect.w > 1) || !(rect.h > 1)) return null;
  const canvas = await renderImageRegion(pdfPage, rect);
  if (!canvas) return null;
  // 把选区高亮叠上去（坐标是 scale=1 的单位坐标）
  const scale = canvas.width / rect.w;
  const ctx = canvas.getContext('2d');
  for (const sh of list) {
    if (sh.tool !== 'mark' || !Array.isArray(sh.rects)) continue;
    ctx.save();
    ctx.globalAlpha = sh.kind === 'quote' ? 0.2 : 0.38;
    ctx.fillStyle = sh.color || '#ffd54f';
    for (const r of sh.rects) {
      ctx.fillRect((r.x - rect.x) * scale, (r.y - rect.y) * scale, Math.max(1, r.w * scale), Math.max(1, r.h * scale));
    }
    ctx.restore();
  }
  return canvas;
};

// 点在没有位图的地方时，取点击处周围一块当「局部放大」的区域
function regionAround(ux, uy, unit) {
  const u = unit || { w: 600, h: 800 };
  const rw = Math.min(u.w, u.w * 0.3);
  const rh = Math.min(u.h, u.h * 0.3);
  const x = Math.max(0, Math.min(Math.max(0, u.w - rw), ux - rw / 2));
  const y = Math.max(0, Math.min(Math.max(0, u.h - rh), uy - rh / 2));
  return { x, y, w: rw, h: rh };
}

let lbOpenSeq = 0;   // 灯箱打开请求代号：双击两连点、或等待期间切换模式时，旧请求直接作废

async function openImageLightbox(pageEl, clientX, clientY) {
  const seq = ++lbOpenSeq;
  const pageNum = +pageEl.dataset.page;
  const pdfPage = pageEl._pdfPage;
  if (!pdfPage) return;
  const u = clientToUnit(pageEl, clientX, clientY);
  const ux = u.x, uy = u.y;
  const isCurrent = () => seq === lbOpenSeq && App.pageEl(pageNum) === pageEl
    && document.body.classList.contains('tool-image');
  const images = await getPageImages(pdfPage);
  if (!isCurrent()) return;
  const hit = images.length ? PdfImages.findAt(images, ux, uy) : null;

  // 看图模式只认内嵌位图：点中图片给原图，点空白不再「局部放大」——
  // 那是它跟阅读器放大功能重叠、两个模式边界糊掉的来源；任意区域的放大走右键菜单。
  if (!hit) { toast('这里没有内嵌图片；要放大任意区域，请右键 →「放大看这一块」'); return; }

  // 白板/笔记类导出常把一张图拆成「底色层 + 笔迹层」叠在一起（两层矩形几乎重合）。
  // 拆开看没有意义：底色层=一张白纸，笔迹层=透明底笔画。命中层与其他层重叠时，
  // 按页面渲染把整块合成（分辨率以各层原始像素为准，不糊），灯箱里就是完整的一张图。
  const overlapping = images.filter((r) => r !== hit
    && Math.min(r.x + r.w, hit.x + hit.w) - Math.max(r.x, hit.x) > 1
    && Math.min(r.y + r.h, hit.y + hit.h) - Math.max(r.y, hit.y) > 1);
  if (overlapping.length) {
    const xs = [hit.x, hit.y, hit.x + hit.w, hit.y + hit.h];
    for (const r of overlapping) xs.push(r.x, r.y, r.x + r.w, r.y + r.h);
    const union = {
      x: Math.min.apply(null, xs.filter((_, i) => i % 2 === 0)),
      y: Math.min.apply(null, xs.filter((_, i) => i % 2 === 1)),
    };
    union.w = Math.max.apply(null, xs.filter((_, i) => i % 2 === 0)) - union.x;
    union.h = Math.max.apply(null, xs.filter((_, i) => i % 2 === 1)) - union.y;
    const layers = [hit, ...overlapping];
    const targetW = Math.max(Math.round(union.w),
      Math.max.apply(null, layers.map((r) => r.natW || 0)));
    const c = await renderImageRegion(pdfPage, union, targetW);
    if (!isCurrent()) return;
    if (!c) { toast('这一块的图片取不出来'); return; }
    Lightbox.open({
      items: [{ canvas: c, label: '第 ' + pageNum + ' 页 · 图（' + layers.length + ' 层已合成）' }],
      index: 0,
      saveCtx: { path: App.state.filePath, page: pageNum, rect: union, text: '图片标注 · 第 ' + pageNum + ' 页' },
    });
    return;
  }

  const hitIndex = images.indexOf(hit);
  const maxItems = 12;
  const first = Math.max(0, Math.min(hitIndex - Math.floor(maxItems / 2), images.length - maxItems));
  const afterLast = Math.min(first + maxItems, images.length);
  const built = [];
  for (let i = first; i < afterLast; i++) {
    const image = images[i];
    const canvas = await PdfImages.extract(pdfPage, image) || await renderImageRegion(pdfPage, image);
    if (!isCurrent()) return;
    if (!canvas) continue;
    built.push({
      canvas,
      rect: image,
      label: '第 ' + pageNum + ' 页 · 图 ' + (i + 1) + (images.length > 1 ? ' / ' + images.length : ''),
    });
  }
  const start = built.findIndex((item) => item.rect === hit);
  if (start < 0) { toast('这一块的图片取不出来'); return; }
  Lightbox.open({
    items: built,
    index: start,
    saveCtx: {
      path: App.state.filePath, page: pageNum, rect: hit,
      text: '图片标注 · 第 ' + pageNum + ' 页',
    },
  });
}

// 右键菜单「放大看这一块」：把点击处周围一块按高分辨率重渲染后放进灯箱。
// 任何模式下都可用，不再借道看图模式 —— 左键点图 = 看原图，右键 = 放大区域，两件事彻底分开。
async function openRegionLightbox(pageEl, clientX, clientY) {
  const seq = ++lbOpenSeq;
  const pageNum = +pageEl.dataset.page;
  const pdfPage = pageEl._pdfPage;
  if (!pdfPage) return;
  const u = clientToUnit(pageEl, clientX, clientY);
  const ux = u.x, uy = u.y;
  const region = regionAround(ux, uy, pageEl._unit);
  const c = await renderImageRegion(pdfPage, region);
  if (seq !== lbOpenSeq || App.pageEl(pageNum) !== pageEl) return;
  if (!c) { toast('这一块取不出来'); return; }
  Lightbox.open({
    items: [{ canvas: c, label: '第 ' + pageNum + ' 页 · 局部放大' }],
    index: 0,
    saveCtx: { path: App.state.filePath, page: pageNum, rect: region, text: '图片标注（局部放大）· 第 ' + pageNum + ' 页' },
  });
}
App.openRegionLightbox = openRegionLightbox;

// v9：图片标注落盘 —— 灯箱里的图片 + 它在 PDF 里的位置，存进库（可搜索 / 打标签 / 生成笔记）
App.saveImageAnno = async function (canvas, ctx) {
  if (!canvas || !ctx || !ctx.path) { toast('当前没有打开文档，存不了图片标注'); return; }
  let dataUrl = '';
  try { dataUrl = canvas.toDataURL('image/png'); } catch (_) { toast('截图失败'); return; }
  const r = await window.pdfBridge.saveImageAnno({
    path: ctx.path, page: ctx.page, dataUrl, rect: ctx.rect, text: ctx.text,
    // 灯箱里截的图属于「当前这份文档」：改名后要落到它现在的路径上（J01）
    sessionId: (annoDoc && annoSamePath(annoDoc.path, ctx.path)) ? annoDoc.sid : '',
  });
  if (r && r.ok) {
    toast('已存为图片标注，可在文献库「标注」里找到');
    if (window.LibraryUI && window.LibraryUI.isOpen && window.LibraryUI.isOpen()) window.LibraryUI.loadAnnos && window.LibraryUI.loadAnnos(true);
  } else {
    toast('保存失败：' + ((r && r.error) || '未知错误'));
  }
};
App.scrollToPage = scrollToPage;   // 探针/外部跳页用

// ---------- 专注阅读模式（F11） ----------
App.setFocusMode = function (on) {
  const next = on === undefined ? !document.body.classList.contains('focus-mode') : !!on;
  const had = hasDoc(App.state);
  const anchor = had ? captureScrollAnchor() : null;
  document.body.classList.toggle('focus-mode', next);
  if (next) toast('专注阅读模式：Esc 或 F11 退出');
  // 进 / 出都会改 #viewer 的内边距（可用宽度、可用高度都变），「适应宽度 / 适应页面」
  // 必须重算。早先只在进的时候重排，退出时页面停在旧尺寸上，直到下一次操作才跳一下。
  if (had) setTimeout(() => { applyLayout(); restoreScrollAnchor(anchor); }, 60);
  return next;
};

// ---------- 页面右键菜单 ----------
let ctxMenu = null;
function closeCtxMenu() {
  if (ctxMenu) { ctxMenu.remove(); ctxMenu = null; }
}
function openCtxMenu(x, y, items) {
  closeCtxMenu();
  ctxMenu = document.createElement('div');
  ctxMenu.className = 'ctx-menu';
  ctxMenu.style.left = Math.round(x) + 'px';
  ctxMenu.style.top = Math.round(y) + 'px';
  for (const it of items) {
    if (it === '-') {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      ctxMenu.appendChild(sep);
      continue;
    }
    const b = document.createElement('button');
    b.textContent = it.label;
    b.addEventListener('click', () => { closeCtxMenu(); it.run(); });
    ctxMenu.appendChild(b);
  }
  document.body.appendChild(ctxMenu);
  // 贴着窗口边缘收一收
  const r = ctxMenu.getBoundingClientRect();
  if (r.right > window.innerWidth - 8) ctxMenu.style.left = Math.max(8, window.innerWidth - r.width - 8) + 'px';
  if (r.bottom > window.innerHeight - 8) ctxMenu.style.top = Math.max(8, window.innerHeight - r.height - 8) + 'px';
}

// 当前页导出为 PNG
// 当前页 PNG 数据（视图导出）：按当前旋转角输出；PDF 副本与打印仍按原方向
App.pagePngDataUrl = function (page = App.state.currentPage) {
  const el = App.pageEl(page);
  const canvas = el && el.querySelector('canvas');
  if (!canvas || !canvas.width) return '';
  const rot = normRot(App.state.rotation);
  let src = canvas;
  if (rot) {
    const c2 = document.createElement('canvas');
    const w = canvas.width, h = canvas.height;
    if (rot % 180) { c2.width = h; c2.height = w; } else { c2.width = w; c2.height = h; }
    const ctx = c2.getContext('2d');
    ctx.translate(c2.width / 2, c2.height / 2);
    ctx.rotate(rot * Math.PI / 180);
    ctx.drawImage(canvas, -w / 2, -h / 2);
    src = c2;
  }
  return src.toDataURL('image/png');
};

async function exportCurrentPagePng(page = App.state.currentPage) {
  if (App.state.mode === 'rich') { toast('富文档暂不支持导出页面图片'); return; }
  let dataUrl = '';
  try { dataUrl = App.pagePngDataUrl(page); } catch (e) { toast('导出失败：' + (e && e.message || e)); return; }
  if (!dataUrl) { toast('当前页还没渲染出来'); return; }
  const name = (App.state.fileName || 'page').replace(/\.pdf$/i, '') + '-p' + page + '.png';
  const res = await window.pdfBridge.exportPagePng({ dataUrl, fileName: name });
  if (res && res.ok) { toast('已导出：' + res.path); setStatus('已导出当前页图片：' + res.path); }
  else if (res && res.canceled) setStatus('已取消导出');
  else setStatus('导出失败：' + ((res && res.error) || '未知错误'));
}

let ocrInProgress = false;
async function recognizePdfPage(n) {
  const s = App.state;
  const doc = s.pdfDoc;
  if (!doc || !window.pdfBridge.supportsPdfOcr) return [];
  if (ocrInProgress) { toast('正在识别另一页，请稍候'); return []; }
  const seq = loadSeq;
  const isCurrent = () => s.pdfDoc === doc && loadSeq === seq;
  const rotation = s.rotation;
  ocrInProgress = true;
  try {
    const original = await getTextContent(n);
    if (!isCurrent()) return [];
    if (s.ocrPages.has(n)) return original;
    const styles = s.styleCache.get(n) || {};
    const page = await pdfPageAt(n);
    if (!page || !isCurrent()) return [];
    toast('正在离线识别第 ' + n + ' 页…');
    const { png, viewport } = await PdfOcr.render(page, normRot(page.rotate + rotation));
    if (!isCurrent()) return [];
    const result = await window.pdfBridge.recognizePdfPage(png);
    if (!isCurrent()) return [];
    if (!result?.ok) {
      if (result?.reason === 'no-language') toast('Windows 尚未安装 OCR 语言组件');
      else if (result?.reason === 'timeout') toast('识别超时，请重试');
      else toast('暂时无法使用 Windows 离线识别');
      return [];
    }
    const items = PdfOcr.mergeText(result.lines, viewport, original, (item) => pdfTextBox(item, styles[item.fontName], viewport));
    if (!items) {
      toast(original.some((item) => item?.str?.trim())
        ? '未发现可补充的图片文字' : '未识别到文字，可将页面旋转到正向后重试');
      return original;
    }
    s.ocrPages.set(n, { items, styles });
    s.textCache.set(n, items);
    const el = App.pageEl(n);
    if (el) {
      await el._textPromise;
      if (!isCurrent()) return [];
      el._textPromise = null;
      await buildTextLayer(n);
    }
    if (isCurrent()) {
      toast('第 ' + n + ' 页已识别，可拖选文字或重新搜索');
      if (s.filePath && s.pdfSource) {
        window.pdfBridge.savePdfOcr({ path: s.filePath, source: s.pdfSource, page: n, items }).then((saved) => {
          if (isCurrent()) toast(saved?.ok ? '第 ' + n + ' 页已加入全文检索' : (saved?.error || 'OCR 缓存写入失败'));
        }).catch(() => { if (isCurrent()) toast('OCR 缓存写入失败'); });
      }
    }
    return items;
  } catch (_) {
    if (isCurrent()) toast('第 ' + n + ' 页识别失败');
    return [];
  } finally {
    ocrInProgress = false;
  }
}

// 复制当前页文字
async function copyPageText(n = App.state.currentPage) {
  if (App.state.mode === 'rich') {
    const el = App.pageEl(n);
    const body = el && el.querySelector('.doc-page-body');
    const text = body?.innerText.trim() || '';
    if (!text) { toast('这一页没有可选文字'); return; }
    await copyPlainText(text);
    return;
  }
  let items = [];
  const doc = App.state.pdfDoc;
  try { items = await getTextContent(n); } catch (_) {
    if (App.state.pdfDoc === doc) toast('暂时无法读取这一页的文字');
    return;
  }
  if (App.state.pdfDoc !== doc) return;
  if (!items.some((item) => item?.str?.trim())) {
    if (!window.pdfBridge.supportsPdfOcr) { toast('这一页没有可复制的文字层'); return; }
    items = await recognizePdfPage(n);
    if (App.state.pdfDoc !== doc) return;
  }
  const text = items.map((it) => (it?.str || '') + (it?.hasEOL ? '\n' : '')).join('').trim();
  if (!text) return;
  try {
    const r = await window.pdfBridge.copyText(text);
    if (r && r.ok) toast('已复制第 ' + n + ' 页文字');
    else toast('复制失败');
  } catch (_) { toast('复制失败'); }
}

// 复制/摘录时统一附出处：优先用文献库元数据，没有就退回文件名 + 页码
function sourceLine(page) {
  const s = App.state;
  const it = s.item;
  const title = (it && it.title) || s.fileName || '文档';
  const authors = it && window.Creators ? window.Creators.displayList(it.creators) : '';
  const year = it && it.year ? '，' + it.year : '';
  const pg = page ? '，第 ' + page + ' 页' : '';
  return '——' + (authors ? authors + '：' : '') + '《' + title + '》' + year + pg;
}

function quoteText(text, page) {
  return '「' + String(text || '').trim() + '」\n' + sourceLine(page);
}

async function copyWithSource(text, page) {
  const body = quoteText(text, page);
  try {
    const r = await window.pdfBridge.copyText(body);
    if (r && r.ok) toast('已复制，并附上出处');
    else toast('复制失败');
  } catch (_) { toast('复制失败'); }
}

// 纯复制：只把选中的原文放进剪贴板，不加引号、不加出处/页码。
async function copyPlainText(text) {
  const body = String(text == null ? '' : text).trim();
  if (!body) { toast('没有可复制的文字'); return; }
  try {
    const r = await window.pdfBridge.copyText(body);
    if (r && r.ok) toast('已复制');
    else toast('复制失败');
  } catch (_) { toast('复制失败'); }
}
App.sourceLine = sourceLine;
App.quoteText = quoteText;
App.copyWithSource = copyWithSource;
App.copyPlainText = copyPlainText;

// 富文档「摘录」：没有 PDF 标注层，写进文献库的阅读笔记；没挂条目就只复制。
App.quoteSelection = async function (text, page) {
  const s = App.state;
  const t = String(text || '').trim();
  if (!t) return;
  if (s.itemKey && window.pdfBridge.lib && window.pdfBridge.lib.addNote) {
    try {
      await window.pdfBridge.lib.addNote(s.itemKey, {
        title: '摘录 · 第 ' + (page || s.currentPage) + ' 页',
        text: t + '\n\n' + sourceLine(page),
      });
      toast('已摘录到阅读笔记');
    } catch (_) { toast('摘录保存失败'); }
  } else {
    await copyWithSource(t, page);
  }
};

// ---------- 标注自动保存 / 恢复（按文件路径存 userData/annotations/） ----------
// ---------- 标注的「可信状态」与「本次恢复」凭据 ----------
// 打开文档时先把内存标注清空，再异步把磁盘上的标注读回来。中间这段时间里，
// 内存里的「空」既不是「这份文档没有标注」，也不是「用户删光了」——它只是**还没读完**。
// 此时任何写盘（自动保存 / 归档 / 切文档前保存）都会把上次正常保存的标注一次性抹掉，
// 而且事后无从分辨是丢了还是删了。所以写盘前必须：①等这次恢复落地；②状态是可信的。
// 可信 = ok（有内容）或 missing（确实没有文件）；unknown / broken 一律不动笔。
//
// 凭据是「每次加载一份」的：路径 + 加载代际 + promise。用旧文档的恢复结果放行，
// 等于把 A 的结论用在 B 上（第七轮审核 R7-01）。
let annoRestore = { gen: -1, path: '', sid: '', paths: null, promise: null };
// 「当前已显示文档」的标注凭据：路径 + 它是第几代加载装上去的 + 文档会话 id。
// 不能拿全局 loadSeq 当凭据：下一次加载一开始就把 loadSeq 递增了，但屏幕上的还是上一份，
// 拿新代际去核对旧文档的恢复句柄必然不匹配，保存保护就会把「打开下一份」也一并拦掉
// （R-v1.6c-02）。凭据只在这一份文档真正成为当前文档时更新。
//
// sid 是「这一份打开的文档」的会话身份，**不随改名变化**：磁盘上的文件名变了，文档还是同一份，
// 在途的标注读写要跟着走到新路径。路径本身不能当身份——同一个路径在不同时刻可以是两份
// 完全不同的文件，拿它做别名会让新文档认领旧文档的标注（J01 / J02）。
let annoDoc = { path: '', gen: -1, sid: '' };
let annoRetry = 0;
let annoSidSeq = 0;

function newAnnoSessionId() {
  annoSidSeq += 1;
  return 'sid-' + Date.now().toString(36) + '-' + annoSidSeq.toString(36)
    + '-' + Math.random().toString(36).slice(2, 8);
}

// 路径比较：Windows 大小写 / 分隔符都可能不同，但它们是同一个文件
function annoPathKey(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}
function annoSamePath(a, b) {
  return !!a && !!b && annoPathKey(a) === annoPathKey(b);
}

// 把会话登记 / 更新告诉主进程。它只用来解「在途请求该写哪一份」，
// 所以必须赶在标注读写之前发出去（同一渲染进程的 IPC 保序）。
function pushAnnoSession(t) {
  if (!t || !t.sid || !t.path) return;
  if (!window.pdfBridge || !window.pdfBridge.annoSession) return;
  try { window.pdfBridge.annoSession({ id: t.sid, path: t.path }); } catch (_) {}
}
function dropAnnoSession(t) {
  if (!t || !t.sid) return;
  if (!window.pdfBridge || !window.pdfBridge.annoSession) return;
  try { window.pdfBridge.annoSession({ id: t.sid, closed: true }); } catch (_) {}
}

// 这份令牌是不是「这份路径上的这份文档」：改名会把 t.path 换成新路径，
// 发起时的旧路径记在 t.paths 里，所以两者都算（J03）。
function annoTokenAt(t, p) {
  if (!t || !p) return false;
  if (annoSamePath(t.path, p)) return true;
  return !!(t.paths && t.paths.has(annoPathKey(p)));
}
// 「p 是不是当前这份文档（改名前的旧路径也算）」——书签等异步任务用它确认归属
function annoDocAtPath(p) {
  return !!annoDoc && !!annoDoc.sid && annoTokenAt(annoDoc, p);
}
// 当前文档的会话 id：随标注 / 书签请求一起发给主进程，改名后在途请求靠它认路
function annoSessionId() {
  return (annoDoc && annoDoc.sid) || '';
}

function startAnnoRestore(filePath) {
  annoRetry = 0;
  const p = String(filePath || '');
  const prevDoc = annoDoc;
  const prevTok = annoRestore;
  // 同一份文档重新读盘（例如库里改了标注后重载）沿用原会话 id；
  // 换了路径就是另一份文档，一律新开一个会话，绝不继承（J02）。
  let sid = '';
  if (prevDoc && prevDoc.sid && annoSamePath(prevDoc.path, p)) sid = prevDoc.sid;
  else if (prevTok && prevTok.sid && annoSamePath(prevTok.path, p)) sid = prevTok.sid;
  else sid = newAnnoSessionId();
  // 这份文档走过的路径（改名会往里加）。annoDoc 与恢复令牌共用同一个集合：
  // 它们是同一份文档的两个凭据，路径历史必须一致。
  const paths = new Set([annoPathKey(p)]);
  // 新文档成为当前文档的时刻：凭据与状态一起换。放在这里而不是 loadPdf 开头，
  // 是因为 loadPdf 开头到真正换页之间还有一段销毁等待，那期间显示的仍是上一份。
  annoDoc = { path: p, gen: loadSeq, sid, paths };
  App.state.annoState = { status: 'unknown', annoPath: '', error: '' };
  App.state.annoBrokenNotified = false;
  const token = { gen: loadSeq, path: p, sid, paths, promise: null };
  // 换了文档：旧会话的下一次请求不该再被解析到任何路径上
  if (prevTok && prevTok.sid && prevTok.sid !== sid) dropAnnoSession(prevTok);
  annoRestore = token;
  pushAnnoSession(token);
  token.promise = restoreAnnos(p, token);
  return token;
}

// 等到「这一份文档、这一次加载」的标注恢复出结果。
// 返回 true 表示等到了、且等待期间没有切文档（可以放心用 App.state.annoState 判断）。
// 判定「还没切走」靠的是恢复令牌 + 当前路径：令牌换了或路径变了都说明换了文档。
// 刻意不比对 loadSeq——下一份文档可能已经开始加载（loadSeq 已递增）但还没装上去，
// 那种情况下这份文档的标注仍然是可信的，该保存就得保存。
async function annoRestoreSettled(path0, gen0) {
  const t = annoRestore;
  if (!t || !t.promise) return false;
  if (t.gen !== gen0 || !annoTokenAt(t, path0)) return false;
  try { await t.promise; } catch (_) {}
  // 改名会把令牌的当前路径换成新路径，这里同样用「属于这份文档」来判断，
  // 不再拿调用方可能已经过期的 path0 去硬比（J03）。
  return annoRestore === t && annoTokenAt(t, App.state.filePath);
}

function annoStateOk() {
  const st = App.state.annoState;
  if (!st) return false;
  // 补 ID 没落盘时，内存里的 id 还没进文件：此时保存会把「库已按新 id 关联」的假设打乱
  if (st.migration === 'failed') return false;
  // library-failed（id 已在文件里、标签关联还没迁完）不影响保存标注本体：标注能存能改，
  // 待办映射由主进程留在 sidecar 里，下次加载 / 点重试再补
  return st.status === 'ok' || st.status === 'missing';
}

// 不是 unknown/broken 才返回空串。调用前必须先 await annoRestoreSettled。
function annoUnsafeReason(force) {
  const st = App.state.annoState;
  if (force) return '';
  if (!st) return '标注状态未知';
  if (st.status === 'broken') return st.error || '标注文件读不出来';
  if (st.migration === 'failed') return st.error || '标注文件写不进去，本次不保存标注';
  if (st.status !== 'ok' && st.status !== 'missing') return '标注还没有读完（不能把「没读完」当成「没有标注」）';
  return '';
}

// 兼容旧调用点：只问「是不是已确认损坏」
function annoBrokenReason() {
  const st = App.state.annoState;
  if (!st || st.status !== 'broken') return '';
  return st.error || '标注文件读不出来';
}
App.annoBrokenReason = annoBrokenReason;

function annoBrokenMessage() {
  const st = App.state.annoState;
  if (st && st.migration === 'library-failed') {
    return '标注的标签关联还没迁到新 ID（' + (st.error || '库写入失败') + '）。标注本身照常保存；' +
      '点状态栏的「重试」或下次打开这份文档会自动补完。';
  }
  if (st && st.migration === 'failed') {
    return '标注文件当前写不进去，这次改动不会保存；恢复权限后点状态栏的「重试」即可（不必重启）';
  }
  if (st && st.status !== 'broken') {
    return '标注还在读取，这次改动先留在内存里；读完会自动补存（不必重画）';
  }
  const name = st && st.annoPath ? st.annoPath.split(/[\\/]/).pop() : '标注文件';
  return name + ' 已损坏，本次修改不会保存（原文件保留在 ' + (st.annoPath || 'annotations 目录') + '），' +
    '可在命令面板执行「重建标注文件」把原文件另存一份后重新开始';
}

/*
 * 标注内容的指纹：用来判断「这一份有没有还没落盘的改动」。
 *
 * 关键点（复查 G01）：指纹必须代表「磁盘上有什么」，不能拿合并后的内存去算。
 * 读盘期间用户可能已经画了东西——那批内容不在磁盘上，如果把它们算进基线，
 * 之后 annoHasUnsaved() 会认为「都存过了」，迁移持续失败时就把人放走，刚画的笔迹就没了。
 * 所以恢复完成时用**主进程返回的 pages** 算基线，保存成功时用**实际发出去的那份快照**算基线。
 */
App.annoHasUnsaved = annoHasUnsaved;

function annoSigOfPages(pages) {
  const list = [];
  for (const p of (pages || [])) {
    const arr = (p && p.shapes) || [];
    if (!arr.length) continue;
    list.push([Number(p.page) || 1, arr]);
  }
  list.sort((a, b) => a[0] - b[0]);
  try { return JSON.stringify(list); } catch (_) { return ''; }
}

function annoSignature() {
  const s = App.state;
  if (!s || !s.annos) return '[]';
  const keys = [];
  for (const n of s.annos.keys()) keys.push(n);
  keys.sort((a, b) => a - b);
  const out = [];
  for (const n of keys) {
    const arr = s.annos.get(n) || [];
    if (!arr.length) continue;
    out.push([n, arr]);
  }
  try { return JSON.stringify(out); } catch (_) { return ''; }
}

function annoMarkSaved(sig) {
  App.state.annoSavedSig = (typeof sig === 'string' && sig) ? sig : annoSignature();
}

function annoHasUnsaved() {
  const s = App.state;
  // 不知道该跟哪份比就不敢放行：宁可多问一句，也不能把没落盘的内容当成已保存（G01）
  if (!s || typeof s.annoSavedSig !== 'string') return true;
  const now = annoSignature();
  if (!now) return true;          // 算不出指纹同样按「可能有改动」处理
  return now !== s.annoSavedSig;
}

/*
 * 重试老标注的 ID 迁移（F01）。
 *
 * 只补「已落盘 id → 库标签关联」这一半：渲染层内存里的形状 id 在加载时就拿到了，
 * 所以这里不动笔迹，也就不会用旧 sidecar 覆盖用户新画的内容。
 * 期间切了文档 / 又加载了一次，结果一律丢弃——不能把旧任务的状态套到新文档上。
 */
async function retryAnnoMigration(pathArg) {
  const p = String(pathArg || App.state.filePath || '');
  if (!p || !window.pdfBridge || !window.pdfBridge.migrateAnnos) return false;
  const gen0 = loadSeq;
  const doc0 = annoDoc;
  let r = null;
  try {
    r = await window.pdfBridge.migrateAnnos(p, doc0 && doc0.sid ? { sessionId: doc0.sid } : undefined);
  } catch (err) { r = { ok: false, migration: 'failed', error: String((err && err.message) || err) }; }
  if (gen0 !== loadSeq || annoDoc !== doc0
    || !(annoSamePath(App.state.filePath, p) || annoTokenAt(doc0, p))) return false;
  const st = App.state.annoState || {};
  if (r && r.ok && (r.migration === 'ok' || r.migration === '')) {
    App.state.annoState = Object.assign({}, st, {
      migration: 'ok',
      status: st.status === 'unknown' ? 'ok' : st.status,
      error: '',
    });
    App.state.annoBrokenNotified = false;
    setStatus(r.remapped ? '标注关联已迁移完成（' + r.remapped + ' 条）' : '标注关联已确认完成');
    // 没有任何未保存笔迹时顺手把状态栏恢复成「已保存」（命令面板直接重试也走这里）
    if (!annoHasUnsaved()) setAnnoSaveState('ok');
    return true;
  }
  App.state.annoState = Object.assign({}, st, {
    // 主进程给的是 sidecar-failed / library-failed / broken 这些细分原因，
    // 渲染层只认两种状态：'failed'（id 还没落盘，不能保存标注）与 'library-failed'（只差库索引）
    migration: (r && r.migration === 'library-failed') ? 'library-failed' : 'failed',
    error: (r && r.error) || '标注文件仍然写不进去',
  });
  return false;
}
App.retryAnnoMigration = retryAnnoMigration;
App.annoNeedsMigration = function () {
  const st = App.state && App.state.annoState;
  return !!st && (st.migration === 'failed' || st.migration === 'library-failed');
};

// 同一份文档的保存串行执行：改名迁移、H01 的补存循环、600ms 防抖都可能同时想写。
// 并发写同一份 sidecar 会让较旧的快照最后落地，队列保证后一次一定基于最新内存。
let annoSaveQueue = Promise.resolve();
function saveAnnosNow(force) {
  // 排队时锁定文档；尤其 force 只能重建用户当时选择的那份文件（K04）。
  const docToken = annoDoc;
  const run = () => annoDoc === docToken ? saveAnnosNowInner(force) : false;
  const next = annoSaveQueue.then(run, run);
  annoSaveQueue = next.then(() => {}, () => {});
  return next;
}

// force = 用户明确要求重建（主进程会先把损坏的原文件另存为 *.broken-<时间戳>.json）
async function saveAnnosNowInner(force) {
  const s = App.state;
  if (!s.filePath || !window.pdfBridge.saveAnnos) return;
  // 这份快照属于哪个文档：路径 + 「当前已显示文档」的凭据
  const sendPath = s.filePath;
  const docToken = annoDoc;
  setAnnoSaveState('saving');
  if (!force) {
    // 先看这次文档的标注有没有读完，再决定动不动笔（R7-01）：
    // 刚打开就保存会把「空」写回去，覆盖上次正常保存的标注，且主进程的损坏检查查不出来
    // ——磁盘上那份是把.request 写成功的合法 JSON，看起来跟「用户删光了」一模一样。
    // 凭据取「当前已显示文档」的那一份，不是全局 loadSeq——下一份可能正在加载但还没装上去
    const path0 = annoDoc.path || s.filePath;
    const gen0 = annoDoc.gen >= 0 ? annoDoc.gen : loadSeq;
    const settled = annoSamePath(path0, s.filePath) ? await annoRestoreSettled(path0, gen0) : false;
    if (!settled) {
      // 这批改动还留在内存里，别让用户白画：等这次读盘落地后再补一次（最多重试 20 次，
      // 避免在没有恢复句柄的环境里空转出一个永不停止的定时器）
      clearTimeout(App._annoSaveTimer);
      if (annoRetry < 20) { annoRetry++; App._annoSaveTimer = setTimeout(saveAnnosNow, 300); }
      return false;
    }
    // 迁移没完成时先就地重试一次：磁盘可能已经恢复可写，用户点「重试」也要能走通（F01）。
    // 重试只补库索引，不动内存里的笔迹，所以失败期间新画的标注不会被旧 sidecar 覆盖。
    const mig = s.annoState && s.annoState.migration;
    if (mig === 'failed' || mig === 'library-failed') {
      await retryAnnoMigration(s.filePath);
      if (!annoSamePath(s.filePath, path0)) return false;   // 期间切了文档：这次保存不属于新文档
    }
    const why = annoUnsafeReason(force);
    if (why) {
      const st = s.annoState;
      const what = (st && st.status === 'broken') ? '标注文件已损坏'
        : (st && st.migration === 'failed') ? '标注文件写不进去'
          : '标注还没有读完';
      setStatus('标注没有保存：' + what + '（' + why + '）');
      setAnnoSaveState('error', what + '（' + why + '）');
      // 每次改动都弹会把界面刷爆，一份文档只提示一次
      if (!s.annoBrokenNotified) { s.annoBrokenNotified = true; toast(annoBrokenMessage(), 7000); }
      return false;
    }
  }
  const pages = [];
  for (const [n, shapes] of s.annos) {
    if (!shapes || !shapes.length) continue;
    // v8：稳定 id 兜底（库里按 id 存标签 / 所属条目，缺 id 会串位）
    for (const sh of shapes) if (!sh.id && window.Anno) sh.id = window.Anno.newAnnoId();
    pages.push({ page: n, shapes: JSON.parse(JSON.stringify(shapes)) });
  }
  // 成功回执只能确认**这一份**快照：等待 IPC 期间用户再画的东西不能被顺手标成已保存（G01）
  const sentSig = annoSigOfPages(pages);
  const sendOpts = { sessionId: docToken && docToken.sid, force: !!force };
  try {
    const result = await window.pdfBridge.saveAnnos(sendPath, pages, sendOpts);
    // 回执只属于发出去时的那份文档。等待期间切了文档就丢弃；
    // 但这份文档刚在磁盘上改过名时**不能**丢：主进程已经按会话把它写到新路径了，
    // 拿旧路径去比只会把一次真正成功的保存判成失败（J03）。
    if (annoDoc !== docToken
      || !(annoSamePath(App.state.filePath, sendPath) || annoTokenAt(docToken, sendPath))) {
      return result === true || (result && result.ok === true) ? true : false;
    }
    if (result !== true && !(result && result.ok === true)) {
      // 主进程拦下来的（读盘时还没查出来，或状态还没回来就先改了标注）：
      // 把状态补上，后续归档 / 保存才会一起停手
      if (result && result.broken) {
        s.annoState = { status: 'broken', annoPath: result.annoPath || s.annoState.annoPath, error: result.error || '' };
        setStatus('标注没有保存：标注文件已损坏（原文件已保留）');
        setAnnoSaveState('error', '标注文件已损坏，原文件已保留');
        if (!s.annoBrokenNotified) { s.annoBrokenNotified = true; toast(annoBrokenMessage(), 7000); }
        return false;
      }
      throw new Error((result && result.error) || '写入失败');
    }
    if (force) {
      // 重建成功：磁盘上现在是一份干净的标注，后续自动保存恢复
      s.annoState = { status: 'ok', annoPath: s.annoState.annoPath, error: '' };
      s.annoBrokenNotified = false;
    }
    annoMarkSaved(sentSig);   // 只确认发出去的那份快照，不是「此刻内存里的全部」
    // 回执期间用户可能又画了东西：那时最新状态仍是 dirty，状态栏不能抢着报「已保存」（H01）
    if (annoHasUnsaved()) setAnnoSaveState('saving');
    else setAnnoSaveState('ok');
    return force && result && result.backup ? result : true;
  } catch (err) {
    // 失败提示也只属于发出去时的那份文档，别让旧文档的失败显示在新文档上
    if (annoDoc !== docToken
      || !(annoSamePath(App.state.filePath, sendPath) || annoTokenAt(docToken, sendPath))) return false;
    setStatus('标注保存失败：' + err.message);
    setAnnoSaveState('error', err.message);
    toast('标注尚未保存，请检查磁盘或目录权限后重试', 5000);
    return false;
  }
}
App.flushAnnos = saveAnnosNow;

/*
 * 离开 / 关闭文档时的统一保存边界（H01）。
 *
 * 一次 saveAnnos 成功只说明「发出去的那份快照」落盘了，不说明「此刻内存里的全部」落盘了：
 * 等 IPC 回执时页面还停在当前文档上，用户完全可以继续画。以前 flushBeforeLeave 与
 * handleWillClose 都是「一次 flush 返回 true 就放行」，于是等待期间的新笔迹随切文档一起消失。
 *
 * 判定改成「同一份文档的最新指纹已经确认落盘」：
 *   · 每轮锁定文档令牌，发出最新快照，回执只确认该快照；仍 dirty 就补存下一轮；
 *   · 等待期间文档被换掉 → 立刻中止这次离开，不能拿 B 的状态当 A 已保存；
 *   · 补存失败或用户持续编辑 → 留在当前文档给出重试提示，不做无限补存；
 *   · 打开另一份文档、切标签、关标签、关窗全部走这里，不再各入口自行判断。
 * 保存循环期间暂停 600ms 自动保存定时器（notifyAnnoChanged 里配合），避免两个
 * 快照并发写同一个 sidecar、较旧的那份最后落地。
 */
const MAX_LEAVE_SAVE_ROUNDS = 5;

async function flushAnnosUntilClean(where, opts) {
  const o = opts || {};
  const s = App.state;
  const docPath = o.path || s.filePath;
  const tabId = o.tabId !== undefined ? o.tabId : App.activeTabId;
  const restorePath = annoDoc.path || docPath;
  const restoreGen = annoDoc.gen >= 0 ? annoDoc.gen : loadSeq;
  const docToken = annoDoc;
  const restoreToken = annoRestore;
  const sameDoc = () => App.state.filePath === docPath
    && App.activeTabId === tabId
    && annoDoc === docToken && annoRestore === restoreToken;

  // 没有文档 / 没有保存通道：本来就没有可丢的内容
  if (!s.filePath || !window.pdfBridge || !window.pdfBridge.saveAnnos) return { ok: true };

  // 先等这批标注读完（R7-01）：读到的内容会并进内存，存下去才是「旧的 + 新的」。
  // 等的是「当前已显示文档」那一份，不是正在加载的下一份（R-v1.6c-02）。
  // 关窗时给个上限，避免恢复句柄一直不落地把窗口永久卡住。
  if (o.restoreTimeout) {
    await Promise.race([
      annoRestoreSettled(restorePath, restoreGen),
      new Promise((r) => setTimeout(r, o.restoreTimeout)),
    ]);
  } else {
    await annoRestoreSettled(restorePath, restoreGen);
  }
  if (!sameDoc()) return { ok: false, error: '文档已切换，已取消' + (where || '离开') };
  // 已经发出的重建也在保存队列里；不能因当前状态 broken 就提前放行并注销会话。
  await annoSaveQueue;
  if (!sameDoc()) return { ok: false, error: '文档已切换，已取消' + (where || '离开') };
  if (!await flushBookmarkQueue()) return { ok: false, error: '书签仍在保存，请稍后重试' };
  if (!sameDoc()) return { ok: false, error: '文档已切换，已取消' + (where || '离开') };

  // 标注文件损坏时不能 flush（会把还能人工修复的原文件换成一份合法空数据），
  // 但也不能因此把导航卡死：如实提示，让人能走。这是唯一「明知没保存仍放行」的分支。
  if (annoBrokenReason()) {
    clearTimeout(App._annoSaveTimer);
    return {
      ok: true,
      warn: '当前文档的标注文件已损坏，改动没有保存' + (where ? '（' + where + '后这些改动会丢失）' : ''),
    };
  }

  App._annoLeaveSaving = (App._annoLeaveSaving || 0) + 1;
  let lastDirtySig = '';
  try {
    for (let round = 0; round < MAX_LEAVE_SAVE_ROUNDS; round++) {
      if (!sameDoc()) return { ok: false, error: '文档已切换，已取消' + (where || '离开') };
      clearTimeout(App._annoSaveTimer);
      setAnnoSaveState('saving');
      const res = await App.flushAnnos();
      if (!sameDoc()) return { ok: false, error: '文档已切换，已取消' + (where || '离开') };
      // 标注回执等待期间也可能新增书签，最后一次放行前一并收口。
      if (!await flushBookmarkQueue()) return { ok: false, error: '书签仍在保存，请稍后重试' };
      if (!sameDoc()) return { ok: false, error: '文档已切换，已取消' + (where || '离开') };
      if (res === false) {
        // 迁移没完成、但这一趟没有新增/修改标注：没有内容会丢，允许安全离开（F01）。
        // 有改动时仍然拦住——静默放行等于把用户刚画的笔迹丢掉。
        const st0 = App.state.annoState;
        if (st0 && st0.migration === 'failed' && !annoHasUnsaved()) {
          return { ok: true, note: '标注 ID 迁移未完成，本次没有未保存的改动' };
        }
        return { ok: false, error: '标注没能写入磁盘（磁盘空间或目录权限？）' };
      }
      if (!annoHasUnsaved()) {
        setAnnoSaveState('ok');   // 最新状态确实干净了才报「已保存」（H01）
        return { ok: true };
      }
      // 回执之后又出现新版本：下一轮补存。若两轮之间指纹没变化却仍 dirty，
      // 说明保存没有真正确认这份快照，别空转成死循环。
      const sig = annoSignature();
      if (sig && sig === lastDirtySig) return { ok: false, error: '标注保存没有跟上新改动' };
      lastDirtySig = sig;
    }
    return { ok: false, error: '离开期间标注一直在变化，请先停笔再重试' };
  } finally {
    App._annoLeaveSaving = Math.max(0, (App._annoLeaveSaving || 1) - 1);
    // 被拦下来时，内存里的新内容仍要接着尝试自动保存，不能只留一条错误提示。
    if (App._annoLeaveSaving === 0 && annoHasUnsaved() && App.state.filePath === docPath) {
      clearTimeout(App._annoSaveTimer);
      App._annoSaveTimer = setTimeout(saveAnnosNow, 600);
    }
  }
}
App.flushAnnosUntilClean = flushAnnosUntilClean;

// 关窗握手（v1.6d）：主进程拦下 close，等这里把标注与笔记都存完再真正关闭。
// 顺序有讲究：笔记先存（它可能改动条目标题），标注后存；任一步失败都要如实回报，
// 让主进程保留窗口——把没保存的内容关掉是最坏的失败方式。
async function handleWillClose() {
  let ok = true;
  let error = '';
  try {
    if (window.LibraryUI && LibraryUI.flushPendingSaves) {
      if (!await LibraryUI.flushPendingSaves()) { ok = false; error = '笔记没能保存到磁盘。'; }
    }
  } catch (e) { ok = false; error = '笔记保存出错：' + (e && e.message ? e.message : e); }
  if (ok) {
    try {
      // 标注还在读盘（刚打开就关窗）时最多等 1.5s：直接 flush 会被保护拦成失败，
      // 用户看到的却是「保存失败」的弹窗，容易误判成丢数据。
      const r = await flushAnnosUntilClean('关闭窗口', { restoreTimeout: 1500 });
      if (!r.ok) { ok = false; error = r.error || '标注没能写入磁盘。'; }
      else if (r.note) App._lastCloseFlushNote = r.note;
    } catch (e) { ok = false; error = '标注保存出错：' + (e && e.message ? e.message : e); }
  }
  saveReadingPositionNow();
  if (window.pdfBridge && pdfBridge.closeReady) pdfBridge.closeReady({ ok, error });
  // 给回归留个可读的结果（关窗后窗口就没了，探针没法再问一次）
  App._lastCloseFlush = { ok, error };
  return { ok, error };
}
App.handleWillClose = handleWillClose;
if (window.pdfBridge && pdfBridge.onWillClose) pdfBridge.onWillClose(handleWillClose);

// 「关闭当前页面」模式下的系统 ✕ / Alt+F4（由主进程拦下 close 后发来 app-request-close）：
// 1. 正在阅读页面上：走 closeTab 只关当前激活标签（内部先 flush 标注）；关完最后一个标签时
//    closeTab 会调 closeDocument() 回到书库，不退出软件。
// 2. 当前停在书库界面、后台还有打开的标签：留在书库，不退出软件。
// 3. 已经没有任何打开的标签：书库没有页面可关，通知主进程真正关窗退出（否则窗口会永远关不掉）。
async function handleAppCloseRequest() {
  if (!App.tabs.length) {
    App._lastCloseAction = 'quit';
    if (window.pdfBridge && pdfBridge.closeWindowNow) pdfBridge.closeWindowNow();
    return { action: 'quit' };
  }
  if (window.LibraryUI && LibraryUI.isOpen && LibraryUI.isOpen()) {
    App._lastCloseAction = 'stay-library';
    return { action: 'stay-library' };
  }
  if (App.activeTabId && tabById(App.activeTabId)) {
    await closeTab(App.activeTabId);
    App._lastCloseAction = App.tabs.length ? 'closed-current' : 'returned-library';
    return { action: App._lastCloseAction };
  }
  App._lastCloseAction = 'noop';
  return { action: 'noop' };
}
App.handleAppCloseRequest = handleAppCloseRequest;
if (window.pdfBridge && pdfBridge.onAppCloseRequest) pdfBridge.onAppCloseRequest(handleAppCloseRequest);

// 切文档 / 关标签前先保存当前标注。返回 true 表示可以继续走。
// 打开文档、切标签、关标签都调这里；是否放行只由统一保存边界决定（H01）。
async function flushBeforeLeave(where) {
  const r = await flushAnnosUntilClean(where);
  if (r.ok) {
    flushPageReport();
    if (r.warn) toast(r.warn, 6000);
    if (r.note) toast('标注 ID 迁移没完成，但当前没有未保存的改动；下次打开这份文档会自动再试一次', 6000);
    return true;
  }
  toast('标注尚未保存，已取消' + (where || '离开文档') + '；' +
    (r.error || '请等待标注读取完成，或解决写入问题后重试'), 6000);
  return false;
}
App.flushBeforeLeave = flushBeforeLeave;

// 显式重建：把损坏的原文件先另存一份，再用内存里的标注重写。
// 只应在用户确认「原文件我不要了 / 已自己备份」之后调用（命令面板入口）。
App.rebuildAnnosFile = async function () {
  const s = App.state;
  if (!s.filePath) return { ok: false, error: '没有文档路径' };
  const docToken = annoDoc;
  const changed = () => annoDoc !== docToken;
  // 重建的判断依据是「读盘状态」，而状态要等这次读盘结束才有意义；
  // 没等就直接看 'unknown'，会把「还在读」误判成「没坏，无需重建」。
  await annoRestoreSettled(annoDoc.path || s.filePath, annoDoc.gen);
  if (changed()) return { ok: false, error: '文档已切换，重建已取消' };
  // 迁移没走完不是「文件坏了」：这里绝不能 force 重建（那会把一份有效文件换成内存快照），
  // 只能补做迁移。状态栏的「重试」与这里是同一个入口（F01）。
  const mig = s.annoState && s.annoState.migration;
  if (mig === 'failed' || mig === 'library-failed') {
    const done = await retryAnnoMigration(s.filePath);
    if (changed()) return { ok: false, error: '文档已切换，重建已取消' };
    if (done) {
      setStatus('标注 ID 迁移已补完，无需重建');
      refreshAnnoPane();
      return { ok: true, note: '迁移已补完，标注文件没有损坏，无需重建' };
    }
    const err = (s.annoState && s.annoState.error) || '标注文件仍然写不进去';
    setStatus('迁移还没完成：' + err);
    toast('标注文件没有损坏，只是 ID 迁移没走完（' + err + '）。请解决写入问题后点状态栏的「重试」；' +
      '不要用「重建标注文件」绕过——那会把有效标注换成内存里的副本。', 8000);
    return { ok: false, migration: 'failed', error: err };
  }
  if (annoBrokenReason() === '') return { ok: true, note: '当前标注文件没有损坏，无需重建' };
  clearTimeout(App._annoSaveTimer);
  const r = await saveAnnosNow(true);
  if (changed()) return { ok: false, error: '文档已切换，重建结果不属于当前文档' };
  if (r && r.ok === true && r.backup) {
    setStatus('已重建标注文件；原文件另存为 ' + r.backup.split(/[\\/]/).pop());
    toast('已重建标注文件；损坏的原文件已另存一份：' + r.backup, 7000);
    refreshAnnoPane();
    return { ok: true, backup: r.backup };
  }
  const msg = (r && r.error) || '重建失败';
  setStatus('重建标注文件失败：' + msg);
  toast('重建失败：' + msg, 6000);
  return { ok: false, error: msg };
};
// v29：探针入口 —— 导入 PDF 自带批注（与界面按钮同一条路径）
App.importNativeAnnos = function (opts) {
  return window.NativeAnnos ? window.NativeAnnos.import(opts) : Promise.resolve({ ok: false, error: 'NativeAnnos 未加载' });
};
App.closeDocument = closeDocument;   // v9：探针/外部关闭文档（顺带停朗读）

// 标注是自动保存的，别让用户猜：状态栏给「正在保存 / 已保存 / 保存失败·重试」。
// 失败会一直留在界面上直到成功或用户离开，点一下就能重试。
function setAnnoSaveState(kind, detail) {
  const el = document.getElementById('anno-save-state');
  if (!el) return;
  el.classList.remove('is-saving', 'is-error');
  delete el.dataset.retry;
  if (kind === 'saving') {
    el.classList.add('is-saving');
    el.textContent = '正在保存标注…';
    el.title = '标注自动保存';
  } else if (kind === 'migrate') {
    // 标注本体能存，只有标签关联还没迁完：别写成「保存失败」，否则用户会以为字也丢了
    el.classList.add('is-error');
    el.textContent = '标签关联待迁移 · 重试';
    el.title = (detail || '老标注的标签关联还没迁到新 ID') + '；点这里重试';
    el.dataset.retry = '1';
  } else if (kind === 'error') {
    el.classList.add('is-error');
    el.textContent = '保存失败 · 重试';
    el.title = (detail || '标注尚未写入磁盘') + '；点这里重试';
    el.dataset.retry = '1';
  } else {
    el.textContent = '标注已保存';
    el.title = '标注自动保存';
  }
}
App.setAnnoSaveState = setAnnoSaveState;
App.notifyAnnoChanged = function () {
  refreshAnnoPane();
  setAnnoSaveState('saving');
  clearTimeout(App._annoSaveTimer);
  // 离开 / 关窗的保存循环正在跑：它会把每一轮的最新快照补存到底。
  // 这里再排一个 600ms 定时器会与它并发写同一份 sidecar，反而可能让较旧的
  // 快照最后落地（H01）。交给循环统一收口，循环结束/中止时再补排一次。
  if (App._annoLeaveSaving > 0) return;
  App._annoSaveTimer = setTimeout(saveAnnosNow, 600);
};

async function restoreAnnos(filePath, token) {
  const t = token || annoRestore;
  const sid = (t && t.sid) || '';
  const annoOpts = sid ? { sessionId: sid } : undefined;
  // 读盘期间可能已经切到别的文档（甚至切走又切回来），也可能这份文档刚在磁盘上改了名。
  // 判定只认「这次恢复仍是当前恢复」+「当前文档就是它」，不再拿发起时的旧路径去比——
  // 改名会让旧路径永远对不上，回执被丢掉、annoState 停在 unknown，之后保存与导航全被卡死（J03）。
  const stillCurrent = () => annoRestore === t && annoTokenAt(t, App.state.filePath);
  // 书签与标注同一个 sidecar：无论有没有标注都要读一份。
  // bookmarksReady 让「刚打开就按 B」的操作等这次读盘完成，避免用空数组覆盖磁盘上的书签。
  if (filePath && window.pdfBridge.bookmarksLoad) {
    App.state.bookmarksReady = (async () => {
      try {
        const bm = await window.pdfBridge.bookmarksLoad(filePath, annoOpts);
        if (stillCurrent()) {
          App.state.bookmarks = bm?.bookmarks || [];
          App.state.manualRefs = bm?.manualRefs || {};
          renderBookmarks();
          scheduleManualReference();
        }
      } catch (_) {}
    })();
    await App.state.bookmarksReady;
  }
  if (!filePath) return;
  // annoState 已在 startAnnoRestore() 里重置（那一刻这份文档才成为当前文档）。
  // 这里再置一次会把「读盘期间已经被更新的加载换掉」的状态又打回 unknown，反而更危险。
  if (!window.pdfBridge.loadAnnos && !window.pdfBridge.loadAnnosState) {
    // 压根没有读标注的通道，也就没有什么「还没读完」可等——留在 unknown 会把所有保存永久挡住
    App.state.annoState = { status: 'ok', annoPath: '', error: '' };
    annoMarkSaved(annoSigOfPages([]));
    return;
  }
  // 优先用「带状态」的读法：空数组既可能是「没标注过」，也可能是「读不出来」，
  // 后者如果当成前者，下一次自动保存 / 归档就把还能修复的原文件覆盖了（R6-01）
  let res = null;
  try {
    res = window.pdfBridge.loadAnnosState
      ? await window.pdfBridge.loadAnnosState(filePath, annoOpts)
      : { ok: true, status: 'ok', pages: await window.pdfBridge.loadAnnos(filePath, annoOpts) };
  } catch (err) {
    res = { ok: false, status: 'broken', pages: [], error: String((err && err.message) || err) };
  }
  if (!res) res = { ok: false, status: 'broken', pages: [], error: '没有返回结果' };
  if (!stillCurrent()) return;
  const st = res.status || (res.ok === false ? 'broken' : 'ok');
  // 回执可能在改名前已完成读取；改名通知提供的当前位置比旧回执里的路径更新（K03）。
  const annoPath = !annoSamePath(t.path, filePath) && App.state.annoState.annoPath
    ? App.state.annoState.annoPath : (res.annoPath || '');
  App.state.annoState = {
    status: st,
    annoPath,
    error: res.error || '',
    // 老标注补稳定 ID 没能落盘：标注能看，但关联没迁移，本次不让自动保存（见 annoUnsafeReason）
    migration: res.migration || '',
  };
  if (st === 'broken') {
    // 不写任何标注，也不再往下走：内存里的空不是磁盘上的真相。
    // 状态栏 + 一次性提示，说清「修改不会保存」和原文件在哪，别让用户以为标注丢了。
    setStatus('标注文件读不出来，已按空标注显示；修改将不会保存（原文件已保留）');
    toast('标注文件已损坏（' + (res.error || '读取失败') + '）。为免覆盖原文件，本次打开期间不会自动保存标注。' +
      '可在命令面板执行「重建标注文件」把原文件另存后重新开始。', 8000);
    return;
  }
  if (res.migration === 'failed') {
    setStatus('标注文件暂时写不进去，本次不会自动保存标注（标签关联未改动）');
    toast('标注文件当前写不进去（' + (res.error || '权限或磁盘') + '）。标注照常显示，但这次打开不会自动保存；' +
      '恢复写权限后点状态栏的「重试」即可完成，不必重启应用。', 8000);
  } else if (res.migration === 'library-failed') {
    // id 已经写进文件了，只是库里的标签关联还没迁完：标注照常能存能改，
    // 别把它当成「不能保存」——那会让用户白白丢一批新标注（F02 的报警不该变成新的阻塞）
    setStatus('标注 ID 已迁移，标签关联还差一步（可点状态栏重试）');
    setAnnoSaveState('migrate', res.error || '库里的标签关联还没写完');
    toast('标注已经可以正常保存；只是标签关联还没写进文献库（' + (res.error || '库写入失败') + '）。' +
      '点状态栏的「重试」或下次打开会自动补完。', 7000);
  }
  const saved = Array.isArray(res.pages) ? res.pages : [];
  const s = App.state;
  const diskPages = [];
  const clip = (n) => Math.min(s.numPages, Math.max(1, n));
  for (const entry of saved) {
    const n = clip(entry.page || 1);
    const arr = s.annos.get(n) || [];
    for (const sh of (entry.shapes || [])) arr.push(sh);
    s.annos.set(n, arr);
    const bucket = diskPages.find((p) => p.page === n);
    if (bucket) bucket.shapes = bucket.shapes.concat(entry.shapes || []);
    else diskPages.push({ page: n, shapes: (entry.shapes || []).slice() });
  }
  for (const n of s.annos.keys()) Anno.renderPage(n);
  refreshAnnoPane();
  // 基线只认「这次从磁盘读回来的内容」：读盘期间用户新画的笔迹不在里面，
  // 因此仍是 dirty——迁移一恢复可写就会补存，不会在切文档时被当成「已保存」丢掉（G01）
  annoMarkSaved(annoSigOfPages(diskPages));
}

// ---------- 翻页导航（滚动定位） ----------
// 「有效阅读模式」：spread 是 PDF 的阅读偏好；富文档（Word/PPT/EPUB 转 HTML）没有对开，
// 一律按单页执行。显示、可见性、观察器、导航都读这里，避免工具栏/保存页码/朗读
// 与实际展示位置不一致。用户偏好本身仍留在 App.state.viewMode，切回 PDF 自动恢复。
function effectiveViewMode() {
  const m = App.state.viewMode;
  if (App.state.mode === 'rich') return m === 'scroll' ? 'scroll' : 'page';
  return m;
}
App.effectiveViewMode = effectiveViewMode;

// 单页 / 双页对开模式：只显示当前页（对开时加它的搭档页），其余 display:none（.is-current 标记）
function applyPageVisibility(cur) {
  const mode = effectiveViewMode();
  const show = new Set();
  if (mode === 'page') show.add(cur);
  if (mode === 'spread') for (const n of spreadPair(cur)) if (n) show.add(n);
  for (let n = 1; n <= App.state.numPages; n++) {
    const el = App.pageEl(n);
    if (!el) continue;
    el.classList.toggle('is-current', show.has(n));
  }
}

// 双页对开的搭档规则（书刊习惯：偶数页在左、奇数页在右，第 1 页封面单独占右位）
// 返回 [leftPage, rightPage]，rightPage 可能为 null（落单）。
function spreadPair(cur) {
  const total = App.state.numPages || 1;
  cur = Math.min(total, Math.max(1, cur));
  if (cur === 1) return [null, 1];
  if (cur % 2 === 0) return [cur, cur + 1 <= total ? cur + 1 : null];
  return [cur - 1, cur];
}
App.spreadPair = spreadPair;

// 阅读方式的三种 body class（连续 / 单页 / 对开），加载与切换共用。
// 富文档没有对开布局，按有效模式落到 view-page。
function applyViewModeClass() {
  const m = effectiveViewMode();
  document.body.classList.toggle('view-page', m === 'page');
  document.body.classList.toggle('view-spread', m === 'spread');
}

// 工具栏上「双页 / 独立缩放」两个按钮的状态：点亮 = 当前生效。
// 早先按钮永远没有激活态，用户点完只能靠「页面变没变」猜，遇上富文档（不支持对开）就会觉得「点了没反应」。
function updateViewModeUI() {
  const eff = effectiveViewMode();
  const spreadBtn = App.els.spread || $('btn-spread');
  if (spreadBtn) {
    const on = eff === 'spread';
    spreadBtn.classList.toggle('active', on);
    spreadBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    // 富文档没有对开布局：把按钮画淡（仍可点，点了会说明原因）
    spreadBtn.classList.toggle('is-disabled', App.state.mode === 'rich');
  }
  // 页面排列是图形分段控件：当前选项要能一直读出来，不能只靠「点完页面变没变」
  for (const [id, mode] of [['btn-vm-scroll', 'scroll'], ['btn-vm-page', 'page']]) {
    const b = $(id);
    if (!b) continue;
    const on = eff === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    // 富文档没有对开：双页之外的两种排列仍可用，不做禁用
  }
  const zoomBtn = $('btn-spread-zoom');
  if (zoomBtn) {
    zoomBtn.hidden = eff !== 'spread';
    const on = perPageZoomActive();
    zoomBtn.classList.toggle('active', on);
    zoomBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}
App.updateViewModeUI = updateViewModeUI;

// 切换阅读方式：连续滚动 / 单页翻页 / 双页对开
App.setViewMode = function (mode) {
  const m = mode === 'page' ? 'page' : (mode === 'spread' ? 'spread' : 'scroll');
  const beforeEff = effectiveViewMode();
  App.state.viewMode = m;
  // 离开对开就把页级缩放清零：留着会让下次进对开时「凭空有一页是大的」
  if (m !== 'spread') clearPageZoom();
  applyViewModeClass();
  applyPageVisibility(App.state.currentPage);
  const eff = effectiveViewMode();
  if (eff !== 'scroll') {
    // 单页 / 对开：把要显示的页渲染出来，其余页先不渲染（省内存）
    if (App.state.mode === 'pdf') {
      const targets = eff === 'spread' ? spreadPair(App.state.currentPage).filter(Boolean) : [App.state.currentPage];
      for (const n of targets) ensurePageRendered(n);
      // 从连续模式切进来时，之前散落的已渲染页要一并回收
      freePagesExcept(targets);
    }
  } else if (App.state.mode === 'pdf') {
    renderVisiblePages();
  }
  relayoutKeepingPosition();
  // 关键：单页 / 对开下页面容器只剩当前那一两页，旧的 scrollTop 远超新的可滚动高度，
  // 浏览器会把它夹到最大值 —— 用户看到的是「页面下半截 / 一片空白」，以为切换没生效。
  if (eff !== 'scroll') {
    App.els.viewer.scrollTop = 0;
    App.els.viewer.scrollLeft = 0;
  }
  updateViewModeUI();
  try { window.pdfBridge.setSettings && window.pdfBridge.setSettings({ viewMode: m }); } catch (_) {}
  App.lastViewModeChange = { before: beforeEff, after: eff };
  return m;
};

// 双页对开的开关：工具栏按钮 / Ctrl+Shift+D / 命令面板都走这里，
// 保证「提示语」和「实际发生了什么」一致 —— 以前无论成功失败都弹「已切换到双页对开」，
// 富文档（没有对开布局）上点它就成了「弹了提示框但页面没动」。
function toggleSpread() {
  const s = App.state;
  // 没有文档时只是记偏好：别弹「第 1 页并排」这种没有对象的话
  if (!hasDoc(s)) {
    const m = App.setViewMode(s.viewMode === 'spread' ? 'scroll' : 'spread');
    toast(m === 'spread' ? '已设为双页对开：打开 PDF 后生效' : '已切回连续滚动', 2600);
    return effectiveViewMode();
  }
  const before = effectiveViewMode();
  App.setViewMode(s.viewMode === 'spread' ? 'scroll' : 'spread');
  const after = effectiveViewMode();
  if (after === before) {
    toast('这类文档不支持双页对开（只有 PDF 可以），已保持当前显示方式', 3200);
    return after;
  }
  if (after === 'spread') {
    const pair = spreadPair(App.state.currentPage).filter(Boolean);
    toast(pair.length > 1 ? ('双页对开：第 ' + pair.join('、') + ' 页并排') : ('双页对开：第 ' + pair[0] + ' 页'), 2000);
  } else if (after === 'page') {
    toast('已切到单页显示（这类文档不支持对开）', 2600);
  } else {
    toast('已切回连续滚动', 1800);
  }
  return after;
}
App.toggleSpread = toggleSpread;

// 单页 / 对开模式的内存回收：只保留「当前页组」的位图，其余页一律释放。
// 早先只释放上一张「当前页」，对开时搭档页（例如 2→4 时的 3）会一直留着位图；
// 现在把「已渲染」「正在渲染」「排队等着画」三种都算进回收范围：
// 快速跳页时上一组的任务还没结束、或者还排在渲染队列里，只清 rendered 会漏掉它们，
// 它们稍后照样把位图画出来，离屏页就留下了不该有的画布（R02）。
function freePagesExcept(keep) {
  if (App.state.mode !== 'pdf') return 0;
  const keepSet = keep instanceof Set ? keep : new Set(keep || []);
  const targets = new Set();
  for (const [n, done] of App.state.rendered) if (done) targets.add(n);
  for (const n of activeRenders) targets.add(n);
  for (const n of renderQueue) targets.add(n);
  let freed = 0;
  for (const n of targets) {
    if (keepSet.has(n)) continue;
    freePage(n);
    freed++;
  }
  return freed;
}

function scrollToPage(n, instant, record) {
  n = Math.min(App.state.numPages, Math.max(1, n));
  const el = App.pageEl(n);
  if (!el) return;
  // v33：显式跳转（目录 / 搜索结果 / 批注 / 页码输入 / 缩略图）记入导航历史，
  // Alt+←/→ 或鼠标侧键可返回。初始落页与逐页翻阅不记——后者记了会让「后退」变成一页一页倒。
  if (record && n !== App.state.currentPage) navRecord(n);
  if (App.state.mode === 'rich') {
    // 富文档没有对开：spread 偏好按单页执行（与 applyViewModeClass 的有效模式一致）
    if (effectiveViewMode() !== 'scroll') {
      applyPageVisibility(n);
      updateCurrentPage(n);
      App.els.viewer.scrollTop = 0;
      return;
    }
    el.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'start' });
    updateCurrentPage(n);
    return;
  }
  if (App.state.viewMode === 'page' || App.state.viewMode === 'spread') {
    // 单页 / 对开模式：换页就是把「当前页」标记挪过去；不属于新页组的位图一律释放
    applyPageVisibility(n);
    const targets = App.state.viewMode === 'spread' ? spreadPair(n).filter(Boolean) : [n];
    for (const t of targets) ensurePageRendered(t);
    freePagesExcept(targets);
    updateCurrentPage(n);
    App.els.viewer.scrollTop = 0;
    updateViewModeUI();
    return;
  }
  el.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'start' });
  if (!App.state.rendered.get(n)) renderPageNum(n);
  updateCurrentPage(n);
}
const nextPage = () => scrollToPage(App.state.currentPage + 1);
const prevPage = () => scrollToPage(App.state.currentPage - 1);

// ---------- 阅读导航历史（v33：返回上一个阅读位置） ----------
// 历史挂在标签页对象上（t.nav），切标签不丢；只记录显式跳转，纯滚动产生的
// 「位置漂移」在后退那一刻补记，前进时能回到漂移后的位置。栈上限 60，超出丢最老的。
function navRecord(dest) {
  const t = currentTab();
  if (!t) return;
  if (!t.nav) t.nav = { stack: [], idx: -1 };
  const nav = t.nav;
  const cur = App.state.currentPage || 1;
  nav.stack = nav.stack.slice(0, nav.idx + 1);
  if (nav.stack[nav.idx] !== cur) { nav.stack.push(cur); nav.idx++; }
  if (nav.stack[nav.idx] !== dest) { nav.stack.push(dest); nav.idx++; }
  while (nav.stack.length > 60) { nav.stack.shift(); nav.idx--; }
}
function navBack() {
  const t = currentTab();
  const nav = t && t.nav;
  if (!nav || nav.idx <= 0) { toast('没有更早的阅读位置'); return; }
  const cur = App.state.currentPage || 1;
  if (nav.stack[nav.idx] !== cur) {   // 滚动离开过栈顶：补记当前位置，前进时能回来
    nav.stack = nav.stack.slice(0, nav.idx + 1);
    nav.stack.push(cur); nav.idx++;
  }
  nav.idx--;
  scrollToPage(nav.stack[nav.idx], true, false);
  setStatus('阅读位置：后退到第 ' + nav.stack[nav.idx] + ' 页（Alt+→ 前进）');
}
function navForward() {
  const t = currentTab();
  const nav = t && t.nav;
  if (!nav || nav.idx >= nav.stack.length - 1) { toast('没有更靠后的阅读位置'); return; }
  nav.idx++;
  scrollToPage(nav.stack[nav.idx], true, false);
  setStatus('阅读位置：前进到第 ' + nav.stack[nav.idx] + ' 页');
}
App.navBack = navBack;
App.navForward = navForward;
App.navState = () => {
  const t = currentTab();
  return t && t.nav ? { stack: t.nav.stack.slice(), idx: t.nav.idx } : null;
};

// ---------- 视图旋转（v34） ----------
// 只改显示：原文件、导出副本、打印都不动。标注按未旋转坐标存，所以旋转不需要迁移数据。
App.rotateView = function (delta) {
  const s = App.state;
  if (!hasDoc(s)) { toast('先打开一个文档'); return 0; }
  if (s.mode !== 'pdf') { toast('旋转只支持 PDF 文档'); return 0; }
  const next = normRot((s.rotation || 0) + (delta || 0));
  if (next === normRot(s.rotation)) return s.rotation;
  s.rotation = next;
  const t = currentTab();
  if (t) t.rotation = next;
  // 页面外框宽高变了：重新算缩放并保持当前页顶边不跳
  relayoutKeepingPosition();
  // 缩略图是位图，宽高比跟着变，必须重画
  const th = $('sb-thumbs');
  if (th && th.offsetParent !== null) { th._docId = null; buildThumbsPane(); }
  if (s.split) refRender();
  scheduleSessionSave();
  setStatus('页面已旋转 ' + next + '°（只改显示，不改原文件）');
  return next;
};
App.viewRotation = () => normRot(App.state.rotation || 0);

// ---------- 只读分屏参考视图（v34） ----------
// 定位照 Zotero 的第二视图：纯位图、不带标注，用来看参考文献 / 尾注 / 对照页。
// 不复用主视图的页块，避免两套标注层、两套文本层互相抢事件与内存。
const ref = { seq: 0, page: 1, follow: false, task: null };
let refFollowTimer = null;
let refLoadSeq = 0;

// 参考视图当前该显示多少页：挂了对照文献就用它自己的页数，否则用主文档的。
function refTotal() {
  const s = App.state;
  return s.refDoc ? (s.refDocPages || s.refDoc.numPages || 0) : (s.numPages || 0);
}

// 对照文档的标题与「跟随」开关：跨文档时跟随没有意义（两篇页码不对应），禁用并取消。
let manualRefTimer = null;
function scheduleManualReference() {
  clearTimeout(manualRefTimer);
  const s = App.state;
  const pin = $('ref-pin');
  if (!pin) return;
  const target = s.manualRefs[s.currentPage];
  pin.disabled = !s.filePath;
  pin.classList.toggle('active', !!target);
  pin.setAttribute('aria-pressed', String(!!target));
  pin.title = target ? '取消固定本页对照' : '固定本页对照';
  pin.setAttribute('aria-label', pin.title);
  if (!s.split || s.mode !== 'pdf' || !target || (s.refDoc && ref.translationDoc === s.refDoc)) return;
  const seq = loadSeq, sourcePage = s.currentPage;
  const isCurrent = () => seq === loadSeq && s.split && s.currentPage === sourcePage && s.manualRefs[sourcePage] === target;
  manualRefTimer = setTimeout(async () => {
    if (!isCurrent()) return;
    ref.follow = false;
    if ($('ref-follow')) $('ref-follow').checked = false;
    if (target.path && target.path !== s.filePath && (!s.refDoc || s.refPath !== target.path)) {
      if (!await loadRefDoc(target.path, target.title, { page: target.page, isCurrent })) return;
    } else if ((!target.path || target.path === s.filePath) && s.refDoc) clearRefDoc();
    if (!isCurrent()) return;
    ref.pendingOffset = target.offset || 0;
    refSetPage(target.page);
  }, 140);
}

async function toggleManualReference() {
  const s = App.state;
  const seq = loadSeq;
  if (!s.filePath || s.mode !== 'pdf' || !s.split) return;
  const button = $('ref-pin');
  if (button.disabled) return;
  button.disabled = true;
  const page = s.currentPage;
  try {
    await s.bookmarksReady;
    if (seq !== loadSeq || s.currentPage !== page || !s.split) return;
    const body = $('ref-body');
    const target = s.manualRefs[page] ? null : {
      path: s.refDoc ? s.refPath : '', page: ref.page,
      offset: body.scrollTop / Math.max(1, body.scrollHeight - body.clientHeight),
    };
    const result = await window.pdfBridge.saveManualReference({ path: s.filePath, page, target, sessionId: annoRestore?.sid });
    if (seq !== loadSeq) return;
    if (!result?.ok) { toast(result?.error || '对照位置保存失败'); return; }
    if (target) s.manualRefs[page] = { ...result.reference, title: s.refName };
    else delete s.manualRefs[page];
    toast(target ? '已固定本页对照' : '已取消固定本页对照');
  } catch (_) { if (seq === loadSeq) toast('对照位置保存失败'); }
  finally { if (seq === loadSeq) scheduleManualReference(); }
}

function updateRefHeader() {
  const s = App.state;
  const live = !!ref.live && ref.live.doc === s.pdfDoc && !s.refDoc;
  const cross = !!s.refDoc;
  const nameEl = $('ref-name');
  if (nameEl) {
    nameEl.hidden = !cross && !live;
    nameEl.textContent = live ? '中文译文' : cross ? (s.refName || '对照文献') : '';
    nameEl.title = cross ? (s.refPath || '') : '';
  }
  const follow = $('ref-follow');
  if (follow) {
    follow.disabled = cross;
    if (cross) { follow.checked = false; ref.follow = false; }
  }
  const pick = $('ref-pick');
  if (pick) pick.classList.toggle('active', cross);
  const selection = $('ref-follow-selection');
  const canAlign = cross && s.refDoc.numPages === s.numPages;
  if (selection) {
    $('ref-follow-selection-label').hidden = !canAlign;
    selection.checked = canAlign && ref.alignedDoc === s.refDoc;
  }
  $('ref-save-translation').hidden = !live && !(cross && ref.translationDoc === s.refDoc && ref.translationAlignment);
  $('ref-save-translation').disabled = exportingTranslations.has(s.filePath);
  if (!live) updateReadingTranslationStatus();
}

/*
 * 加载对照文献（跨文档分屏）。
 * 与主文档完全独立：自己的 PDFDocumentProxy、自己的页数，不参与标注 / 文本层 / 搜索。
 * path 为空或等于当前文档时退回「同一份的另一页」。
 */
async function loadRefDoc(path, name, opts) {
  const s = App.state;
  const o = opts || {};
  const p = String(path || '');
  if (!p || p === s.filePath) { clearRefDoc(); return true; }
  if (!window.pdfBridge || !window.pdfBridge.openDocPath) return false;
  const my = ++refLoadSeq;
  const current = () => my === refLoadSeq && (!o.isCurrent || o.isCurrent());
  let payload = null;
  try { payload = await window.pdfBridge.openDocPath({ path: p, alignmentSource: s.filePath }); }
  catch (err) { payload = { ok: false, error: err && err.message }; }
  if (!current()) return false;
  if (!payload || !payload.ok) {
    toast('打不开对照文献：' + ((payload && payload.error) || '未知错误'));
    clearRefDoc();
    return false;
  }
  if (payload.kind === 'rich' || (!payload.data && Array.isArray(payload.pages))) {
    toast('对照视图只支持 PDF');
    clearRefDoc();
    return false;
  }
  const bytes = payload.data instanceof Uint8Array ? payload.data : new Uint8Array(payload.data);
  let doc = null;
  let task;
  try {
    const pdfjs = await loadPdfJs();
    if (!current()) return false;
    task = pdfjs.getDocument(pdfDocumentOptions(bytes));
    doc = await task.promise;
  }
  catch (_) {
    if (task) await task.destroy().catch(() => {});
    if (current()) { toast('对照文献解析失败'); clearRefDoc(); }
    return false;
  }
  if (!current()) { try { await doc.loadingTask.destroy(); } catch (_) {} return false; }
  // 旧对照文档的销毁是异步的。await 期间用户可能点了「用当前文档的另一页」或换了别的对照，
  // 代际号会变；等销毁结束必须再校验一次，否则已取消的加载会把文档重新挂回去。
  const old = s.refDoc;
  const previous = o.replacePreview && ref.previewPage ? {
    scrollTop: $('ref-body').scrollTop, page: ref.page, follow: s.refAlign, selection: ref.selection,
  } : null;
  if (old) { try { await old.loadingTask.destroy(); } catch (_) {} }
  if (!current()) { try { await doc.loadingTask.destroy(); } catch (_) {} return false; }
  ref.live = null;
  s.refDoc = doc;
  ref.alignedDoc = (previous?.follow ?? o.align) && doc.numPages === s.numPages ? doc : null;
  s.refAlign = !!ref.alignedDoc;
  ref.translationAlignment = doc.numPages === s.numPages ? payload.translationAlignment : null;
  ref.translationDoc = ref.alignedDoc || (ref.translationAlignment ? doc : null);
  const previewFile = /[/\\]previews[/\\][a-f0-9]{64}[/\\]page-(\d+)\.pdf$/i.exec(p);
  ref.previewPage = ref.translationAlignment && previewFile ? Number(previewFile[1]) : 0;
  ref.selection = previous?.selection && ref.alignedDoc ? {
    ...previous.selection, doc, pendingScroll: false,
    boxes: translatedSelectionBoxes(previous.selection.page, previous.selection.selected),
  } : null;
  ref.restoreScroll = previous?.scrollTop;
  if (previous && ref.continuous?.doc === old && doc.numPages === ref.continuous.pages.length) {
    replaceRefPreview(doc);
  }
  s.refDocPages = doc.numPages;
  s.refPath = p;
  s.refName = String(name || payload.fileName || p.split(/[\\/]/).pop() || '');
  ref.page = Math.min(doc.numPages, Math.max(1, Math.floor(previous?.page || +o.page || 1)));
  s.refPage = ref.page;
  // 标签也要跟着更新 refPage：会话保存读的是标签，只改全局状态会存下旧页码
  const t = currentTab();
  if (t) { t.refPath = s.refPath; t.refName = s.refName; t.refPage = ref.page; t.refAlign = s.refAlign; }
  updateRefHeader();
  syncSplitPane({ relayout: false });
  scheduleSessionSave();
  return true;
}
App.loadRefDoc = loadRefDoc;

const readingPages = new WeakMap();
const exportingTranslations = new Map();

function translateCurrentPdf() {
  const { pdfDoc, filePath } = App.state;
  if (!pdfDoc || App.state.mode !== 'pdf' || !filePath) {
    toast('请先打开磁盘上的 PDF');
    return;
  }
  if (ref.live?.doc === pdfDoc && App.state.split) {
    scheduleTranslationScroll();
    return;
  }
  clearRefDoc();
  if (!readingPages.has(pdfDoc)) readingPages.set(pdfDoc, new Map());
  const task = ref.live = { doc: pdfDoc, pages: readingPages.get(pdfDoc), inFlight: new Set() };
  App.state.refPage = App.state.currentPage;
  App.setSplitView(true, { persist: false });
  syncSplitPane({ relayout: false });
  window.pdfBridge.findPdfTranslation(filePath).then((path) => {
    const current = () => ref.live === task && App.state.pdfDoc === pdfDoc && App.state.split;
    if (path && current()) return loadRefDoc(path, '中文译文', { page: ref.page, align: true, isCurrent: current });
  }).catch(() => {});
}

async function exportReadingTranslation() {
  const { filePath } = App.state;
  if (!filePath || exportingTranslations.has(filePath)) return;
  exportingTranslations.set(filePath, { label: '正在准备导出组件…' });
  updateReadingTranslationStatus();
  $('ref-save-translation').disabled = true;
  try {
    const reply = await window.pdfBridge.translatePdfDocument({ path: filePath, save: true });
    if (!reply.ok) toast(reply.error || '保存译文失败');
    else if (!reply.canceled) toast('已保存中文译文');
  } catch (_) { toast('保存译文失败，请重试'); }
  finally {
    exportingTranslations.delete(filePath);
    $('ref-save-translation').disabled = exportingTranslations.has(App.state.filePath);
    updateReadingTranslationStatus();
  }
}

function updateReadingTranslationStatus() {
  const row = $('ref-translation-status');
  const label = $('ref-translation-label');
  const progress = $('ref-translation-progress');
  const live = ref.live?.doc === App.state.pdfDoc ? ref.live : null;
  const state = live?.pages.get(ref.page);
  const exporting = exportingTranslations.get(App.state.filePath);
  row.hidden = !live && !exporting;
  $('ref-retry-translation').hidden = !state?.error || !!exporting;
  let message = '第 ' + ref.page + ' 页 · 正在提取文字…';
  let value;
  let total;
  if (state?.blocks) {
    total = state.blocks.length;
    value = state.processed;
    message = '第 ' + ref.page + ' 页 · ' + (total
      ? '已译 ' + state.translated + '/' + total + ' 段'
      : '没有可直接翻译的正文');
    if (state.skipped) message += ' · ' + state.skipped + ' 段保留原文';
    if (!state.done && !state.error && !state.processed) message += ' · 正在翻译…';
  }
  if (state?.error) message += ' · ' + state.error;
  if (exporting) {
    message = exporting.label;
    value = exporting.percent;
    total = 100;
  }
  if (label.textContent !== message) label.textContent = message;
  progress.hidden = !!state?.error && !exporting || (!total && !!state?.done);
  if (total) progress.max = total;
  if (Number.isFinite(value)) progress.value = value;
  else progress.removeAttribute('value');
}

function isReadingTranslationCurrent(live) {
  return ref.live === live && App.state.pdfDoc === live.doc && App.state.split;
}

function readingTranslationBatch(state) {
  const first = state.blocks[state.processed];
  if (!state.processed) return [first];
  const batch = [first];
  let chars = first.text.length;
  for (let i = state.processed + 1; i < state.blocks.length && batch.length < 8; i++) {
    const block = state.blocks[i];
    if (chars + block.text.length > 1200) break;
    batch.push(block);
    chars += block.text.length;
  }
  return batch;
}

function runReadingTranslation(live) {
  if (!isReadingTranslationCurrent(live) || live.inFlight.size >= 2) return;
  const active = ref.page;
  const available = (page) => page <= live.doc.numPages && !live.inFlight.has(page) &&
    !live.pages.get(page)?.done && !live.pages.get(page)?.error;
  if (available(active)) translateReadingBatch(live, active);
  if (live.inFlight.size >= 2 || [...live.inFlight].some((page) => page !== active)) return;
  const state = live.pages.get(active);
  if (!state?.done && !state?.error && (!state?.translated || live.prefetchPage !== active)) return;
  const ahead = [active + 1, active + 2].filter(available);
  // Prefer the first useful paragraph from both upcoming pages before filling
  // in the rest. Keep one slot free or running the page actually on screen.
  const page = ahead.find((n) => !live.pages.get(n)?.translated) ?? ahead[0];
  if (page) translateReadingBatch(live, page);
}

async function translateReadingBatch(live, page) {
  live.inFlight.add(page);
  if (!live.pages.has(page)) live.pages.set(page, { translated: 0, processed: 0, skipped: 0 });
  const state = live.pages.get(page);
  try {
    if (!state.blocks) {
      const data = await reflowPageData(live.doc, page);
      if (!isReadingTranslationCurrent(live)) return;
      const blocks = Reflow.reflowPage(data.items, { width: data.width, positioned: true, dropRunning: false });
      state.lines = blocks.flatMap((block) => block.lines);
      state.blocks = blocks
        .filter(({ text }) => text.length <= 4000 &&
          (/[a-z]{2,}/.test(text) || /\b[A-Z]{3,}\s+[A-Z]{3,}\b/.test(text)));
      state.width = data.width;
      state.done = !state.blocks.length;
    }
    if (page === ref.page) updateReadingTranslationStatus();
    else if (page < ref.page || page > ref.page + 2) return;
    if (!state.done) {
      const batch = readingTranslationBatch(state);
      const reply = await window.pdfBridge.translateReadingText(batch.map(({ text }) => text));
      if (!isReadingTranslationCurrent(live)) return;
      if (reply?.error) throw new Error(reply.error);
      batch.forEach((block, index) => {
        block.translation = reply.translations[index];
        if (block.translation) state.translated++;
        else state.skipped++;
      });
      state.processed += batch.length;
      state.done = state.processed === state.blocks.length;
      const entry = ref.continuous?.pages[page - 1];
      if (entry?.liveOriginal && entry.canvas) paintReadingTranslation(entry, state);
    }
  } catch (error) {
    if (isReadingTranslationCurrent(live)) state.error = error.message || '翻译失败，请重试。';
  } finally {
    live.inFlight.delete(page);
    if (isReadingTranslationCurrent(live)) {
      if (page === ref.page) updateReadingTranslationStatus();
      runReadingTranslation(live);
    }
  }
}

function anchoredReadingTranslation(text, left, top, pageWidth, pageHeight) {
  const detail = document.createElement('details');
  detail.className = 'ref-live-detail';
  const panelWidth = Math.min(320, pageWidth);
  const anchor = Math.max(0, Math.min(pageWidth - 42, left - 40));
  detail.style.left = anchor + 'px';
  detail.style.top = Math.max(0, Math.min(pageHeight - 19, top)) + 'px';
  detail.classList.toggle('opens-up', top > pageHeight / 2);
  detail.style.setProperty('--detail-width', panelWidth + 'px');
  detail.style.setProperty('--detail-offset', Math.min(0, pageWidth - panelWidth - anchor) + 'px');
  const summary = document.createElement('summary');
  summary.textContent = '译文';
  const paragraph = document.createElement('p');
  paragraph.lang = 'zh-Hans';
  paragraph.textContent = text;
  detail.append(summary, paragraph);
  return detail;
}

function paintReadingTranslation(entry, state) {
  if (!state?.blocks || !entry.liveOriginal) return;
  const scale = entry.viewport.width / state.width;
  const layer = entry.liveLayer;
  const nodes = entry.translationNodes ||= new Map();
  const added = [];
  const selected = ref.live.selected;
  for (const block of state.blocks) {
    if (!block.translation) continue;
    const lines = block.lines;
    const active = selected?.page === entry.page && selected.rects.some((rect) =>
      lines.some((line) => rect.x < line.x2 && rect.x + rect.w > line.x &&
        rect.y < line.y + line.h * 0.2 && rect.y + rect.h > line.y - line.h));
    const existing = nodes.get(block);
    if (existing) {
      existing.classList.toggle('active', !!active);
      continue;
    }
    const left = Math.min(...lines.map((line) => line.x));
    const right = Math.max(...lines.map((line) => line.x2));
    const top = Math.min(...lines.map((line) => line.y - line.h));
    const bottom = Math.max(...lines.map((line) => line.y + line.h * 0.17));
    const node = document.createElement('p');
    nodes.set(block, node);
    node.lang = 'zh-Hans';
    node.textContent = block.translation;
    node.classList.toggle('active', !!active);
    const continuous = lines.every((line, i) => Math.abs(line.x - left) <= line.h * 1.75 &&
      (!i || line.y - lines[i - 1].y < Math.max(line.h, lines[i - 1].h) * 2));
    const overlap = state.lines.some((line) => !lines.includes(line) &&
      Math.min(right, line.x2) - Math.max(left, line.x) > 1 &&
      Math.min(bottom, line.y + line.h * 0.17) - Math.max(top, line.y - line.h) > line.h * 0.22);
    if (!continuous || overlap || /[=∑√]/.test(block.text)) {
      const detail = anchoredReadingTranslation(block.translation, left * scale, top * scale,
        entry.viewport.width, entry.viewport.height);
      detail.classList.toggle('active', !!active);
      nodes.set(block, detail);
      layer.append(detail);
      continue;
    }
    const font = Math.max(8, block.size * scale * 0.95);
    node.classList.add('ref-live-text');
    Object.assign(node.style, {
      left: (left * scale - 1) + 'px', top: (top * scale - 1) + 'px',
      width: ((right - left) * scale + 2) + 'px', height: ((bottom - top) * scale + 2) + 'px',
      fontSize: font + 'px',
    });
    layer.append(node);
    added.push({ block, node, font, active });
  }
  const tooLong = ({ node }) => node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1;
  const overflow = added.filter(tooLong);
  for (const { node, font } of overflow) node.style.fontSize = Math.max(8, font * 0.85) + 'px';
  for (const { block, node, active } of overflow.filter(tooLong)) {
    const detail = anchoredReadingTranslation(block.translation, node.offsetLeft, node.offsetTop,
      entry.viewport.width, entry.viewport.height);
    detail.classList.toggle('active', !!active);
    nodes.set(block, detail);
    node.replaceWith(detail);
  }
  if (selected?.pendingScroll && selected.page === entry.page) {
    const match = layer.querySelector('.active');
    if (match) {
      selected.pendingScroll = false;
      match.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
}

function clearRefDoc() {
  const s = App.state;
  refLoadSeq++;
  ref.live = null;
  if (s.refDoc) { s.refDoc.loadingTask.destroy().catch(() => {}); }
  s.refDoc = null;
  s.refDocPages = 0;
  s.refPath = '';
  s.refName = '';
  s.refAlign = false;
  ref.translationDoc = null;
  ref.previewPage = 0;
  const t = currentTab();
  if (t) { t.refPath = ''; t.refName = ''; t.refAlign = false; }
  updateRefHeader();
  if (s.split && hasDoc(s) && s.mode === 'pdf') syncSplitPane({ relayout: false });
  scheduleSessionSave();
}
App.clearRefDoc = clearRefDoc;

// 只释放对照文档的位图 / 解析结果，保留 refPath：关掉分屏后重新打开不用重新挑文献。
function unloadRefDoc() {
  const s = App.state;
  refLoadSeq++;
  if (s.refDoc) { s.refDoc.loadingTask.destroy().catch(() => {}); }
  s.refDoc = null;
  s.refDocPages = 0;
  ref.alignedDoc = null;
  ref.translationAlignment = null;
  ref.translationDoc = null;
  ref.previewPage = 0;
  ref.selection = null;
  ref.rendered = null;
}

// ---------- 对照文献选择器 ----------
// 候选来自主进程的 lib-pdf-list（库里有现存 PDF 的条目），不在渲染层复制一份库状态。
// 每次打开都重新请求：库可能刚导入 / 改名 / 删过条目，缓存一份列表只会显示过期数据。
let refPickerItems = null;
let refPickerError = '';

function closeRefPicker() {
  const modal = $('ref-picker');
  if (modal) modal.hidden = true;
}

function renderRefPickerItems() {
  const list = $('ref-picker-list');
  if (!list) return;
  if (refPickerError) {
    list.innerHTML = '<button class="ref-picker-empty ref-picker-retry" data-ref-retry="1">'
      + escHtml('读取失败：' + refPickerError + '（点击重试）') + '</button>';
    return;
  }
  const qEl = $('ref-picker-q');
  const q = String((qEl && qEl.value) || '').trim().toLowerCase();
  const items = (refPickerItems || []).filter((x) => {
    if (!q) return true;
    return (String(x.title || '') + ' ' + String(x.authors || '')).toLowerCase().indexOf(q) >= 0;
  });
  if (!items.length) {
    list.innerHTML = '<div class="ref-picker-empty">没有匹配的 PDF 条目</div>';
    return;
  }
  list.innerHTML = items.slice(0, 300).map((x) => {
    const meta = [x.authors, x.year].filter(Boolean).join(' · ');
    return '<button class="ref-picker-item" data-ref-path="' + escHtml(x.path) + '"'
      + ' data-ref-title="' + escHtml(x.title) + '">'
      + '<span class="rp-title">' + escHtml(x.title) + '</span>'
      + '<span class="rp-meta">' + escHtml(meta || '—') + '</span>'
      + '</button>';
  }).join('');
}

async function loadRefPickerItems() {
  const list = $('ref-picker-list');
  if (list) list.innerHTML = '<div class="ref-picker-empty">读取中…</div>';
  let r = null;
  try { r = await window.pdfBridge.lib.pdfList(); } catch (err) { r = { ok: false, error: err && err.message }; }
  if (r && r.ok && Array.isArray(r.items)) {
    refPickerItems = r.items;
    refPickerError = '';
  } else {
    refPickerItems = [];
    refPickerError = (r && r.error) || '未知错误';
  }
  renderRefPickerItems();
}

async function openRefPicker() {
  const modal = $('ref-picker');
  if (!modal) return;
  modal.hidden = false;
  const q = $('ref-picker-q');
  if (q) { q.value = ''; setTimeout(() => { try { q.focus(); } catch (_) {} }, 20); }
  await loadRefPickerItems();
}
App.openRefPicker = openRefPicker;


function refSetPage(n, opts) {
  const s = App.state;
  if (!hasDoc(s) || s.mode !== 'pdf') return;
  const total = refTotal();
  if (!total) return;
  ref.page = Math.min(total, Math.max(1, Math.floor(+n || 1)));
  s.refPage = ref.page;
  const t = currentTab();
  if (t) t.refPage = ref.page;
  const inp = $('ref-page');
  if (inp) { inp.value = String(ref.page); inp.max = String(total); }
  if (!opts || opts.render !== false) refRender({ jump: true });
  scheduleSessionSave();
}
App.refSetPage = refSetPage;

function paintRefSelection(rendered, scroll) {
  const layer = $('ref-selection');
  const anchor = ref.selection;
  layer.replaceChildren();
  layer.setAttribute('hidden', '');
  if (!anchor || !rendered || anchor.doc !== rendered.doc || anchor.page !== rendered.page ||
      ref.alignedDoc !== anchor.doc ||
      !anchor.view.every((v, i) => Math.abs(v - rendered.view[i]) < 1)) return;

  const { viewport } = rendered;
  layer.setAttribute('viewBox', '0 0 ' + viewport.width + ' ' + viewport.height);
  let top = Infinity;
  let bottom = -Infinity;
  for (const [left, topPdf, right, bottomPdf] of anchor.boxes) {
    const [x1, y1] = viewport.convertToViewportPoint(left, topPdf);
    const [x2, y2] = viewport.convertToViewportPoint(right, bottomPdf);
    const rect = document.createElementNS(layer.namespaceURI, 'rect');
    rect.setAttribute('x', Math.min(x1, x2));
    rect.setAttribute('y', Math.min(y1, y2));
    rect.setAttribute('width', Math.abs(x2 - x1));
    rect.setAttribute('height', Math.abs(y2 - y1));
    layer.append(rect);
    top = Math.min(top, y1, y2);
    bottom = Math.max(bottom, y1, y2);
  }
  layer.removeAttribute('hidden');
  if (scroll) {
    const body = $('ref-body');
    const sheet = rendered.sheet || $('ref-sheet');
    const bounds = body.getBoundingClientRect();
    const y = sheet.getBoundingClientRect().top - bounds.top + body.scrollTop;
    const scale = sheet.clientHeight / viewport.height;
    body.scrollTop = y + (top + bottom) * scale / 2 - body.clientHeight / 2;
  }
}

function clearRefPages() {
  const host = $('ref-pages');
  const layer = $('ref-selection');
  $('ref-sheet').append(layer);
  layer.setAttribute('hidden', '');
  if (ref.continuous?.frame) cancelAnimationFrame(ref.continuous.frame);
  for (const entry of ref.continuous?.pages || []) entry.task?.cancel();
  ref.continuous = null;
  host.replaceChildren();
  host.hidden = true;
  $('ref-pane').classList.remove('ref-continuous');
}

function replaceRefPreview(doc) {
  const layout = ref.continuous;
  layout.doc = doc;
  layout.nearby.clear();
  for (const entry of layout.pages) {
    entry.request = (entry.request || 0) + 1;
    entry.task?.cancel();
    entry.task = null;
    entry.canvas?.remove();
    entry.canvas = null;
    entry.viewport = null;
    entry.loading = false;
    entry.pending = false;
    entry.sheet.querySelector('.ref-page-pending')?.remove();
  }
  $('ref-selection').setAttribute('hidden', '');
  ref.rendered = null;
  // Keep the same page containers so converting placeholders to canvases cannot move the viewport.
  $('ref-body').scrollTop = ref.restoreScroll;
  ref.restoreScroll = undefined;
}

function showRefPageSelection(entry, scroll) {
  (entry.liveOriginal || entry.sheet).append($('ref-selection'));
  paintRefSelection(entry, scroll);
}

async function renderRefScrollPage(layout, entry) {
  const request = entry.request = (entry.request || 0) + 1;
  const current = () => ref.continuous === layout && entry.request === request;
  entry.loading = true;
  try {
    const page = await layout.doc.getPage(entry.page);
    if (!current()) return;
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: layout.width / base.width });
    (entry.liveOriginal || entry.sheet).style.height = Math.round(viewport.height) + 'px';
    Object.assign(entry, { viewport, view: page.view, doc: layout.doc });
    if (ref.selection?.page === entry.page) {
      showRefPageSelection(entry, ref.selection.pendingScroll === true);
      ref.selection.pendingScroll = false;
    }
    const canvas = document.createElement('canvas');
    const raster = pageRaster(viewport, 2_000_000);
    canvas.width = raster.width;
    canvas.height = raster.height;
    entry.canvas = canvas;
    (entry.liveOriginal || entry.sheet).prepend(canvas);
    if (entry.liveOriginal) paintReadingTranslation(entry, ref.live?.pages.get(entry.page));
    const task = page.render({ canvasContext: canvas.getContext('2d'), viewport, transform: raster.transform });
    entry.task = task;
    await task.promise;
    if (current() && ref.page === entry.page) ref.rendered = entry;
  } catch (_) {
    if (current()) {
      entry.canvas?.remove();
      entry.canvas = null;
    }
  } finally {
    if (current()) {
      entry.loading = false;
      entry.task = null;
    }
  }
}

function refreshRefScroll(layout) {
  if (ref.continuous !== layout) return;
  const body = $('ref-body');
  const pages = layout.pages;
  const middle = body.scrollTop + body.clientHeight * 0.45;
  let low = 0;
  let high = pages.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    const sheet = pages[mid].sheet;
    if (sheet.offsetTop + sheet.offsetHeight < middle) low = mid + 1;
    else high = mid;
  }
  const active = pages[low];
  if (active.page !== ref.page) refSetPage(active.page, { render: false });
  if (active.viewport) ref.rendered = active;
  const next = new Set(pages.slice(Math.max(0, low - 2), low + 4));
  for (const entry of layout.nearby) {
    if (next.has(entry)) continue;
    entry.request++;
    entry.task?.cancel();
    entry.task = null;
    entry.loading = false;
    entry.canvas?.remove();
    entry.canvas = null;
    // Keep the positioned translation while releasing the heavier canvas.
  }
  layout.nearby = next;
  for (const entry of [active, ...next]) {
    if (!entry.pending && !entry.loading && !entry.canvas) renderRefScrollPage(layout, entry);
  }
  if (layout.live && ref.live) {
    const pageEnd = active.sheet.offsetTop + active.sheet.offsetHeight * 0.8;
    ref.live.prefetchPage = body.scrollTop + body.clientHeight >= pageEnd ? active.page : 0;
    updateReadingTranslationStatus();
    runReadingTranslation(ref.live);
  }
}

function showContinuousRef(doc, jump) {
  const body = $('ref-body');
  const host = $('ref-pages');
  $('ref-pane').classList.add('ref-continuous');
  const width = Math.max(1, body.clientWidth - 28);
  const live = ref.live?.doc === doc && !App.state.refDoc;
  let layout = ref.continuous;
  if (layout?.doc !== doc || layout.width !== width || layout.live !== live) {
    const ratio = layout?.doc === doc ? body.scrollTop / Math.max(1, body.scrollHeight - body.clientHeight) : null;
    clearRefPages();
    $('ref-pane').classList.add('ref-continuous');
    $('ref-canvas').hidden = true;
    $('ref-empty').hidden = true;
    host.hidden = false;
    const pages = Array.from({ length: doc.numPages }, (_, i) => {
      const page = i + 1;
      const unit = App.pageEl(page)?._unit || { w: 595, h: 842 };
      const sheet = document.createElement('div');
      sheet.className = 'ref-scroll-page';
      sheet.dataset.page = String(page);
      const height = Math.round(width * unit.h / unit.w) + 'px';
      if (live) {
        const liveOriginal = document.createElement('div');
        const liveLayer = document.createElement('div');
        liveOriginal.style.height = height;
        liveOriginal.className = 'ref-live-original';
        liveLayer.className = 'ref-live-layer';
        liveOriginal.append(liveLayer);
        sheet.append(liveOriginal);
        return { page, sheet, liveOriginal, liveLayer };
      }
      sheet.style.height = height;
      const pending = !!ref.previewPage && page !== ref.previewPage;
      if (pending) {
        const label = document.createElement('span');
        label.className = 'ref-page-pending';
        label.textContent = '第 ' + page + ' 页 · 尚未翻译';
        sheet.append(label);
      }
      return { page, sheet, pending };
    });
    const fragment = document.createDocumentFragment();
    for (const entry of pages) fragment.append(entry.sheet);
    host.replaceChildren(fragment);
    ref.continuous = layout = { doc, width, pages, live, nearby: new Set() };
    scheduleTranslationScroll();
    if (ref.restoreScroll !== undefined) {
      body.scrollTop = ref.restoreScroll;
      ref.restoreScroll = undefined;
      jump = false;
    } else if (ratio === null) jump = true;
    else body.scrollTop = ratio * Math.max(0, body.scrollHeight - body.clientHeight);
  }
  const entry = layout.pages[ref.page - 1];
  if (jump && entry) body.scrollTop = entry.sheet.offsetTop;
  $('ref-page').max = String(doc.numPages);
  $('ref-count').textContent = '/ ' + doc.numPages;
  refreshRefScroll(layout);
}

function translatedSelectionBoxes(page, selected) {
  const pairs = ref.translationAlignment?.[page - 1];
  if (!pairs?.length) return selected;
  const boxes = new Set();
  for (const box of selected) {
    const [left, bottom, right, top] = box;
    let match = box;
    let bestArea = (right - left) * (top - bottom) * 0.2;
    for (const [[sx1, sy1, sx2, sy2], target] of pairs) {
      const width = Math.max(0, Math.min(right, sx2) - Math.max(left, sx1));
      const height = Math.max(0, Math.min(top, sy2) - Math.max(bottom, sy1));
      if (width * height > bestArea) {
        bestArea = width * height;
        match = target;
      }
    }
    boxes.add(match);
  }
  return [...boxes];
}

App.followRefSelection = function (group) {
  const s = App.state;
  if (s.split && ref.live?.doc === s.pdfDoc && !s.refDoc) {
    const previous = ref.live.selected;
    ref.live.selected = group ? { page: group[0], rects: group[1], pendingScroll: true } : null;
    if (group && ref.page !== group[0]) refSetPage(group[0]);
    for (const page of new Set([previous?.page, group?.[0]])) {
      const entry = ref.continuous?.pages[page - 1];
      if (entry?.canvas) paintReadingTranslation(entry, ref.live.pages.get(page));
    }
    return;
  }
  if (!s.split || !s.refDoc || ref.alignedDoc !== s.refDoc) return;
  ref.selection = null;
  if (!group) { paintRefSelection(null); return; }
  const [page, rects] = group;
  const original = App.pageEl(page)?._pdfPage;
  if (!original || !rects.length) return;
  const base = original.getViewport({ scale: 1 });
  const selected = rects.map(({ x, y, w, h }) => {
    const [x1, y1] = base.convertToPdfPoint(x, y);
    const [x2, y2] = base.convertToPdfPoint(x + w, y + h);
    return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
  });
  ref.selection = {
    doc: s.refDoc, page, view: original.view,
    selected,
    boxes: translatedSelectionBoxes(page, selected),
  };
  if (ref.continuous?.doc === s.refDoc) {
    const entry = ref.continuous.pages[page - 1];
    refSetPage(page, { render: false });
    if (entry.viewport) showRefPageSelection(entry, true);
    else {
      paintRefSelection(null);
      ref.selection.pendingScroll = true;
      showContinuousRef(s.refDoc, true);
    }
    return;
  }
  const rendered = ref.rendered;
  const ready = rendered?.doc === s.refDoc && rendered.page === page && rendered.seq === ref.seq;
  ref.selection.pendingScroll = !ready;
  if (!ready) paintRefSelection(null);
  refSetPage(page, { render: !ready });
  if (ready) paintRefSelection(rendered, true);
};

async function refRender(opts) {
  const s = App.state;
  const pane = $('ref-pane'), cv = $('ref-canvas'), body = $('ref-body'), empty = $('ref-empty');
  if (!pane || !cv || !body) return;
  if (!hasDoc(s) || s.mode !== 'pdf' || pane.hidden) {
    cv.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  const doc = s.refDoc || s.pdfDoc;
  const total = refTotal();
  if (!doc || !total) { cv.hidden = true; return; }
  if ((s.refDoc && ref.translationDoc === doc) || (!s.refDoc && ref.live?.doc === doc)) {
    ref.seq++;
    if (ref.task) { ref.task.cancel(); ref.task = null; }
    showContinuousRef(doc, opts?.jump);
    return;
  }
  if (ref.continuous) clearRefPages();
  const seq = ++ref.seq;
  $('ref-selection').setAttribute('hidden', '');
  const pageNo = Math.min(total, Math.max(1, ref.page));
  let page;
  try { page = await doc.getPage(pageNo); } catch (_) { return; }
  if (seq !== ref.seq) return;
  // 跨文档对照不套用主文档的视图旋转：对方有自己的横竖版式，跟着转只会看着别扭
  const rot = (page.rotate + (s.refDoc ? 0 : normRot(s.rotation))) % 360;
  const base = page.getViewport({ scale: 1, rotation: rot });
  const avail = Math.max(160, body.clientWidth - 28);
  const scale = avail / base.width;
  const vp = page.getViewport({ scale, rotation: rot });
  const raster = pageRaster(vp, 4_000_000);
  cv.width = raster.width;
  cv.height = raster.height;
  cv.style.width = Math.floor(vp.width) + 'px';
  cv.style.height = Math.floor(vp.height) + 'px';
  try {
    // 连续翻参考页时上一张可能还在画：同一个 canvas 不能并行渲染，先取消
    if (ref.task) { try { ref.task.cancel(); } catch (_) {} ref.task = null; }
    ref.task = page.render({
      canvasContext: cv.getContext('2d'), viewport: vp,
      transform: raster.transform,
    });
    await ref.task.promise;
  } catch (_) { return; }
  if (seq !== ref.seq) return;
  ref.task = null;
  cv.hidden = false;
  if (ref.pendingOffset !== undefined) {
    body.scrollTop = ref.pendingOffset * Math.max(0, body.scrollHeight - body.clientHeight);
    delete ref.pendingOffset;
  }
  if (empty) empty.hidden = true;
  const cnt = $('ref-count');
  if (cnt) cnt.textContent = '/ ' + total;
  const inp = $('ref-page');
  if (inp) { inp.value = String(pageNo); inp.max = String(total); }
  ref.rendered = { doc, page: pageNo, viewport: vp, view: page.view, seq };
  paintRefSelection(ref.rendered, ref.selection?.pendingScroll === true);
  if (ref.selection) ref.selection.pendingScroll = false;
}

function syncSplitPane(opts) {
  const o = opts || {};
  const s = App.state;
  const pane = $('ref-pane');
  if (!pane) return;
  const want = !!s.split && s.mode === 'pdf' && hasDoc(s);
  pane.hidden = !want;
  document.body.classList.toggle('split-view', want);
  const btn = $('btn-split');
  if (btn) {
    btn.classList.toggle('active', !!s.split);
    btn.setAttribute('aria-pressed', s.split ? 'true' : 'false');
  }
  updateRefHeader();
  if (want) {
    // 对照文档还没加载时 refTotal() 拿到的是主文档页数，不能拿它夹取会话里记的对照页：
    // 5 页的对照文献会被夹成主文档的 3 页。真实页数等 loadRefDoc 加载完再夹。
    const pendingCross = !!(s.refPath && s.refPath !== s.filePath && !s.refDoc);
    const total = refTotal();
    ref.page = pendingCross
      ? Math.max(1, Math.floor(s.refPage || 1))
      : Math.min(total, Math.max(1, Math.floor(s.refPage || s.currentPage || 1)));
    s.refPage = ref.page;
    const inp = $('ref-page');
    if (inp) { inp.value = String(ref.page); inp.max = String(total || 1); }
    // 对照文献按需加载：分屏没开时不去读第二份 PDF
    if (pendingCross) {
      // 带上标签 / 会话里记的对照页，重开分屏时回到上次看的那页
      loadRefDoc(s.refPath, s.refName, { page: s.refPage, align: s.refAlign }).catch(() => {});
    } else {
      refRender();   // 读 clientWidth 会强制同步布局，隐藏窗口里也不依赖 rAF
    }
  } else {
    ref.live = null;
    if (ref.continuous) clearRefPages();
    delete ref.pendingOffset;
    ref.seq++;   // 作废正在跑的参考页渲染
    if (ref.task) { try { ref.task.cancel(); } catch (_) {} ref.task = null; }
    // 关掉分屏就释放对照文档，别让它一直占着内存；refPath 保留，下次打开自动重载
    if (s.refDoc) unloadRefDoc();
  }
  // 参考视图占用宽度后「适应宽度」要重算
  if (o.relayout !== false && hasDoc(s)) relayoutKeepingPosition();
}
App.syncSplitPane = syncSplitPane;

App.setSplitView = function (on, opts) {
  const s = App.state;
  const o = opts || {};
  const want = !!on;
  // 没有文档时也允许先记下偏好：打开 PDF 会自动显示
  if (want && hasDoc(s) && s.mode !== 'pdf') { toast('分屏参考视图只支持 PDF'); return false; }
  s.split = want;
  syncSplitPane();
  scheduleManualReference();
  if (want && !hasDoc(s)) toast('已开启分屏，打开 PDF 后显示参考视图');
  // 设置面板自己会落盘，别再重复写一次（persist:false）
  if (o.persist !== false) {
    try { window.pdfBridge.setSettings && window.pdfBridge.setSettings({ splitView: want }); } catch (_) {}
  }
  return want;
};
App.splitState = () => ({
  on: !!App.state.split, page: ref.page, follow: ref.follow,
  visible: !!($('ref-pane') && !$('ref-pane').hidden),
  refPath: App.state.refPath || '', refName: App.state.refName || '',
  refPages: App.state.refDoc ? (App.state.refDocPages || 0) : (App.state.numPages || 0),
});

// 跟随：正文换页时参考页自动落到下一页（双页对照）。滚动时页码变化很密，去抖后再渲染。
function scheduleRefFollow() {
  if (!App.state.split || !ref.follow) return;
  clearTimeout(refFollowTimer);
  refFollowTimer = setTimeout(() => {
    if (!App.state.split || !ref.follow) return;
    refSetPage(Math.min(App.state.numPages, (App.state.currentPage || 1) + 1));
  }, 180);
}

let translationScrollFrame = 0;
function scheduleTranslationScroll() {
  if (!ref.continuous || !App.state.split || translationScrollFrame) return;
  translationScrollFrame = requestAnimationFrame(() => {
    translationScrollFrame = 0;
    const layout = ref.continuous;
    if (!layout || !App.state.split || App.state.mode !== 'pdf') return;
    const anchor = captureScrollAnchor();
    const number = anchor?.page || App.state.currentPage;
    const entry = layout.pages[number - 1];
    if (!entry) return;
    const body = $('ref-body');
    const page = (entry.liveOriginal || entry.sheet).getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, anchor?.frac || 0));
    const position = body.scrollTop + page.top - body.getBoundingClientRect().top +
      fraction * page.height - body.clientHeight * ANCHOR_REF;
    body.scrollTop = Math.max(0, Math.min(body.scrollHeight - body.clientHeight, position));
  });
}

// ---------- 缩放控制 ----------
/*
 * 「阅读位置不跳」的唯一入口。
 *
 * 触发场景（任何改变 #viewer 尺寸或页面像素尺寸的操作）：
 *   侧栏（目录 / 缩略图 / 批注）开关、窗口最大化 / 还原 / 拖边框、缩放档位切换、
 *   Ctrl+滚轮 / Ctrl+±/0、双页独立缩放开关、分屏对照、旋转、专注模式。
 *
 * 早先的实现记的是「当前页顶边到视口顶边的像素距离」，改完再把这段像素补回来。
 * 只要滚动位置落在页中间（页顶在视口上方），缩放后这个像素距离对应的就不是原来那行字：
 * 放大时内容往下跑、缩小时往上蹿 —— 用户看到的就是「页面跳一下，找不到刚才读的地方」。
 *
 * 现在记「视口正中间那一点落在第几页、页内几分之几」，改完把同一点挪回视口正中。
 * 页内比例在缩放时是线性不变的，所以无论放大缩小多少倍、页顶离视口多远，视线都不跑。
 * 为什么用正中而不是页顶：正中是眼睛实际盯着的区域，按正中缩放时上下两半对称展开，
 * 观感位移最小；按页顶锚（等于只保「页顶那一行」）会让正在看的中段整体往上/下漂。
 */
function pageUnderPoint(x, y) {
  const host = document.elementFromPoint(x, y);
  const el = host && host.closest ? host.closest('.page') : null;
  return el && el.dataset && el.dataset.page ? el : null;
}

// 锚点取视口垂直方向的哪一处（0 = 顶边，0.5 = 正中）
const ANCHOR_REF = 0.5;

// refHeight：按哪个视口高度算「正中」。窗口尺寸变化时，ResizeObserver 的回调是在
// viewer 已经变大 / 变小之后才到的，而里面的页面还是旧尺寸 —— 这时若拿新高度算中心，
// 锚到的就不是用户刚才盯着的那一点，还原出来照样会跳。所以允许传「上一次布局时的视口高度」。
function captureScrollAnchor(refHeight) {
  const v = App.els.viewer;
  if (!v) return null;
  const vr = v.getBoundingClientRect();
  const refH = Number.isFinite(refHeight) && refHeight > 0 ? refHeight : vr.height;
  const vDenom = v.scrollHeight - v.clientHeight;
  const hDenom = v.scrollWidth - v.clientWidth;
  // 兜底：视口里连一页都定位不到时按滚动比例还原（比不动强）
  const base = {
    page: 0, frac: 0,
    ratio: vDenom > 0 ? v.scrollTop / vDenom : 0,
    hRatio: hDenom > 0 ? v.scrollLeft / hDenom : 0,
  };
  // 优先问「这一点下面真的是哪一页」：currentPage 来自观察器，快速滚动时会滞后一两页，
  // 拿它当锚会锚到看不见的页上。上下试几个点，躲开页间空隙。
  const cx = Math.round(vr.left + Math.min(vr.width - 6, Math.max(6, vr.width / 2)));
  const refY = Math.round(vr.top + refH * ANCHOR_REF);
  let el = null;
  if (refY >= vr.top + 2 && refY <= vr.bottom - 4) {
    for (const dy of [0, -24, 24, -Math.round(refH / 4), Math.round(refH / 4)]) {
      const y = Math.round(Math.min(vr.bottom - 4, Math.max(vr.top + 2, refY + dy)));
      el = pageUnderPoint(cx, y);
      if (el) break;
    }
  }
  // 几何法兜底（元素命中够不着时）：窗口刚变矮 / 变高时，参考点可能落在当前视口之外，
  // 点不到任何东西，但每个页块的矩形仍然有效 —— 直接按矩形找包住这一点的页。
  // 从「上一次的当前页」向两侧各找 12 页足够：视口高度的变化不会超过一两页。
  if (!el) {
    const start = Math.max(1, Math.min(App.state.numPages || 1, App.state.currentPage || 1));
    for (let d = 0; d <= 12 && !el; d++) {
      for (const k of (d === 0 ? [start] : [start - d, start + d])) {
        if (k < 1 || k > (App.state.numPages || 0)) continue;
        const cand = App.pageEl(k);
        if (!cand) continue;
        const r = cand.getBoundingClientRect();
        if (r.height > 0 && refY >= r.top && refY <= r.bottom) { el = cand; break; }
      }
    }
  }
  if (!el) return base;
  const r = el.getBoundingClientRect();
  if (!(r.height > 0)) return base;
  const frac = (refY - r.top) / r.height;
  if (!isFinite(frac)) return base;
  return { page: +el.dataset.page, frac, ratio: base.ratio, hRatio: base.hRatio };
}

function restoreScrollAnchor(a) {
  const v = App.els.viewer;
  if (!v || !a) return;
  let done = false;
  if (a.page) {
    const el = App.pageEl(a.page);
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.height > 0) {
        const vr = v.getBoundingClientRect();
        // 参考点按「当前」视口高度算：分屏 / 专注模式 / 横向滚动条都会改视口高度，
        // 拿旧高度还原等于把视线中心整体偏移一截。
        const refY = vr.top + vr.height * ANCHOR_REF;
        v.scrollTop += (r.top + a.frac * r.height) - refY;
        done = true;
      }
    }
  }
  if (!done) {
    const denom = Math.max(0, v.scrollHeight - v.clientHeight);
    v.scrollTop = a.ratio * denom;
  }
  // 横向只在「页面本来就比视口宽」时按比例还原；否则页面是居中排列的，
  // 强行写 scrollLeft 反而会把居中的页推到一边。
  const hDenom = v.scrollWidth - v.clientWidth;
  if (hDenom > 1 && a.hRatio) v.scrollLeft = a.hRatio * hDenom;
}

// 改布局但保持阅读位置：所有「会改变页面像素尺寸或阅读区宽度」的入口都必须走这里
function relayoutKeepingPosition(anchor) {
  if (!hasDoc(App.state)) { applyLayout(); return; }
  const a = anchor || captureScrollAnchor();
  applyLayout();
  restoreScrollAnchor(a);
  scheduleTranslationScroll();
}
App.relayoutKeepingPosition = relayoutKeepingPosition;
App.captureScrollAnchor = captureScrollAnchor;

function setNumericScale(next) {
  const clamped = Math.min(6, Math.max(0.2, next));
  App.state.scaleMode = String(clamped);
  clearPageZoom();   // 工具栏 / 菜单的缩放是「整篇一起变」，页级倍数回到 1
  syncScaleSelect(clamped);
  relayoutKeepingPosition();
}
function syncScaleSelect(scale) {
  const sel = App.els.scale;
  if (!sel) return;
  // option 的 value 是 "0.5"/"1"/"1.25" 这种小数，不是百分比字符串，
  // 早先拿 Math.round(scale*100) 去匹配，永远匹配不到 → 缩放后下拉框直接空了。
  let opt = Array.from(sel.options).find((o) => {
    const v = parseFloat(o.value);
    return !Number.isNaN(v) && Math.abs(v - scale) < 0.005;
  });
  if (!opt) {
    // 不是预设档位：补一个「自定义 xx%」选项，别让下拉框空着
    opt = sel.querySelector('option[data-custom="1"]');
    if (!opt) {
      opt = document.createElement('option');
      opt.setAttribute('data-custom', '1');
      sel.appendChild(opt);
    }
    opt.value = String(scale);
    // 只写百分比：写「自定义 269%」会把下拉框撑宽，工具栏被挤到第二行，
    // 阅读区整体下移 —— 连续缩放时锚点就会纵向漂移。
    opt.textContent = Math.round(scale * 100) + '%';
  }
  sel.value = opt.value;
}

// ---------- 放大模式（Z 键切换） ----------
/*
 * 按 Z 进入放大模式：此时滚轮 = 连续缩放，锚点始终是鼠标指向的那一点；
 * 再按 Z 或 Esc 退出，滚轮恢复翻页。
 *
 * 为什么用「模式」而不是给滚轮加修饰键：Ctrl+滚轮虽然也能缩放，但那只改缩放、
 * 不会把光标下那一点锁住，看小字/图表时要反复调。进模式后滚轮专职缩放，
 * 想看别处就空格 + 左键拖动（Acrobat 的手形工具），职责清楚、肌肉记忆也好建立。
 *
 * 锚点模型：改缩放前记下「光标下那一点在哪一页、页内什么位置」（单位坐标），
 * applyLayout() 之后把这一点挪回光标处 —— 于是连续缩放时视线中心始终不跑。
 * 走真实重渲染而不是 CSS 拉伸：把已渲染位图拉大会发虚，而放大就是为了看清细节。
 */
const zoomMode = { on: false, space: false, panning: false, px: 0, py: 0 };

// 以 (clientX, clientY) 为锚点把缩放改到 next
const MIN_ZOOM = 0.2, MAX_ZOOM = 6;
function clampZoom(v) { return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v)); }

// 鼠标点在哪个页面上（放大模式的锚点、双页独立缩放的「目标页」都靠它）
function pageAtPoint(clientX, clientY) {
  const host = document.elementFromPoint(clientX, clientY);
  const el = (host && host.closest) ? host.closest('.page, .doc-page') : null;
  return (el && el.dataset && el.dataset.page) ? el : null;
}

// 记下光标落在页面里的哪个「单位坐标」点，改完布局再把它挪回光标下
function zoomAnchorOf(pageEl, clientX, clientY, rich) {
  if (rich) {
    // 富文档用 CSS zoom，不在 CTM 里，只能按页面矩形 + 当前 scale 反算
    const r0 = pageEl.getBoundingClientRect();
    const s0 = App.state.scale || 1;
    return { x: (clientX - r0.left) / s0, y: (clientY - r0.top) / s0 };
  }
  return clientToUnit(pageEl, clientX, clientY);
}

function restoreZoomAnchor(pageEl, u, clientX, clientY, rich) {
  const v = App.els.viewer;
  if (!v) return;
  if (rich) {
    const r1 = pageEl.getBoundingClientRect();
    const s1 = App.state.scale || 1;
    v.scrollLeft += (r1.left + u.x * s1) - clientX;
    v.scrollTop += (r1.top + u.y * s1) - clientY;
    return;
  }
  const svg = pageEl.querySelector('.anno') || pageEl.querySelector('.anno-base');
  const ctm = svg && svg.getScreenCTM ? svg.getScreenCTM() : null;
  if (!ctm) return;
  const p = new DOMPoint(u.x, u.y).matrixTransform(ctm);
  v.scrollLeft += p.x - clientX;
  v.scrollTop += p.y - clientY;
}

// 双页独立缩放：只改这一页在基准缩放上的倍数
function zoomPageAt(n, targetScale, clientX, clientY, pageEl) {
  const s = App.state;
  const el = pageEl || App.pageEl(n);
  if (!el) return;
  const want = Math.max(0.25, clampZoom(targetScale));
  const cur = pageScale(n);
  if (Math.abs(want - cur) < 0.0005) return;
  const u = zoomAnchorOf(el, clientX, clientY, false);
  s.pageZoom.set(n, Math.max(0.25, Math.min(8, want / (s.scale || 1))));
  applyLayout();
  restoreZoomAnchor(el, u, clientX, clientY, false);
}
App.zoomPageAt = zoomPageAt;

function zoomAtPoint(next, clientX, clientY) {
  const s = App.state;
  const pageEl = pageAtPoint(clientX, clientY);
  const rich = s.mode === 'rich';
  // 双页 + 独立缩放：滚轮只作用于鼠标所指的那一页，另一页原地不动
  if (perPageZoomActive() && pageEl) {
    const n = +pageEl.dataset.page;
    zoomPageAt(n, pageScale(n) * (next / (s.scale || 1)), clientX, clientY, pageEl);
    return;
  }
  const want = clampZoom(next);
  if (Math.abs(want - (s.scale || 1)) < 0.0005) return;
  if (!pageEl) { setNumericScale(want); return; }
  const u = zoomAnchorOf(pageEl, clientX, clientY, rich);
  s.scaleMode = String(want);
  clearPageZoom();          // 全局缩放：两页一起变，页级倍数归 1
  applyLayout();
  restoreZoomAnchor(pageEl, u, clientX, clientY, rich);
  syncScaleSelect(s.scale);
}

function setZoomMode(on) {
  zoomMode.on = !!on;
  zoomMode.space = false;
  zoomMode.panning = false;
  document.body.classList.toggle('zoom-mode', zoomMode.on);
  document.body.classList.remove('zoom-pan');
  if (zoomMode.on && window.App && App.toast) {
    App.toast('放大模式：滚轮缩放 · 空格+左键拖动平移 · Z 或 Esc 退出', 4000);
  }
}
App.zoomModeState = () => ({ on: zoomMode.on, space: zoomMode.space, panning: zoomMode.panning });


// ---------- 状态栏 ----------
function setStatus(t) { App.els.status.textContent = t; }

// ---------- 导出副本 ----------
App.buildExportPayload = function (outPath) {
  const s = App.state;
  const pages = [];
  // v1.6：给「扁平化后可恢复」留一份原始数据。上面那套是**画给 PDF 看**的坐标指令
  // （已转成 PDF 用户空间、便签被摊成文字），拿回来当标注用会丢掉 id、kind、评论结构；
  // 所以另存一份 sidecar 原样数据，由主进程作为附件塞进副本。
  const recoverPages = [];
  for (const [n, shapes] of s.annos) {
    if (!shapes || !shapes.length) continue;
    const el = App.pageEl(n);
    if (!el || !el._pdfPage) continue;
    recoverPages.push({ page: n, shapes });
    const vp = el._pdfPage.getViewport({ scale: 1 });
    const conv = (p) => { const r = vp.convertToPdfPoint(p.x, p.y); return { x: r[0], y: r[1] }; };
    const out = shapes.map((sh) => {
      // 便签在导出副本里按「文字」处理（前缀已加 [便签]）
      const g = { tool: sh.tool === 'note' ? 'text' : sh.tool, color: sh.color, width: sh.width };
      if (sh.tool === 'pen' || sh.tool === 'highlight') g.pts = sh.pts.map(conv);
      else if (sh.tool === 'text' || sh.tool === 'note') { g.at = conv(sh.at); g.size = sh.size; g.text = (sh.tool === 'note' ? '[note] ' : '') + sh.text; }
      else if (sh.tool === 'stamp') {
        // 印章：画布上框是从 at 往右下扩展，PDF 坐标系 y 朝上，所以要把「框的左下角」
        // 换算过去（at.y + 框高），否则导出后会整体偏上半个框。
        const h = (sh.size || 15) * 1.85;
        g.at = conv({ x: sh.at.x, y: sh.at.y + h });
        g.size = sh.size || 15;
        g.text = sh.text || '';
        g.stamp = sh.stamp || '';
      }
      else if (sh.tool === 'mark') {
        // 单位坐标（左上原点）→ PDF 坐标（左下原点）：两个角都转换后取最小/最大
        g.rects = (sh.rects || []).map((r) => {
          const a = conv({ x: r.x, y: r.y });
          const b = conv({ x: r.x + r.w, y: r.y + r.h });
          return {
            x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
            w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y),
          };
        });
        g.text = sh.text || ''; g.comment = sh.comment || '';
        if (sh.kind) g.kind = sh.kind;   // v29：下划线 / 删除线 / 波浪线 / 摘录要传出图方式
      }
      else if (sh.tool === 'triangle') {
        // 三角形三个顶点逐点换算。旧写法只换算包围框的两个角，主进程再按 PDF 坐标轴
        // 重建顶点——页带 /Rotate 90° 时方向和位置都会变（B05）。
        g.a = conv(sh.a); g.b = conv(sh.b);
        g.tri = window.Anno && Anno.trianglePoints ? Anno.trianglePoints(sh).map(conv) : null;
      }
      else if (sh.tool === 'image') {
        // 图片标注是「页面上这块图的截图」，原 PDF 里这块图本来就在。重复铺一层同样的位图
        // 只会让副本变胖、还可能盖住文字，所以导出只保留恢复数据，不画。
        g.tool = 'image';
        g.image = sh.image || '';
        g.skip = 'image-snapshot';
        g.rects = (sh.rects || []).map((r) => {
          const a = conv({ x: r.x, y: r.y });
          const b = conv({ x: r.x + r.w, y: r.y + r.h });
          return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
        });
      }
      else if (sh.a && sh.b) { g.a = conv(sh.a); g.b = conv(sh.b); }
      // 兜底：没有 a/b 也不是已知类型 —— 标成跳过，保留恢复数据，
      // 不能像旧版那样落进「其它类型都有 a/b」的假设里整次抛错（B04）
      else { g.skip = 'unsupported'; }
      return g;
    });
    pages.push({ index: n - 1, shapes: out });
  }
  return {
    fileName: s.fileName, data: s.sourceBytes, pages, outPath,
    recover: {
      version: 1, app: 'Trove', exportedAt: new Date().toISOString(),
      sourcePath: s.filePath || '', fileName: s.fileName || '',
      pages: recoverPages,
    },
  };
};

// 批注归档（v36）：原文档 + 标注 JSON + 可读清单，一个 zip 带走。
// 与「导出副本」的分工：副本是「给别人的、画好的 PDF」，归档是「给自己的、可恢复的包」。
// outPath 只给探针/自动化用：界面入口不传它，仍走系统保存对话框。
async function doExportArchive(outPath) {
  const s = App.state;
  if (s.mode !== 'pdf' || !s.filePath) { toast('先把文档存到本地，再导出归档'); return; }
  if (!window.pdfBridge || !pdfBridge.exportAnnoArchive) { toast('当前环境不支持归档导出'); return; }
  // 归档读的是磁盘上的 sidecar，而标注改动要等 600ms 才落盘（notifyAnnoChanged）。
  // 不先 flush 就打包，会把「刚改完的那批」漏掉；第一条标注还没保存时甚至导出零批注。
  // 同时记住路径与凭据：flush 是异步的，期间切了文档就不能再按新文档的口径打包。
  // 凭据取「当前已显示文档」那一份（annoDoc），不是全局 loadSeq——下一份可能正在加载。
  const path0 = annoDoc.path || s.filePath;
  const gen0 = annoDoc.gen >= 0 ? annoDoc.gen : loadSeq;
  const sameDoc = () => App.state.filePath === path0 && App.state.mode === 'pdf';

  clearTimeout(App._annoSaveTimer);   // 无论走哪条分支，都别留一个待触发的写盘定时器

  // 先看这次文档的标注有没有读完。这条比「是否损坏」更早成立：
  // 文档刚打开时内存是空的、磁盘上的旧标注还没读回来，此时归档 = 把空写进 sidecar 再打包，
  // 用户的旧标注一次性没了，而主进程的保护查不出来（新写的文件是完全合法的 JSON）。
  const settled = await annoRestoreSettled(path0, gen0);
  if (!settled) { setStatus('文档已切换，已取消归档'); return { ok: false, error: 'doc-changed' }; }
  const st0 = App.state.annoState;
  if (!st0 || (st0.status !== 'ok' && st0.status !== 'missing' && st0.status !== 'broken')) {
    setStatus('归档中止：标注还在读取（等文档打开完再试，避免覆盖已保存的批注）');
    toast('标注还没读完，先让它读一会儿再归档。', 5000);
    return { ok: false, error: 'anno-not-ready' };
  }

  // 再看标注读盘结果，要不要 flush：
  // 读不出来时内存里的「空」不是磁盘上的真相，这一 flush 会把还能人工修复的原文件换成一份合法空数据（R6-01）
  const whyBroken = annoBrokenReason();
  if (whyBroken) {
    const name = (App.state.annoState.annoPath || '标注文件').split(/[\\/]/).pop();
    setStatus('归档失败：标注文件已损坏，未生成归档（原文件已保留）');
    toast(name + ' 读不出来（' + whyBroken + '），已中止归档。原文件仍在原处，可先备份 / 修复后重试。', 7000);
    return { ok: false, broken: true, error: 'anno-broken', annoPath: App.state.annoState.annoPath || '' };
  }

  setStatus('正在保存批注…');
  const flushed = await App.flushAnnos();
  if (flushed === false) {
    setStatus('归档失败：批注没有保存成功，已中止（避免导出不完整的归档）');
    toast('批注保存失败，归档已中止；先解决保存问题再试', 5000);
    return { ok: false, error: 'anno-save-failed' };
  }
  if (!sameDoc()) { setStatus('文档已切换，已取消归档'); return { ok: false, error: 'doc-changed' }; }

  setStatus('正在打包…');
  let res = null;
  try { res = await window.pdfBridge.exportAnnoArchive({ path: path0, outPath: outPath || '' }); } catch (err) { res = { ok: false, error: String((err && err.message) || err) }; }
  // 打包期间可能切走了：结果属于原来那份文档，不要写进新文档的状态栏
  if (!sameDoc()) return { ok: false, error: 'doc-changed' };
  if (res && res.ok) {
    setStatus('已导出归档：' + res.path);
    toast('已打包 ' + res.annotations + ' 条批注（' + Math.max(1, Math.round(res.bytes / 1024)) + ' KB）');
  } else if (res && res.canceled) setStatus('已取消导出归档');
  else if (res && res.broken) {
    setStatus('归档失败：标注文件读不出来，未生成归档');
    toast('标注文件读到问题，归档已中止（原文件保留在原处）', 6000);
  } else setStatus('归档失败：' + ((res && res.error) || '未知错误'));
  return res;   // 探针/命令面板拿得到结果；界面只用 status 与 toast
}
// 探针入口：与界面按钮同一条路径（含 flush 与代际检查），只是能指定落盘位置、不弹对话框
App.exportArchive = doExportArchive;

async function doSave() {
  if (App.state.mode === 'rich') { toast('当前格式不支持导出标注副本'); return; }
  const payload = App.buildExportPayload();
  if (!payload.pages.length) { toast('还没有任何标注'); return; }
  setStatus('导出中…');
  const res = await window.pdfBridge.exportPdf(payload);
  if (res && res.ok) {
    const partial = res.skipped > 0 ? '；有 ' + res.skipped + ' 条标注未导出（可能包含不支持的文字）' : '';
    const recover = res.embedded ? '；副本内嵌了可恢复的批注数据' : '';
    setStatus('已导出副本：' + res.path + partial + recover);
    toast(partial ? '副本已保存，但有 ' + res.skipped + ' 条标注未导出，请核对' : '已保存副本' + (res.embedded ? '（打开副本点「导入 PDF 批注」可完整恢复）' : ''), partial ? 6000 : 2600);
  }
  else if (res && res.canceled) setStatus('已取消导出');
  else setStatus('导出失败：' + (res && res.error ? res.error : '未知错误'));
}

// ---------- toast ----------
let toastTimer = null;
function toast(msg, ms) {
  let t = $('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), Math.max(1200, +ms || 1800));
}
App.toast = toast;

// ---------- 主题（light / dark / system） ----------
let themeMedia = null;
function applyTheme(theme) {
  const t = theme === 'dark' || theme === 'light' ? theme : 'system';
  App._theme = t;
  const dark = t === 'dark' || (t === 'system' && window.matchMedia
    && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.body.classList.toggle('theme-dark', !!dark);
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  if (t === 'system' && window.matchMedia && !themeMedia) {
    themeMedia = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    if (themeMedia.addEventListener) themeMedia.addEventListener('change', onChange);
    else if (themeMedia.addListener) themeMedia.addListener(onChange);
  }
}
App.applyTheme = applyTheme;

// 深色模式下把页面反色（夜读护眼）
function applyInvert(on) {
  document.body.classList.toggle('invert-pages', !!on);
}
App.applyInvert = applyInvert;

// ---------- 冒烟 ----------
function runSmoke(fileName) {
  const s = App.state;
  // 会话恢复的观测点必须赶在下面的 scrollToPage(1) 之前抓，否则会被自己覆盖掉
  const session = { hasFilePath: !!s.filePath, startPage: s.startPage || 1, landedPage: s.currentPage };
    // 轮询等渲染完成，别用固定 sleep（启动负载变化会让固定等待忽冷忽热）
    const waitRendered = async (n, ms) => {
      const t0 = performance.now();
      while (!s.rendered.get(n)) { if (performance.now() - t0 > ms) return false; await new Promise((r) => setTimeout(r, 30)); }
      return true;
    };
    setTimeout(async () => {
      try {
        scrollToPage(1, true);
        if (!s.rendered.get(1)) renderPageNum(1);
        await waitRendered(1, 4000);
        const c1 = App.pageEl(1).querySelector('canvas');
        let drawn = false;
        const cctx = c1.getContext('2d');
        const img = cctx.getImageData(0, 0, c1.width, c1.height).data;
        // 必须同时要求 alpha>0：未绘制的 canvas 是透明黑（r=g=b=0），只看 r<250 会假阳性
        for (let i = 0; i < img.length; i += 4) {
          if (img[i + 3] > 0 && (img[i] < 250 || img[i + 1] < 250 || img[i + 2] < 250)) { drawn = true; break; }
        }
        const w1 = c1.width;

        // 缩放：page1 已 rendered，applyLayout 会同步把 canvas 尺寸改到 2x
        App.state.scaleMode = '2'; applyLayout();
        await new Promise((r) => setTimeout(r, 120));
        const w2 = App.pageEl(1).querySelector('canvas').width;

        // 翻页（滚动定位到末页）
        scrollToPage(s.numPages, true);
        await new Promise((r) => setTimeout(r, 120));
        const navOk = s.currentPage === s.numPages;

      // 标注模型 + 导出 payload（含坐标单位→PDF 点转换）
      const shapes = s.annos.get(s.numPages) || [];
      shapes.push({ tool: 'pen', color: '#e53935', width: 3, pts: [{ x: 50, y: 50 }, { x: 120, y: 90 }] });
      s.annos.set(s.numPages, shapes);
      const payload = App.buildExportPayload();
      const geomOk = payload.pages.length === 1 && payload.pages[0].shapes[0].pts
        && Number.isFinite(payload.pages[0].shapes[0].pts[0].x);

      // 模拟「读到末页」：上报页码，供下一次启动验证是否真被记住
      if (s.filePath && window.pdfBridge.reportPage) window.pdfBridge.reportPage(s.filePath, s.numPages);
      await new Promise((r) => setTimeout(r, 60));

      window.pdfBridge.reportSmoke({
        ok: true, numPages: s.numPages, drawnPixels: drawn,
        continuousPages: !!App.pageEl(2) || s.numPages === 1,
        zoomWorks: w2 !== w1 && w2 > 0, navWorks: navOk, exportGeomOk: geomOk,
        session,
      });
    } catch (err) {
      window.pdfBridge.reportSmoke({ ok: false, error: String(err && err.message ? err.message : err) });
    }
  }, 200);
}

// ---------- 朗读（v35：跨页连续 + 句级高亮 + 位置记忆） ----------
// 一次只把一句话交给系统语音：句与句之间才有「读到哪」的锚点，
// 暂停 / 继续不会丢页，跨页也能接着读。整页塞进一个 utterance 做不到句级高亮。
const speech = {
  status: 'idle',      // idle | speaking | paused
  page: 0,
  index: 0,
  list: [],
  token: 0,
  hlPage: 0,
  lastPage: 0,
  lastIndex: 0,
  active: false,       // 当前是否真有一条 utterance 在念（跨页加载的间隙为 false）
  docKey: '',          // 上次保存位置对应的文档 key，防止把上一本的页码写到新文档
  driver: null,
};

const defaultSpeechDriver = {
  speak(u) { window.speechSynthesis.speak(u); },
  cancel() { try { window.speechSynthesis.cancel(); } catch (_) {} },
  pause() { try { window.speechSynthesis.pause(); } catch (_) {} },
  resume() { try { window.speechSynthesis.resume(); } catch (_) {} },
};
function speechDriver() { return speech.driver || defaultSpeechDriver; }
// 测试钩子：换成可控驱动后，断言句序 / 跨页 / 暂停恢复，不依赖机器上有没有语音引擎
App._setSpeechDriver = (d) => { speech.driver = d || null; };

function syncSpeakUi() {
  const E = App.els || {};
  if (E.speak) {
    E.speak.classList.toggle('active', speech.status !== 'idle');
    E.speak.title = speech.status === 'speaking' ? '暂停朗读'
      : speech.status === 'paused' ? '继续朗读' : '朗读当前页';
    E.speak.setAttribute('aria-pressed', speech.status !== 'idle' ? 'true' : 'false');
  }
  // 播放控制只在朗读中出现：开始前不占主栏
  if (E.speakStop) {
    const speaking = speech.status !== 'idle';
    E.speakStop.disabled = !speaking;
    E.speakStop.hidden = !speaking;
  }
}

// 富文档（Word / PPT / Excel / Markdown）没有 pdfPage，直接读渲染出来的 DOM 文本
function richTextForSpeech(pageNum) {
  const host = document.querySelector('#doc-view');
  if (!host) return '';
  const pages = Array.from(host.querySelectorAll('.doc-page'));
  const node = pages.find((p) => +p.dataset.page === pageNum) || pages[0] || host;
  // 只读正文，别把页眉页脚（「3 / 12」）也念出来
  const body = node.querySelector ? node.querySelector('.doc-page-body') : null;
  return String((body || node).innerText || '').replace(/\s+/g, ' ').trim();
}

const SENT_END = '。！？!?；;';
const SENT_CLOSERS = '”’"\')）】」』';
// 断句：CJK 标点直接断；英文句点后面必须是空白或结尾，且前一个字符不是数字（避开 1.5 / e.g.）。
// 过短的片段并进上一句，过长的按逗号 / 空格切成 <=180 字的块，避免一次念太久。
function splitPlainText(text) {
  const s = String(text || '');
  if (!s.trim()) return [];
  const raw = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    let cut = SENT_END.includes(ch);
    if (!cut && ch === '.') {
      const next = s[i + 1] || '';
      const prev = s[i - 1] || '';
      if ((!next || /\s/.test(next)) && !/\d/.test(prev)) cut = true;
    }
    if (!cut) continue;
    let end = i + 1;
    while (end < s.length && SENT_CLOSERS.includes(s[end])) end++;
    raw.push([start, end]);
    start = end;
    while (start < s.length && /\s/.test(s[start])) start++;
    i = start - 1;
  }
  if (start < s.length) raw.push([start, s.length]);

  const merged = [];
  for (const [a, b] of raw) {
    if (!s.slice(a, b).trim()) continue;
    const last = merged[merged.length - 1];
    if (b - a < 4 && last) last[1] = b;
    else merged.push([a, b]);
  }

  const out = [];
  for (const [a, b] of merged) {
    let cur = a;
    while (cur < b) {
      let cut = Math.min(b, cur + 180);
      if (cut < b) {
        const slice = s.slice(cur, cut);
        const at = Math.max(slice.lastIndexOf('，'), slice.lastIndexOf(','), slice.lastIndexOf(' '));
        if (at > 40) cut = cur + at + 1;
      }
      const piece = s.slice(cur, cut).trim();
      if (piece) out.push({ text: piece, start: cur, end: cut });
      cur = cut;
      while (cur < b && /\s/.test(s[cur])) cur++;
    }
  }
  return out;
}

// PDF 页：把文本项拼成一条字符串，同时记录每个字符属于哪个 item 的第几个字符，
// 这样断句后的范围还能精确回查到 textlayer 的 span。
function buildFlatText(items) {
  let flat = '';
  const map = [];
  for (let i = 0; i < items.length; i++) {
    const str = String((items[i] && items[i].str) || '');
    if (!str) continue;
    for (let c = 0; c < str.length; c++) { flat += str[c]; map.push({ i, c }); }
    if (!/\s$/.test(str)) { flat += ' '; map.push(null); }
  }
  return { flat, map };
}

async function pageSentences(n) {
  const s = App.state;
  if (s.mode === 'rich') {
    const text = richTextForSpeech(n).replace(/\s+/g, ' ').trim();
    return splitPlainText(text).map((x) => ({ text: x.text }));
  }
  const el = App.pageEl(n);
  if (!el || !el._pdfPage) return [];
  await buildTextLayer(n);          // 句级高亮要按 span 建 Range，文本层必须先就绪
  const items = await getTextContent(n);
  const { flat, map } = buildFlatText(items);
  const out = [];
  for (const p of splitPlainText(flat)) {
    let a = p.start, b = p.end;
    while (a < b && !map[a]) a++;
    while (b > a && !map[b - 1]) b--;
    if (a >= b) continue;
    const first = map[a], last = map[b - 1];
    out.push({ text: p.text, item0: first.i, off0: first.c, item1: last.i, off1: last.c + 1 });
  }
  return out;
}

async function safePageSentences(n) {
  try { return await pageSentences(n); } catch (_) { return []; }
}

function sentenceRects(n, item) {
  const el = App.pageEl(n);
  if (!el || item.item0 == null) return [];
  const sp0 = el.querySelector('.textlayer span[data-item="' + item.item0 + '"]');
  const sp1 = el.querySelector('.textlayer span[data-item="' + item.item1 + '"]');
  if (!sp0 || !sp1 || !sp0.firstChild || !sp1.firstChild) return [];
  try {
    const range = document.createRange();
    range.setStart(sp0.firstChild, Math.min(item.off0, sp0.firstChild.length));
    range.setEnd(sp1.firstChild, Math.min(item.off1, sp1.firstChild.length));
    if (window.SelectionUI && SelectionUI._rectsForPage) {
      return SelectionUI._rectsForPage(el, range);
    }
    const pr = el.getBoundingClientRect();
    const unit = el._unit || { w: pr.width || 1, h: pr.height || 1 };
    const scale = (pr.width / unit.w) || 1;
    return Array.from(range.getClientRects()).map((r) => ({
      x: (r.left - pr.left) / scale, y: (r.top - pr.top) / scale,
      w: r.width / scale, h: r.height / scale,
    }));
  } catch (_) { return []; }
}

function clearSpeechHl() {
  for (const el of document.querySelectorAll('#pages .speech-hl')) el.remove();
  speech.hlPage = 0;
}

function paintSpeech(n, rects) {
  const el = App.pageEl(n);
  const host = el && el.querySelector('.speech-layer');
  if (!host) return;
  if (speech.hlPage && speech.hlPage !== n) {
    const old = App.pageEl(speech.hlPage);
    if (old) for (const x of old.querySelectorAll('.speech-hl')) x.remove();
  }
  host.innerHTML = '';
  for (const r of rects) {
    const d = document.createElement('div');
    d.className = 'speech-hl';
    d.style.left = r.x + 'px'; d.style.top = r.y + 'px';
    d.style.width = r.w + 'px'; d.style.height = r.h + 'px';
    host.appendChild(d);
  }
  speech.hlPage = n;
}

function scrollToSpeech(n, rects) {
  const el = App.pageEl(n);
  if (!el || !rects.length) return;
  const r = el.getBoundingClientRect();
  const vr = App.els.viewer.getBoundingClientRect();
  const c = rects[0];
  const off = unitToSlotOffset(el, c.x + c.w / 2, c.y + c.h / 2);
  const y = r.top + off.y;
  if (y < vr.top + 24 || y > vr.bottom - 48) {
    App.els.viewer.scrollTop += y - vr.top - vr.height * 0.35;
    if (normRot(App.state.rotation) !== 0) {
      App.els.viewer.scrollLeft += (r.left + off.x) - vr.left - vr.width / 2;
    }
  }
}

function highlightSentence(n, item) {
  // 单页模式下目标页可能是 display:none，先切过去再量文字框；富文档没有句框也跟着翻页
  if (n !== App.state.currentPage) scrollToPage(n, true, false);
  if (!item || item.item0 == null) { clearSpeechHl(); return; }
  const rects = sentenceRects(n, item);
  paintSpeech(n, rects);
  if (rects.length) scrollToSpeech(n, rects);
}

// ---- 位置记忆：按文档路径存 localStorage（只存页码 + 句序，不写库结构） ----
function speechHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
function speechKey() {
  const s = App.state;
  const p = s.filePath || s.fileName;
  return p ? 'trove.speech.v1.' + speechHash(p) : '';
}
function speechSavePos() {
  const key = speechKey();
  if (!key || speech.docKey !== key) return;
  try {
    localStorage.setItem(key, JSON.stringify({
      page: Math.max(1, speech.lastPage || speech.page || 1),
      index: Math.max(0, speech.lastPage ? speech.lastIndex : (speech.index || 0)),
      updated: Date.now(),
    }));
  } catch (_) {}
}
function speechLoadPos() {
  const key = speechKey();
  if (!key) return null;
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    if (v && v.page >= 1) return v;
  } catch (_) {}
  return null;
}

function speechFinish() {
  speech.token++;
  speech.active = false;
  speech.status = 'idle';
  speech.list = [];
  speech.index = 0;
  clearSpeechHl();
  speechSavePos();
  syncSpeakUi();
  setStatus('朗读完成：已读到文档末尾');
  toast('已读到文档末尾');
}

function speakCurrent() {
  if (speech.status !== 'speaking') return;
  const item = speech.list[speech.index];
  if (!item) { speechNextPage(); return; }
  const token = speech.token;
  speech.lastPage = speech.page;
  speech.lastIndex = speech.index;
  highlightSentence(speech.page, item);
  speechSavePos();
  setStatus('朗读中：第 ' + speech.page + ' 页 · 第 ' + (speech.index + 1) + ' / ' + speech.list.length + ' 句');

  const u = new SpeechSynthesisUtterance(String(item.text).slice(0, 2000));
  u.lang = /[\u4e00-\u9fff]/.test(item.text) ? 'zh-CN' : 'en-US';
  u.rate = 1;
  u.onend = () => {
    speech.active = false;
    if (token !== speech.token || speech.status !== 'speaking') return;
    speechAdvance();
  };
  u.onerror = (e) => {
    speech.active = false;
    if (token !== speech.token) return;
    // 系统语音不可用：继续念下去只会空转，直接停下并说明原因
    if (e && (e.error === 'not-allowed' || e.error === 'synthesis-unavailable' || e.error === 'audio-busy')) {
      App.speakStop();
      toast('系统语音不可用，朗读已停止');
      return;
    }
    speechAdvance();   // 其它错误（没声音 / 被系统打断）不要卡死
  };
  speech.active = true;
  try { speechDriver().speak(u); } catch (_) {
    speech.active = false;
    setTimeout(speechAdvance, 0);   // 别用同步递归，长文档会爆栈
  }
}

function speechAdvance() {
  if (speech.status !== 'speaking') return;
  speech.index++;
  if (speech.index < speech.list.length) { speakCurrent(); return; }
  speechNextPage();
}

async function speechNextPage() {
  const token = ++speech.token;
  const s = App.state;
  let n = (speech.page || s.currentPage || 1) + 1;
  setStatus('朗读：正在准备第 ' + n + ' 页…');
  while (n <= s.numPages) {
    const list = await safePageSentences(n);
    if (token !== speech.token || speech.status !== 'speaking') return;
    if (list.length) {
      speech.page = n;
      speech.index = 0;
      speech.list = list;
      speakCurrent();
      return;
    }
    setStatus('第 ' + n + ' 页没有可朗读的文字，已跳过');
    n++;
  }
  speechFinish();
}

App.speakToggle = async function () {
  if (!('speechSynthesis' in window) && !speech.driver) { toast('当前环境不支持朗读'); return; }
  const s = App.state;
  if (!s.pdfDoc && s.mode !== 'rich') { toast('先打开一个文档'); return; }
  if (speech.status === 'speaking') {
    speechDriver().pause();
    speech.status = 'paused';
    syncSpeakUi();
    setStatus('朗读已暂停');
    return;
  }
  if (speech.status === 'paused') {
    // 句间准备下一页时暂停：没有 utterance 可 resume，直接重新起当前句
    if (speech.active) speechDriver().resume();
    speech.status = 'speaking';
    syncSpeakUi();
    setStatus('朗读继续：第 ' + speech.page + ' 页 · 第 ' + (speech.index + 1) + ' / ' + speech.list.length + ' 句');
    if (!speech.active) speakCurrent();
    return;
  }

  // 从头开始：从当前页读；若上次就停在这一页，从记住的句子续读
  const pageNum = s.currentPage || 1;
  const token = ++speech.token;
  let list = await safePageSentences(pageNum);
  if (token !== speech.token) return;
  if (!list.length) {
    let n = pageNum + 1;
    while (n <= s.numPages) {
      const l = await safePageSentences(n);
      if (token !== speech.token) return;
      if (l.length) { list = l; break; }
      n++;
    }
    if (!list.length) { toast('这篇文档没有可朗读的文字（可能是扫描件）'); return; }
    speech.page = n;
  } else {
    speech.page = pageNum;
  }
  const memo = speechLoadPos();
  let idx = 0;
  if (memo && memo.page === speech.page && memo.index > 0 && memo.index < list.length) {
    idx = memo.index;
    toast('从上次位置继续：第 ' + speech.page + ' 页第 ' + (idx + 1) + ' 句');
  }
  speech.index = idx;
  speech.list = list;
  speech.docKey = speechKey();
  speech.lastPage = speech.page;
  speech.lastIndex = idx;
  speech.status = 'speaking';
  syncSpeakUi();
  if (!idx) toast('开始朗读：第 ' + speech.page + ' 页');
  speakCurrent();
};

App.speakStop = function () {
  speech.token++;
  speech.active = false;
  speech.status = 'idle';
  speech.list = [];
  speech.index = 0;
  try { speechDriver().cancel(); } catch (_) {}
  clearSpeechHl();
  speechSavePos();
  syncSpeakUi();
  setStatus('朗读已停止');
};
App.speakStatus = function () { return speech.status; };
App.speechState = function () {
  return {
    status: speech.status, page: speech.page, index: speech.index,
    total: speech.list.length, lastPage: speech.lastPage, lastIndex: speech.lastIndex,
    text: (speech.list[speech.index] || {}).text || '',
    highlighted: document.querySelectorAll('#pages .speech-hl').length,
  };
};

// 朗读中按 H / U 直接给当前句加高亮 / 下划线（Zotero Read Aloud 的习惯）。
// 只对 PDF 有效：富文档没有句框，给了也画不准。
App.annotateSpeechSentence = function (kind) {
  const s = speech.list[speech.index];
  if (!s || s.item0 == null) { toast('当前句没有可标注的文字'); return null; }
  const rects = sentenceRects(speech.page, s);
  if (!rects.length) { toast('当前句没有可标注的文字'); return null; }
  const underline = kind === 'underline' || kind === 'u';
  const arr = App.state.annos.get(speech.page) || [];
  const dup = arr.some((sh) => sh && sh.tool === 'mark'
    && (sh.kind === 'underline' ? 'underline' : 'highlight') === (underline ? 'underline' : 'highlight')
    && sh.text === s.text);
  if (dup) { toast('这一句已经标注过了'); return null; }
  const color = ($('sel-color') && $('sel-color').value) || '#ffd54f';
  const sh = Anno.addShape(speech.page, {
    tool: 'mark', color, width: 0, rects, text: s.text,
    ...(underline ? { kind: 'underline' } : {}),
  });
  toast(underline ? '已给当前句加下划线' : '已高亮当前句');
  return sh;
};

// 打印当前文档：交给系统默认程序（Windows Start-Process -Verb Print / macOS·Linux lp）
App.printCurrent = async function () {
  const s = App.state;
  if (!s.filePath) { toast('先打开一个文档'); return; }
  if (!window.pdfBridge || !window.pdfBridge.printFile) { toast('当前环境不支持打印'); return; }
  const r = await window.pdfBridge.printFile(s.filePath);
  if (r && r.ok) toast('已交给系统打印');
  else toast('打印失败：' + ((r && r.error) || '未知错误'));
};

App.canOpenOriginalOffice = (filePath) => /\.(?:docx?|rtf|odt|pptx?|odp|xlsx?|ods)$/i.test(filePath || '');
App.openOriginalOffice = async function (filePath) {
  if (!window.pdfBridge?.openOriginalOffice) return;
  try {
    const result = await window.pdfBridge.openOriginalOffice(filePath);
    if (!result?.ok) toast('无法用系统应用打开：' + (result?.error || '未知错误'));
  } catch (error) {
    toast('无法用系统应用打开：' + error.message);
  }
};

// ---------- 事件绑定 ----------
function bind() {
  const E = App.els = {
    open: $('btn-open'), zoomOut: $('btn-zoom-out'), zoomIn: $('btn-zoom-in'),
    scale: $('scale-select'), prev: $('btn-prev'), next: $('btn-next'), spread: $('btn-spread'),
    pageInput: $('page-input'), pageCount: $('page-count'), fileName: $('file-name'),
    status: $('status-text'), zoom: $('zoom-text'), hint: $('empty-hint'),
    viewer: $('viewer'), pages: $('pages'),
    save: $('btn-save'),
    speak: $('btn-speak'), speakStop: $('btn-speak-stop'), print: $('btn-print'),
    rotateLeft: $('btn-rotate-left'), rotateRight: $('btn-rotate-right'), split: $('btn-split'),
    refPane: $('ref-pane'), refPrev: $('ref-prev'), refNext: $('ref-next'), refPage: $('ref-page'),
    refFollow: $('ref-follow'), refClose: $('ref-close'), refPick: $('ref-pick'), refName: $('ref-name'),
  };

  // 自动保存状态：失败时点一下直接重试，不用去猜该按哪个「保存」
  const saveState = $('anno-save-state');
  if (saveState) saveState.addEventListener('click', () => {
    if (saveState.dataset.retry && typeof App.flushAnnos === 'function') App.flushAnnos();
  });

  // v9：朗读 / 停止 / 打印
  if (E.speak) E.speak.addEventListener('click', () => App.speakToggle());
  if (E.speakStop) E.speakStop.addEventListener('click', () => App.speakStop());
  if (E.print) E.print.addEventListener('click', () => App.printCurrent());

  // v34：旋转与分屏
  if (E.rotateLeft) E.rotateLeft.addEventListener('click', () => App.rotateView(-90));
  if (E.rotateRight) E.rotateRight.addEventListener('click', () => App.rotateView(90));
  if (E.split) E.split.addEventListener('click', () => App.setSplitView(!App.state.split));
  $('btn-translate-pdf').addEventListener('click', translateCurrentPdf);
  $('ref-save-translation').addEventListener('click', exportReadingTranslation);
  $('ref-retry-translation').addEventListener('click', () => {
    const live = ref.live;
    const state = live?.pages.get(ref.page);
    if (!state) return;
    state.error = null;
    updateReadingTranslationStatus();
    runReadingTranslation(live);
  });
  $('ref-body').addEventListener('scroll', () => {
    const layout = ref.continuous;
    if (!layout || layout.frame) return;
    layout.frame = requestAnimationFrame(() => {
      layout.frame = 0;
      refreshRefScroll(layout);
    });
  }, { passive: true });
  E.viewer.addEventListener('scroll', scheduleTranslationScroll, { passive: true });
  window.pdfBridge.onPdfTranslationStatus?.(({ source, stage, progress }) => {
    const task = exportingTranslations.get(source);
    if (!task) return;
    const messages = {
      setup: '正在准备导出组件…',
      model: '正在准备本机英译中模型…',
      layout: '正在初始化 PDF 排版…',
    };
    const stages = {
      'Parse PDF and Create Intermediate Representation': '读取 PDF',
      DetectScannedFile: '检查扫描页', 'Parse Page Layout': '分析版面',
      'Parse Paragraphs': '识别段落', 'Parse Formulas and Styles': '识别字体和公式',
      'Translate Paragraphs': '翻译正文', Typesetting: '排版', 'Add Fonts': '加载字体',
      'Generate drawing instructions': '生成页面内容', 'Subset font': '处理字体', 'Save PDF': '写入 PDF',
    };
    if (progress) {
      task.percent = progress.overall_progress ?? task.percent;
      const step = stages[progress.stage] || '处理 PDF';
      const count = progress.stage_total ? ' · ' + progress.stage_current + '/' + progress.stage_total : '';
      task.label = '导出译文 · ' + step + count +
        (Number.isFinite(task.percent) ? ' · ' + Math.round(task.percent) + '%' : '');
    } else if (messages[stage]) task.label = messages[stage];
    if (source === App.state.filePath) updateReadingTranslationStatus();
  });
  if (E.refClose) E.refClose.addEventListener('click', () => App.setSplitView(false));
  if (E.refPrev) E.refPrev.addEventListener('click', () => { ref.follow = false; if (E.refFollow) E.refFollow.checked = false; refSetPage(ref.page - 1); });
  if (E.refNext) E.refNext.addEventListener('click', () => { ref.follow = false; if (E.refFollow) E.refFollow.checked = false; refSetPage(ref.page + 1); });
  if (E.refPage) E.refPage.addEventListener('change', () => { ref.follow = false; if (E.refFollow) E.refFollow.checked = false; refSetPage(parseInt(E.refPage.value, 10) || 1); });
  if (E.refFollow) E.refFollow.addEventListener('change', () => {
    ref.follow = !!E.refFollow.checked;
    if (ref.follow) refSetPage(Math.min(refTotal() || 1, (App.state.currentPage || 1) + 1));
  });
  $('ref-follow-selection').addEventListener('change', (e) => {
    ref.alignedDoc = e.target.checked ? App.state.refDoc : null;
    App.state.refAlign = !!ref.alignedDoc;
    const tab = currentTab();
    if (tab) tab.refAlign = App.state.refAlign;
    scheduleSessionSave();
    ref.selection = null;
    paintRefSelection(null);
  });
  // 跨文档对照：选另一篇文献挂到参考视图
  if (E.refPick) E.refPick.addEventListener('click', () => openRefPicker());
  $('ref-pin')?.addEventListener('click', toggleManualReference);
  {
    const modal = $('ref-picker');
    const x = $('ref-picker-x'), c = $('ref-picker-close'), same = $('ref-picker-same');
    const q = $('ref-picker-q'), list = $('ref-picker-list');
    if (x) x.addEventListener('click', closeRefPicker);
    if (c) c.addEventListener('click', closeRefPicker);
    if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) closeRefPicker(); });
    if (same) same.addEventListener('click', () => {
      closeRefPicker();
      clearRefDoc();
      toast('已退回同一份文档的另一页');
    });
    if (q) q.addEventListener('input', renderRefPickerItems);
    const translationFile = $('ref-translation-file');
    $('ref-picker-translation').addEventListener('click', () => translationFile.click());
    translationFile.addEventListener('change', async () => {
      const file = translationFile.files[0];
      translationFile.value = '';
      if (!file) return;
      const path = window.pdfBridge.pathForFile(file);
      if (!path || !/\.pdf$/i.test(path)) { toast('请选择 PDF 格式的译稿'); return; }
      const source = App.state.pdfDoc;
      closeRefPicker();
      const ok = await loadRefDoc(path, file.name, {
        page: App.state.currentPage, align: true,
        isCurrent: () => source === App.state.pdfDoc && App.state.split,
      });
      if (ok && App.state.refDocPages !== App.state.numPages) toast('译稿与原文页数不同，无法跟随选区');
    });
    if (list) list.addEventListener('click', async (e) => {
      if (e.target.closest('[data-ref-retry]')) { await loadRefPickerItems(); return; }
      const btn = e.target.closest('[data-ref-path]');
      if (!btn) return;
      const path = btn.getAttribute('data-ref-path') || '';
      const title = btn.getAttribute('data-ref-title') || '';
      closeRefPicker();
      if (path === App.state.filePath) {
        clearRefDoc();
        toast('已切换为同一份文档的另一页');
        return;
      }
      if (!App.state.split) App.setSplitView(true);
      const ok = await loadRefDoc(path, title, { page: 1 });
      if (ok) toast('对照文献：' + (title || '已载入'));
    });
  }

  // Overview 候选：机器没把握时的手动兜底。同一个「比较 → 呈现 → 打开」流程，
  // 只不过「比」在 portal.rankCandidates 里做一次，由人来决定用哪个结果。
  {
    const modal = $('overview-picker');
    const x = $('overview-x'), c = $('overview-close');
    const q = $('overview-q'), list = $('overview-list');
    if (x) x.addEventListener('click', closeOverview);
    if (c) c.addEventListener('click', closeOverview);
    if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) closeOverview(); });
    if (q) q.addEventListener('input', renderOverview);
    if (list) list.addEventListener('click', async (e) => {
      if (e.target.closest('[data-ov-retry]')) {
        await Promise.all([loadOverviewCandidates(overviewPending()), loadOverviewLib()]);
        return;
      }
      const btn = e.target.closest('[data-ov-key]');
      if (!btn) return;
      await pickOverview(btn.getAttribute('data-ov-key'), btn.getAttribute('data-ov-title'));
    });
    // Esc 挂在弹窗自己身上：全局那个 keydown 在文献库打开时会提前返回，
    // 而 Overview 也可能从库目录里被调用（阅读器被覆盖层挡着时同样走得到）。
    if (modal) modal.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeOverview(); }
    });
    const hint = $('portal-cand');
    if (hint) hint.addEventListener('click', () => { portalHint(false); openOverview(); });
  }

  // 弹系统对话框选 PDF（工具栏「打开」、标签栏「＋」、Ctrl+O 都走这里）
  async function openViaDialog() {
    const res = await window.pdfBridge.openPdfDialog();
    if (res && res.ok) openDocument(res, { newTab: true });
    return res;
  }

  E.open.addEventListener('click', () => { openViaDialog(); });
  if (window.pdfBridge.onSaveError) window.pdfBridge.onSaveError(message => { setStatus(message); toast(message, 5000); });
  window.pdfBridge.onPdfOpened((res) => {
    if (!res || !res.ok) return;
    if (res.smoke) loadPdf(res.data, res.fileName, true, res);
    else openDocument(res, { newTab: true });
  });
  // v33：启动恢复上次会话。主进程只在「无命令行文件 + 设置开启 + 有会话」时推送；
  // 先确认路径可用，再只加载激活的文档。后台标签在第一次切到时加载。
  if (window.pdfBridge.onSessionRestore) {
    window.pdfBridge.onSessionRestore(async (info) => {
      const tabs = (info && info.tabs) || [];
      if (App.tabs.length) return;
      const startingLoad = loadSeq;
      sessionRestoring = true;
      let restored;
      try {
        restored = (await Promise.all(tabs.map(async (t) => {
          try {
            const payload = await window.pdfBridge.openDocPath({ path: t.path, page: t.page, deferred: true });
            if (!payload?.ok || !payload.filePath) return null;
            return makeTab({ ...payload,
              rotation: normRot(t.rotation || 0),
              refPage: Math.max(1, Math.floor(+t.refPage || t.page || 1)),
              refPath: t.refPath || '', refName: t.refName || '', refAlign: !!t.refAlign,
            });
          } catch (_) { return null; }
        }))).filter(Boolean);
      } finally {
        sessionRestoring = false;
      }
      // 用户主动打开的文档有优先权，启动恢复的回执可能更晚回来。
      if (startingLoad !== loadSeq || App.tabs.length) { saveSessionNow(); return; }
      App.tabs.push(...restored);
      const opened = restored.length;
      const target = restored.find((tab) => tab.filePath === info.active) || restored.at(-1);
      if (target) loadTab(target);
      renderTabs();
      saveSessionNow();
      const skipped = tabs.length - opened;
      if (opened && skipped) toast('已恢复上次打开的 ' + opened + ' 个标签页；' + skipped + ' 个文件未能打开，已跳过', 5000);
      else if (opened > 1) toast('已恢复上次打开的 ' + opened + ' 个标签页');
    });
  }
  // Windows 路径大小写 / 分隔符都可能不同，但它们是同一个文件
  function sameFilePath(a, b) {
    const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    return !!a && !!b && norm(a) === norm(b);
  }

  /*
   * 文档在磁盘上改名后，把「这份文档」的身份完整迁到新路径（I01）。
   * 只改路径，不重新读盘：内存里的标注、撤销栈与脏状态都要原样保留。
   * 以前只改 state/tab 的路径，annoDoc.path 与 annoRestore.path 还是旧值，
   * saveAnnosNow 会因 path0 !== s.filePath 直接拒绝保存。
   */
  function migrateCurrentDocPath(c) {
    const s = App.state;
    const base = (p) => String(p || '').split(/[\\/]/).pop();
    const oldPath = s.filePath;
    retargetBookmarkQueue(oldPath, c.newPath);
    s.filePath = c.newPath;
    s.fileName = base(c.newPath);
    if (App.els.fileName) App.els.fileName.textContent = s.fileName;

    // 标注恢复凭据里也存着路径：令牌对象保持同一个（避免被误判成切换了文档），只换路径。
    // 旧路径要留在路径历史里——改名那一刻已经发出去、还没落地的请求带的正是旧路径，
    // 主进程要靠它认出「这是同一份文档的请求」（J01）。
    const moveToken = (tok) => {
      if (!tok || !annoSamePath(tok.path, oldPath)) return false;
      tok.path = c.newPath;
      if (tok.paths) tok.paths.add(annoPathKey(c.newPath));
      return true;
    };
    const docMoved = moveToken(annoDoc);
    const tokMoved = moveToken(annoRestore);
    // 会话当前路径同步给主进程（改名流程里已经更新过一次，这里是幂等的保险：
    // 万一登记请求比改名通知晚到，靠它把路径纠正回来）
    if (docMoved || tokMoved) pushAnnoSession({ sid: annoDoc.sid, path: annoDoc.path });

    // sidecar 的显示 / 重试路径换成主进程给的新 hash 文件
    if (s.annoState && c.annoPath) s.annoState.annoPath = c.annoPath;

    // 改名期间可能有一次「按旧路径」的保存回执还没落地（主进程会把它重定向到新文件，
    // 但那条回执本身属于旧路径）。把保存基线作废，让下一次保存把当前内存——包括
    // 改名前 600ms 防抖里还没落盘的笔迹——完整写到新路径。不重新读盘，内存与撤销栈都保留。
    if (annoStateOk() && (s.annoState.status === 'ok' || annoHasUnsaved())) {
      s.annoSavedSig = '__renamed__';
      clearTimeout(App._annoSaveTimer);
      setAnnoSaveState('saving');
      App._annoSaveTimer = setTimeout(saveAnnosNow, 0);
    }
  }

  function applyRenamedPaths(changes) {
    const s = App.state;
    const base = (p) => String(p || '').split(/[\\/]/).pop();
    let touched = false;
    let current = null;
    for (const c of changes) {
      if (!c || !c.oldPath || !c.newPath) continue;
      for (const t of App.tabs) {
        if (sameFilePath(t.filePath, c.oldPath)) {
          t.filePath = c.newPath;
          t.fileName = base(c.newPath);
          touched = true;
        }
        if (sameFilePath(t.refPath, c.oldPath)) {
          t.refPath = c.newPath;
          t.refName = base(c.newPath);
          touched = true;
        }
      }
      // 对照视图里的参考文档也可能是被改名的那一份
      if (sameFilePath(s.refPath, c.oldPath)) {
        s.refPath = c.newPath;
        s.refName = base(c.newPath);
        touched = true;
      }
      if (pendingPageReport && sameFilePath(pendingPageReport.path, c.oldPath)) pendingPageReport.path = c.newPath;
      if (sameFilePath(s.filePath, c.oldPath)) current = c;
    }
    if (current) migrateCurrentDocPath(current);
    if (touched || current) {
      renderTabs();
      saveSessionNow();   // 会话里记的也必须是新路径，否则下次恢复还是旧路径
      toast('文件已按条目信息重命名');
    }
  }

  // v9：库里按条目元数据重命名了附件文件，把打开的标签 / 当前会话的路径跟着换掉。
  // 订阅位置必须是 pdfBridge.lib（preload 就挂在这一层）。以前写成顶层
  // pdfBridge.onFilesRenamed，判断永远为假，整段从未执行：阅读器一直用旧路径，
  // 新笔迹存进旧 hash，重新打开改名后的文件看不到（I01）。
  const libBridge = window.pdfBridge.lib;
  if (libBridge && libBridge.onFilesRenamed) {
    libBridge.onFilesRenamed((info) => {
      const changes = (info && info.changes) || [];
      if (changes.length) applyRenamedPaths(changes);
    });
  }
  // v8：在文献库里改了标注文字/批注，主进程改完真身后通知阅读器重画
  if (window.pdfBridge.onAnnoReload) {
    window.pdfBridge.onAnnoReload((info) => {
      const p = info && info.path;
      if (!p || p !== App.state.filePath) return;
      const s = App.state;
      s.annos = new Map();
      // 富文档不维护 s.rendered（那是 PDF 的懒渲染表），按页数补齐，避免改完后旧图形残留
      const pages = new Set(s.rendered.keys());
      if (s.mode === 'rich') for (let n = 1; n <= s.numPages; n++) pages.add(n);
      for (const n of pages) { try { Anno.renderPage(n); } catch (_) {} }
      startAnnoRestore(p);
      toast('标注已更新');
    });
  }

  // 标签栏：+ 打开新 PDF；点标签切换；点 × 关闭
  const tabNew = $('tab-new');
  if (tabNew) tabNew.addEventListener('click', () => { openViaDialog(); });
  const tabsHost = $('tabs');
  if (tabsHost) tabsHost.addEventListener('click', (e) => {
    const x = e.target.closest('[data-tab-close]');
    if (x) { e.stopPropagation(); closeTab(x.dataset.tabClose); return; }
    const t = e.target.closest('[data-tab-id]');
    if (t) switchTab(t.dataset.tabId);
  });

  // 文献库：暴露打开钩子给覆盖层用；工具栏「库」按钮回到库；启动即显示库
  window.__libOpen = (payload) => openDocument(payload, { newTab: true });
  startReadingTracker();
  if (window.DocSwitch) window.DocSwitch.init();
  if (window.LibraryUI) {
    window.LibraryUI.init();
    // 工具栏「文献库」按钮的点击由 modeswitch.js 统一处理（切模式时先滑高亮块）
    if (window.ModeSwitch) window.ModeSwitch.init();
    // 只有主应用窗口启动即进库；test-pen 等独立测试窗口不自动展开（也没有 lib-* IPC）
    if (window.pdfBridge.isApp) window.LibraryUI.show();
  }
  if (window.pdfBridge.getSettings) {
    window.pdfBridge.getSettings().then((s) => {
      applyTheme(s && s.theme);
      // v34：分屏偏好启动即生效（没有文档时先记着，打开 PDF 再显示）
      if (s && s.splitView) { App.state.split = true; syncSplitPane({ relayout: false }); }
      // 双页独立缩放：记在设置里，下次打开对开还是上次的选择
      if (s && s.spreadPageZoom) { App.state.perPageZoom = true; updateViewModeUI(); }
    }).catch(() => {});
  }
  if (window.pdfBridge.onOpenSettings) {
    window.pdfBridge.onOpenSettings(() => {
      if (window.LibraryUI) {
        window.LibraryUI.show();
        if (window.LibraryUI.openSettings) window.LibraryUI.openSettings();
      }
    });
  }

  E.zoomIn.addEventListener('click', () => setNumericScale(App.state.scale * 1.25));
  E.zoomOut.addEventListener('click', () => setNumericScale(App.state.scale / 1.25));
  // 缩放档位切换同样会改页块像素尺寸：必须带锚点重排，否则「适应宽度 ↔ 150%」之间
  // 一来一回，正在读的那段就被推到视口外了
  E.scale.addEventListener('change', () => { App.state.scaleMode = E.scale.value; relayoutKeepingPosition(); });

  E.prev.addEventListener('click', prevPage);
  E.next.addEventListener('click', nextPage);
  if (E.spread) {
    // 原生 title 提示会在点完之后还挂着，挡住刚变出来的页面。点下去先摘掉，
    // 移开后再挂回来 —— 想再看说明只要把鼠标挪开再回来。
    E.spread.addEventListener('pointerdown', () => {
      if (E.spread.title) { E.spread.dataset.tip = E.spread.title; E.spread.title = ''; }
    });
    E.spread.addEventListener('pointerleave', () => {
      if (E.spread.dataset.tip) { E.spread.title = E.spread.dataset.tip; delete E.spread.dataset.tip; }
    });
    E.spread.addEventListener('click', () => toggleSpread());
  }
  // 页面排列的另外两项：点一下就切过去，选中态由 updateViewModeUI 统一画
  for (const [id, mode] of [['btn-vm-scroll', 'scroll'], ['btn-vm-page', 'page']]) {
    const b = $(id);
    if (!b) continue;
    b.addEventListener('click', () => {
      if (effectiveViewMode() === mode) return;
      App.setViewMode(mode);
      const label = mode === 'scroll' ? '连续滚动：滚动即翻页' : '单页翻页：一次只看一页';
      toast(label, 2000);
    });
  }
  const spreadZoomBtn = $('btn-spread-zoom');
  if (spreadZoomBtn) {
    spreadZoomBtn.addEventListener('click', () => {
      const on = !App.state.perPageZoom;
      App.state.perPageZoom = on;
      if (!on) clearPageZoom();     // 关掉就回到「两页一起缩放」，把各自的倍数归 1
      // 关掉独立缩放会把页级倍数清零 → 页块尺寸变回基准值，同样要锚住阅读位置
      relayoutKeepingPosition();
      updateViewModeUI();
      toast(on ? '双页独立缩放：滚轮只放大鼠标所指的那一页' : '双页同步缩放：两页一起变大变小', 2600);
      try { window.pdfBridge.setSettings && window.pdfBridge.setSettings({ spreadPageZoom: on }); } catch (_) {}
    });
  }
  const toLibBtn = $('btn-to-lib');
  if (toLibBtn) toLibBtn.addEventListener('click', () => { openImportLib(); });
  initImportLib();
  E.pageInput.addEventListener('change', () => scrollToPage(parseInt(E.pageInput.value, 10) || 1, false, true));
  E.save.addEventListener('click', doSave);

  // 侧栏 + 全文搜索
  initSidebar();
  const sbx = $('search-box');
  if (sbx) {
    sbx.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); App.doSearch(sbx.value); }
      else if (e.key === 'Escape') { sbx.value = ''; App.doSearch(''); }
    });
  }
  document.addEventListener('keydown', (e) => {
    // 库覆盖层开着时，Ctrl+F 属于“库内搜索”，别再抢去聚焦阅读器的全文搜索框
    if (window.LibraryUI && window.LibraryUI.isOpen()) return;
    if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); sbx.focus(); sbx.select(); }
  });

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[zy]$/i.test(e.key)) {
      if (e.defaultPrevented || window.LibraryUI?.isOpen() || App.state.mode === 'rich' || e.target?.isContentEditable) return;
      if (e.shiftKey || e.key.toLowerCase() === 'y') Anno.redo();
      else Anno.undo();
      e.preventDefault(); return;
    }
    // 焦点在按钮/链接上时，别抢它的键盘语义：
    // 早先只排除了输入类元素，按钮上按空格会翻页，还顺手 preventDefault 掉按钮的原生激活。
    if (e.target && e.target.closest && e.target.closest('button, a, [role="button"], [contenteditable="true"]')) return;
    if (window.LibraryUI && window.LibraryUI.isOpen()) return; // 库开着时方向键不应在后台翻 PDF
    if (e.defaultPrevented) return;                          // 弹窗/灯箱已经处理过这个键
    // v35：朗读中 H / U 标注当前句（必须在工具快捷键之前拦，否则 H 会切成荧光笔）
    if (speech.status !== 'idle' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const sk = e.key.toLowerCase();
      if (sk === 'h' || sk === 'u') {
        App.annotateSpeechSentence(sk);
        e.preventDefault();
        return;
      }
    }
    if (e.ctrlKey && (e.key === 's' || e.key === 'S')) { doSave(); e.preventDefault(); return; }
    // 命令面板：Ctrl+K（也认 Ctrl+Shift+P，跟编辑器习惯一致）
    if (e.ctrlKey && !e.altKey && ((e.key === 'k' || e.key === 'K') || (e.shiftKey && (e.key === 'p' || e.key === 'P')))) {
      if (cmd.open) closeCmd(); else openCmd();
      e.preventDefault(); return;
    }
    // 阅读标尺：Ctrl+Shift+L 开/关；开着时 Alt+↑/↓ 调横带高度
    if (e.ctrlKey && e.shiftKey && (e.key === 'l' || e.key === 'L')) {
      setRuler(!ruler.on); e.preventDefault(); return;
    }
    if (ruler.on && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      ruler.h = Math.max(18, Math.min(90, ruler.h + (e.key === 'ArrowUp' ? -6 : 6)));
      rulerApply(); e.preventDefault(); return;
    }
    // 重排阅读：Ctrl+Shift+R 开/关（Ctrl+R 单独留给之后的刷新语义，不占）
    if (e.ctrlKey && e.shiftKey && (e.key === 'r' || e.key === 'R')) {
      if (reflow.open) closeReflow(); else openReflow();
      e.preventDefault(); return;
    }
    // v26：菜单栏去掉后，原来挂在菜单上的快捷键改到这里
    if (e.ctrlKey && !e.altKey && !e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === 'o') { openViaDialog(); e.preventDefault(); return; }
      if (k === 'p' && e.shiftKey) { exportCurrentPagePng(); e.preventDefault(); return; }
      if (k === 'p') { App.printCurrent(); e.preventDefault(); return; }   // v9：打印当前文档
      if (k === 'i' && e.shiftKey) { window.pdfBridge.openDevTools && window.pdfBridge.openDevTools(); e.preventDefault(); return; }
      if (k === '[') { App.rotateView(-90); e.preventDefault(); return; }   // v34：逆时针旋转
      if (k === ']') { App.rotateView(90); e.preventDefault(); return; }    // v34：顺时针旋转
      if (k === 'd' && e.shiftKey) {                                        // 双页对开
        toggleSpread();
        e.preventDefault(); return;
      }
    }
    // B：给当前页加 / 删书签（存标注 sidecar，跨启动可用）
    if (!e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'b' || e.key === 'B') && App.state.mode === 'pdf') {
      bookmarkToggle(App.state.currentPage);
      e.preventDefault();
      return;
    }
    // Z：放大模式开关。滚轮在这模式下专职缩放（锚点跟光标），空格+左键拖动平移。
    if (!e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'z' || e.key === 'Z')) {
      setZoomMode(!zoomMode.on);
      e.preventDefault();
      return;
    }
    if ($('selection-translation')?.open) return;
    if (e.key === 'Escape' && importLib.open) { closeImportLib(); e.preventDefault(); return; }
    if (e.key === 'Escape' && cmd.open) { closeCmd(); e.preventDefault(); return; }
    if (e.key === 'Escape' && refi.open) { closeRefImport(); e.preventDefault(); return; }
    if (e.key === 'Escape' && reflow.open) { closeReflow(); e.preventDefault(); return; }
    if (e.key === 'Escape' && zoomMode.on) { setZoomMode(false); e.preventDefault(); return; }
    if (e.key === 'Escape' && !$('overview-picker').hidden) { closeOverview(); e.preventDefault(); return; }
    // Alt+O：Overview。放在 Alt+← 旁边，与 Portal 的入口同一只手够得着
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'o' || e.key === 'O')) {
      openOverview(); e.preventDefault(); return;
    }
    // 工具快捷键：v 看图 / p 画笔 / h 荧光 / l 直线 / r 矩形 / a 箭头 / t 文字 / n 便签 / e 橡皮
    if (!e.ctrlKey && !e.altKey && !e.metaKey && App.state.mode !== 'rich') {
      const tool = TOOL_KEYS[e.key.toLowerCase()];
      if (tool) { Anno.setTool(tool); e.preventDefault(); return; }
      if (e.key === 'Escape') {
        if (window.Lightbox && Lightbox.isOpen()) return;   // 灯箱自己处理 Esc
        if (document.body.classList.contains('focus-mode')) { App.setFocusMode(false); e.preventDefault(); return; }
        Anno.setTool('select');
        e.preventDefault();
        return;
      }
    }
    if (e.key === 'Escape' && App.state.mode === 'rich') {
      if (window.Lightbox && Lightbox.isOpen()) return;
      if (document.body.classList.contains('focus-mode')) { App.setFocusMode(false); e.preventDefault(); }
      return;
    }
    if (e.key === 'F11') { App.setFocusMode(); e.preventDefault(); return; }
    if (e.key === 'F3') { gotoSearchHit(e.shiftKey ? -1 : 1); e.preventDefault(); return; }
    // Alt+←/→：阅读导航历史。必须在下面 ArrowLeft/Right 的翻页分支之前拦截
    //（按住 Alt 时 e.key 仍是 ArrowLeft，不拦就会边后退边翻页）。
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      if (e.key === 'ArrowLeft') navBack(); else navForward();
      e.preventDefault();
      return;
    }
    switch (e.key) {
      case 'ArrowLeft': case 'PageUp': prevPage(); e.preventDefault(); break;
      case 'ArrowRight': case 'PageDown': nextPage(); e.preventDefault(); break;
      case ' ':
        // 放大模式下空格是「手形工具」的修饰键，不能拿去翻页
        if (zoomMode.on) { zoomMode.space = true; e.preventDefault(); break; }
        nextPage(); e.preventDefault();
        break;
      case 'Home': scrollToPage(1, false, true); e.preventDefault(); break;
      case 'End': scrollToPage(App.state.numPages, false, true); e.preventDefault(); break;
      case '+': case '=': if (e.ctrlKey) { setNumericScale(App.state.scale * 1.25); e.preventDefault(); } break;
      case '-': if (e.ctrlKey) { setNumericScale(App.state.scale / 1.25); e.preventDefault(); } break;
      case '0': if (e.ctrlKey) { App.state.scaleMode = 'page-width'; E.scale.value = 'page-width'; relayoutKeepingPosition(); e.preventDefault(); } break;
    }
  });

  // 鼠标侧键（按键 3/4）= 阅读位置后退 / 前进，和浏览器的前进后退一个手感；
  // 库覆盖层开着时不响应，避免在库里误触翻到后台文档。
  document.addEventListener('mouseup', (e) => {
    if (e.button !== 3 && e.button !== 4) return;
    if (window.LibraryUI && window.LibraryUI.isOpen()) return;
    if (!App.state.filePath) return;
    e.preventDefault();
    if (e.button === 3) navBack(); else navForward();
  });

  // Ctrl+滚轮缩放；普通滚轮保持原生连续滚动（不劫持）。
  // 放大模式下不用按 Ctrl，滚轮直接就是缩放，并且锚点跟着光标走。
  // 触控板捏合会连发几十个 wheel 事件；每个事件都走一次 applyLayout（重排 + 重渲染所有页）
  // 会明显卡顿甚至看着闪。所以先把 delta 攒起来，最多每 16ms 应用一次，并用真实 delta 大小。
  // （不用 requestAnimationFrame：窗口隐藏时 rAF 不触发。）
  let zoomAcc = 0;
  let zoomLast = 0;
  let zoomTimer = null;
  let zoomPt = { x: 0, y: 0 };
  const applyZoomAcc = () => {
    zoomLast = Date.now();
    const acc = zoomAcc;
    zoomAcc = 0;
    if (!acc) return;
    const factor = Math.exp(-acc * 0.0016);
    // 双页独立缩放：Ctrl+滚轮也只动鼠标底下这一页（放大模式的 zoomAtPoint 内部同样会分流）
    if (perPageZoomActive() && !zoomMode.on) {
      const el = pageAtPoint(zoomPt.x, zoomPt.y);
      if (el) {
        const n = +el.dataset.page;
        zoomPageAt(n, pageScale(n) * factor, zoomPt.x, zoomPt.y, el);
        return;
      }
    }
    const next = App.state.scale * factor;
    if (zoomMode.on) zoomAtPoint(next, zoomPt.x, zoomPt.y);
    else setNumericScale(next);
  };
  E.viewer.addEventListener('wheel', (e) => {
    const wantZoom = e.ctrlKey || zoomMode.on;
    if (!wantZoom || (!App.state.pdfDoc && App.state.mode !== 'rich')) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? 400 : 1);
    const d = e.deltaY * unit;
    if (!d) return;
    zoomAcc += d;
    zoomPt = { x: e.clientX, y: e.clientY };
    const now = Date.now();
    if (now - zoomLast >= 16) applyZoomAcc();
    else if (!zoomTimer) zoomTimer = setTimeout(() => { zoomTimer = null; applyZoomAcc(); }, 16);
  }, { passive: false });

  document.addEventListener('keyup', (e) => {
    if (e.key !== ' ' || !zoomMode.space) return;
    zoomMode.space = false;
    zoomMode.panning = false;
    document.body.classList.remove('zoom-pan');
  });

  // 放大模式下的平移：空格 + 左键拖动（Acrobat 的手形工具）
  // 捕获阶段拦下，否则左键按下会被文字选择 / 标注层吃掉，拖出来是一片蓝
  E.viewer.addEventListener('mousedown', (e) => {
    if (!zoomMode.on || !zoomMode.space || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    zoomMode.panning = true;
    zoomMode.px = e.clientX;
    zoomMode.py = e.clientY;
    document.body.classList.add('zoom-pan');
  }, true);
  let tableDrag = null;
  const updateTableDrag = (x, y) => {
    if (!tableDrag) return;
    if (!tableDrag.moved && Math.hypot(x - tableDrag.x, y - tableDrag.y) < 4) return;
    tableDrag.moved = true;
    const page = document.elementFromPoint(x, y)?.closest('#pages .page');
    const end = pdfTableCaret(page, x, y, true);
    if (!end || !tableDrag.start.node.isConnected) return;
    const { node, offset } = tableDrag.start;
    window.getSelection().setBaseAndExtent(node, offset, end.node, end.offset);
  };
  let tableDragFrame = 0;
  function drawTableDrag() {
    tableDragFrame = 0;
    if (!tableDrag?.cursor) return;
    const { x, y } = tableDrag.cursor;
    const bounds = E.viewer.getBoundingClientRect();
    const prev = E.viewer.scrollTop;
    const edge = 20;
    if (x >= bounds.left && x <= bounds.right) {
      if (y < bounds.top + edge) E.viewer.scrollTop -= Math.min(24, (bounds.top + edge - y) * 0.4);
      if (y > bounds.bottom - edge) E.viewer.scrollTop += Math.min(24, (y - bounds.bottom + edge) * 0.4);
    }
    updateTableDrag(x, Math.min(bounds.bottom - 2, Math.max(bounds.top + 2, y)));
    if (E.viewer.scrollTop !== prev) tableDragFrame = requestAnimationFrame(drawTableDrag);
  }
  function stopTableDrag() {
    tableDrag = null;
    cancelAnimationFrame(tableDragFrame);
    tableDragFrame = 0;
  }
  window.addEventListener('mousemove', (e) => {
    if (!tableDrag) return;
    tableDrag.cursor = { x: e.clientX, y: e.clientY };
    if (!tableDragFrame) tableDragFrame = requestAnimationFrame(drawTableDrag);
  }, true);
  window.addEventListener('mouseup', (e) => {
    if (e.button !== 0) return;
    updateTableDrag(e.clientX, e.clientY);
    stopTableDrag();
  }, true);
  window.addEventListener('blur', stopTableDrag);

  // 文本层背景（没落在任何 span 上）按下：不许浏览器自己起选区。
  // 那一块没有任何文字，Chromium 会把选区锚点丢到文档开头，鼠标一动就从第一行
  // 一路选到光标处——用户看到的就是「圈不住，只选中前半部分」。
  E.viewer.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (zoomMode.on && zoomMode.space) return;
    if (window.Anno && Anno.state && Anno.state.tool !== 'select') return;
    if (App.state.mode === 'rich') return;
    const t = e.target;
    const layer = t?.closest?.('.textlayer');
    if (!layer) return;
    if (layer.classList.contains('has-text-spacers') && e.detail === 1 && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const start = pdfTableCaret(layer.closest('.page'), e.clientX, e.clientY, false);
      if (start) tableDrag = { start, x: e.clientX, y: e.clientY, moved: false };
      else if (t !== layer) return;
    } else if (t !== layer) return;
    e.preventDefault();
    try { window.getSelection().removeAllRanges(); } catch (_) {}
  }, true);

  window.addEventListener('mousemove', (e) => {
    if (!zoomMode.panning) return;
    const v = App.els.viewer;
    if (v) {
      v.scrollLeft -= (e.clientX - zoomMode.px);
      v.scrollTop -= (e.clientY - zoomMode.py);
    }
    zoomMode.px = e.clientX;
    zoomMode.py = e.clientY;
  }, true);
  window.addEventListener('mouseup', () => {
    if (!zoomMode.panning) return;
    zoomMode.panning = false;
    document.body.classList.remove('zoom-pan');
  }, true);

  // 看图模式：点页面里的图片 → 灯箱放大看原图
  E.pages.addEventListener('click', (e) => {
    if (!document.body.classList.contains('tool-image')) return;
    const pageEl = e.target.closest && e.target.closest('.page');
    if (!pageEl) return;
    e.preventDefault();
    e.stopPropagation();
    openImageLightbox(pageEl, e.clientX, e.clientY);
  });

  // 智能跳转：普通单击点到引用标记 / 参考文献条目时互跳（Sioyek Smart Jump 的做法）。
  // 只在默认选择工具下生效；拖选、双击、带修饰键、画图工具、看图模式都不触发。
  E.pages.addEventListener('click', (e) => {
    if (e.button !== 0 || e.detail > 1) return;
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    if (document.body.classList.contains('tool-image') || document.body.classList.contains('zoom-pan')) return;
    if (window.Anno && Anno.state && Anno.state.tool !== 'select') return;
    if (String(window.getSelection && getSelection())) return;   // 拖选后残留选区不触发
    if (!App.state || App.state.mode !== 'pdf' || !App.state.pdfDoc) return;
    const t = e.target;
    if (t && t.closest && t.closest('.anno, .anno-base, .sj-layer, .hl-layer, .speech-layer')) return;
    const pageEl = t.closest && t.closest('#pages .page');
    if (!pageEl) return;
    Promise.resolve(App._smartJumpAt(e.clientX, e.clientY)).catch(() => {});
  });

  // 页面右键菜单：把不常用的操作收在这里，工具栏就不用越堆越多
  E.pages.addEventListener('contextmenu', (e) => {
    const pageEl = e.target.closest && e.target.closest('.page');
    if (!pageEl) return;
    e.preventDefault();
    const n = +pageEl.dataset.page;
    const selection = window.getSelection();
    const selected = selection?.rangeCount && E.pages.contains(selection.getRangeAt(0).commonAncestorContainer)
      ? selection.toString().trim() : '';
    openCtxMenu(e.clientX, e.clientY, [
      ...(selected ? [{ label: '复制选中文字', run: () => copyPlainText(selected) }] : []),
      { label: '复制第 ' + n + ' 页文字', run: () => copyPageText(n) },
      ...(window.pdfBridge.supportsPdfOcr && !App.state.ocrPages?.has(n) ? [{
        label: App.state.textCache.get(n)?.some((item) => item?.str?.trim()) ? '补识别页面图片文字' : '识别此页文字',
        run: () => recognizePdfPage(n),
      }] : []),
      { label: '导出第 ' + n + ' 页为图片', run: () => exportCurrentPagePng(n) },
      '-',
      { label: '放大看这一块', run: () => openRegionLightbox(pageEl, e.clientX, e.clientY) },
      { label: '复制页码', run: () => { window.pdfBridge.copyText(String(n)); toast('已复制页码 ' + n); } },
      '-',
      // 页面布局不再有下拉菜单，这几个低频动作在右键菜单里也有一个看得见的入口
      { label: '向左旋转 90°', run: () => App.rotateView(-90) },
      { label: '向右旋转 90°', run: () => App.rotateView(90) },
      { label: '重排阅读', run: () => openReflow() },
      { label: (ruler.on ? '关闭阅读标尺' : '打开阅读标尺'), run: () => setRuler(!ruler.on) },
      { label: '分屏参考视图', run: () => { const b = $('btn-split'); if (b) b.click(); } },
      '-',
      { label: '这条引用的出处：自己挑一篇…', run: () => {
        // 优先用上一次 Smart Jump / Portal 拿到的参考文献条目文本；没有就用选中的文字，
        // 再没有就让弹窗空着 —— 下面那份「库里所有 PDF」本来就够手挑。
        const sel = String((window.getSelection && window.getSelection()) || '').trim();
        openOverview(overviewPending() || sel);
      } },
      '-',
      {
        label: App.state.viewMode === 'spread' ? '改回连续滚动' : '改成双页对开',
        run: () => { toggleSpread(); },
      },
      {
        label: App.state.viewMode === 'page' ? '改成连续滚动' : '改成单页翻页',
        run: () => {
          const m = App.setViewMode(App.state.viewMode === 'page' ? 'scroll' : 'page');
          toast(m === 'page' ? '已切换到单页翻页' : '已切换到连续滚动');
        },
      },
      '-',
      // v26：原来在「视图」菜单里，现在右键也能进（快捷键 F11 仍然有效）
      { label: '专注阅读模式', run: () => { App.setFocusMode(true); } },
    ]);
  });
  document.addEventListener('click', closeCtxMenu);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCtxMenu(); });
  window.addEventListener('blur', closeCtxMenu);

  // 富文档右键：复制/摘录/搜索选中文字；页面图片仍是普通内容
  const docView = $('doc-view');
  if (docView) docView.addEventListener('contextmenu', (e) => {
    const pageEl = e.target.closest && e.target.closest('.doc-page');
    if (!pageEl) return;
    e.preventDefault();
    const n = +pageEl.dataset.page || App.state.currentPage;
    const sel = window.getSelection();
    const selected = sel && !sel.isCollapsed ? String(sel).trim() : '';
    const items = [];
    if (selected) {
      items.push({ label: '复制选中文字', run: () => copyPlainText(selected) });
      items.push({ label: '摘录选中文字', run: () => App.quoteSelection(selected, n) });
      items.push({ label: '搜索选中文字', run: () => { const box = $('search-box'); if (box) { box.value = selected.slice(0, 80); App.doSearch(box.value); } } });
      items.push('-');
    }
    items.push({ label: '复制第 ' + n + ' 页文字', run: () => copyPageText(n) });
    items.push({ label: '复制页码', run: () => { window.pdfBridge.copyText(String(n)); toast('已复制页码 ' + n); } });
    items.push('-');
    items.push({
      label: App.state.viewMode === 'page' ? '改成连续滚动' : '改成单页翻页',
      run: () => {
        const m = App.setViewMode(App.state.viewMode === 'page' ? 'scroll' : 'page');
        toast(m === 'page' ? '已切换到单页翻页' : '已切换到连续滚动');
      },
    });
    items.push({ label: '专注阅读模式', run: () => { App.setFocusMode(true); } });
    const originalPath = App.state.filePath;
    if (App.canOpenOriginalOffice(originalPath)) {
      items.push({ label: '用系统应用打开原文件', run: () => App.openOriginalOffice(originalPath) });
    }
    openCtxMenu(e.clientX, e.clientY, items);
  });

  // 阅读区尺寸变化统一入口（窗口最大化 / 还原 / 拖边框 / 侧栏开合 / 分屏对照 / 专注模式）。
  // 早先只听 window.resize：一是要等 120ms 才重排，中间那段时间页面停在旧尺寸上；
  // 二是侧栏、分屏这些「不经过窗口 resize」的宽度变化完全不走这条路，
  // 宽度变了却没人重排 —— 等下次重排时一次性跳过去。用 ResizeObserver 盯住 viewer 本身，
  // 上面这些路径就都收敛到一个地方了。
  let viewportTimer = null;
  let viewportBusy = false;
  let lastVW = 0, lastVH = 0;
  let relayoutStamp = 0;
  let pendingViewportAnchor = null;
  let viewportRecheck = null;
  let viewportChase = 0;   // 「补一次」的次数上限：防滚动条引起的自激来回
  function queueViewportRelayout() {
    clearTimeout(viewportTimer);
    viewportTimer = setTimeout(() => {
      if (!hasDoc(App.state)) return;
      relayoutStamp = Date.now();
      const anchor = pendingViewportAnchor;
      pendingViewportAnchor = null;
      viewportBusy = true;   // 重排会短暂改变滚动条，别让自己的观察器再触发一轮
      try { relayoutKeepingPosition(anchor); } finally { viewportBusy = false; }
      // 记下「重排之后」的真实尺寸：滚动条进出带来的那点宽度变化已经被这次重排吃掉了，
      // 观察器再报同样的尺寸时就不该再排一次。
      lastVW = App.els.viewer.clientWidth;
      lastVH = App.els.viewer.clientHeight;
      if (App.state.split) refRender();
    }, 70);
  }
  if (App.els.viewer && window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      if (viewportBusy) return;
      // 「适应页面」下页面变高会带出竖向滚动条、变矮又收回去 —— 滚动条本身也算宽度变化，
      // 于是重排 → 宽度变 → 再重排，可以自己追自己转个不停。上一步重排刚过去就跳过。
      if (Date.now() - relayoutStamp < 200) {
        // 但不能直接丢掉：万一是真的窗口变化（拖动窗口时很常见），跳过就会停在旧缩放上。
        // 静默期过后补一次复核，最多补两次，防止真正的震荡把这里变成死循环。
        if (!viewportRecheck && viewportChase < 2) {
          viewportRecheck = setTimeout(() => {
            viewportRecheck = null;
            viewportChase++;
            const w = App.els.viewer.clientWidth, h = App.els.viewer.clientHeight;
            if (w === lastVW && h === lastVH) return;   // 确认是自己转的，收手
            pendingViewportAnchor = hasDoc(App.state) ? captureScrollAnchor(layoutViewerH) : null;
            queueViewportRelayout();
          }, 220);
        }
        return;
      }
      const w = App.els.viewer.clientWidth, h = App.els.viewer.clientHeight;
      if (w === lastVW && h === lastVH) return;
      // 先把锚定下来（页面此刻还是旧尺寸、视口高度按上一次布局时的），再去排重排
      pendingViewportAnchor = hasDoc(App.state) ? captureScrollAnchor(layoutViewerH) : null;
      lastVW = w; lastVH = h;
      viewportChase = 0;     // 真正的外部尺寸变化：重新给「补一次」的额度
      queueViewportRelayout();
    });
    ro.observe(App.els.viewer);
    App._viewerRO = ro;
  }
  // 兜底（拿不到 ResizeObserver 时仍按窗口变化走）+ 参考页按新宽度重绘
  window.addEventListener('resize', () => {
    if (!window.ResizeObserver) queueViewportRelayout();
    else if (App.state.split) { clearTimeout(viewportTimer); viewportTimer = setTimeout(() => { if (App.state.split) refRender(); }, 120); }
  });

  // 拖拽打开
  document.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); });
  document.addEventListener('drop', async (e) => {
    e.preventDefault(); e.stopPropagation();
    // 库覆盖层开着时，拖放由库处理（导入条目），这里不要再顺手把文件打开
    if (window.LibraryUI && window.LibraryUI.isOpen()) return;
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    const supported = /\.(pdf|docx?|rtf|odt|pptx?|odp|xlsx?|ods|csv|md|markdown|html?|epub|txt|log|json|xml|ya?ml|ini|toml|cfg|conf|properties|jsx?|tsx?|css|scss|less|py|java|c|h|cpp|hpp|cs|go|rs|rb|php|sh|bat|ps1|sql|tex|swift|kt|srt|vtt|png|jpe?g|gif|webp|bmp|svg|avif)$/i;
    if (!supported.test(file.name) && file.type !== 'application/pdf') {
      setStatus('暂不支持这个文件格式：' + file.name);
      return;
    }
    // 取真实路径：拖拽进来的文件也要能进「最近打开」并恢复页码。
    // 拿不到路径（例如非本地来源）时静默降级为「仅本次阅读」，不影响打开。
    let realPath = '';
    try { if (window.pdfBridge.pathForFile) realPath = window.pdfBridge.pathForFile(file) || ''; } catch (_) {}
    const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
    if (!isPdf) {
      // 非 PDF 必须由主进程转换；拿不到磁盘路径就没法读，给明确提示
      if (!realPath) { setStatus('这个文件没有本地路径，无法转换：' + file.name); return; }
      const r = await window.pdfBridge.openPath(realPath);
      if (!r || !r.ok) setStatus('打开失败：' + ((r && r.error) || file.name));
      return;
    }
    let startPage = 1;
    if (realPath && window.pdfBridge.noteRecent) {
      try { const r = await window.pdfBridge.noteRecent(realPath); if (r && r.page) startPage = r.page; } catch (_) {}
    }
    const buf = await file.arrayBuffer();
    openDocument({ ok: true, kind: 'pdf', data: new Uint8Array(buf), fileName: file.name, filePath: realPath, startPage }, { newTab: true });
  });

  // 命令面板
  if ($('cmd-input')) {
    $('cmd-input').addEventListener('input', () => { cmd.idx = 0; cmdRender(); });
    $('cmd-input').addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { cmd.idx++; cmdRender(); e.preventDefault(); return; }
      if (e.key === 'ArrowUp') { cmd.idx--; cmdRender(); e.preventDefault(); return; }
      if (e.key === 'Enter') { cmdRun(cmd.idx); e.preventDefault(); return; }
      if (e.key === 'Escape') { closeCmd(); e.preventDefault(); }
    });
  }
  if ($('cmd-list')) {
    $('cmd-list').addEventListener('click', (e) => {
      const row = e.target.closest('[data-cmd-i]');
      if (row) cmdRun(Number(row.dataset.cmdI));
    });
  }
  if ($('cmd-modal')) {
    $('cmd-modal').addEventListener('click', (e) => { if (e.target === $('cmd-modal')) closeCmd(); });
  }

  if ($('btn-archive')) $('btn-archive').addEventListener('click', () => { doExportArchive(); });

  portalLoadPref();
  // 阅读标尺
  rulerInit();
  // 参考文献表批量入库
  refiInit();

  // 重排阅读
  if ($('btn-reflow')) $('btn-reflow').addEventListener('click', () => { openReflow(); });
  if ($('reflow-close')) $('reflow-close').addEventListener('click', () => closeReflow());
  if ($('reflow-size')) $('reflow-size').addEventListener('input', (e) => {
    reflow.size = Number(e.target.value) || 17; reflowApplyStyle(); reflowSavePrefs();
  });
  if ($('reflow-width')) $('reflow-width').addEventListener('input', (e) => {
    reflow.width = Number(e.target.value) || 660; reflowApplyStyle(); reflowSavePrefs();
  });
  $('reflow-pages').addEventListener('click', (e) => {
    const button = e.target.closest('.rf-translate');
    if (button) translateReflowPage(button);
  });
  if ($('reflow-pages')) $('reflow-pages').addEventListener('dblclick', (e) => {
    if (e.target.closest('.rf-page-tools, .rf-translation')) return;
    const sec = e.target.closest('.rf-page');
    if (sec) reflowJumpTo(Number(sec.dataset.page));
  });

  Anno.init();
  if (window.SelectionUI) window.SelectionUI.init();
  if (window.pdfBridge.onToggleFocusMode) window.pdfBridge.onToggleFocusMode(() => App.setFocusMode());
  if (window.pdfBridge.onExportPagePng) window.pdfBridge.onExportPagePng(() => exportCurrentPagePng());
  initHintBar();
}

// ---------- 命令面板（v36） ----------
// 一个输入框 + 一张命令表：不用记快捷键也能用全功能，记得住的仍然用快捷键。
// 命令表是现算的（每次打开时重建）：里面有几条依赖当前文档状态（有没有打开 PDF、
// 在不在朗读），写死一份静态表会点出「无文档时导出」这种空操作。
const cmd = { open: false, items: [], shown: [], idx: 0 };

function cmdCommands() {
  const s = App.state;
  const hasPdf = !!s.pdfDoc && s.mode === 'pdf';
  const list = [
    { id: 'open', label: '打开文档…', keys: 'Ctrl+O', group: '文件', run: () => { if ($('btn-open')) $('btn-open').click(); } },
    { id: 'library', label: '打开文献库', keys: '', group: '文件', run: () => { if ($('btn-library')) $('btn-library').click(); } },
    { id: 'office-original', label: '用系统应用打开原文件', keys: '', group: '文件',
      run: () => App.openOriginalOffice(s.filePath), need: App.canOpenOriginalOffice(s.filePath) },
    { id: 'print', label: '打印当前文档', keys: 'Ctrl+P', group: '文件', run: () => App.printCurrent(), need: hasPdf },
    { id: 'save', label: '导出标注副本（PDF）', keys: '', group: '文件', run: () => { doSave(); }, need: hasPdf },
    { id: 'png', label: '导出当前页为图片', keys: 'Ctrl+Shift+P', group: '文件', run: () => { if (typeof exportCurrentPagePng === 'function') exportCurrentPagePng(); }, need: hasPdf },
    { id: 'archive', label: '导出批注归档（zip：文档 + 标注 + 清单）', keys: '', group: '文件', run: () => { doExportArchive(); }, need: hasPdf },
    // 只在标注文件真的坏掉时出现：主进程会先把原文件另存为 *.broken-<时间戳>.json，再写新的
    { id: 'rebuild-anno', label: '重建标注文件（损坏时用；原文件另存一份）', keys: '', group: '文件', run: () => { App.rebuildAnnosFile(); }, need: hasPdf && !!annoBrokenReason() },
    // 老标注的稳定 ID 迁移没走完（磁盘恢复可写之后）：只补迁移，绝不用内存覆盖文件
    { id: 'retry-anno-migrate', label: '重试标注 ID 迁移（标签关联没迁完时用）', keys: '', group: '文件',
      run: () => { App.retryAnnoMigration(); }, need: hasPdf && App.annoNeedsMigration && App.annoNeedsMigration() },
    { id: 'importlib', label: '导入文献库…（当前文档 / 本文的参考文献表）', keys: '', group: '文献库', run: () => { openImportLib(); } },
    { id: 'refimport', label: '参考文献表批量入库…', keys: '', group: '文献库', run: () => { openRefImport(); }, need: hasPdf },
    { id: 'tolib', label: '把当前文档存入文献库', keys: '', group: '文献库', run: () => { saveCurrentToLibrary(); }, need: !!s.filePath && !s.itemKey },

    { id: 'search', label: '文档内搜索', keys: 'Ctrl+F', group: '浏览', run: () => { const b = $('search-box'); if (b) { b.focus(); b.select(); } } },
    { id: 'goto', label: '跳到指定页…', keys: '', group: '浏览', run: () => {
      const n = window.prompt('跳到第几页？（共 ' + (s.numPages || 0) + ' 页）', String(s.currentPage || 1));
      if (n == null) return;
      const page = parseInt(n, 10);
      if (!page || page < 1 || page > (s.numPages || 1)) { toast('页码超出范围'); return; }
      scrollToPage(page, false, true);
    }, need: hasPdf },
    { id: 'prev', label: '上一页', keys: 'PgUp', group: '浏览', run: () => { if ($('btn-prev')) $('btn-prev').click(); }, need: hasPdf },
    { id: 'next', label: '下一页', keys: 'PgDn', group: '浏览', run: () => { if ($('btn-next')) $('btn-next').click(); }, need: hasPdf },
    { id: 'scroll', label: '视图：连续滚动', keys: '', group: '浏览', run: () => { App.setViewMode('scroll'); } },
    { id: 'page', label: '视图：单页翻页', keys: '', group: '浏览', run: () => { App.setViewMode('page'); } },
    { id: 'spread', label: '视图：双页对开（开 / 关）', keys: 'Ctrl+Shift+D', group: '浏览', run: () => { toggleSpread(); } },
    { id: 'spreadzoom', label: '双页独立缩放（只放大鼠标所指的一页）', keys: '', group: '浏览', run: () => { const b = $('btn-spread-zoom'); if (b && !b.hidden) b.click(); else toast('先切到双页对开'); } },
    { id: 'sidebar', label: '侧栏（目录 / 缩略图 / 批注）', keys: '', group: '浏览', run: () => { if ($('btn-sidebar')) $('btn-sidebar').click(); } },
    { id: 'zoomin', label: '放大', keys: 'Ctrl+=', group: '浏览', run: () => { if ($('btn-zoom-in')) $('btn-zoom-in').click(); } },
    { id: 'zoomout', label: '缩小', keys: 'Ctrl+-', group: '浏览', run: () => { if ($('btn-zoom-out')) $('btn-zoom-out').click(); } },
    { id: 'rotl', label: '逆时针旋转 90°', keys: 'Ctrl+[', group: '浏览', run: () => App.rotateView(-90), need: hasPdf },
    { id: 'rotr', label: '顺时针旋转 90°', keys: 'Ctrl+]', group: '浏览', run: () => App.rotateView(90), need: hasPdf },

    { id: 'reflow', label: '重排阅读（可调字号栏宽）', keys: 'Ctrl+Shift+R', group: '阅读', run: () => { openReflow(); }, need: hasPdf },
    { id: 'ruler', label: (ruler.on ? '关闭阅读标尺' : '打开阅读标尺'), keys: 'Ctrl+Shift+L', group: '阅读', run: () => { setRuler(!ruler.on); } },
    { id: 'focus', label: '专注阅读模式', keys: 'F11', group: '阅读', run: () => App.setFocusMode() },
    { id: 'speak', label: '朗读当前页', keys: '', group: '阅读', run: () => App.speakToggle(), need: hasPdf },
    { id: 'speakstop', label: '停止朗读', keys: '', group: '阅读', run: () => App.speakStop(), need: hasPdf },
    { id: 'split', label: '分屏参考视图', keys: '', group: '阅读', run: () => { if ($('btn-split')) $('btn-split').click(); }, need: hasPdf },
    { id: 'overview', label: '候选出处：手动挑一篇（Overview）', keys: 'Alt+O', group: '阅读', run: () => { openOverview(); } },
    { id: 'portal', label: (portalEnabled() ? '关闭引用跟随（Portal）' : '打开引用跟随（Portal）'), keys: '', group: '阅读', run: () => {
      portal.off = portalEnabled();
      if (window.pdfBridge && window.pdfBridge.setSettings) window.pdfBridge.setSettings({ portal: !portal.off });
      toast(portal.off ? '引用跟随已关闭' : '引用跟随已打开');
    } },

    { id: 'tool-select', label: '工具：选择 / 浏览', keys: 'Esc', group: '标注', run: () => Anno.setTool('select'), need: hasPdf },
    { id: 'tool-pen', label: '工具：画笔', keys: 'P', group: '标注', run: () => Anno.setTool('pen'), need: hasPdf },
    { id: 'tool-hl', label: '工具：荧光笔', keys: 'H', group: '标注', run: () => Anno.setTool('highlight'), need: hasPdf },
    { id: 'tool-text', label: '工具：文字', keys: 'T', group: '标注', run: () => Anno.setTool('text'), need: hasPdf },
    { id: 'tool-note', label: '工具：便签', keys: 'N', group: '标注', run: () => Anno.setTool('note'), need: hasPdf },
    { id: 'tool-ellipse', label: '工具：圆 / 椭圆', keys: 'O', group: '标注', run: () => Anno.setTool('ellipse'), need: hasPdf },
    { id: 'tool-triangle', label: '工具：三角形', keys: 'D', group: '标注', run: () => Anno.setTool('triangle'), need: hasPdf },
    { id: 'tool-smart', label: '工具：一笔成型（手绘自动变标准图形）', keys: 'S', group: '标注', run: () => Anno.setTool('smart'), need: hasPdf },
    { id: 'undo', label: '撤销', keys: 'Ctrl+Z', group: '标注', run: () => Anno.undo(), need: hasPdf },
    { id: 'redo', label: '重做', keys: 'Ctrl+Y', group: '标注', run: () => Anno.redo(), need: hasPdf },
    { id: 'clear', label: '清除本页标注', keys: '', group: '标注', run: () => { if ($('btn-clear-page')) $('btn-clear-page').click(); }, need: hasPdf },
    { id: 'bookmark', label: '本页加 / 删书签', keys: 'B', group: '标注', run: () => { if (typeof bookmarkToggle === 'function') bookmarkToggle(App.state.currentPage); }, need: hasPdf },

    { id: 'theme', label: '切换深色 / 浅色', keys: '', group: '外观', run: () => {
      const dark = document.body.classList.contains('theme-dark');
      const next = dark ? 'light' : 'dark';
      applyTheme(next);
      if (window.pdfBridge && window.pdfBridge.setSettings) window.pdfBridge.setSettings({ theme: next });
      toast('已切换到' + (next === 'dark' ? '深色' : '浅色') + '主题');
    } },

    // 帮助：说明写在 src/help-content.js；这里只留最常用的三个入口，
    // 具体某条功能可以在指南里搜（Help 打开后输入框自动聚焦）。
    { id: 'help', label: '使用指南（所有功能怎么用）', keys: 'F1', group: '帮助', run: () => { if (window.Help) window.Help.open(); } },
    { id: 'help-keys', label: '快捷键速查', keys: '', group: '帮助', run: () => { if (window.Help) window.Help.open('shortcuts'); } },
    { id: 'help-trouble', label: '常见问题排查', keys: '', group: '帮助', run: () => { if (window.Help) window.Help.open('trouble'); } },
    { id: 'help-limits', label: '当前版本做不到什么', keys: '', group: '帮助', run: () => { if (window.Help) window.Help.open('limits'); } },
  ];
  return list.filter((c) => c.need !== false);
}

function cmdScore(q, text) {
  const s = String(text || '').toLowerCase();
  const needle = String(q || '').toLowerCase();
  if (!needle) return 1;
  if (s.indexOf(needle) >= 0) return 100 - s.indexOf(needle) * 0.1;
  // 子序列匹配：允许「导副」命中「导出标注副本」，避免拼音/跳字就打不着
  let si = 0, gap = 0, hit = 0;
  for (const ch of needle) {
    const at = s.indexOf(ch, si);
    if (at < 0) return 0;
    gap += at - si;
    si = at + 1;
    hit++;
  }
  return Math.max(1, 40 - gap * 0.6 - (s.length - hit) * 0.05);
}

function cmdRender() {
  const box = $('cmd-list');
  const inp = $('cmd-input');
  if (!box || !inp) return;
  const q = inp.value.trim();
  const scored = cmd.items.map((c) => ({ c, sc: Math.max(cmdScore(q, c.label), cmdScore(q, c.group + ' ' + c.label) * 0.6) }))
    .filter((x) => x.sc > 0)
    .sort((a, b) => b.sc - a.sc);
  cmd.shown = scored.slice(0, 14).map((x) => x.c);
  if (!cmd.shown.length) {
    box.innerHTML = '<div class="cmd-empty">没有匹配的命令。试试「重排」「标尺」「导出」「标注」。</div>';
    return;
  }
  if (cmd.idx >= cmd.shown.length) cmd.idx = 0;
  if (cmd.idx < 0) cmd.idx = cmd.shown.length - 1;
  box.innerHTML = cmd.shown.map((c, i) => (
    '<button class="cmd-row' + (i === cmd.idx ? ' active' : '') + '" data-cmd-i="' + i + '">' +
      '<span class="cmd-group">' + escHtml(c.group || '') + '</span>' +
      '<span class="cmd-label">' + escHtml(c.label) + '</span>' +
      '<span class="cmd-keys">' + escHtml(c.keys || '') + '</span>' +
    '</button>'
  )).join('');
}

function openCmd() {
  if (cmd.open) return;
  const box = $('cmd-modal');
  const inp = $('cmd-input');
  if (!box || !inp) return;
  cmd.open = true;
  cmd.items = cmdCommands();
  cmd.idx = 0;
  inp.value = '';
  box.hidden = false;
  cmdRender();
  setTimeout(() => inp.focus(), 10);
}

function closeCmd() {
  const box = $('cmd-modal');
  if (!box) return;
  cmd.open = false;
  box.hidden = true;
}

function cmdRun(i) {
  const c = cmd.shown[i];
  if (!c) return;
  closeCmd();
  // 先关面板再执行：命令里可能有 prompt / 对话框，面板压在上面会让人以为没反应
  setTimeout(() => {
    try { c.run(); } catch (err) { toast('命令执行失败：' + String((err && err.message) || err)); }
  }, 0);
}

// ---------- 阅读标尺（v36） ----------
// 一条跟随鼠标的半透明横带：看长段落时眼睛有个「轨道」，不容易串到下一行。
// 实现刻意不画在页面 canvas 上（那会跟着缩放、旋转、重绘一起重算），
// 而是 fixed 定位的一条 DOM，坐标用 clientY —— 屏幕坐标，和缩放无关。
const ruler = { on: false, h: 38, el: null, dragging: false };

function rulerEnsure() {
  if (ruler.el) return ruler.el;
  const d = document.createElement('div');
  d.id = 'read-ruler';
  d.hidden = true;
  // 标尺本身挡鼠标会让「点击页面」失效，所以永远 pointer-events:none，
  // 高度调节换成快捷键（Alt+↑/↓）。
  document.body.appendChild(d);
  ruler.el = d;
  return d;
}

function rulerApply() {
  const el = rulerEnsure();
  el.style.height = ruler.h + 'px';
  el.hidden = !ruler.on;
  document.body.classList.toggle('ruler-on', ruler.on);
  const btn = $('btn-ruler');
  if (btn) btn.classList.toggle('active', ruler.on);
}

function rulerMove(clientY) {
  if (!ruler.on) return;
  const el = rulerEnsure();
  // 横带中心略低于指针：指针通常在「正在读的那一行」上，带子压住它和下一行
  const top = clientY - ruler.h * 0.38;
  el.style.transform = 'translateY(' + Math.round(top) + 'px)';
}

function setRuler(on, opts) {
  ruler.on = !!on;
  rulerApply();
  if (!ruler.on) {
    const el = rulerEnsure();
    el.style.transform = 'translateY(-999px)';
  }
  if (!(opts && opts.silent) && window.pdfBridge && window.pdfBridge.setSettings) {
    try { window.pdfBridge.setSettings({ ruler: ruler.on }); } catch (_) {}
  }
}

function rulerInit() {
  if (!document.getElementById('viewer')) return;
  document.addEventListener('mousemove', (e) => {
    if (!ruler.on) return;
    // 只在正文区显示：工具栏、侧栏、弹窗上都不该出现一条横带
    const t = e.target;
    const inside = t && t.closest && t.closest('#viewer, #reflow-body');
    const el = rulerEnsure();
    if (!inside) { el.style.opacity = '0'; return; }
    el.style.opacity = '';
    rulerMove(e.clientY);
  }, { passive: true });
  document.addEventListener('mouseleave', () => {
    if (ruler.el) ruler.el.style.opacity = '0';
  });
  // 窗口滚动时横带要跟着内容走：不重算位置的话它会停在屏幕原处，看起来像「标尺没跟上」
  document.addEventListener('scroll', () => {
    if (ruler.on && ruler.el) ruler.el.style.opacity = '0';
  }, { passive: true, capture: true });

  if ($('btn-ruler')) $('btn-ruler').addEventListener('click', () => {
    setRuler(!ruler.on);
    if (ruler.on) toast('阅读标尺已开：Alt+↑/↓ 调高度');
  });

  // 启动时按设置恢复（设置读不到就当没开，不要因为一个装饰性功能挡住启动）
  try {
    const p = window.pdfBridge && window.pdfBridge.getSettings ? window.pdfBridge.getSettings() : null;
    Promise.resolve(p).then((st) => {
      if (st && st.ruler) { ruler.on = true; rulerApply(); }
    }).catch(() => {});
  } catch (_) {}
}

// ---------- 参考文献表批量入库（v36）的事件绑定 ----------
function refiInit() {
  const btn = $('btn-refimport');
  if (btn) btn.addEventListener('click', () => openRefImport());
  const x = $('refi-x');
  if (x) x.addEventListener('click', closeRefImport);
  const cancel = $('refi-cancel');
  if (cancel) cancel.addEventListener('click', closeRefImport);
  const go = $('refi-go');
  if (go) go.addEventListener('click', () => { refiGo(); });
  const all = $('refi-all');
  if (all) all.addEventListener('click', () => {
    // 「全选」只勾「认得出」的：切错的残句进来只会污染库，用户真要也可以单条勾
    for (const e of refi.entries) if (e.confidence !== 'weak') refi.picked.add(e.no);
    refiRender();
  });
  const none = $('refi-none');
  if (none) none.addEventListener('click', () => { refi.picked.clear(); refiRender(); });
  const list = $('refi-list');
  if (list) {
    // 只绑 change：点行本身也落在 label 上，浏览器会把点击转给 checkbox，不必再绑 click
    list.addEventListener('change', (e) => {
      const cb = e.target.closest && e.target.closest('[data-refi-pick]');
      if (!cb) return;
      const no = Number(cb.getAttribute('data-refi-pick'));
      if (cb.checked) refi.picked.add(no); else refi.picked.delete(no);
      refiRender();
    });
  }
  // 联网补全的进度：只改状态行，不重绘列表（重绘会把用户正在看的滚动位置打回顶部）
  try {
    if (window.pdfBridge && window.pdfBridge.onRefImportProgress) {
      window.pdfBridge.onRefImportProgress((msg) => {
        if (!refi.open || !msg) return;
        refiSetStatus('正在补全题录 ' + msg.done + '/' + msg.total + '：' + (msg.title || ''));
      });
    }
  } catch (_) {}
}

// ---------- 重排阅读（v36） ----------
// 纯文本层的段落实现在 src/reflow.js；这里只做三件事：按页取文本项、拼 DOM、记住字号栏宽。
// 取文本项直接用 state.pdfDoc.getPage，不依赖页面是否已渲染（没滚到的页也能重排）。
const reflow = { open: false, size: 17, width: 660, busy: false, pages: 0, scrollAt: 0, token: 0 };

function reflowLoadPrefs() {
  try {
    const o = JSON.parse(localStorage.getItem('trove.reflow') || '{}');
    if (Number(o.size) >= 13 && Number(o.size) <= 24) reflow.size = Number(o.size);
    if (Number(o.width) >= 420 && Number(o.width) <= 900) reflow.width = Number(o.width);
  } catch (_) {}
}
function reflowSavePrefs() {
  try { localStorage.setItem('trove.reflow', JSON.stringify({ size: reflow.size, width: reflow.width })); } catch (_) {}
}

// 取哪份文档由调用方给死：不能每页都从 App.state.pdfDoc 现取——
// 重排是长任务，中途切文档后全局早已换成新文档，旧任务会按旧页数读新页。
async function reflowPageData(doc, n, ocrItems) {
  const page = await doc.getPage(n);
  const vp = page.getViewport({ scale: 1 });
  const textItems = ocrItems || (await page.getTextContent()).items;
  const items = [];
  for (const item of textItems || []) {
    if (!item || !item.str) continue;
    const tx = window.pdfjsLib.Util.transform(vp.transform, item.transform);
    const fh = Math.hypot(tx[2], tx[3]);
    if (!fh || !isFinite(fh)) continue;
    items.push({ str: item.str, x: tx[4], y: tx[5], w: Math.max(2, item.width || item.str.length * fh * 0.5), fh });
  }
  return { page: n, width: vp.width, items };
}

function reflowBlocksHtml(blocks) {
  const out = [];
  let listOpen = false;
  for (const b of blocks) {
    if (b.type === 'li') {
      if (!listOpen) { out.push('<ul class="rf-list">'); listOpen = true; }
      out.push('<li class="rf-source"><span>' + escHtml(b.text) + '</span></li>');
      continue;
    }
    if (listOpen) { out.push('</ul>'); listOpen = false; }
    const tag = b.type === 'h2' || b.type === 'h3' ? b.type : 'p';
    out.push('<div class="rf-source"><' + tag + '>' + escHtml(b.text) + '</' + tag + '></div>');
  }
  if (listOpen) out.push('</ul>');
  return out.join('');
}

async function translateReflowPage(button) {
  const page = button.closest('.rf-page');
  const status = page.querySelector('.rf-translation-status');
  const existing = page.querySelectorAll('.rf-translation');
  if (existing.length) {
    const hide = !existing[0].hidden;
    existing.forEach((node) => { node.hidden = hide; });
    button.textContent = hide ? '显示译文' : '隐藏译文';
    button.setAttribute('aria-pressed', String(!hide));
    return;
  }

  const blocks = [...page.querySelectorAll('.rf-source')];
  const translations = [];
  const batches = [];
  let size = 0;
  for (const block of blocks) {
    const text = block.firstElementChild.textContent;
    if (!batches.length || batches.at(-1).length === 12 || size + text.length > 12000) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1).push(text);
    size += text.length;
  }

  button.disabled = true;
  status.textContent = '正在翻译本页…';
  try {
    for (const batch of batches) {
      const reply = await window.pdfBridge.translateEnglish(batch);
      if (!page.isConnected) return;
      if (reply.error) throw new Error(reply.error);
      translations.push(...reply.translations);
      status.textContent = '正在翻译 ' + translations.length + ' / ' + blocks.length + ' 段…';
    }
    blocks.forEach((block, index) => {
      const translation = document.createElement('div');
      translation.className = 'rf-translation';
      translation.lang = 'zh-Hans';
      translation.textContent = translations[index];
      block.append(translation);
    });
    status.textContent = '';
    button.textContent = '隐藏译文';
    button.setAttribute('aria-pressed', 'true');
  } catch (error) {
    if (page.isConnected) status.textContent = error.message || '本页翻译失败，请重试。';
  } finally {
    button.disabled = false;
  }
}

function reflowApplyStyle() {
  const body = $('reflow-body');
  const pages = $('reflow-pages');
  if (!body || !pages) return;
  body.style.setProperty('--rf-size', reflow.size + 'px');
  body.style.setProperty('--rf-width', reflow.width + 'px');
  if ($('reflow-size')) $('reflow-size').value = String(reflow.size);
  if ($('reflow-width')) $('reflow-width').value = String(reflow.width);
  if ($('reflow-size-val')) $('reflow-size-val').textContent = String(reflow.size);
  if ($('reflow-width-val')) $('reflow-width-val').textContent = String(reflow.width);
}

// 重排是长任务（最多 400 页），必须绑死「打开时那份文档」：
// 只看 reflow.open 不够——关掉再打开、切到别的 PDF，旧循环都还以为什么都没变，
// 于是按 A 的页数去读 B 的页（B 的第 1 页干脆没人读），标题还挂着 A。
// 凭据 = token（每次打开/关闭都换）+ 文档对象 + 文件路径 + 加载代际，四样全对上才算活着。
function reflowAlive(token, doc, gen, path0) {
  return reflow.open && reflow.token === token &&
    loadSeq === gen && App.state.pdfDoc === doc && App.state.filePath === path0;
}

// 文档切换 / 关闭时调用：作废在跑的循环并收起覆盖层。
// 不动 scrollAt——新文档要按自己的位置重新定位，不该跳回上一篇的滚动位置。
function reflowCancel() {
  reflow.token++;
  reflow.busy = false;
  reflow.open = false;
  const box = $('reflow-view');
  if (box) box.hidden = true;
  if ($('reflow-pages')) $('reflow-pages').innerHTML = '';
}

async function openReflow() {
  const s = App.state;
  if (!s.pdfDoc || s.mode !== 'pdf') {
    toast(s.mode === 'rich' ? '重排阅读只适用于 PDF（当前是转换后的文档）' : '先打开一份 PDF');
    return;
  }
  if (reflow.busy) return;
  // 打开那一刻就把凭据固定下来，之后所有 await 回来都对照它
  const doc0 = s.pdfDoc;
  const path0 = s.filePath;
  const gen0 = loadSeq;
  const token = ++reflow.token;
  const alive = () => reflowAlive(token, doc0, gen0, path0);

  reflowLoadPrefs();
  reflow.open = true;
  reflow.busy = true;
  reflow.scrollAt = window.scrollY || 0;
  const box = $('reflow-view');
  const pagesBox = $('reflow-pages');
  const empty = $('reflow-empty');
  box.hidden = false;
  pagesBox.innerHTML = '';
  empty.hidden = true;
  reflowApplyStyle();
  if ($('reflow-title')) $('reflow-title').textContent = '重排阅读 · ' + (s.fileName || '未命名');
  const note = $('reflow-note');
  const cap = Math.min(s.numPages || 0, 400);
  if (!cap) { note.textContent = '这份文档没有可读页'; reflow.busy = false; return; }

  const collected = [];
  const ocrPages = s.ocrPages;
  try {
    if (s.ocrRestore) await s.ocrRestore;
    for (let n = 1; n <= cap; n++) {
      if (!alive()) return;   // 中途关了 / 换了文档：后面的页不读，也不许再写 DOM
      if (note) note.textContent = '正在读文字 ' + n + ' / ' + cap + '…';
      let data = null;
      try { data = await reflowPageData(doc0, n, ocrPages?.get(n)?.items); } catch (_) { data = null; }
      if (!alive()) return;   // await 期间切走了：这页属于旧文档，丢掉
      if (data && data.items.length) collected.push(data);
      // 每 8 页让出一次主线程，滚动条和关闭按钮才不算卡死
      if (n % 8 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    if (!alive()) return;
    if (note) note.textContent = '正在排版…';
    const doc = Reflow.reflowDoc(collected, {});
    if (!doc.length) {
      empty.hidden = false;
      empty.textContent = '这些页面里没有可提取的文字（可能是扫描件）。Windows 上可右键页面，先识别此页文字。';
    } else {
      pagesBox.innerHTML = doc.map((pg) => (
        '<section class="rf-page" data-page="' + pg.page + '" title="双击回到 PDF 第 ' + pg.page + ' 页">' +
        '<div class="rf-page-tools"><button type="button" class="ld-btn rf-translate" aria-pressed="false" title="将本页英文段落译成简体中文">翻译本页</button>' +
        '<span class="rf-translation-status" role="status"></span></div>' +
        reflowBlocksHtml(pg.blocks) +
        '<div class="rf-pagemark">第 ' + pg.page + ' 页</div>' +
        '</section>'
      )).join('');
    }
    if (note) {
      const blocks = doc.reduce((n, p) => n + p.blocks.length, 0);
      note.textContent = doc.length + ' 页 · ' + blocks + ' 段';
      if (cap < (s.numPages || 0)) note.textContent += '（只重排了前 ' + cap + ' 页）';
    }
  } catch (err) {
    if (alive() && note) note.textContent = '重排出错：' + String((err && err.message) || err);
  } finally {
    // 只有自己仍是当前任务才收尾：否则会把新任务的 busy 抹掉、或把旧文档的页码滚给新文档
    if (alive()) {
      reflow.busy = false;
      reflow.pages = collected.length;
      // 回到打开时所在的页，省得再从第 1 页找
      const cur = String(s.currentPage || 1);
      const hit = pagesBox.querySelector('.rf-page[data-page="' + cur + '"]');
      if (hit && hit.scrollIntoView) hit.scrollIntoView({ block: 'start' });
      else if ($('reflow-body')) $('reflow-body').scrollTop = 0;
    }
  }
}

function closeReflow() {
  const box = $('reflow-view');
  if (!box) return;
  // 关掉同时作废在跑的循环；busy 一并清掉，否则下次打开会被旧任务一直挡着
  reflowCancel();
  try { window.scrollTo(0, reflow.scrollAt || 0); } catch (_) {}
}

function reflowJumpTo(page) {
  const n = Math.max(1, Math.min(App.state.numPages || 1, page | 0));
  closeReflow();
  scrollToPage(n, false, true);
}

// 首次上手提示：只出现一次（记在 settings.json）
function initHintBar() {
  const bar = $('hint-bar');
  if (!bar) return;
  const close = () => {
    bar.hidden = true;
    try { window.pdfBridge.setSettings && window.pdfBridge.setSettings({ hintSeen: true }); } catch (_) {}
  };
  const btn = $('hint-x');
  if (btn) btn.addEventListener('click', close);
  Promise.resolve()
    .then(() => (window.pdfBridge && window.pdfBridge.getSettings ? window.pdfBridge.getSettings() : null))
    .then((st) => {
      if (!st || st.hintSeen) { bar.hidden = true; return; }
      bar.hidden = false;
    })
    .catch(() => { bar.hidden = true; });
}

document.addEventListener('DOMContentLoaded', bind);
