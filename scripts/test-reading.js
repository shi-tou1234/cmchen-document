'use strict';

const runSuite = require('./run-suite');

function tabs() {
  /*
   * 多标签页回归（v11）。真实 Electron + 临时库。
   * 覆盖：开标签、切换、恢复页码、关闭、空态回库、切换不丢标注、关闭不删标注/PDF。
   * 运行：node scripts/test-tabs.js
   */
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runProbe } = require('./probe-runner');

  const ROOT = path.join(__dirname, '..');
  const SAMPLE = path.join(ROOT, 'assets', 'sample.pdf');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-tabs-'));
  const udd = path.join(tmp, 'ud');
  fs.mkdirSync(udd);
  const copy = path.join(tmp, 'sample-copy.pdf');
  fs.copyFileSync(SAMPLE, copy);
  const libFile = path.join(tmp, 'library.json');
  fs.writeFileSync(libFile, JSON.stringify({
    version: 3,
    collections: [], searches: [],
    items: [
      { key: 'itA', itemType: 'journalArticle', title: 'Alpha', creators: [], year: '2020', tags: [], collectionIds: [], attachment: { path: SAMPLE, name: 'sample.pdf' }, page: 2, created: 2, updated: 2 },
      { key: 'itB', itemType: 'journalArticle', title: 'Beta', creators: [], year: '2022', tags: [], collectionIds: [], attachment: { path: copy, name: 'sample-copy.pdf' }, page: 1, created: 1, updated: 1 },
    ],
  }, null, 2));

  let code = 0;
  try {
    const { fail } = runProbe({
      probe: path.join(__dirname, 'probe-tabs.js'),
      env: { PDFREADER_LIBRARY: libFile, PDFREADER_DATA_DIR: tmp, PDFREADER_NO_AUTO_INDEX: '1' },
      args: ['--user-data-dir=' + udd],
      label: 'tabs',
      timeout: 180000,
    });
    code = fail ? 2 : 0;
  } catch (e) {
    console.error('[tabs] ERROR', e && e.message ? e.message : e);
    code = 3;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(code);
}

function closeFlush() {
  /*
   * 关窗前保存（v1.6d）回归：真实 Electron + 真实关窗。
   *
   * 场景：改完标注**立刻**关窗。标注是 600ms 防抖保存的，不拦这一下，最后那批改动会丢。
   * 修法是主进程拦 close → 通知渲染层 flush → 回报结果 → 再真正关闭。
   * 所以断言必须看**磁盘**：探针只管制造「内存有、磁盘还没有」的状态然后关窗，
   * 进程退出后由 Node 侧读 sidecar 判断到底存没存下来。
   *
   * 运行：node scripts/test-close-flush.js
   */
  const assert = require('assert');
  const crypto = require('crypto');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runProbe } = require('./probe-runner');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-close-flush-'));
  const udd = path.join(tmp, 'ud');
  fs.mkdirSync(path.join(udd, 'annotations'), { recursive: true });
  const pdf = path.join(tmp, 'close.pdf');
  fs.copyFileSync(path.join(__dirname, '../assets/sample.pdf'), pdf);
  fs.writeFileSync(path.join(tmp, 'library.json'), JSON.stringify({
    version: 8,
    items: [{
      key: 'c1', title: '关窗前保存', attachment: { path: pdf },
      notes: [{ id: 'n1', title: '', text: '旧正文', html: '<p>旧正文</p>' }],
    }],
  }));
  const annoFile = path.join(udd, 'annotations',
    crypto.createHash('sha1').update(path.resolve(pdf)).digest('hex').slice(0, 20) + '.json');

  let code = 0;
  try {
    // 探针是「导出模板字符串」的模块：这里把 PDF 路径替换进去再落成一个临时模块，
    // 与 test-main-race 同一套做法（渲染进程没有 process/env，常量只能提前注入）
    const src = require('./probe-close-flush.js').split('__PDF__').join(JSON.stringify(pdf));
    const probeFile = path.join(tmp, 'probe.cjs');
    fs.writeFileSync(probeFile, 'module.exports=' + JSON.stringify(src));
    let probeErr = '';
    let fail = 0;
    try {
      const r = runProbe({
        probe: probeFile,
        env: {
          PDFREADER_LIBRARY: path.join(tmp, 'library.json'),
          PDFREADER_DATA_DIR: tmp,
          PDFREADER_NO_AUTO_INDEX: '1',
        },
        args: ['--user-data-dir=' + udd],
        label: 'close-flush',
        timeout: 120000,
      });
      fail = r.fail || 0;
    } catch (e) {
      probeErr = String((e && e.message) || e);
    }

    // 进程已经退出：磁盘上到底有没有那条「关窗前最后一刻」的标注？
    const exists = fs.existsSync(annoFile);
    assert.ok(exists, '关窗后应该写出标注文件：' + annoFile + (probeErr ? '（探针：' + probeErr.slice(0, 160) + '）' : ''));
    const data = JSON.parse(fs.readFileSync(annoFile, 'utf8'));
    const shapes = (data.pages || []).flatMap((p) => p.shapes || []);
    const library = JSON.parse(fs.readFileSync(path.join(tmp, 'library.json'), 'utf8'));
    assert.equal(library.items.find((item) => item.key === 'c1').page, 2, '关窗前最后一次翻页必须落盘');
    const hit = shapes.find((s) => s.id === 'close-1');
    assert.ok(hit, '关窗前刚加的那条标注必须落盘，实际：' + JSON.stringify(shapes.map((s) => s.id)));
    assert.strictEqual(hit.text, '关窗前最后一条', '标注文字要原样保存');
    code = (fail || probeErr) ? 2 : 0;
    if (probeErr) console.error('[close-flush] 探针异常：' + probeErr.slice(0, 200));

    // ---- 超时提示的约束（纯 Node，不需要 Electron）：Esc 永远不等于「放弃」 ----
    const CloseDlg = require('../src/closedlg.js');
    for (const rounds of [1, 2, 3, 5, 20]) {
      const p = CloseDlg.waitPrompt(rounds);
      assert.ok(p.buttons.indexOf('继续等待') === 0, '第 ' + rounds + ' 轮也要保留「继续等待」：' + p.buttons);
      assert.strictEqual(p.cancelId, 0, '第 ' + rounds + ' 轮的 Esc 必须等于继续等待');
      assert.strictEqual(p.defaultId, 0, '第 ' + rounds + ' 轮的默认按钮必须等于继续等待');
      assert.ok(p.buttons.length === 2, '第 ' + rounds + ' 轮按钮数：' + p.buttons.length);
    }
    const failed = CloseDlg.saveFailedPrompt('磁盘满');
    assert.strictEqual(failed.buttons[failed.cancelId], '返回处理', '保存失败的 Esc 必须是「返回处理」');
    assert.ok(failed.detail.indexOf('磁盘满') >= 0, '失败原因要带进提示');
  } catch (e) {
    console.error('[close-flush] FAIL', e && e.message ? e.message : e);
    code = code || 3;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
  if (!code) console.log('[close-flush] PASS');
  process.exit(code);
}

