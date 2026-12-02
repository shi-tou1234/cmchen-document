'use strict';
/*
 * 文本层几何 / 鼠标拖选回归（v36）。
 *
 * 曾经的毛病：文本层每个隐形 span 只按 font-size 摆位，宽度取回退字体的自然宽度
 * （和 PDF 记录的 advance 能差 10%+），高度又继承了 body 的 line-height: 1.5。
 * 结果一行的右半段没有可命中的文本，鼠标按在那里等于按在空白处，Chromium 把选区
 * 锚点丢到文档开头 —— 用户看到的就是「拖选从第一行一路选到光标，只圈住前半部分」。
 *
 * 这里用 webContents.sendInputEvent 注入真实鼠标事件（走浏览器输入管线 + 命中测试），
 * 断言：
 *   1. 每个 span 的盒子宽度 == PDF 文本项宽度，高度 == 字号（相邻行盒子不重叠）；
 *   2. 在文字右侧的空白处按下再往左拖，不能选出任何东西；
 *   3. 从第 6 行中部拖到第 7 行中部，选中的就是这两行；
 *   4. 按在第 6 行盒子的下缘，锚点仍是第 6 行（不是下一行）。
 *
 * 运行：这个脚本自己 require('electron') 并调 app.whenReady()，必须由 Electron 执行，
 *       不能用 node 直接跑（会报 Cannot read properties of undefined (reading 'whenReady')）：
 *       node_modules/electron/dist/electron.exe scripts/test-textlayer-select.js --no-sandbox
 *       建议再带一个 --user-data-dir=<临时目录>，避免碰到真实 userData。
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { PDFDocument, StandardFonts, degrees } = require('pdf-lib');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
const PRELOAD = path.join(__dirname, '..', 'src', 'preload.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let copiedText = '';
ipcMain.handle('copy-text', (_event, payload) => { copiedText = payload.text; return { ok: true }; });

// 学术论文常见排版：10pt 字 + 12pt 行距（行距比字号大，盒子本该互不重叠）
async function makeDensePdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const page = doc.addPage([612, 792]);
  let y = 740;
  for (let i = 0; i < 50; i++) {
    page.drawText(`Row ${String(i + 1).padStart(2, '0')} alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu`, {
      x: 56, y, size: 10, font,
    });
    y -= 12;
  }
  page.drawText('Rotated text must remain selectable', { x: 550, y: 604, size: 14, font, rotate: degrees(90) });
  const second = doc.addPage([612, 792]);
  second.drawText('Only on the second page', { x: 56, y: 740, size: 14, font });
  const table = doc.addPage([612, 792]);
  table.drawText('TYPE', { x: 50, y: 725, size: 14, font });
  table.drawText('PART-1234', { x: 155, y: 725, size: 14, font });
  table.drawText('100 kOhm', { x: 355, y: 725, size: 14, font });
  table.drawText('TYPE', { x: 50, y: 700, size: 14, font });
  table.drawText('PART-5678', { x: 155, y: 700, size: 14, font });
  table.drawText('220 kOhm', { x: 355, y: 700, size: 14, font });
  table.drawText('BOTTOM-481', { x: 155, y: 170, size: 14, font });
  fs.writeFileSync(file, await doc.save());
}

async function probe(win) {
  const wc = win.webContents;
  const checks = [];
  const push = (name, ok, detail) => checks.push([name, !!ok, detail === undefined ? '' : String(detail)]);

  const js = (code) => wc.executeJavaScript(code);
  const waitFor = async (code, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 15000)) {
      if (await js(code)) return true;
      await wait(120);
    }
    return false;
  };

  const loaded = await waitFor('!!(window.App && App.state.pdfDoc && App.state.rendered.get(1))', 25000);
  push('PDF 已打开并渲染首页', loaded);
  if (!loaded) return { checks };
  await waitFor("!!document.querySelector('#page-1 .textlayer span')", 10000);
  await wait(400);

  // ---------- 1. 几何 ----------
  const geo = await js(`(() => {
    const el = document.getElementById('page-1');
    const host = el.querySelector('.textlayer');
    const spans = Array.from(host.querySelectorAll('span'));
    const unitW = el._unit.w;
    const scale = host.getBoundingClientRect().width / unitW;
    const items = App.state.textCache.get(1) || [];
    const rows = spans.filter((sp) => !sp.textContent.startsWith('Rotated text')).map((sp) => {
      const r = sp.getBoundingClientRect();
      const it = items[+sp.dataset.item];
      return {
        text: (sp.textContent || ''),
        w: r.width, h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right,
        pdfW: it ? it.width * scale : 0,
        fs: parseFloat(sp.style.fontSize) * scale,
      };
    });
    const pageRect = el.getBoundingClientRect();
    return { scale, count: spans.length, rows, pageRight: pageRect.right, pageLeft: pageRect.left };
  })()`);

  const widthBad = geo.rows.filter((r) => r.pdfW > 2 && Math.abs(r.w - r.pdfW) > Math.max(1.5, r.pdfW * 0.02));
  push('span 宽度贴合 PDF 字宽（误差 <2%）', geo.count > 5 && widthBad.length === 0,
    'spans=' + geo.count + ' 超差=' + widthBad.length + (widthBad[0] ? ' 例:' + JSON.stringify({ t: widthBad[0].text, w: +widthBad[0].w.toFixed(1), pdfW: +widthBad[0].pdfW.toFixed(1) }) : ''));

  const heightBad = geo.rows.filter((r) => Math.abs(r.h - r.fs) > 1.2);
  push('span 盒高 == 字号（行高锁 1）', geo.count > 5 && heightBad.length === 0,
    '超差=' + heightBad.length + (heightBad[0] ? ' 例:' + JSON.stringify({ t: heightBad[0].text, h: +heightBad[0].h.toFixed(1), fs: +heightBad[0].fs.toFixed(1) }) : ''));

  const sorted = geo.rows.slice().sort((a, b) => a.top - b.top);
  let overlap = 0;
  for (let i = 1; i < sorted.length; i++) if (sorted[i].top < sorted[i - 1].bottom - 0.6) overlap++;
  push('相邻行盒子不纵向重叠', overlap === 0, '重叠行数=' + overlap);

  // ---------- 2. 真实鼠标 ----------
  const once = (p) => Promise.race([p, wait(400)]);
  const mouse = (type, x, y) => once(new Promise((res) => wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 }, () => res())));
  const drag = async (from, to, steps) => {
    await js('window.getSelection().removeAllRanges(); 1');
    await mouse('mouseDown', Math.round(from.x), Math.round(from.y));
    const n = steps || 6;
    for (let i = 1; i <= n; i++) {
      await mouse('mouseMove', Math.round(from.x + (to.x - from.x) * i / n), Math.round(from.y + (to.y - from.y) * i / n));
      await wait(25);
    }
    await mouse('mouseUp', Math.round(to.x), Math.round(to.y));
    await wait(120);
    return js(`(() => {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return { len: 0, text: '' };
      return { len: sel.toString().length, text: sel.toString() };
    })()`);
  };

  const pick = (i) => geo.rows[i];
  const r6 = pick(6), r7 = pick(7);
  const mid = (r) => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 });

  if (r6 && r7) {
    // 2a. 文字右侧的空白处按下 → 不能选出东西
    const gap = await drag({ x: r6.right + 30, y: mid(r6).y }, { x: r6.left + 40, y: mid(r6).y });
    push('文字右侧空白处按下拖不动选区', gap.len === 0, JSON.stringify(gap.text.slice(0, 40)));

    // 2b. 第 6 行行首 → 第 7 行中部（跨两行）
    const two = await drag({ x: r6.left + 2, y: mid(r6).y }, { x: r7.left + r7.w * 0.5, y: mid(r7).y });
    const rowsIn = (two.text.match(/Row/g) || []).length;
    push('跨行拖选只选这两行', two.len > 20 && two.len < 260 && rowsIn === 2,
      JSON.stringify({ len: two.len, rows: rowsIn, head: two.text.slice(0, 60) }));

    // 2c. 第 6 行盒子下缘按下：锚点必须还是第 6 行
    // 前一次跨行拖选可能让 Chromium 滚动，重新取当前窗口中的行坐标。
    const liveRow = await js("[...document.querySelectorAll('#page-1 .textlayer span')].find(node => node.textContent === " +
      JSON.stringify(r6.text) + ")?.getBoundingClientRect().toJSON()");
    const edge = await drag({ x: liveRow.left + 2, y: liveRow.bottom - 1.5 },
      { x: liveRow.left + liveRow.width * 0.6, y: liveRow.bottom - 1.5 });
    const sel = edge.text.trim();
    // 从行首拖起，选中文本的第一行必须是第 6 行（旧实现会落到第 7 行）
    const want = (r6.text.match(/Row \d+/) || [''])[0];
    const got = (sel.match(/Row \d+/) || [''])[0];
    push('按在行盒子下缘仍命中本行', !!want && got === want,
      JSON.stringify({ got, want, len: sel.length, text: sel.slice(0, 30) }));
  } else {
    push('页面行数足够做拖选用例', false, 'rows=' + geo.count);
  }

  const rotated = await js(`(() => {
    const page = App.pageEl(1);
    const host = page.querySelector('.textlayer');
    const items = App.state.textCache.get(1);
    const item = items.find((it) => it.str?.startsWith('Rotated text'));
    const [,,,, x, y] = pdfjsLib.Util.transform(page._pdfPage.getViewport({ scale: 1 }).transform, item.transform);
    const rect = host.getBoundingClientRect();
    const scale = rect.width / page._unit.w;
    return { from: { x: rect.left + (x - 5) * scale, y: rect.top + (y - 1) * scale },
      to: { x: rect.left + (x - 5) * scale, y: rect.top + (y - 100) * scale } };
  })()`);
  const rotatedSelection = await drag(rotated.from, rotated.to);
  push('从旋转文字的可见字形上拖选', rotatedSelection.text.includes('Rotated text'), rotatedSelection.text);
  await js(`(() => {
    window.getSelection().removeAllRanges();
    const target = document.querySelector('#page-2 .page-rot');
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }));
    [...document.querySelectorAll('.ctx-menu button')].find((b) => b.textContent.includes('复制第 2 页文字')).click();
  })()`);
  for (let i = 0; i < 30 && !copiedText; i++) await wait(30);
  push('右键复制指定页，不使用当前页', copiedText === 'Only on the second page', copiedText.slice(0, 36));

  copiedText = '';
  await js(`(() => {
    const span = document.createElement('span');
    span.textContent = 'chosen text '.repeat(540) + 'end marker';
    document.querySelector('#page-1 .textlayer').appendChild(span);
    const range = document.createRange();
    range.selectNodeContents(span);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    document.getElementById('viewer').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  })()`);
  if (await waitFor("!document.getElementById('sel-bar').hidden", 2000)) {
    await js("document.querySelector('#sel-bar [data-sel=copy]').click()");
  }
  for (let i = 0; i < 30 && !copiedText; i++) await wait(30);
  push('浮动工具条复制超过 6000 字符的完整选区', copiedText.length > 6000 && copiedText.endsWith('end marker'), copiedText.length);
  await js("App.setViewMode('page'); scrollToPage(3, true);");
  if (await waitFor("!!document.querySelector('#page-3 .textlayer.has-text-spacers span[data-item]')", 5000)) {
    const positions = await js(`(() => {
      const page = App.pageEl(3);
      const host = page.querySelector('.textlayer');
      const bounds = host.getBoundingClientRect();
      const scale = bounds.width / page._unit.w;
      const viewport = page._pdfPage.getViewport({ scale: 1 });
      const items = App.state.textCache.get(3);
      function at(text, xFraction, baselineOffset) {
        const item = items.find((entry) => entry.str === text);
        const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
        return { x: bounds.left + (transform[4] + item.width * xFraction) * scale,
          y: bounds.top + (transform[5] + baselineOffset) * scale };
      }
      return { start: at('PART-1234', .01, -.3), lowerEnd: at('PART-1234', .99, -.3),
        secondColumn: at('100 kOhm', .99, -5), gap: at('PART-1234', -.6, -5),
        secondRow: at('PART-5678', .82, -5) };
    })()`);
    const cell = await drag(positions.start, positions.lowerEnd, 3);
    push('从字形下沿拖选完整型号', cell.text.trim() === 'PART-1234', cell.text);
    const reversed = await drag(positions.lowerEnd, positions.start, 3);
    push('同一单元格反向拖选', reversed.text.trim() === 'PART-1234', reversed.text);
    const across = await drag(positions.start, positions.secondColumn, 3);
    push('横跨列间距只选择当前行', /PART-1234\s+100 kOhm/.test(across.text) && !across.text.includes('PART-5678'), across.text);
    const twoRows = await drag(positions.start, positions.secondRow, 3);
    push('跨行保留换行并停在第二行目标文字', twoRows.text.includes('\n') && /PART-5/.test(twoRows.text) &&
      !twoRows.text.includes('220 kOhm'), twoRows.text);
    const blank = await drag(positions.gap, positions.lowerEnd, 3);
    push('远离字形的空白起拖不选整页', blank.len === 0, blank.text);
  } else {
    push('表格夹具包含列间距', false);
  }
  await js('setNumericScale(2.6)');
  const lower = await js(`(() => {
    const page = App.pageEl(3);
    const viewer = App.els.viewer;
    const span = [...page.querySelectorAll('.textlayer span')].find((node) => node.textContent === 'BOTTOM-481');
    const before = span.getBoundingClientRect();
    viewer.scrollTo({ top: viewer.scrollTop + before.top - viewer.getBoundingClientRect().top - 150,
      left: 0, behavior: 'instant' });
    const { left, right, top, bottom, height } = span.getBoundingClientRect();
    const y = top + height * 0.65;
    const hit = document.elementFromPoint(Math.round(left + 2), Math.round(y));
    return { start: { x: left + 2, y }, end: { x: right - 2, y },
      near: { x: left - 8, y }, under: { x: left + 2, y: bottom + 2 }, hit: hit?.className || hit?.tagName };
  })()`);
  const lowerSelection = await drag(lower.start, lower.end, 3);
  push('放大到 260% 后可拖选页面下半部文字', lowerSelection.text.trim() === 'BOTTOM-481',
    JSON.stringify({ text: lowerSelection.text, target: lower.hit }));
  const nearSelection = await drag(lower.near, lower.end, 3);
  push('从表格型号左侧少量留白起拖', nearSelection.text.trim() === 'BOTTOM-481', nearSelection.text);
  const underSelection = await drag(lower.under, { x: lower.end.x, y: lower.under.y }, 3);
  push('从放大后字形下方两像素处起拖', underSelection.text.trim() === 'BOTTOM-481', underSelection.text);
  return { checks, geo: { scale: geo.scale, count: geo.count } };
}

app.whenReady().then(async () => {
  let code = 1;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-tlsel-'));
  try {
    const pdf = path.join(tmp, 'dense.pdf');
    await makeDensePdf(pdf);
    const win = new BrowserWindow({
      show: false, width: 1000, height: 760,
      webPreferences: { nodeIntegration: false, contextIsolation: true, preload: PRELOAD },
    });
    await win.loadFile(RENDERER);
    win.webContents.send('pdf-opened', { ok: true, fileName: 'dense.pdf', data: new Uint8Array(fs.readFileSync(pdf)), smoke: false });
    await wait(1000);
    const res = await probe(win);
    let failed = 0;
    for (const [name, ok, detail] of res.checks) {
      if (!ok) failed++;
      console.log('  ' + (ok ? 'ok  ' : 'FAIL') + ' ' + name + (detail ? '  <- ' + detail : ''));
    }
    console.log('[textlayer-select] ' + (failed ? 'FAIL' : 'PASS') + ' (' + res.checks.length + ')');
    code = failed ? 1 : 0;
  } catch (e) {
    console.error('[textlayer-select] ERROR', e && e.message ? e.message : e);
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  app.exit(code);
});
