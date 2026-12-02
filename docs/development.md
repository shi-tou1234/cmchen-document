# 开发、测试与打包

本文面向维护者。用户操作见 [README](../README.md)，数据与异步约定见 [architecture.md](architecture.md)。

## 环境与启动

64 位 Windows 10/11，Node.js 24+ 和 npm。本次打包验证在 Windows 11 上完成。当前 Electron 45.5.0、PDF.js 6.5.438、electron-builder 24，以 lockfile 为准。候选索引用内置 node:sqlite。

```powershell
npm ci --no-audit --no-fund
npm run setup
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
npm start
```

setup 会显式下载 Electron，并把 PDF.js 浏览器构建复制到忽略目录 src/renderer/pdfjs/。仅需要重复制 PDF.js 资源时运行 npm run copy-pdfjs。

## 源码测试

npm test 跑主流程，覆盖阅读与会话、检索、综述、中文 PDF、OCR、缩放与分屏、备份和进程桥接。npm test -- --all 才运行其余专项脚本。已有的大量索引对照压测可加 --extended。

| 命令 | 覆盖 |
| --- | --- |
| `node scripts/test-reading.js` | 标签、关窗保存、会话恢复、阅读进度和导航回退 |
| `node scripts/test-retrieval.js` | 正文索引、排序分页、命中跳转、索引 Worker 和事件刷新 |
| `node scripts/test-research-notes.js` | 综述生成、界面入口、引用和输出 |
| `node scripts/test-retrieval.js paging` | 单独运行分页场景。其它分组同样支持具体场景名 |
| `node scripts/test-retrieval.js worker --extended` | 手动运行较大的 Worker 与进程内对照压测 |

分组内仍为每个场景启动隔离的进程，测试数据、配置和会话使用夹具。性能脚本单独运行，打包冒烟需要明确指定待测产物。

### 测试隔离与判定

| 设置 | 用途 |
| --- | --- |
| PDFREADER_LIBRARY | 指定隔离 library.json |
| PDFREADER_DATA_DIR | 指定隔离索引、资源与备份目录 |
| --user-data-dir | 隔离 Electron 设置、会话和标注 |
| PDFREADER_NO_AUTO_INDEX | 关闭自动索引，稳定无关测试 |
| PDFREADER_PROBE | 指定返回 checks 的渲染器探针 |
| PDFREADER_PROBE_PDF | 预先打开测试 PDF |
| PDFREADER_PROBE_OUT / PDFREADER_PROBE_SHOT | 输出结构化结果或截图 |
| PDFREADER_PROBE_VISIBLE | 显示窗口，用于真实布局检查 |

- 不使用真实 %APPDATA%/trove，也不让旧应用迁移把真实数据带进测试。
- 测试数据目录切换时不要固定 PDFREADER_DATA_DIR，否则会掩盖当前目录变化。
- 隐藏窗口的 rAF/平滑滚动可能延迟；页码测试可用单页模式，但不能据此声称连续滚动视觉已验收。
- 每个探针必须包含有效断言。PASS (0)、只检查按钮存在或固定返回 true 不能证明端到端流程正确。
- IPC 结果和进度事件是不同投递链路；需要等待事件后再解除订阅。
- 故障注入限定在临时进程和目录。测试保存失败时同时核对编辑器、库缓存、落盘文件、提示与后续重试。
- 会话恢复要逐个核对内存和磁盘页码，并切到后台标签验证，不能只检查标签数量或激活项。
- 视图旋转要同时核对「布局槽宽高互换」和「标注坐标不变」；涉及坐标的功能（选区、画笔、灯箱、放大锚点）必须用 `getScreenCTM()` 逆矩阵验一遍，不能只看页面截图。
- 朗读测试用 `App._setSpeechDriver()` 注入假语音驱动逐句推进，不要依赖机器上是否装了语音引擎，也不要断言真的出声。
- 修改后运行对应回归；全量通过后，只有新变化或未解决风险才需要重复扩大测试。

## 打包与产物验证

打包会生成 build/。验证发布产物时，必须确认它由当前待发布源码构建。

```powershell
npm run copy-pdfjs
npx electron-builder --win dir
```

如需手动嵌图标，只对 build/win-unpacked/Trove.exe 运行缓存中的 rcedit-x64.exe，指定 assets/icon.ico，再从该目录生成两类包：