function session() {
  /*
   * 会话记忆与双击打开的端到端验证（跑真实 app，不是自建窗口）：
   *   run1 首次打开        → 记录 filePath、写盘 recent[0].page
   *   run2 再次打开同一文件 → 应当直接落在上次那一页（restore 真生效）
   *   run3 命令行带文件参数 → 窗口标题出现文件名（等价双击 / 右键打开方式）
   * 用独立的 --user-data-dir 隔离状态，绝不碰你真实的最近记录。
   * 运行：node scripts\test-session.js
   */
  const { spawnSync } = require('child_process');
  const path = require('path');
  const fs = require('fs');
  const os = require('os');

  const ROOT = path.join(__dirname, '..');
  const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const SAMPLE = path.join(ROOT, 'assets', 'sample.pdf');
  const TOTAL_PAGES = 3;

  function childEnv(extra) {
    const env = Object.assign({}, process.env, extra || {});
    // 宿主注入 ELECTRON_RUN_AS_NODE=1 会让 electron.exe 退化成纯 Node，子进程必须清掉
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
  }

  function runApp(userDataDir, env, extraArgs) {
    const args = ['.', '--no-sandbox', '--disable-gpu', '--user-data-dir=' + userDataDir]
      .concat(extraArgs || []);
    const r = spawnSync(ELECTRON, args, { cwd: ROOT, env: childEnv(env), encoding: 'utf8', timeout: 120000 });
    const out = String((r.stdout || '') + (r.stderr || ''));
    const line = out.split(/\r?\n/).find((l) => l.includes('[smoke-result]'));
    if (!line) return { fatal: 'no smoke-result', out: out.slice(-600) };
    try { return JSON.parse(line.slice(line.indexOf('{'))); }
    catch (e) { return { fatal: 'bad json: ' + e.message, line }; }
  }

  function titles() {
    const ps = "Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.MainWindowTitle }";
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 60000 });
    return String(r.stdout || '');
  }

  const checks = [];
  function check(name, ok, detail) { checks.push({ name, ok: !!ok, detail }); }

  const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-sess-'));
  const stateFile = path.join(udd, 'window-state.json');
  try {
    // ---- run1：全新环境第一次打开 ----
    const r1 = runApp(udd, { SMOKE_PDF: SAMPLE });
    check('run1 冒烟通过', r1.ok === true, JSON.stringify(r1).slice(0, 160));
    check('run1 拿到文件真实路径', r1.session && r1.session.hasFilePath === true, JSON.stringify(r1.session));
    check('run1 首次无历史记录→从第 1 页开始', r1.session && r1.session.startPage === 1, JSON.stringify(r1.session));

    // ---- 落盘检查：最近记录 + 页码 ----
    const st = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
    const rec = (st.recent || []).find((x) => /sample\.pdf$/i.test(x.path || ''));
    check('状态文件写入 recent 条目', !!rec, JSON.stringify(st.recent));
    check('页码已记为末页(读到第 3 页)', rec && rec.page === TOTAL_PAGES, rec && 'page=' + rec.page);

    // ---- run2：再次打开同一文件，应直接回到第 3 页 ----
    const r2 = runApp(udd, { SMOKE_PDF: SAMPLE });
    check('run2 恢复 startPage=3', r2.session && r2.session.startPage === TOTAL_PAGES, JSON.stringify(r2.session));
    check('run2 实际落点 currentPage=3', r2.session && r2.session.landedPage === TOTAL_PAGES, JSON.stringify(r2.session));
    const st2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    check('重复打开不会堆出多条记录', (st2.recent || []).filter((x) => /sample\.pdf$/i.test(x.path)).length === 1,
      'recent 长度 ' + (st2.recent || []).length);

    // ---- run3：命令行带文件路径（双击 / 右键打开方式） ----
    const childEnv3 = childEnv({});
    delete childEnv3.SMOKE_PDF;
    const { spawn } = require('child_process');
    const p3 = spawn(ELECTRON, ['.', '--no-sandbox', '--disable-gpu', '--user-data-dir=' + udd, SAMPLE],
      { cwd: ROOT, env: childEnv3 });
    let titleHit = '';
    for (let i = 0; i < 12 && !/sample\.pdf/.test(titleHit); i++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); // 同步 sleep 1s
      titleHit = titles();
    }
    check('命令行打开后窗口标题带文件名', /sample\.pdf\s*-\s*Trove/.test(titleHit),
      (titleHit.trim().split(/\r?\n/).find((t) => /sample\.pdf/i.test(t)) || '（未出现）'));
    p3.kill();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
    try { p3.kill(); } catch (_) {}
  } catch (e) {
    check('脚本自身未抛错', false, e && e.message);
  } finally {
    try { fs.rmSync(udd, { recursive: true, force: true }); } catch (_) {}
  }

  const failed = checks.filter((c) => !c.ok);
  for (const c of checks) console.log((c.ok ? '  ok   ' : '  FAIL ') + c.name + (c.ok ? '' : '  <- ' + c.detail));
  console.log('[session] ' + (failed.length ? 'FAIL (' + failed.length + '/' + checks.length + ')' : 'PASS (' + checks.length + ')'));
  process.exit(failed.length ? 2 : 0);
}

