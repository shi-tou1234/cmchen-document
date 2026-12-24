const { app, BrowserWindow, Menu, ipcMain, dialog, shell, clipboard, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { atomicWrite, atomicCreate } = require('./atomic-file');
const { createSidecarStore } = require('./sidecar-store.js');
const resources = require('./data-resources');
const documentTranslation = require('./document-translation');

const settings = require('./settings.js');
const search = require('./search-service.js');
const formats = require('./formats.js');
const RefAttach = require('./refattach.js');
const PdfWrite = require('./pdfwrite.js');
const CloseDlg = require('./closedlg.js');
const metadata = require('./metadata.js');
const fetchpdf = require('./fetchpdf.js');
const pdfmeta = require('./pdfmeta.js');
const doiscan = require('./doiscan.js');
const fingerprint = require('./fingerprint.js');
const identify = require('./identify.js');
const docconvert = require('./docconvert.js');
const documentLoader = require('./document-loader');
const { recognizePng } = require('./windows-ocr');
const Cite = require('./cite.js');
const Csl = require('./csl.js');
const Creators = require('./creators.js');
const query = require('./query.js');
const Review = require('./review.js');
const PdfText = require('./pdftext.js');

let win = null;

// ---------- 改名后的数据目录迁移（PDF Reader → Trove） ----------
// Electron 的 userData 目录名取自 package.json 的 `name` 字段（不是 productName），
// 所以改名前是 %APPDATA%\pdf-reader，改名后是 %APPDATA%\trove。
// 搬家规则：只拷不删、只补缺不覆盖、Singleton* 锁文件不搬；失败就退回老目录继续用。
// 必须在 requestSingleInstanceLock() 之前跑，否则单实例锁会落在两个不同目录，等于允许双开。
//
// 测试/探针模式一律不搬：它们用 --user-data-dir 开临时目录，若把真实的老数据搬进去，
// 测试会读到用户自己的最近打开和页码（曾经因此让打包冒烟稳定打开到第 3 页）。
// 注意别把这里并进下面的 TEST_MODE：test-single-instance 用 PDFREADER_HIDDEN +
// --user-data-dir 但**需要**单实例锁，混淆了会把锁关掉。
const ISOLATED_USER_DATA = !!(process.env.SMOKE_PDF || process.env.PDFREADER_PROBE
  || process.env.PDFREADER_LIBUI || process.env.PDFREADER_TEST || process.env.PDFREADER_HIDDEN
  || process.env.PDFREADER_DATA_DIR || process.argv.some((a) => /^--user-data-dir=/.test(a)));

function runUserDataMigration() {
  if (ISOLATED_USER_DATA) return;
  const appData = app.getPath('appData');
  const newUserData = app.getPath('userData');
  const mig = require('./usermigrate.js').migrateUserData({ appData, newUserData });
  if (mig.migrated) console.log('[migrate] userData', mig.sources.join(' , '), '->', newUserData);
  if (!mig.ok) {
    console.warn('[migrate] 迁移失败，继续使用旧目录：', mig.error);
    for (const name of require('./usermigrate.js').LEGACY_DIR_NAMES) {
      const oldDir = path.join(appData, name);
      if (fs.existsSync(oldDir)) { try { app.setPath('userData', oldDir); } catch (_) {} break; }
    }
  }
}
runUserDataMigration();

// ---------- 单实例锁（v11） ----------
// 探针/冒烟模式跳过：测试经常并发启动多个隔离实例，不能互相顶掉。
const TEST_MODE = !!(process.env.SMOKE_PDF || process.env.PDFREADER_PROBE
  || process.env.PDFREADER_LIBUI || process.env.PDFREADER_TEST);
let hasLock = true;
if (!TEST_MODE) {
  hasLock = app.requestSingleInstanceLock();
  if (!hasLock) {
    app.quit();
  } else {
    app.on('second-instance', (_e, argv) => {
      if (win) {
        // 测试时窗口是隐藏的，不要因为第二个实例把它弹出来
        if (!process.env.PDFREADER_HIDDEN) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
      }
      const p = docArgFrom(argv);
      if (p) openFromPath(p);
    });
  }
}

// ---------- 设置 / 存储位置（v11） ----------
const USER_DATA = app.getPath('userData');
const sessionFile = () => path.join(USER_DATA, 'session.json');
settings.init(USER_DATA);
let appSettings = settings.get();

function currentDataDir() {
  // 测试用 PDFREADER_DATA_DIR 可把索引/备份也钉到临时目录；否则跟随设置。
  return process.env.PDFREADER_DATA_DIR || appSettings.dataDir || USER_DATA;
}

// ---------- 记住窗口状态（尺寸/位置/上次打开目录），无需额外依赖 ----------
const stateFile = path.join(USER_DATA, 'window-state.json');
function loadWindowState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch (_) { return {}; }
}
function saveWindowState(s) {
  try { atomicWrite(stateFile, JSON.stringify(s)); } catch (_) {}
}
// 事件广播：窗口可能还没建立 / 已经销毁，逐个 try 掉，不影响索引本身。
function broadcast(channel, payload) {
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      try { w.webContents.send(channel, payload); } catch (_) {}
    }
  } catch (_) {}
}

let appState = loadWindowState();

// ---------- 本地文献库（JSON 索引，零原生依赖） ----------
const library = require('./library.js');
library.init(currentDataDir());
// 回顾（间隔重复复习）的状态存在 userData/recall.json，跟着标注一起走
const recall = require('./recall.js');
recall.init(USER_DATA);
search.start(currentDataDir());
// 索引服务的事件 → 所有窗口。增量队列每建好一个文件发一次 change，
// 整批跑完再发一次 idle（带 done / failed / skipped / 耗时）。
// 渲染进程据此刷新索引状态、重跑当前搜索——不用轮询，也不会因为「搜完才建好索引」漏结果。
search.on('change', (ev) => broadcast('ft-index-changed', ev));
search.on('idle', (ev) => broadcast('ft-index-idle', ev));

// ---------- 最近打开 + 每文件页码 ----------
const MAX_RECENT = 8;
const recentList = () => (Array.isArray(appState.recent) ? appState.recent : []);
function lastPageFor(filePath) {
  const it = recentList().find((r) => r.path === filePath);
  return it && Number.isFinite(it.page) ? it.page : 0;
}
function rememberRecent(filePath, page) {
  // 记录归并：文件若已是库条目，页码由库统一记（pageForPath 库优先），
  // 不再往「最近打开」里塞一份，避免同一路径两处各存一份页码。
  if (library.findItemByPath(filePath)) return;
  const list = recentList().filter((r) => r.path !== filePath);
  list.unshift({ path: filePath, name: path.basename(filePath), page: Number.isFinite(page) ? page : 0 });
  appState.recent = list.slice(0, MAX_RECENT);
  appState.lastDir = path.dirname(filePath);
  saveWindowState(appState);
}
// 页码来源统一：库条目优先，其次「最近打开」。这样从库里打开、双击、最近列表都恢复到同一页。
function pageForPath(filePath) {
  const li = filePath && library.findItemByPath(filePath);
  if (li && li.page) return li.page;
  return lastPageFor(filePath) || 0;
}

// 只更新已存在条目的页码：翻阅时高频调用，不重排列表、不重建菜单。
// total（总页数）由阅读器一并提供，列表用它算阅读进度百分比。
function recordPage(filePath, page, total) {
  if (!filePath || !Number.isFinite(page)) return;
  const it = recentList().find((r) => r.path === filePath);
  if (it && it.page !== page) { it.page = page; saveWindowState(appState); }
  // 同步到库条目（若该文件属于某个条目）
  const li = library.findItemByPath(filePath);
  if (li && (li.page !== page || (total && li.pageTotal !== total))) library.setPageByKey(li.key, page, total);
}

// 读出字节 + 附上该文件上次的页码，供渲染进程直接落到上次位置
async function readPdfPayload(filePath, extra) {
  try {
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const before = await handle.stat();
      const buf = await handle.readFile();
      const after = await handle.stat();
      const source = before.size === after.size && before.mtimeMs === after.mtimeMs
        ? { size: after.size, mtimeMs: Math.round(after.mtimeMs) } : null;
      return Object.assign({
        ok: true, filePath, fileName: path.basename(filePath),
        startPage: pageForPath(filePath), data: new Uint8Array(buf), source,
      }, extra || {});
    } finally { await handle.close(); }
  } catch (err) {
    return { ok: false, filePath, error: String(err && err.message ? err.message : err) };
  }
}

// 从命令行参数里取文档路径（双击文件 / 右键「打开方式」都会走到这里）
// 支持的不只是 PDF：docx / pptx / xlsx / md / epub 等都能直接双击打开。
function docArgFrom(argvList) {
  for (const a of argvList || []) {
    if (typeof a !== 'string') continue;
    const abs = path.resolve(a);
    if (docconvert.isSupported(abs) && fs.existsSync(abs)) return abs;
  }
  return null;
}

// 兼容旧调用名（v11-v26 的测试/探针里出现过）
const pdfArgFrom = docArgFrom;

// 统一打开入口：PDF 异步读字节，其它格式在线程中转成安全 HTML。
// 返回的 payload 直接经 IPC 结构化克隆到渲染层；转换失败时 ok=false。
async function readDocPayload(filePath, extra) {
  const ext = docconvert.extOf(filePath);
  if (ext === 'pdf') return readPdfPayload(filePath, extra);
  try {
    const doc = await documentLoader.open(filePath, {
      startPage: (extra && extra.startPage) || pageForPath(filePath) || 1,
    });
    if (!doc.ok) return Object.assign({ filePath }, doc);
    return Object.assign({}, doc, extra || {}, {
      startPage: Math.max(1, Math.floor(+((extra && extra.startPage) || doc.startPage || pageForPath(filePath) || 1))),
      // 主进程已经记住的页码优先于文档内部默认值
      fileName: path.basename(filePath),
    });
  } catch (err) {
    return { ok: false, filePath, error: String(err && err.message ? err.message : err) };
  }
}

// 打开条目时顺带把「引用键 / 默认格式引用」交给渲染层，详情面板和阅读器都能直接复制。
function citationInfo(it) {
  if (!it) return {};
  try {
    // 模板来自设置；空串时 Cite 用默认模板（与旧算法等价）
    return { item: it, citekey: Cite.citekey(it, { template: (appSettings && appSettings.citeKeyTemplate) || '' }), citation: Cite.format(it, 'gbt7714') };
  } catch (_) {
    return { item: it, citekey: '', citation: '' };
  }
}

// ---------- 阅读会话（v33：restoreTabs 启用） ----------
// 标签页列表 + 激活项存 <userData>/session.json。渲染层在每次标签变动和关窗前上报，
// 主进程启动时（无命令行文件、设置开启、有会话）把轻量清单推给渲染层，
// 渲染层再逐个按路径取回文档字节打开——恢复不写入「最近打开」，避免搅乱该列表。
const MAX_SESSION_TABS = 20;
function saveSessionInfo(info) {
  try {
    const raw = (info && Array.isArray(info.tabs)) ? info.tabs : [];
    const seen = new Set();
    const tabs = [];
    for (const t of raw) {
      if (!t || typeof t.path !== 'string' || !t.path) continue;
      if (seen.has(t.path)) continue;
      seen.add(t.path);
      tabs.push({
        path: t.path,
        name: String(t.name || path.basename(t.path)).slice(0, 200),
        kind: t.kind === 'rich' ? 'rich' : 'pdf',
        itemKey: String(t.itemKey || '').slice(0, 64),
        page: Math.max(1, Math.min(999999, Math.floor(+t.page) || 1)),
        rotation: [0, 90, 180, 270].includes(+t.rotation) ? +t.rotation : 0,   // v34：视图旋转
        refPage: Math.max(1, Math.min(999999, Math.floor(+t.refPage) || 1)),  // v34：分屏参考页
        // 2026-10-29：对照视图挂的另一篇文献（空 = 用当前文档的另一页）
        refPath: String(t.refPath || '').slice(0, 1024),
        refName: String(t.refName || '').slice(0, 200),
        refAlign: t.refAlign === true,
      });
      if (tabs.length >= MAX_SESSION_TABS) break;
    }
    atomicWrite(sessionFile(), JSON.stringify({ saved: Date.now(), active: String((info && info.active) || ''), tabs }));
    return true;
  } catch (_) { return false; }
}
function readSessionInfo() {
  try {
    const obj = JSON.parse(fs.readFileSync(sessionFile(), 'utf8'));
    const tabs = Array.isArray(obj.tabs) ? obj.tabs : [];
    return {
      saved: Number(obj.saved) || 0,
      active: String(obj.active || ''),
      tabs: tabs.filter((t) => t && typeof t.path === 'string' && t.path).map((t) => ({
        path: t.path, name: String(t.name || ''),
        kind: t.kind === 'rich' ? 'rich' : 'pdf',
        itemKey: String(t.itemKey || ''),
        page: Math.max(1, Math.floor(+t.page) || 1),
        rotation: [0, 90, 180, 270].includes(+t.rotation) ? +t.rotation : 0,
        refPage: Math.max(1, Math.floor(+t.refPage) || 1),
        refPath: String(t.refPath || '').slice(0, 1024),
        refName: String(t.refName || '').slice(0, 200),
        refAlign: t.refAlign === true,
      })).slice(0, MAX_SESSION_TABS),
    };
  } catch (_) { return { saved: 0, active: '', tabs: [] }; }
}
ipcMain.on('session-save', (_e, info) => { saveSessionInfo(info); });
ipcMain.handle('session-get', () => Object.assign({ ok: true }, readSessionInfo()));
// 按路径读文档给恢复用：与库内打开同一条链（含引用信息），但不记「最近打开」
ipcMain.handle('open-doc-path', async (_e, info) => {
  const p = info && info.path;
  if (!p || typeof p !== 'string') return { ok: false, error: '路径为空' };
  const page = Math.max(1, Math.floor(+(info && info.page)) || 1);
  if (info.deferred === true) {
    const ext = docconvert.extOf(p);
    if (!docconvert.isSupported(p) || ext === 'ppt') return { ok: false, error: '文档格式不受支持' };
    try {
      if (!(await fs.promises.stat(p)).isFile()) return { ok: false, error: '路径不是文件' };
    } catch (error) {
      return { ok: false, error: error.message };
    }
    const item = library.findItemByPath(p);
    return { ok: true, deferred: true, filePath: p, fileName: path.basename(p),
      kind: ext === 'pdf' ? 'pdf' : 'rich', startPage: page, itemKey: item?.key || '' };
  }
  const payload = await readDocPayload(p, { startPage: page });
  if (!payload.ok) return payload;
  if (info.alignmentSource && payload.kind !== 'rich') {
    payload.translationAlignment = await require('./translation-alignment')
      .readTranslationAlignment(info.alignmentSource, p, payload.data);
  }
  const libItem = library.findItemByPath(p);
  if (libItem) Object.assign(payload, citationInfo(libItem), { itemKey: libItem.key });
  // 页码以库 / 最近打开里记的为准（随翻页实时更新），会话快照只在没记录时兜底
  payload.startPage = payload.startPage || page;
  return payload;
});

// 窗口可能还没加载完（冷启动带文件参数时一定会），所以未就绪时排队，等 did-finish-load 再投
let pendingOpen = null;
async function openFromPath(filePath) {
  if (!filePath) return null;
  const payload = await readDocPayload(filePath);
  if (!payload.ok) { dialog.showErrorBox('打开失败', payload.error || filePath); return payload; }
  const libItem = library.findItemByPath(filePath);
  if (libItem) Object.assign(payload, citationInfo(libItem), { itemKey: libItem.key });
  rememberRecent(filePath, payload.startPage || 1);
  if (win && win.__loaded) {
    win.webContents.send('pdf-opened', payload);
  } else {
    // 未就绪：交给 createWindow 里注册的 did-finish-load 统一投递，避免两处重复发
    pendingOpen = payload;
  }
  return payload;
}

// 记住的窗口位置可能已经不在任何显示器上（副屏拔掉了、分辨率改了），
// 那样窗口会开在屏幕外，看起来像「双击没反应」。这里校验一次，不在就交给系统居中。
function safeWindowPos(x, y, w, h) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: undefined, y: undefined };
  try {
    const displays = screen.getAllDisplays();
    for (const d of displays) {
      const a = d.workArea || d.bounds;
      // 至少露出一块（40px）算「还在屏幕上」
      if (x < a.x + a.width - 40 && x + w > a.x + 40 && y < a.y + a.height - 40 && y + h > a.y + 40) {
        return { x, y };
      }
    }
  } catch (_) { /* screen 还没就绪就按原样来 */ }
  return { x: undefined, y: undefined };
}

function createWindow(opts = {}) {
  // 默认给宽一点：文献库是表格式布局，1000px 宽会把列挤没
  const w = appState.width || 1180;
  const h = appState.height || 780;
  const pos = safeWindowPos(appState.x, appState.y, w, h);
  // 打开就铺满屏幕：首次启动（还没存过窗口状态）和「上次就是最大化关的」都算。
  // 只有用户自己把窗口拉小、并在那个尺寸下关过窗，才恢复成他定的尺寸。
  const visible = opts.show !== false;
  // 首次启动（没有保存过尺寸）或上次就是在最大化下关闭的 → 直接铺满。
  // 只有「自己拉小过、并以那个尺寸关掉」的窗口才恢复成原尺寸：缺 maximized 字段的
  // 旧状态文件不该被当成「用户要求最大化」，否则每次升级都会盖掉用户设定的窗口大小。
  const startMax = appState.maximized === true || !appState.width;
  win = new BrowserWindow({
    width: w,
    height: h,
    x: pos.x,
    y: pos.y,
    minWidth: 640,
    minHeight: 400,
    title: 'Trove',
    backgroundColor: '#ececec',
    icon: path.join(__dirname, '..', 'assets', 'icon-256.png'),
    // 最大化启动时先不显示，等最大化生效再 show：不然会先闪一下小窗口
    show: visible && !startMax,
    webPreferences: {
      // 安全底线：渲染进程拿不到 Node 能力，本地文件读取全部走 preload/IPC
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      // 给 preload 一个明确标记：这是主应用窗口，而不是 test-pen 等独立测试窗口。
      // 库界面据此决定是否在启动时自动展开，避免测试窗口去调不存在的 lib-* IPC。
      additionalArguments: ['--pdfreader-app'],
    },
  });

  // 最大化要显式调一次再显示：hidden 窗口直接 maximize 在某些 Windows 版本上不生效
  if (visible && startMax) {
    win.maximize();
    win.show();
  }

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // 冷启动带文件参数时，命令行比页面就绪更早，这里统一补投
  win.webContents.on('did-finish-load', () => {
    win.__loaded = true;
    if (pendingOpen) { win.webContents.send('pdf-opened', pendingOpen); pendingOpen = null; return; }
    // v33：会话恢复。只在「没有命令行 / 菜单打开的文件」时进行，避免双开；
    // 冒烟与探针模式不恢复，保持测试路径单一。
    if (process.env.SMOKE_PDF) return;
    try {
      if (!settings.get().restoreTabs) return;
      const sess = readSessionInfo();
      if (sess.tabs.length) win.webContents.send('session-restore', sess);
    } catch (_) {}
  });

  // 冒烟模式：隐藏窗口里自动加载样本 PDF，渲染完成后回报结果并退出。
  // 走与真实打开完全相同的一条路（readPdfPayload + rememberRecent），
  // 这样「记住页码 / 恢复页码」能被第二次启动真正验证，而不是只测个函数。
  if (process.env.SMOKE_PDF) {
    const pdfPath = process.env.SMOKE_PDF;
    win.webContents.once('did-finish-load', async () => {
      const payload = await readPdfPayload(pdfPath, { smoke: !process.env.SMOKE_SHOT });
      if (!win || win.isDestroyed()) return;
      if (!payload.ok) {
        console.error('[smoke] read failed: ' + payload.error);
        app.exit(1);
        return;
      }
      rememberRecent(pdfPath, payload.startPage || 1);
      win.webContents.send('pdf-opened', payload);

      // 截图模式：等渲染稳定后抓一帧写盘，用于离线核对 UI 观感
      if (process.env.SMOKE_SHOT) {
        setTimeout(async () => {
          try {
            // 可选：展开标注工具栏的「更多」下拉，核对其中的工具
            if (process.env.SMOKE_OPEN_DRAW) {
              await win.webContents.executeJavaScript(
                "(function(){var b=document.getElementById('draw-btn');if(b)b.click();return 1;})()");
              await new Promise((r) => setTimeout(r, 120));
            }
            const img = await win.capturePage();
            fs.writeFileSync(process.env.SMOKE_SHOT, img.toPNG());
            console.log('[shot] written ' + process.env.SMOKE_SHOT);
          } catch (e) { console.error('[shot] fail', e); }
          app.exit(0);
        }, 1000);
      }
    });
  }

  win.on('closed', () => { win = null; });
  // 关闭时保存窗口边界与「是否最大化」，下次启动照着来
  win.on('close', (e) => {
    const maxed = win.isMaximized();
    if (!win.isMinimized() && !maxed) {
      const b = win.getBounds();
      Object.assign(appState, { width: b.width, height: b.height, x: b.x, y: b.y });
    }
    appState.maximized = maxed;
    saveWindowState(appState);
    // v1.6d：关窗先让渲染层把没落盘的东西存完（标注 600ms 防抖、笔记 700ms 防抖）。
    // 不拦这一下，用户改完标注立刻点 ✕ 就会丢掉最后那批改动（R-v1.6d-02）。
    if (closeAllowed || !win.webContents) return;
    e.preventDefault();
    // 「关闭当前页面」模式：系统 ✕ / Alt+F4 只关当前标签，保留窗口与其余标签。
    // 具体关哪个、关完是否退回书库由渲染层按界面现状决定；确实没有页面可关时
    // 渲染层会回发 app-close-window 真正关窗。
    if (settings.get().closeBehavior === 'current') {
      try { win.webContents.send('app-request-close'); } catch (_) {}
      return;
    }
    if (closing) return;
    closing = true;
    requestRendererFlush();
  });
}

// 渲染进程通知更新窗口标题（打开/拖拽文件后）
ipcMain.on('set-title', (_e, title) => {
  if (win) win.setTitle(title ? title + ' - Trove' : 'Trove');
});

ipcMain.on('smoke-result', (_e, payload) => {
  console.log('[smoke-result] ' + JSON.stringify(payload));
  app.exit(payload && payload.ok ? 0 : 2);
});

const DOC_DIALOG_FILTERS = [
  { name: '所有支持的文档', extensions: [...docconvert.SUPPORTED_EXTS] },
  { name: 'PDF 文件', extensions: ['pdf'] },
  { name: 'Word 文档', extensions: ['docx', 'doc'] },
  { name: '演示文稿', extensions: ['pptx', 'odp'] },
  { name: '表格', extensions: ['xlsx', 'xls', 'ods', 'csv'] },
  { name: '文本 / Markdown', extensions: ['md', 'markdown', 'txt', 'html', 'htm', 'rtf'] },
  { name: '电子书', extensions: ['epub'] },
  { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif'] },
  { name: '所有文件', extensions: ['*'] },
];

// 弹出文件对话框，读取文档；PDF 回字节，其它格式回转换好的页面。
async function openPdfViaDialog() {
  if (!win) return { ok: false };
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '打开文档',
    filters: DOC_DIALOG_FILTERS,
    properties: ['openFile'],
    defaultPath: appState.lastDir || undefined,
  });
  if (canceled || filePaths.length === 0) return { ok: false };

  const filePath = filePaths[0];
  const payload = await readDocPayload(filePath);
  if (payload.ok) {
    rememberRecent(filePath, payload.startPage || 1);
    appState.lastDir = path.dirname(filePath); saveWindowState(appState);
    if (!win.__loaded) pendingOpen = payload; // 罕见：对话框期间窗口被重载
  } else {
    dialog.showErrorBox('打开失败', payload.error || filePath);
  }
  return payload;
}

ipcMain.handle('open-pdf-dialog', () => openPdfViaDialog());

// 只选文件、不读取内容：库界面的「添加文档」用它，避免把文件先转换一遍再入库。
async function pickDocumentsViaDialog() {
  if (!win) return { ok: false };
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '添加文档',
    filters: DOC_DIALOG_FILTERS,
    properties: ['openFile', 'multiSelections'],
    defaultPath: appState.lastDir || undefined,
  });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  appState.lastDir = path.dirname(filePaths[0]);
  saveWindowState(appState);
  return { ok: true, filePaths };
}
ipcMain.handle('pick-documents', () => pickDocumentsViaDialog());

// 渲染进程上报当前页码（按文件记住，下次打开回到同一位置）
ipcMain.on('set-page', (_e, info) => {
  try { if (info) recordPage(info.path, info.page, info.total); }
  catch (err) { if (win && !win.isDestroyed()) win.webContents.send('save-error', '阅读进度保存失败：' + err.message); }
});

// 拖拽打开的文件也要进「最近打开」；返回该文件上次读到的页码，交给渲染层决定落到哪
ipcMain.handle('note-recent', (_e, info) => {
  if (!info || !info.path) return { page: 1 };
  const page = pageForPath(info.path) || 1;
  rememberRecent(info.path, page);
  return { page };
});

// ---------- 数据目录 / 备份恢复 / 导入导出（v11-v12） ----------
function annoDir() { return path.join(USER_DATA, 'annotations'); }

// 显式重建会把损坏的原文件留在**同一个目录**里备份（`<hash>.broken-<时间戳>.json`）：
// 它是留给用户手动捞回内容的证据，必须留着；但它已经不是任何文档正在用的 sidecar。
// 凡是要枚举「当前活动标注」的地方都得排除它，否则扫描永远读到一份坏文件 → complete=false
// → 回顾不敢清理孤儿卡片、界面一直报「扫描不完整」，用户明明已经修好了却还在报错（R7-02）。
// 命名与识别放在一处：下面两个函数成对出现，改一个必须改另一个。
const ANNO_BACKUP_RE = /\.broken-\d{6,}\.json$/i;
function annoBackupNameFor(annoPath) {
  return String(annoPath || '').replace(/\.json$/i, '') + '.broken-' + Date.now() + '.json';
}
function isActiveAnnoFile(name) {
  const f = String(name || '');
  return /\.json$/i.test(f) && !ANNO_BACKUP_RE.test(f);
}

function readAnnotationBundle(strict = false) {
  const out = [];
  try {
    const dir = annoDir();
    for (const f of fs.readdirSync(dir)) {
      if (!isActiveAnnoFile(f)) continue;
      try {
        let raw = fs.readFileSync(path.join(dir, f), 'utf8');
        if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
        out.push({ name: f, data: JSON.parse(raw) });
      } catch (err) { if (strict) throw err; }
    }
  } catch (err) { if (strict && err.code !== 'ENOENT') throw err; }
  return out;
}

function buildBackupPayload(files = resources.readBundle(currentDataDir())) {
  return {
    app: 'trove',
    format: 1,
    createdAt: new Date().toISOString(),
    settings: settings.get(),
    library: library.exportStore(),
    annotations: readAnnotationBundle(true),
    recall: recall.exportStore(),
    sourceDataDir: currentDataDir(),
    resources: files,
    images: Object.fromEntries(Object.entries(files).filter(([p]) => /^snapshots\/[^/]+\.png$/i.test(p)).map(([p, data]) => [path.basename(p), data])),
    note: '包含笔记图片、网页快照、自定义 CSL 及托管附件；外部引用的文档和全文索引不包含在备份内。',
  };
}

function writeBackupTo(target) {
  const payload = buildBackupPayload();
  atomicWrite(target, JSON.stringify(payload));
  return {
    ok: true, path: target, bytes: fs.statSync(target).size,
    items: payload.library.items.length, collections: payload.library.collections.length,
    annotations: payload.annotations.length,
  };
}