```powershell
npx electron-builder --win portable --prepackaged "build/win-unpacked"
npx electron-builder --win nsis --prepackaged "build/win-unpacked"
node scripts/test-packaged.js "build/Trove-<版本>-portable.exe"
```

不要对最终 portable 或安装包运行 rcedit：它们包含自解压附加数据，改 PE 资源可能破坏整个包，即使工具退出码为 0。

build.files 包含 PDF.js ESM 构建、匹配的 Worker、字符映射、字体、ICC 和 WASM 资源。Node 侧只提取文本和题录，Windows 构建略去它的可选 Canvas 二进制。页面和图片由 Chromium 绘制。--prepackaged 必须明确传目录。图标源与生成脚本在 assets/、scripts/make-icon.js、scripts/make-ico.js。

发布前分别检查源码回归、当前提交构建、打包冒烟、隔离安装/启动/卸载及快捷方式。记录安装包字节数、构建提交与日期；卸载默认保留用户数据。签名、版本升级、发布、提交和推送按用户明确要求执行，测试通过本身不意味着授权发布。

## 文档维护

文档索引见 [docs/README.md](README.md)。功能与使用方法更新根 README，架构和开发约定更新对应长期文档，版本变化汇总到 CHANGELOG。README 保持面向使用者，不收录逐项 bug 修复过程。不要新增逐轮审核、验收、修复计划或开发流水记录；测试场景保留在正式回归脚本中。

移动、改名或删文档后跑一遍链接检查（扫全仓 md 的相对链接，外链与纯锚点跳过，围栏代码块与行内代码里的 `[x](y)` 视为举例不算）：

```bash
node scripts/check-doc-links.js
```

退出码 0 表示 0 死链；有死链时逐条打印 `文件:行号 -> 目标` 并以 1 退出。这不是 `test-*.js`，不会进上面的全量循环。

## 修改约定

- 所有删除入口只改索引，不删除原始文档。
- 异步扫描/加载/弹层要捕获所属文档或请求代际，等待后再次确认归属。
- 两个 PDF 观察器分别管理预渲染与当前页，不能合并；单页模式不由观察器回收。
- PDF.js 使用字节副本，避免 ArrayBuffer 转移后导出失败。
- 模板追加与光标插入是不同语义；不能复用替换选区的函数。
- 富文本 html 是正文，text 是检索内容；链接转换同时兼容标准 href 和内部 data-md-link，并保留协议校验。
- 新增条目 / 笔记字段时，`migrateItem`、写入函数与 `publicItem` 三处要一起改：漏了 `publicItem` 就是「存得进、界面读不回」，纯 Node 单测发现不了。回归要**从 `summary()` 读回来**验，而不是只查内存对象。
- 需要「写在设置里、算在导出里」的样式（例如笔记标题倍率），预览用 CSS 变量、导出算成绝对单位，两处必须读同一个设置值；CSS 变量**不要**在子容器里重复声明，局部声明会遮蔽 `:root`，表现是「滑杆动了、预览没动」。
- 导出前必须确认保存成功，缺图和部分 PDF 导出必须明确提示。
- 迁移和恢复先暂存，再提交；出错保留恢复证据。
- 大列表单击保持节点与选择状态，避免重绘破坏双击；不要在 pointermove 中反复读取布局。
- 版本号修改时同时核对 package.json、package-lock.json、产物名称与文档；库格式版本升级还要更新迁移和相关测试。

## 常见问题与清理

| 现象 | 排查入口 |
| --- | --- |
| 启动无窗口 | ELECTRON_RUN_AS_NODE、Electron 安装、copy-pdfjs |
| 页面脚本 404 | src/renderer/pdfjs/ 是否已生成 |
| 打包后索引缺模块 | build.files 中 pdfjs-dist 资源 |
| PDF 放大后左侧不可达 | 页面 flex 溢出对齐，检查 safe center |
| 单实例回归异常 | 隔离 userData 与 TEST_MODE 是否误关闭了锁 |
| 保存失败但导出成功 | 保存返回值、await 与错误提示 |
| 导出来源链接消失 | HTML/Markdown 转换是否保留 data-md-link |
| 恢复后台页码变成 1 | 加载完成时序、标签归属及 syncActiveTab |

正常保留 node_modules/、build/、src/renderer/pdfjs/。assets/sample-annotated.pdf 是 test-export.js 的可再生输出；确认无用途后可删除。清理仅针对明确归属的临时数据，不删除正式回归脚本、用户文档或未知运行时目录。