function sessionRestore() {
  /*
   * v33 阅读会话恢复回归（restoreTabs）：
   *   第一次启动：开三个标签（A 第 2 页 / B / C），切回 A，开启设置，等会话落盘后退出；
   *   两次启动之间删掉 C 的文件 —— 恢复应跳过失联文件；
   *   第二次启动（同一 userData + 同一库）：自动恢复 A、B 两个标签，激活 A，A 停在第 2 页。
   * 同时在 Node 侧核对 session.json 的内容形状（路径 / 激活项 / 上限）。
   */
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runProbe } = require('./probe-runner');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-session-restore-'));
  const ud = path.join(dir, 'ud');
  try {
    const pdfA = path.join(dir, 'alpha.pdf');
    const pdfB = path.join(dir, 'beta.pdf');
    const pdfC = path.join(dir, 'gamma.pdf');
    for (const p of [pdfA, pdfB, pdfC]) fs.copyFileSync(path.join(__dirname, '../assets/sample.pdf'), p);
    fs.mkdirSync(path.join(ud), { recursive: true });
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({ version: 8, items: [
      { key: 'a', title: 'Alpha doc', attachment: { path: pdfA } },
      { key: 'b', title: 'Beta doc', attachment: { path: pdfB } },
      { key: 'c', title: 'Gamma doc', attachment: { path: pdfC } },
    ] }));
    const env = { PDFREADER_LIBRARY: path.join(dir, 'library.json'), PDFREADER_DATA_DIR: dir, PDFREADER_NO_AUTO_INDEX: '1' };
    const args = ['--user-data-dir=' + ud];
    // Windows 路径反斜杠嵌进探针源码会被当转义吃掉，统一用正斜杠版本比较
    const pdfA_fwd = pdfA.replace(/\\/g, '/');

    // ---- 第一次启动：打开三个标签，切回 A，开启恢复设置 ----
    const probe1 = `(async()=>{
      const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
      const checks=[];const push=(n,v,d)=>checks.push([n,!!v,d===undefined?'':String(d)]);
      const waitFor=async(fn,ms)=>{const t0=Date.now();while(Date.now()-t0<(ms||8000)){if(fn())return true;await sleep(60);}return !!fn();};
      const open=async(key,page)=>{const p=await pdfBridge.lib.openItem(key,page);push('打开 '+key+' 成功',p&&p.ok,(p&&p.error)||'');if(p&&p.ok)await window.__libOpen(p);};
      await open('a',2);
      await open('b',1);
      await open('c',1);
      await waitFor(()=>document.querySelectorAll('#tabs .tab').length===3,6000);
      push('三个标签就位',document.querySelectorAll('#tabs .tab').length===3,String(document.querySelectorAll('#tabs .tab').length));
      // 切回 A（按 title 里的路径找标签，路径统一成正斜杠再比）
      for(const el of document.querySelectorAll('#tabs .tab')){
        if((el.getAttribute('title')||'').replace(/\\\\/g,'/')==='${pdfA_fwd}'){el.click();break;}
      }
      await sleep(300);
      const setR=await pdfBridge.setSettings({restoreTabs:true});
      push('开启恢复设置',setR&&setR.ok!==false,(setR&&setR.error)||'');
      await sleep(1000);   // 会话去抖 600ms + 页码上报 500ms
      const sess=await pdfBridge.getSession();
      push('会话记录三个标签',sess&&sess.tabs&&sess.tabs.length===3,String(sess&&sess.tabs&&sess.tabs.length));
      push('会话激活项是 A',sess&&String(sess.active||'').replace(/\\\\/g,'/')==='${pdfA_fwd}',sess&&sess.active);
      return {checks};})()`;
    fs.writeFileSync(path.join(dir, 'probe1.cjs'), 'module.exports=' + JSON.stringify(probe1));
    const r1 = runProbe({ probe: path.join(dir, 'probe1.cjs'), env, args, label: 'session-restore-open' });
    assert.equal(r1.fail, 0);

    // Node 侧核对 session.json 形状
    const sessFile = path.join(ud, 'session.json');
    assert.ok(fs.existsSync(sessFile), 'session.json 应已写入');
    const sess = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    assert.equal(sess.tabs.length, 3, 'session.json 记录 3 个标签');
    assert.ok(sess.tabs.every((t) => t.path && t.page >= 1 && (t.kind === 'pdf' || t.kind === 'rich')), '标签字段形状正确');
    const active = sess.active.replace(/\\/g, '/');
    assert.ok(active.endsWith('alpha.pdf'), '激活项是 alpha：' + active);

    // ---- 两次启动之间：删掉 C 的文件 ----
    fs.rmSync(pdfC);

    // ---- 第二次启动：应自动恢复 A、B（C 跳过），激活 A，A 停在第 2 页 ----
    const probe2 = `(async()=>{
      const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
      const checks=[];const push=(n,v,d)=>checks.push([n,!!v,d===undefined?'':String(d)]);
      const waitFor=async(fn,ms)=>{const t0=Date.now();while(Date.now()-t0<(ms||10000)){if(fn())return true;await sleep(80);}return !!fn();};
      const tabs=()=>document.querySelectorAll('#tabs .tab');
      const restored=await waitFor(()=>tabs().length===2,12000);
      push('恢复 A、B 两个标签',restored,String(tabs().length));
      if(!restored)return {checks};
      const titles=Array.from(tabs()).map(x=>x.textContent);
      push('标签是 alpha 与 beta',titles.some(t=>t.includes('alpha'))&&titles.some(t=>t.includes('beta')),titles.join('|'));
      const cur=window.App.tabs.find(t=>t.id===window.App.activeTabId);
      push('激活标签是 alpha',cur&&/alpha/.test(cur.filePath||''),cur&&cur.filePath);
      const tabA=window.App.tabs.find(t=>/alpha/.test(t.filePath||''));
      const tabB=window.App.tabs.find(t=>/beta/.test(t.filePath||''));
      push('后台标签恢复元数据，尚未读入 PDF', !!tabB?.deferred && tabB.data === null);
      push('A 标签记住第 2 页',tabA&&tabA.page===2,String(tabA&&tabA.page));
      const onA=await waitFor(()=>window.App.state.currentPage===2,6000);
      push('A 滚回第 2 页',onA,String(window.App.state.currentPage));
      return {checks};})()`;
    fs.writeFileSync(path.join(dir, 'probe2.cjs'), 'module.exports=' + JSON.stringify(probe2));
    const r2 = runProbe({ probe: path.join(dir, 'probe2.cjs'), env, args, label: 'session-restore-back' });
    assert.equal(r2.fail, 0);

    // ---- 第三次检查：关掉恢复设置后，会话不再自动打开（同一会话文件仍在） ----
    fs.rmSync(path.join(dir, 'probe1.cjs'));
    fs.rmSync(path.join(dir, 'probe2.cjs'));
    const probe3 = `(async()=>{
      const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
      const checks=[];const push=(n,v,d)=>checks.push([n,!!v,d===undefined?'':String(d)]);
      await sleep(1500);   // 给可能的恢复事件留足时间
      push('关闭设置后不恢复',document.querySelectorAll('#tabs .tab').length===0,String(document.querySelectorAll('#tabs .tab').length));
      return {checks};})()`;
    fs.writeFileSync(path.join(dir, 'probe3.cjs'), 'module.exports=' + JSON.stringify(probe3));
    const env3 = Object.assign({}, env);
    const args3 = ['--user-data-dir=' + path.join(dir, 'ud-off')];
    fs.mkdirSync(path.join(dir, 'ud-off'), { recursive: true });
    fs.copyFileSync(path.join(ud, 'settings.json'), path.join(dir, 'ud-off', 'settings.json'));
    fs.copyFileSync(sessFile, path.join(dir, 'ud-off', 'session.json'));
    // 把设置里的 restoreTabs 改回 false，会话文件保留
    const offSettings = JSON.parse(fs.readFileSync(path.join(dir, 'ud-off', 'settings.json'), 'utf8'));
    offSettings.restoreTabs = false;
    fs.writeFileSync(path.join(dir, 'ud-off', 'settings.json'), JSON.stringify(offSettings));
    const r3 = runProbe({ probe: path.join(dir, 'probe3.cjs'), env: env3, args: args3, label: 'session-restore-off' });
    assert.equal(r3.fail, 0);

    // ---- R06（2026-10-24 复核）：超过 8 个标签必须全量恢复，激活项在第 9 个之后也要回来；
    // 恢复期间不许用中间状态覆盖源快照。10 个标签（含一份第 3 个位置的失联文件）→ 恢复 9 个，
    // 激活第 10 个，会话最终按实际打开的清单落盘。----
    const ud4 = path.join(dir, 'ud-ten');
    fs.mkdirSync(ud4, { recursive: true });
    const tenPaths = [];
    for (let i = 1; i <= 10; i++) {
      const p = path.join(dir, 'doc-' + (i < 10 ? '0' + i : i) + '.pdf');
      fs.copyFileSync(path.join(__dirname, '../assets/sample.pdf'), p);
      tenPaths.push(p);
    }
    fs.rmSync(tenPaths[2]);   // 第 3 个失联
    const fwdTen = tenPaths.map((p) => p.replace(/\\/g, '/'));
    fs.writeFileSync(path.join(ud4, 'settings.json'), JSON.stringify({ restoreTabs: true }));
    fs.writeFileSync(path.join(ud4, 'session.json'), JSON.stringify({
      saved: Date.now(), active: fwdTen[9],
      tabs: tenPaths.map((p, i) => ({ path: p.replace(/\\/g, '/'), name: path.basename(p), kind: 'pdf', itemKey: '', page: Math.min(3, i + 1) })),
    }));
    const probe4 = `(async()=>{
      const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
      const checks=[];const push=(n,v,d)=>checks.push([n,!!v,d===undefined?'':String(d)]);
      const waitFor=async(fn,ms)=>{const t0=Date.now();while(Date.now()-t0<(ms||20000)){if(fn())return true;await sleep(100);}return !!fn();};
      const tabs=()=>document.querySelectorAll('#tabs .tab');
      const restored=await waitFor(()=>tabs().length===9,25000);
      push('10 个标签恢复 9 个（失联跳过）',restored,String(tabs().length));
      if(!restored)return {checks};
      const cur=window.App.tabs.find(t=>t.id===window.App.activeTabId);
      push('激活项恢复为第 10 个',cur&&/doc-10/.test((cur.filePath||'').replace(/\\\\/g,'/')),cur&&cur.filePath);
      const t10=window.App.tabs.find(t=>/doc-10/.test((t.filePath||'').replace(/\\\\/g,'/')));
      push('第 10 个标签页码正确',t10&&t10.page===3,String(t10&&t10.page));
      await sleep(2000);   // 恢复结束、去抖保存落定
      return {checks};})()`;
    fs.writeFileSync(path.join(dir, 'probe4.cjs'), 'module.exports=' + JSON.stringify(probe4));
    const r4 = runProbe({ probe: path.join(dir, 'probe4.cjs'),
      env: { PDFREADER_LIBRARY: path.join(dir, 'library.json'), PDFREADER_DATA_DIR: dir, PDFREADER_NO_AUTO_INDEX: '1' },
      args: ['--user-data-dir=' + ud4], label: 'session-restore-ten' });
    assert.equal(r4.fail, 0);
    // Node 侧：会话没有被中间状态截断——恢复结束后按实际打开的 9 个落盘（不再是无提示的 8 个）
    const sess4 = JSON.parse(fs.readFileSync(path.join(ud4, 'session.json'), 'utf8'));
    assert.equal(sess4.tabs.length, 9, '恢复后会话按实际打开落盘（9 条，失联条目移除）：' + sess4.tabs.length);
    const activeNorm = String(sess4.active || '').replace(/\\/g, '/');
    assert.ok(activeNorm.endsWith('doc-10.pdf'), '激活项保留：' + activeNorm);

    // ---- N05（2026-10-24 二次核查）：逐标签页码保真。6 个标签页码 2,1,3,1,2,3，
    // 激活第一个——恢复后内存页码与落盘页码逐一核对，并实际切到后台标签确认按需
    // 加载的页码正确。旧实现（后台也启动加载）会把未就位标签的页码覆盖成 1。----
    const ud5 = path.join(dir, 'ud-pages');
    fs.mkdirSync(ud5, { recursive: true });
    const sixPaths = [];
    for (let i = 1; i <= 6; i++) {
      const p = path.join(dir, 'pg-' + i + '.pdf');
      fs.copyFileSync(path.join(__dirname, '../assets/sample.pdf'), p);
      sixPaths.push(p);
    }
    const pagePlan = [2, 1, 3, 1, 2, 3];
    fs.writeFileSync(path.join(ud5, 'settings.json'), JSON.stringify({ restoreTabs: true }));
    fs.writeFileSync(path.join(ud5, 'session.json'), JSON.stringify({
      saved: Date.now(), active: sixPaths[0].replace(/\\/g, '/'),
      tabs: sixPaths.map((p, i) => ({ path: p.replace(/\\/g, '/'), name: path.basename(p), kind: 'pdf', itemKey: '', page: pagePlan[i] })),
    }));
    const probe5 = `(async()=>{
      const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
      const checks=[];const push=(n,v,d)=>checks.push([n,!!v,d===undefined?'':String(d)]);
      const waitFor=async(fn,ms)=>{const t0=Date.now();while(Date.now()-t0<(ms||15000)){if(fn())return true;await sleep(80);}return !!fn();};
      const norm=(p)=>String(p||'').replace(/\\\\/g,'/');
      const plan=[${pagePlan.join(',')}];
      const tabsReady=await waitFor(()=>window.App&&App.tabs.length===6,15000);
      push('6 个标签全部恢复',tabsReady,String(window.App&&App.tabs.length));
      if(!tabsReady)return {checks};
      // 恢复刚结束就逐个核对内存页码（旧实现此时后台标签已被覆盖成 1）
      const memOk=App.tabs.every((t,i)=>t.page===plan[i]);
      push('内存页码逐一正确',memOk,JSON.stringify(App.tabs.map(t=>t.page)));
      const cur=App.tabs.find(t=>t.id===App.activeTabId);
      push('激活项是第一个标签',cur&&/pg-1/.test(norm(cur.filePath)),cur&&norm(cur.filePath));
      // 单页模式保证断言确定性；等激活项加载到第 2 页
      App.setViewMode('page');
      const firstOk=await waitFor(()=>App.state.currentPage===2,6000);
      push('激活标签加载到第 2 页',firstOk,String(App.state.currentPage));
      // 实际切到后台标签：按需加载后页码正确
      const t3=App.tabs.find(t=>/pg-3/.test(norm(t.filePath)));
      push('切换前后台 PDF 字节为空', !!t3?.deferred && t3.data === null);
      await App.switchTab(t3.id);
      const thirdOk=await waitFor(()=>App.state.currentPage===3,6000);
      push('切到后台标签页码正确（3）',thirdOk,String(App.state.currentPage));
      const t5=App.tabs.find(t=>/pg-5/.test(norm(t.filePath)));
      await App.switchTab(t5.id);
      const fifthOk=await waitFor(()=>App.state.currentPage===2,6000);
      push('切到另一个后台标签页码正确（2）',fifthOk,String(App.state.currentPage));
      // 切回第一个标签，页码仍应是 2（没有被恢复过程覆盖成 1）
      const t1=App.tabs.find(t=>/pg-1/.test(norm(t.filePath)));
      await App.switchTab(t1.id);
      const backOk=await waitFor(()=>App.state.currentPage===2,6000);
      push('切回第一个标签页码仍正确（2）',backOk,String(App.state.currentPage));
      const memAfter=App.tabs.every((t,i)=>t.page===plan[i]);
      push('往返切换后内存页码仍逐一正确',memAfter,JSON.stringify(App.tabs.map(t=>t.page)));
      const sess=await pdfBridge.getSession();
      const snapOk=sess&&sess.tabs&&sess.tabs.length===6&&sess.tabs.every((t,i)=>t.page===plan[i]);
      push('落盘快照页码逐一正确',snapOk,JSON.stringify(sess&&sess.tabs&&sess.tabs.map(t=>t.page)));
      return {checks};})()`;
    fs.writeFileSync(path.join(dir, 'probe5.cjs'), 'module.exports=' + JSON.stringify(probe5));
    const r5 = runProbe({ probe: path.join(dir, 'probe5.cjs'),
      env: { PDFREADER_LIBRARY: path.join(dir, 'library.json'), PDFREADER_DATA_DIR: dir, PDFREADER_NO_AUTO_INDEX: '1' },
      args: ['--user-data-dir=' + ud5], label: 'session-restore-pages' });
    assert.equal(r5.fail, 0);
    // Node 侧：会话文件页码逐一核对
    const sess5 = JSON.parse(fs.readFileSync(path.join(ud5, 'session.json'), 'utf8'));
    assert.equal(sess5.tabs.length, 6, '会话保留 6 条');
    assert.deepEqual(sess5.tabs.map((t) => t.page), pagePlan, '会话页码逐一正确：' + JSON.stringify(sess5.tabs.map((t) => t.page)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readingProgress() {
  /*
   * 阅读进度回归（Koodo Reader 式的列表进度条 + 继续阅读）：
   *   基础：翻页后条目 page / pageTotal 落库（沿用 set-page 链路，仅扩展 total）；
   *   列表：卡片出现进度条与百分比；详情附件区出现「继续阅读 · x%」；
   *   行为：点继续阅读直接落到上次页码；老数据（无 pageTotal）只有页码文字，不画条。
   * 测试 PDF 3 页现场生成。
   * 运行：node scripts/test-reading-progress.js
   */
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { PDFDocument, StandardFonts } = require('pdf-lib');
  const { runProbe } = require('./probe-runner');

  // ---------- A. Node：数据层 ----------
  (function nodePart() {
    const library = require('../src/library.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-readprog-'));
    process.env.PDFREADER_LIBRARY = path.join(dir, 'library.json');
    process.env.PDFREADER_DATA_DIR = dir;
    try {
      delete require.cache[require.resolve('../src/library.js')];
      const L = require('../src/library.js');
      const add = L.addItem ? null : null;   // 不用 add；直接走 updateReading 场景需要先有条目
      // 直接造库文件再读
      fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({ version: 8, items: [
        { key: 'k1', itemType: 'journalArticle', title: 'T1', page: 2 },
        { key: 'k2', itemType: 'book', title: 'T2' },
      ] }));
      delete require.cache[require.resolve('../src/library.js')];
      const L2 = require('../src/library.js');
      const r = L2.setPageByKey('k1', 3, 10);
      assert.equal(r.page, 3, '页码更新');
      assert.equal(r.pageTotal, 10, '总页数更新');
      const sum = L2.summary();
      const it = sum.items.find((x) => x.key === 'k1');
      assert.equal(it.pageTotal, 10, 'publicItem 暴露 pageTotal');
      // 非法 total 不落库
      L2.setPageByKey('k2', 1, -5);
      const it2 = L2.summary().items.find((x) => x.key === 'k2');
      assert.ok(!it2.pageTotal, '非法 total 被忽略');
      console.log('[reading-progress-node] PASS');
    } finally {
      delete process.env.PDFREADER_LIBRARY;
      delete process.env.PDFREADER_DATA_DIR;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })();

  // ---------- B. Electron：端到端 ----------
  let code = 0;
  (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-readprog-'));
    const ud = path.join(tmp, 'ud');
    fs.mkdirSync(ud);
    try {
      const pdf = path.join(tmp, 'prog.pdf');
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      for (let n = 1; n <= 3; n++) {
        const p = doc.addPage([612, 792]);
        p.drawText('Progress page ' + n, { x: 60, y: 700, size: 18, font });
      }
      fs.writeFileSync(pdf, await doc.save());

      const probe = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const checks = [];
    const push = (n, ok, d) => checks.push([n, !!ok, d === undefined ? '' : String(d)]);
    // waitFor 必须能等 async 断言：async 函数返回 Promise，直接 if(fn()) 永远为真
    const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 10000)) { if (await fn()) return true; await sleep(60); } return !!(await fn()); };
    const loaded = await waitFor(() => App.state.pdfDoc && App.state.rendered.get(1), 25000);
    push('PDF 已打开', loaded);
    if (!loaded) return { checks };
    await sleep(700);   // 等初始页码上报（500ms 去抖）先落盘，别跟下面的翻页上报搅在一起

    // 1) 翻到第 2 页，等页码上报落库（去抖 500ms + 落盘时间）
    scrollToPage(2, true);
    const saved = await waitFor(async () => {
      const s = await pdfBridge.lib.summary();
      const it = (s.items || []).find((x) => x.attachment && x.attachment.path && x.attachment.path.toLowerCase().endsWith('prog.pdf'));
      return it && it.page === 2 && it.pageTotal === 3;
    }, 10000);
    push('翻页后 page=2 / pageTotal=3 落库', saved);

    // B06：再造一条没有进度的条目，用来对比「已读 / 未读」的行高与列位
    const unreadAdd = await pdfBridge.addItem({ itemType: 'book', title: '未读样本（无进度）' });
    push('未读样本入库', unreadAdd && unreadAdd.ok !== false, JSON.stringify(unreadAdd || {}).slice(0, 80));

    // 2) 回文献库：卡片有进度条与百分比，详情有「继续阅读」
    window.LibraryUI && LibraryUI.show();
    await LibraryUI.refresh();   // state.items 可能还是打开前的旧快照，先刷新再量卡片
    await waitFor(() => document.querySelectorAll('#lib-grid .lib-card').length >= 1, 8000);
    await sleep(400);
    const s2 = await pdfBridge.lib.summary();
    const it2 = (s2.items || []).find((x) => x.attachment && x.attachment.path && x.attachment.path.toLowerCase().endsWith('prog.pdf'));
    push('刷新后库里页码', it2 && it2.page === 2 && it2.pageTotal === 3, JSON.stringify({ page: it2 && it2.page, pageTotal: it2 && it2.pageTotal, keys: (s2.items || []).length }));
    // 列表里现在有「已读 PDF」和「未读样本」两张卡，取有进度条的那张
    const allCards = Array.from(document.querySelectorAll('#lib-grid .lib-card'));
    const card = allCards.find((c) => c.querySelector('.lc-readbar')) || allCards[0];
    push('卡片有进度条', !!(card && card.querySelector('.lc-readbar')), card && card.querySelector('.lc-readbar') && card.querySelector('.lc-readbar').outerHTML.slice(0, 80));
    const bar = card && card.querySelector('.lc-readbar i');
    push('进度条宽度约 67%', bar && Math.abs(parseInt(bar.style.width, 10) - 67) <= 2, bar && bar.style.width);
    push('卡片页码文字含百分比', card && /第 2 页 · 67%/.test(card.textContent), card && card.textContent.slice(0, 80));

    // B06：进度条曾是第 7 个网格子项，把收藏集/标签右移、操作按钮挤到下一行
    const unread = Array.from(document.querySelectorAll('#lib-grid .lib-card')).find((c) => c.textContent.indexOf('未读样本') >= 0);
    // 行内各格垂直居中，比较「中心线」而不是 top（各元素字号不同，top 天然有差）
    const midOf = (el) => { if (!el) return -999; const r = el.getBoundingClientRect(); return Math.round(r.top + r.height / 2); };
    const titleMid = midOf(card && card.querySelector('.lctitle'));
    push('B06 标题与操作区在同一行', Math.abs(midOf(card && card.querySelector('.lcbar')) - titleMid) <= 2,
      'titleMid=' + titleMid + ' barMid=' + midOf(card && card.querySelector('.lcbar')));
    // 舒适列表隐藏收藏集列（紧凑表格才显示列头），进度条只增加 2px 底边高度
    const collsEl = card && card.querySelector('.lccolls');
    push('B06 舒适列表隐藏收藏集列', !!collsEl && getComputedStyle(collsEl).display === 'none',
      'display=' + (collsEl && getComputedStyle(collsEl).display));
    const readH = card && card.getBoundingClientRect().height;
    const unreadH = unread && unread.getBoundingClientRect().height;
    push('B06 进度条不挤压卡片行高', !!unread && readH >= unreadH && readH - unreadH <= 4,
      'read=' + readH + ' unread=' + unreadH);
    const barBox = card && card.querySelector('.lc-readbar').getBoundingClientRect();
    const cardBox = card && card.getBoundingClientRect();
    push('B06 进度条贴在卡片底边', !!barBox && !!cardBox && barBox.bottom <= cardBox.bottom + 1 && barBox.top > cardBox.top + cardBox.height / 2,
      barBox && cardBox ? 'barTop=' + Math.round(barBox.top) + ' cardBottom=' + Math.round(cardBox.bottom) : '');
    LibraryUI.openDetail(card.dataset.key);
    const resume = await waitFor(() => document.querySelector('[data-ld-resume]'), 6000)
      ? document.querySelector('[data-ld-resume]') : null;
    push('详情有继续阅读按钮', !!resume, resume && resume.textContent);
    push('按钮显示百分比', resume && resume.textContent.includes('67%'), resume && resume.textContent);

    // 3) 点继续阅读 → 落到第 2 页
    LibraryUI.hide();
    await sleep(300);
    if (!resume) return { checks };
    resume.click();
    const reopened = await waitFor(() => App.state.pdfDoc && App.state.currentPage === 2, 15000);
    push('继续阅读落到第 2 页', reopened, 'cur=' + App.state.currentPage);
    return { checks };
  })()`;
      const probeFile = path.join(tmp, 'probe.cjs');
      fs.writeFileSync(probeFile, 'module.exports=' + JSON.stringify(probe));

      // 让 PDF 直接挂进库：探针开头 addPdf（注意保持 Windows 反斜杠路径——主进程
      // recordPage 按路径把页码同步到条目，正斜杠/反斜杠不一致会匹配不到条目）。
      const probe2 = probe.replace(`  const loaded = await waitFor(() => App.state.pdfDoc && App.state.rendered.get(1), 25000);
    push('PDF 已打开', loaded);
    if (!loaded) return { checks };`,
  `  const add = await pdfBridge.lib.addPdf(${JSON.stringify(pdf)}, { dedupe: true });
    push('PDF 入库', add && add.ok, JSON.stringify(add || {}).slice(0, 100));
    const opened = await pdfBridge.lib.openItem(add.item.key);
    if (opened && opened.ok && typeof window.__libOpen === 'function') window.__libOpen(opened);   // 与 UI 的 openItem 一致
    await waitFor(() => App.state.pdfDoc && App.state.rendered.get(1), 25000);
    push('PDF 已打开', !!(opened && opened.ok) && !!App.state.pdfDoc, JSON.stringify(opened || {}).slice(0, 100));
    if (!App.state.pdfDoc) return { checks };`);
      fs.writeFileSync(probeFile, 'module.exports=' + JSON.stringify(probe2));

      const r = runProbe({
        probe: probeFile,
        env: {
          PDFREADER_DATA_DIR: tmp,
          PDFREADER_LIBRARY: path.join(tmp, 'library.json'),
          PDFREADER_NO_AUTO_INDEX: '1',
        },
        args: ['--user-data-dir=' + ud],
        label: 'reading-progress',
        timeout: 240000,
      });
      assert.equal(r.fail, 0);
      code = 0;
    } catch (e) {
      console.error('[reading-progress] ERROR', e && e.message ? e.message : e);
      code = 3;
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
    process.exit(code);
  })();
}

function readingTime() {
  /*
   * 阅读时长统计回归：
   *   Node 侧：readingstats.js——addSpan 累加、非法心跳忽略、merge 相加、aggregate
   *            分桶 / Top 文档 / 活跃天数、fmtDuration、normalize 剔除非法值。
   *   Electron 侧：真实文档 + 测试钩子（_readingAddForTest 记秒落盘）——磁盘统计正确、
   *            统计面板出现「阅读时长」区与热力图格子、跨重启（第二次启动）数据还在。
   * 运行：node scripts/test-reading-time.js
   */
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const RS = require('../src/readingstats.js');
  const { PDFDocument, StandardFonts } = require('pdf-lib');
  const { runProbe } = require('./probe-runner');

  // ---------- A. Node 纯逻辑 ----------
  (function nodePart() {
    let st = RS.empty();
    st = RS.addSpan(st, '2026-10-27T10:00:00', 'C:/a.pdf', 60);
    st = RS.addSpan(st, '2026-10-27T10:01:00', 'C:/a.pdf', 120);
    st = RS.addSpan(st, '2026-10-26T22:00:00', 'C:/b.pdf', 30);
    assert.equal(st.days['2026-10-27']['C:/a.pdf'], 180, '同天同文档累加');
    assert.equal(st.days['2026-10-26']['C:/b.pdf'], 30, '跨天分桶');
    // 非法心跳
    st = RS.addSpan(st, '2026-10-27T10:02:00', '', 100);
    st = RS.addSpan(st, '2026-10-27T10:02:00', 'C:/a.pdf', -5);
    st = RS.addSpan(st, '2026-10-27T10:02:00', 'C:/a.pdf', 0);
    assert.equal(st.days['2026-10-27']['C:/a.pdf'], 180, '空路径 / 负数 / 零忽略');
    // 上限：单次最大 1 小时
    st = RS.addSpan(st, '2026-10-27T11:00:00', 'C:/c.pdf', 99999);
    assert.equal(st.days['2026-10-27']['C:/c.pdf'], 3600, '单次上限 1 小时');
    // merge 相加
    const merged = RS.merge(st, RS.addSpan(RS.empty(), '2026-10-27T12:00:00', 'C:/a.pdf', 20));
    assert.equal(merged.days['2026-10-27']['C:/a.pdf'], 200, 'merge 相加');
    // aggregate
    const agg = RS.aggregate(st, { today: '2026-10-27', nDays: 7 });
    assert.equal(agg.totalSeconds, 180 + 30 + 3600, '总计');
    assert.equal(agg.activeDays, 2, '活跃天数');
    assert.equal(agg.byDoc[0].path, 'C:/c.pdf', 'Top 文档排序');
    assert.equal(agg.byDay.length, 7, '7 天序列');
    // normalize 剔除非法
    const n = RS.normalize({ days: { '2026-01-01': { a: 10, b: -3, c: 'x' }, bad: 1, '2026-13-99': { d: 5 } } });
    assert.equal(n.days['2026-01-01'].a, 10, 'normalize 保留合法');
    assert.ok(!('b' in (n.days['2026-01-01'] || {})), '负数剔除');
    assert.ok(!('c' in (n.days['2026-01-01'] || {})), '非数字剔除');
    assert.ok(!('2026-13-99' in n.days), '非法日期键剔除');
    assert.equal(RS.fmtDuration(3725), '1 小时 2 分', '时长格式化');
    console.log('[reading-time-node] PASS');
  })();

  // ---------- B. Electron 端到端 ----------
  let code = 0;
  (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-rt-'));
    const ud = path.join(tmp, 'ud');
    fs.mkdirSync(ud, { recursive: true });
    try {
      const pdf = path.join(tmp, 'reading.pdf');
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const p = doc.addPage([612, 792]);
      p.drawText('Reading time fixture', { x: 60, y: 700, size: 18, font });
      fs.writeFileSync(pdf, await doc.save());

      const probe = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const checks = [];
    const push = (n, ok, d) => checks.push([n, !!ok, d === undefined ? '' : String(d)]);
    const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 10000)) { if (await fn()) return true; await sleep(60); } return !!(await fn()); };
    const loaded = await waitFor(() => App.state.pdfDoc && App.state.rendered.get(1), 25000);
    push('PDF 已打开', loaded);
    push('ReadingStats 挂载', !!(window.ReadingStats && ReadingStats.aggregate));
    if (!loaded) return { checks };
    // 测试钩子：给当前文档记 60s + 120s，各自动落盘
    const r1 = await App._readingAddForTest(60);
    const r2 = await App._readingAddForTest(120);
    push('落盘成功', r1.ok && r2.ok);
    const path = r2.stats && Object.keys(r2.stats.days || {}).length ? Object.values(r2.stats.days)[0] : null;
    const secs = path ? Object.values(path)[0] : 0;
    push('磁盘累计 180 秒', secs === 180, JSON.stringify(r2.stats || {}).slice(0, 120));
    // 统计面板
    await LibraryUI.show();
    await waitFor(() => document.querySelectorAll('#lib-grid .lib-card').length >= 1, 8000);
    document.getElementById('lib-stats').click();
    const body = await waitFor(() => { const b = document.getElementById('stats-body'); return b && b.textContent.includes('阅读时长'); }, 8000)
      ? document.getElementById('stats-body') : null;
    push('面板出现阅读时长区', !!body);
    push('热力图有格子', document.querySelectorAll('#stats-body .rs-cell').length === 84);
    push('累计时长显示 3 分钟', body && body.textContent.includes('3 分钟'), body && body.textContent.slice(0, 200));
    push('Top 文档列出文件名', body && body.textContent.includes('reading.pdf'));
    return { checks };
  })()`;
      const probeFile = path.join(tmp, 'probe.cjs');
      fs.writeFileSync(probeFile, 'module.exports=' + JSON.stringify(probe));
      const r = runProbe({
        probe: probeFile,
        env: {
          PDFREADER_DATA_DIR: tmp,
          PDFREADER_LIBRARY: path.join(tmp, 'library.json'),
          PDFREADER_NO_AUTO_INDEX: '1',
          PDFREADER_PROBE_PDF: pdf,
        },
        args: ['--user-data-dir=' + ud],
        label: 'reading-time-first',
        timeout: 240000,
      });
      assert.equal(r.fail, 0);

      // 跨重启：同一 userData 再启动，统计还在（通过面板核对）
      const probe2 = `(async () => {
    const checks = [];
    const push = (n, ok, d) => checks.push([n, !!ok, d === undefined ? '' : String(d)]);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 10000)) { if (await fn()) return true; await sleep(60); } return !!(await fn()); };
    const loaded = await waitFor(() => window.LibraryUI && LibraryUI.isOpen(), 10000);
    push('启动就绪', loaded);
    if (!loaded) return { checks };
    await LibraryUI.refresh();
    document.getElementById('lib-stats').click();
    const ok = await waitFor(() => { const b = document.getElementById('stats-body'); return b && b.textContent.includes('阅读时长'); }, 8000);
    push('跨重启统计还在', ok && document.getElementById('stats-body').textContent.includes('3 分钟'));
    return { checks };
  })()`;
      const probeFile2 = path.join(tmp, 'probe2.cjs');
      fs.writeFileSync(probeFile2, 'module.exports=' + JSON.stringify(probe2));
      const r2 = runProbe({
        probe: probeFile2,
        env: {
          PDFREADER_DATA_DIR: tmp,
          PDFREADER_LIBRARY: path.join(tmp, 'library.json'),
          PDFREADER_NO_AUTO_INDEX: '1',
        },
        args: ['--user-data-dir=' + ud],
        label: 'reading-time-second',
        timeout: 240000,
      });
      assert.equal(r2.fail, 0);
      code = 0;
    } catch (e) {
      console.error('[reading-time] ERROR', e && e.message ? e.message : e);
      code = 3;
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
    process.exit(code);
  })();
}