async function backupViaDialog() {
  const base = 'Trove-备份-' + new Date().toISOString().slice(0, 10) + '.json';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '备份文献库', defaultPath: appState.lastBackupDir ? path.join(appState.lastBackupDir, base) : base,
    filters: [{ name: 'Trove 备份', extensions: ['json'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  try {
    appState.lastBackupDir = path.dirname(filePath); saveWindowState(appState);
    return writeBackupTo(filePath);
  } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
}

function writePreRestoreBackup() {
  const backupDir = path.join(currentDataDir(), 'backups');
  const file = path.join(backupDir, 'pre-restore-' + Date.now() + '.json');
  try {
    atomicWrite(file, JSON.stringify(buildBackupPayload()));
    return file;
  } catch (err) {
    if (err.code !== 'BACKUP_TOO_LARGE') throw err;
  }

  const dataDir = currentDataDir();
  const snapshot = buildBackupPayload({});
  fs.mkdirSync(backupDir, { recursive: true });
  const directory = fs.mkdtempSync(path.join(backupDir, 'pre-restore-'));
  const resourceDir = path.join(directory, 'resources');
  fs.mkdirSync(resourceDir);
  for (const name of resources.listFiles(dataDir)) {
    const target = path.join(resourceDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(dataDir, name), target);
  }
  const manifest = path.join(directory, 'backup.json');
  atomicWrite(manifest, JSON.stringify({ ...snapshot, resourceStorage: 'directory' }));
  return manifest;
}

function restoreFromFile(file) {
  let obj;
  try {
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    obj = JSON.parse(raw);
  } catch (err) { return { ok: false, error: '备份文件读取失败：' + (err && err.message ? err.message : err) }; }
  // 兼容改名前的备份（app 标识是 'pdf-reader'），新备份写 'trove'
  if (!obj || (obj.app !== 'trove' && obj.app !== 'pdf-reader') || !obj.library || !Array.isArray(obj.library.items)) {
    return { ok: false, error: '不是本程序生成的备份文件' };
  }
  const tx = new resources.FileTransaction();
  try {
    const pre = writePreRestoreBackup();
    const files = Object.assign({}, obj.resources || {});
    for (const [name, data] of Object.entries(obj.images || {})) {
      if (path.basename(name) !== name || !/\.png$/i.test(name)) throw new Error('备份图片路径不合法');
      if (!Object.hasOwn(files, 'snapshots/' + name)) files['snapshots/' + name] = data;
    }
    const resourceDir = obj.resourceStorage === 'directory' ? path.join(path.dirname(file), 'resources') : null;
    if (resourceDir && !fs.lstatSync(resourceDir).isDirectory()) throw new Error('恢复快照缺少资源目录');
    const map = resources.installResources(tx, currentDataDir(), resourceDir, resourceDir ? null : files);
    const store = resources.remapStore(obj.library, obj.sourceDataDir, currentDataDir(), map);
    // Normalize before publishing so invalid metadata cannot leave a half-restored library.
    const normalized = library.combineStores(store, { items: [] });
    tx.add(library.filePath(), JSON.stringify(normalized));
    let n = 0;
    const restoredNames = new Set();
    for (const entry of obj.annotations || []) {
      if (!entry || !entry.data || !/^[a-f0-9]{8,64}\.json$/i.test(entry.name || '')) throw new Error('备份标注文件不合法');
      const data = JSON.parse(JSON.stringify(entry.data));
      const owner = (obj.library.items || []).find(it => it.attachment && it.attachment.path === data.path);
      const restored = owner && normalized.items.find(it => it.key === owner.key);
      if (restored && restored.attachment) data.path = restored.attachment.path;
      const name = data.path ? path.basename(annoFileFor(data.path)) : entry.name;
      if (restoredNames.has(name)) throw new Error('备份标注文件重复：' + name);
      restoredNames.add(name);
      tx.add(path.join(annoDir(), name), JSON.stringify(data)); n++;
    }
    if (fs.existsSync(annoDir())) for (const name of fs.readdirSync(annoDir())) {
      if (isActiveAnnoFile(name) && !restoredNames.has(name)) tx.remove(path.join(annoDir(), name));
    }
    const keepDir = settings.get().dataDir;
    const next = settings._sanitize(Object.assign({}, obj.settings || settings.get(), { dataDir: keepDir }));
    tx.add(settings.filePath(), JSON.stringify(next));
    tx.commit();
    library.resetCache(); library.resetUndo(); settings.resetCache(); appSettings = settings.get();
    // 回顾进度只在备份里有记录时才换：老备份没有这个字段，不该把现有进度清空。
    // 写盘失败时 importStore 会回滚并返回原因，这里带回给界面（恢复成功但进度没落地，要让人知道）。
    let recallWarn = '';
    if (obj.recall) {
      const rr = recall.importStore(obj.recall);
      if (!rr || !rr.ok) recallWarn = (rr && rr.error) || '回顾进度没能写入磁盘';
    }
    search.restart(currentDataDir());
    if (win) win.webContents.send('lib-changed');
    return {
      ok: true, path: file, preBackup: pre, items: normalized.items.length, annotations: n,
      images: Object.keys(obj.images || {}).length,
      recall: obj.recall ? Object.keys((obj.recall && obj.recall.cards) || {}).length : 0,
      warning: recallWarn || undefined,
    };
  } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
  finally { tx.dispose(); }
}

async function restoreViaDialog() {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '从备份恢复文献库',
    filters: [{ name: 'Trove 备份', extensions: ['json'] }],
    properties: ['openFile'],
    defaultPath: appState.lastBackupDir || undefined,
  });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  return restoreFromFile(filePaths[0]);
}

function switchDataDir(target, mode) {
  const abs = path.resolve(target);
  const curDir = path.resolve(currentDataDir());
  if (abs.toLowerCase() === curDir.toLowerCase()) return { ok: true, unchanged: true, dataDir: abs, summary: library.summary() };
  const tx = new resources.FileTransaction();
  try {
    fs.mkdirSync(abs, { recursive: true });
    const current = library.exportStore();
    if (!library.backupNow('pre-move')) throw new Error('切换前备份失败，已取消切换');
    const incomingFile = path.join(abs, 'library.json');
    let incoming = null;
    if (fs.existsSync(incomingFile)) {
      incoming = JSON.parse(fs.readFileSync(incomingFile, 'utf8').replace(/^\uFEFF/, ''));
      if (!incoming || !Array.isArray(incoming.items)) throw new Error('目标文献库无效');
    }
    let store;
    if (incoming && mode === 'replace') store = library.combineStores(incoming, { items: [] });
    else {
      const map = resources.installResources(tx, abs, curDir);
      const migrated = resources.remapStore(current, curDir, abs, map);
      store = incoming && mode === 'merge' ? library.combineStores(incoming, migrated) : migrated;
      const retainedKeys = new Set(incoming && mode === 'merge' ? incoming.items.map(it => it.key) : []);
      const annotationTargets = new Set();
      // Managed documents change paths. Copy their annotations under the new path hash.
      for (const old of current.items) {
        if (retainedKeys.has(old.key)) continue; // 同 key 保留目标条目，也保留目标的标注关联。
        const updated = store.items.find(it => it.key === old.key);
        if (!old.attachment || !updated || !updated.attachment || old.attachment.path === updated.attachment.path) continue;
        const from = annoFileFor(old.attachment.path), to = annoFileFor(updated.attachment.path);
        if (annotationTargets.has(to)) continue;
        if (!fs.existsSync(from)) continue;
        if (fs.existsSync(to)) throw new Error('目标附件已有关联标注，已取消切换以避免覆盖');
        const data = JSON.parse(fs.readFileSync(from, 'utf8')); data.path = updated.attachment.path;
        tx.add(to, JSON.stringify(data));
        annotationTargets.add(to);
      }
    }
    tx.add(incomingFile, JSON.stringify(store));
    tx.add(settings.filePath(), JSON.stringify(settings._sanitize(Object.assign({}, settings.get(), { dataDir: abs }))));
    tx.commit();
    settings.resetCache(); appSettings = settings.get();
    library.init(abs); library.resetCache(); library.resetUndo(); search.restart(abs);
    // Indexes are rebuildable caches. Rebuild at the new paths using the existing queue.
    if (!process.env.PDFREADER_NO_AUTO_INDEX && appSettings.autoIndex) search.indexAll(store.items).catch(err => console.warn('[fulltext]', err.message));
    if (win) win.webContents.send('lib-changed');
    return { ok: true, dataDir: abs, summary: library.summary() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  } finally { tx.dispose(); }
}

async function chooseDataDirViaDialog() {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '选择文献库存储位置',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: currentDataDir(),
  });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  const target = filePaths[0];
  const incoming = path.join(target, 'library.json');
  let mode = 'move';
  if (fs.existsSync(incoming)) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: '目标目录已有文献库',
      message: '目标目录里已经有一个 library.json。要怎么处理？',
      detail: '合并：保留目标库，并把当前库的条目并进去。\n替换：目标库覆盖当前库（当前库会先自动备份）。',
      buttons: ['合并', '替换', '取消'],
      defaultId: 0, cancelId: 2, noLink: true,
    });
    if (response === 2) return { ok: false, canceled: true };
    mode = response === 1 ? 'replace' : 'merge';
  }
  return switchDataDir(target, mode);
}

// EndNote XML 的附件是 internal-pdf://<库内目录>/<文件名>，本身不是可用路径；
// 具体怎么试候选目录见 src/refattach.js（单独成模块是为了能在 Node 里回归）。
function resolveRefAttachments(records, sourceFile) {
  return RefAttach.resolve(records, sourceFile);
}

function importRefsFile(file) {
  try {
    // EndNote 导出的 XML 有时是 UTF-16（带 BOM），按 utf8 读会成乱码；这里按字节嗅探解码
    let raw = '';
    const buf = fs.readFileSync(file);
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) raw = require('iconv-lite').decode(buf, 'utf16le');
    else if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) raw = require('iconv-lite').decode(buf, 'utf16be');
    else { raw = buf.toString('utf8'); if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1); }
    const parsed = formats.parseRefs(raw, file);
    const linked = resolveRefAttachments(parsed.records, file);
    const res = library.importItems(parsed.records);
    if (win) win.webContents.send('lib-changed');
    return Object.assign({ ok: true, format: parsed.format, parsed: parsed.records.length, linked }, res);
  } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
}

async function importRefsViaDialog() {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '导入题录（BibTeX / RIS / EndNote / RefWorks / CSL-JSON / RDF / MARCXML）',
    filters: [
      { name: '题录文件', extensions: ['bib', 'bibtex', 'ris', 'enw', 'refworks', 'json', 'xml', 'rdf', 'marcxml', 'txt'] },
      { name: 'BibTeX', extensions: ['bib', 'bibtex'] },
      { name: 'RIS', extensions: ['ris'] },
      { name: 'EndNote', extensions: ['enw'] },
      { name: 'EndNote XML', extensions: ['xml'] },
      { name: 'RefWorks', extensions: ['refworks', 'txt'] },
      { name: 'RDF（Zotero RDF / Dublin Core）', extensions: ['rdf'] },
      { name: 'MARCXML', extensions: ['marcxml', 'xml'] },
    ],
    properties: ['openFile'],
  });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  return importRefsFile(filePaths[0]);
}

// 扩展名 → 格式。`.xml` 在导出侧默认按 MARCXML（EndNote XML 只进不出）。
const REF_EXPORT_FORMATS = {
  '.bib': 'bibtex', '.bibtex': 'bibtex', '.ris': 'ris', '.json': 'csljson',
  '.rdf': 'rdf', '.marcxml': 'marcxml', '.mrcxml': 'marcxml', '.xml': 'marcxml',
};

function refsToText(records, format) {
  if (format === 'ris') return formats.recordsToRis(records);
  if (format === 'csljson') return formats.recordsToCslJson(records);
  if (format === 'rdf') return formats.recordsToRdf(records);
  if (format === 'marcxml') return formats.recordsToMarcXml(records);
  return formats.recordsToBibtex(records);
}

function exportRefsTo(target, formatHint) {
  try {
    const ext = path.extname(target).toLowerCase();
    const format = formatHint || REF_EXPORT_FORMATS[ext] || 'bibtex';
    const records = library.summary().items.filter((x) => !x.deletedAt);
    const text = refsToText(records, format);
    atomicWrite(target, text);
    return { ok: true, path: target, format, count: records.length, bytes: Buffer.byteLength(text) };
  } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
}

async function exportRefsViaDialog() {
  const base = 'Trove-文献库-' + new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '导出题录（BibTeX / RIS / CSL-JSON / RDF / MARCXML）',
    defaultPath: path.join(appState.lastBackupDir || '', base + '.bib'),
    filters: [
      { name: 'BibTeX', extensions: ['bib'] },
      { name: 'RIS', extensions: ['ris'] },
      { name: 'CSL-JSON', extensions: ['json'] },
      { name: 'RDF（Zotero RDF）', extensions: ['rdf'] },
      { name: 'MARCXML', extensions: ['marcxml'] },
    ],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  return exportRefsTo(filePath);
}

// ---------- 本地库 IPC ----------
// 只回传可结构化克隆的纯数据；open-item 复用 readPdfPayload，渲染层拿到字节自己 loadPdf。
ipcMain.handle('lib-summary', () => library.summary());
// v18：最近打开列表（文档快速切换面板用）
ipcMain.handle('recent-list', () => recentList().map((r) => ({
  path: r.path, name: r.name || path.basename(r.path), page: r.page || 0,
})));
// v18：直接打开某个路径（从快速切换面板点「最近打开」时用）
ipcMain.handle('open-path', async (_e, info) => {
  const p = info && info.path;
  if (!p || !fs.existsSync(p)) return { ok: false, error: '文件不存在' };
  if (!docconvert.isSupported(p)) return { ok: false, error: '不支持这个文件格式' };
  const r = await openFromPath(p);
  return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || '打开失败' };
});
// ---------- 按父条目元数据重命名附件（v9） ----------
// 规则与 Zotero 的默认模板一致：作者 - 年份 - 标题，缺的字段跳过。
// 改名的同时要跟着搬两样东西，否则会「文件改了、标注/索引全丢」：
//   annotations/<sha1(旧路径)>.json → 新路径的 hash 文件（并更新里面的 path）
//   fulltext/<sha1(旧路径)>.json    → 同上
function safeFileBase(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 100)
    .trim();
}

function renameBaseFor(it) {
  const creators = Array.isArray(it.creators) ? it.creators : [];
  const first = creators.find((c) => c && (c.creatorType === 'author' || !c.creatorType)) || creators[0];
  const author = first && typeof first === 'object'
    ? (first.lastName || first.firstName || '')
    : String(first || '');
  const parts = [safeFileBase(author), safeFileBase(it.year), safeFileBase(it.title)].filter(Boolean);
  return parts.join(' - ') || safeFileBase(path.basename(it.attachment && it.attachment.path, path.extname(it.attachment.path || '')) || 'untitled');
}

function uniquePath(dir, base, ext) {
  let target = path.join(dir, base + ext);
  let i = 2;
  while (fs.existsSync(target) && i < 200) {
    target = path.join(dir, base + ' (' + i + ')' + ext);
    i++;
  }
  return target;
}

/*
 * 改名时标注文件要跟过去。这里拆成「准备 / 收尾 / 撤销」三步，而不是一把梭：
 *
 *   ① 准备：先按新路径的 hash 写出一份标注（旧文件先留着）。写不进去就整次放弃，
 *      PDF 一个字都不动 —— 旧行为是先把 PDF 改名，标注搬迁失败被空 catch 吞掉，
 *      结果是「改名成功、新路径打开一份没有标注的文档」，而标注还在旧 hash 里（G03）。
 *   ② 收尾：PDF 与库都提交成功之后，才删旧标注文件。删不掉只是留个孤儿文件，不影响数据。
 *   ③ 撤销：PDF 改名或库提交失败时，把刚写的新标注删掉，保证「什么都没变」。
 *
 * 读不出来的标注文件（broken）也照样按字节复制：坏文件还是坏文件，但至少跟着文档走，
 * 不会因为改名把还能人工捞回的内容留在旧路径上。
 */
/*
 * 改名事务日志（H03）：在**第一次改动磁盘文件之前**就写下这次要做什么。
 * 单独一个小文件，不塞进 library.json —— 它描述的正是「库与磁盘不一致」这件事，
 * 库写不进去的时候最需要它，不能反过来依赖库还能写。
 * 以前只在「库写失败且回滚也失败」时补记一条，于是「PDF 已改名、库还没提交」被强制
 * 终止时（真实 fs.renameSync 已返回、进程随即被杀）没有任何记录，重启后库指向旧路径、
 * 新 PDF 与新标注都在磁盘上却接不回来。
 * 记录内容：操作 id / 条目 key / 旧新路径 / 两个 sidecar 路径 / 目标是否本次创建 / 阶段。
 * 阶段只是提示，恢复一律以磁盘真实状态为准。
 */
function renamePendingFile() { return path.join(USER_DATA, 'pending-renames.json'); }

function readRenamePending() {
  try {
    const list = JSON.parse(fs.readFileSync(renamePendingFile(), 'utf8'));
    return Array.isArray(list) ? list.filter((x) => x && x.key && x.oldPath && x.newPath) : [];
  } catch (_) { return []; }
}

// 写盘结果必须如实返回：写不进去时调用方要放弃改名（H03 验收 2）。
function writeRenamePending(list) {
  try { atomicWrite(renamePendingFile(), JSON.stringify(list)); return true; }
  catch (err) { console.warn('[rename] pending log write failed:', err && err.message); return false; }
}

function sameRenameOp(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id) return a.id === b.id;
  try {
    return String(a.key) === String(b.key)
      && path.resolve(a.oldPath) === path.resolve(b.oldPath)
      && path.resolve(a.newPath) === path.resolve(b.newPath);
  } catch (_) { return false; }
}

// A02：去重 + 追加在内存里一次做完，只落一次盘；旧实现先写一次过滤结果再写一次追加，
// 前一次的结果根本没交给后一次，等于白写一次原子文件。
function putRenamePending(rec) {
  const list = readRenamePending().filter((x) => !sameRenameOp(x, rec));
  list.push(rec);
  return writeRenamePending(list);
}
function patchRenamePending(rec, patch) {
  const list = readRenamePending();
  let hit = false;
  for (const x of list) if (sameRenameOp(x, rec)) { Object.assign(x, patch); hit = true; }
  return hit && writeRenamePending(list);
}
function clearRenamePending(rec) {
  const list = readRenamePending();
  const rest = list.filter((x) => !sameRenameOp(x, rec));
  if (rest.length === list.length) return true;
  return writeRenamePending(rest);
}

function sameFsPath(a, b) {
  try { return path.resolve(a) === path.resolve(b); } catch (_) { return false; }
}
function unlinkQuiet(p) { try { fs.unlinkSync(p); } catch (_) {} }

/*
 * 单条记录的恢复。四种磁盘状态分开处理，不能只看「库当前路径在不在」：
 *   新在旧不在 → 改名已发生，补写库 / 补搬标注 / 清旧标注；
 *   旧在新不在 → 还没改名（或已回滚），只撤销本次创建的预备 sidecar；
 *   两者都在   → 可能是用户后来又放回文件，按库指向决定收尾还是撤销，绝不动 PDF；
 *   两者都不在 → 文件被移走 / 删除，保留记录作为明确的待恢复状态。
 * 条目被删或用户已重新关联到第三个路径时，一律不动库，避免旧操作覆盖新选择。
 */
function recoverRename(rec) {
  const oldSidecar = rec.oldSidecar || annoFileFor(rec.oldPath);
  const newSidecar = rec.newSidecar || annoFileFor(rec.newPath);
  const it = library.findItem(rec.key);
  if (!it || it.deletedAt) return { done: true };
  const cur = it.attachment && it.attachment.path;
  const atOld = !!cur && sameFsPath(cur, rec.oldPath);
  const atNew = !!cur && sameFsPath(cur, rec.newPath);
  if (cur && !atOld && !atNew) return { done: true };

  const oldDoc = fs.existsSync(rec.oldPath);
  const newDoc = fs.existsSync(rec.newPath);
  const newSidecarExists = fs.existsSync(newSidecar);

  if (newDoc && !oldDoc) {
    // 新 PDF 在了，预备的标注却可能还没搬（或搬了一半）：补搬，同样绝不覆盖既有文件。
    if (!newSidecarExists && fs.existsSync(oldSidecar)) {
      try { fs.copyFileSync(oldSidecar, newSidecar, fs.constants.COPYFILE_EXCL); }
      catch (err) {
        if (!err || err.code !== 'EEXIST') return { done: false, error: '标注文件补搬失败' };
      }
    }
    let fixed = 0;
    if (!atNew) {
      try { library.setAttachment(rec.key, rec.newPath); fixed = 1; }
      catch (_) { return { done: false, error: '库写入失败' }; }
    }
    // 新标注确实落地了，才敢删旧标注（原文件仍可在旧 hash 上人工找回）
    if (fs.existsSync(newSidecar)) unlinkQuiet(oldSidecar);
    return { done: true, fixed };
  }
  if (oldDoc && !newDoc) {
    // 只删「本次创建」的目标 sidecar；目标本来就有的文件一个字节都不碰（H02）
    if (rec.sidecarOwned) unlinkQuiet(newSidecar);
    if (atNew) {
      try { library.setAttachment(rec.key, rec.oldPath); }
      catch (_) { return { done: false, error: '库写入失败' }; }
    }
    return { done: true, fixed: 0 };
  }
  if (oldDoc && newDoc) {
    if (atNew && newSidecarExists) { unlinkQuiet(oldSidecar); return { done: true, fixed: 0 }; }
    if (atOld) { if (rec.sidecarOwned) unlinkQuiet(newSidecar); return { done: true, fixed: 0 }; }
    return { done: false, error: '旧路径和新路径都存在，需要人工确认' };
  }
  return { done: false, error: '旧路径和新路径都不存在，无法自动恢复' };
}

function applyPendingRenames() {
  const list = readRenamePending();
  if (!list.length) return { fixed: 0, left: 0 };
  let fixed = 0;
  const left = [];
  for (const rec of list) {
    let r;
    try { r = recoverRename(rec); }
    catch (err) { r = { done: false, error: String((err && err.message) || err) }; }
    if (r && r.fixed) fixed += r.fixed;
    if (!r || !r.done) {
      left.push(rec);
      if (r && r.error) console.warn('[rename] pending left:', r.error);
    }
  }
  if (left.length !== list.length) writeRenamePending(left);
  return { fixed, left: left.length };
}

function prepareSidecarMove(oldPath, newPath) {
  const oldFile = annoFileFor(oldPath);
  const newFile = annoFileFor(newPath);
  if (path.resolve(oldFile).toLowerCase() === path.resolve(newFile).toLowerCase()) {
    return { status: 'same', oldFile, newFile };
  }
  const st = sidecar.readPath(oldFile);
  // 目标已有 sidecar（PDF 被移走 / 删除 / 重新关联后留下的）时，无论**源**是什么状态
  // 都必须先拒绝：源有效会覆盖（H02），源损坏会覆盖（H02），源没有标注则会把这批
  // 遗留标注错误绑定到新 PDF 上（I02）。所以这条检查必须在所有源状态分支之前，
  // 包括 missing 的提前返回。检查 + 落地都要有「不覆盖」语义。
  if (fs.existsSync(newFile)) {
    return { status: 'failed', oldFile, newFile, error: '目标路径已有关联标注（' + path.basename(newFile) + '），没有覆盖' };
  }
  if (st.status === 'missing') return { status: 'missing', oldFile, newFile };
  if (st.status === 'broken') {
    try {
      // 损坏文件按原字节跟着走，但 COPYFILE_EXCL 保证目标存在就失败，绝不覆盖。
      fs.copyFileSync(oldFile, newFile, fs.constants.COPYFILE_EXCL);
      return { status: 'copied-broken', oldFile, newFile, owned: true, error: st.error };
    } catch (err) {
      // 复制到一半失败可能已生成半个文件：那个是本次创建的，可以清；
      // EEXIST 则是别人先创建的目标，绝不能删。
      if (!err || err.code !== 'EEXIST') unlinkQuiet(newFile);
      const why = err && err.code === 'EEXIST'
        ? '目标路径已有关联标注' : String((err && (err.code || err.message)) || err);
      return { status: 'failed', oldFile, newFile, error: '标注文件复制失败：' + why };
    }
  }
  const obj = st.data;
  obj.path = newPath;
  try {
    sidecar.createPath(newFile, obj);   // 不存在才创建，替代会覆盖的 writePath
  } catch (err) {
    if (!err || err.code !== 'EEXIST') unlinkQuiet(newFile);
    const why = err && err.code === 'EEXIST'
      ? '目标路径已有关联标注' : String((err && (err.code || err.message)) || err);
    return { status: 'failed', oldFile, newFile, error: '标注文件写入失败：' + why };
  }
  return { status: 'ready', oldFile, newFile, owned: true };
}

// 回滚 / 恢复只删本次创建的目标文件；owned 是这份所有权的唯一凭据（H02/H03）。
function dropPreparedSidecar(prep) {
  if (!prep || prep.owned !== true) return;
  if (prep.status !== 'ready' && prep.status !== 'copied-broken') return;
  try { fs.unlinkSync(prep.newFile); } catch (_) {}
}

function finishSidecarMove(prep) {
  if (!prep || (prep.status !== 'ready' && prep.status !== 'copied-broken')) return { ok: true };
  if (prep.owned && !fs.existsSync(prep.newFile)) {
    return { ok: false, error: '新标注文件不见了，旧标注文件已保留：' + prep.oldFile };
  }
  try { fs.unlinkSync(prep.oldFile); return { ok: true }; }
  catch (err) {
    return {
      ok: false,
      error: '新标注已写好，但旧标注文件没能删除（' + String((err && (err.code || err.message)) || err) + '）：' + prep.oldFile,
    };
  }
}

/*
 * 附件改名：一次操作要协调三样东西 —— 磁盘文件名、库里的 attachment.path、标注 sidecar。
 * 顺序是「写恢复日志 → 准备用户数据 → 改文件名 → 写库 → 删旧标注 → 清日志」，
 * 任一步失败都能退回去（G02/G03），任何一步被强制终止都能在下次启动接回来（H03）。
 * ok 表达整次结果（有失败就不是 ok），不再用「renamed 计数」掩盖状态已经改变。
 */

// 「最近打开」里如果还是旧路径，跟着换成新路径；否则下次从最近列表点开会打不开。
// 会话（标签页）由渲染层在收到 files-renamed 后重新保存。
function retargetRecentPaths(oldPath, newPath) {
  let touched = false;
  for (const r of recentList()) {
    if (r && sameFsPath(r.path, oldPath)) { r.path = newPath; touched = true; }
  }
  if (touched) { try { saveWindowState(appState); } catch (_) {} }
}

