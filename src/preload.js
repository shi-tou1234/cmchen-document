const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 标注 / 书签请求统一带「文档会话 id」：
// 路径不是文档身份（同一个路径在不同时刻可以是两份不同的文件），改名后路径也会变，
// 所以在途请求要靠会话 id 让主进程认回它现在该写哪一份 sidecar（J01 / J02 / J03）。
// 没传会话 id 的调用（探针、老调用方）行为不变：主进程按传进来的路径直接定位。
function annoPayload(payload, opts) {
  const id = opts && opts.sessionId;
  if (id) payload.sessionId = String(id);
  return payload;
}

contextBridge.exposeInMainWorld('pdfBridge', {
  // 主应用窗口标记（main.js 的 additionalArguments）；独立测试窗口为 false
  isApp: process.argv.includes('--pdfreader-app'),
  // 主动请求主进程弹出打开对话框，返回 { ok, kind, fileName, filePath, startPage, data|pages }
  openPdfDialog: () => ipcRenderer.invoke('open-pdf-dialog'),
  // 只选文档路径（可多选），不读取/转换内容；库界面「添加文档」用
  pickDocuments: () => ipcRenderer.invoke('pick-documents'),
  // 订阅来自菜单「打开 PDF」/最近文件/命令行 的打开事件
  onPdfOpened: (cb) => {
    ipcRenderer.on('pdf-opened', (_e, payload) => cb(payload));
  },
  // 拖拽进来的 File 取真实磁盘路径（Electron 32 起 File.path 被移除，必须走 webUtils）
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ''; } catch (_) { return ''; }
  },
  // v18：文档快速切换用——最近打开列表 / 直接打开某个路径
  recentList: () => ipcRenderer.invoke('recent-list'),
  openPath: (path) => ipcRenderer.invoke('open-path', { path }),
  // 上报当前页码（主进程按文件记住，下次打开回到同一页）
  reportPage: (path, page, total) => ipcRenderer.send('set-page', { path, page, total }),
  // 拖拽打开的文件也要进「最近打开」
  noteRecent: (path, page) => ipcRenderer.invoke('note-recent', { path, page }),
  // 冒烟模式回报结果
  reportSmoke: (data) => ipcRenderer.send('smoke-result', data),
  // 导出带标注的 PDF 副本（payload: { fileName, data, pages, outPath? }）
  exportPdf: (payload) => ipcRenderer.invoke('export-pdf', payload),
  // 批注归档：原文档 + 标注 JSON + 可读清单，打成一个 zip
  exportAnnoArchive: (info) => ipcRenderer.invoke('export-anno-archive', info),
  // 更新窗口标题
  setTitle: (t) => ipcRenderer.send('set-title', t),
  // 标注自动保存 / 恢复（按文件路径）
  // opts.force 只在用户确认「重建标注文件」时传：主进程会先备份损坏的原文件再写
  // opts.sessionId 是文档会话 id：改名后主进程据此把在途请求落到当前路径
  saveAnnos: (path, pages, opts) => ipcRenderer.invoke('anno-save',
    annoPayload({ path, pages, force: !!(opts && opts.force) }, opts)),
  // 登记 / 更新 / 注销一份文档的会话（{ id, path, closed? }）。
  // 必须在任何标注读写之前发出去：改名时主进程要按这份登记把在途请求落到新路径。
  annoSession: (info) => ipcRenderer.send('anno-session', info || {}),
  onSaveError: (cb) => ipcRenderer.on('save-error', (_e, message) => cb(message)),
  // 只要标注数组（老调用方 / 探针的用法）；读失败也给空数组，但不带状态
  loadAnnos: (path, opts) => ipcRenderer.invoke('anno-load', annoPayload({ path }, opts))
    .then((r) => (Array.isArray(r) ? r : (r && Array.isArray(r.pages) ? r.pages : []))),
  // 带状态的读法：{ ok, status: 'ok' | 'missing' | 'broken', pages, annoPath, error }
  // 渲染层必须用这个——「没有标注」和「读不出来」要分开，否则一次自动保存就把原文件覆盖了
  loadAnnosState: (path, opts) => ipcRenderer.invoke('anno-load', annoPayload({ path }, opts)),
  // 重试老标注的 ID 迁移（补 ID 已落盘、库里的标签关联还没写完时用）
  // 返回 { ok, migration: 'ok' | 'failed' | 'library-failed' | 'broken', error }
  migrateAnnos: (path, opts) => ipcRenderer.invoke('anno-migrate', annoPayload({ path }, opts)),
  // 标注条目化 —— 汇总所有文档的标注 + 给标注打标签
  listAnnotations: () => ipcRenderer.invoke('anno-list'),
  // 回顾（间隔重复）：卡片状态在 userData/recall.json，标注正文仍走 listAnnotations
  // v1.6d：关窗握手——主进程拦下 close 后通知渲染层先把没落盘的改动存完
  onWillClose: (cb) => {
    ipcRenderer.on('app-will-close', () => { try { cb(); } catch (_) {} });
  },
  closeReady: (info) => ipcRenderer.send('app-close-ready', info || {}),
  // 「关闭当前页面」模式：系统 ✕ 被主进程拦下后转给渲染层处理标签；无标签可关时再确认关窗
  onAppCloseRequest: (cb) => {
    ipcRenderer.on('app-request-close', () => { try { cb(); } catch (_) {} });
  },
  closeWindowNow: () => ipcRenderer.send('app-close-window'),
  recall: {
    state: (limit) => ipcRenderer.invoke('recall-state', { limit }),
    add: (ids) => ipcRenderer.invoke('recall-add', { ids }),
    rate: (id, rating) => ipcRenderer.invoke('recall-rate', { id, rating }),
    remove: (id) => ipcRenderer.invoke('recall-remove', { id }),
    outline: () => ipcRenderer.invoke('recall-outline'),
    setDepth: (id, depth) => ipcRenderer.invoke('recall-depth', { id, depth }),
  },
  feedFetch: (url) => ipcRenderer.invoke('feed-fetch', { url }),
  feedAdd: (url) => ipcRenderer.invoke('feed-add', { url }),
  feedRemove: (id) => ipcRenderer.invoke('feed-remove', { id }),
  addItem: (fields) => ipcRenderer.invoke('lib-add-item', fields),
  // 相似文献：按全文索引的词袋算（主进程只读索引，不联网）
  similarDocs: (info) => ipcRenderer.invoke('similar-docs', info),
  // 跨文档 Portal：参考文献条目 → 库里那一篇 + 起始页
  portalTarget: (info) => ipcRenderer.invoke('portal-target', info),
  // Overview：机器没把握时把候选列出来，由用户挑；portal-pick 是挑完之后补起始页
  portalCandidates: (info) => ipcRenderer.invoke('portal-candidates', info),
  portalPick: (info) => ipcRenderer.invoke('portal-pick', info),
  // 参考文献表批量入库：先 dryRun 预览（不联网），再按勾选导入
  importReferences: (info) => ipcRenderer.invoke('import-references', info),
  onRefImportProgress: (fn) => {
    const h = (_e, msg) => { try { fn(msg); } catch (_) {} };
    ipcRenderer.on('refi-progress', h);
    return () => ipcRenderer.removeListener('refi-progress', h);
  },
  bookmarksLoad: (path, opts) => ipcRenderer.invoke('bookmarks-load', annoPayload({ path }, opts)),
  saveManualReference: (info) => ipcRenderer.invoke('manual-reference-save', info),
  bookmarksSave: (path, bookmarks, opts) => ipcRenderer.invoke('bookmarks-save',
    annoPayload({ path, bookmarks }, opts)),
  readingStatsLoad: () => ipcRenderer.invoke('reading-stats-load'),
  readingStatsMerge: (stats) => ipcRenderer.invoke('reading-stats-merge', { stats }),
  setAnnoTags: (id, tags) => ipcRenderer.invoke('anno-set-tags', { id, tags }),
  addAnnoTags: (ids, tags) => ipcRenderer.invoke('anno-add-tags', { ids, tags }),
  removeAnnoTag: (id, tag) => ipcRenderer.invoke('anno-remove-tag', { id, tag }),
  // v8：标注是库里的对象 —— 可编辑文字/批注/颜色，可与条目双向关联
  updateAnno: (id, patch) => ipcRenderer.invoke('anno-update', { id, patch }),
  linkAnno: (id, itemKey) => ipcRenderer.invoke('anno-link', { id, itemKey }),
  onAnnoReload: (cb) => { ipcRenderer.on('anno-reload', (_e, info) => cb(info)); },
  // v8：从标注生成带页面截图的笔记
  noteFromAnno: (info) => ipcRenderer.invoke('note-from-anno', info),
  noteImage: (path) => ipcRenderer.invoke('note-image', { path }),
  // v9：图片标注落盘（灯箱「存为标注」）
  saveImageAnno: (info) => ipcRenderer.invoke('anno-save-image', info),
  // 批注导出为纯文本笔记
  exportNote: (info) => ipcRenderer.invoke('export-note', info),
  // v33：导出一条库内笔记为自包含文件（HTML 含图片 / Markdown 带相对图片目录）
  exportNoteBundle: (info) => ipcRenderer.invoke('export-note-bundle', info),
  // 菜单命令：专注阅读模式 / 导出当前页图片（主进程菜单触发）
  onToggleFocusMode: (cb) => { ipcRenderer.on('toggle-focus-mode', () => cb()); },
  onExportPagePng: (cb) => { ipcRenderer.on('export-page-png', () => cb()); },
  // 复制纯文本到系统剪贴板（v14：复制引用等）
  copyText: (text) => ipcRenderer.invoke('copy-text', { text }),
  copyImage: (dataUrl) => ipcRenderer.invoke('copy-image', dataUrl),
  supportsPdfOcr: process.platform === 'win32',
  recognizePdfPage: (png) => ipcRenderer.invoke('recognize-pdf-page', png),
  readPdfOcr: (info) => ipcRenderer.invoke('pdf-ocr-read', info),
  savePdfOcr: (info) => ipcRenderer.invoke('pdf-ocr-save', info),
  // v9：打开网页链接（笔记 Markdown 预览里的链接）
  openExternal: (url) => ipcRenderer.invoke('open-external', { url }),
  openOriginalOffice: (filePath) => ipcRenderer.invoke('open-original-office', filePath),
  // v9：打印当前文档（交给系统默认程序）
  printFile: (path) => ipcRenderer.invoke('print-file', { path }),
  // v20：把当前页导出成 PNG（数据是 dataURL）
  exportPagePng: (info) => ipcRenderer.invoke('export-page-png', info),
  // v21：把所有文档的批注汇总成一份 Markdown（outPath 可选，给了就不弹对话框）
  exportAllNotes: (outPath) => ipcRenderer.invoke('export-all-notes', { outPath }),
  // 通用「保存文本」对话框（参考文献表用；Markdown / 纯文本）
  saveText: (info) => ipcRenderer.invoke('save-text', info),
  // v26：去掉原生菜单栏（文件/视图/系统）后，这几件事改从界面发起
  clearRecent: () => ipcRenderer.invoke('clear-recent'),
  setDefaultPdfReader: () => ipcRenderer.invoke('set-default-pdf-reader'),
  openDevTools: () => ipcRenderer.invoke('open-devtools'),
  appInfo: () => ipcRenderer.invoke('app-info'),
  // 应用设置（v11）
  getSettings: () => ipcRenderer.invoke('settings-get'),
  translateEnglish: (texts) => ipcRenderer.invoke('translate-english', texts),
  translateReadingText: (texts) => ipcRenderer.invoke('translate-reading-text', texts),
  warmReadingTranslation: () => ipcRenderer.send('warm-reading-translation'),
  findPdfTranslation: (path) => ipcRenderer.invoke('find-pdf-translation', path),
  translatePdfDocument: (request) => ipcRenderer.invoke('translate-pdf-document', request),
  onPdfTranslationStatus: (cb) => ipcRenderer.on('translate-pdf-status', (_e, info) => cb(info)),
  setSettings: (patch) => ipcRenderer.invoke('settings-set', patch),
  // v33：阅读会话（restoreTabs）——标签清单存取 + 按路径取回文档 + 启动恢复事件
  saveSession: (info) => ipcRenderer.send('session-save', info),
  getSession: () => ipcRenderer.invoke('session-get'),
  openDocPath: (info) => ipcRenderer.invoke('open-doc-path', info),
  onSessionRestore: (cb) => { ipcRenderer.on('session-restore', (_e, info) => cb(info)); },
  // 菜单/主进程改动库后通知库界面刷新
  onLibChanged: (cb) => { ipcRenderer.on('lib-changed', () => cb()); },
  onOpenSettings: (cb) => { ipcRenderer.on('open-settings', () => cb()); },
  // 本地文献库 API
  lib: {
    summary: () => ipcRenderer.invoke('lib-summary'),
    addPdf: (path, opts) => ipcRenderer.invoke('lib-add-pdf', { path, opts }),
    // v9：独立笔记条目
    newNote: (info) => ipcRenderer.invoke('lib-new-note', info),
    openItem: (key, page) => ipcRenderer.invoke('lib-open-item', { key, page }),
    updateItem: (key, patch) => ipcRenderer.invoke('lib-update-item', { key, patch }),
    // 回收站：removeItem 现在等于“移入回收站”（软删除）
    removeItem: (key) => ipcRenderer.invoke('lib-remove-item', { key }),
    trashItem: (key) => ipcRenderer.invoke('lib-trash-item', { key }),
    restoreItem: (key) => ipcRenderer.invoke('lib-restore-item', { key }),
    deleteItem: (key) => ipcRenderer.invoke('lib-delete-item', { key }),
    emptyTrash: () => ipcRenderer.invoke('lib-empty-trash'),
    addCollection: (name, parentId) => ipcRenderer.invoke('lib-add-collection', { name, parentId }),
    removeCollection: (id) => ipcRenderer.invoke('lib-remove-collection', { id }),
    renameCollection: (id, name) => ipcRenderer.invoke('lib-rename-collection', { id, name }),
    setCollectionColor: (id, color) => ipcRenderer.invoke('lib-set-collection-color', { id, color }),
    setTagColor: (tag, color) => ipcRenderer.invoke('lib-set-tag-color', { tag, color }),
    addRelation: (key, otherKey) => ipcRenderer.invoke('lib-add-relation', { key, otherKey }),
    removeRelation: (key, otherKey) => ipcRenderer.invoke('lib-remove-relation', { key, otherKey }),
    moveItem: (key, collectionId) => ipcRenderer.invoke('lib-move-item', { key, collectionId }),
    setCollections: (key, collectionIds) => ipcRenderer.invoke('lib-set-collections', { key, collectionIds }),
    addTag: (key, tag) => ipcRenderer.invoke('lib-add-tag', { key, tag }),
    removeTag: (key, tag) => ipcRenderer.invoke('lib-remove-tag', { key, tag }),
    // v21：标签重命名 / 合并 / 全局移除
    renameTag: (from, to) => ipcRenderer.invoke('lib-rename-tag', { from, to }),
    mergeTags: (from, into) => ipcRenderer.invoke('lib-merge-tags', { from, into }),
    removeTagEverywhere: (tag) => ipcRenderer.invoke('lib-remove-tag-everywhere', { tag }),
    // v23：阅读笔记（一条文献挂多条笔记）
    addNote: (key, note) => ipcRenderer.invoke('lib-add-note', { key, note }),
    updateNote: (key, id, patch) => ipcRenderer.invoke('lib-update-note', { key, id, patch }),
    removeNote: (key, id) => ipcRenderer.invoke('lib-remove-note', { key, id }),
    // v9：按父条目元数据重命名附件文件（标注与全文索引随迁）
    renameFile: (keys) => ipcRenderer.invoke('lib-rename-file', { keys }),
    // v9：撤销 / 重做（快照式，覆盖删除、标签、收藏集、批量等）
    undo: () => ipcRenderer.invoke('lib-undo'),
    redo: () => ipcRenderer.invoke('lib-redo'),
    undoInfo: () => ipcRenderer.invoke('lib-undo-info'),
    onFilesRenamed: (cb) => { ipcRenderer.on('files-renamed', (_e, info) => cb(info)); },
    revealItem: (key) => ipcRenderer.invoke('lib-reveal-item', { key }),
    relinkItem: (key) => ipcRenderer.invoke('lib-relink-item', { key }),
    // 2026-10-29：按指纹扫描文件夹，批量找回被移动/改名的附件
    relinkScan: (dir) => ipcRenderer.invoke('lib-relink-scan', { dir }),
    // 2026-10-29：从 PDF 首页识别 DOI / arXiv 并补全题录（只填空字段）
    identifyItem: (key, timeout) => ipcRenderer.invoke('lib-identify-item', { key, timeout }),
    // 2026-10-29：批注 → 跨条目综述草稿（Markdown）
    reviewDraft: (opts) => ipcRenderer.invoke('lib-review-draft', opts || {}),
    // 2026-10-29：对照视图的候选文献（有现存 PDF 的条目）
    pdfList: () => ipcRenderer.invoke('lib-pdf-list'),
    // v11：库级全文检索 / 备份 / 数据目录
    // v33：opts.offset / opts.limit 翻页；返回带 total 与各类命中数 counts
    searchFull: (query, opts) => ipcRenderer.invoke('lib-search-full', Object.assign({ query }, opts || {})),
    ftStatus: () => ipcRenderer.invoke('lib-ft-status'),
    indexAll: (force) => ipcRenderer.invoke('lib-ft-index', { force: !!force }),
    ftClear: () => ipcRenderer.invoke('lib-ft-clear'),
    // 增量索引广播：worker 建好一个文件发一次 change，整批结束发一次 idle。
    // 返回取消订阅函数，面板关掉时可以解绑。
    onFtIndexChanged: (cb) => {
      const h = (_e, info) => { try { cb(info); } catch (_) {} };
      ipcRenderer.on('ft-index-changed', h);
      return () => ipcRenderer.removeListener('ft-index-changed', h);
    },
    onFtIndexIdle: (cb) => {
      const h = (_e, info) => { try { cb(info); } catch (_) {} };
      ipcRenderer.on('ft-index-idle', h);
      return () => ipcRenderer.removeListener('ft-index-idle', h);
    },
    backup: (outPath) => ipcRenderer.invoke('lib-backup', { outPath }),
    restore: (filePath) => ipcRenderer.invoke('lib-restore', { path: filePath }),
    chooseDataDir: (path, mode) => ipcRenderer.invoke('lib-choose-data-dir', { path, mode }),
    openDataDir: () => ipcRenderer.invoke('lib-open-data-dir'),
    // v12：元数据 / 文献格式 / 查重 / 批量 / 智能收藏集
    fetchMetadata: (identifier) => ipcRenderer.invoke('lib-fetch-metadata', { identifier }),
    // v9：抓 PDF 全文
    fetchPdf: (key, url, doi) => ipcRenderer.invoke('lib-fetch-pdf', { key, url, doi }),
    // v1.6：把题录写进 PDF 副本（默认另存，不动原文件）
    writePdfMeta: (key, outPath) => ipcRenderer.invoke('lib-write-pdf-meta', { key, outPath }),
    // v31：批量抓取 + 进度订阅 + 网页快照
    fetchPdfBatch: (keys, opts) => ipcRenderer.invoke('lib-fetch-pdf-batch',
      Object.assign({ keys: Array.isArray(keys) ? keys : [] }, opts || {})),
    cancelFetchPdfBatch: () => ipcRenderer.invoke('lib-fetch-pdf-batch-cancel'),
    onFetchPdfProgress: (cb) => {
      const h = (_e, payload) => { try { cb(payload); } catch (_) {} };
      ipcRenderer.on('lib-fetch-pdf-progress', h);
      return () => ipcRenderer.removeListener('lib-fetch-pdf-progress', h);
    },
    snapshotPage: (key, url) => ipcRenderer.invoke('lib-snapshot', { key, url }),
    openSnapshot: (key) => ipcRenderer.invoke('lib-open-snapshot', { key }),
    // 同时兼容 importRefs(text, name) 与 importRefs({ text, name })；
    // 无参调用表示“弹系统文件对话框”，由主进程判断。
    importRefs: (text, name) => ipcRenderer.invoke('lib-import-refs',
      (text && typeof text === 'object') ? text : { text, name }),
    exportRefs: (outPath, format) => ipcRenderer.invoke('lib-export-refs',
      (outPath && typeof outPath === 'object') ? outPath : { outPath, format }),
    // v32：CSL 样式（<数据目录>/styles/*.csl）
    cslStyles: () => ipcRenderer.invoke('csl-styles'),
    cslImport: () => ipcRenderer.invoke('csl-import'),
    cslRemove: (id) => ipcRenderer.invoke('csl-remove', { id }),
    duplicates: () => ipcRenderer.invoke('lib-duplicates'),
    mergeItems: (keepKey, otherKeys) => ipcRenderer.invoke('lib-merge-items', { keepKey, otherKeys }),
    bulkUpdate: (keys, patch) => ipcRenderer.invoke('lib-bulk-update', { keys, patch }),
    trashItems: (keys) => ipcRenderer.invoke('lib-trash-items', { keys }),
    addSearch: (name, query, spec) => ipcRenderer.invoke('lib-add-search', { name, query, spec }),
    removeSearch: (id) => ipcRenderer.invoke('lib-remove-search', { id }),
  },
});
