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
  const mixed = scan.addPage([460, 270]);
  const mixedFont = await scan.embedFont(StandardFonts.Helvetica);
  mixed.drawImage(image, { x: 0, y: 30, width: 460, height: 210 });
  mixed.drawText('Native heading', { font: mixedFont, size: 17, x: 34, y: 248 });
  mixed.drawText('Native footer 739', { font: mixedFont, size: 17, x: 34, y: 12 });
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
  const dragModel = async (page) => {
    const point = await js("(() => { const box = [...document.querySelectorAll('#page-" + page + " .textlayer span')]" +
      ".find(node=>node.textContent==='0805W8F1001T5E').getBoundingClientRect();" +
      "return { x1:Math.round(box.left+2), x2:Math.round(box.right-2), y:Math.round(box.bottom-2) }; })()");
    assert.ok(point.x2 > point.x1);
    wc.sendInputEvent({ type: 'mouseDown', x: point.x1, y: point.y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 9; i++) {
      await wait(15);
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(point.x1 + (point.x2 - point.x1) * i / 9), y: point.y });
    }
    wc.sendInputEvent({ type: 'mouseUp', x: point.x2, y: point.y, button: 'left', clickCount: 1 });
    await until("getSelection().toString()==='0805W8F1001T5E'", 'drag-select the OCR model on page ' + page);
  };
  await open(fixture.scanFile);
  if (process.env.TROVE_OCR_REOPEN) {
    await until("document.querySelector('#page-1 .textlayer')?.textContent.includes('0805W8F1001T5E')", 'OCR geometry restored after restart');
    const results = await js("pdfBridge.lib.searchFull('0805W8F1001T5E')");
    assert.ok(results.results.some(hit => hit.key === 'test-scan' && hit.page === 1), 'OCR page found from the library after restart');
    console.log('[pdf-ocr] PASS — text and page geometry survive restart');
    return;
  }
  await until("App.state.rendered.get(1) && App.state.textCache.has(1)", 'initial scan page');
  assert.equal(await js("document.querySelectorAll('#page-1 .textlayer span').length"), 0);
  await pageMenu();
  await menuClick('识别此页文字');
  await until("document.querySelector('#page-1 .textlayer').textContent.includes('0805W8F1001T5E')", 'OCR text layer', 27000);
  await until("(document.querySelector('#toast')?.textContent || '').includes('已加入全文检索')", 'OCR result saved');
  await dragModel(1);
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
  await dragModel(2);
  await js("App.rotateView(-90); App.scrollToPage(3, true)");
  await until("App.state.currentPage === 3 && document.querySelector('#page-3 .textlayer')?.textContent.includes('Native heading')",
    'native layer of the mixed PDF page');
  const nativeFont = await js("App.state.textCache.get(3).find(item=>item.str==='Native heading').fontName");
  await pageMenu(3);
  const hasSupplement = await js("[...document.querySelectorAll('.ctx-menu button')].some(b=>b.textContent.trim()==='补识别页面图片文字')");
  assert.ok(hasSupplement, 'mixed PDF offers supplemental OCR');
  await menuClick('补识别页面图片文字');
  await until("document.querySelector('#page-3 .textlayer')?.textContent.includes('0805W8F1001T5E')", 'mixed PDF OCR', 27000);
  await dragModel(3);
  const mixed = await js("App.state.textCache.get(3).filter(item=>item.str.trim()).map(({str,ocr,fontName})=>({str,ocr,fontName}))");
  assert.equal(mixed[0].str, 'Native heading');
  assert.equal(mixed[0].fontName, nativeFont);
  assert.ok(!mixed[0].ocr);
  assert.equal(mixed.at(-1).str, 'Native footer 739');
  assert.equal(mixed.filter((item)=>item.ocr && /Native|footer|heading|739/.test(item.str)).length, 0);
  await js("App.doSearch('Native heading')");
  assert.equal(await js("App.state.search.results.filter(hit=>hit.page===3).length"), 1);
  await js('getSelection().removeAllRanges()');
  copied = '';
  await pageMenu(3);
  await menuClick('复制第 3 页文字');
  for (let i = 0; i < 80 && !copied; i++) await wait(25);
  assert.match(copied, /^Native heading\r?\n.*0805W8F1001T5E\nSCAN TEST 481\nNative footer 739$/);
  console.log('[pdf-ocr] PASS — Windows OCR, geometry, drag selection, Ctrl+C, search, page copy, tab restore, rotation and mixed pages');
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
    fs.writeFileSync(env.PDFREADER_LIBRARY, JSON.stringify({ version: 8, items: [
      { key: 'test-scan', title: 'Scan fixture', attachment: { path: fixture.scanFile } },
    ] }));
    const args = [__filename, '--no-sandbox', '--disable-gpu',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows', '--user-data-dir=' + path.join(temp, 'profile')];
    for (const reopen of [false, true]) {
      const options = { cwd: ROOT, env: reopen ? { ...env, TROVE_OCR_REOPEN: '1' } : env, encoding: 'utf8', timeout: 90000 };
      const result = spawnSync(electron, args, options);
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      assert.equal(result.status, 0, result.error?.message);
      assert.match(result.stdout, /\[pdf-ocr\] PASS/);
    }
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