ipcMain.handle('lib-rename-file', async (_e, info) => {
  const keys = Array.isArray(info && info.keys) ? info.keys : [];
  const out = { ok: true, renamed: 0, skipped: 0, failed: 0, changes: [], errors: [] };
  for (const key of keys) {
    const it = library.findItem(key);
    if (!it || it.deletedAt || !it.attachment || !it.attachment.path) { out.skipped++; continue; }
    const oldPath = it.attachment.path;
    if (!fs.existsSync(oldPath)) { out.skipped++; out.errors.push({ key, error: '文件不存在' }); continue; }
    let prep = null;
    let rec = null;
    let pdfRenamed = false;
    try {
      const ext = path.extname(oldPath);
      const base = renameBaseFor(it);
      if (!base) { out.skipped++; continue; }
      const dir = path.dirname(oldPath);
      // 先看「按规则该叫什么」：已经就是这个名就跳过（不能进 uniquePath，
      // 否则它会把自己当成冲突，改成 XX (2).pdf）
      const want = path.join(dir, base + ext);
      if (path.resolve(want) === path.resolve(oldPath)) { out.skipped++; continue; }
      const target = uniquePath(dir, base, ext);

      // ⓪ 动任何文件之前先写恢复日志。写不进去就整次放弃 —— 没有日志就不该开始改路径（H03）。
      // 目标此刻不存在 → 一旦出现就一定是本次创建的（prepare 全程用 EXCL 语义），
      // 先记下所有权，连「预备文件已写好、标记还没落盘」这个窄窗口也能被恢复清理。
      // 目标本来就存在的，prepare 会整次拒绝，恢复也绝不会去删它（H02）。
      const targetSidecarExisted = fs.existsSync(annoFileFor(target));
      rec = {
        id: 'rn-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        key, oldPath, newPath: target,
        oldSidecar: annoFileFor(oldPath), newSidecar: annoFileFor(target),
        sidecarOwned: !targetSidecarExisted, stage: 'planned', at: Date.now(), reason: 'in-progress',
      };
      if (!putRenamePending(rec)) {
        out.failed++;
        out.errors.push({ key, step: 'journal', error: '改名的恢复记录写不进去，已放弃本次改名（文件未改动）' });
        rec = null;
        continue;
      }

      // ① 先把标注按新 hash 写好（旧文件保留）。失败就不动 PDF —— 不能「文件改了、标注没跟上」（G03）
      prep = prepareSidecarMove(oldPath, target);
      if (prep.status === 'failed') {
        clearRenamePending(rec); rec = null;
        out.failed++;
        out.errors.push({ key, step: 'sidecar', error: prep.error });
        continue;
      }
      // 标记「这个目标 sidecar 是本次创建的」：回滚 / 启动恢复只敢删标记为 own 的文件。
      // 标记本身写不进去就撤销预备文件并放弃：否则崩溃后恢复无法判断目标归属（H03）。
      const marked = patchRenamePending(rec, {
        sidecarOwned: !!prep.owned, sidecarStatus: prep.status, stage: 'sidecar-ready',
      });
      if (!marked) {
        dropPreparedSidecar(prep);
        clearRenamePending(rec); rec = null;
        out.failed++;
        out.errors.push({ key, step: 'journal', error: '改名恢复记录无法更新，已放弃本次改名（文件未改动）' });
        continue;
      }

      // ② 改 PDF 名字
      try {
        fs.renameSync(oldPath, target);
        pdfRenamed = true;
      } catch (err) {
        dropPreparedSidecar(prep);
        clearRenamePending(rec); rec = null;
        throw err;
      }
      patchRenamePending(rec, { stage: 'pdf-renamed' });
      // ②' 文件已经在新位置：从这一刻起，这份文档在途的旧路径请求要落到新路径（I01 / J01）。
      //     只改「当前路径正好是 oldPath」的会话；复用同一路径的另一份文档有别的
      //     sessionId，不会被顺手认领（J02）。
      noteRenameForSessions(oldPath, target);

      // ③ 写库路径。写不进去就把文件改回去，别让库指向一个已经不存在的路径（G02）
      try {
        library.setAttachment(key, target);   // 只接受路径字符串（内部会自己算 name）
      } catch (err) {
        let rolled = false;
        try { fs.renameSync(target, oldPath); rolled = true; } catch (_) {}
        if (rolled) {
          pdfRenamed = false;
          noteRenameForSessions(target, oldPath);
          dropPreparedSidecar(prep);
          clearRenamePending(rec); rec = null;
          throw err;
        }
        // 改不回去（文件被占用 / 权限变化）：至少把库指向真实位置；日志留着，重启接着收拾
        let fixed = false;
        try { library.setAttachment(key, target); fixed = true; } catch (_) {}
        patchRenamePending(rec, { stage: 'library-failed', reason: 'library-failed', at: Date.now() });
        out.failed++;
        out.errors.push({
          key, step: 'library', path: target,
          error: '库保存失败（' + String((err && err.message) || err) + '），且文件改不回原名。' +
            'PDF 现在在：' + target + (fixed ? '（库已改指到它）' : '（库仍指向旧路径，已记录待恢复）'),
        });
        continue;
      }
      patchRenamePending(rec, { stage: 'library-committed' });

      // ④ 库已提交，才删旧标注；删不掉只留孤儿文件，不影响数据
      const fin = finishSidecarMove(prep);
      if (!fin.ok) out.errors.push({ key, step: 'cleanup', error: fin.error, warn: true });
      patchRenamePending(rec, { stage: 'cleanup' });

      // ④' 会话已经在 ②' 跟着改名走了；这里只把「最近文件」等展示性路径一起换掉。
      retargetRecentPaths(oldPath, target);

      // ⑤ 全文索引是派生数据：失败只降级为「待重建」，不当成改名失败
      let ft = false;
      try {
        const r = await search.moveIndex(oldPath, target);
        ft = !!(r && r.moved);
      } catch (_) {}

      // ⑥ 全部提交完才清日志；清不掉只是留一条下次启动会自动收拾的记录
      if (!clearRenamePending(rec)) {
        out.errors.push({ key, step: 'journal', error: '改名已完成，但恢复记录没删掉；下次启动会自动清理', warn: true });
      }
      rec = null;

      out.renamed++;
      out.changes.push({
        key, oldPath, newPath: target, ft,
        // 渲染层据此把 annoState 的显示 / 重试路径一起换到新 hash 文件（I01）
        annoPath: prep.newFile,
        anno: prep.status === 'ready',
        annoStatus: prep.status,
        annoWarning: prep.status === 'copied-broken' ? ('原标注文件读不出来，已按原样搬到新路径：' + (prep.error || '')) : '',
      });
    } catch (err) {
      // PDF 还在原路径时可以直接撤掉日志；已经改过名就必须留着让启动恢复接手。
      if (rec && !pdfRenamed) clearRenamePending(rec);
      out.failed++;
      out.errors.push({ key, error: String(err && err.message ? err.message : err) });
    }
  }
  out.ok = out.failed === 0;
  if (out.renamed && win) {
    win.webContents.send('lib-changed');
    win.webContents.send('files-renamed', { changes: out.changes });
  }
  return out;
});

// ---------- 撤销 / 重做（v9） ----------
ipcMain.handle('lib-undo', () => {
  const r = library.undo();
  if (r.ok && win) win.webContents.send('lib-changed');
  return Object.assign(r, { info: library.undoInfo() });
});
ipcMain.handle('lib-redo', () => {
  const r = library.redo();
  if (r.ok && win) win.webContents.send('lib-changed');
  return Object.assign(r, { info: library.undoInfo() });
});
ipcMain.handle('lib-undo-info', () => library.undoInfo());

