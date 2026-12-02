'use strict';

const runSuite = require('./run-suite');

function review() {
  /*
   * 综述草稿回归（2026-10-29）
   * 覆盖：按标签 / 按文献 / 不分组、编号制按出现顺序且与参考文献表一致、
   *       作者-年份制引注、范围过滤、无条目批注跳过、长引文截断、只保留评论。
   * 运行：node scripts/test-review.js
   */
  const assert = require('assert');
  const Review = require('../src/review.js');

  let n = 0;
  function ok(name, fn) {
    fn();
    n++;
    console.log('  ok ' + n + ' - ' + name);
  }

  const items = [
    {
      key: 'k1', title: 'Local-first reference managers', year: '2024', itemType: 'journalArticle',
      creators: [{ firstName: 'Jane', lastName: 'Smith', creatorType: 'author' }],
      publication: 'Journal of Digital Libraries', volume: '12', issue: '3', pages: '45-67',
    },
    {
      key: 'k2', title: 'Annotation practices in reading tools', year: '2023', itemType: 'conferencePaper',
      creators: [
        { firstName: 'Wei', lastName: 'Zhang', creatorType: 'author' },
        { firstName: 'Ana', lastName: 'Lopez', creatorType: 'author' },
      ],
      publication: 'Proceedings of ReadConf',
    },
    {
      key: 'k3', title: 'Deleted paper', year: '2020', deletedAt: 123,
      creators: [{ firstName: 'X', lastName: 'Gone', creatorType: 'author' }],
    },
  ];

  const annos = [
    { id: 'a1', itemKey: 'k1', page: 3, text: '本地优先意味着数据在用户手里', comment: '这是全文的立论基础', tags: ['方法'] },
    { id: 'a2', itemKey: 'k1', page: 5, text: '同步不是必需品', comment: '', tags: ['方法', '结论'] },
    { id: 'a3', itemKey: 'k2', page: 2, text: '标注是阅读的副产物', comment: '与我的观察一致', tags: ['结论'] },
    { id: 'a4', itemKey: 'k2', page: 4, text: '没有标签的一条', comment: '', tags: [] },
    { id: 'a5', itemKey: '', page: 1, text: '没有归属的批注', comment: '', tags: ['方法'] },
    { id: 'a6', itemKey: 'k3', page: 1, text: '回收站里的条目', comment: '', tags: ['方法'] },
  ];

  ok('按标签分组：标签 + 未标注主题', () => {
    const r = Review.build({ items, annos, groupBy: 'tag', style: 'gbt7714' });
    assert.ok(r.markdown.includes('## 方法'), r.markdown);
    assert.ok(r.markdown.includes('## 结论'), r.markdown);
    assert.ok(r.markdown.includes('## 未标注主题'), r.markdown);
    assert.equal(r.stats.annos, 4, '无归属与回收站条目都要排除: ' + r.stats.annos);
    assert.equal(r.stats.items, 2);
    assert.equal(r.stats.skipped, 2, 'a5 无 itemKey、a6 条目在回收站');
  });

  ok('同一篇文献在组内只出现一次小节标题', () => {
    const r = Review.build({ items, annos, groupBy: 'tag', style: 'gbt7714' });
    const hits = r.markdown.split('\n').filter((l) => l.startsWith('### ') && l.includes('Local-first'));
    assert.equal(hits.length, 1, '实际 ' + hits.length + ' 次: ' + hits.join(' | '));
  });

  ok('编号制按出现顺序编号，正文与参考文献表一致', () => {
    const r = Review.build({ items, annos, groupBy: 'none', style: 'gbt7714' });
    // 组内先按作者姓排序：Lopez(Zhang 等) vs Smith → Smith 在前，编号 [1]
    assert.ok(r.markdown.includes('[1, p. 3]'), r.markdown);
    assert.ok(r.markdown.includes('[2, p. 2]'), r.markdown);
    const refSection = r.markdown.split('## 参考文献')[1] || '';
    const first = refSection.split('\n').filter((l) => l.trim())[0] || '';
    assert.ok(/^\[1\]/.test(first.trim()), '参考文献第一条应是 [1]: ' + first);
    assert.ok(/smith/i.test(first), '第一条应是 Smith 那篇: ' + first);
    assert.equal(r.stats.cited, 2);
  });

  ok('作者-年份制出 (Smith, 2024, p. 3)', () => {
    const r = Review.build({ items, annos, groupBy: 'none', style: 'apa' });
    assert.ok(r.markdown.includes('(Smith, 2024, p. 3)'), r.markdown);
    assert.ok(!/\[\d+, p\./.test(r.markdown), '作者-年份制不该出现方括号编号');
  });

  ok('范围过滤只看选中条目', () => {
    const r = Review.build({ items, annos, groupBy: 'tag', style: 'gbt7714', keys: ['k2'] });
    assert.equal(r.stats.annos, 2, '实际 ' + r.stats.annos);
    assert.ok(!r.markdown.includes('Local-first'), '不该出现 k1 的内容');
  });

  ok('只保留评论时不出引用块', () => {
    const r = Review.build({ items, annos, groupBy: 'none', style: 'gbt7714', includeQuotes: false });
    assert.ok(!r.markdown.includes('> 本地优先'), '引文应被去掉');
    assert.ok(r.markdown.includes('评论：这是全文的立论基础'));
    assert.ok(!r.markdown.includes('> 没有标签的一条'), '没有评论的条目应被排除');
  });

  ok('长引文截断到 400 字并加省略号', () => {
    const long = '甲'.repeat(600);
    const r = Review.build({
      items, annos: [{ id: 'x', itemKey: 'k1', page: 1, text: long, comment: '', tags: [] }],
      groupBy: 'none', style: 'gbt7714',
    });
    assert.ok(r.markdown.includes('甲'.repeat(400) + '…'), '应截断到 400 字');
    assert.ok(!r.markdown.includes('甲'.repeat(401)), '不该超过 400 字');
  });

  ok('按文献分组：不出现标签分组标题', () => {
    const r = Review.build({ items, annos, groupBy: 'item', style: 'gbt7714' });
    assert.ok(!r.markdown.includes('## 方法'), r.markdown);
    assert.ok(r.markdown.includes('## Smith，2024 — Local-first'), r.markdown);
    assert.ok(r.markdown.includes('## Zhang 等，2023 — Annotation practices'), r.markdown);
  });

  ok('没有可用批注时给出提示而不是空文档', () => {
    const r = Review.build({ items, annos: [], groupBy: 'tag', style: 'gbt7714' });
    assert.equal(r.stats.annos, 0);
    assert.ok(r.markdown.includes('没有可用的批注'), r.markdown);
    assert.ok(r.markdown.startsWith('# '), '仍要有标题');
  });

  ok('标题可自定义', () => {
    const r = Review.build({ items, annos, groupBy: 'tag', style: 'gbt7714', title: '第二章 文献综述' });
    assert.ok(r.markdown.startsWith('# 第二章 文献综述'), r.markdown.slice(0, 40));
  });

  ok('显式空范围不会被放大成全库（审核问题 5）', () => {
    const r = Review.build({ items, annos, keys: [], groupBy: 'tag', style: 'gbt7714' });
    assert.equal(r.stats.annos, 0, '空 keys 应该是零条，实际 ' + r.stats.annos);
    assert.equal(r.stats.items, 0);
    assert.ok(r.markdown.includes('没有可用的批注'), r.markdown);
  });

  ok('同作者同年的 a/b 后缀正文与文献表一致（审核问题 4）', () => {
    const two = [
      { key: 's1', title: 'Alpha', year: '2024', itemType: 'journalArticle', publication: 'J', creators: [{ firstName: 'Jane', lastName: 'Smith', creatorType: 'author' }] },
      { key: 's2', title: 'Beta', year: '2024', itemType: 'journalArticle', publication: 'J', creators: [{ firstName: 'Jane', lastName: 'Smith', creatorType: 'author' }] },
    ];
    const twoAnnos = [
      { id: 'x1', itemKey: 's1', page: 1, text: 'alpha quote', comment: '', tags: [] },
      { id: 'x2', itemKey: 's2', page: 1, text: 'beta quote', comment: '', tags: [] },
    ];
    const r = Review.build({ items: two, annos: twoAnnos, groupBy: 'none', style: 'apa' });
    assert.ok(r.markdown.includes('(Smith, 2024a, p. 1)'), '正文应有 2024a: ' + r.markdown);
    assert.ok(r.markdown.includes('(Smith, 2024b, p. 1)'), '正文应有 2024b: ' + r.markdown);
    const refs = r.markdown.split('## 参考文献')[1] || '';
    assert.ok(/2024a/.test(refs) && /2024b/.test(refs), '文献表也应有 a/b: ' + refs);
  });

  ok('年份带月份时后缀插在四位年之后（第二轮审核 4）', () => {
    const two = [
      { key: 'm1', title: 'Alpha', year: '2024-10', itemType: 'journalArticle', publication: 'J', creators: [{ firstName: 'Jane', lastName: 'Smith', creatorType: 'author' }] },
      { key: 'm2', title: 'Beta', year: '2024-10', itemType: 'journalArticle', publication: 'J', creators: [{ firstName: 'Jane', lastName: 'Smith', creatorType: 'author' }] },
    ];
    const twoAnnos = [
      { id: 'y1', itemKey: 'm1', page: 1, text: 'alpha quote', comment: '', tags: [] },
      { id: 'y2', itemKey: 'm2', page: 1, text: 'beta quote', comment: '', tags: [] },
    ];
    const r = Review.build({ items: two, annos: twoAnnos, groupBy: 'none', style: 'apa' });
    assert.ok(r.markdown.includes('(Smith, 2024a-10, p. 1)'), '正文应把 a 插在四位年之后: ' + r.markdown);
    assert.ok(r.markdown.includes('(Smith, 2024b-10, p. 1)'), '正文应把 b 插在四位年之后: ' + r.markdown);
    assert.ok(!/2024-10[ab]/.test(r.markdown), '不能把后缀加到字段末尾: ' + r.markdown);
    const refs = r.markdown.split('## 参考文献')[1] || '';
    assert.ok(/2024a-10/.test(refs) && /2024b-10/.test(refs), '文献表同样带 a/b: ' + refs);
  });

  console.log('\ntest-review: ' + n + ' 项通过');
}

function reviewUi() {
  /*
   * 综述草稿界面回归（2026-10-29）
   * 造两篇文献 + 三条真实标注 sidecar，打开「综述草稿」：
   *   1. 默认按标签分组，出「## 方法」「## 结论」；
   *   2. 引文与文内引注同时出现，参考文献表在末尾；
   *   3. 切到「按文献」分组，标题换成文献名；
   *   4. 取消「含引文原文」后引用块消失、只剩评论；
   *   5. 统计行给出批注数 / 文献数 / 组数。
   * 运行：node scripts/test-review-ui.js
   */
  const assert = require('assert');
  const crypto = require('crypto');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runProbe } = require('./probe-runner');

  let code = 0;
  (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-review-'));
    const ud = path.join(tmp, 'ud');
    const annoDir = path.join(ud, 'annotations');
    fs.mkdirSync(annoDir, { recursive: true });
    try {
      const pdf1 = path.join(tmp, 'smith2024.pdf');
      const pdf2 = path.join(tmp, 'zhang2023.pdf');
      const hash = (p) => crypto.createHash('sha1').update(path.resolve(p)).digest('hex').slice(0, 20);
      fs.writeFileSync(path.join(annoDir, hash(pdf1) + '.json'), JSON.stringify({
        path: pdf1, saved: Date.now(), pages: [
          { page: 3, shapes: [{ id: 's1', tool: 'highlight', color: '#ffd400', text: '本地优先意味着数据在用户手里', comment: '这是全文的立论基础' }] },
          { page: 5, shapes: [{ id: 's2', tool: 'highlight', color: '#7bd88f', text: '同步不是必需品', comment: '' }] },
        ],
      }));
      fs.writeFileSync(path.join(annoDir, hash(pdf2) + '.json'), JSON.stringify({
        path: pdf2, saved: Date.now(), pages: [
          { page: 2, shapes: [{ id: 's3', tool: 'underline', color: '#e24b4a', text: '标注是阅读的副产物', comment: '与我的观察一致' }] },
        ],
      }));
      fs.writeFileSync(path.join(tmp, 'library.json'), JSON.stringify({
        version: 8,
        items: [
          {
            key: 'k1', itemType: 'journalArticle', title: 'Local-first reference managers', year: '2024',
            creators: [{ firstName: 'Jane', lastName: 'Smith', creatorType: 'author' }],
            publication: 'Journal of Digital Libraries', volume: '12', issue: '3', pages: '45-67',
            attachment: { path: pdf1, name: 'smith2024.pdf' },
          },
          {
            key: 'k2', itemType: 'conferencePaper', title: 'Annotation practices in reading tools', year: '2023',
            creators: [{ firstName: 'Wei', lastName: 'Zhang', creatorType: 'author' }],
            publication: 'Proceedings of ReadConf',
            attachment: { path: pdf2, name: 'zhang2023.pdf' },
          },
        ],
        annoMeta: {
          s1: { text: '本地优先意味着数据在用户手里', comment: '这是全文的立论基础', tags: ['方法'], itemKey: 'k1' },
          s2: { text: '同步不是必需品', comment: '', tags: ['方法', '结论'], itemKey: 'k1' },
          s3: { text: '标注是阅读的副产物', comment: '与我的观察一致', tags: ['结论'], itemKey: 'k2' },
        },
      }));

      const probe = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const checks = [];
    const push = (n, ok, d) => checks.push([n, !!ok, d === undefined ? '' : String(d)]);
    const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 10000)) { if (await fn()) return true; await sleep(80); } return !!(await fn()); };
    const $ = (s) => document.querySelector(s);
    const preview = () => $('#review-preview').value || '';
    const ready = await waitFor(() => window.LibraryUI && LibraryUI.isOpen() && document.querySelectorAll('#lib-grid .lib-card').length >= 2, 12000);
    push('文献库就绪', ready);
    if (!ready) return { checks };

    push('工具栏有综述草稿按钮', !!$('#lib-review'));
    $('#lib-review').click();
    const opened = await waitFor(() => $('#review-modal') && !$('#review-modal').hidden, 5000);
    push('弹窗打开', opened);
    const filled = await waitFor(() => preview().includes('## 方法'), 12000);
    push('默认按标签分组出「方法」', filled, preview().slice(0, 120));
    push('「结论」分组也在', preview().includes('## 结论'));
    push('引文以引用块出现', preview().includes('> 本地优先意味着数据在用户手里'));
    push('有文内引注与页码', /\\[\\d+, p\\. 3\\]/.test(preview()), preview().slice(0, 200));
    push('末尾有参考文献表', preview().includes('## 参考文献'));
    push('统计行给出数量', /3 条批注 · 2 篇文献/.test($('#review-count').textContent), $('#review-count').textContent);

    const g = $('#review-group');
    g.value = 'item';
    g.dispatchEvent(new Event('change'));
    const byItem = await waitFor(() => preview().includes('\\n## Smith，2024'), 8000);
    push('切到按文献分组', byItem, preview().slice(0, 160));
    push('按文献时不再有标签分组', !preview().includes('\\n## 方法\\n'));

    const q = $('#review-quotes');
    q.checked = false;
    q.dispatchEvent(new Event('change'));
    const noQuote = await waitFor(() => !preview().includes('> 本地优先'), 8000);
    push('取消引文后引用块消失', noQuote, preview().slice(0, 160));
    push('评论仍然保留', preview().includes('评论：这是全文的立论基础'));
    push('没有评论的批注被排除', !preview().includes('同步不是必需品'));
    return { checks };
  })()`;

      const probeFile = path.join(tmp, 'probe.cjs');
      fs.writeFileSync(probeFile, 'module.exports=' + JSON.stringify(probe));
      const r = runProbe({
        probe: probeFile,
        env: { PDFREADER_LIBRARY: path.join(tmp, 'library.json'), PDFREADER_DATA_DIR: tmp, PDFREADER_NO_AUTO_INDEX: '1' },
        args: ['--user-data-dir=' + ud],
        label: 'review-ui',
        timeout: 240000,
      });
      assert.equal(r.fail, 0);
      code = 0;
    } catch (e) {
      console.error('[review-ui] ERROR', e && e.message ? e.message : e);
      code = 3;
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
    process.exit(code);
  })();
}

function reviewRegressions() {
  /*
   * 复核修复回归（2026-10-24）：R02 模板追加 / R03 特殊文件名导出 / R04 note.image
   * 进正文与子笔记导出入口 / R05 独立 HTML 真实链接。
   * 探针覆盖 UI 行为与 IPC 返回；导出产物由 Node 侧逐字节核对。
   */
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runProbe } = require('./probe-runner');

  (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-review-fix-'));
    try {
      const ud = path.join(dir, 'ud');
      fs.mkdirSync(path.join(ud), { recursive: true });
      fs.mkdirSync(path.join(dir, 'snapshots'));
      const png = path.join(dir, 'snapshots', 'pic-one.png');
      const shot = path.join(dir, 'snapshots', 'shot-lead.png');
      const pure = path.join(dir, 'snapshots', 'pic-pure.png');
      fs.copyFileSync(path.join(__dirname, '../assets/icon-256.png'), png);
      fs.copyFileSync(path.join(__dirname, '../assets/icon-256.png'), shot);
      fs.copyFileSync(path.join(__dirname, '../assets/icon-256.png'), pure);
      fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({ version: 8, items: [
        // R04：截图在 image 字段、正文没有引用；正文已引用同一张图的去重场景单独一条
        { key: 'n1', itemType: 'note', title: '带图笔记', notes: [{ id: 'na', title: '', text: '正文开头\n\n![](snapshots/pic-one.png)\n\n[论文链接](https://example.org/paper)\n\n::github{repo="user/repo"}\n\n[危险链接](javascript:alert(1))', image: 'snapshots/shot-lead.png' }] },
        // R04：纯截图笔记
        { key: 'n2', itemType: 'note', title: '纯截图', notes: [{ id: 'nb', title: '', text: '', image: 'snapshots/pic-pure.png' }] },
        // R04：正文已引用 image 字段同一张图，不应重复插图
        { key: 'n4', itemType: 'note', title: '去重插图', notes: [{ id: 'nd', title: '', text: '已有\n\n![](snapshots/pic-one.png)', image: 'snapshots/pic-one.png' }] },
        // R02：模板追加用
        { key: 'n3', itemType: 'note', title: '模板笔记', notes: [{ id: 'nc', title: '', text: '' }] },
        // 文献条目 + 子笔记（带截图），R04 的详情面板入口用
        { key: 'd1', title: 'Doc with subnote', notes: [{ id: 'nsub', title: '子笔记', text: '子笔记正文', image: 'snapshots/pic-one.png' }] },
      ] }));
      const fwd = dir.replace(/\\/g, '/');
      const code = `(async()=>{
      const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
      const checks=[];const push=(n,v,d)=>checks.push([n,!!v,d===undefined?'':String(d)]);
      const waitFor=async(fn,ms)=>{const t0=Date.now();while(Date.now()-t0<(ms||8000)){if(fn())return true;await sleep(60);}return !!fn();};
      const sel=(id,v)=>{const s=document.getElementById(id);s.value=v;s.dispatchEvent(new Event('change',{bubbles:true}));};
      const libReady=await waitFor(()=>window.LibraryUI&&LibraryUI.isOpen()&&document.querySelectorAll('#lib-grid .lib-card').length===5,10000);
      push('文献库就绪',libReady);
      if(!libReady)return {checks};
      // ---------- R02：模板真正追加到末尾，选区不被吃掉 ----------
      document.querySelector('[data-open-note="n3"]').click();
      await waitFor(()=>document.getElementById('note-view').hidden===false,5000);
      const ta=document.getElementById('nv-md');
      ta.value='开始 middle 结束';
      ta.focus();
      ta.setSelectionRange(0,2);   // 选中「开始」——修复前模板会把这段替换掉
      sel('nv-template','course');
      push('选区正文逐字保留',ta.value.startsWith('开始 middle 结束'),JSON.stringify(ta.value.slice(0,20)));
      push('模板追加在末尾',ta.value.indexOf('课程笔记：课程主题')>ta.value.indexOf('结束'),ta.value.slice(0,40));
      // 光标在中间且无选区：同样只追加
      ta.setSelectionRange(8,8);
      sel('nv-template','excerpt');
      push('光标在中间也只追加',ta.value.startsWith('开始 middle 结束')&&ta.value.indexOf('摘录汇总：主题')>ta.value.indexOf('课程笔记'),ta.value.slice(0,50));
      document.getElementById('nv-save').click();
      await sleep(600);
      const s1=await pdfBridge.lib.summary();
      const it3=s1.items.find(x=>x.key==='n3');
      push('保存后正文完整',(it3.notes[0].text||'').startsWith('开始 middle 结束'),(it3.notes[0].text||'').slice(0,30));
      document.getElementById('nv-back').click();
      await sleep(300);
      // ---------- R04：image 字段进正文；R03：特殊文件名；R05：真实链接 ----------
      // 文件名带空格 / 中文 / & / # / 括号
      const special='${fwd}/My Note & 测试 (#1).html';
      const r1=await pdfBridge.exportNoteBundle({key:'n1',noteId:'na',fmt:'html',title:'R03 导出',outPath:special});
      push('特殊文件名 HTML 导出',r1&&r1.ok===true&&r1.images===2&&r1.skipped===0,JSON.stringify(r1));
      const r1md=await pdfBridge.exportNoteBundle({key:'n1',noteId:'na',fmt:'md',title:'R03 导出',outPath:'${fwd}/My Note & 测试 (#1).md'});
      push('特殊文件名 MD 导出',r1md&&r1md.ok===true&&r1md.images===2,JSON.stringify(r1md));
      // 纯截图笔记
      const r2=await pdfBridge.exportNoteBundle({key:'n2',noteId:'nb',fmt:'html',outPath:'${fwd}/pure.html'});
      push('纯截图笔记可导出',r2&&r2.ok===true&&r2.images===1,JSON.stringify(r2));
      // 去重插图
      const r4=await pdfBridge.exportNoteBundle({key:'n4',noteId:'nd',fmt:'html',outPath:'${fwd}/dedupe.html'});
      push('同图不重复插图',r4&&r4.ok===true&&r4.images===1,JSON.stringify(r4));
      // R04：文献条目子笔记的导出入口（详情面板每条笔记一个下拉）
      document.querySelector('.lib-card[data-key="d1"] [data-detail="d1"], .lib-card[data-key="d1"]').click();
      await sleep(300);
      const expSel=document.querySelector('#ld-notes .ld-note-export');
      push('子笔记导出入口存在',!!expSel&&!!expSel.querySelector('option[value="html"]'),String(!!expSel));
      return {checks};})()`;
      fs.writeFileSync(path.join(dir, 'probe.cjs'), 'module.exports=' + JSON.stringify(code));
      const r = runProbe({
        probe: path.join(dir, 'probe.cjs'),
        env: { PDFREADER_LIBRARY: path.join(dir, 'library.json'), PDFREADER_DATA_DIR: dir, PDFREADER_NO_AUTO_INDEX: '1' },
        args: ['--user-data-dir=' + ud],
        label: 'review-r02-r05',
      });
      assert.equal(r.fail, 0);

      // ---------- Node 侧产物核对 ----------
      // R03：资源目录名已清洗，引用里没有空格 / # / & / 括号 / %
      const html = fs.readFileSync(path.join(dir, 'My Note & 测试 (#1).html'), 'utf8');
      const dirName = fs.readdirSync(dir).find((x) => x.endsWith('.files') && x.includes('My'));
      assert.ok(dirName, '清洗后的 .files 目录存在：' + fs.readdirSync(dir).join(','));
      assert.ok(!/[\s#%&()]/.test(dirName.replace('.files', '')), '目录名无特殊字符：' + dirName);
      assert.ok(html.includes('src="' + dirName + '/shot-lead.png"'), 'R04 截图进了正文：' + html.match(/src="[^"]*"/g));
      assert.ok(html.includes('src="' + dirName + '/pic-one.png"'), '正文图片改写正常');
      assert.ok(html.includes('href="https://example.org/paper" target="_blank"'), 'R05 普通链接为真实 href');
      assert.ok(html.includes('href="https://github.com/user/repo" target="_blank"'), 'R05 GitHub 卡片链接真实');
      assert.ok(!html.includes('javascript:alert'), 'R05 非法协议被拒');
      assert.ok(!html.includes('href="javascript:void(0)"'), 'R05 无残留占位链接');
      assert.ok(html.includes('md-plain-link') && html.includes('危险链接'), '非法协议降级为纯文本');
      const copied = path.join(dir, dirName, 'shot-lead.png');
      assert.ok(fs.existsSync(copied) && fs.readFileSync(copied).equals(fs.readFileSync(shot)), '截图字节一致');
      // R03 MD：目标不含空白
      const md = fs.readFileSync(path.join(dir, 'My Note & 测试 (#1).md'), 'utf8');
      assert.ok(md.includes('![批注截图](' + dirName + '/shot-lead.png)'), 'MD 截图引用带出');
      assert.ok(!/\]\([^)\s]*\s[^)]*\)/.test(md), 'MD 图片目标无空白');
      // R04 纯截图
      const pureHtml = fs.readFileSync(path.join(dir, 'pure.html'), 'utf8');
      const pureDir = fs.readdirSync(dir).find((x) => x.startsWith('pure.'));
      assert.ok(pureHtml.includes('src="pure.files/pic-pure.png"'), '纯截图进正文');
      assert.ok(fs.existsSync(path.join(dir, 'pure.files', 'pic-pure.png')), '纯截图文件已复制');
      // R04 去重：恰好一张
      const dd = fs.readFileSync(path.join(dir, 'dedupe.html'), 'utf8');
      assert.equal((dd.match(/<img /g) || []).length, 1, '同图只插一次');
      // 移到独立位置仍可解析（相对路径成立）
      const moved = path.join(dir, 'moved');
      fs.mkdirSync(moved);
      fs.renameSync(path.join(dir, dirName), path.join(moved, dirName));
      fs.renameSync(path.join(dir, 'My Note & 测试 (#1).html'), path.join(moved, 'out.html'));
      assert.ok(fs.existsSync(path.join(moved, dirName, 'pic-one.png')), '整包搬移后图片仍在');
      // R02：库里正文逐字保留（探针已断言前缀，这里核结构）
      const lib = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
      const n3 = lib.items.find((x) => x.key === 'n3').notes[0].text;
      assert.ok(n3.startsWith('开始 middle 结束') && n3.includes('课程笔记') && n3.includes('摘录汇总'), '模板两次追加均保留原文');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })().catch((e) => { console.error(e); process.exit(3); });
}

function reviewEntryPoints() {
  /*
   * 1.7.0 复查问题回归（真实窗口尺寸）：
   *   01 窄窗「更多」里的子菜单要能打开、逐级 Esc、选完关闭整条链；
   *   02 帮助跨 860px 断点后，目录与正文同步（不出现「点左边」但左边没了）；
   *   03 定位要落到「能继续操作」的状态：印章 / 文字先切工具，无文档时留在指南解释；
   *   04 命令面板「快捷键速查」要真的打开帮助；
   *   05 640×400 下帮助与设置面板不超出视口，关闭按钮可见；
   *   06 悬停提示：按下即取消（含还没到点的），键盘聚焦也能看到。
   *
   * 与 test-v163-ui 的区别：这里用真实 BrowserWindow 尺寸（非最大化 + window.resizeTo），
   * 不再重写 innerWidth 来模拟。
   * 运行：node scripts/test-review-172.js
   */
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runProbe } = require('./probe-runner');

  const WITH_DOC = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => Array.from(document.querySelectorAll(s));
    const checks = [];
    const push = (n, ok, d) => checks.push([n, !!ok, d === undefined ? '' : String(d)]);
    const key = (k, opts) => document.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, opts || {})));
    const waitDoc = async () => { const t0 = Date.now(); while (Date.now() - t0 < 15000) { if (App.state.mode === 'pdf' && App.state.rendered.get(1)) return true; await sleep(100); } return false; };
    if (!await waitDoc()) return { checks: [['样本 PDF 已加载', false, 'timeout']] };
    await sleep(500);

    // ---------- 01 页面排列常驻、不再有下拉 ----------
    window.resizeTo(920, 780);
    await sleep(600);
    const ov = document.getElementById('tb-overflow-wrap');
    const ovPop = document.getElementById('tb-overflow-pop');
    const outPop = document.getElementById('tb-output-pop');
    const vis = (id) => { const b = document.getElementById(id); return !!b && b.getClientRects().length > 0; };
    push('顶栏已没有页面布局下拉', !document.getElementById('tb-view-btn') && !document.getElementById('tb-view-pop'));
    push('三个排列按钮常驻可见', ['btn-vm-scroll', 'btn-vm-page', 'btn-spread'].every(vis));
    push('分屏按钮也常驻可见', vis('btn-split'));
    document.getElementById('btn-vm-page').click();
    await sleep(250);
    push('点「单页」真的切换', App.state.viewMode === 'page' && document.getElementById('btn-vm-page').classList.contains('active'),
      'mode=' + App.state.viewMode);
    push('当前排列按钮 aria-pressed=true', document.getElementById('btn-vm-page').getAttribute('aria-pressed') === 'true');
    document.getElementById('btn-spread').click();
    await sleep(250);
    push('点「双页」切换并放出独立缩放', App.state.viewMode === 'spread' && vis('btn-spread-zoom'));
    document.getElementById('btn-vm-scroll').click();
    await sleep(250);
    push('回到连续滚动、独立缩放收起', App.state.viewMode === 'scroll' && document.getElementById('btn-spread-zoom').hidden);

    // 窄窗里导出仍在主栏（能搬的只有这一组，收起也省不出一行时就不多出「更多」）
    // 直接开导出菜单：展开、Esc 关闭这条基础链路要保持可用
    document.getElementById('tb-output-btn').click();
    await sleep(180);
    const outVisible = !outPop.hidden && outPop.getClientRects().length > 0;
    push('导出菜单能直接展开', outVisible, 'parent=' + document.getElementById('tb-output-wrap').parentElement.id);
    key('Escape');
    await sleep(150);
    push('Esc 关闭导出菜单', outPop.hidden);
    push('收不起一行时不多出无用的「更多」', ov.hidden, 'inner=' + innerWidth);

    // 连续缩放：不能出现「顶栏既显示『更多』、又还是两行」这种自相矛盾的状态
    const seq = [1180, 960, 940, 920, 900, 880, 920, 1180];
    const rowLog = [];
    let badWidth = 0;
    for (const w of seq) {
      window.resizeTo(w, 780);
      await sleep(320);
      const ovShown = !document.getElementById('tb-overflow-wrap').hidden;
      const h = document.getElementById('toolbar').getBoundingClientRect().height;
      rowLog.push(w + (ovShown ? '·更多' : '') + '/' + Math.round(h));
      if (ovShown && h > 55) badWidth = w;
    }
    push('连续缩放下「更多」只在能省出一行时出现', !badWidth,
      badWidth ? ('异常宽度 ' + badWidth + '（' + rowLog.join(' ') + '）') : rowLog.join(' '));

    // ---------- 01b 矮窗口：菜单不能画到屏幕外 ----------
    window.resizeTo(920, 400);
    await sleep(700);
    const ovShownShort = !document.getElementById('tb-overflow-wrap').hidden;
    if (ovShownShort) {
      document.getElementById('tb-overflow-btn').click();
      await sleep(150);
    }
    document.getElementById('tb-output-btn').click();
    await sleep(300);
    const shortPop = ovShownShort ? ovPop : outPop;
    const shortR = shortPop.getBoundingClientRect();
    push('920×400 菜单不越出视口底部', shortR.bottom <= innerHeight + 1,
      Math.round(shortR.bottom) + '/' + innerHeight + ' vp=' + innerWidth + 'x' + innerHeight);
    const lastItem = document.getElementById('btn-print');
    lastItem.focus();
    await sleep(180);
    const lastR = lastItem.getBoundingClientRect();
    push('920×400 末项完整可见', lastR.top >= 0 && lastR.bottom <= innerHeight + 1,
      Math.round(lastR.top) + '..' + Math.round(lastR.bottom));
    const hitLast = document.elementFromPoint(
      Math.round(lastR.left + lastR.width / 2), Math.round(lastR.top + lastR.height / 2));
    push('920×400 末项点得到', !!hitLast && (hitLast === lastItem || lastItem.contains(hitLast)),
      hitLast ? (hitLast.id || hitLast.tagName) : 'none');
    push('菜单不推动阅读界面', window.scrollY === 0, 'scrollY=' + window.scrollY);
    key('Escape');
    await sleep(150);
    if (ovShownShort) { key('Escape'); await sleep(120); }
    window.resizeTo(1180, 780);
    await sleep(600);
    push('回到宽窗后菜单限制被清掉', outPop.style.maxHeight === '',
      'maxH=' + outPop.style.maxHeight);

    // ---------- 02 帮助跨断点 ----------
    window.resizeTo(1180, 780);
    await sleep(500);
    Help.open();
    await sleep(250);
    const browseBtn = $('#help-article [data-home-link="browse"]');
    if (browseBtn) browseBtn.click();
    await sleep(300);
    const wideNav = $$('#help-nav .help-nav-item').length;
    const wideList = $$('.help-browse-all').length;
    push('宽窗「全部功能」左侧有目录', wideNav > 20, 'navItems=' + wideNav);
    // 手动多展开一组、收起默认组：缩窗再放宽要按这份集合还原，而不是只剩默认那组
    const openGroups = () => $$('#help-nav details.help-fold[open]').map((d) => d.dataset.group).join(',');
    const webSum = $('#help-nav details[data-group="web"] summary');
    const startSum = $('#help-nav details[data-group="start"] summary');
    if (webSum) webSum.click();
    await sleep(150);
    if (startSum) startSum.click();
    await sleep(250);
    push('目录能同时记住手动展开的组', openGroups() === 'web', 'open=' + openGroups());
    window.resizeTo(800, 700);
    await sleep(700);
    const narrowNavVisible = $('#help-nav').getClientRects().length > 0;
    const narrowList = $$('#help-article .help-browse-all .help-nav-item').length;
    const summaryText = $('#help-article .help-summary') ? $('#help-article .help-summary').textContent : '';
    push('缩窄后左侧目录收起（符合设计）', !narrowNavVisible);
    push('缩窄后正文补出全部主题', narrowList > 20, 'items=' + narrowList);
    push('缩窄后文案不再指向左边', summaryText.indexOf('左边') < 0, summaryText.slice(0, 40));
    window.resizeTo(1180, 780);
    await sleep(700);
    const backNavVisible = $('#help-nav').getClientRects().length > 0;
    const backList = $$('#help-article .help-browse-all').length;
    push('放宽后目录回来、正文折叠列表撤掉', backNavVisible && backList === 0, 'nav=' + backNavVisible + ' list=' + backList);
    push('缩窗再放宽后展开组仍保留', openGroups() === 'web', 'open=' + openGroups());
    // 仍能直接选主题
    const t = $('#help-nav .help-nav-item[data-topic]');
    if (t) { t.click(); await sleep(250); }
    push('断点来回后仍能直接选主题', !!$('#help-article .help-title') && !$('#help-modal').hidden);

    // 搜索中跨断点：结果正文不能被换回上一篇文章
    Help.open();
    await sleep(200);
    const si = document.getElementById('help-search');
    si.value = '导出';
    si.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(250);
    window.resizeTo(800, 700);
    await sleep(600);
    const hitsNarrow = document.querySelectorAll('#help-article .help-result-row').length;
    push('搜索中缩窄仍能看到结果', hitsNarrow > 0, 'rows=' + hitsNarrow);
    window.resizeTo(1180, 780);
    await sleep(500);

    // ---------- 04 命令面板 → 快捷键速查 ----------
    Help.close();
    await sleep(150);
    key('k', { ctrlKey: true });
    await sleep(250);
    const ci = document.getElementById('cmd-input');
    ci.value = '快捷键速查';
    ci.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    const row = $('#cmd-list .cmd-row');
    if (row) row.click();
    await sleep(500);
    const helpOpen = !document.getElementById('help-modal').hidden;
    const title = $('#help-article .help-title') ? $('#help-article .help-title').textContent : '';
    push('命令「快捷键速查」打开帮助', helpOpen, 'open=' + helpOpen);
    push('打开的是快捷键那一节', /快捷键/.test(title), title.slice(0, 24));

    // ---------- 03 定位前置条件 ----------
    Help.open('shapes');
    await sleep(300);
    const shapeLoc = $('#help-article [data-locate="#smart-hint"]');
    if (shapeLoc) shapeLoc.click();
    await sleep(800);
    const smartHint = document.getElementById('smart-hint');
    push('图形教程定位切到一笔成型', Anno.state.tool === 'smart', 'tool=' + Anno.state.tool);
    push('定位后提示条真的可见', !smartHint.hidden && smartHint.getClientRects().length > 0);
    push('定位把帮助关掉（用户能继续操作）', document.getElementById('help-modal').hidden);

    Help.open('text-note');
    await sleep(300);
    const textLoc = $('#help-article [data-locate="#text-editor"]');
    if (textLoc) textLoc.click();
    await sleep(800);
    push('文字定位先切到文字工具（不是闪隐藏编辑器）', Anno.state.tool === 'text', 'tool=' + Anno.state.tool);
    push('文字定位后文字编辑器仍隐藏（等用户点页面）', document.getElementById('text-editor') === null || document.getElementById('text-editor').hidden);
    Anno.setTool('select');

    // ---------- 06 悬停提示 ----------
    const pen = $('#notetools .ntool[data-tool="pen"]');
    const tip = document.getElementById('tip-layer');
    pen.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: 10, clientY: 10 }));
    await sleep(120);   // 还没到 300ms
    pen.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }));
    await sleep(500);
    push('按下后不会再补弹过期提示', !tip || tip.hidden, tip ? 'hidden=' + tip.hidden : 'no-layer');
    await sleep(700);
    // 先把焦点清掉，确保这次 focus 一定产生 focusin（否则同元素重复聚焦不触发）
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    await sleep(60);
    pen.focus();
    await sleep(250);
    const tipAfterFocus = document.getElementById('tip-layer');
    push('键盘聚焦也能看到提示', !!tipAfterFocus && !tipAfterFocus.hidden, tipAfterFocus ? tipAfterFocus.textContent : 'no-layer');
    pen.blur();
    await sleep(100);

    // ---------- 05 最小窗口下的面板 ----------
    window.resizeTo(640, 400);
    await sleep(800);
    Help.open('open-file');
    await sleep(400);
    const card = $('#help-modal .help-card').getBoundingClientRect();
    const x = document.getElementById('help-x').getBoundingClientRect();
    const foot = $('#help-modal .help-foot').getBoundingClientRect();
    const inside = (r) => r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight + 1 && r.right <= innerWidth + 1;
    push('640×400 帮助面板不越出视口', inside(card), Math.round(card.top) + '..' + Math.round(card.bottom) + ' / ' + innerHeight);
    push('640×400 关闭按钮完整可见', inside(x), Math.round(x.top) + '..' + Math.round(x.bottom));
    push('640×400 页脚可见', inside(foot), Math.round(foot.top) + '..' + Math.round(foot.bottom));
    const scroller = $('#help-article');
    push('正文区域可滚动', scroller.scrollHeight >= scroller.clientHeight);
    Help.close();
    await sleep(150);
    document.getElementById('settings-modal').hidden = false;
    await sleep(300);
    const sc = $('#settings-modal .modal-card').getBoundingClientRect();
    const scx = document.getElementById('settings-close').getBoundingClientRect();
    push('640×400 设置面板不越出视口', inside(sc), Math.round(sc.top) + '..' + Math.round(sc.bottom));
    push('640×400 设置关闭按钮可见', inside(scx));
    document.getElementById('settings-modal').hidden = true;

    return { checks };
  })()`;

  const NO_DOC = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => Array.from(document.querySelectorAll(s));
    const checks = [];
    const push = (n, ok, d) => checks.push([n, !!ok, d === undefined ? '' : String(d)]);
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) { if (window.App && App.state && App.state.mode !== undefined) break; await sleep(100); }
    await sleep(700);

    Help.open('read-views');
    await sleep(300);
    const loc = $('#help-article [data-locate="#btn-vm-scroll"]');
    if (loc) loc.click();
    await sleep(500);
    const notice = $('#help-article .help-notice');
    push('空文档定位顶栏控件留在指南里解释', !document.getElementById('help-modal').hidden && !!notice,
      notice ? notice.textContent.slice(0, 30) : 'no-notice');
    push('解释里给出「先去完成它」', !!$('#help-article .help-notice [data-locate="#btn-open"]'));

    Help.open();
    await sleep(300);
    const cardGo = $('#help-article .help-task-go[data-locate="#sel-bar"]');
    if (cardGo) cardGo.click();
    await sleep(500);
    const homeNotice = $('#help-article .help-notice');
    push('首页任务卡的定位提示也能看见', !!homeNotice, homeNotice ? homeNotice.textContent.slice(0, 30) : 'no-notice');
    return { checks };
  })()`;

  let code = 0;
  (function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-review172-'));
    const ud = path.join(tmp, 'ud');
    fs.mkdirSync(ud);
    // 非最大化 + 固定初始尺寸：探针才能用 window.resizeTo 改真实窗口大小
    fs.writeFileSync(path.join(ud, 'window-state.json'), JSON.stringify({
      width: 1180, height: 780, x: 120, y: 90, maximized: false,
    }));

    const probeA = path.join(tmp, 'probe-with-doc.js');
    fs.writeFileSync(probeA, 'module.exports = `' + WITH_DOC + '`;');
    const probeB = path.join(tmp, 'probe-no-doc.js');
    fs.writeFileSync(probeB, 'module.exports = `' + NO_DOC + '`;');

    const run = (label, probe, withPdf) => {
      const env = { PDFREADER_PROBE_VISIBLE: '1' };
      if (withPdf) env.PDFREADER_PROBE_PDF = path.join(__dirname, '..', 'assets', 'sample.pdf');
      console.log('--- ' + label + ' ---');
      try {
        const r = runProbe({
          probePath: probe, env, args: ['--user-data-dir=' + ud], timeout: 240000, label,
        });
        if (r.fail) code = 1;
      } catch (e) {
        code = 1;
        console.log('  FAIL ' + label + ' 抛错：' + ((e && e.message) || e));
      }
    };

    run('review-172 有文档', probeA, true);
    run('review-172 无文档', probeB, false);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    process.exit(code);
  })();
}

runSuite(__filename, {
  "review": review,
  "review-ui": reviewUi,
  "review-regressions": reviewRegressions,
  "review-entry-points": reviewEntryPoints,
});