function navHistory() {
  /*
   * v33 阅读导航历史回归：显式跳转（页码输入）入栈，Alt+←/→ 后退前进，
   * 纯滚动漂移在后退时补记（前进能回到漂移位置），新跳转截断前进分支，
   * 库覆盖层打开时不响应，栈底/栈顶有明确反馈。
   */
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runProbe } = require('./probe-runner');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-nav-history-'));
  try {
    const source = path.join(dir, 'fixture.pdf');
    fs.copyFileSync(path.join(__dirname, '../assets/sample.pdf'), source);
    fs.mkdirSync(path.join(dir, 'ud'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({ version: 8, items: [
      { key: 'a', title: 'Nav document', attachment: { path: source } },
    ] }));

    const code = `(async()=>{
      const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
      const checks=[];const push=(n,v,d)=>checks.push([n,!!v,d===undefined?'':String(d)]);
      const waitFor=async(fn,ms)=>{const t0=Date.now();while(Date.now()-t0<(ms||8000)){if(fn())return true;await sleep(60);}return !!fn();};
      // 打开文档并收起库覆盖层（库开着时阅读快捷键不响应，与真实阅读一致）。
      // 探针窗口是隐藏的：rAF 被限到 ~1Hz，平滑滚动不会真正发生，迟到的
      // IntersectionObserver 会把页码纠正回实际可见页——切到单页翻页模式，
      // 跳页不走 scrollIntoView，断言才是确定性的（真实可见窗口两种模式都正常）。
      const p=await pdfBridge.lib.openItem('a',1);
      push('文档打开',p&&p.ok,(p&&p.error)||'');
      await window.__libOpen(p);
      App.setViewMode('page');
      LibraryUI.hide();
      await sleep(400);
      const cur=()=>App.state.currentPage;
      const nav=()=>App.navState();
      const altKey=(key)=>document.dispatchEvent(new KeyboardEvent('keydown',{key,altKey:true,bubbles:true,cancelable:true}));
      const jumpTo=(n)=>{const box=document.getElementById('page-input');box.value=String(n);box.dispatchEvent(new Event('change',{bubbles:true}));};
      await waitFor(()=>cur()===1,5000);
      push('初始落页不入历史',nav()===null,JSON.stringify(nav()));
      // 1 → 2 → 3 两次显式跳转
      jumpTo(2);
      await waitFor(()=>cur()===2,4000);
      push('跳到第 2 页',cur()===2,String(cur()));
      push('历史记录跳转',[1,2].every((x,i)=>nav().stack[i]===x)&&nav().idx===1,JSON.stringify(nav()));
      jumpTo(3);
      await waitFor(()=>cur()===3,4000);
      push('历史 [1,2,3]',nav().stack.join(',')==='1,2,3'&&nav().idx===2,JSON.stringify(nav()));
      // 后退两次 → 2 → 1
      altKey('ArrowLeft');
      await waitFor(()=>cur()===2,4000);
      push('Alt+← 后退到第 2 页',cur()===2&&nav().idx===1,cur()+'/'+JSON.stringify(nav()));
      altKey('ArrowLeft');
      await waitFor(()=>cur()===1,4000);
      push('Alt+← 再退到第 1 页',cur()===1&&nav().idx===0,String(cur()));
      // 栈底再退：不动 + 状态反馈
      altKey('ArrowLeft');
      await sleep(250);
      push('栈底再退不越界',cur()===1&&nav().idx===0,String(cur()));
      // 前进两次 → 2 → 3
      altKey('ArrowRight');
      await waitFor(()=>cur()===2,4000);
      push('Alt+→ 前进到第 2 页',cur()===2,String(cur()));
      altKey('ArrowRight');
      await waitFor(()=>cur()===3,4000);
      push('Alt+→ 前进到第 3 页',cur()===3,String(cur()));
      altKey('ArrowRight');
      await sleep(250);
      push('栈顶再进不越界',cur()===3,String(cur()));
      // 漚移：不经记录直接滚回第 1 页，后退应补记当前位置并回到 3，前进再回 1
      App.scrollToPage(1,true);
      await waitFor(()=>cur()===1,4000);
      push('漂移不入栈',nav().stack.length===3,JSON.stringify(nav()));
      altKey('ArrowLeft');
      await waitFor(()=>cur()===3,4000);
      push('后退回到漂移前的栈顶',cur()===3&&nav().stack.length===4,cur()+'/'+JSON.stringify(nav()));
      altKey('ArrowRight');
      await waitFor(()=>cur()===1,4000);
      push('前进回到漂移后的位置',cur()===1,String(cur()));
      // 新跳转截断前进分支
      jumpTo(2);
      await waitFor(()=>cur()===2,4000);
      push('新跳转后无前进',nav().idx===nav().stack.length-1,JSON.stringify(nav()));
      // 库覆盖层打开时不响应（点 Alt+← 不该动后台文档）
      LibraryUI.show();
      await sleep(250);
      altKey('ArrowLeft');
      await sleep(250);
      push('库打开时不响应',cur()===2,String(cur()));
      return {checks};})()`;
    fs.writeFileSync(path.join(dir, 'probe.cjs'), 'module.exports=' + JSON.stringify(code));
    const r = runProbe({
      probe: path.join(dir, 'probe.cjs'),
      env: { PDFREADER_LIBRARY: path.join(dir, 'library.json'), PDFREADER_DATA_DIR: dir, PDFREADER_NO_AUTO_INDEX: '1' },
      args: ['--user-data-dir=' + path.join(dir, 'ud')],
      label: 'nav-history',
    });
    assert.equal(r.fail, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

runSuite(__filename, {
  "tabs": tabs,
  "close-flush": closeFlush,
  "session": session,
  "session-restore": sessionRestore,
  "reading-progress": readingProgress,
  "reading-time": readingTime,
  "nav-history": navHistory,
});