// v9：打印当前文档 —— 交给系统默认程序（不自己拼打印任务，PDF 阅读器该尊重系统打印设置）
ipcMain.handle('print-file', (_e, info) => {
  const p = String((info && info.path) || '').trim();
  if (!p) return { ok: false, error: '没有打开文档' };
  if (!fs.existsSync(p)) return { ok: false, error: '文件不存在' };
  // 测试钩子：只验证流程，不真的往打印机发任务
  if (process.env.PDFREADER_PRINT_DRY === '1') return { ok: true, dry: true };
  try {
    const { spawn } = require('child_process');
    if (process.platform === 'win32') {
      // PowerShell 的 -Verb Print 会调默认程序的打印动词；路径里的单引号要翻倍转义
      const safe = p.replace(/'/g, "''");
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "Start-Process -FilePath '" + safe + "' -Verb Print"], { windowsHide: true, stdio: 'ignore' });
      child.on('error', () => {});
    } else {
      const child = spawn('lp', [p], { stdio: 'ignore' });
      child.on('error', () => {});
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

const EXTERNAL_OFFICE_EXTENSIONS = new Set(['docx', 'doc', 'rtf', 'odt', 'pptx', 'ppt', 'odp', 'xlsx', 'xls', 'ods']);
ipcMain.handle('open-original-office', async (_e, filePath) => {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) ||
      !EXTERNAL_OFFICE_EXTENSIONS.has(docconvert.extOf(filePath))) {
    return { ok: false, error: '请选择 Office 文档' };
  }
  try {
    if (!(await fs.promises.stat(filePath)).isFile()) return { ok: false, error: '路径不是文件' };
    if (TEST_MODE && process.env.PDFREADER_OPEN_ORIGINAL_DRY === '1') return { ok: true, dry: true };
    const error = await shell.openPath(filePath);
    return error ? { ok: false, error } : { ok: true };
  } catch (error) {
    return { ok: false, error: error.code === 'ENOENT' ? '文件已移动或删除' : error.message };
  }
});

// v9：笔记预览里的外链（只放行 http/https/mailto，别把 file:// 或 shell 命令放出去）
ipcMain.handle('open-external', (_e, info) => {
  const url = String((info && info.url) || '').trim();
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return { ok: false, error: '只支持网页链接与邮件地址' };
  try { shell.openExternal(url); return { ok: true }; }
  catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
});

// v9：独立笔记条目（不挂文献，Zotero 的 standalone note）。正文就是 notes[0]。
ipcMain.handle('lib-new-note', (_e, info) => {
  const text = String((info && info.text) || '');
  const title = String((info && info.title) || '').trim() || '未命名笔记';
  const it = library.addItem({
    itemType: 'note',
    title,
    notes: [{ title: '', text }],
  });
  if (win) win.webContents.send('lib-changed');
  return { ok: true, item: it ? library.summary().items.find((x) => x.key === it.key) : null };
});

// ---------- 导入时的题录识别（2026-10-29） ----------
// 从 PDF 前两页的文本里找 DOI / arXiv，再走已有的抓取通道补全。
// 全程有超时兜底：识别失败只意味着「没补全」，绝不能让导入变慢或失败。
async function identifyPdfFile(p, opts) {
  const o = opts || {};
  let text = '';
  try { text = await pdfmeta.readFirstPageText(p, 2, 8000); } catch (_) { text = ''; }
  if (!String(text || '').trim()) return { ok: false, error: '首页没有可读文本（可能是扫描件）' };
  const ids = doiscan.extractIdentifiers(text);
  if (!ids.identifier) return { ok: false, error: '首页没有找到 DOI / arXiv 编号' };
  const r = await metadata.fetchMetadata(ids.identifier, { timeout: o.timeout || 9000 });
  if (!r || !r.ok) {
    return { ok: false, error: (r && r.error) || '抓取失败', identifier: ids.identifier, source: ids.source };
  }
  return { ok: true, source: r.source, id: r.id, identifier: ids.identifier, metadata: r.metadata };
}

// 把识别结果落成条目字段。裁决逻辑在 identify.js（纯逻辑、可单测），这里只做调用。
function identifiedFields(m, current) {
  return identify.fieldsFromMetadata(m, current);
}

ipcMain.handle('lib-add-pdf', async (_e, info) => {
  const p = info && info.path;
  if (!p || !fs.existsSync(p)) return { ok: false, error: '文件不存在' };
  if (!docconvert.isSupported(p)) return { ok: false, error: '不支持这个文件格式' };
  const o = (info && info.opts) || {};
  // 去重是「导入 / 拖入」这类用户操作的语义，由调用方显式要求（opts.dedupe）：
  // 同一路径不重复建条目；已在回收站里的那条顺手还原回来。
  // 底层 API 默认仍然「建一条新的」，方便测试与将来的一对多场景。
  if (o.dedupe) {
    const exist = library.findItemByPath(p);
    if (exist) {
      if (exist.deletedAt) {
        library.restoreItem(exist.key);
        const back = library.findItem(exist.key);
        search.scheduleIndex(back);
        return { ok: true, item: back, deduped: true, restored: true };
      }
      return { ok: true, item: exist, deduped: true };
    }
  }
  // v18：读文档自带元数据填标题/作者（PDF 走 PDF 信息字典，Office/EPUB 读 core.xml）
  let meta = {};
  const ext = docconvert.extOf(p);
  try { meta = ext === 'pdf' ? await pdfmeta.readMeta(p) : await docconvert.readZipCoreMeta(p); } catch (_) { meta = {}; }
  let title = o.title || pdfmeta.usableTitle(meta.title);
  // PDF 元数据里的作者常写成 "A and B" / "A; B"，拆成多个作者再结构化
  const rawCreators = Array.isArray(o.creators) && o.creators.length
    ? o.creators
    : (pdfmeta.usableAuthor(meta.author) ? [meta.author] : []);
  const creatorList = (rawCreators.length === 1 && typeof rawCreators[0] === 'string')
    ? rawCreators[0].split(/\s+and\s+|;|；/).map((x) => x.trim()).filter(Boolean)
    : rawCreators;
  let creators = Creators.normalizeCreators(creatorList);

  // 2026-10-29：PDF 首页识别 DOI / arXiv 并补全题录。
  // 内嵌元数据经常是「LaTeX with hyperref」「Microsoft Word - 文档1.doc」这种垃圾，
  // 所以识别结果优先于内嵌元数据，但仍让调用方显式传入的字段排在第一位。
  let identified = null;
  const extra = {};
  if (ext === 'pdf' && !o.skipIdentify) {
    identified = await identifyPdfFile(p, { timeout: o.identifyTimeout });
    if (identified.ok) {
      const m = identified.metadata;
      // 直接把完整的 opts 交给合并函数：它只读自己认识的字段，多余键（dedupe 等）会被忽略。
      // 这样「调用方显式给了哪些字段」不需要在这里手工列举一遍——列漏一个就会被覆盖，
      // 之前正是漏了 DOI / 卷期页 / 标签才出的问题。
      // 内嵌元数据不在 o 里，所以 Crossref 的标题可以盖掉「LaTeX with hyperref」这类垃圾，
      // 但盖不掉用户手填的内容。
      const fill = identifiedFields(m, o);
      if (fill.title) title = fill.title;
      if (fill.creators) creators = Creators.normalizeCreators(fill.creators);
      for (const k of ['year', 'publication', 'volume', 'issue', 'pages', 'doi', 'url', 'abstract', 'language', 'tags', 'itemType']) {
        if (fill[k] !== undefined) extra[k] = fill[k];
      }
    }
  }
  // 没有识别结果时，至少把 PDF 自带的 keywords 当标签用（很多期刊 PDF 会写）。
  // 显式传了标签就不动——keywords 只是补空位，不是覆盖。
  if (!extra.tags && !(Array.isArray(o.tags) && o.tags.length) && meta.keywords) {
    const kw = String(meta.keywords).split(/[;,；、]/).map((x) => x.trim()).filter((x) => x && x.length <= 40);
    if (kw.length) extra.tags = kw.slice(0, 12);
  }

  const fp = fingerprint.fingerprintOf(p);
  // ensurePdf 在同一段同步代码里完成「查重 + 建条目」：前面的识别要等网络，
  // 两个并发导入可能都通过了开头的快速检查，只有在这里才能保证不会重复建条目。
  const res = library.ensurePdf(p, Object.assign({}, o, extra, {
    title: title || undefined,
    creators,
    fingerprint: fp,
  }));
  const item = res.item;
  if (!res.deduped || res.restored) {
    search.scheduleIndex(item);
  }
  return {
    ok: true,
    item,
    deduped: !!res.deduped,
    restored: !!res.restored,
    meta: { title: meta.title || '', author: meta.author || '' },
    identified: (res.deduped || !identified || !identified.ok)
      ? null : { source: identified.source, id: identified.id },
    identifyError: (res.deduped || !identified || identified.ok) ? '' : identified.error,
  };
});

// 给已有条目补全题录：只填空字段，不动用户已经填好的内容。
ipcMain.handle('lib-identify-item', async (_e, info) => {
  const it = info && library.findItem(info.key);
  if (!it) return { ok: false, error: '条目不存在' };
  if (!it.attachment || !it.attachment.path) return { ok: false, error: '这条没有附件' };
  if (!fs.existsSync(it.attachment.path)) return { ok: false, error: '附件已丢失，先重新定位' };
  const r = await identifyPdfFile(it.attachment.path, { timeout: (info && info.timeout) || 9000 });
  if (!r.ok) return r;
  // 标题还停在「从文件名猜出来的那个」时，允许被 Crossref 的正式标题替换；
  // 用户改过的标题不动。
  const cur = Object.assign({}, it);
  if (cur.title && cur.title === library.guessTitleFromPath(it.attachment.path)) cur.title = '';
  const patch = identifiedFields(r.metadata, cur);
  if (!Object.keys(patch).length) {
    return { ok: true, filled: [], message: '题录已经完整，没有需要补的字段', source: r.source, id: r.id };
  }
  library.updateItem(it.key, patch);
  return { ok: true, filled: Object.keys(patch), source: r.source, id: r.id, title: r.metadata.title || '' };
});
ipcMain.handle('lib-open-item', async (_e, info) => {
  const it = info && library.findItem(info.key);
  if (!it || !it.attachment) return { ok: false, error: '条目无附件' };
  const oldPath = it.attachment.path;
  let attachPath = oldPath;
  let autoRelinked = false;
  // 文件不在了：先在原目录里按指纹 / 同名找一次。找到就静默接回去再打开，
  // 用户只看到「能打开了」，不用先跑一趟「重新定位」。
  if (!fs.existsSync(attachPath)) {
    const found = findInSameDir(it);
    if (found) {
      const r = relinkItemToPath(it, found);
      if (r.ok) { attachPath = found; autoRelinked = true; }
    }
  }
  if (!fs.existsSync(attachPath)) return { ok: false, error: '文件已移动或删除', missingPath: oldPath };
  if (!docconvert.isSupported(attachPath)) return { ok: false, error: '不支持这个文件格式' };
  const extra = { itemKey: it.key };
  if (info.page && Number.isFinite(+info.page)) extra.startPage = Math.max(1, Math.floor(+info.page));
  const payload = await readDocPayload(attachPath, extra);
  if (payload.ok) {
    Object.assign(payload, citationInfo(it));
    rememberRecent(attachPath, payload.startPage || 1);
    if (autoRelinked) payload.relinkedFrom = oldPath;
    // 老库没有指纹：打开成功时顺手补一个，下次移动就能认回来
    try { library.setAttachmentFingerprint(it.key, fingerprint.fingerprintOf(attachPath)); } catch (_) {}
    // 「待读」的条目一旦打开就进入「在读」，队列自己会往前走
    const fresh = library.findItem(it.key) || it;
    if (fresh.readStatus === 'todo') {
      try {
        library.updateItem(it.key, { readStatus: 'reading' });
        if (win) win.webContents.send('lib-changed');
      } catch (_) {}
    }
  }
  return payload;
});
// ---------- 相似文献（v36） ----------
// 全文索引已经在了，这里只做两件事：把每个索引切成词频向量（按「路径 + 索引时间」缓存），
// 再用余弦相似度排个序。索引一更新，stamp 变了，向量自动重算。
const Similar = require('./similar.js');
const fulltextRead = require('./fulltext.js');
const similarVec = new Map();
let similarCorpus = null;
let similarCorpusKey = '';

function similarDocsFor(targetPath, limit) {
  // 主进程这份 fulltext 只用来读索引；索引本身由 worker / 进程内服务负责写。
  // init 会清掉它自己的 entryCache，这里是每次调用都重设一次，避免数据目录切换后读错目录。
  fulltextRead.init(currentDataDir());
  const items = (library.load().items || []).filter((it) => !it.deletedAt && it.attachment && it.attachment.path);
  const docs = [];
  const keyParts = [];
  const target = path.resolve(targetPath);
  let targetVector = null;
  for (const it of items) {
    const abs = path.resolve(it.attachment.path);
    let entry = null;
    try { entry = fulltextRead.readIndex(abs); } catch (_) { entry = null; }
    if (!entry || entry.error || !Array.isArray(entry.pages)) continue;
    const stamp = String(entry.indexedAt || 0) + ':' + String(entry.size || 0);
    let hit = similarVec.get(abs);
    if (!hit || hit.stamp !== stamp) {
      hit = { stamp, vector: Similar.vectorOf(Similar.textOfEntry(entry)) };
      // 缓存别无限长：库搬过家或索引重建很多次之后，老路径的向量再也不会被用到
      if (similarVec.size > 4000) similarVec.clear();
      similarVec.set(abs, hit);
    }
    if (!hit.vector.size) continue;
    if (abs === target) targetVector = hit.vector;
    docs.push({ path: abs, title: it.title || path.basename(abs), vector: hit.vector });
    keyParts.push(abs + '|' + stamp);
  }
  keyParts.sort();
  const key = crypto.createHash('sha1').update(keyParts.join(',')).digest('hex');
  if (!similarCorpus || similarCorpusKey !== key) {
    similarCorpus = Similar.buildCorpus(docs);
    similarCorpusKey = key;
  }
  if (!targetVector) return { ok: false, error: '这篇还没有可用的全文索引', indexed: similarCorpus.n };
  const maxResults = Math.max(3, Math.min(20, Math.trunc(Number(limit)) || 8));
  const candidates = similarCorpus.docs.filter((doc) => doc.path !== target);
  const ranked = Similar.rank(targetVector, { ...similarCorpus, docs: candidates }, { limit: maxResults });
  const out = [];
  for (const r of ranked) {
    const it = library.findItemByPath(r.path);
    if (!it || it.deletedAt) continue;
    out.push({
      key: it.key,
      title: it.title || path.basename(r.path),
      path: r.path,
      score: Math.round(r.score * 1000) / 1000,
      shared: r.shared.map((x) => x.term).slice(0, 6),
    });
  }
  return { ok: true, items: out, indexed: similarCorpus.n, target: path.resolve(targetPath) };
}

// ---------- 跨文档 Portal（v36） ----------
// 渲染层把「参考文献条目文本」发过来，这里在库里找对应条目，再在它的全文索引里找起始页。
// 只回一个结果：跳错比不跳更糟，所以阈值放在 portal.matchEntry 里，宁缺勿滥。
const Portal = require('./portal.js');
ipcMain.handle('portal-target', (_e, info) => {
  try {
    const entry = String((info && info.entry) || '').trim();
    if (!entry) return { ok: false, error: '没有条目文本' };
    const cur = info && info.path ? path.resolve(info.path) : '';
    const items = (library.load().items || []).filter((it) => !it.deletedAt && it.attachment && it.attachment.path);
    const best = Portal.matchEntry(entry, items.filter((it) => path.resolve(it.attachment.path) !== cur));
    if (!best) return { ok: true, found: false };
    fulltextRead.init(currentDataDir());
    let page = 0;
    try {
      const idx = fulltextRead.readIndex(best.item.attachment.path);
      page = Portal.findStartPage(idx, best.item) || 0;
    } catch (_) { page = 0; }
    return {
      ok: true, found: true,
      key: best.item.key,
      title: best.item.title || path.basename(best.item.attachment.path),
      path: best.item.attachment.path,
      page: page || 1,
      score: Math.round(best.score * 1000) / 1000,
      why: best.why,
    };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

/*
 * Overview（手动挑候选）：把「这条引用可能对应库里哪几篇」列出来。
 * 与 portal-target 的区别：那边只要「有把握的那一个」，这边要「可能的若干个」，
 * 让用户接手机器不确定的部分。同一个 Portal.rankCandidates，不改算法。
 */
ipcMain.handle('portal-candidates', (_e, info) => {
  try {
    const entry = String((info && info.entry) || '').trim();
    const cur = info && info.path ? path.resolve(info.path) : '';
    if (!entry) return { ok: true, candidates: [] };
    const items = (library.load().items || []).filter((it) => {
      if (!it || it.deletedAt || !it.attachment || !it.attachment.path) return false;
      // 正在读的这篇本身也是候选没意义（已经在眼前了）
      if (cur && path.resolve(it.attachment.path) === cur) return false;
      return fs.existsSync(it.attachment.path);
    });
    const cands = Portal.rankCandidates(entry, items, { limit: 8 }).map((c) => ({
      key: c.item.key,
      title: c.item.title || '(无标题)',
      score: Math.round(c.score * 1000) / 1000,
      why: c.why,
      year: c.item.year || '',
      authors: (c.item.creators || [])
        .filter((x) => x && x.creatorType !== 'editor')
        .map((x) => x.lastName || x.firstName)
        .filter(Boolean).slice(0, 3).join('、'),
    }));
    return { ok: true, candidates: cands };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err), candidates: [] };
  }
});

// 用户从候选里挑了一篇：补上起始页（走跟自动 Portal 完全一样的 findStartPage）
ipcMain.handle('portal-pick', (_e, info) => {
  try {
    const key = String((info && info.key) || '').trim();
    if (!key) return { ok: false, error: '没有指定条目' };
    const it = (library.load().items || []).find((x) => x && x.key === key && !x.deletedAt
      && x.attachment && x.attachment.path);
    if (!it) return { ok: false, error: '库里已经没有这篇了' };
    fulltextRead.init(currentDataDir());
    let page = 0;
    try {
      const idx = fulltextRead.readIndex(it.attachment.path);
      page = Portal.findStartPage(idx, it) || 0;
    } catch (_) { page = 0; }
    return {
      ok: true, found: true,
      key: it.key,
      title: it.title || path.basename(it.attachment.path),
      path: it.attachment.path,
      page: page || 1,
      score: 1,
      why: '手动选定',
    };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('similar-docs', async (_e, info) => {
  try {
    const target = info && info.path ? path.resolve(info.path) : '';
    if (!target) return { ok: false, error: '没有文档路径' };
    // 目标文档还没索引（刚导入、或索引被清过）：先补这一份，否则算不出相似度
    if (!fulltextRead.isFresh(target)) {
      try { await search.indexOne(target); } catch (_) {}
    }
    return similarDocsFor(target, info && info.limit);
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// ---------- 参考文献表批量入库（v36） ----------
// 渲染层把参考文献区的行（已按阅读顺序拼好）发过来，这里切分 + 解析 + 查重。
// 两个阶段：dryRun（不联网，只出预览）→ import（按勾选入库，可联网补全）。
// 解析器在 src/refimport.js（纯函数），这里只负责「读库、联网、写库」。
const RefImport = require('./refimport.js');
const REFI_MAX_FETCH = 60;      // 一次最多联网补全多少条：多了既慢又容易被 Crossref 限速

function refiPreview(parsed, items) {
  const plan = RefImport.plan(parsed.entries, items);
  return plan.map((e) => ({
    no: e.entryNo,
    title: e.title,
    year: e.year,
    creators: (e.creators || []).map((c) => [c.lastName, c.firstName].filter(Boolean).join(' ')).slice(0, 6),
    publication: e.publication,
    volume: e.volume,
    issue: e.issue,
    pages: e.pages,
    doi: e.doi,
    arxiv: e.arxiv,
    itemType: e.itemType,
    confidence: e.confidence,
    status: e.status,
    why: e.why,
    dupWith: e.dupWith,
    rawText: e.rawText.length > 300 ? e.rawText.slice(0, 300) + '…' : e.rawText,
  }));
}

async function refiFetchMeta(entry, timeout) {
  const id = entry.doi
    ? entry.doi
    : (entry.arxiv ? 'arxiv:' + entry.arxiv : '');
  if (!id) return null;
  try {
    const r = await metadata.fetchMetadata(id, { timeout: timeout || 12000 });
    return r && r.ok ? r.metadata : null;
  } catch (_) { return null; }
}

ipcMain.handle('import-references', async (_e, info) => {
  try {
    const o = info || {};
    const lines = Array.isArray(o.lines) ? o.lines : [];
    if (!lines.length) return { ok: false, error: '没有参考文献行' };
    const parsed = RefImport.parseSection(lines, { max: o.max });
    if (!parsed.entries.length) {
      return {
        ok: false,
        error: parsed.dropped
          ? '这一段里没认出参考文献（' + parsed.dropped + ' 段都不像条目，可能是文末正文）'
          : '这一段里没认出条目',
        heading: parsed.heading,
      };
    }
    const items = library.load().items || [];

    if (o.dryRun !== false) {
      return {
        ok: true, dryRun: true,
        heading: parsed.heading,
        lines: parsed.lines,
        truncated: parsed.truncated,
        dropped: parsed.dropped,
        total: parsed.entries.length,
        entries: refiPreview(parsed, items),
      };
    }

    // ---- 导入阶段 ----
    const pick = Array.isArray(o.pick) ? new Set(o.pick.map((x) => Number(x))) : null;
    // 传了 pick 就只导勾选的；没传（老调用）才导全部 —— 空数组意味着「一条都不勾」，不能当成全选
    const chosen = parsed.entries.filter((e) => e.title && (!pick || pick.has(e.entryNo)));
    if (!chosen.length) return { ok: true, added: 0, skipped: 0, fetched: 0, failed: [], entries: [] };

    const wantFetch = o.fetch !== false;
    const budget = Math.max(0, Math.min(REFI_MAX_FETCH, Number(o.maxFetch) || REFI_MAX_FETCH));
    let fetched = 0;
    const failures = [];
    const finalEntries = [];

    if (wantFetch) {
      // 小并发：Crossref 对突发请求不友好，3 路已经能把 60 条压到十几秒
      const queue = chosen.filter((e) => (e.doi || e.arxiv)).slice(0, budget);
      const CONC = 3;
      let cursor = 0;
      let done = 0;
      const worker = async () => {
        while (cursor < queue.length) {
          const e = queue[cursor++];
          const meta = await refiFetchMeta(e, o.timeout);
          done++;
          if (meta) { fetched++; Object.assign(e, RefImport.mergeMeta(e, meta)); }
          else failures.push({ title: e.title, doi: e.doi || ('arxiv:' + e.arxiv) });
          if (win && queue.length > 3) {
            try { win.webContents.send('refi-progress', { done, total: queue.length, title: e.title }); } catch (_) {}
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONC, queue.length) }, worker));
    }

    for (const e of chosen) finalEntries.push(e);
    const records = finalEntries.map((e) => RefImport.toRecord(e));
    const r = library.importItems(records, { skipDuplicates: true });
    if (r.added && win) win.webContents.send('lib-changed');
    return {
      ok: true,
      added: r.added,
      skipped: r.skipped,
      fetched,
      wantFetch,
      failures,
      keys: r.keys,
      entries: finalEntries.map((e) => ({
        no: e.entryNo, title: e.title, year: e.year, doi: e.doi,
        confidence: e.confidence, itemType: e.itemType,
      })),
    };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('lib-update-item', (_e, info) => (info ? library.updateItem(info.key, info.patch || {}) : null));
// 订阅条目 → 文献库（webpage 条目）。返回 ok + key，供界面把按钮置灰。
ipcMain.handle('lib-add-item', (_e, info) => {
  try {
    const it = library.addItem(info || {});
    if (win) win.webContents.send('lib-changed');
    return { ok: true, key: it.key };
  } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
});
// 回收站：默认“移除”= 软删除；永久删除只删索引，绝不删磁盘 PDF
ipcMain.handle('lib-remove-item', (_e, info) => (info ? library.trashItem(info.key) : null));
ipcMain.handle('lib-trash-item', (_e, info) => (info ? library.trashItem(info.key) : null));
ipcMain.handle('lib-restore-item', (_e, info) => (info ? library.restoreItem(info.key) : null));

// 快照是 app 自己在数据目录里生成的，条目永久删除时顺手清掉；用户的 PDF 仍然一个不动。
function dropSnapshotFiles(snap) {
  if (!snap || !snap.path) return;
  try {
    if (fs.existsSync(snap.path)) fs.unlinkSync(snap.path);
    const filesDir = String(snap.path).replace(/\.(m?html)$/i, '_files');
    if (filesDir !== snap.path && fs.existsSync(filesDir)) fs.rmSync(filesDir, { recursive: true, force: true });
    if (snap.png && fs.existsSync(snap.png)) fs.unlinkSync(snap.png);
  } catch (_) {}
}
ipcMain.handle('lib-delete-item', (_e, info) => {
  if (!info || !info.key) return false;
  const it = library.findItem(info.key);
  const ok = library.deleteItemForever(info.key);
  if (ok && it) dropSnapshotFiles(it.snapshot);
  return ok;
});
ipcMain.handle('lib-empty-trash', () => {
  const snaps = library.summary().items
    .filter((x) => x.deletedAt && x.snapshot)
    .map((x) => x.snapshot);
  const removed = library.emptyTrash();
  for (const s of snaps) dropSnapshotFiles(s);
  return { removed, filesKept: true };
});
ipcMain.handle('lib-add-collection', (_e, info) => library.addCollection(info && info.name, info && info.parentId));
ipcMain.handle('lib-remove-collection', (_e, info) => (info ? library.removeCollection(info.id) : false));
// v27：收藏集重命名 / 颜色、标签颜色
ipcMain.handle('lib-rename-collection', (_e, info) => {
  const c = info ? library.renameCollection(info.id, info.name) : null;
  if (c && win) win.webContents.send('lib-changed');
  return { ok: !!c, collection: c };
});
ipcMain.handle('lib-set-collection-color', (_e, info) => {
  const c = info ? library.setCollectionColor(info.id, info.color) : null;
  if (c && win) win.webContents.send('lib-changed');
  return { ok: !!c, collection: c };
});
ipcMain.handle('lib-set-tag-color', (_e, info) => {
  const r = info ? library.setTagColor(info.tag, info.color) : { ok: false };
  if (r.ok && win) win.webContents.send('lib-changed');
  return r;
});
// v27：相关条目（双向）
ipcMain.handle('lib-add-relation', (_e, info) => {
  const it = info ? library.addRelation(info.key, info.otherKey) : null;
  if (it) win.webContents.send('lib-changed');
  return { ok: !!it, item: it };
});
ipcMain.handle('lib-remove-relation', (_e, info) => {
  const it = info ? library.removeRelation(info.key, info.otherKey) : null;
  if (it) win.webContents.send('lib-changed');
  return { ok: !!it, item: it };
});
ipcMain.handle('lib-move-item', (_e, info) => (info ? library.moveItem(info.key, info.collectionId) : null));
ipcMain.handle('lib-set-collections', (_e, info) => (info ? library.setCollections(info.key, info.collectionIds) : null));
ipcMain.handle('lib-add-tag', (_e, info) => (info ? library.addTag(info.key, info.tag) : null));
ipcMain.handle('lib-remove-tag', (_e, info) => (info ? library.removeTag(info.key, info.tag) : null));
// v21：标签重命名 / 合并 / 从所有条目上移除
ipcMain.handle('lib-rename-tag', (_e, info) => {
  const r = library.renameTag(info && info.from, info && info.to);
  if (r.ok && win) win.webContents.send('lib-changed');
  return r;
});
ipcMain.handle('lib-merge-tags', (_e, info) => {
  const r = library.mergeTags(info && info.from, info && info.into);
  if (r.ok && win) win.webContents.send('lib-changed');
  return r;
});
ipcMain.handle('lib-remove-tag-everywhere', (_e, info) => {
  const r = library.removeTagEverywhere(info && info.tag);
  if (r.ok && win) win.webContents.send('lib-changed');
  return r;
});

// v23：阅读笔记（一条文献挂多条笔记）
ipcMain.handle('lib-add-note', (_e, info) => (info ? library.addNote(info.key, info.note || {}) : null));
ipcMain.handle('lib-update-note', (_e, info) => (info ? library.updateNote(info.key, info.id, info.patch || {}) : null));
ipcMain.handle('lib-remove-note', (_e, info) => (info ? library.removeNote(info.key, info.id) : false));

// ---------- 设置 / 备份 / 数据目录 ----------
function translationRuntime() {
  const scriptDir = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'src') : __dirname;
  return { root: path.join(app.getPath('userData'), 'translation'), script: path.join(scriptDir, 'translate-layout.py') };
}

const managedMtran = require('./managed-mtran');
const { fastestTranslation } = require('./translation');
const readingTranslations = new Map();
function mtranRuntime(root) {
  return { root, executable: path.join(app.isPackaged ? process.resourcesPath
    : path.resolve(__dirname, '..', 'build', 'translation-payload'), 'mtran', 'mtranserver.exe') };
}

let readingWarmup;
ipcMain.on('warm-reading-translation', () => {
  if (!app.isPackaged || readingWarmup) return;
  readingWarmup = managedMtran.warm(mtranRuntime(translationRuntime().root)).catch(() => {});
});

function reviewedTranslationDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'reviewed-translations')
    : path.resolve(__dirname, '..', '..', 'output', 'pdf');
}

ipcMain.handle('translate-reading-text', async (_e, texts) => {
  if (!Array.isArray(texts)) return { error: '没有可翻译的段落。' };
  const runtime = translationRuntime();
  const options = mtranRuntime(runtime.root);
  const missing = texts.filter((text) => !readingTranslations.has(text));
  const argosReady = ['en-zh-1.9', 'en-zh-1.9-verified'].some((dir) =>
    fs.existsSync(path.join(runtime.root, 'models', dir, 'ready')));
  const result = missing.length ? await fastestTranslation(missing,
    (signal) => managedMtran.translate(missing, options, signal),
    () => documentTranslation.translateTexts(missing, runtime), argosReady ? 60 : 1200) : {};
  if (result.error) return result;
  missing.forEach((text, index) => {
    const target = result.translations?.[index];
    if (target) readingTranslations.set(text, target);
  });
  const translations = texts.map((text) => readingTranslations.get(text) || null);
  while (readingTranslations.size > 4000) readingTranslations.delete(readingTranslations.keys().next().value);
  return { translations, engine: result.engine };
});

ipcMain.handle('find-pdf-translation', async (_e, source) => {
  try {
    return await documentTranslation.findTranslation(source, { ...translationRuntime(), reviewed: reviewedTranslationDir() });
  } catch (_) { return null; }
});

ipcMain.handle('translate-english', async (_e, texts) => {
  const result = await require('./translation').translateEnglish(texts);
  if (!result.unavailable) return result;
  try { return await documentTranslation.translateTexts(texts, translationRuntime()); }
  catch (error) { return { error: error.message }; }
});
ipcMain.handle('translate-pdf-document', async (event, request) => {
  const source = typeof request === 'string' ? request : request?.path;
  const reviewed = reviewedTranslationDir();
  try {
    const translated = await documentTranslation.openOrTranslate(source, {
      ...translationRuntime(),
      reviewed,
      page: request?.page,
      status: (stage, details) => {
        if (!event.sender.isDestroyed()) event.sender.send('translate-pdf-status', { source, stage, ...details });
      },
    });
    if (request?.save === true) {
      const parent = BrowserWindow.fromWebContents(event.sender);
      const options = { defaultPath: path.join(path.dirname(source), path.parse(source).name + '（中文）.pdf'),
        filters: [{ name: 'PDF', extensions: ['pdf'] }] };
      const result = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options));
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      const sameFile = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
      const destination = await fs.promises.realpath(result.filePath).catch(() => path.resolve(result.filePath));
      if (sameFile(destination, await fs.promises.realpath(source))) throw new Error('请选择与原 PDF 不同的保存位置。');
      if (!sameFile(destination, await fs.promises.realpath(translated))) {
        atomicWrite(result.filePath, await fs.promises.readFile(translated));
      }
      return { ok: true, path: result.filePath };
    }
    return { ok: true, path: translated };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('settings-get', () => Object.assign({}, settings.get(), {
  dataDir: currentDataDir(), dataDirIsDefault: !appSettings.dataDir,
  userData: USER_DATA, settingsFile: settings.filePath(),
}));
ipcMain.handle('settings-set', (_e, patch) => {
  // 存储位置必须走 lib-choose-data-dir（涉及迁移/合并），这里只接受界面偏好
  const p = Object.assign({}, patch || {});
  delete p.dataDir;
  const r = settings.set(p);
  appSettings = settings.get();
  return Object.assign(r, { effective: settings.get(), dataDir: currentDataDir() });
});
ipcMain.handle('lib-backup', (_e, info) => {
  if (info && info.outPath) {
    try { return writeBackupTo(info.outPath); }
    catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
  }
  return backupViaDialog();
});
ipcMain.handle('lib-restore', (_e, info) => {
  if (info && info.path) return restoreFromFile(info.path);
  return restoreViaDialog();
});
ipcMain.handle('lib-choose-data-dir', (_e, info) => {
  if (info && info.path) return switchDataDir(info.path, info.mode || 'move');
  return chooseDataDirViaDialog();
});
ipcMain.handle('lib-open-data-dir', async () => {
  const err = await shell.openPath(currentDataDir());
  return { ok: !err, error: err || '' };
});

// ---------- 库级全文检索 (v11) ----------
// v27：一次搜索同时合并「全文索引 + 批注 / 摘录 + 阅读笔记」，
// 结果用 type 区分，UI 显示不同徽标；点击仍跳到对应页。
function makeSnippet(text, q, width) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const n = width || 96;
  if (!s) return '';
  // q 可以是 ast（query.js 解析结果）或普通字符串；锚点短语优先
  let needle = String(q || '');
  if (q && q.text) {
    const tok = q.text.find((t) => t.phrase) || q.text[0];
    needle = tok ? tok.t : '';
  }
  const i = s.toLowerCase().indexOf(String(needle).toLowerCase());
  if (i < 0) return s.slice(0, n) + (s.length > n ? '…' : '');
  const from = Math.max(0, i - Math.floor(n / 3));
  const to = Math.min(s.length, from + n);
  return (from > 0 ? '…' : '') + s.slice(from, to) + (to < s.length ? '…' : '');
}

function annotationResults(q, ast, byPath) {
  const A = ast || query.parseQuery(q);
  const out = [];
  for (const entry of readAnnotationBundle()) {
    const data = entry && entry.data;
    const p = data && data.path;
    if (!p) continue;
    const it = byPath ? byPath.get(p) : library.findItemByPath(p);
    if (!it || it.deletedAt) continue;
    for (const pg of Array.isArray(data.pages) ? data.pages : []) {
      const shapes = pg && Array.isArray(pg.shapes) ? pg.shapes : [];
      for (const [index, sh] of shapes.entries()) {
        if (!sh) continue;
        const text = [sh.text, sh.comment].filter(Boolean).join(' ').trim();
        if (!text) continue;
        const hay = query.fold(text);
        if (!query.matchText(hay, A)) continue;   // 短语 / 排除 / OR / 括号都在这
        out.push({
          key: it.key, title: it.title || '(无标题)', page: pg.page || 1,
          type: 'annotation', label: sh.comment ? '批注' : '摘录',
          annotationId: sh.id || legacyAnnoId(entry.name.replace(/\.json$/i, ''), pg.page || 0, index),
          snippet: makeSnippet(text, A), path: p,
          ...query.scoreText(hay, A),
        });
      }
    }
  }
  return out;
}

function noteResults(q, ast) {
  const A = ast || query.parseQuery(q);
  const out = [];
  for (const it of library.load().items) {
    if (it.deletedAt) continue;
    for (const n of it.notes || []) {
      const hay = [n.title, n.text].filter(Boolean).join(' ');
      if (!hay) continue;
      if (!query.matchText(query.fold(hay), A)) continue;
      out.push({
        key: it.key, title: it.title || '(无标题)', page: it.page || 1,
        type: 'note', label: '笔记', noteId: n.id,
        snippet: makeSnippet(hay, A), path: (it.attachment && it.attachment.path) || '',
        ...query.scoreText(query.fold(hay), A),
      });
    }
  }
  return out;
}

// v33：搜索支持分页与结果类型计数。
// 默认仍返回前 120 条（老行为），加 offset/limit 可以翻页；counts/total 覆盖全部命中，
// 不受本页条数限制——UI 用它显示「全部 / 文献 / 正文 / 批注 / 笔记」各自的命中数。
async function fulltextResults(queryRaw, opts) {
  const o = opts || {};
  const limit = Math.min(500, Math.max(1, Math.floor(+o.limit) || 120));
  const offset = Math.max(0, Math.floor(+o.offset) || 0);
  const ast = query.parseQuery(queryRaw);
  const hit = await search.search(queryRaw);
  const items = library.load().items;
  const byKey = new Map(items.map(it => [it.key, it]));
  const byPath = new Map();
  for (const it of items) if (!it.deletedAt && it.attachment && !byPath.has(it.attachment.path)) byPath.set(it.attachment.path, it);
  const out = [];
  const seen = new Set();
  const pageOf = (list) => {
    const total = list.length;
    const counts = {};
    for (const r of list) counts[r.type] = (counts[r.type] || 0) + 1;
    return { ok: true, query: ast.raw, results: list.slice(offset, offset + limit), stats: hit.stats, total, counts, offset, limit };
  };
  // 带字段限定（title:/author:/tag:…）时，正文命中还要过一遍条目字段；
  // 只有字段限定、没有正文词时，直接按条目级字段过滤出结果。
  const hasFields = ((ast.fieldTokens && ast.fieldTokens.length) || Object.keys(ast.fields || {}).length) > 0;
  const filterItem = (it) => query.matchFieldsNot(it, ast);
  if (hasFields && !ast.text.length) {
    for (const it of items) {
      if (it.deletedAt) continue;
      if (!query.matchFieldsNot(it, ast)) continue;
      const id = 'it:' + it.key;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        key: it.key, title: it.title || '(无标题)', page: it.page || 1,
        type: 'item', label: '条目',
        snippet: makeSnippet(query.itemHaystack(it), ast), path: (it.attachment && it.attachment.path) || '',
      });
    }
    return pageOf(out);
  }
  for (const r of hit.results) {
    const it = byPath.get(r.path);
    if (!it || it.deletedAt) continue;
    if (hasFields && !filterItem(it)) continue;
    const id = 'ft:' + it.key + ':' + r.page;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      key: it.key, title: it.title || '(无标题)', page: r.page,
      type: 'fulltext', label: '全文',
      snippet: r.snippet, count: r.count, score: r.score, path: r.path,
    });
  }
  if (String(queryRaw || '').trim()) {
    for (const r of annotationResults(queryRaw, ast, byPath)) {
      const it = byKey.get(r.key);
      if (hasFields && (!it || !query.matchFieldsNot(it, ast))) continue;
      const id = 'an:' + r.key + ':' + r.annotationId;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(r);
    }
  }
  if (String(queryRaw || '').trim()) {
    for (const r of noteResults(queryRaw, ast)) {
      const it = byKey.get(r.key);
      if (hasFields && (!it || !query.matchFieldsNot(it, ast))) continue;
      const id = 'nt:' + r.key + ':' + r.noteId;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(r);
    }
  }
  const priority = { note: 0, annotation: 1, fulltext: 2 };
  const compare = (a, b) => (b.score || 0) - (a.score || 0) || priority[a.type] - priority[b.type] || a.key.localeCompare(b.key) || a.page - b.page;
  out.sort(compare);
  // 饱和场景：正文先占满第一页时，批注 / 笔记会被挤掉（F05）。
  // 老做法是把各类最佳命中保留进前 120 条、丢掉被挤出的结果——只有一页时没问题，
  // 分页后丢掉的就再也看不到了。改成「交换」：把每个类型的最佳命中换进第一页末尾，
  // 被换出的结果放回原位置。整份 out 仍是同一批结果的排列，翻页不丢不重；
  // 第一页末尾的提升项按 compare 排序，保持页内得分单调。
  // 注意：这个置换必须与 offset 无关——每次调用都构建同一份置换序列，
  // 任何一页都是这份序列的切片；否则第二页会从原始排序取数，和第一页重叠。
  if (out.length > limit) {
    const promoted = [];
    for (const type of [...new Set(out.map(r => r.type))]) {
      const idx = out.findIndex(r => r.type === type);
      if (idx >= limit) promoted.push({ idx, item: out[idx] });
    }
    if (promoted.length && promoted.length < limit) {
      promoted.sort((a, b) => compare(a.item, b.item));
      const displaced = [];
      for (let s = 0; s < promoted.length; s++) displaced.push(out[limit - promoted.length + s]);
      for (let s = 0; s < promoted.length; s++) out[limit - promoted.length + s] = promoted[s].item;
      displaced.sort(compare);
      promoted.sort((a, b) => a.idx - b.idx);
      for (let s = 0; s < promoted.length; s++) out[promoted[s].idx] = displaced[s];
    }
  }
  return pageOf(out);
}
ipcMain.handle('lib-search-full', (_e, info) => fulltextResults(info && info.query, info));
ipcMain.handle('lib-ft-status', async () => {
  const items = library.summary().items.filter((x) => !x.deletedAt && x.attachment);
  const paths = items.map((x) => x.attachment.path);
  // 新鲜度在 worker 里批量比（每个条目都要 stat + 读索引头），主进程只收一串布尔
  const [s, fresh] = await Promise.all([search.stats(), search.freshness(paths)]);
  const freshCount = fresh.filter(Boolean).length;
  return Object.assign({}, s, {
    totalItems: items.length,
    indexedItems: freshCount,
    pending: items.length - freshCount,
    worker: search.modeOf(),
    queueing: search.pendingCount(),
  });
});
ipcMain.handle('lib-ft-index', async (_e, info) => {
  const items = library.summary().items;
  const res = await search.indexAll(items, { force: !!(info && info.force) });
  return Object.assign({ ok: true }, res, { status: await search.stats() });
});
ipcMain.handle('lib-ft-clear', async () => {
  const removed = await search.clear();
  return { ok: true, removed, status: await search.stats() };
});

// ---------- 元数据 / BibTeX / RIS / 查重 / 批量 / 智能收藏集 (v12) ----------
ipcMain.handle('lib-fetch-metadata', async (_e, info) => {
  const id = info && info.identifier;
  return metadata.fetchMetadata(id);
});

// v9：抓 PDF 全文（arXiv → Unpaywall → 直链/doi.org 依次尝试），成功就挂到条目上
ipcMain.handle('lib-fetch-pdf', async (_e, info) => {
  const key = String((info && info.key) || '').trim();
  const it = key ? library.findItem(key) : null;
  if (!it) return { ok: false, error: '条目不存在' };
  if (it.deletedAt) return { ok: false, error: '回收站里的条目不能抓取' };
  const custom = String((info && info.url) || '').trim();
  const st = settings.get();
  const src = {
    doi: typeof info.doi === 'string' ? info.doi.trim() : (it.doi || ''),
    arxivId: fetchpdf.arxivIdFromUrl(custom || (it.fields && it.fields.arxivId) || it.url || ''),
    url: custom || it.url || '',
    email: (st.fetchEmail || '').trim(),
    // 代理与链接解析器只从设置来：抓取参数里不接受，避免一条 IPC 就把请求引到任意地址
    proxy: (st.fetchProxy || '').trim(),
    openurl: (st.fetchOpenurl || '').trim(),
    // OpenURL 需要题录本身才能拼 ContextObject
    title: it.title || '',
    publication: it.publication || '',
    year: it.year || '',
    volume: it.volume || '',
    issue: it.issue || '',
    pages: it.pages || '',
  };
  if (!src.doi && !src.arxivId && !src.url) {
    return { ok: false, error: '这条文献没有 DOI / arXiv / 链接，先在详情里补一个再抓' };
  }
  const dir = path.join(currentDataDir(), 'attachments');
  const dest = path.join(dir, key + '.pdf');
  const r = await fetchpdf.fetchToFile(src, dest, { timeout: (info && info.timeout) || undefined });
  if (!r.ok) return Object.assign({ ok: false }, r, { sources: src });
  try {
    const updated = library.setAttachment(key, r.path);
    search.scheduleIndex(updated);
    if (win) win.webContents.send('lib-changed');
  } catch (err) {
    return { ok: false, error: '下载成功但挂载失败：' + (err && err.message ? err.message : err) };
  }
  return { ok: true, path: r.path, source: r.source, bytes: r.bytes, tried: r.tried };
});

// v31：批量抓取。选中多条 → 依次抓，进度实时回传渲染层；可中途取消。
let fetchBatchAbort = false;
ipcMain.handle('lib-fetch-pdf-batch-cancel', () => {
  fetchBatchAbort = true;
  return { ok: true };
});

ipcMain.handle('lib-fetch-pdf-batch', async (_e, info) => {
  const keys = Array.isArray(info && info.keys)
    ? info.keys.map((k) => String(k == null ? '' : k)).filter(Boolean)
    : [];
  if (!keys.length) return { ok: false, error: '没有选中条目' };
  const force = !!(info && info.force);
  const st = settings.get();
  const email = (st.fetchEmail || '').trim();
  const proxy = (st.fetchProxy || '').trim();
  const openurl = (st.fetchOpenurl || '').trim();
  const dir = path.join(currentDataDir(), 'attachments');
  fetchBatchAbort = false;

  const total = keys.length;
  const results = [];
  let done = 0, fetched = 0, failed = 0, skipped = 0, aborted = false;

  const emit = (rec) => {
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send('lib-fetch-pdf-progress',
        Object.assign({ done, total, fetched, failed, skipped }, rec));
    } catch (_) {}
  };

  for (let i = 0; i < keys.length; i++) {
    if (fetchBatchAbort) { aborted = true; break; }
    const key = keys[i];
    const it = library.findItem(key);
    const rec = { key, index: i + 1, total, title: (it && it.title) || '' };

    if (!it) {
      rec.status = 'failed'; rec.error = '条目不存在'; failed++;
    } else if (it.deletedAt) {
      rec.status = 'skipped'; rec.error = '回收站里的条目'; skipped++;
    } else if (!force && it.attachment && it.attachment.path && fs.existsSync(it.attachment.path)) {
      rec.status = 'skipped'; rec.error = '已有附件'; skipped++;
    } else {
      const src = {
        doi: it.doi || '',
        arxivId: fetchpdf.arxivIdFromUrl((it.fields && it.fields.arxivId) || it.url || ''),
        url: it.url || '',
        email,
        proxy,
        openurl,
        title: it.title || '',
        publication: it.publication || '',
        year: it.year || '',
        volume: it.volume || '',
        issue: it.issue || '',
        pages: it.pages || '',
      };
      if (!src.doi && !src.arxivId && !src.url) {
        rec.status = 'skipped'; rec.error = '没有 DOI / arXiv / 链接'; skipped++;
      } else {
        let r;
        try {
          r = await fetchpdf.fetchToFile(src, path.join(dir, key + '.pdf'), {});
        } catch (err) {
          r = { ok: false, error: String(err && err.message ? err.message : err) };
        }
        if (r.ok) {
          try {
            const updated = library.setAttachment(key, r.path);
            search.scheduleIndex(updated);
            rec.status = 'ok'; rec.source = r.source; rec.bytes = r.bytes; fetched++;
          } catch (err) {
            rec.status = 'failed';
            rec.error = '下载成功但挂载失败：' + (err && err.message ? err.message : err);
            failed++;
          }
        } else {
          rec.status = 'failed'; rec.error = r.error || '抓取失败'; failed++;
        }
      }
    }
    done++;
    results.push(rec);
    emit(rec);
  }

  if (fetched && win && !win.isDestroyed()) win.webContents.send('lib-changed');
  return { ok: true, total, done, fetched, failed, skipped, aborted, results };
});

// v31：网页快照。把条目网址在隐藏窗口里打开，存成 HTML + 首屏 PNG，链接烂了也能回看。
ipcMain.handle('lib-snapshot', async (_e, info) => {
  const key = String((info && info.key) || '').trim();
  const it = key ? library.findItem(key) : null;
  if (!it) return { ok: false, error: '条目不存在' };
  const url = String((info && info.url) || it.url || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '这条文献没有可以快照的网址（先在详情里填 URL）' };

  const dir = path.join(currentDataDir(), 'snapshots');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  const htmlPath = path.join(dir, key + '.html');
  const pngPath = path.join(dir, key + '.png');

  const snapWin = new BrowserWindow({
    show: false, width: 1280, height: 900,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: 'trove-snapshot',
      images: true,
      javascript: true,
    },
  });
  try {
    snapWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    try {
      snapWin.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    } catch (_) {}
    let loadTimer = null;
    try {
      await Promise.race([
        snapWin.loadURL(url),
        new Promise((_, reject) => {
          loadTimer = setTimeout(() => reject(new Error('打开网页超时（30 秒）')), 30000);
        }),
      ]);
    } finally {
      if (loadTimer) clearTimeout(loadTimer);
    }
    await new Promise((r) => setTimeout(r, 1200));   // 给动态内容一点渲染时间

    // Electron 31 的 webContents.savePage 在隐藏窗口里会静默返回 false（三种格式都失败），
    // 改用 DevTools 协议的 Page.captureSnapshot 拿单文件 MHTML；再退一步只存 DOM HTML。
    let saved = false, saveErr = '', savePath = '';
    const mhtmlPath = path.join(dir, key + '.mhtml');
    try {
      const dbg = snapWin.webContents.debugger;
      try {
        if (!dbg.isAttached()) dbg.attach('1.3');
        await dbg.sendCommand('Page.enable');
        const shot = await dbg.sendCommand('Page.captureSnapshot', { format: 'mhtml' });
        if (shot && shot.data && shot.data.length > 20) {
          fs.writeFileSync(mhtmlPath, shot.data, 'utf8');
          saved = true;
          savePath = mhtmlPath;
        }
      } finally {
        try { if (dbg.isAttached()) dbg.detach(); } catch (_) {}
      }
    } catch (err) {
      saveErr = String(err && err.message ? err.message : err);
    }
    if (!saved) {
      try {
        const html = await snapWin.webContents.executeJavaScript('document.documentElement.outerHTML', true);
        if (html && html.length > 50) {
          fs.writeFileSync(htmlPath, html, 'utf8');
          saved = true;
          savePath = htmlPath;
        }
      } catch (err) {
        saveErr = saveErr || String(err && err.message ? err.message : err);
      }
    }
    let png = '';
    try {
      const img = await snapWin.webContents.capturePage();
      if (img && !img.isEmpty()) { fs.writeFileSync(pngPath, img.toPNG()); png = pngPath; }
    } catch (_) {}

    if (!saved) {
      return { ok: false, error: '快照没写下来' + (saveErr ? '：' + saveErr : '（页面内容为空）') };
    }
    const snapshot = { path: savePath, png, url, at: Date.now() };
    library.setSnapshot(key, snapshot);
    if (win && !win.isDestroyed()) win.webContents.send('lib-changed');
    return { ok: true, snapshot };
  } catch (err) {
    return { ok: false, error: '快照失败：' + (err && err.message ? err.message : err) };
  } finally {
    try { snapWin.destroy(); } catch (_) {}
  }
});

// 用系统默认程序打开快照（.mhtml 归浏览器管；不能走 open-path，那条只认应用自己支持的文档格式）
ipcMain.handle('lib-open-snapshot', async (_e, info) => {
  const key = String((info && info.key) || '').trim();
  const it = key ? library.findItem(key) : null;
  const p = it && it.snapshot && it.snapshot.path ? it.snapshot.path : '';
  if (!p || !fs.existsSync(p)) return { ok: false, error: '快照文件不存在（可能被清理了）' };
  const err = await shell.openPath(p);
  return err ? { ok: false, error: err } : { ok: true };
});

// v1.6：把题录写进 PDF 自身。默认另存副本——写 PDF 二进制不是无损操作，
// 一次失败就可能让原文档打不开，和「删除只改索引、绝不删原始文档」是同一条原则。
ipcMain.handle('lib-write-pdf-meta', async (_e, info) => {
  const key = String((info && info.key) || '').trim();
  const it = key ? library.findItem(key) : null;
  if (!it) return { ok: false, error: '条目不存在' };
  if (it.deletedAt) return { ok: false, error: '回收站里的条目不能写元数据' };
  const src = it.attachment && it.attachment.path;
  if (!src || !fs.existsSync(src)) return { ok: false, error: '这条条目没有可用的 PDF 附件' };
  const r = await PdfWrite.writeToCopy(it, src, (info && info.outPath) || '');
  if (r.ok) appState.lastDir = path.dirname(r.path);
  return r;
});

ipcMain.handle('lib-import-refs', (_e, info) => {
  if (info && typeof info.text === 'string') {
    try {
      const parsed = formats.parseRefs(info.text, info.name || 'import.bib');
      resolveRefAttachments(parsed.records, info.name || '');
      const res = library.importItems(parsed.records);
      if (win) win.webContents.send('lib-changed');
      return Object.assign({ ok: true, format: parsed.format, parsed: parsed.records.length }, res);
    } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
  }
  return importRefsViaDialog();
});
ipcMain.handle('lib-export-refs', (_e, info) => {
  if (info && info.outPath) return exportRefsTo(info.outPath, info.format);
  return exportRefsViaDialog();
});

// ---------- CSL 用户样式（v32） ----------
// 放在 <数据目录>/styles/*.csl：导入时复制一份过去，启动时扫描，换数据目录也能跟着走。
function cslStyleDir() { return path.join(currentDataDir(), 'styles'); }

function cslSafeId(value) {
  return String(value == null ? '' : value)
    .replace(/^csl:/i, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64);
}

// 只返回能解析、且有 bibliography 的样式；坏文件跳过，避免一份坏样式让整张列表消失。
function listUserCslStyles() {
  const dir = cslStyleDir();
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.csl$/i.test(f)).sort(); }
  catch (_) { return { ok: true, styles: [] }; }
  const styles = [];
  for (const file of files) {
    try {
      const xml = fs.readFileSync(path.join(dir, file), 'utf8');
      const style = Csl.parseStyle(xml, { id: file.replace(/\.csl$/i, '') });
      if (!style.bibliography) continue;
      styles.push({ id: style.id, label: style.label, xml, warnings: style.warnings });
    } catch (err) {
      console.warn('[csl] 跳过无效样式', file, err && err.message ? err.message : err);
    }
  }
  return { ok: true, styles };
}

