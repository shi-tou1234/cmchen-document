'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quoted = (value) => JSON.stringify(value);
const FIXTURE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing
$bmp = [Drawing.Bitmap]::new(920, 420)
$g = [Drawing.Graphics]::FromImage($bmp)
$g.Clear([Drawing.Color]::White)
$g.DrawString('电流采样电阻 0805W8F1001T5E', [Drawing.Font]::new('Microsoft YaHei', 36), [Drawing.Brushes]::Black, 30, 90)
$g.DrawString('SCAN TEST 481', [Drawing.Font]::new('Arial', 38), [Drawing.Brushes]::Black, 30, 220)
$ms = [IO.MemoryStream]::new()
$bmp.Save($ms, [Drawing.Imaging.ImageFormat]::Png)

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$engine = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]::TryCreateFromUserProfileLanguages()
if (!$engine) {
  $engineType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
  $first = $engineType::AvailableRecognizerLanguages | Select-Object -First 1
  if ($first) { $engine = $engineType::TryCreateFromLanguage($first) }
}
ConvertTo-Json -Compress -InputObject @{ language = $engine.RecognizerLanguage.LanguageTag; png = [Convert]::ToBase64String($ms.ToArray()) }

`;

async function openFixture(dir) {
  const { PDFDocument, StandardFonts, degrees } = require('pdf-lib');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-EncodedCommand', Buffer.from(FIXTURE_SCRIPT, 'utf16le').toString('base64')],
  { encoding: 'utf8', timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  const fixture = JSON.parse(run.stdout);
  if (!fixture.language) return null;
  const scan = await PDFDocument.create();
  const image = await scan.embedPng(Buffer.from(fixture.png, 'base64'));
  const page = scan.addPage([460, 210]);
  page.drawImage(image, { x: 0, y: 0, width: 460, height: 210 });
  scan.addPage([210, 460]).drawImage(image, { x: 210, y: 0, width: 460, height: 210, rotate: degrees(90) });
  const scanFile = path.join(dir, 'scan.pdf');
  fs.writeFileSync(scanFile, await scan.save());
  const native = await PDFDocument.create();
  const font = await native.embedFont(StandardFonts.Helvetica);
  native.addPage([460, 210]).drawText('Native selectable text', { font, size: 20, x: 30, y: 120 });
  const nativeFile = path.join(dir, 'native.pdf');
  fs.writeFileSync(nativeFile, await native.save());
  return { scanFile, nativeFile, language: fixture.language };
}

async function runElectron(fixture) {
  const { app, BrowserWindow, clipboard } = require('electron');
  let copied = '';
  clipboard.writeText = (text) => { copied = text; };
  require('../src/main');
  await app.whenReady();
  let win;
  for (let i = 0; i < 80 && !win; i++) {
    win = BrowserWindow.getAllWindows()[0];
    if (!win) await wait(30);
  }
  assert.ok(win, 'browser window did not open');
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const until = async (condition, label, time = 10000) => {
    const end = Date.now() + time;
    while (Date.now() < end) {
      try { if (await js(condition)) return; } catch (_) {}
      await wait(40);
    }
    const status = await js("document.querySelector('#toast')?.textContent");
    throw new Error(label + ' — ' + status);
  };
  await until("window.App?.els.pages && document.readyState === 'complete'", 'renderer startup');
  const open = async (file) => js('(async()=>App.openDocument(await pdfBridge.openDocPath({path:' + quoted(file) +
    '}), {newTab:true}))()');
  const pageMenu = (page = 1) => js("document.querySelector('#page-" + page + " .textlayer').dispatchEvent(new MouseEvent('contextmenu'," +
    "{bubbles:true,cancelable:true,clientX:220,clientY:240}))");
  const menuClick = (label) => js("[...document.querySelectorAll('.ctx-menu button')].find(b=>b.textContent.trim()===" +
    quoted(label) + ").click()");
  await open(fixture.scanFile);
  await until("App.state.rendered.get(1) && App.state.textCache.has(1)", 'initial scan page');
  assert.equal(await js("document.querySelectorAll('#page-1 .textlayer span').length"), 0);
  await pageMenu();
  await menuClick('识别此页文字');
  await until("document.querySelector('#page-1 .textlayer').textContent.includes('0805W8F1001T5E')", 'OCR text layer', 27000);
  const input = await js("(() => { const model = [...document.querySelectorAll('#page-1 .textlayer span')]" +
    ".find(node=>node.textContent==='0805W8F1001T5E').getBoundingClientRect();" +
    "return { x1:Math.round(model.left+2), x2:Math.round(model.right-2), y:Math.round(model.bottom-2) }; })()");
  assert.ok(input.x2 > input.x1);
  wc.sendInputEvent({ type: 'mouseDown', x: input.x1, y: input.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 9; i++) {
    await wait(15);
    wc.sendInputEvent({ type: 'mouseMove', x: Math.round(input.x1 + (input.x2 - input.x1) * i / 9), y: input.y });
  }
  wc.sendInputEvent({ type: 'mouseUp', x: input.x2, y: input.y, button: 'left', clickCount: 1 });
  await until("getSelection().toString()==='0805W8F1001T5E'", 'drag-select the visible OCR model');
  await js("document.addEventListener('copy',event=>{window.testCopy=getSelection().toString();event.preventDefault()},{once:true})");
  wc.focus();
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers: ['control'] });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'C', modifiers: ['control'] });
  await until("window.testCopy==='0805W8F1001T5E'", 'Ctrl+C the OCR selection');
  assert.match(await js("document.querySelector('#page-1 .textlayer').textContent"), /SCAN TEST 481/);
  if (fixture.language.startsWith('zh')) {
    assert.match(await js("document.querySelector('#page-1 .textlayer').textContent"), /电流采样电阻/);
  }
  await js('getSelection().removeAllRanges()');
  await js("App.doSearch('TEST 481')");
  assert.equal(await js('App.state.search.hits.length'), 1);
  assert.ok(await js("document.querySelectorAll('#page-1 .hl-layer .hl').length >= 2"));
  await pageMenu();
  await menuClick('复制第 1 页文字');
  for (let i = 0; i < 80 && !copied; i++) await wait(25);
  assert.match(copied, /0805W8F1001T5E\nSCAN TEST 481/);
  const scanTab = await js('App.activeTabId');
  await open(fixture.nativeFile);
  await until("document.querySelector('#page-1 .textlayer')?.textContent.includes('Native selectable text')", 'native text still works');
  assert.ok(!(await js('App.state.ocrPages.has(1)')));
  await js('App.switchTab(' + quoted(scanTab) + ')');
  await until("document.querySelector('#page-1 .textlayer')?.textContent.includes('0805W8F1001T5E')", 'retains scan text across tabs');
  await js("App.setViewMode('page'); App.scrollToPage(2, true); App.rotateView(90)");
  await until("App.state.currentPage === 2 && App.state.rendered.get(2)", 'load and rotate scanned page');
  await pageMenu(2);
  await menuClick('识别此页文字');
  await until("document.querySelector('#page-2 .textlayer')?.textContent.includes('0805W8F1001T5E')", 'OCR a rotated scan', 27000);
  const rotated = await js("(() => { const box = [...document.querySelectorAll('#page-2 .textlayer span')]" +
    ".find(node=>node.textContent==='0805W8F1001T5E').getBoundingClientRect();" +
    "return { x1:Math.round(box.left+2), x2:Math.round(box.right-2), y:Math.round(box.bottom-2) }; })()");
  assert.ok(rotated.x2 > rotated.x1);
  wc.sendInputEvent({ type: 'mouseDown', x: rotated.x1, y: rotated.y, button: 'left', clickCount: 1 });
  await wait(25);
  wc.sendInputEvent({ type: 'mouseMove', x: rotated.x2, y: rotated.y });
  await wait(30);
  wc.sendInputEvent({ type: 'mouseUp', x: rotated.x2, y: rotated.y, button: 'left', clickCount: 1 });
  await until("getSelection().toString()==='0805W8F1001T5E'", 'drag-select rotated OCR model');
  console.log('[pdf-ocr] PASS — Windows OCR, geometry, drag selection, Ctrl+C, search, page copy, tab restore and rotation');
}

async function main() {
  if (process.platform !== 'win32') { console.log('[pdf-ocr] SKIP — requires Windows OCR'); return; }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-ocr-test-'));
  try {
    const fixture = await openFixture(temp);
    if (!fixture) { console.log('[pdf-ocr] SKIP — Windows OCR language unavailable'); return; }
    const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
    const env = { ...process.env, PDFREADER_HIDDEN: '1', PDFREADER_NO_AUTO_INDEX: '1',
      PDFREADER_DATA_DIR: temp, PDFREADER_LIBRARY: path.join(temp, 'library.json'),
      TROVE_OCR_TEST: JSON.stringify(fixture) };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(electron, [__filename, '--no-sandbox', '--disable-gpu',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows', '--user-data-dir=' + path.join(temp, 'profile')],
    { cwd: ROOT, env, encoding: 'utf8', timeout: 90000 });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    assert.equal(result.status, 0, result.error?.message);
    assert.match(result.stdout, /\[pdf-ocr\] PASS/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}

if (process.versions.electron) {
  const { app } = require('electron');
  runElectron(JSON.parse(process.env.TROVE_OCR_TEST || '{}')).then(() => app.exit(0), (err) => {
    console.error(err);
    app.exit(1);
  });
} else {
  main().catch((err) => { console.error(err); process.exitCode = 1; });
}
