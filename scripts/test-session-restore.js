'use strict';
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