ipcMain.handle('csl-styles', () => listUserCslStyles());

ipcMain.handle('csl-import', async () => {
  if (!win) return { ok: false, error: '窗口不可用' };
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '导入 CSL 样式',
    filters: [{ name: 'CSL 样式', extensions: ['csl'] }],
    properties: ['openFile'],
    defaultPath: appState.lastDir || undefined,
  });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  const src = filePaths[0];
  let xml;
  try {
    const st = fs.statSync(src);
    if (st.size > 5 * 1024 * 1024) return { ok: false, error: '文件过大（超过 5 MB）' };
    xml = fs.readFileSync(src, 'utf8');
  } catch (err) { return { ok: false, error: '读取失败：' + (err && err.message ? err.message : err) }; }

  let style;
  try { style = Csl.parseStyle(xml); }
  catch (err) { return { ok: false, error: '不是有效的 CSL：' + (err && err.message ? err.message : err) }; }
  if (!style.bibliography) return { ok: false, error: '该样式没有 bibliography 定义，不能生成参考文献表' };

  const id = cslSafeId(style.id) || ('style-' + Date.now().toString(36));
  const dir = cslStyleDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.csl'), xml, 'utf8');
  } catch (err) {
    return { ok: false, error: '保存失败：' + (err && err.message ? err.message : err) };
  }
  appState.lastDir = path.dirname(src);
  saveWindowState(appState);
  return Object.assign({ ok: true, id, label: style.label, warnings: style.warnings }, listUserCslStyles());
});

// 删除用户样式（目前界面只在数据目录里手动删，IPC 留给脚本/后续入口用）
ipcMain.handle('csl-remove', (_e, info) => {
  const id = cslSafeId(info && info.id);
  if (!id) return { ok: false, error: '无效的样式 id' };
  try { fs.unlinkSync(path.join(cslStyleDir(), id + '.csl')); }
  catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return { ok: false, error: '删除失败：' + (err && err.message ? err.message : err) };
    }
  }
  return Object.assign({ ok: true }, listUserCslStyles());
});
// 渲染层已经拼好的文本（目前是参考文献表）落盘。
// 文件对话框留在主进程，渲染层只传 text / format / 建议文件名。
ipcMain.handle('save-text', async (_e, info) => {
  if (!info || typeof info.text !== 'string' || !info.text.trim()) {
    return { ok: false, error: '没有可保存的内容' };
  }
  if (info.outPath) {
    try {
      atomicWrite(String(info.outPath), info.text);
      return { ok: true, path: String(info.outPath), bytes: Buffer.byteLength(info.text) };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  }
  // html / word / rtf 的正文由渲染层的 bib.js 拼好，主进程只负责挑对扩展名和过滤器。
  // word 存的是 .doc（内容是 HTML），Word 能直接打开并保留编号与缩进；rtf 是真正的 RTF 源码。
  const FMT_EXT = { markdown: 'md', text: 'txt', html: 'html', word: 'doc', rtf: 'rtf' };
  const FMT_FILTERS = {
    markdown: [{ name: 'Markdown', extensions: ['md'] }, { name: '纯文本', extensions: ['txt'] }],
    text: [{ name: '纯文本', extensions: ['txt'] }, { name: 'Markdown', extensions: ['md'] }],
    html: [{ name: '网页', extensions: ['html'] }, { name: 'Word 文档', extensions: ['doc'] }],
    word: [{ name: 'Word 文档', extensions: ['doc'] }, { name: '网页', extensions: ['html'] }],
    rtf: [{ name: 'RTF 文档', extensions: ['rtf'] }, { name: 'Word 文档', extensions: ['doc'] }],
  };
  const fmt = FMT_EXT[String(info.format)] ? String(info.format) : 'markdown';
  const base = String(info.defaultName || ('Trove-参考文献-' + new Date().toISOString().slice(0, 10)))
    .replace(/[\\/:*?"<>|]/g, '-').replace(/\.(md|txt|html|doc|rtf)$/i, '');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: String(info.title || '保存参考文献表'),
    defaultPath: path.join(appState.lastBackupDir || '', base + '.' + FMT_EXT[fmt]),
    filters: FMT_FILTERS[fmt],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  try {
    atomicWrite(filePath, info.text);
    appState.lastBackupDir = path.dirname(filePath);
    saveWindowState(appState);
    return { ok: true, path: filePath, bytes: Buffer.byteLength(info.text) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});
ipcMain.handle('lib-duplicates', () => ({ groups: library.findDuplicates() }));
ipcMain.handle('lib-merge-items', (_e, info) => {
  const kept = library.mergeItems(info && info.keepKey, (info && info.otherKeys) || []);
  if (win) win.webContents.send('lib-changed');
  return { ok: !!kept, item: kept };
});
ipcMain.handle('lib-bulk-update', (_e, info) => {
  const r = library.bulkUpdate((info && info.keys) || [], (info && info.patch) || {});
  if (win) win.webContents.send('lib-changed');
  return Object.assign({ ok: true }, r);
});
ipcMain.handle('lib-trash-items', (_e, info) => {
  const r = library.trashItems((info && info.keys) || []);
  return Object.assign({ ok: true }, r);
});
ipcMain.handle('lib-add-search', (_e, info) => {
  // 第三参数是条件检索的条件数组（v35）；老调用方只传 name / query 时等价于串式检索
  const spec = (info && info.spec) || null;
  const x = library.addSearch(info && info.name, info && info.query, spec);
  return { ok: !!x, search: x };
});
ipcMain.handle('lib-remove-search', (_e, info) => ({ ok: library.removeSearch(info && info.id) }));

// 在资源管理器里定位附件；附件已丢失时返回明确的错误而不是静默无反应
ipcMain.handle('lib-reveal-item', (_e, info) => {
  const it = info && library.findItem(info.key);
  if (!it || !it.attachment) return { ok: false, error: '条目无附件' };
  if (!fs.existsSync(it.attachment.path)) return { ok: false, error: '文件已移动或删除' };
  shell.showItemInFolder(it.attachment.path);
  return { ok: true, path: it.attachment.path };
});

// 对照视图的候选文献：库里有现存 PDF 的条目。只回标题/作者/年份/路径，不读文件内容。
ipcMain.handle('lib-pdf-list', () => {
  try {
    const items = library.summary().items
      .filter((x) => !x.deletedAt && x.attachment && /\.pdf$/i.test(x.attachment.path) && fs.existsSync(x.attachment.path))
      .map((x) => ({
        key: x.key,
        title: x.title || '(无标题)',
        path: x.attachment.path,
        year: x.year || '',
        authors: (x.creators || [])
          .filter((c) => c && c.creatorType !== 'editor')
          .map((c) => c.lastName || c.firstName)
          .filter(Boolean).slice(0, 3).join('、'),
      }));
    return { ok: true, items };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err), items: [] };
  }
});

/*
 * 把条目指向新的附件路径：合并旧标注 sidecar、改写库索引、重建全文索引。
 * 从「手动重新定位」与「指纹自动找回」两条路共用，避免两处各写一遍事务。
 */
function relinkItemToPath(it, newPath) {
  const oldPath = it.attachment && it.attachment.path;
  const tx = new resources.FileTransaction();
  try {
    if (!fs.existsSync(newPath)) throw new Error('选择的文件不存在');
    const oldAnno = oldPath && annoFileFor(oldPath), newAnno = annoFileFor(newPath);
    if (oldAnno && oldAnno !== newAnno && fs.existsSync(oldAnno)) {
      const sourceState = sidecar.readPath(oldAnno);
      const targetState = sidecar.readPath(newAnno);
      if (sourceState.status !== 'ok') throw new Error(sourceState.error || '原标注文件不可读');
      if (targetState.status === 'broken') throw new Error(targetState.error);
      const source = sourceState.data;
      const target = targetState.data || {};
      target.pages = target.pages || [];
      for (const pg of source.pages || []) {
        let dest = target.pages.find((p) => p.page === pg.page);
        if (!dest) { dest = { page: pg.page, shapes: [] }; target.pages.push(dest); }
        for (const shape of pg.shapes || []) {
          const existing = shape.id && dest.shapes.find((s) => s.id === shape.id);
          if (existing && JSON.stringify(existing) !== JSON.stringify(shape)) throw new Error('目标附件包含同 id 的不同标注，已保留原关联');
          if (!existing) dest.shapes.push(shape);
        }
      }
      const bookmarks = new Map();
      for (const list of [source.bookmarks, target.bookmarks]) {
        for (const bookmark of Array.isArray(list) ? list : []) {
          if (bookmark && Number.isInteger(bookmark.page) && bookmark.page > 0) bookmarks.set(bookmark.page, bookmark);
        }
      }
      if (bookmarks.size) target.bookmarks = Array.from(bookmarks.values()).sort((a, b) => a.page - b.page);
      if (source.manualRefs || target.manualRefs) target.manualRefs = { ...source.manualRefs, ...target.manualRefs };
      const pendingIds = { ...pendingIdsOf(source), ...pendingIdsOf(target) };
      if (Object.keys(pendingIds).length) target.pendingIds = pendingIds;
      target.path = newPath; target.saved = Date.now();
      tx.add(newAnno, JSON.stringify(target)); // 原标注仍保留，其他引用旧附件的条目不受影响。
    }
    const store = library.exportStore();
    const updated = store.items.find((x) => x.key === it.key);
    updated.attachment = {
      path: newPath,
      name: path.basename(newPath),
      fingerprint: fingerprint.fingerprintOf(newPath),
    };
    updated.updated = Date.now();
    tx.add(library.filePath(), JSON.stringify(store));
    tx.commit(); library.resetCache();
    search.scheduleIndex(updated);
    return { ok: true, item: library.summary().items.find((x) => x.key === it.key) };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    tx.dispose();
  }
}

// 同一个目录里找「像是原来那个文件」的候选：先比指纹，没有指纹再比文件名。
// 只扫原目录一层——全盘扫描太慢，用户真要大范围找回时走「扫描文件夹找回」。
function findInSameDir(it) {
  const oldPath = it.attachment && it.attachment.path;
  if (!oldPath) return '';
  const dir = path.dirname(oldPath);
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return ''; }
  const cands = entries
    .filter((e) => e.isFile() && docconvert.isSupported(path.join(dir, e.name)))
    .map((e) => path.join(dir, e.name))
    .filter((p) => path.resolve(p) !== path.resolve(oldPath));
  if (!cands.length) return '';
  if (it.attachment.fingerprint) {
    const hit = fingerprint.matchByFingerprint([{ key: it.key, fingerprint: it.attachment.fingerprint }], cands);
    if (hit.length) return hit[0].path;
  }
  // 没有指纹时才退到同名匹配：同目录同名基本就是同一个文件（大小写改名 / 同步盘回写）
  const byName = fingerprint.matchByBasename([{ key: it.key, name: it.attachment.name || path.basename(oldPath) }], cands);
  return byName.length ? byName[0].path : '';
}

// 附件被移动/改名后重新定位：只更新库索引里的路径，原文件不动
ipcMain.handle('lib-relink-item', async (_e, info) => {
  const it = info && library.findItem(info.key);
  if (!it) return { ok: false, error: '条目不存在' };
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '重新定位附件',
    filters: [
      { name: '所有支持的文档', extensions: [...docconvert.SUPPORTED_EXTS] },
      { name: '所有文件', extensions: ['*'] },
    ],
    properties: ['openFile'],
    defaultPath: it.attachment && fs.existsSync(path.dirname(it.attachment.path))
      ? it.attachment.path : (appState.lastDir || undefined),
  });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  return relinkItemToPath(it, path.resolve(filePaths[0]));
});

/*
 * 扫描一个文件夹，把「失联的附件」按指纹批量认回来。
 * 只处理有指纹的条目：没有指纹就没法证明是同一个文件，宁可让用户手动选，
 * 也不要按文件名把不相干的文件错挂上去。
 */
ipcMain.handle('lib-relink-scan', async (_e, info) => {
  let dir = info && info.dir ? path.resolve(info.dir) : '';
  if (!dir) {
    const r = await dialog.showOpenDialog(win, {
      title: '选择要扫描的文件夹（找回归档 / 整理后移动的附件）',
      properties: ['openDirectory'],
      defaultPath: appState.lastDir || undefined,
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    dir = r.filePaths[0];
  }
  if (!fs.existsSync(dir)) return { ok: false, error: '文件夹不存在' };
  const missing = library.summary().items.filter((x) => !x.deletedAt
    && x.attachment && x.attachment.path && !fs.existsSync(x.attachment.path));
  if (!missing.length) return { ok: true, scanned: 0, missing: 0, relinked: 0, details: [], message: '没有失联的附件' };
  const targets = missing
    .filter((x) => x.attachment.fingerprint)
    .map((x) => ({ key: x.key, fingerprint: x.attachment.fingerprint }));
  if (!targets.length) {
    return { ok: true, scanned: 0, missing: missing.length, relinked: 0, details: [], message: '这些条目没有指纹记录，请用「重新定位…」手动选择' };
  }
  const candidates = fingerprint.walkFiles(dir, {
    exts: [...docconvert.SUPPORTED_EXTS], maxDepth: 4, maxFiles: 8000,
  });
  const matches = fingerprint.matchByFingerprint(targets, candidates);
  const details = [];
  for (const m of matches) {
    const it = library.findItem(m.key);
    if (!it) continue;
    const r = relinkItemToPath(it, m.path);
    details.push({ key: m.key, title: it.title, path: m.path, ok: !!r.ok, error: r.ok ? '' : r.error });
  }
  if (win && matches.length) win.webContents.send('lib-changed');
  return {
    ok: true,
    dir,
    scanned: candidates.length,
    missing: missing.length,
    relinked: details.filter((d) => d.ok).length,
    details,
  };
});

// ---------- 标注自动保存 / 恢复（按文件路径，userData/annotations/<hash>.json） ----------
/*
 * 物理 sidecar 定位与「在途请求归属」必须分开（J01 / J02）。
 *
 * 上一轮把「改名历史」做成全局路径别名，让 annoFileFor 隐式跟随，结果：
 *   · A→B→A 时，第二次准备阶段把 hash(A) 误判成 hash(B)，返回 same，标注留在 B；
 *   · 旧路径 A 被一份新 PDF 复用时，新文档读到了 B 的标注，新笔迹也写进 B。
 * 路径不是文档身份：同一个路径在不同时刻可以是两份完全不同的文件。
 *
 * 现在 annoFileFor 恢复为纯函数（给什么路径就算什么 hash），prepare / finish /
 * rollback / journal / recovery / 普通加载都只认真实路径。改名往返会真的把
 * sidecar 从 B 搬回 A。
 *
 * 唯一还需要「跟随改名」的是**已经发出、还没落地**的请求：它们带着发起时的旧路径，
 * 但属于同一份已打开的文档。为此给每份打开的文档一个会话 id，渲染层在读写请求里
 * 带上它；主进程只在「sessionId 匹配 + 发起路径属于该会话自己走过的路径」时，
 * 才把这次请求解析到会话当前路径。复用旧路径的新文档有新的 sessionId，绝不会被认领。
 */
const annoSessions = new Map();
function pathKey(p) {
  // 空串不能走 path.resolve（它会变成 cwd，等于凭空造出一个路径）
  if (!p) return '';
  const r = path.resolve(String(p));
  return process.platform === 'win32' ? r.toLowerCase() : r;
}
function registerAnnoSession(info) {
  const id = String((info && info.id) || '');
  if (!id) return { ok: false };
  if (info.closed) { annoSessions.delete(id); return { ok: true }; }
  const p = String(info.path || '');
  if (!p) return { ok: false };
  let sess = annoSessions.get(id);
  if (!sess) { sess = { path: p, paths: new Set(), at: Date.now() }; annoSessions.set(id, sess); }
  sess.path = p;
  sess.paths.add(pathKey(p));
  sess.at = Date.now();
  // 只保留最近的会话；正常只会同时有「打开的标签」这么多
  if (annoSessions.size > 64) {
    const all = [...annoSessions.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [k] of all.slice(0, annoSessions.size - 64)) annoSessions.delete(k);
  }
  return { ok: true };
}
function noteRenameForSessions(oldPath, newPath) {
  if (!oldPath || !newPath) return;
  const from = pathKey(oldPath);
  for (const sess of annoSessions.values()) {
    if (pathKey(sess.path) === from) {
      sess.path = newPath;
      sess.paths.add(pathKey(newPath));
    }
  }
}
// 返回 null 表示「这不是一份在途的已改名文档请求」，调用方老老实实用 info.path。
function resolveSessionPath(info) {
  const sent = String((info && info.path) || '');
  const id = info && info.sessionId;
  if (!sent || !id) return null;
  const sess = annoSessions.get(String(id));
  if (!sess) return null;
  const k = pathKey(sent);
  if (k === pathKey(sess.path)) return sess.path;
  if (sess.paths.has(k)) return sess.path;
  return null;
}
// 所有标注 / 书签 IPC 的统一入口：先问会话，问不到就用调用方给的路径。
// 这是**唯一**允许「跟随改名」的地方，且只对被同一份文档明确认领的请求生效。
function livePathOf(info) {
  const sent = String((info && info.path) || '');
  if (!sent) return '';
  return resolveSessionPath(info) || sent;
}
// 渲染层用 send 登记（不阻塞、且与随后的标注读写保持同一发送顺序）
ipcMain.on('anno-session', (_e, info) => { registerAnnoSession(info); });

// 纯函数：不查会话、不查改名历史，输入确定路径就得到固定 hash 文件。
function annoFileFor(filePath) {
  const h = crypto.createHash('sha1').update(path.resolve(filePath)).digest('hex').slice(0, 20);
  const dir = path.join(app.getPath('userData'), 'annotations');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, h + '.json');
}

// 读 sidecar 的结果必须分三种，不能一律 catch 成 null：
//   missing —— 文件不存在，这份文档确实从没标注过，保存 / 归档都按空处理；
//   ok      —— 读到了，可以放心合并（书签、标签都在里面）；
//   broken  —— 存在但读不出来（权限、磁盘错误、JSON 截断、pages 不是数组）。
// 以前全归成 null，于是「读不出来」被当成「没有标注」，下一次保存用空数组把
// 还能人工修复的原文件直接覆盖掉，归档也顺理成章地读到一份合法空数据（第五 / 六轮审核 R6-01）。
// 本轮起这套策略收进 SidecarStore，图片标注 / 编辑标注 / ID 回写都走同一个入口。
const sidecar = createSidecarStore({
  fileFor: annoFileFor,
  atomicWrite,
  atomicCreate,
  backupNameFor: annoBackupNameFor,
});

function readAnnoSidecar(filePath) {
  const r = sidecar.read(filePath);
  return { status: r.status, data: r.data, annoPath: r.file || '', error: r.error };
}

// ---------- 标注稳定 id（数据层 v8 的地基） ----------
// v7 及更早的标注 id 是「文件 hash:页码:本页下标」——删掉中间一条，后面所有标注的
// 下标都往前挪，库里按 id 存的标签就串到别的标注上了。所以每条标注真身上必须带一个
// 不随顺序变化的 id；老标注首次读到时补齐并回写文件，标签键跟着一次性重映射。
function genAnnoId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i++) s += alphabet[bytes[i] % alphabet.length];
  return 'a' + s;
}

/*
 * 老标注的位置式 id（file hash:页码:本页下标）→ 稳定 id。
 *
 * 稳定 id 必须是「就算这次没写进文件也不变」的：之前用随机 id，写盘失败后下一次读取
 * 又生成一个新 id，库里却已经被重映射到第一次那个永远不存在的 id 上（R01）。
 * 这里用内容无关的确定性推导，同一个位置永远得到同一个 id，重试与并发读取都幂等。
 */
function legacyAnnoId(fileId, page, index) {
  const h = crypto.createHash('sha1').update(String(fileId) + ':' + String(page) + ':' + String(index)).digest('hex');
  return 'a' + h.slice(0, 10);
}

/*
 * 给一份标注文件的所有形状补齐 id（只改内存，不写盘），返回 { changed, map: {旧id: 新id} }。
 * 落盘与迁移由 migrateAnnoIds 统一负责：调用方千万别拿这里的 map 直接重映射库索引，
 * 那要等 id 真的写进文件之后（否则标签会挂到磁盘上并不存在的 id 上）。
 */
function ensureAnnoIds(obj, fileId) {
  const map = {};
  let changed = false;
  const pages = Array.isArray(obj && obj.pages) ? obj.pages : [];
  pages.forEach((pg) => {
    const shapes = (pg && Array.isArray(pg.shapes)) ? pg.shapes : [];
    shapes.forEach((sh, i) => {
      if (!sh || typeof sh !== 'object') return;
      if (sh.id) return;
      sh.id = legacyAnnoId(fileId, pg.page || 0, i);
      changed = true;
      const oldId = fileId + ':' + (pg.page || 0) + ':' + i;
      map[oldId] = sh.id;
    });
  });
  return { changed, map };
}

/*
 * 待迁移映射（旧位置式 id → 稳定 id）存在 sidecar 的 pendingIds 字段里。
 *
 * 为什么存盘而不是只放内存：迁移要写两个文件（sidecar 与 library.json），跨文件没有事务。
 * 只要「sidecar 已换成新 id、库索引还没迁」这个窗口崩过一次（盘满、断电、权限），
 * 旧键上的标签就再也找不到对应形状了——而且下次加载时形状已经有 id，changed=false，
 * 原来的映射根本不会再产生（复查 F02）。把映射留在 sidecar 里，迁移就变成可重放的：
 * 下次加载 / 启动升级 / 用户点重试都能把第二半补上，成功后清空这个字段。
 */
function pendingIdsOf(obj) {
  const p = obj && obj.pendingIds;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return {};
  const out = {};
  for (const k of Object.keys(p)) {
    const v = String(p[k] == null ? '' : p[k]);
    if (v && v !== k) out[k] = v;
  }
  return out;
}

// 文件里现存的形状 id：重放时只迁「目标还在文件里」的映射，不给已删除的标注复活标签
function shapeIdSet(obj) {
  const set = new Set();
  const pages = Array.isArray(obj && obj.pages) ? obj.pages : [];
  for (const pg of pages) {
    for (const sh of (pg && Array.isArray(pg.shapes) ? pg.shapes : [])) {
      if (sh && sh.id) set.add(String(sh.id));
    }
  }
  return set;
}

// 把「本次补出来的映射 + 上次没迁完的映射」合并，并剪掉目标已不存在的
function pendingFor(obj, freshMap) {
  const prev = pendingIdsOf(obj);
  const alive = shapeIdSet(obj);
  const merged = Object.assign({}, prev, freshMap || {});
  for (const k of Object.keys(merged)) if (!alive.has(merged[k])) delete merged[k];
  return { prev, merged };
}

/*
 * 迁移计划：单文档加载与启动批量扫描共用这一份判断，规则只写一次（报告 §3）。
 * 没有新 ID、也没有待办映射时直接短路——不建形状 ID 集合，也不读整份文件做比对（报告 §4）。
 */
function planIdMigration(obj, fileId) {
  const res = ensureAnnoIds(obj, fileId);
  const prev = pendingIdsOf(obj);
  if (!res.changed && !Object.keys(prev).length) {
    return { changed: false, prev, merged: {}, todo: 0 };
  }
  const { merged } = pendingFor(obj, res.map);
  return { changed: res.changed, prev, merged, todo: Object.keys(merged).length };
}

