'use strict';
/*
 * 窗口右上角 ✕ 关闭行为的真实 Electron 回归：
 *
 * 走真实 src/main.js + preload + renderer，由主进程调用 win.close() 触发真实的
 * 'close' 事件拦截（探针框架结束时用 app.exit，绕过了 close，所以这里单独拉起）。
 *
 * 覆盖：
 *   模式 current（默认「关闭当前页面」）：
 *     1. 默认设置就是 current，书库开着但后台有标签时点 ✕ → 留在书库不关标签也不退出；
 *     2. 在阅读界面点 ✕ → 只关当前标签，切到剩下的标签，窗口不关；
 *     3. 只剩最后一个标签时点 ✕ → 关掉它并回到书库，窗口不关；
 *     4. 书库已无打开标签时再点 ✕ → 真正关窗退出（不会把用户困在关不掉的窗口里）。
 *   模式 all（「关闭全部页面」）：
 *     5. 开着多个标签时点 ✕ → 走原有关窗握手，把窗口（含全部标签）一次关掉退出。
 *
 * 运行：node scripts/test-close-behavior.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-close-behavior-'));

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '  <- ' + JSON.stringify(detail) : '')); }
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } }
function cleanEnv() {
  const e = Object.assign({}, process.env);
  for (const k of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'PDFREADER_PROBE', 'PDFREADER_LIBUI', 'SMOKE_PDF', 'SMOKE_SHOT']) delete e[k];
  return e;
}

const HARNESS = `'use strict';
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const ROOT = __ROOT__, CFG = __CFG__;

process.env.PDFREADER_TEST = '1';
process.env.PDFREADER_HIDDEN = '1';
process.env.PDFREADER_NO_AUTO_INDEX = '1';
process.env.PDFREADER_LIBRARY = CFG.libFile;
process.env.PDFREADER_DATA_DIR = CFG.data;
app.setPath('userData', CFG.ud);
require(path.join(ROOT, 'src/main.js'));

let win = null;
const result = { steps: {}, closed: false, error: '' };
const save = () => { try { fs.writeFileSync(CFG.out, JSON.stringify(result)); } catch (_) {} };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (fn, arg) => win.webContents.executeJavaScript('(' + fn.toString() + ')(' + JSON.stringify(arg) + ')', true);
async function until(fn, label) {
  for (let i = 0; i < 300; i++) {
    const r = await fn();
    if (r) return r;
    await pause(40);
  }
  throw new Error('wait timeout: ' + label);
}
function openDoc(file) {
  win.webContents.send('pdf-opened', {
    ok: true, filePath: file, fileName: path.basename(file), startPage: 1,
    data: new Uint8Array(fs.readFileSync(file)),
  });
}
async function hideLibrary() {
  await run(() => { LibraryUI.hide(); return true; });
  await until(() => run(() => document.getElementById('library').hidden === true), 'library hidden');
}

app.whenReady().then(async () => {
  await pause(250);
  win = BrowserWindow.getAllWindows()[0];
  if (!win) throw new Error('no main window');
  if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));
  win.webContents.setBackgroundThrottling(false);
  await pause(400);

  try {
    openDoc(CFG.a);
    await until(() => run(() => App.tabs.length === 1 && !!App.state.rendered.get(1)), 'render A');
    await hideLibrary();

    if (CFG.mode === 'all') {
      openDoc(CFG.b);
      await until(() => run((b) => App.tabs.length === 2 && App.state.filePath === b && !!App.state.rendered.get(1), CFG.b), 'open B');
      result.steps.tabsBeforeClose = await run(() => App.tabs.length);
      save();
      win.once('closed', () => {
        result.closed = true;
        save();
        app.exit(0);
      });
      win.close();
      setTimeout(() => { result.steps.allCloseTimedOut = true; save(); app.exit(2); }, 10000);
      return;
    }

    // ---- 模式 current ----
    result.steps.defaultCloseBehavior = await run(() => window.pdfBridge.getSettings().then((s) => s.closeBehavior));
    result.steps.selectValueOnOpen = await run(() => document.getElementById('set-close-behavior') ? document.getElementById('set-close-behavior').value : null);

    // 再开一个 B 标签
    openDoc(CFG.b);
    await until(() => run((b) => App.tabs.length === 2 && App.state.filePath === b && !!App.state.rendered.get(1), CFG.b), 'open B');

    // 1. 书库展开、后台有 2 个标签：点 ✕ 应留在书库、标签不动
    await run(() => { LibraryUI.show(); return true; });
    await until(() => run(() => LibraryUI.isOpen()), 'library shown');
    win.close();
    await until(() => run(() => App._lastCloseAction), 'lib close handled');
    result.steps.libCloseAction = await run(() => App._lastCloseAction);
    result.steps.libCloseTabs = await run(() => App.tabs.length);
    result.steps.aliveAfterLibClose = !win.isDestroyed();
    save();

    // 2. 回到阅读界面（当前是 B）：点 ✕ 只关 B，切到 A
    await hideLibrary();
    win.close();
    await until(() => run((a) => App.tabs.length === 1 && App.state.filePath === a && !!App.state.rendered.get(1), CFG.a), 'close B keep A');
    result.steps.afterOneCloseTabs = await run(() => App.tabs.map((t) => t.filePath));
    result.steps.oneCloseAction = await run(() => App._lastCloseAction);
    result.steps.aliveAfterOneClose = !win.isDestroyed();
    save();

    // 3. 只剩 A：点 ✕ 关掉 A 并回到书库，窗口保留
    win.close();
    await until(() => run(() => App.tabs.length === 0 && LibraryUI.isOpen()), 'return to library');
    result.steps.returnedAction = await run(() => App._lastCloseAction);
    result.steps.tabsAfterLastTabClose = await run(() => App.tabs.length);
    result.steps.aliveAfterLastTabClose = !win.isDestroyed();
    save();

    // 4. 书库已没有任何打开标签：再点 ✕ 应真正关窗退出
    win.once('closed', () => {
      result.closed = true;
      save();
      app.exit(0);
    });
    save();
    win.close();
    setTimeout(() => { result.steps.lastCloseTimedOut = true; save(); app.exit(2); }, 10000);
    return;
  } catch (err) {
    result.error = String((err && err.stack) || err);
    save();
    app.exit(1);
  }
}).catch((err) => {
  result.fatal = String((err && err.stack) || err);
  save();
  app.exit(1);
});
setTimeout(() => { result.timeout = true; save(); app.exit(3); }, 90000);
`;

function makeDir(name) {
  const dir = path.join(tmp, name);
  const ud = path.join(dir, 'ud');
  fs.mkdirSync(ud, { recursive: true });
  const a = path.join(dir, 'a.pdf');
  const b = path.join(dir, 'b.pdf');
  for (const p of [a, b]) fs.copyFileSync(path.join(ROOT, 'assets/sample.pdf'), p);
  return { dir, ud, a, b, out: path.join(dir, 'out.json') };
}

function runCase(mode) {
  const d = makeDir(mode);
  if (mode === 'all') {
    fs.writeFileSync(path.join(d.ud, 'settings.json'), JSON.stringify({ closeBehavior: 'all' }));
  }
  const cfg = Object.assign({}, d, {
    mode,
    libFile: path.join(d.dir, 'library.json'),
    data: path.join(d.dir, 'data'),
  });
  const hf = path.join(d.dir, 'harness.cjs');
  fs.writeFileSync(hf, HARNESS.split('__ROOT__').join(JSON.stringify(ROOT)).split('__CFG__').join(JSON.stringify(cfg)));
  const r = spawnSync(ELECTRON, [hf, '--no-sandbox', '--disable-gpu', '--disable-background-timer-throttling'], {
    cwd: ROOT, env: cleanEnv(), encoding: 'utf8', timeout: 110000, windowsHide: true,
  });
  fs.writeFileSync(path.join(d.dir, 'log.txt'), String((r && r.stdout) || '') + '\n' + String((r && r.stderr) || ''));
  return { cfg: d, res: readJson(d.out) || {}, code: r.status };
}

// A. 默认「关闭当前页面」
const cur = runCase('current');
const s = cur.res.steps || {};
ok('current 场景脚本执行无异常', !cur.res.error && !cur.res.fatal, cur.res.error || cur.res.fatal);
ok('默认 closeBehavior 为 current', s.defaultCloseBehavior === 'current', s.defaultCloseBehavior);
ok('设置下拉框读取到 current', s.selectValueOnOpen === 'current', s.selectValueOnOpen);
ok('书库打开但后台有标签：✕ 留在书库', s.libCloseAction === 'stay-library' && s.libCloseTabs === 2 && s.aliveAfterLibClose, s);
ok('阅读界面点 ✕：只关当前 B 标签并保留 A、窗口不关',
  s.oneCloseAction === 'closed-current' && Array.isArray(s.afterOneCloseTabs) && s.afterOneCloseTabs.length === 1 && s.afterOneCloseTabs[0] === cur.cfg.a && s.aliveAfterOneClose, s);
ok('最后一个标签点 ✕：回到书库且窗口不关',
  s.returnedAction === 'returned-library' && s.tabsAfterLastTabClose === 0 && s.aliveAfterLastTabClose, s);
ok('书库已无打开标签时再点 ✕：窗口真正关闭退出', cur.res.closed === true && !s.lastCloseTimedOut, cur.res);

// B. 「关闭全部页面」
const all = runCase('all');
ok('all 场景脚本执行无异常', !all.res.error && !all.res.fatal, all.res.error || all.res.fatal);
ok('关闭全部页面：开着 2 个标签时一次关掉窗口退出', all.res.closed === true && (all.res.steps || {}).tabsBeforeClose === 2 && !(all.res.steps || {}).allCloseTimedOut, all.res);

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
console.log('[close-behavior] ' + (fail ? 'FAIL (' + fail + '/' + (pass + fail) + ')' : 'PASS (' + pass + ')'));
process.exit(fail ? 2 : 0);