/*
 * 把一份标注文件的 id 迁移走完，返回的是真话：
 *   migration: 'noop'           没有要迁的东西
 *              'ok'             两边都写成了
 *              'sidecar-failed' id 没写进文件（不能迁库索引，否则标签挂到空 id 上，R01）
 *              'library-failed' id 已落盘、待迁移映射也已存盘，但库索引写失败（可重试，F02）
 * 提交顺序：① 形状 id + pendingIds 一起写进 sidecar；② 写库索引；③ 清 pendingIds。
 * ②失败时①的 pendingIds 留在盘上，下次照着重放即可，重复执行是空操作。
 */
function migrateAnnoIds(file, obj) {
  const fileId = path.basename(file, '.json');
  const plan = planIdMigration(obj, fileId);         // 只补内存，不写盘
  const { prev, merged, changed: resChanged } = plan;
  const hadPending = Object.keys(prev).length > 0;
  const todo = plan.todo;
  if (!resChanged && !hadPending) return { migration: 'noop', map: {}, remapped: 0 };

  // ① sidecar：稳定 id 与待迁移映射一起落盘（这一步成功后，磁盘上不再有「无 id 的形状」）
  const pendingChanged = JSON.stringify(prev) !== JSON.stringify(merged);
  if (resChanged || pendingChanged) {
    if (todo) obj.pendingIds = merged; else delete obj.pendingIds;
    try {
      sidecar.writePath(file, obj);
    } catch (err) {
      if (todo) delete obj.pendingIds; else if (hadPending) obj.pendingIds = prev;
      return {
        migration: 'sidecar-failed', map: {}, remapped: 0,
        error: '标注文件写不进去，补 ID 没有落盘：' + String((err && (err.code || err.message)) || err),
      };
    }
  }
  if (!todo) return { migration: 'ok', map: {}, remapped: 0 };

  // ② 库索引：失败不再当成功（F02 的核心）
  let r;
  try { r = library.remapAnnoTags(merged) || { ok: false, error: '' }; }
  catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
  if (!r.ok) {
    return {
      migration: 'library-failed', map: merged, remapped: 0,
      error: '标注 ID 已写入文件，但库里的标签关联没能保存（' + (r.error || '写入失败') + '）；恢复后会自动重试',
    };
  }

  // ③ 清 pending：清不掉也无害（重放是空操作），但别让它一直留着
  delete obj.pendingIds;
  try { sidecar.writePath(file, obj); } catch (_) {}
  if (r.remapped && win) win.webContents.send('lib-changed');
  return { migration: 'ok', map: merged, remapped: r.remapped || 0 };
}

// 启动时跑一次：老标注补 id → 库里的标签键重映射到新 id。
// 规则与逐文档加载一致（pendingIds 先落盘、索引写成功才清），区别只是把多份文件的映射
// 攒起来一次写库，避免「每份文件都 load/save 一遍 library.json」。
function upgradeAnnoIds() {
  let dir = '';
  try { dir = annoDir(); } catch (_) { return { ok: false, upgraded: 0 }; }
  let files = [];
  try { files = fs.readdirSync(dir).filter(isActiveAnnoFile); } catch (_) { return { ok: false, upgraded: 0 }; }
  const union = {};
  const touched = [];         // 写进过 pendingIds 的文件：迁完要回去清
  const failed = [];
  let upgraded = 0;
  for (const f of files) {
    const full = path.join(dir, f);
    const st = sidecar.readPath(full);
    if (st.status !== 'ok') continue;
    const obj = st.data;
    const plan = planIdMigration(obj, f.replace(/\.json$/i, ''));
    const { prev, merged, changed: resChanged } = plan;
    const hadPending = Object.keys(prev).length > 0;
    const todo = plan.todo;
    if (!resChanged && !hadPending) continue;
    const pendingChanged = JSON.stringify(prev) !== JSON.stringify(merged);
    if (resChanged || pendingChanged) {
      if (todo) obj.pendingIds = merged; else delete obj.pendingIds;
      try {
        // 补 id 的回写也走原子替换：中途失败时原文件仍是可解析的旧内容
        sidecar.writePath(full, obj);
      } catch (err) {
        // 写不进文件就别迁库内关联：新 id 磁盘上没有，迁过去等于把标签弄丢（R01）
        if (todo) delete obj.pendingIds; else if (hadPending) obj.pendingIds = prev;
        failed.push(f);
        continue;
      }
      if (resChanged) upgraded++;
    }
    if (todo) { Object.assign(union, merged); touched.push({ full, obj }); }
  }

  let remapped = 0;
  let libraryFailed = false;
  if (Object.keys(union).length) {
    let r;
    try { r = library.remapAnnoTags(union) || { ok: false, error: '' }; }
    catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
    if (r.ok) remapped = r.remapped || 0;
    else { libraryFailed = true; console.warn('[anno] 标签关联没写进库：' + (r.error || '')); }
  }
  // 索引写成功才清 pendingIds；失败就留着，下次加载 / 启动再重放
  if (!libraryFailed) {
    for (const t of touched) {
      if (!t.obj.pendingIds) continue;
      delete t.obj.pendingIds;
      try { sidecar.writePath(t.full, t.obj); } catch (_) {}
    }
  }
  if (failed.length) console.warn('[anno] 有 ' + failed.length + ' 份标注文件补 ID 后写不回去，关联迁移已跳过：' + failed.slice(0, 3).join(', '));
  return { ok: !libraryFailed, upgraded, remapped, failed: failed.length, libraryFailed };
}
ipcMain.handle('anno-save', (_e, info) => {
  if (!info || !info.path) return false;
  // 这份文档若在本进程内改过名，在途的旧路径保存要落到新路径（I01 / J01）。
  // 复用旧路径的另一份文档有另一个 sessionId，不会被认领（J02）。
  const livePath = livePathOf(info);
  // 既存文件坏掉时，SidecarStore 不会拿内存里的空状态去覆盖它：那份文件里可能还留着
  // 能人工捞回的文字。只有渲染层明确带 force（用户点了「重建标注文件」并确认）才往下走，
  // 而且先按原样备份一份。
  const r = sidecar.update(livePath, (prev, st) => {
    // 空标注也落盘（用户清空后重开不应复活旧标注）——这是「正常读到过」的前提下才有意义
    const obj = { path: livePath, saved: Date.now(), pages: info.pages || [] };
    // 用户书签存在同一个 sidecar 里，标注保存不能把它们冲掉
    if (st.status === 'ok' && Array.isArray(prev.bookmarks)) obj.bookmarks = prev.bookmarks;
    if (st.status === 'ok' && prev.manualRefs) obj.manualRefs = prev.manualRefs;
    // 迁移中的待办映射也不能丢：它只在库索引写成功后才该被清（F02）。
    // 渲染层不认识这个字段，保存时按原样带过去，否则下一次加载就再也补不上第二半迁移。
    const pend = pendingIdsOf(st.status === 'ok' ? prev : null);
    if (Object.keys(pend).length) obj.pendingIds = pend;
    // 兜底：渲染层没带 id 的形状顺手补上（新建标注由渲染层生成 id，这里是保险）
    ensureAnnoIds(obj, '');
    return obj;
  }, { force: !!info.force });
  if (!r.ok) {
    if (r.code === 'broken') return { ok: false, broken: true, annoPath: r.file, error: r.error };
    return { error: r.error };
  }
  return r.backup ? { ok: true, backup: r.backup } : true;
});
// ---------- 用户书签（每份 PDF 一组，存标注 sidecar 的 bookmarks 字段） ----------
function readSidecarBookmarks(obj) {
  const list = Array.isArray(obj?.bookmarks) ? obj.bookmarks : [];
  return list
    .filter((b) => b && Number.isFinite(+b.page) && +b.page >= 1)
    .map((b) => ({ page: Math.floor(+b.page), at: Number.isFinite(+b.at) ? +b.at : 0, label: String(b.label || '').slice(0, 60) }))
    .sort((a, b) => a.page - b.page);
}

ipcMain.handle('bookmarks-load', (_e, info) => {
  const p = livePathOf(info);
  if (!p) return { ok: false, bookmarks: [] };
  // 书签和标注同住一个 sidecar：文件坏了要如实说出来，别让界面以为「一个书签都没有」
  const st = readAnnoSidecar(p);
  if (st.status === 'broken') return { ok: false, broken: true, bookmarks: [], annoPath: st.annoPath, error: st.error };
  const manualRefs = Object.fromEntries(Object.entries(st.data?.manualRefs || {}).map(([page, target]) => {
    const item = target?.key ? library.findItem(target.key) : null;
    return [page, { ...target, path: item?.attachment?.path || target?.path || '', title: item?.title || '' }];
  }));
  return { ok: true, broken: false, bookmarks: readSidecarBookmarks(st.data), manualRefs };
});

ipcMain.handle('manual-reference-save', (_e, info) => {
  const source = livePathOf(info);
  const page = info?.page;
  const target = info?.target;
  if (!source || !Number.isSafeInteger(page) || page < 1 ||
      (target && (!Number.isSafeInteger(target.page) || target.page < 1 ||
        typeof target.path !== 'string' || (target.path && (!path.isAbsolute(target.path) ||
          path.extname(target.path).toLowerCase() !== '.pdf'))))) return { ok: false, error: '对照位置无效' };
  const item = target?.path ? library.findItemByPath(target.path) : null;
  const reference = target ? { path: target.path, key: item?.key || '', page: target.page,
    offset: Math.max(0, Math.min(1, Number(target.offset) || 0)) } : null;
  const result = sidecar.update(source, (previous) => {
    const manualRefs = { ...previous?.manualRefs };
    if (reference) manualRefs[page] = reference;
    else delete manualRefs[page];
    return { ...previous, path: source, saved: Date.now(), pages: previous?.pages || [], manualRefs };
  });
  return result.ok ? { ok: true, reference } : { ok: false, error: result.error };
});

ipcMain.handle('bookmarks-save', (_e, info) => {
  const p = livePathOf(info);
  if (!p) return { ok: false, error: '没有文档路径' };
  const list = (Array.isArray(info.bookmarks) ? info.bookmarks : [])
    .filter((b) => b && Number.isFinite(+b.page) && +b.page >= 1)
    .map((b) => ({ page: Math.floor(+b.page), at: Number.isFinite(+b.at) && +b.at > 0 ? +b.at : Date.now(), label: String(b.label || '').slice(0, 60) }))
    .sort((a, b) => a.page - b.page);
  try {
    const st = readAnnoSidecar(p);
    // 与 anno-save 同一条底线：读不出来的原文件不能被一份空书签覆盖
    if (st.status === 'broken') {
      return { ok: false, broken: true, annoPath: st.annoPath, error: '标注文件已损坏，书签没有保存：' + st.error };
    }
    const obj = st.status === 'ok' ? st.data : {};
    obj.path = obj.path || p;
    obj.saved = Date.now();
    obj.bookmarks = list;
    if (!Array.isArray(obj.pages)) obj.pages = [];
    atomicWrite(annoFileFor(p), JSON.stringify(obj));
    return { ok: true, bookmarks: list };
  } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
});

ipcMain.handle('anno-load', (_e, info) => {
  // 改名期间发出的加载请求带着旧路径，但属于同一份文档：解析到它当前所在路径（J03）。
  const loadPath = livePathOf(info);
  if (!loadPath) return { ok: false, status: 'missing', pages: [], annoPath: '' };
  const st = readAnnoSidecar(loadPath);
  if (st.status === 'missing') return { ok: true, status: 'missing', pages: [], annoPath: st.annoPath };
  // 读不出来就如实上报：渲染层要据此禁止自动保存与归档，否则一次 flush 就把原文件换掉了。
  // 这里不回退成 []——「空」和「读失败」在界面上长得一模一样，那是最坏的一种失败方式。
  if (st.status === 'broken') {
    return { ok: false, status: 'broken', pages: [], annoPath: st.annoPath, error: st.error };
  }
  const file = st.annoPath;
  const obj = st.data;
  const pages = Array.isArray(obj.pages) ? obj.pages : [];
  // 老标注首次打开（或上次迁移没走完）：补 id → 写文件 → 迁库索引。
  // 三种结果都要如实带出去，渲染层据此决定「能不能保存 / 要不要重试」（R01、F02）。
  const mig = migrateAnnoIds(file, obj);
  if (mig.migration === 'sidecar-failed') {
    // 文件写不进去：标注照常显示（数据是读到的、可信），但**不迁移**库内标签关联。
    // 迁移了就会把标签挂到一个磁盘上并不存在的 id 上，重开即失联（R01）。
    // 用 migration:'failed' 让渲染层禁止自动保存；恢复写权限后点重试或重开文档即可完成。
    return { ok: true, status: 'ok', pages, annoPath: file, migration: 'failed', error: mig.error };
  }
  if (mig.migration === 'library-failed') {
    // id 已经在文件里了：标注能存、能改，只是库里的标签关联还挂在旧键上。
    // 报 library-failed 而不是 ok——报 ok 就等于告诉调用方「迁移完成」，而它并没有（F02）。
    return { ok: true, status: 'ok', pages, annoPath: file, migration: 'library-failed', error: mig.error };
  }
  return { ok: true, status: 'ok', pages, annoPath: file, migration: 'ok', remapped: mig.remapped || 0 };
});

// 重试迁移（保存前自动跑一次，也给界面上的「重试」按钮用）。
// 只处理这一个文件：id 在加载时就已经给过渲染层了，这里补的是上一次没写成功的库索引。
ipcMain.handle('anno-migrate', (_e, info) => {
  const p = livePathOf(info).trim();
  if (!p) return { ok: false, migration: 'failed', error: '当前没有打开文档' };
  const st = sidecar.read(p);
  if (st.status === 'missing') return { ok: true, migration: 'ok', remapped: 0 };
  if (st.status === 'broken') return { ok: false, migration: 'broken', error: st.error || '标注文件读不出来' };
  const mig = migrateAnnoIds(st.file, st.data);
  if (mig.migration === 'ok' || mig.migration === 'noop') {
    return { ok: true, migration: 'ok', remapped: mig.remapped || 0 };
  }
  return { ok: false, migration: mig.migration, error: mig.error || '' };
});

// 把所有文档的标注汇总成一张表（标注条目化的第一步）。
// 标注本体仍在 annotations/<hash>.json，这里只是读出来给文献库界面用。
const ANNO_KIND = {
  mark: '高亮', highlight: '高亮', comment: '批注', quote: '摘录', underline: '下划线',
  pen: '手绘', rect: '矩形', arrow: '箭头', line: '直线', text: '文字', note: '便签',
  ellipse: '圆 / 椭圆', triangle: '三角形', smart: '一笔成型',
  image: '图片', select: '选区', stamp: '印章',
};
function annoKindOf(shape) {
  if (!shape) return '标注';
  if (shape.kind === 'quote') return '摘录';
  if (shape.comment) return '批注';
  if (shape.tool === 'mark' && shape.kind === 'underline') return '下划线';
  if (shape.tool === 'text' || shape.tool === 'note') return ANNO_KIND[shape.tool] || '标注';
  if (shape.tool && shape.tool !== 'select') return ANNO_KIND[shape.tool] || '标注';
  return shape.text ? '高亮' : '选区';
}

// 扫描标注目录，同时报告「这次扫描是不是完整的」。
// 单个文件读失败时以前只跳过、调用方无从分辨，于是「读失败」被当成「标注被删了」，
// 回顾进度跟着被永久清掉（第四轮审核 R4-01）。现在把 completeness 一并带出去。
function scanAllAnnotations() {
  const out = [];
  const failures = [];
  let complete = true;
  let dir = '';
  try { dir = annoDir(); } catch (_) { return { list: out, complete: false, failures: ['标注目录不可用'] }; }
  let files = [];
  try { files = fs.readdirSync(dir).filter(isActiveAnnoFile); }
  catch (err) {
    return { list: out, complete: false, failures: ['目录读不到：' + String((err && (err.code || err.message)) || err)] };
  }
  for (const f of files) {
    const state = sidecar.readPath(path.join(dir, f));
    if (state.status !== 'ok') {
      complete = false;
      if (failures.length < 8) failures.push(f + '：' + (state.error || '文件已不可读'));
      continue;
    }
    const obj = state.data;
    const pages = (obj && Array.isArray(obj.pages)) ? obj.pages : [];
    const filePath = String((obj && obj.path) || '');
    const fileId = f.replace(/\.json$/i, '');
    const parent = filePath ? library.findItemByPath(filePath) : null;
    const parentKey = parent && !parent.deletedAt ? parent.key : '';
    for (const pg of pages) {
      const shapes = (pg && Array.isArray(pg.shapes)) ? pg.shapes : [];
      shapes.forEach((sh, i) => {
        if (!sh) return;
        const text = String(sh.text || '').trim();
        const comment = String(sh.comment || '').trim();
        if (!text && !comment) return;   // 纯涂鸦没有文字，先不进列表
        // 稳定 id：真身上有 id 就用它；没有（还没补过的老标注）退回旧的位置式 id
        const id = String(sh.id || (fileId + ':' + (pg.page || 0) + ':' + i));
        const meta = parentKey ? library.annoMetaOf(id) : null;
        out.push({
          id,
          path: filePath,
          fileName: filePath ? path.basename(filePath) : f,
          page: Number(pg.page) || 0,
          saved: Number(obj && obj.saved) || 0,
          tool: String(sh.tool || ''),
          color: String(sh.color || ''),
          text, comment,
          kind: annoKindOf(sh),
          replyTo: String(sh.replyTo || ''),
          itemKey: (meta && meta.itemKey) || parentKey,
          itemTitle: parent ? (parent.title || '(无标题)') : '',
          updated: (meta && meta.updated) || 0,
        });
      });
    }
  }
  out.sort((a, b) => (a.fileName === b.fileName ? a.page - b.page : a.fileName.localeCompare(b.fileName)));
  return { list: out, complete, failures };
}

function listAllAnnotations() { return scanAllAnnotations().list; }

// 这条标注在不在这份 sidecar 里
function hasAnnoShape(obj, id) {
  const pages = Array.isArray(obj && obj.pages) ? obj.pages : [];
  for (const pg of pages) {
    for (const sh of (pg && Array.isArray(pg.shapes) ? pg.shapes : [])) {
      if (sh && String(sh.id || '') === id) return true;
    }
  }
  return false;
}

/*
 * 编辑标注对象：改文字 / 批注 / 颜色。文字与批注同时写回标注真身（阅读器要看到），
 * 颜色只存在于真身，库里记一份更新时间。
 *
 * 三种失败必须分开报，不能混成一句「没找到」（B03）：
 *   · 文件在、但没有这个 id          → 没找到（可能已被删除）；
 *   · 有文件读不出来，无法确认位置   → 不能断言「没有」，如实说读不出来；
 *   · 找到了但写盘失败（磁盘满/权限）→ 报磁盘原因，原文件保持可解析（atomicWrite）。
 */
ipcMain.handle('anno-update', (_e, info) => {
  const id = String((info && info.id) || '').trim();
  if (!id) return { ok: false, error: '标注 id 为空' };
  const patch = (info && info.patch) || {};
  let dir = '';
  try { dir = annoDir(); } catch (_) { return { ok: false, error: '标注目录不可用' }; }
  let files = [];
  try { files = fs.readdirSync(dir).filter(isActiveAnnoFile); }
  catch (err) { return { ok: false, error: '标注目录不可用：' + String((err && (err.code || err.message)) || err) }; }

  const broken = [];
  let hitFile = '';
  let docPath = '';
  for (const f of files) {
    const full = path.join(dir, f);
    const st = sidecar.readPath(full);
    if (st.status === 'broken') { broken.push(f); continue; }
    if (st.status !== 'ok') continue;
    if (!hasAnnoShape(st.data, id)) continue;
    hitFile = full;
    docPath = String(st.data.path || '');
    break;
  }
  if (!hitFile) {
    if (broken.length) {
      return {
        ok: false, broken: true,
        error: '有 ' + broken.length + ' 个标注文件读不出来（' + broken[0] + '），无法确认这条标注是否在其中，本次修改没有保存。',
      };
    }
    return { ok: false, error: '没找到这条标注（可能已被删除）' };
  }

  const w = sidecar.updatePath(hitFile, (obj) => {
    for (const pg of (Array.isArray(obj.pages) ? obj.pages : [])) {
      for (const sh of (pg && Array.isArray(pg.shapes) ? pg.shapes : [])) {
        if (!sh || String(sh.id || '') !== id) continue;
        if (typeof patch.text === 'string') sh.text = patch.text;
        if (typeof patch.comment === 'string') sh.comment = patch.comment;
        if (typeof patch.color === 'string' && patch.color) sh.color = patch.color;
      }
    }
    return obj;
  });
  if (!w.ok) return { ok: false, broken: w.code === 'broken', error: w.error };

  // 真身写成功后才动对象层：反过来会出现「库里说有新批注、真身还是旧的」
  let r = { ok: true };
  try { r = library.updateAnno(id, patch) || { ok: true }; }
  catch (err) {
    r = { ok: true, indexError: '标注已保存，但库索引更新失败：' + String((err && err.message) || err) };
  }
  if (win) win.webContents.send('lib-changed');
  if (docPath && win) win.webContents.send('anno-reload', { path: docPath });
  return Object.assign({ ok: true }, r);
});

// v9：图片标注落盘 —— 灯箱里「存为标注」把这一块图片存进快照目录，
// 并在标注文件对应页写入一条 tool:'image' 形状（位置 = 它在页面上的矩形）。
//
// 与 anno-save 同一条底线：标注文件读不出来时不能拿「只有这张图」的新内容覆盖它。
// 旧实现在这里把读失败当成「没有旧标注」（B02），原文件里还能人工捞回的文字直接没了。
ipcMain.handle('anno-save-image', (_e, info) => {
  const filePath = livePathOf(info).trim();
  const dataUrl = String((info && info.dataUrl) || '');
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!filePath) return { ok: false, error: '当前没有打开文档' };
  if (!m) return { ok: false, error: '截图数据不合法' };
  const rect = (info && info.rect) || {};
  const x = Number(rect.x) || 0, y = Number(rect.y) || 0;
  const w = Math.max(1, Number(rect.w) || 1), h = Math.max(1, Number(rect.h) || 1);
  const page = Math.max(1, Math.floor(+((info && info.page) || 1)) || 1);
  let imageFile = '';
  try {
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > 12 * 1024 * 1024) return { ok: false, error: '图片太大' };
    const name = 'img-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.png';
    imageFile = path.join(snapshotsDir(), name);
    fs.writeFileSync(imageFile, buf);
    const rel = 'snapshots/' + name;
    const shape = {
      id: genAnnoId(), tool: 'image', color: '#8a7f6a', width: 1,
      image: rel, rects: [{ x, y, w, h }],
      text: String((info && info.text) || ('图片标注 · 第 ' + page + ' 页')),
      comment: '',
    };
    const r = sidecar.update(filePath, (obj) => {
      if (!Array.isArray(obj.pages)) obj.pages = [];
      let pg = obj.pages.find((p) => Number(p && p.page) === page);
      if (!pg) { pg = { page, shapes: [] }; obj.pages.push(pg); }
      if (!Array.isArray(pg.shapes)) pg.shapes = [];
      pg.shapes.push(shape);
      obj.path = obj.path || filePath;
      obj.saved = Date.now();
      return obj;
    }, { empty: () => ({ path: filePath, saved: Date.now(), pages: [] }), docPath: filePath });
    if (!r.ok) {
      // 写不进标注文件就别留下孤立图片
      if (imageFile) { try { fs.unlinkSync(imageFile); } catch (_) {} }
      return { ok: false, broken: r.code === 'broken', error: r.error };
    }
    if (win) win.webContents.send('anno-reload', { path: filePath });
    return { ok: true, id: shape.id, image: rel };
  } catch (err) {
    if (imageFile) { try { fs.unlinkSync(imageFile); } catch (_) {} }
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// ---------- 从标注生成笔记（v8 阶段二：带页面截图） ----------
function snapshotsDir() {
  const dir = path.join(currentDataDir(), 'snapshots');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}

// 渲染层截好图（dataURL）→ 落盘 PNG → 生成一条带图的库笔记 → 标注记下 noteId
ipcMain.handle('note-from-anno', (_e, info) => {
  const itemKey = String((info && info.itemKey) || '').trim();
  const dataUrl = String((info && info.dataUrl) || '');
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!itemKey) return { ok: false, error: '缺少条目' };
  if (!m) return { ok: false, error: '截图数据不合法' };
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 12 * 1024 * 1024) return { ok: false, error: '截图太大' };
  try {
    const name = 'anno-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.png';
    fs.writeFileSync(path.join(snapshotsDir(), name), buf);
    const rel = 'snapshots/' + name;
    const note = library.addNote(itemKey, {
      title: String((info && info.title) || '').trim(),
      text: String((info && info.text) || '').trim(),
      image: rel,
      annoIds: Array.isArray(info && info.annoIds) ? info.annoIds : [],
    });
    if (note) {
      for (const id of note.annoIds) {
        const meta = library.annoMetaOf(id) || {};
        const ids = (meta.noteIds || []).concat([note.id]);
        library.updateAnno(id, { noteIds: ids, itemKey });
      }
    }
    if (win) win.webContents.send('lib-changed');
    return { ok: true, noteId: note ? note.id : '', image: rel };
  } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
});

// 笔记里的截图：渲染层按需读 base64（避免 file:// 在不同安全策略下加载不到）
ipcMain.handle('note-image', (_e, info) => {
  const rel = String((info && info.path) || '');
  if (!rel) return { ok: false, error: '没有图片路径' };
  const abs = path.resolve(currentDataDir(), rel);
  // 只允许读数据目录内的 snapshots，别把任意文件读出来
  if (!abs.startsWith(path.resolve(currentDataDir()) + path.sep)) return { ok: false, error: '路径不合法' };
  try {
    const buf = fs.readFileSync(abs);
    return { ok: true, dataUrl: 'data:image/png;base64,' + buf.toString('base64') };
  } catch (_) { return { ok: false, error: '图片读不到（可能被删了）' }; }
});

// 标注 ↔ 条目双向关联
ipcMain.handle('anno-link', (_e, info) => {
  const id = String((info && info.id) || '').trim();
  if (!id) return { ok: false, error: '标注 id 为空' };
  const itemKey = String((info && info.itemKey) || '').trim();
  const r = itemKey ? library.linkAnnoToItem(id, itemKey) : library.unlinkAnno(id);
  if (win) win.webContents.send('lib-changed');
  return r;
});

ipcMain.handle('anno-list', () => listAllAnnotations());

// ---------- 回顾（间隔重复复习） ----------
// 卡片只存「什么时候该再看一遍」，标注正文仍从 anno-list 拿：渲染层已经有一份，
// 不必为了复习再读一遍所有标注文件。到期列表也在这里算，界面只管显示。
function recallValidIds() {
  try {
    const scan = scanAllAnnotations();
    return { ids: new Set(scan.list.map((a) => a.id)), complete: scan.complete, failures: scan.failures };
  } catch (err) {
    // 整个扫描炸了：同样当作「不完整」，宁可留脏卡片也不能清进度
    return { ids: new Set(), complete: false, failures: [String((err && err.message) || err)] };
  }
}
ipcMain.handle('recall-state', (_e, info) => {
  const now = Date.now();
  // 标注删掉之后卡片要跟着走，否则「待复习」永远清不掉；
  // 但扫描不完整（有标注文件读失败）时跳过清理——读失败 ≠ 标注被删（R4-01）。
  const scan = recallValidIds();
  const pr = recall.prune(scan.ids, now, { complete: scan.complete });
  return {
    ok: true, now,
    cards: recall.all(),
    due: recall.dueList(now, info && info.limit),
    stats: recall.stats(now),
    pruned: pr.removed || 0,
    scanIncomplete: !scan.complete,
    scanFailures: scan.failures || [],
  };
});
ipcMain.handle('recall-add', (_e, info) => recall.add(info && info.ids, Date.now()));
ipcMain.handle('recall-rate', (_e, info) => recall.rate(info && info.id, info && info.rating, Date.now()));
ipcMain.handle('recall-remove', (_e, info) => recall.remove(info && info.id));
// v1.6：大纲（全部卡片 + 层级）。和 recall-state 分开：state 会顺手 prune，
// 大纲只是看，不该因为「打开看了一眼」就动磁盘上的复习进度。
ipcMain.handle('recall-outline', () => {
  const now = Date.now();
  return { ok: true, now, cards: recall.outline(now), stats: recall.stats(now) };
});
ipcMain.handle('recall-depth', (_e, info) => recall.setDepth(info && info.id, info && info.depth, Date.now()));

/*
 * 批注 → 跨条目综述草稿（2026-10-29）。
 * 范围：显式 keys（当前列表 / 已选条目）> collectionId > query（智能收藏集）> 全库。
 * 汇总批注时把 annoMeta 里的标签补上——listAllAnnotations 只读标注真身，不带标签。
 */
ipcMain.handle('lib-review-draft', (_e, info) => {
  const o = info || {};
  try {
    // 主进程里也要注册用户 CSL 样式，否则草稿里的 csl: 样式会退化成默认样式
    try {
      const st = listUserCslStyles();
      if (st && st.ok && st.styles && st.styles.length) Cite.registerCslStyles(st.styles);
    } catch (_) {}
    const s = library.summary();
    const items = s.items.filter((x) => !x.deletedAt);
    const meta = s.annoMeta || {};
    const annos = listAllAnnotations().map((a) => Object.assign({}, a, {
      tags: (meta[a.id] && Array.isArray(meta[a.id].tags)) ? meta[a.id].tags.slice() : [],
    }));
    // 只有「没传 keys」才继续往下解析范围；传了空数组就是明确的空范围（一条都不要），
    // 不能因为 length 为 0 就当成全库。
    let keys = Array.isArray(o.keys) ? o.keys.map(String) : null;
    if (keys === null && o.collectionId) {
      const id = String(o.collectionId);
      keys = items.filter((x) => (x.collectionIds || []).indexOf(id) >= 0).map((x) => x.key);
    }
    if (keys === null && o.query) {
      keys = items.filter((x) => {
        try { return query.matchLibraryItem(x, o.query); } catch (_) { return false; }
      }).map((x) => x.key);
    }
    const r = Review.build({
      items,
      annos,
      keys,
      groupBy: o.groupBy,
      style: o.style,
      includeQuotes: o.includeQuotes,
      includeComments: o.includeComments,
      title: o.title,
    });
    return { ok: true, markdown: r.markdown, stats: r.stats };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// ---------- 阅读时长统计（Calibre reading stats 式） ----------
// 存 userData/reading-stats.json（不进 library.json：高频小写会搅乱库文件的保存节奏）。
function readingStatsPath() { return path.join(app.getPath('userData'), 'reading-stats.json'); }

function readReadingStats() {
  try {
    const raw = fs.readFileSync(readingStatsPath(), 'utf8').replace(/^\uFEFF/, '');
    const stats = JSON.parse(raw);
    if (!stats || !stats.days || typeof stats.days !== 'object' || Array.isArray(stats.days)) {
      throw new Error('阅读统计文件结构无效');
    }
    return stats;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

ipcMain.handle('reading-stats-load', () => {
  try {
    return { ok: true, stats: readReadingStats() };
  } catch (err) {
    console.warn('[reading-stats] load failed:', err.message);
    return { ok: false, stats: null, error: err.message };
  }
});

ipcMain.handle('reading-stats-merge', (_e, info) => {
  try {
    const ReadingStats = require('./readingstats.js');
    const disk = readReadingStats();
    // 渲染进程传来的增量独立累计（见 renderer 侧心跳），与磁盘直接相加
    const merged = ReadingStats.merge(disk, info && info.stats);
    atomicWrite(readingStatsPath(), JSON.stringify(merged));
    return { ok: true, stats: merged };
  } catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
});

// ---------- RSS 订阅（Zotero Feeds 的本地化实现） ----------
// 按需联网：只在用户添加 / 刷新订阅时拉取，不后台轮询。解析在 feedparse.js（纯逻辑）。
// 拉取用 Node 原生 http/https（不走 Chromium 网络栈）：系统代理会把 127.0.0.1 的本地
// 测试源也劫持掉，而且订阅场景要的是「直连原文」，代理缓存/改写只会添乱。
function feedHttpGet(url, redirects) {
  return new Promise((resolve, reject) => {
    const mod = /^https:\/\//i.test(url) ? require('https') : require('http');
    const req = mod.get(url, { headers: { 'User-Agent': 'Trove/1.0 (local literature library)' }, timeout: 20000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && (redirects || 0) < 4) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        feedHttpGet(next, (redirects || 0) + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 4 * 1024 * 1024) { req.destroy(); reject(new Error('订阅源超过 4MB，不像正常的 RSS')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('拉取超时（20 秒）')); });
    req.on('error', reject);
  });
}

ipcMain.handle('feed-fetch', async (_e, info) => {
  const url = String((info && info.url) || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '订阅地址要以 http(s):// 开头' };
  try {
    const xml = await feedHttpGet(url);
    const parsed = require('./feedparse.js').parseFeed(xml);
    if (!parsed.entries.length) return { ok: false, error: '没有解析出任何条目（确认这是 RSS / Atom 源）', kind: parsed.kind };
    return { ok: true, title: parsed.title || url, link: parsed.link, entries: parsed.entries };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});
ipcMain.handle('feed-add', async (_e, info) => {
  const url = String((info && info.url) || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '订阅地址要以 http(s):// 开头' };
  try {
    const xml = await feedHttpGet(url);
    const parsed = require('./feedparse.js').parseFeed(xml);
    if (!parsed.entries.length) return { ok: false, error: '没有解析出任何条目（确认这是 RSS / Atom 源）' };
    const r = library.addFeed(url, parsed.title || url);
    if (!r.ok) return r;
    if (win) win.webContents.send('lib-changed');
    return { ok: true, feed: r.feed, entries: parsed.entries };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});
ipcMain.handle('feed-remove', (_e, info) => {
  const r = library.removeFeed(info && info.id);
  if (r.ok && win) win.webContents.send('lib-changed');
  return r;
});
ipcMain.handle('anno-set-tags', (_e, info) => {
  if (!info || !info.id) return { ok: false, error: '标注 id 为空' };
  return library.setAnnoTags(info.id, info.tags);
});
ipcMain.handle('anno-add-tags', (_e, info) => {
  if (!info) return { ok: false, updated: 0 };
  return library.addAnnoTags(info.ids, info.tags);
});
ipcMain.handle('anno-remove-tag', (_e, info) => {
  if (!info) return { ok: false };
  return library.removeAnnoTag(info.id, info.tag);
});
// 导出批注为笔记
// fmt: txt（默认，纯文本）/ md（Markdown）/ csv（表格）
const NOTE_FORMATS = {
  txt: { ext: 'txt', label: '纯文本文件' },
  md: { ext: 'md', label: 'Markdown 文件' },
  csv: { ext: 'csv', label: 'CSV 文件' },
};
ipcMain.handle('export-note', async (_e, info) => {
  if (!info || !info.text) return { ok: false, error: '没有内容' };
  const fmt = NOTE_FORMATS[info.fmt] ? info.fmt : 'txt';
  const meta = NOTE_FORMATS[fmt];
  const base = String(info.fileName || 'document.pdf').replace(/\.pdf$/i, '') + '-批注笔记.' + meta.ext;
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '导出批注笔记', defaultPath: base, filters: [{ name: meta.label, extensions: [meta.ext] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  try { fs.writeFileSync(filePath, info.text, 'utf8'); return { ok: true, path: filePath, fmt }; }
  catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
});

// v33：导出一条库内笔记为自包含文件——HTML 自带图片，Markdown 带相对图片目录。
// 正文里的 snapshots/ 引用和 note.image 字段一并带走：复制到 <文件名>.files/，
// 引用改写成相对路径；HTML 里图片用真实 src（Md.render 对本地路径只出 data-md-img 占位，
// 这里渲染后统一换成 src）。缺文件跳过并计数，不静默丢。
ipcMain.handle('export-note-bundle', async (_e, info) => {
  const Md = require('./markdown.js');
  const key = info && info.key;
  // v35：多了 doc（Word 能直接打开的 HTML 文档）；md 仍是 Markdown，其余按 HTML
  const fmt = info && info.fmt === 'md' ? 'md' : (info && info.fmt === 'doc' ? 'doc' : 'html');
  const it = key ? library.findItem(key) : null;
  if (!it) return { ok: false, error: '找不到这条笔记所属的条目' };
  // 标题样式跟着设置走：预览用 CSS 变量缩放，导出就得把同一个倍率算成绝对字号，
  // 否则「预览里调好的样子」和「导出的样子」永远差一截。
  const nvSet = settings.get();
  const hScale = (() => {
    const v = Number(nvSet.noteHeadingScale);
    return Number.isFinite(v) && v > 0 ? Math.min(1.6, Math.max(0.8, v)) : 1;
  })();
  const hWeight = nvSet.noteHeadingWeight === 'normal' ? '400' : '700';
  const hPt = (base) => (base * hScale).toFixed(1) + 'pt';
  const hEm = (base) => (base * hScale).toFixed(2) + 'em';
  const notes = it.notes || [];
  const note = notes.find((n) => n.id === info.noteId) || notes[0];
  if (!note) return { ok: false, error: '这条条目还没有笔记内容' };
  // N02：富文本笔记同时存 html（正文，带标题/加粗/链接）和 text（检索用纯文本）——
  // 导出必须以 html 为源（经 fromHtml 转回 Markdown），用 text 会把结构丢成摘要；
  // Markdown 笔记（html 为空）直接用 text。
  let text = '';
  if (String(note.html || '').trim()) {
    try { text = Md.fromHtml(note.html); } catch (_) { text = ''; }
  }
  if (!text.trim()) text = String(note.text || '');
  // R04/N03：纯截图笔记（正文空、只有批注截图）也允许导出，截图会作为正文插图带出去
  const hasImageField = !!(note.image && /^snapshots\/[^\\/]+$/i.test(String(note.image)));
  if (!text.trim() && !hasImageField) return { ok: false, error: '笔记是空的' };

  // 收集图片引用（数据目录内相对路径，只认 snapshots/ 前缀，和 note-image 的守卫一致）。
  // 解析用渲染器同一套 Md.scanImages：
  //   - 带标题的 `![图](a.png "说明")` 也得认，否则这张图不会被复制，而且 skipped 还是 0（R-v1.6b-01）；
  //   - `#w=420` 是宽度标记不是文件名，scanImages 已经把它剥进 frag（R-v1.6-02）；
  //   - skipCode 与渲染口径一致：代码块里的示例图不复制、也不改写它的文字。
  const imgs = Md.scanImages(text, { skipCode: true });
  const refs = [];
  const seenRef = new Set();
  const addRef = (p) => {
    const rel = String(p || '');
    if (!/^snapshots\/[^\\/]+$/i.test(rel) || seenRef.has(rel)) return;
    seenRef.add(rel);
    refs.push(rel);
  };
  addRef(note.image);
  for (const im of imgs) addRef(im.base);

  const rawTitle = String((info && info.title) || it.title || '未命名笔记').trim() || '未命名笔记';
  const safeTitle = rawTitle.replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 80);
  const ext = fmt === 'md' ? 'md' : (fmt === 'doc' ? 'doc' : 'html');
  let filePath = '';
  if (info && info.outPath) {
    filePath = String(info.outPath);   // 测试 / 脚本直写，不弹对话框
  } else {
    const picked = await dialog.showSaveDialog(win, {
      title: fmt === 'md' ? '导出笔记（Markdown，图片在同目录的 .files 文件夹）'
        : (fmt === 'doc' ? '导出笔记（Word 文档，图片在同目录的 .files 文件夹）'
          : '导出笔记（HTML，图片在同目录的 .files 文件夹）'),
      defaultPath: path.join(appState.lastDir || '', safeTitle + '.' + ext),
      filters: [{ name: fmt === 'md' ? 'Markdown' : (fmt === 'doc' ? 'Word 文档' : 'HTML'), extensions: [ext] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    filePath = picked.filePath;
  }

  try {
    const dataRoot = path.resolve(currentDataDir());
    // R03：资源目录名只留对文件系统、Markdown 语法和相对 URL 都安全的字符。
    // 空格、#、%、&、括号会让 Markdown 图片目标失配（正文退化成原始文本）
    // 或破坏相对路径解析；中文 / 数字 / 点 / 连字符保留，其余折叠成 -。
    const filesDirName = (path.basename(filePath, path.extname(filePath))
      .replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '') || 'note') + '.files';
    const filesDir = path.join(path.dirname(filePath), filesDirName);
    const rewrite = new Map();   // snapshots/x.png → <files>/x.png
    let copied = 0, skipped = 0;
    if (refs.length) {
      fs.mkdirSync(filesDir, { recursive: true });
      const used = new Set();
      for (const rel of refs) {
        const src = path.resolve(dataRoot, rel);
        if (!src.startsWith(dataRoot + path.sep) || !fs.existsSync(src)) { skipped++; continue; }
        let name = path.basename(rel);
        if (used.has(name)) {
          const dot = name.lastIndexOf('.');
          name = (dot > 0 ? name.slice(0, dot) : name) + '-' + Date.now().toString(36) + (dot > 0 ? name.slice(dot) : '');
        }
        used.add(name);
        fs.copyFileSync(src, path.join(filesDir, name));
        rewrite.set(rel, filesDirName + '/' + name);
        copied++;
      }
    }
    // 引用改写：只换 URL 段，标题（`"说明"`）与 `#w=` 标记原样留着。
    // 从后往前替换，前面那几张的偏移就不会被后面的改动带偏。
    // 另外把 note.imageW 补到「正文引用了这张图但没写宽度」的地方——
    // 富文本笔记的宽度只存在字段里，不补的话导出会恢复成原始尺寸（R-v1.6b-02）。
    const shotW = Math.max(0, Math.round(Number(note.imageW) || 0));
    let outText = text;
    for (let i = imgs.length - 1; i >= 0; i--) {
      const im = imgs[i];
      const to = rewrite.get(im.base);
      let frag = im.frag;
      if (!frag && shotW > 0 && im.base === note.image) frag = '#w=' + shotW;
      if (!to && !frag) continue;
      const nextUrl = (to || im.base) + frag;
      if (nextUrl === im.url) continue;
      outText = outText.slice(0, im.urlStart) + nextUrl + outText.slice(im.urlEnd);
    }
    // R04/N03：批注截图存在 note.image 字段、正文里未必有引用——导出时统一带进正文
    //（正文已引用同一张图时不重复插图）。文件已缺失时保留 snapshots/ 原引用：
    // HTML 侧的缺失占位逻辑会把它变成可见的「[图片缺失：…]」，不静默消失。
    if (hasImageField && !imgs.some((im) => im.base === note.image)) {
      const target = (rewrite.get(note.image) || note.image) + (shotW > 0 ? '#w=' + shotW : '');
      outText = '![' + Md.esc('批注截图') + '](' + target + ')\n\n' + outText;
    }
    if (fmt === 'md') {
      atomicWrite(filePath, outText);
      appState.lastDir = path.dirname(filePath);
      return { ok: true, path: filePath, images: copied, skipped };
    }
    let html = Md.render(outText);
    // 公式：主进程用 KaTeX 把 data-md-math 占位渲染成最终 HTML。katex 不可用时占位原样保留
    // （等宽源码显示），不算失败。有公式时把 css + woff2 字体带进 <文件名>.files/katex/，
    // 否则别人打开导出文件没有字体，排版会退化。
    let mathCount = 0;
    const decodeEnt = (s) => String(s)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    try {
      const katex = require('katex/dist/katex.min.js');
      html = html.replace(
        /<span class="md-math"[^>]*?data-md-math="([^"]*)"[^>]*>[\s\S]*?<\/span>|<div class="md-math-block"[^>]*?data-md-math="([^"]*)"[^>]*>[\s\S]*?<\/div>/g,
        (whole, spanSrc, divSrc) => {
          const display = divSrc !== undefined;
          const src = decodeEnt(display ? divSrc : spanSrc);
          try {
            mathCount++;
            return katex.renderToString(src, { displayMode: display, throwOnError: false, strict: false });
          } catch (_) {
            return whole;   // 单条失败退回源码占位，不影响其余公式
          }
        });
    } catch (_) { /* 没有 katex（异常环境）：公式保持源码 */ }
    // R05：独立 HTML 里不能保留应用内部的占位链接（href="javascript:void(0)"，
    // 靠渲染层的 data-md-link 点击代理才可点）。这里按原有协议白名单换成真实 URL，
    // 非法协议维持不可点。GitHub / 音乐卡片走同一个 data-md-link 机制，一并覆盖。
    html = html.replace(/data-md-link="([^"]*)" href="javascript:void\(0\)"/g, (_w, raw) => {
      const href = Md.safeHref(raw);
      return href
        ? 'href="' + href + '" target="_blank" rel="noopener noreferrer"'
        : 'href="javascript:void(0)" data-md-link="' + raw + '"';
    });
    // 本地图片：占位属性换成真实相对 src。注意 Markdown 里的引用已先被改写成
    // <文件名>.files/xxx 路径，所以属性值以图片目录前缀开头的就是复制成功的图；
    // 其余（复制失败保留了 snapshots/ 原路径）给出可见说明，不留破图标。
    html = html.replace(/<img class="md-img" data-md-img="([^"]+)"([^>]*)>/g, (_w, rel, rest) => {
      if (rel.indexOf(filesDirName + '/') === 0) return '<img class="md-img" src="' + rel + '"' + rest + '>';
      return '<span class="md-img-missing">[图片缺失：' + rel + ']</span>';
    });
    // 公式渲染成功过 → 把 KaTeX 的 css 和 woff2 字体带进 .files/katex/，导出文件离线可用。
    // css 里的字体引用是相对路径 url(fonts/...)，保持 css 与 fonts 同级即可，不改写。
    let katexHead = '';
    if (mathCount > 0) {
      const katexDist = path.join(__dirname, '..', 'node_modules', 'katex', 'dist');
      const katexOut = path.join(filesDir, 'katex');
      fs.mkdirSync(katexOut, { recursive: true });
      let fontN = 0;
      try {
        fs.copyFileSync(path.join(katexDist, 'katex.min.css'), path.join(katexOut, 'katex.min.css'));
        const fontsDir = path.join(katexDist, 'fonts');
        fs.mkdirSync(path.join(katexOut, 'fonts'), { recursive: true });
        for (const f of fs.readdirSync(fontsDir)) {
          if (!f.endsWith('.woff2')) continue;
          fs.copyFileSync(path.join(fontsDir, f), path.join(katexOut, 'fonts', f));
          fontN++;
        }
        katexHead = '<link rel="stylesheet" href="' + filesDirName + '/katex/katex.min.css">\n';
      } catch (_) { /* 资源拷贝失败不影响导出：公式结构在，字体退化到系统衬线 */ }
      if (fontN === 0) katexHead = '';   // 没拷到字体就不引用，免得 404
    }
    if (fmt === 'doc') {
      // Word 能直接打开 HTML：给一份带 mso 命名空间与页面设置的版本，字号 / 行距 / 表格边框
      // 按 A4 论文笔记的常见排版给。故意不引 KaTeX 的 css（Word 不会加载相对路径的样式表，
      // 公式会退化成 KaTeX 展开后的普通文字与符号，仍可读，但不保证位置精确）。
      const wordPage = '<html xmlns:o="urn:schemas-microsoft-com:office:office" ' +
        'xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">\n' +
        '<head><meta charset="utf-8"><title>' + Md.esc(rawTitle) + '</title>\n' +
        '<!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View><w:Zoom>100</w:Zoom>' +
        '<w:DoNotOptimizeForBrowser/></w:WordDocument></xml><![endif]-->\n' +
        '<style>@page{size:A4;margin:2.2cm 2cm}' +
        'body{font-family:"Noto Serif SC",Georgia,serif;font-size:11pt;line-height:1.7;color:#222}' +
        'h1{font-size:' + hPt(17) + ';font-weight:' + hWeight + '}' +
        'h2{font-size:' + hPt(14) + ';font-weight:' + hWeight + '}' +
        'h3{font-size:' + hPt(12) + ';font-weight:' + hWeight + '}' +
        'img.md-img{max-width:100%;height:auto}' +
        'table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:3px 8px}' +
        'blockquote{margin:1em 0;padding:.3em 1em;border-left:3px solid #bbb;color:#444}' +
        'code{font-family:Consolas,"Courier New",monospace;font-size:10pt}' +
        'pre{background:#f4f4f4;padding:8px;border:1px solid #e0e0e0}' +
        '.md-img-missing{color:#a05a2c}.q-from{color:#666}</style></head>\n<body>\n' +
        html + '\n</body></html>\n';
      atomicWrite(filePath, wordPage);
      appState.lastDir = path.dirname(filePath);
      return { ok: true, path: filePath, images: copied, skipped, math: mathCount, fmt };
    }
    const page = '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
      '<title>' + Md.esc(rawTitle) + '</title>\n' + katexHead +
      '<style>body{font-family:Georgia,"Noto Serif SC",serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.75;color:#24211d;background:#fdfcf9}' +
      'h1,h2,h3{line-height:1.35}' +
      'h1{font-size:' + hEm(1.6) + ';font-weight:' + hWeight + '}' +
      'h2{font-size:' + hEm(1.4) + ';font-weight:' + hWeight + '}' +
      'h3{font-size:' + hEm(1.22) + ';font-weight:' + hWeight + '}' +
      'h4{font-size:' + hEm(1.08) + ';font-weight:' + hWeight + '}' +
      'h5{font-size:' + hEm(1) + ';font-weight:' + hWeight + '}' +
      'h6{font-size:' + hEm(0.95) + ';font-weight:' + hWeight + '}' +
      'img.md-img{max-width:100%;height:auto}blockquote{margin:1em 0;padding:.4em 1em;border-left:3px solid #c9b98a;background:#f6f1e3;color:#4c4436}' +
      'table{border-collapse:collapse}td,th{border:1px solid #d8d2c4;padding:4px 10px}code{background:#f0ece1;border-radius:3px;padding:1px 5px}' +
      'pre{background:#f0ece1;padding:12px;overflow:auto;border-radius:5px}pre code{padding:0;background:none}' +
      '.md-img-missing{color:#a05a2c;font-size:.9em}.q-from{color:#6f6656;font-size:.92em}</style>\n</head>\n<body>\n' +
      html + '\n</body>\n</html>\n';
    atomicWrite(filePath, page);
    appState.lastDir = path.dirname(filePath);
    return { ok: true, path: filePath, images: copied, skipped, math: mathCount, fmt };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// v21：把**所有**文档的批注汇总成一份 Markdown（写论文时一次导出所有读书笔记）
async function exportAllNotesToFile(outPath) {
  try {
    const dir = annoDir();
    const files = fs.readdirSync(dir).filter(isActiveAnnoFile);
    const docs = [];
    let total = 0;
    for (const f of files) {
      let obj = null;
      try { obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { continue; }
      const pages = (obj && Array.isArray(obj.pages)) ? obj.pages : [];
      if (!pages.length) continue;
      total += pages.reduce((n, pg) => n + ((pg.shapes || []).length), 0);
      docs.push({ name: path.basename(String(obj.path || f)), path: obj.path || '', pages });
    }
    if (!docs.length) {
      if (win && !outPath) dialog.showMessageBox(win, { type: 'info', title: '导出全部批注', message: '还没有任何批注可导出。' });
      return { ok: false, error: '还没有任何批注' };
    }
    let filePath = outPath;
    if (!filePath) {
      const stamp = new Date().toISOString().slice(0, 10);
      const base = 'Trove-全部批注-' + stamp + '.md';
      const r = await dialog.showSaveDialog(win, {
        title: '导出全部批注',
        defaultPath: path.join(appState.lastBackupDir || '', base),
        filters: [{ name: 'Markdown 文件', extensions: ['md'] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      filePath = r.filePath;
    }
    const toolName = { pen: '画笔', highlight: '荧光', line: '直线', rect: '矩形', arrow: '箭头', text: '文字', note: '便签', mark: '选区高亮' };
    const out = ['# 全部批注汇总', '', '> 导出时间：' + new Date().toLocaleString('zh-CN', { hour12: false }) +
      ' · ' + docs.length + ' 个文档，' + total + ' 条批注', ''];
    for (const d of docs.sort((a, b) => a.name.localeCompare(b.name))) {
      out.push('## ' + d.name, '');
      const byPage = new Map();
      for (const pg of d.pages) {
        const shapes = (pg && pg.shapes) || [];
        if (!shapes.length) continue;
        byPage.set(pg.page || 1, shapes);
      }
      for (const p of [...byPage.keys()].sort((a, b) => a - b)) {
        out.push('### 第 ' + p + ' 页', '');
        for (const sh of byPage.get(p)) {
          const tags = Array.isArray(sh.tags) ? sh.tags.filter(Boolean) : [];
          if (sh.tool === 'mark') {
            out.push(String(sh.text || '').split('\n').map((x) => '> ' + x).join('\n'));
            if (sh.comment) out.push('', '**评论**：' + String(sh.comment).split('\n').join(' '));
          } else if (sh.tool === 'text' || sh.tool === 'note') {
            out.push('- **' + (toolName[sh.tool] || sh.tool) + '**：' + String(sh.text || '').split('\n').join(' '));
          } else {
            out.push('- **' + (toolName[sh.tool] || sh.tool) + '**');
          }
          if (tags.length) out.push('  **标签**：' + tags.map((t) => '#' + t).join(' '));
          out.push('');
        }
      }
      out.push('');
    }
    fs.writeFileSync(filePath, out.join('\n'), 'utf8');
    return { ok: true, path: filePath, docs: docs.length, notes: total };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

ipcMain.handle('export-all-notes', (_e, info) => exportAllNotesToFile(info && info.outPath));

// ---------- 批注归档：一个文件带走全部（借鉴 Okular 的 Archive） ----------
// 打包内容：原文档 + 标注数据（annotations.json，可再导入）+ 人可读的 Markdown 摘要。
// 为什么要 zip 而不是「另一个带标注的 PDF」：带标注的 PDF 只能看，不能改也不能回读；
// 归档里的 JSON 才是可恢复的那份，PDF 只是「当时看的是什么」。
const ANNO_TOOL_NAMES = {
  mark: '高亮', highlight: '荧光', pen: '手绘', line: '直线', rect: '矩形', arrow: '箭头',
  ellipse: '圆 / 椭圆', triangle: '三角形', smart: '一笔成型',
  text: '文字', note: '便签', stamp: '印章', image: '图片', select: '选区',
};

function archiveMarkdownFor(filePath, fileName, obj) {
  const pages = (obj && Array.isArray(obj.pages)) ? obj.pages : [];
  const rows = [];
  let total = 0;
  for (const pg of pages) {
    for (const sh of (pg && pg.shapes) || []) {
      if (!sh) continue;
      const text = String(sh.text || '').trim();
      const comment = String(sh.comment || '').trim();
      if (!text && !comment) continue;
      total++;
      rows.push({ page: Number(pg.page) || 0, sh, text, comment });
    }
  }
  rows.sort((a, b) => (a.page - b.page) || String(a.sh.id || '').localeCompare(String(b.sh.id || '')));
  const out = ['# ' + (fileName || '文档') + ' · 批注归档', ''];
  out.push('> 导出时间：' + new Date().toLocaleString('zh-CN', { hour12: false }));
  out.push('> 原文档：' + filePath);
  out.push('> 批注：' + total + ' 条，分布在 ' + pages.filter((p) => (p.shapes || []).length).length + ' 页');
  out.push('');
  let lastPage = -1;
  for (const r of rows) {
    if (r.page !== lastPage) { out.push('## 第 ' + r.page + ' 页', ''); lastPage = r.page; }
    const kind = String(r.sh.kind === 'quote' ? '摘录' : (ANNO_TOOL_NAMES[r.sh.tool] || '标注'));
    out.push('### ' + kind + (r.sh.stamp ? ' · ' + (r.sh.text || '') : ''));
    out.push('');
    if (r.sh.stamp) {
      out.push('- 印章：' + String(r.sh.text || r.sh.stamp));
    } else if (r.text) {
      out.push('> ' + r.text.replace(/\n/g, '\n> '));
    }
    if (r.comment) out.push('', '**批注**：' + r.comment);
    out.push('');
  }
  if (!rows.length) out.push('（这份文档还没有带文字的批注。）', '');
  return out.join('\n');
}

ipcMain.handle('export-anno-archive', async (_e, info) => {
  try {
    const srcPath = info && info.path ? path.resolve(info.path) : '';
    if (!srcPath) return { ok: false, error: '没有文档路径' };
    if (!fs.existsSync(srcPath)) return { ok: false, error: '原文档不在了：' + srcPath };
    const JSZip = require('jszip');
    const zip = new JSZip();
    const base = path.basename(srcPath).replace(/\.[^.]+$/, '');
    const ext = path.extname(srcPath).toLowerCase();
    let obj = null;
    // 读 sidecar 要区分「没有批注」和「读不出来」。
    // 前者 = 文件不存在（从没标注过），出空归档是正常的；
    // 后者 = 权限、磁盘错误、JSON 损坏——必须中止。把解析失败悄悄换成 pages=[]
    // 会生成一个「看起来成功」的空恢复包，比直接报错更误导人（用户会以为已备份）。
    const st = readAnnoSidecar(srcPath);
    const annoPath = st.annoPath;
    if (st.status === 'broken') {
      return {
        ok: false,
        broken: true,
        annoPath,
        error: '标注文件已损坏，未生成归档：' + path.basename(annoPath) +
          '（' + st.error + '）。原文件仍在原处，可先备份再修复。',
      };
    }
    obj = st.status === 'ok' ? st.data : null;
    const pages = (obj && Array.isArray(obj.pages)) ? obj.pages : [];
    const nAnnos = pages.reduce((n, p) => n + ((p && p.shapes) || []).length, 0);

    zip.file('README.txt', [
      'Trove 批注归档',
      '==============',
      '',
      '原文档  ：' + path.basename(srcPath),
      '导出时间：' + new Date().toLocaleString('zh-CN', { hour12: false }),
      '批注数量：' + nAnnos,
      '',
      '目录说明：',
      '  ' + path.basename(srcPath) + '   原文档（未改动，标注不在里面）',
      '  标注.md                       人可读的批注清单（按页排）',
      '  annotations.json              标注原始数据，可回读 / 迁移',
      '',
      '为什么标注不在 PDF 里：归档的目的是「可恢复」。画进 PDF 的标注只能看，',
      '改不了也导不回来；JSON 才是可恢复的那一份，PDF 只说明「当时看的是什么」。',
      '如果要一份画好标注的 PDF，用「导出副本」。',
      '',
    ].join('\r\n'));

    zip.file('annotations.json', JSON.stringify({
      app: 'Trove',
      version: 1,
      exportedAt: Date.now(),
      source: srcPath,
      fileName: path.basename(srcPath),
      pages,
    }, null, 2));
    zip.file('标注.md', archiveMarkdownFor(srcPath, path.basename(srcPath), obj));
    zip.file(path.basename(srcPath), fs.readFileSync(srcPath));

    const buf = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: ext === '.pdf' ? 3 : 6 },   // PDF 已经压过了，再压收益很小
    });

    let target = info && info.outPath;
    if (!target) {
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: '导出批注归档（单个 zip）',
        defaultPath: base + '-批注归档.zip',
        filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      target = filePath;
    }
    fs.writeFileSync(target, buf);
    return { ok: true, path: target, annotations: nAnnos, bytes: buf.length };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// v26：菜单栏去掉后，这几件事改从界面里发起
// 1) 清空「最近打开」记录（文档快速切换面板上的「清空」）
ipcMain.handle('clear-recent', () => clearRecent());
// 2) 设为默认 PDF 阅读器（设置面板里）
ipcMain.handle('set-default-pdf-reader', async () => {
  const { response } = await dialog.showMessageBox(win, {
    type: 'info',
    title: '设为默认 PDF 阅读器',
    message: 'Windows 不允许程序静默改写默认应用，需要你在设置里点一下。',
    detail: '本程序路径：\n' + process.execPath + '\n\n下一步：在「默认应用」里搜索并选择本程序作为 .pdf 的打开方式。',
    buttons: ['打开 Windows 设置', '复制程序路径', '取消'],
    noLink: true,
  });
  if (response === 0) { shell.openExternal('ms-settings:defaultapps'); return { ok: true, action: 'settings' }; }
  if (response === 1) { clipboard.writeText(process.execPath); return { ok: true, action: 'copied' }; }
  return { ok: false, canceled: true };
});
// 3) 开发者工具（设置面板里 / Ctrl+Shift+I）
ipcMain.handle('open-devtools', () => {
  if (!win) return { ok: false };
  win.webContents.openDevTools({ mode: 'detach' });
  return { ok: true };
});
// 4) 给回归脚本用：菜单栏确实没了
ipcMain.handle('app-info', () => ({
  hasMenu: !!Menu.getApplicationMenu(),
  version: app.getVersion(),
}));

// 复制纯文本到系统剪贴板
ipcMain.handle('copy-text', (_e, info) => {
  const text = String((info && info.text) || '');
  if (!text) return { ok: false, error: '没有内容' };
  try { clipboard.writeText(text); return { ok: true, text }; }
  catch (err) { return { ok: false, error: String(err && err.message ? err.message : err) }; }
});

ipcMain.handle('recognize-pdf-page', (_e, png) => recognizePng(png));

function ocrDocument(info) {
  return typeof info?.path === 'string' && path.isAbsolute(info.path) && path.extname(info.path).toLowerCase() === '.pdf' &&
    Number.isSafeInteger(info.source?.size) && Number.isSafeInteger(info.source?.mtimeMs);
}
ipcMain.handle('pdf-ocr-read', (_e, info) => ocrDocument(info) ? search.readOcr(info.path, info.source) : {});
ipcMain.handle('pdf-ocr-save', (_e, info) => {
  if (!ocrDocument(info) || !Number.isSafeInteger(info.page) || info.page < 1 ||
      !Array.isArray(info.items) || info.items.length > 15_000) return { ok: false, error: 'OCR 页面数据无效' };
  const items = info.items.filter((item) => typeof item?.str === 'string' && item.str.length <= 200_000 &&
    Array.isArray(item.transform) && item.transform.length === 6 && item.transform.every(Number.isFinite));
  const text = items.map((item) => item.str + (item.hasEOL ? ' ' : '')).join('').trim();
  if (!items.some((item) => item.ocr) || !text || text.length > 200_000 ||
      Buffer.byteLength(JSON.stringify(items)) > 512 * 1024) return { ok: false, error: 'OCR 页面数据过大或为空' };
  return search.saveOcr(info.path, info.source, info.page, text, items);
});

ipcMain.handle('copy-image', (_e, dataUrl) => {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return { ok: false };
  try {
    const image = nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) return { ok: false };
    clipboard.writeImage(image);
    return { ok: true };
  } catch (_) {
    return { ok: false };
  }
});

// v20：把当前页导出成 PNG（渲染层给 dataURL，主进程只管落盘）
ipcMain.handle('export-page-png', async (_e, info) => {
  try {
    const dataUrl = String((info && info.dataUrl) || '');
    const m = /^data:image\/png;base64,(.+)$/i.exec(dataUrl);
    if (!m) return { ok: false, error: '图片数据不对' };
    const buf = Buffer.from(m[1], 'base64');
    const name = String((info && info.fileName) || 'page.png').replace(/[\\/:*?"<>|]/g, '_');
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '导出当前页为图片',
      defaultPath: path.join(appState.lastBackupDir || '', name),
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    fs.writeFileSync(filePath, buf);
    return { ok: true, path: filePath, bytes: buf.length };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// ---------- 导出带标注的 PDF 副本 ----------
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function drawAnno(page, sh, fonts, lib, stats) {
  const { rgb, LineCapStyle } = lib;
  const [r, g, b] = hexToRgb(sh.color);
  const color = rgb(r, g, b);
  const t = Math.max(0.5, sh.width || 2);
  const round = { lineCap: LineCapStyle.Round };
  const seg = (a, bpt, opts) => page.drawLine(Object.assign({ start: { x: a.x, y: a.y }, end: { x: bpt.x, y: bpt.y } }, opts));

  // 渲染层标了 skip 的形状（未知类型 / 约定不绘制的图片快照）：跳过但保留恢复数据，
  // 不能因为一条认不出的形状就让整页或整次导出失败
  if (sh.skip === 'unsupported') {
    if (stats) stats.unsupported = (stats.unsupported || 0) + 1;
    return;
  }

  if (sh.tool === 'pen') {
    for (let i = 0; i < sh.pts.length - 1; i++) seg(sh.pts[i], sh.pts[i + 1], { color, thickness: t, ...round });
  } else if (sh.tool === 'highlight') {
    for (let i = 0; i < sh.pts.length - 1; i++) seg(sh.pts[i], sh.pts[i + 1], { color, opacity: 0.35, thickness: t, ...round });
  } else if (sh.tool === 'mark') {
    // 选区高亮：矩形已由渲染进程转成 PDF 坐标（左下原点）。
    // 下划线 / 删除线 / 波浪线只画一条线，摘录用更淡的底，和渲染层保持一致。
    for (const r of (sh.rects || [])) {
      if (!(r.w > 0 && r.h > 0)) continue;
      if (sh.kind === 'underline' || sh.kind === 'strike' || sh.kind === 'squiggly') {
        const y = sh.kind === 'strike' ? r.y + r.h / 2 : r.y + Math.min(2, r.h / 3);
        page.drawLine({
          start: { x: r.x, y }, end: { x: r.x + r.w, y },
          color, thickness: 1.4,
          ...(sh.kind === 'squiggly' ? { dashArray: [2, 1.6] } : {}),
        });
      } else {
        page.drawRectangle({
          x: r.x, y: r.y, width: r.w, height: r.h,
          color, opacity: sh.kind === 'quote' ? 0.18 : 0.38,
          borderColor: color, borderWidth: 0.6, borderOpacity: 0.55,
        });
      }
    }
  } else if (sh.tool === 'line') {
    seg(sh.a, sh.b, { color, thickness: t, ...round });
  } else if (sh.tool === 'arrow') {
    seg(sh.a, sh.b, { color, thickness: t, ...round });
    const ang = Math.atan2(sh.b.y - sh.a.y, sh.b.x - sh.a.x);
    const len = Math.max(8, t * 3.5), s = Math.PI / 7;
    seg(sh.b, { x: sh.b.x - len * Math.cos(ang - s), y: sh.b.y - len * Math.sin(ang - s) }, { color, thickness: t, ...round });
    seg(sh.b, { x: sh.b.x - len * Math.cos(ang + s), y: sh.b.y - len * Math.sin(ang + s) }, { color, thickness: t, ...round });
  } else if (sh.tool === 'rect') {
    page.drawRectangle({
      x: Math.min(sh.a.x, sh.b.x), y: Math.min(sh.a.y, sh.b.y),
      width: Math.abs(sh.b.x - sh.a.x), height: Math.abs(sh.b.y - sh.a.y),
      borderColor: color, borderWidth: t, opacity: 0,
    });
  } else if (sh.tool === 'ellipse') {
    const x1 = Math.min(sh.a.x, sh.b.x), y1 = Math.min(sh.a.y, sh.b.y);
    const x2 = Math.max(sh.a.x, sh.b.x), y2 = Math.max(sh.a.y, sh.b.y);
    page.drawEllipse({
      x: (x1 + x2) / 2, y: (y1 + y2) / 2,
      xScale: Math.max(0.5, (x2 - x1) / 2), yScale: Math.max(0.5, (y2 - y1) / 2),
      borderColor: color, borderWidth: t, opacity: 0,
    });
  } else if (sh.tool === 'triangle') {
    // 优先用渲染层逐点换算好的三个顶点（页带旋转时也正确）；
    // 只有老数据没有 tri 时才退回「按 PDF 坐标轴重建包围框顶点」
    if (Array.isArray(sh.tri) && sh.tri.length === 3) {
      seg(sh.tri[0], sh.tri[1], { color, thickness: t, ...round });
      seg(sh.tri[1], sh.tri[2], { color, thickness: t, ...round });
      seg(sh.tri[2], sh.tri[0], { color, thickness: t, ...round });
    } else {
      const x1 = Math.min(sh.a.x, sh.b.x), y1 = Math.min(sh.a.y, sh.b.y);
      const x2 = Math.max(sh.a.x, sh.b.x), y2 = Math.max(sh.a.y, sh.b.y);
      const p1 = { x: (x1 + x2) / 2, y: y2 }, p2 = { x: x1, y: y1 }, p3 = { x: x2, y: y1 };
      seg(p1, p2, { color, thickness: t, ...round });
      seg(p2, p3, { color, thickness: t, ...round });
      seg(p3, p1, { color, thickness: t, ...round });
    }
  } else if (sh.tool === 'image') {
    // 图片标注是「页面上这块图的截图」，原 PDF 里本来就有这块图。
    // 重复铺一层只会让副本变胖、还可能盖住文字：导出只保留恢复数据，不绘制。
    if (stats) stats.imageSkipped = (stats.imageSkipped || 0) + 1;
  } else if (sh.tool === 'stamp') {
    drawStamp(page, sh, fonts, lib, stats);
  } else if (sh.tool === 'text') {
    // Helvetica 只认 Latin-1：含 CJK 的标注必须换字体，否则整条会抛错被跳过。
    // 没有可用的中文字体时才走原来的「跳过并计数」。
    const size = sh.size || 14;
    const st = stats || {};
    String(sh.text).split('\n').forEach((ln, i) => {
      const pick = pickFont(ln, fonts, st);
      if (!pick) throw new Error('没有可用的中文字体');
      page.drawText(pick.text, { x: sh.at.x, y: sh.at.y - size - i * size * 1.25, size, font: pick.font, color });
    });
  }}

// 按内容挑字体：纯 Latin-1 用 Helvetica（体积为零），含其它字符用 CJK 字体。
// 返回 null 表示「这条需要中文但系统里没有中文字体」，由调用方计入 skipped。
function pickFont(text, fonts, stats) {
  const str = String(text || '');
  const needCjk = /[^\x00-\xFF]/.test(str);
  if (!needCjk) return { font: fonts.latin, text: str };
  if (!fonts.cjk) return null;
  const safe = PdfText.sanitize(str, fonts.cjk.has);
  if (safe !== str && stats) stats.missingGlyphs = (stats.missingGlyphs || 0) + 1;
  return { font: fonts.cjk.font, text: safe };
}

// 印章：圆角框做不出来（pdf-lib 不支持圆角），用细边框矩形 + 居中文字，
// 视觉上跟阅读器里的印章一致。✓ 在常见中文字体里没有字形，直接用两段线画。
function drawStamp(page, sh, fonts, lib, stats) {
  const { rgb } = lib;
  const [r, g, b] = hexToRgb(sh.color || '#2e7d32');
  const color = rgb(r, g, b);
  const size = sh.size || 15;
  const text = String(sh.text || '');
  let units = 0;
  for (const ch of text) units += /[\u3400-\u9fff\uf900-\ufaff]/.test(ch) ? 1 : 0.58;
  const w = Math.max(size * 1.9, units * size + size * 1.1);
  const h = size * 1.85;
  page.drawRectangle({
    x: sh.at.x, y: sh.at.y, width: w, height: h,
    borderColor: color, borderWidth: Math.max(1.2, size * 0.11), opacity: 0,
  });
  if (text === '✓') {
    const t = Math.max(1.4, size * 0.12);
    const x0 = sh.at.x + w * 0.26, y0 = sh.at.y + h * 0.52;
    page.drawLine({ start: { x: x0, y: y0 }, end: { x: x0 + w * 0.18, y: y0 - h * 0.22 }, color, thickness: t, lineCap: lib.LineCapStyle.Round });
    page.drawLine({ start: { x: x0 + w * 0.18, y: y0 - h * 0.22 }, end: { x: x0 + w * 0.48, y: y0 + h * 0.26 }, color, thickness: t, lineCap: lib.LineCapStyle.Round });
    return;
  }
  const pick = pickFont(text, fonts, stats);
  if (!pick) throw new Error('没有可用的中文字体');
  let tw = 0;
  try { tw = pick.font.widthOfTextAtSize(pick.text, size); } catch (_) { tw = w * 0.6; }
  page.drawText(pick.text, {
    x: sh.at.x + Math.max(2, (w - tw) / 2),
    y: sh.at.y + (h - size) / 2 + size * 0.14,
    size, font: pick.font, color,
  });
}

ipcMain.handle('export-pdf', async (_e, payload) => {
  try {
    const { PDFDocument, rgb, StandardFonts, LineCapStyle } = require('pdf-lib');
    const lib = { rgb, LineCapStyle };
    const doc = await PDFDocument.load(payload.data, { ignoreEncryption: true });
    const fonts = { latin: await doc.embedFont(StandardFonts.Helvetica), cjk: null };
    // 系统里有中文字体就嵌子集；没有就照旧走 Helvetica，让中文标注计入 skipped
    try { fonts.cjk = await PdfText.embedCjkFont(doc); } catch (_) { fonts.cjk = null; }
    const stats = { missingGlyphs: 0 };
    const pages = doc.getPages();
    let skipped = 0;
    const reasons = [];
    for (const pg of payload.pages) {
      const page = pages[pg.index];
      if (!page) continue;
      for (const sh of pg.shapes) {
        try { drawAnno(page, sh, fonts, lib, stats); }
        catch (err) {
          skipped++;
          // 只留前几条，够定位是哪类标注失败即可；界面仍然只显示总数。
          if (reasons.length < 5) reasons.push({ tool: sh.tool, kind: sh.kind || '', msg: String(err && err.message ? err.message : err) });
        }
      }
    }
    // v1.6：把原始批注数据作为 PDF 附件塞进副本。
    // 扁平化之后 /Annots 就没了，但这份附件还在文件里——于是「导出副本」不再是单向的，
    // 打开副本点「导入 PDF 批注」就能完整恢复（含 id、颜色、评论、子类型）。
    // 嵌入失败不影响副本本身：这只是多出来的恢复能力，不是导出的前提。
    let embedded = false;
    if (payload.recover && Array.isArray(payload.recover.pages) && payload.recover.pages.length) {
      try {
        await doc.attach(
          Buffer.from(JSON.stringify(payload.recover), 'utf8'),
          'trove-annotations.json',
          {
            mimeType: 'application/json',
            description: 'Trove 批注数据（打开这份副本后点「导入 PDF 批注」可恢复）',
            creationDate: new Date(),
            modificationDate: new Date(),
          },
        );
        embedded = true;
      } catch (err) {
        console.warn('[export-pdf] 批注数据嵌入失败', err && err.message ? err.message : err);
      }
    }
    const outFinal = Buffer.from(await doc.save());
    let target = payload.outPath;
    if (!target) {
      const base = String(payload.fileName || 'document.pdf').replace(/\.pdf$/i, '') + '-标注.pdf';
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: '导出标注副本', defaultPath: base, filters: [{ name: 'PDF 文件', extensions: ['pdf'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      target = filePath;
    }
    fs.writeFileSync(target, outFinal);
    return {
      ok: true, path: target, skipped, reasons, embedded,
      cjk: !!fonts.cjk,
      cjkFont: fonts.cjk ? path.basename(fonts.cjk.path) : '',
      missingGlyphs: stats.missingGlyphs,
      // 图片快照是「约定不画」而不是「画失败」：分开报，免得 UI 把正常导出说成有缺口
      imageSkipped: stats.imageSkipped || 0,
      unsupported: stats.unsupported || 0,
    };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// 清空「最近打开」记录（v26：原来在菜单里，现在放在文档快速切换面板上）
function clearRecent() {
  appState.recent = [];
  saveWindowState(appState);
  return { ok: true };
}

// v26：不再用原生菜单栏（文件 / 视图 / 系统 三项）——界面更干净，
// 这些功能分别落在：工具栏「打开」、文档快速切换面板、页面右键菜单、
// 批注面板的导出条、文献库与设置面板里。
function buildMenu() {
  Menu.setApplicationMenu(null);
}

app.whenReady().then(() => {
  if (!hasLock) return;
  // 老标注补稳定 id（v8 地基）：这次不动它，后面删一条标注就会把所有标签串位。
  // 必须放在 ready 之后：它要用 sidecar 存储层，而那个 const 定义在文件后面，
  // 以前在模块顶层直接调用，一路 ReferenceError 被 catch 吞掉，等于从来没跑过。
  try {
    const up = upgradeAnnoIds();
    if (up && (up.upgraded || up.remapped || up.libraryFailed)) {
      console.log('[anno] upgrade ids ' + JSON.stringify(up));
    }
  } catch (err) { console.warn('[anno] id upgrade failed:', err && err.message); }
  // 上次改名只做了一半（PDF 换了名、库没写成功）的收拾一下
  try {
    const pr = applyPendingRenames();
    if (pr && pr.fixed) console.log('[rename] pending fixed ' + JSON.stringify(pr));
  } catch (err) { console.warn('[rename] pending apply failed:', err && err.message); }
  buildMenu();
  // 冒烟/截图/探针模式一律不起可见窗口，避免测试时屏幕上反复闪窗；
  // PDFREADER_HIDDEN 只隐藏窗口，不影响单实例锁（单实例测试要用）。
  // PDFREADER_PROBE_VISIBLE=1 时例外：窗口照常显示 —— 隐藏窗口不重绘，
  // 靠截图核对「布局类」的界面改动会看到旧帧，需要真实窗口才能验。
  const probeVisible = !!process.env.PDFREADER_PROBE_VISIBLE;
  const headless = (process.env.SMOKE_PDF || process.env.PDFREADER_LIBUI
    || process.env.PDFREADER_PROBE || process.env.PDFREADER_HIDDEN) && !probeVisible;
  createWindow({ show: !headless });

  // 启动后低优先级补索引：不阻塞首屏，也不在用户正打开文件时抢 CPU
  if (appSettings.autoIndex && !process.env.PDFREADER_NO_AUTO_INDEX) {
    setTimeout(() => {
      try {
        const items = library.summary().items;
        search.indexAll(items).then((r) => {
          if (r && (r.failed || r.done)) console.log('[fulltext] auto index ' + JSON.stringify({ done: r.done, skipped: r.skipped, failed: r.failed }));
        }).catch((err) => console.warn('[fulltext] auto index failed:', err && err.message));
      } catch (_) {}
    }, 1200);
  }

  // 通用探针：PDFREADER_PROBE 指向一个 module.exports = "(async()=>{...})()" 的探针脚本，
  // 在真实主进程（含全部 IPC handler）的渲染进程里执行，结果打到 [probe-result]。
  const probePath = process.env.PDFREADER_PROBE || (process.env.PDFREADER_LIBUI
    ? path.join(__dirname, '..', 'scripts', 'libui-check.js') : null);
  if (probePath && win) {
    win.webContents.once('did-finish-load', async () => {
      // 探针自带文档：先把 PDF 投给渲染层（不带 smoke 标记，避免冒烟自退出抢跑）
      if (process.env.PDFREADER_PROBE_PDF) {
        const payload = await readPdfPayload(process.env.PDFREADER_PROBE_PDF);
        if (!win || win.isDestroyed()) return;
        if (payload.ok) win.webContents.send('pdf-opened', payload);
        else console.error('[probe] open failed: ' + payload.error);
      }
      let res;
      try {
        const probe = require(probePath);
        res = await win.webContents.executeJavaScript(probe, true);
      } catch (e) { res = { fatal: String((e && e.message) || e) }; }
      console.log('[probe-result] ' + JSON.stringify(res));
      // 打包产物是 GUI 子系统，标准输出有时拿不到；测试可指定文件落盘作为证据
      if (process.env.PDFREADER_PROBE_OUT) {
        try { fs.writeFileSync(process.env.PDFREADER_PROBE_OUT, JSON.stringify(res)); } catch (_) {}
      }
      // 可选：探针跑完后抓一帧，供离线核对 UI（不会影响正常使用）。
      // 隐藏窗口的 rAF 会被降到 ~1Hz，300ms 抓到的可能是过期帧，这里等足一帧多一点。
      if (process.env.PDFREADER_PROBE_SHOT) {
        try {
          await new Promise((r) => setTimeout(r, 1600));
          const img = await win.capturePage();
          fs.writeFileSync(process.env.PDFREADER_PROBE_SHOT, img.toPNG());
          console.log('[probe-shot] written ' + process.env.PDFREADER_PROBE_SHOT);
        } catch (e) { console.error('[probe-shot] fail ' + ((e && e.message) || e)); }
      }
      managedMtran.stop();
      documentTranslation.stopTranslation();
      app.exit(0);
    });
    return; // 探针模式不处理命令行文件
  }

  // 双击 PDF / 右键「打开方式」：文件路径由命令行传入
  openFromPath(pdfArgFrom(process.argv));
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// ---------- 关窗前先把没落盘的改动存完（v1.6d） ----------
// 标注与笔记都是防抖保存（600 / 700ms），用户改完立刻点 ✕ 会丢掉最后一批改动。
// 这里做一次握手：主进程拦下 close → 通知渲染层 flush → 渲染层回报结果 → 再真正关闭。
// 三条边界：
//   1. 渲染层卡住也不能关不掉——4 秒超时后强制放行；
//   2. 保存**失败**时保留窗口与内存内容，弹窗让用户选（继续关 / 回去处理）；
//   3. 握手期间重复点 ✕ 不重复发请求（closing 标志）。
let closeAllowed = false;
let closing = false;

function requestRendererFlush() {
  if (!win || win.isDestroyed()) { closeAllowed = true; return; }
  let done = false;
  let timer = null;
  let rounds = 0;
  const onReady = (_e, info) => finish(!info || info.ok !== false, info && info.error);
  function finish(ok, error) {
    if (done) return;
    done = true;
    closing = false;
    if (timer) { clearTimeout(timer); timer = null; }
    ipcMain.removeListener('app-close-ready', onReady);
    if (!ok) {
      // 存不进去：别把窗口关掉，内存里那份还在，用户还有机会处理
      if (!win || win.isDestroyed()) return;
      const r = dialog.showMessageBoxSync(win, CloseDlg.saveFailedPrompt(error));
      if (r === 0) { closeAllowed = true; try { win.close(); } catch (_) {} }
      return;
    }
    closeAllowed = true;
    try { win.close(); } catch (_) {}
  }
  // 到点了还没回话：**不能当成成功**。保存慢（大文件、慢盘、防抖排队）时强行关掉
  // 就等于把没写完的改动扔了。这里问一次，默认继续等。
  // 「继续等待」永远在，且是 cancelId——按 Esc / 点右上角关闭都等同于继续等待，
  // 只有明确点「仍然关闭」才放弃（R-v1.6f-02）。
  function waitMore() {
    if (done) return;
    rounds++;
    const r = dialog.showMessageBoxSync(win, CloseDlg.waitPrompt(rounds));
    if (r === 0) { timer = setTimeout(waitMore, 4000); return; }
    finish(true);   // 用户明确选择放弃，不是程序替他决定
  }
  timer = setTimeout(waitMore, 4000);
  ipcMain.on('app-close-ready', onReady);
  try { win.webContents.send('app-will-close'); }
  catch (_) { finish(true); }
}

// 「关闭当前页面」模式下，渲染层确认没有任何打开的标签（在书库再点 ✕）时放行关窗退出。
ipcMain.on('app-close-window', () => {
  closeAllowed = true;
  closing = false;
  try { if (win && !win.isDestroyed()) win.close(); } catch (_) {}
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 索引 worker 是常驻线程，退出前显式收掉，别让它拖住进程
app.on('will-quit', () => {
  try { search.stop(); } catch (_) {}
  documentLoader.stop();
  documentTranslation.stopTranslation();
  managedMtran.stop();
});
