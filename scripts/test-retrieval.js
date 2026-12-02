'use strict';

const runSuite = require('./run-suite');

function fulltext() {
  /*
   * 库级全文索引回归（v11）。纯 Node（pdfjs-dist 可在 Node 里直接抽文本），临时目录隔离。
   * 覆盖：建索引、新鲜度、搜索片段、多词 AND、重建/清空、重复附件、坏 PDF、坏索引容错。
   * 运行：node scripts/test-fulltext.js
   */
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  const ROOT = path.join(__dirname, '..');
  const SAMPLE = path.join(ROOT, 'assets', 'sample.pdf');
  const fulltext = require(path.join(ROOT, 'src', 'fulltext.js'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-ft-'));
  const copy = path.join(tmp, 'sample-copy.pdf');
  fs.copyFileSync(SAMPLE, copy);

  let pass = 0, fail = 0;
  function ok(name, cond, detail) {
    if (cond) { pass++; console.log('  ok   ' + name); }
    else { fail++; console.log('  FAIL ' + name + (detail ? '  <- ' + detail : '')); }
  }

  (async () => {
    fulltext.init(tmp);
    ok('索引目录在数据目录下', fulltext.dirPath() === path.join(tmp, 'fulltext'));
    ok('索引文件名是 24 位 sha1', /^[a-f0-9]{24}\.json$/.test(path.basename(fulltext.fileFor(copy))), path.basename(fulltext.fileFor(copy)));

    // 建索引
    let r = await fulltext.indexFile(copy);
    ok('首次建索引成功', r.ok === true && r.pages === 3, JSON.stringify(r));
    ok('抽出文本非空', r.chars > 0, 'chars=' + r.chars);
    ok('索引文件已落盘', fs.existsSync(fulltext.fileFor(copy)));
    let st = fulltext.stats();
    ok('stats 计入 1 个索引', st.indexed === 1 && st.failed === 0 && st.pages === 3, JSON.stringify(st));
    ok('isFresh 判断为新鲜', fulltext.isFresh(copy) === true);

    // 搜索
    let hit = fulltext.search('sample page 2');
    ok('多词 AND 命中第 2 页', hit.results.length === 1 && hit.results[0].page === 2, JSON.stringify(hit.results));
    ok('摘要片段正确', /Sample page 2 of 3/.test(hit.results[0].snippet), hit.results[0].snippet);
    ok('命中次数', hit.results[0].count >= 1, String(hit.results[0].count));
    ok('大小写不敏感', fulltext.search('SAMPLE PAGE 3').results.some((x) => x.page === 3));
    ok('无结果词返回空', fulltext.search('zzz-not-exist').results.length === 0);
    const emptyQ = fulltext.search('   ');
    ok('空查询返回空结果', emptyQ.results.length === 0 && emptyQ.query === '');
    ok('搜索结果带绝对路径', hit.results[0].path === path.resolve(copy), hit.results[0].path);

    // 新鲜度：未变化时跳过，force 强制重建
    let again = await fulltext.indexFile(copy);
    ok('未变化时跳过重建', again.ok === true && again.skipped === true, JSON.stringify(again));
    again = await fulltext.indexFile(copy, { force: true });
    ok('force 强制重建', again.ok === true && !again.skipped, JSON.stringify(again));

    // 文件变动后索引失效
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(copy, future, future);
    ok('mtime 变化后 isFresh=false', fulltext.isFresh(copy) === false);
    r = await fulltext.indexFile(copy);
    ok('变动后能重建', r.ok === true && !r.skipped, JSON.stringify(r));

    // 同一 PDF 被两个条目引用：只存 1 份索引，indexedItems 仍为 2（主进程统计）
    fulltext.clear();
    let all = await fulltext.indexAll([
      { key: 'a', attachment: { path: copy } },
      { key: 'b', attachment: { path: copy } },
    ]);
    ok('indexAll 两条都处理', all.ok && all.done === 2 && all.failed === 0, JSON.stringify(all));
    ok('同一路径只建 1 份索引', all.skipped === 1 && fulltext.stats().indexed === 1, JSON.stringify({ skipped: all.skipped, st: fulltext.stats() }));

    // 回收站/无附件条目被跳过
    all = await fulltext.indexAll([
      { key: 'trash', deletedAt: 1, attachment: { path: copy } },
      { key: 'noatt' },
      null,
    ]);
    ok('回收站/无附件条目不计入', all.total === 0 && all.done === 0, JSON.stringify(all));

    // 坏 PDF：记录错误但不抛错，也不影响其他索引
    const broken = path.join(tmp, 'broken.pdf');
    fs.writeFileSync(broken, 'this is definitely not a pdf');
    r = await fulltext.indexFile(broken);
    ok('坏 PDF 返回失败而非抛错', r.ok === false && !!r.error, JSON.stringify(r));
    st = fulltext.stats();
    ok('stats.failed 计入坏 PDF', st.failed === 1 && st.indexed === 1, JSON.stringify(st));
    ok('坏 PDF 的索引不算新鲜', fulltext.isFresh(broken) === false);
    ok('坏 PDF 不污染正常搜索', fulltext.search('sample page 2').results.length === 1);

    // 坏索引文件：搜索跳过、stats 忽略、可重建
    fs.writeFileSync(fulltext.fileFor(copy), '{ broken json');
    ok('坏索引 isFresh=false', fulltext.isFresh(copy) === false);
    ok('坏索引不会让搜索抛错', Array.isArray(fulltext.search('sample').results));
    ok('坏索引在 stats 里不计入 indexed', fulltext.stats().indexed === 0, JSON.stringify(fulltext.stats()));
    r = await fulltext.indexFile(copy);
    ok('坏索引可重建', r.ok === true && fulltext.isFresh(copy) === true, JSON.stringify(r));

    // 索引是缓存：删除后 search 空，但原 PDF 不受影响
    ok('removeForPath 生效', fulltext.removeForPath(copy) === true && !fs.existsSync(fulltext.fileFor(copy)));
    ok('删索引不碰原 PDF', fs.existsSync(copy));
    ok('索引删除后搜不到', fulltext.search('sample page 2').results.length === 0);

    // 短中文词与全文查询应命中同一份已识别文档，重建后仍然有效。
    const sourceStat = fs.statSync(copy);
    const source = { size: sourceStat.size, mtimeMs: Math.round(sourceStat.mtimeMs) };
    const ocrItems = [{ str: '电流采样', ocr: true }];
    const saved = fulltext.saveOcr(copy, source, 1, '电流采样', ocrItems);
    ok('离线 OCR 加入页级索引', saved.ok && fulltext.search('电流').results[0]?.page === 1);
    ok('源文件变化时旧 OCR 不会恢复', Object.keys(fulltext.readOcr(copy, { ...source, size: source.size + 1 })).length === 0);
    await fulltext.indexFile(copy, { force: true });
    ok('同一文件重建保留识别文本', fulltext.search('电流采样').results[0]?.page === 1);
    const db = new (require('node:sqlite').DatabaseSync)(path.join(fulltext.dirPath(), 'candidates.sqlite'), { readOnly: true });
    const candidate = db.prepare('SELECT count(*) AS count FROM body_fts WHERE body_fts MATCH ?').get('电流采');
    ok('SQLite 实际建成页级候选索引', candidate.count === 1);
    db.close();

    // 重建后清空
    await fulltext.indexFile(copy);
    ok('重建后能搜到', fulltext.search('sample page 2').results.length === 1);
    const n = fulltext.clear();
    ok('clear 清空索引', n >= 1 && fulltext.stats().indexed === 0, 'removed=' + n);

    // 边界：不存在的文件 / 无附件条目
    r = await fulltext.indexFile(path.join(tmp, 'nope.pdf'));
    ok('不存在的文件返回失败', r.ok === false && /不存在/.test(r.error), JSON.stringify(r));
    r = await fulltext.indexOne({ key: 'x' });
    ok('无附件条目返回失败', r.ok === false && /附件/.test(r.error), JSON.stringify(r));

    // 清理
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}

    console.log('[fulltext] ' + (fail ? 'FAIL (' + fail + '/' + (pass + fail) + ')' : 'PASS (' + pass + ')'));
    process.exit(fail ? 2 : 0);
  })().catch((e) => {
    console.error('[fulltext] ERROR', e && e.stack ? e.stack : e);
    process.exit(3);
  });
}

function readerSearch() {
  /*
   * 检索补强回归（2026-10-22，报告优先级第 1 项）：短语 / 排除 / 字段限定 / CJK /
   * 变音折叠 / 相关性排序。两层：
   *   A. 纯 Node 单测：query.js 解析与匹配、fulltext.search 的评分排序（真实索引文件）。
   *   B. 探针：真实 app 里跑 window.Query 库内筛选 + lib.searchFull 端到端。
   * 运行：node scripts/test-search.js
   */
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const Q = require('../src/query.js');
  const fulltext = require('../src/fulltext.js');

  let fail = 0, total = 0;
  function check(name, ok, detail) {
    total++;
    if (!ok) { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '  <- ' + JSON.stringify(detail) : '')); }
    else console.log('  ok   ' + name);
  }

  // ---------- A1. 解析器 ----------
  {
    const ast = Q.parseQuery('机器学习 "deep learning" -综述 title:survey author:"John Smith" tag:方法');
    check('CJK 串解析为短语 token', ast.text.length === 2 && ast.text[0].t === '机器学习' && ast.text[0].phrase === true, ast.text);
    check('引号短语解析', ast.text[1].t === 'deep learning' && ast.text[1].phrase === true, ast.text[1]);
    check('排除 token 进 not', ast.not.length === 1 && ast.not[0].t === '综述', ast.not);
    check('字段限定进 fields', ast.fields.title && ast.fields.title[0].t === 'survey'
      && ast.fields.author && ast.fields.author[0].t === 'john smith'
      && ast.fields.tag && ast.fields.tag[0].t === '方法', ast.fields);

    const alias = Q.parseQuery('creator:张三 notes:摘要 itemtype:book attachment:a.pdf journal:Nature');
    check('字段别名（creator/notes/itemtype/attachment/journal）',
      !!alias.fields.author && !!alias.fields.note && !!alias.fields.type && !!alias.fields.file && !!alias.fields.publication, alias.fields);

    const dash = Q.parseQuery('foo-bar -x end-');
    check('词中减号不算排除', dash.text.length === 2 && dash.text[0].t === 'foo-bar', dash.text);
    check('排除 token 命中 not', dash.not.length === 1 && dash.not[0].t === 'x', dash.not);

    const zhq = Q.parseQuery('“深度学习” -“文献综述”');
    check('中文引号短语与排除', zhq.text[0].t === '深度学习' && zhq.not[0].t === '文献综述', zhq);

    check('空查询', Q.parseQuery('   ').text.length === 0 && Object.keys(Q.parseQuery('  ').fields).length === 0);

    // fold：变音 / 弯引号 / 空白归一；韩文等非拉丁扩展不做 NFD（长度不变）
    check('fold 变音折叠', Q.fold('Café naïve') === 'cafe naive', Q.fold('Café naïve'));
    check('fold 弯引号', Q.fold('can’t “ok”') === "can't \"ok\"", Q.fold('can’t “ok”'));
    check('fold 空白归一', Q.fold('a  b\n\tc') === 'a b c', Q.fold('a  b\n\tc'));
    check('fold 韩文长度不变', Q.fold('한국어').length === 3, Q.fold('한국어'));
  }

  // ---------- A2. 条目匹配 ----------
  {
    const it = {
      title: 'Deep Learning for NLP', itemType: 'journalArticle',
      creators: [{ firstName: 'John', lastName: 'Smith', creatorType: 'author' }, '张三'],
      year: 2024, publication: 'Nature Machine Intelligence', tags: ['方法', 'survey'],
      abstract: 'We study café models.', notes: [{ id: 'n1', title: '读后感', text: '值得复读的深度学习综述' }],
      attachment: { path: 'C:/x/dl.pdf', name: 'dl-nlp-2024.pdf' },
    };
    check('普通词命中', Q.matchLibraryItem(it, Q.parseQuery('learning')) === true);
    check('多词 AND', Q.matchLibraryItem(it, Q.parseQuery('deep nlp')) === true);
    check('多词 AND 不中的', Q.matchLibraryItem(it, Q.parseQuery('deep quantum')) === false);
    check('排除生效', Q.matchLibraryItem(it, Q.parseQuery('learning -nature')) === false);
    check('排除不命中则通过', Q.matchLibraryItem(it, Q.parseQuery('learning -quantum')) === true);
    check('title: 字段限定', Q.matchLibraryItem(it, Q.parseQuery('title:learning')) === true);
    check('title: 不查全文', Q.matchLibraryItem(it, Q.parseQuery('title:nature')) === false);
    check('author: 结构化姓名', Q.matchLibraryItem(it, Q.parseQuery('author:smith')) === true);
    check('author: 中文作者', Q.matchLibraryItem(it, Q.parseQuery('author:张三')) === true);
    check('tag: 标签', Q.matchLibraryItem(it, Q.parseQuery('tag:方法')) === true);
    check('note: 阅读笔记', Q.matchLibraryItem(it, Q.parseQuery('note:读后感')) === true);
    check('file: 附件名', Q.matchLibraryItem(it, Q.parseQuery('file:dl-nlp')) === true);
    check('year: 年份', Q.matchLibraryItem(it, Q.parseQuery('year:2024')) === true);
    check('type: 条目类型', Q.matchLibraryItem(it, Q.parseQuery('type:journalarticle')) === true);
    check('变音折叠命中（cafe→café）', Q.matchLibraryItem(it, Q.parseQuery('cafe')) === true);
    check('组合多个字段+词', Q.matchLibraryItem(it, Q.parseQuery('deep tag:survey year:2024 -quantum')) === true);
    check('matchFields 字段不中则 false', Q.matchFields(it, Q.parseQuery('title:quantum')) === false);
    check('matchFields 字段中则 true', Q.matchFields(it, Q.parseQuery('title:deep')) === true);
    check('matchNone 排除语义', Q.matchNone('has methods here', [{ t: 'methods', phrase: false }]) === false
      && Q.matchNone('clean text', [{ t: 'methods', phrase: false }]) === true);
  }

  // ---------- A2b. OR / 括号 / 显式 AND（2026-10-22 报告遗留项） ----------
  {
    const it = {
      title: 'Deep Learning for NLP', itemType: 'journalArticle',
      creators: [{ firstName: 'John', lastName: 'Smith', creatorType: 'author' }],
      year: 2024, publication: 'Nature Machine Intelligence', tags: ['方法', 'survey'],
      abstract: 'We study café models and machine translation.',
      notes: [{ id: 'n1', title: '读后感', text: '值得复读的深度学习综述' }],
      attachment: { path: 'C:/x/dl.pdf', name: 'dl-nlp-2024.pdf' },
    };
    const m = (q) => Q.matchLibraryItem(it, Q.parseQuery(q));

    check('OR 命中任一分支', m('image OR learning') === true);
    check('OR 两个分支都不中则 false', m('image OR quantum') === false);
    check('括号分组 + 隐式 AND', m('(machine OR quantum) learning') === true);
    check('括号分组不中', m('(quantum OR chemistry) learning') === false);
    check('整组排除', m('learning -(quantum OR chemistry)') === true);
    check('整组排除命中则 false', m('learning -(machine OR chemistry)') === false);
    check('|| 也是 OR', m('quantum || learning') === true);
    check('| 也是 OR', m('quantum | learning') === true);
    check('显式 AND 与大写 OR 混用', m('(machine AND learning) OR quantum') === true);
    check('小写 or 仍当普通词', m('learning or quantum') === false);
    check('OR 与字段限定', m('title:deep OR title:quantum') === true);
    check('OR 与字段限定都不中', m('title:quantum OR title:chemistry') === false);
    check('嵌套括号', m('(learning OR (quantum AND x))') === true);
    check('嵌套括号不中', m('(quantum AND x) OR chemistry') === false);

    const ast = Q.parseQuery('(title:deep OR title:quantum) learning');
    check('OR 分支里的字段条件不进 fields（不当硬约束）', Object.keys(ast.fields).length === 0, ast.fields);
    check('hasOr 标记', ast.hasOr === true && Q.parseQuery('a b').hasOr === false);
    check('落单括号不炸', Q.parseQuery('((a OR b)').text.length === 2);
    check('空括号不炸', Q.parseQuery('()').text.length === 0);
    check('落单 OR 不改变语义（a OR）', m('machine OR') === true && m('quantum OR') === false);
    check('落单 OR 不改变语义（OR b）', m('OR machine') === true && m('OR quantum') === false);

    check('matchText 支持 OR', Q.matchText(Q.fold('survey on deep learning'), Q.parseQuery('survey OR quantum')) === true);
    check('matchText 支持整组排除', Q.matchText(Q.fold('deep learning'), Q.parseQuery('learning -(quantum OR chemistry)')) === true);
    check('matchText 排除命中则 false', Q.matchText(Q.fold('deep learning methods'), Q.parseQuery('learning -methods')) === false);
    check('matchFields 只看字段部分', Q.matchFields(it, Q.parseQuery('title:deep OR title:quantum')) === true
      && Q.matchFields(it, Q.parseQuery('title:quantum OR title:chemistry')) === false);
    check('无 OR 时排除词仍过滤条目', Q.matchFieldsNot(it, Q.parseQuery('deep -learning')) === false);
    check('有 OR 时排除词不误杀分支', Q.matchFieldsNot(it, Q.parseQuery('(quantum -learning) OR deep')) === true);
    const et = Q.evalText(Q.fold('alpha beta gamma'), Q.parseQuery('(beta -gamma) OR alpha'));
    check('否定分支的词不进命中集合', et.ok === true && !Array.from(et.hits.keys()).some((t) => t.t === 'gamma'),
      Array.from(et.hits.keys()).map((t) => t.t));
  }

  // ---------- A3. fulltext.search 评分排序（真实索引文件） ----------
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-search-'));
    fulltext.init(tmp);
    const mk = (name, pages) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, 'x');
      return p;
    };
    // 路径故意让「低频命中」排前面：若仍按路径排序，低频的 a.pdf 会排第一
    const pHigh = mk('z-high.pdf', null);
    const pLow = mk('a-low.pdf', null);
    const write = (p, pages) => {
      const f = fulltext.fileFor(p);
      fs.writeFileSync(f, JSON.stringify({
        version: 1, path: p, size: 1, mtimeMs: 1, indexedAt: 1, numPages: pages.length, chars: 1,
        pages: pages.map((text, i) => ({ page: i + 1, text })),
      }));
    };
    write(pHigh, [
      'deep learning appears once here',
      'deep learning deep learning deep learning methods for text',
    ]);
    write(pLow, [
      'deep learning mentioned briefly once',
    ]);

    const r1 = fulltext.search('deep learning');
    check('全文检索命中三页', r1.results.length === 3, r1.results.length);
    check('排序按相关性（高频页第一）', r1.results[0].path === pHigh && r1.results[0].page === 2, r1.results.slice(0, 2).map((r) => r.path + ':' + r.page));
    check('低频文档不因路径靠前而排第一', r1.results[0].path !== pLow, r1.results.map((r) => r.path));
    check('多词命中 count 为总次数', r1.results[0].count === 6, r1.results[0].count);

    const r2 = fulltext.search('"deep learning methods"');
    check('引号短语只命中短语所在页', r2.results.length === 1 && r2.results[0].page === 2, r2.results);
    check('短语结果标记 phrase', r2.results[0].phrase === true);

    const r3 = fulltext.search('deep -methods');
    check('排除词把含 methods 的页滤掉', r3.results.length === 2 && r3.results.every((r) => r.path === pLow || r.page === 1), r3.results);

    const pFold = mk('f-fold.pdf', null);
    write(pFold, ['a nice cafe in paris']);
    const r4b = fulltext.search('café');
    check('变音折叠命中（café→cafe）', r4b.results.some((r) => r.path === pFold), r4b.results.map((r) => r.path));

    const r5 = fulltext.search('title:whatever');
    check('只有字段限定时全文索引返回空（条目级在 main 层过滤）', r5.results.length === 0, r5.results.length);

    // OR：只命中一个分支的页也要出来，评分只按实际命中的词算
    const r6 = fulltext.search('learning OR methods');
    check('全文 OR 命中并集', r6.results.length === 3, r6.results.length);
    const r7 = fulltext.search('(deep OR quantum) learning');
    check('全文括号分组', r7.results.length === 3, r7.results.length);
    const pOr = mk('g-or.pdf', null);
    write(pOr, ['quantum computing only']);
    const r8 = fulltext.search('learning OR quantum');
    check('OR 分支二单独命中', r8.results.some((r) => r.path === pOr), r8.results.map((r) => r.path));
    const r9 = fulltext.search('learning | quantum');
    check('| 在全文检索里也生效', r9.results.some((r) => r.path === pOr), r9.results.map((r) => r.path));
    const r10 = fulltext.search('(methods OR quantum) learning');
    check('全文括号组只保留同时满足的分支', r10.results.length === 1 && r10.results[0].page === 2, r10.results.map((r) => r.page + ':' + r.path));

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  // ---------- B. 探针：真实 app 端到端 ----------
  const { runProbe } = require('./probe-runner');
  const ROOT = path.join(__dirname, '..');
  const SAMPLE = path.join(ROOT, 'assets', 'sample.pdf');

  (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-search-'));
    const udd = path.join(tmp, 'ud');
    fs.mkdirSync(udd);
    // 两份同内容不同路径的 PDF：一个标题带 machine learning，一个不带
    const lib1 = path.join(tmp, 'ml-survey.pdf');
    const lib2 = path.join(tmp, 'other.pdf');
    fs.copyFileSync(SAMPLE, lib1);
    fs.copyFileSync(SAMPLE, lib2);
    try {
      const { fail: probeFail } = runProbe({
        probePath: path.join(__dirname, 'probe-search.js'),
        tmpDir: tmp,
        inject: {
          __PDF1__: lib1.replace(/\\/g, '/'),
          __PDF2__: lib2.replace(/\\/g, '/'),
        },
        env: {
          PDFREADER_DATA_DIR: tmp,
          PDFREADER_LIBRARY: path.join(tmp, 'library.json'),
          PDFREADER_NO_AUTO_INDEX: '1',
        },
        args: ['--user-data-dir=' + udd],
        label: 'search-probe',
        timeout: 240000,
      });
      if (probeFail) fail++;
      total++;
    } catch (e) {
      total++;
      fail++;
      console.error('  FAIL 探针执行异常', e && e.message ? e.message : e);
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }

    console.log('[search] ' + (fail ? 'FAIL (' + fail + '/' + total + ')' : 'PASS (' + total + ')'));
    process.exit(fail ? 2 : 0);
  })();
}

function boundaries() {
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  const { runProbe } = require('./probe-runner');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-search-boundary-'));
  try {
    const source = path.join(dir, 'fixture.pdf'); fs.copyFileSync(path.join(__dirname, '../assets/sample.pdf'), source);
    fs.mkdirSync(path.join(dir, 'ud/annotations'), { recursive: true }); fs.mkdirSync(path.join(dir, 'fulltext'));
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({ version: 8, items: [
      { key: 'a', title: 'Body document', attachment: { path: source }, notes: [{ id: 'n1', text: 'needle' }] },
      { key: 'n', title: 'Standalone', itemType: 'note', notes: [{ id: 'n2', text: 'uniquenote' }] },
      { key: 'm', title: 'Metadata only', itemType: 'journalArticle' },
      { key: 'missing', title: 'Missing file', attachment: { path: path.join(dir, 'missing.pdf') } },
    ] }));
    const hash = crypto.createHash('sha1').update(source).digest('hex');
    fs.writeFileSync(path.join(dir, 'fulltext', hash.slice(0, 24) + '.json'), JSON.stringify({ version: 1, path: source,
      pages: Array.from({ length: 121 }, (_, i) => ({ page: i + 1, text: 'needle '.repeat(20) + 'body' })), chars: 16000 }));
    fs.writeFileSync(path.join(dir, 'ud/annotations', hash.slice(0, 20) + '.json'), JSON.stringify({ path: source,
      pages: [{ page: 1, shapes: [{ id: 'a1', tool: 'text', text: 'needle annotation' }] }] }));
    const code = `(async()=>{const checks=[];const push=(n,v)=>checks.push([n,!!v]);
      const r=await pdfBridge.lib.searchFull('needle');
      push('bounded result count',r.results.length===120);
      for(const type of ['fulltext','note','annotation'])push('saturated search retains '+type,r.results.some(x=>x.type===type));
      push('merged relevance order',r.results.every((x,i)=>!i||r.results[i-1].score>=x.score));
      const note=await pdfBridge.lib.searchFull('title:Standalone uniquenote');
      push('field-limited standalone note found',note.results.some(x=>x.key==='n'&&x.type==='note'));
      push('metadata-only item is not missing',!document.querySelector('.lib-card[data-key="m"]').classList.contains('missing'));
      push('broken attachment remains marked missing',document.querySelector('.lib-card[data-key="missing"]').classList.contains('missing'));
      return {checks};})()`;
    // The document fixture exists, and the standalone note has no attachment.
    fs.writeFileSync(path.join(dir, 'probe.cjs'), 'module.exports=' + JSON.stringify(code));
    const r = runProbe({ probe: path.join(dir, 'probe.cjs'), env: { PDFREADER_LIBRARY: path.join(dir, 'library.json'), PDFREADER_DATA_DIR: dir, PDFREADER_NO_AUTO_INDEX: '1' }, args: ['--user-data-dir=' + path.join(dir, 'ud')], label: 'search-boundaries' });
    assert.equal(r.fail, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function highlight() {
  /*
   * 检索闭环回归（2026-10-22）：从文献库全文结果点进来，页面上自动高亮关键词并跳到首个命中。
   * 运行：node scripts/test-search-highlight.js
   */
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { runProbe } = require('./probe-runner');

  const ROOT = path.join(__dirname, '..');
  const SAMPLE = path.join(ROOT, 'assets', 'sample.pdf');

  let code = 0;
  (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-shl-'));
    const udd = path.join(tmp, 'ud');
    fs.mkdirSync(udd);
    try {
      const { fail } = runProbe({
        probePath: path.join(__dirname, 'probe-search-highlight.js'),
        tmpDir: tmp,
        inject: { __SAMPLE__: SAMPLE.replace(/\\/g, '/') },
        env: {
          PDFREADER_DATA_DIR: tmp,
          PDFREADER_LIBRARY: path.join(tmp, 'library.json'),
        },
        args: ['--user-data-dir=' + udd],
        label: 'search-highlight',
        timeout: 300000,
      });
      code = fail ? 2 : 0;
    } catch (e) {
      console.error('[search-highlight] ERROR', e && e.message ? e.message : e);
      code = 3;
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
    process.exit(code);
  })();
}

function paging() {
  /*
   * v33 搜索分页与结果类型计数回归：
   *  - 主进程：默认 120 条 + total/counts；offset/limit 翻页不丢不重；字段限定分支同样可翻页。
   *  - 界面：类型切换片（全部/正文/批注/笔记）、「展开更多」先放行已载入、再按 offset 续拉。
   * 夹具：150 页正文命中 + 1 条批注 + 1 条笔记（饱和），另造 130 条 title:zq 元数据条目。
   */
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  const { runProbe } = require('./probe-runner');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-search-paging-'));
  try {
    const source = path.join(dir, 'fixture.pdf');
    fs.copyFileSync(path.join(__dirname, '../assets/sample.pdf'), source);
    fs.mkdirSync(path.join(dir, 'ud/annotations'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fulltext'));
    const items = [
      { key: 'a', title: 'Body document', attachment: { path: source }, notes: [{ id: 'n1', text: 'needle note' }] },
      { key: 'z-missing', title: 'Missing file', attachment: { path: path.join(dir, 'missing.pdf') } },
      { key: 'standalone', title: 'Personal note', itemType: 'note', notes: [
        { id: 'first', text: 'first body' }, { id: 'second', text: 'unique standalone paragraph' },
      ] },
    ];
    // 字段限定分支的分页夹具：130 条只有元数据的条目
    for (let i = 0; i < 130; i++) items.push({ key: 'zq' + i, title: 'Zq paper ' + i, itemType: 'journalArticle' });
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({ version: 8, items }));

    const hash = crypto.createHash('sha1').update(source).digest('hex');
    fs.writeFileSync(path.join(dir, 'fulltext', hash.slice(0, 24) + '.json'), JSON.stringify({ version: 1, path: source,
      pages: Array.from({ length: 150 }, (_, i) => ({ page: i + 1, text: 'needle '.repeat(20) + 'body' })), chars: 20000 }));
    fs.writeFileSync(path.join(dir, 'ud/annotations', hash.slice(0, 20) + '.json'), JSON.stringify({ path: source,
      pages: [{ page: 1, shapes: [{ id: 'a1', tool: 'text', text: 'needle annotation' }] }] }));

    const code = `(async()=>{
      const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
      const checks=[];const push=(n,v,d)=>checks.push([n,!!v,d===undefined?'':String(d)]);
      const waitFor=async(fn,ms)=>{const t0=Date.now();while(Date.now()-t0<(ms||10000)){if(fn())return true;await sleep(60);}return !!fn();};
      // ---------- 主进程：分页语义 ----------
      const r1=await pdfBridge.lib.searchFull('needle');
      push('默认页仍是 120 条',r1.results.length===120,String(r1.results.length));
      push('total 覆盖全部命中',r1.total===152,String(r1.total));
      push('counts 按类型计数',(r1.counts.fulltext===150&&r1.counts.annotation===1&&r1.counts.note===1),JSON.stringify(r1.counts));
      for(const t of ['fulltext','note','annotation'])push('第一页保留 '+t,r1.results.some(x=>x.type===t));
      push('第一页相关性单调',r1.results.every((x,i)=>!i||r1.results[i-1].score>=x.score));
      const r2=await pdfBridge.lib.searchFull('needle',{offset:120});
      push('第二页返回余量',r2.results.length===32,String(r2.results.length));
      const idOf=(r)=>r.type+':'+r.page+':'+(r.noteId||String(r.snippet||'').slice(0,16));
      const ids=new Set([...r1.results,...r2.results].map(idOf));
      push('两页合并不丢不重',ids.size===152,String(ids.size));
      const r3=await pdfBridge.lib.searchFull('needle',{offset:9999});
      push('offset 超界返回空',r3.results.length===0,String(r3.results.length));
      const r4=await pdfBridge.lib.searchFull('needle',{limit:10});
      push('limit 收窄本页',r4.results.length===10&&r4.total===152,r4.results.length+'/'+r4.total);
      // ---------- 主进程：字段限定分支（title:）的分页 ----------
      const f1=await pdfBridge.lib.searchFull('title:zq');
      push('字段限定默认 120 条',f1.results.length===120,String(f1.results.length));
      push('字段限定 total=130',f1.total===130&&f1.counts.item===130,f1.total+'/'+(f1.counts.item||0));
      const f2=await pdfBridge.lib.searchFull('title:zq',{offset:120});
      push('字段限定第二页 10 条',f2.results.length===10,String(f2.results.length));
      // ---------- 界面：类型切换 + 展开更多 ----------
      const libReady=await waitFor(()=>window.LibraryUI&&LibraryUI.isOpen(),10000);
      push('文献库已展开',libReady);
      if(!libReady)return {checks};
      const box=document.getElementById('lib-search');
      box.value='needle';
      box.dispatchEvent(new Event('input',{bubbles:true}));
      const shown=await waitFor(()=>document.querySelectorAll('#lib-ft .lib-ft-row').length>0,10000);
      push('搜索结果面板出现',shown);
      if(!shown)return {checks};
      const rows=()=>document.querySelectorAll('#lib-ft .lib-ft-row');
      const chips=()=>document.querySelectorAll('#lib-ft .lib-ft-chip');
      push('首屏只显示 20 条',rows().length===20,String(rows().length));
      push('类型切换片=全部/正文/批注/笔记',chips().length===4,Array.from(chips()).map(c=>c.textContent).join('|'));
      const more=document.querySelector('#lib-ft [data-ft-more]');
      push('展开更多可见且标注总数',!!more&&more.textContent.includes('152'),more&&more.textContent);
      document.querySelector('#lib-ft [data-ft-type="fulltext"]').click();
      push('切到正文后行都是全文',rows().length===20&&Array.from(rows()).every(x=>x.querySelector('.lib-ft-type.fulltext')),String(rows().length));
      // 面板 innerHTML 每次重渲染都会重建，必须重新查询按钮，不能复用旧引用
      document.querySelector('#lib-ft [data-ft-more]').click();
      await sleep(120);
      push('展开更多放行到 40 条',rows().length===40,String(rows().length));
      document.querySelector('#lib-ft [data-ft-type="annotation"]').click();
      await sleep(60);
      push('切到批注只剩 1 条',rows().length===1&&!!rows()[0].querySelector('.lib-ft-type.annotation'),String(rows().length));
      document.querySelector('#lib-ft [data-ft-type="all"]').click();
      await sleep(60);
      push('切回全部恢复列表',rows().length===40,String(rows().length));
      document.querySelector('#lib-ft [data-ft-type="note"]').click();
      document.querySelector('#lib-ft [data-ft-note="n1"]')?.click();
      push('点笔记命中选中对应笔记', document.activeElement?.closest('[data-note-id]')?.dataset.noteId === 'n1');
      box.value='title:zq';box.dispatchEvent(new Event('input',{bubbles:true}));
      push('更换查询立即移除旧结果', rows().length===0);
      await waitFor(()=>!!document.querySelector('#lib-ft [data-ft-kind="item"]'), 10000);
      const before = App.tabs.length;
      document.querySelector('#lib-ft [data-ft-kind="item"]')?.click();
      push('点击无附件的条目命中打开详情', document.getElementById('ld-title').value.startsWith('Zq paper ') && App.tabs.length===before);
      document.querySelector('[data-scope="trash"]').click();
      box.value='unique standalone';box.dispatchEvent(new Event('input',{bubbles:true}));
      await sleep(500);
      document.querySelector('[data-scope="all"]').click();
      const foundNote=await waitFor(()=>!!document.querySelector('#lib-ft [data-ft-note="second"]'), 10000);
      push('退出回收站后执行当前查询', foundNote);
      document.querySelector('#lib-ft [data-ft-note="second"]')?.click();
      push('独立笔记命中打开对应正文', !document.getElementById('note-view').hidden &&
        document.getElementById('nv-md').value==='unique standalone paragraph');
      document.getElementById('nv-back').click();
      await waitFor(()=>document.getElementById('note-view').hidden, 5000);
      box.value='';box.dispatchEvent(new Event('input',{bubbles:true}));
      await sleep(500);
      push('清空搜索收起面板',document.getElementById('lib-ft').hidden===true);
      return {checks};})()`;
    fs.writeFileSync(path.join(dir, 'probe.cjs'), 'module.exports=' + JSON.stringify(code));
    const r = runProbe({
      probe: path.join(dir, 'probe.cjs'),
      env: { PDFREADER_LIBRARY: path.join(dir, 'library.json'), PDFREADER_DATA_DIR: dir, PDFREADER_NO_AUTO_INDEX: '1' },
      args: ['--user-data-dir=' + path.join(dir, 'ud')],
      label: 'search-paging',
    });
    assert.equal(r.fail, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function restart() {
  /*
   * 数据目录切换 × 增量索引队列（第四轮审核 R4-05）。
   *
   * 旧行为：restart() 换目录和 worker，但 stop() 不清 queue、也不取消 500 ms 防抖计时器。
   * 重启前排队的旧路径会在计时器触发后交给新 worker，写进新目录的索引——新库里混进旧库
   * 的文件路径与正文。
   *
   * 纯 Node 跑（worker_threads 在 Node 里也能加载 src/search-worker.js），不启 Electron：
   *   1. A 目录排队 → 不等防抖，立刻 restart(B)；
   *   2. B 的索引必须是空的，且原防抖窗口过去之后仍然为空（旧计时器不能诈尸）；
   *   3. 旧批次不能往 B 广播 change 事件；
   *   4. 换到 B 之后新排的任务照常工作（不能因为清理队列把新任务也丢了）。
   *
   * 运行：node scripts/test-search-restart.js
   */
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  const svc = require('../src/search-service.js');

  let pass = 0, fail = 0;
  function ok(name, cond, detail) {
    if (cond) { pass++; console.log('  ok   ' + name); return; }
    fail++;
    console.log('  FAIL ' + name + (detail === undefined ? '' : '  <- ' + detail));
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function write(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, 'utf8'); }

  // 索引目录里有没有指向某个路径的条目（旧任务混进新库时会留下这种文件）
  function indexPaths(dir) {
    const d = path.join(dir, 'fulltext');
    const out = [];
    let files = [];
    try { files = fs.readdirSync(d).filter((f) => /\.json$/.test(f)); } catch (_) { return out; }
    for (const f of files) {
      try { out.push(String(JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')).path || '')); } catch (_) {}
    }
    return out;
  }

  function waitIdle(ms) {
    return new Promise((res) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; clearTimeout(t); svc.off('idle', onIdle); res(v); };
      const onIdle = (info) => finish(info);
      const t = setTimeout(() => finish(null), ms);
      svc.on('idle', onIdle);
    });
  }

  async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-restart-'));
    const A = path.join(root, 'A');
    const B = path.join(root, 'B');
    fs.mkdirSync(A, { recursive: true });
    fs.mkdirSync(B, { recursive: true });
    const changes = [];
    const onChange = (c) => changes.push(c);
    svc.on('change', onChange);
    try {
      const mode = svc.start(A);
      ok('索引服务以 worker 模式启动', mode === 'worker', mode);

      const oldTxt = path.join(A, 'old.txt');
      write(oldTxt, 'stale needlestale content from the old data directory\n');
      svc.scheduleIndex(oldTxt);
      ok('排队后 pendingCount 为 1', svc.pendingCount() === 1, String(svc.pendingCount()));

      // 不等防抖，立刻切到 B（等价于用户在设置里改了数据目录）
      svc.restart(B);
      ok('重启后队列被清空', svc.pendingCount() === 0, String(svc.pendingCount()));

      // 原防抖是 500 ms；等过窗口，确认旧计时器没有把任务交给新 worker
      await sleep(900);
      const stB = await svc.stats();
      ok('B 的索引仍然为空', stB.indexed === 0, JSON.stringify({ indexed: stB.indexed, dir: stB.dir }));
      const stale = indexPaths(B).filter((p) => p && path.resolve(p) === path.resolve(oldTxt));
      ok('B 下没有指向 A 文件的索引条目', stale.length === 0, JSON.stringify(indexPaths(B)));
      ok('旧批次没有向界面广播 change', changes.length === 0, JSON.stringify(changes).slice(0, 200));

      // 换目录之后新的任务必须照常工作
      const newTxt = path.join(B, 'fresh.txt');
      write(newTxt, 'freshneedle content lives in the new data directory\n');
      const idleP = waitIdle(15000);
      svc.scheduleIndex(newTxt);
      await idleP;
      const stB2 = await svc.stats();
      ok('B 里建好了新文件的索引', stB2.indexed === 1, JSON.stringify({ indexed: stB2.indexed }));
      const pathsB = indexPaths(B).map((p) => path.resolve(p));
      ok('B 的索引只指向 B 的文件', pathsB.length === 1 && pathsB[0] === path.resolve(newTxt), JSON.stringify(pathsB));
      const hits = await svc.search('freshneedle');
      ok('B 里能搜到新内容', !!(hits && hits.ok && (hits.results || []).some((r) => String(r.path) === newTxt)),
        JSON.stringify((hits && hits.results) || []).slice(0, 200));
      ok('这期间有且只有新文件的 change 广播', changes.length >= 1 && changes.every((c) => path.resolve(c.path) === path.resolve(newTxt)),
        JSON.stringify(changes).slice(0, 240));

      changes.length = 0;
      svc.scheduleIndex(oldTxt);
      ok('清空前还有待建任务', svc.pendingCount() === 1);
      await svc.clear();
      await sleep(900);
      ok('清空后旧队列不会重建索引', (await svc.stats()).indexed === 0 && changes.length === 0);
      const idleAfterClear = waitIdle(15000);
      svc.scheduleIndex(newTxt);
      await idleAfterClear;
      ok('清空后新任务仍能写入索引', (await svc.stats()).indexed === 1);
    } finally {
      svc.off('change', onChange);
      svc.stop();
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    }
    console.log('test-search-restart: ' + pass + ' passed, ' + fail + ' failed');
    if (fail) process.exit(1);
  }

  main().catch((err) => {
    console.log('  FAIL 脚本异常 :: ' + (err && err.stack ? err.stack : err));
    try { svc.stop(); } catch (_) {}
    process.exit(1);
  });
}

function worker() {
  /*
   * 全文索引服务回归（2026-10-29）
   *
   * 验证四件事：
   *   1. 检索与索引真的跑在 worker 线程里（不是悄悄退化成进程内）；
   *   2. 迁移前后的行为一致：同一份索引，worker 模式与 PDFREADER_SEARCH_INLINE=1（旧行为）
   *      的两条路给出相同的命中页码；
   *   3. 增量索引：导入 PDF 后不点「重建索引」也能搜到，而且主进程会广播 ft-index-changed；
   *   4. 建索引期间主进程仍然及时回 IPC（这正是把检索搬出主进程的目的）。
   * 运行：node scripts/test-search-worker.js
   */
  const assert = require('assert');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { PDFDocument, StandardFonts } = require('pdf-lib');
  const { runProbe } = require('./probe-runner');

  const ROOT = path.join(__dirname, '..');

  async function makePdf(file, pages, title, lines) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= pages; i++) {
      const page = doc.addPage([595, 842]);
      page.drawText(title + ' page ' + i, { x: 60, y: 780, size: 15, font });
      // 只在第 2 页写正文：命中页码固定，两条实现可以直接比对
      if (i === 2) (lines || []).forEach((ln, idx) => {
        page.drawText(ln, { x: 60, y: 740 - idx * 20, size: 11, font });
      });
    }
    fs.writeFileSync(file, await doc.save());
    return file;
  }

  // 直接往索引目录里灌一堆索引文件：不生成 PDF，几秒钟就能造出「大库检索」的负载，
  // 用来验证「查询期间主进程还回不回 IPC」。
  function seedIndex(dataDir, count) {
    const crypto = require('crypto');
    const dir = path.join(dataDir, 'fulltext');
    fs.mkdirSync(dir, { recursive: true });
    const filler = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor ';
    for (let i = 0; i < count; i++) {
      const pages = [];
      for (let pg = 1; pg <= 25; pg++) {
        pages.push({ page: pg, text: 'needle document ' + i + ' page ' + pg + ' ' + filler.repeat(9) });
      }
      const fakePath = 'D:////fake////doc-' + i + '.pdf';
      const h = crypto.createHash('sha1').update(path.resolve(fakePath)).digest('hex').slice(0, 24);
      fs.writeFileSync(path.join(dir, h + '.json'), JSON.stringify({
        version: 1, path: path.resolve(fakePath), size: 1000 + i, mtimeMs: 1,
        indexedAt: Date.now(), numPages: 25, pages, chars: pages.reduce((a, b) => a + b.text.length, 0),
      }));
    }
    return count;
  }

  function library(pdfA, pdfB) {
    return {
      version: 8,
      items: [
        {
          key: 'k1', itemType: 'journalArticle', title: 'Alpha 文献', year: '2024',
          creators: [{ firstName: 'Jane', lastName: 'Smith', creatorType: 'author' }],
          attachment: { path: pdfA, name: path.basename(pdfA) },
        },
        {
          key: 'k2', itemType: 'journalArticle', title: 'Beta 文献', year: '2023',
          creators: [{ firstName: 'Wei', lastName: 'Zhang', creatorType: 'author' }],
          attachment: { path: pdfB, name: path.basename(pdfB) },
        },
      ],
    };
  }

  // 探针对比用：worker 模式下 zebra 命中的页码，inline 模式必须完全一致
  const PROBE_COMMON = `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const checks = [];
    const push = (n, ok, d) => checks.push([n, !!ok, d === undefined ? '' : String(d)]);
    const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 10000)) { if (await fn()) return true; await sleep(70); } return !!(await fn()); };
  `;

  function probeBody(mode) {
    return PROBE_COMMON + `
    const st = await pdfBridge.lib.ftStatus();
    push('索引状态可用', !!st && typeof st.indexed === 'number', JSON.stringify({ worker: st.worker, indexed: st.indexed, total: st.totalItems, pending: st.pending }));
    push('索引跑在预期的执行位置（${mode}）', st.worker === ${JSON.stringify(mode)}, st.worker);

    const idx = await pdfBridge.lib.indexAll(true);
    push('重建索引完成', !!idx && idx.ok && idx.done >= 2, JSON.stringify({ total: idx.total, done: idx.done, failed: idx.failed }).slice(0, 140));

    const r1 = await pdfBridge.lib.searchFull('zebra', { limit: 40 });
    const hits = (r1 && r1.results) || [];
    const ft = hits.filter((x) => x.type === 'fulltext');
    push('搜到全文命中', ft.length >= 1, JSON.stringify(ft.slice(0, 2).map((x) => (x.key || '') + ':' + x.page)));
    push('命中页码可复现（两条实现一致的前提）', ft.length === 2 && ft.every((x) => x.page === 2), JSON.stringify(ft.map((x) => ({ key: x.key, page: x.page }))));
    return { checks, pages: ft.map((x) => x.key + ':' + x.page).sort() };
  })()`;
  }

  let code = 0;
  (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfreader-ftworker-'));
    try {
      const pdfA = await makePdf(path.join(tmp, 'alpha.pdf'), 4, 'ALPHA', ['The quick zebra jumps over the lazy dog.']);
      const pdfB = await makePdf(path.join(tmp, 'beta.pdf'), 3, 'BETA', ['Nothing to see here except the zebra crossing.']);
      const inbox = path.join(tmp, 'inbox');
      fs.mkdirSync(inbox);
      const libFile = path.join(tmp, 'library.json');
      fs.writeFileSync(libFile, JSON.stringify(library(pdfA, pdfB)));

      // ---- 第一趟：worker 模式 ----
      const runOne = (mode, extraEnv) => {
        const dataDir = path.join(tmp, 'data-' + mode);
        fs.mkdirSync(dataDir);
        const ud = path.join(tmp, 'ud-' + mode);
        fs.mkdirSync(ud);
        const probeFile = path.join(tmp, 'probe-' + mode + '.cjs');
        fs.writeFileSync(probeFile, 'module.exports=' + JSON.stringify(probeBody(mode)));
        return runProbe({
          probe: probeFile,
          env: Object.assign({
            PDFREADER_LIBRARY: libFile,
            PDFREADER_DATA_DIR: dataDir,
            PDFREADER_NO_AUTO_INDEX: '1',
          }, extraEnv || {}),
          args: ['--user-data-dir=' + ud],
          label: 'ft-' + mode,
          timeout: 300000,
        });
      };

      const r1 = runOne('worker');
      assert.equal(r1.fail, 0);
      const pagesWorker = (r1.res && r1.res.pages) || [];

      const r2 = runOne('inline', { PDFREADER_SEARCH_INLINE: '1' });
      assert.equal(r2.fail, 0);
      const pagesInline = (r2.res && r2.res.pages) || [];
      assert.deepEqual(pagesInline, pagesWorker);
      console.log('  ok   worker 与进程内两条路的命中完全一致（' + pagesWorker.join(', ') + '）');

      // ---- 第二趟：增量索引 + 响应性（worker 模式）----
      const dataDir = path.join(tmp, 'data-inc');
      fs.mkdirSync(dataDir);
      const ud = path.join(tmp, 'ud-inc');
      fs.mkdirSync(ud);
      const freshPdf = await makePdf(path.join(inbox, 'fresh.pdf'), 2, 'FRESH', ['A kiwifruit appears only here.']);
      const bigPdf = await makePdf(path.join(tmp, 'big.pdf'), 160, 'BIG', ['Padding text for indexing cost measurement.']);
      // 把大文件挂进库，重建索引时一起算，用来观察「建索引期间主进程还活不活」
      const lib2 = library(pdfA, pdfB);
      lib2.items.push({
        key: 'k3', itemType: 'journalArticle', title: 'Big 文献', year: '2022',
        creators: [{ firstName: 'Bo', lastName: 'Li', creatorType: 'author' }],
        attachment: { path: bigPdf, name: 'big.pdf' },
      });
      fs.writeFileSync(libFile, JSON.stringify(lib2));

      const probe2 = PROBE_COMMON + `
      const st = await pdfBridge.lib.ftStatus();
      push('初始索引为空', st.indexedItems === 0, JSON.stringify({ indexed: st.indexedItems, total: st.totalItems }));

      // 1) 导入一个 PDF：不点「重建索引」，只等广播
      const events = [];
      if (pdfBridge.lib.onFtIndexChanged) pdfBridge.lib.onFtIndexChanged((info) => events.push(info));
      const added = await pdfBridge.lib.addPdf(${JSON.stringify(freshPdf)}, { dedupe: true, skipIdentify: true });
      push('导入成功', !!added && added.ok, JSON.stringify({ ok: added && added.ok, err: added && added.error }).slice(0, 140));
      const broadcast = await waitFor(() => events.some((e) => String(e.path || '').includes('fresh.pdf')), 25000);
      push('导入后主进程广播了索引变更', broadcast, JSON.stringify(events.slice(0, 3)));

      const found = await waitFor(async () => {
        const r = await pdfBridge.lib.searchFull('kiwifruit', { limit: 20 });
        return ((r && r.results) || []).some((x) => x.type === 'fulltext');
      }, 25000);
      push('新导入的文档不用手动重建就能搜到', found);
      const rk = await pdfBridge.lib.searchFull('kiwifruit', { limit: 20 });
      const hit = ((rk && rk.results) || []).find((x) => x.type === 'fulltext');
      push('命中落在新条目上', !!hit && hit.key !== 'k1' && hit.key !== 'k2' && hit.key !== 'k3', hit && (hit.key + '@' + hit.page));

      // 2) 建索引期间主进程要能及时回 IPC
      const job = pdfBridge.lib.indexAll(true);
      const lat = [];
      for (let i = 0; i < 14; i++) {
        const t0 = Date.now();
        await pdfBridge.lib.summary();
        lat.push(Date.now() - t0);
        await sleep(55);
      }
      const done = await job;
      const maxLat = Math.max.apply(null, lat);
      const avgLat = Math.round(lat.reduce((a, b) => a + b, 0) / lat.length);
      push('重建索引期间主进程仍及时回 IPC（最大 ' + maxLat + 'ms / 平均 ' + avgLat + 'ms）', maxLat < 1200, JSON.stringify({ maxLat, avgLat, calls: lat.length }));
      push('重建索引确实跑完了', !!done && done.ok && done.done >= 3, JSON.stringify({ total: done.total, done: done.done, failed: done.failed }).slice(0, 140));

      // 3) 清空索引后搜索不再命中，状态归零
      const cleared = await pdfBridge.lib.ftClear();
      push('清空索引', !!cleared && cleared.ok, cleared && cleared.removed);
      const rEmpty = await pdfBridge.lib.searchFull('kiwifruit', { limit: 20 });
      push('清空后全文不再命中', !((rEmpty && rEmpty.results) || []).some((x) => x.type === 'fulltext'));
      const stEmpty = await pdfBridge.lib.ftStatus();
      push('清空后状态归零', stEmpty.indexed === 0, JSON.stringify({ indexed: stEmpty.indexed, pending: stEmpty.pending }));

      return { checks };
      })()`;

      const probeFile2 = path.join(tmp, 'probe-inc.cjs');
      fs.writeFileSync(probeFile2, 'module.exports=' + JSON.stringify(probe2));
      const r3 = runProbe({
        probe: probeFile2,
        env: { PDFREADER_LIBRARY: libFile, PDFREADER_DATA_DIR: dataDir, PDFREADER_NO_AUTO_INDEX: '1' },
        args: ['--user-data-dir=' + ud],
        label: 'ft-incremental',
        timeout: 300000,
      });
      assert.equal(r3.fail, 0);

      if (!process.argv.includes("--extended")) { process.exitCode = 0; return; }

      // ---- 第三趟：大索引下的查询响应性（worker / inline 各测一次，做对照）----
      const seeded = 400;
      const latOf = (mode, extraEnv) => {
        const dataDir = path.join(tmp, 'data-big-' + mode);
        fs.mkdirSync(dataDir);
        seedIndex(dataDir, seeded);
        const ud = path.join(tmp, 'ud-big-' + mode);
        fs.mkdirSync(ud);
        const probe = PROBE_COMMON + `
        const st = await pdfBridge.lib.ftStatus();
        push('大索引已就位', st.indexed >= ${seeded - 5}, JSON.stringify({ indexed: st.indexed, worker: st.worker }));

        // 先热一遍（第一次要读盘解析 JSON），测的是「稳定状态下的查询成本」
        const warm = Date.now();
        await pdfBridge.lib.searchFull('needle', { limit: 20 });
        const warmMs = Date.now() - warm;

        // 关键：查询在跑的同时，主进程必须还能及时回别的 IPC
        const searching = pdfBridge.lib.searchFull('needle', { limit: 20 });
        const lat = [];
        for (let i = 0; i < 8; i++) {
          const t0 = Date.now();
          await pdfBridge.lib.summary();
          lat.push(Date.now() - t0);
          await sleep(30);
        }
        const r = await searching;
        const maxLat = Math.max.apply(null, lat);
        const avgLat = Math.round(lat.reduce((a, b) => a + b, 0) / lat.length);
        push('查询本身返回正常', !!r && r.ok !== false, JSON.stringify({ total: r && r.total }).slice(0, 120));
        // 只有 worker 模式是门槛；进程内模式是「改造前」的对照，只记录数字不判失败
        push('查询期间主进程仍及时回 IPC（最大 ' + maxLat + 'ms / 平均 ' + avgLat + 'ms）',
          ${JSON.stringify(mode)} === 'inline' ? true : maxLat < 400,
          JSON.stringify({ maxLat, avgLat, warmMs, mode: ${JSON.stringify(mode)} }));
        return { checks, maxLat, avgLat, warmMs };
        })()`;
        const pf = path.join(tmp, 'probe-big-' + mode + '.cjs');
        fs.writeFileSync(pf, 'module.exports=' + JSON.stringify(probe));
        return runProbe({
          probe: pf,
          env: Object.assign({
            PDFREADER_LIBRARY: libFile,
            PDFREADER_DATA_DIR: dataDir,
            PDFREADER_NO_AUTO_INDEX: '1',
          }, extraEnv || {}),
          args: ['--user-data-dir=' + ud],
          label: 'ft-big-' + mode,
          timeout: 300000,
        });
      };
      const rb1 = latOf('worker');
      assert.equal(rb1.fail, 0);
      const rb2 = latOf('inline', { PDFREADER_SEARCH_INLINE: '1' });
      // inline 只用来做对照，不作为门槛：它本来就会卡，这里只要不是崩掉
      const w = (rb1.res && rb1.res.maxLat) || 0;
      const i2 = (rb2.res && rb2.res.maxLat) || 0;
      console.log('  info 400 份索引下，查询期间 IPC 最大往返：worker ' + w + 'ms / 进程内 ' + i2 + 'ms');
      code = 0;
    } catch (e) {
      console.error('[ft-worker] ERROR', e && e.message ? e.message : e);
      code = 3;
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
    process.exit(code);
  })();
}

function indexEvents() {
  /*
   * 持续修复复查 I03 的回归：全文索引完成后，当前搜索结果要自动刷新。
   *
   * 根因：preload 把 onFtIndexChanged / onFtIndexIdle 挂在 pdfBridge.lib 下，
   * library-ui.js 却判断 window.pdfBridge.onFtIndexChanged —— 永远为假，整段监听
   * 从未注册。索引建完后「索引中」状态不更新，搜索时还没入索引的文档也不会补上。
   *
   * 本测试直接发送主进程会发的真实事件，验证「事件 → 界面 → 重新检索」这条链路：
   *   · change 只更新状态，不触发检索（密集广播要合并）；
   *   · idle 触发一次当前查询的重新检索；
   *   · 面板关着时 idle 不白跑；
   *   · 重新打开后 idle 仍能刷新。
   *
   * 运行：node scripts/test-ft-index-events.js
   */
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');

  const ROOT = path.join(__dirname, '..');
  const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-ft-events-'));

  let fail = 0;
  let total = 0;
  function check(name, ok, detail) {
    total++;
    if (!ok) { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '  <- ' + JSON.stringify(detail) : '')); }
    else console.log('  ok   ' + name);
  }
  function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } }
  function cleanEnv() {
    const e = Object.assign({}, process.env);
    delete e.ELECTRON_RUN_AS_NODE;
    delete e.NODE_OPTIONS;
    return e;
  }

  const HARNESS = `'use strict';
  const fs = require('fs');
  const path = require('path');
  const { app, BrowserWindow, ipcMain } = require('electron');
  const ROOT = __ROOT__, CFG = __CFG__;
  const realWrite = fs.writeFileSync;
  const realHandle = ipcMain.handle;
  let searchCalls = 0;

  // 统计真实检索 IPC：验证事件到底有没有把查询重跑一遍
  ipcMain.handle = function (channel, fn) {
    return realHandle.call(this, channel, async (e, info) => {
      if (channel === 'lib-search-full') searchCalls++;
      return fn(e, info);
    });
  };

  process.env.PDFREADER_TEST = '1';
  process.env.PDFREADER_HIDDEN = '1';
  process.env.PDFREADER_NO_AUTO_INDEX = '1';
  process.env.PDFREADER_LIBRARY = CFG.libFile;
  process.env.PDFREADER_DATA_DIR = CFG.data;
  app.setPath('userData', CFG.ud);
  require(path.join(ROOT, 'src/main.js'));

  let win = null;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const run = (fn, arg) => win.webContents.executeJavaScript('(' + fn.toString() + ')(' + JSON.stringify(arg) + ')', true);
  async function until(fn, label) {
    for (let i = 0; i < 200; i++) { const r = await fn(); if (r) return r; await pause(40); }
    throw new Error('wait timeout: ' + (label || ''));
  }

  app.whenReady().then(async () => {
    await pause(250);
    win = BrowserWindow.getAllWindows()[0];
    if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));
    win.webContents.setBackgroundThrottling(false);
    await pause(400);
    const R = {};
    try {
      R.api = await run(() => ({
        rootChanged: typeof pdfBridge.onFtIndexChanged,
        rootIdle: typeof pdfBridge.onFtIndexIdle,
        nestedChanged: typeof (pdfBridge.lib && pdfBridge.lib.onFtIndexChanged),
        nestedIdle: typeof (pdfBridge.lib && pdfBridge.lib.onFtIndexIdle),
      }));
      await run(() => {
        LibraryUI.show();
        const q = document.getElementById('lib-search');
        q.value = 'probe-before-index';
        q.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await until(() => searchCalls > 0, 'first search');
      await pause(900);
      R.before = searchCalls;

      // 密集 change：只更新「索引中 +N」，不触发检索
      for (let i = 0; i < 5; i++) win.webContents.send('ft-index-changed', { pending: 5 - i });
      await pause(1300);
      R.afterChanges = searchCalls;

      // idle：整批建完，重跑当前查询
      win.webContents.send('ft-index-idle', { pending: 0 });
      await pause(1600);
      R.afterIdle = searchCalls;

      // 面板关着：不白跑
      await run(() => { LibraryUI.hide(); return true; });
      win.webContents.send('ft-index-idle', { pending: 0 });
      await pause(1300);
      R.afterHidden = searchCalls;

      // 重新打开：idle 仍能刷新
      await run(() => { LibraryUI.show(); return true; });
      await pause(600);
      R.afterShow = searchCalls;
      win.webContents.send('ft-index-idle', { pending: 0 });
      await pause(1600);
      R.afterShownIdle = searchCalls;
    } catch (err) {
      R.error = String((err && err.stack) || err);
    }
    realWrite(CFG.out, JSON.stringify(R));
    app.exit(0);
  }).catch((err) => {
    try { realWrite(CFG.out, JSON.stringify({ fatal: String((err && err.stack) || err) })); } catch (_) {}
    app.exit(1);
  });
  setTimeout(() => { try { realWrite(CFG.out, JSON.stringify({ timeout: true })); } catch (_) {} app.exit(3); }, 60000);
  `;

  function main() {
    const dir = path.join(tmp, 'run');
    const ud = path.join(dir, 'ud');
    fs.mkdirSync(ud, { recursive: true });
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({
      version: 8, collections: [], searches: [], tagColors: {}, feeds: [], noteAliases: {},
      annoTags: {}, annoMeta: {}, items: [],
    }));
    const cfg = {
      dir, ud,
      libFile: path.join(dir, 'library.json'),
      data: path.join(dir, 'data'),
      out: path.join(dir, 'out.json'),
    };
    const hf = path.join(dir, 'harness.cjs');
    fs.writeFileSync(hf, HARNESS.split('__ROOT__').join(JSON.stringify(ROOT)).split('__CFG__').join(JSON.stringify(cfg)));
    const r = spawnSync(ELECTRON, [hf, '--no-sandbox', '--disable-gpu', '--disable-background-timer-throttling'], {
      cwd: ROOT, env: cleanEnv(), encoding: 'utf8', timeout: 90000, windowsHide: true,
    });
    fs.writeFileSync(path.join(dir, 'log.txt'), String((r && r.stdout) || '') + String((r && r.stderr) || ''));
    const R = readJson(cfg.out) || {};

    check('I03 场景执行无脚本错误', !R.error && !R.fatal && !R.timeout, R.error || R.fatal || R.timeout);
    check('I03 两个索引事件都挂在 lib 下', R.api && R.api.nestedChanged === 'function' && R.api.nestedIdle === 'function', R.api);
    check('I03 密集 change 不逐条重跑检索', R.afterChanges === R.before, { before: R.before, afterChanges: R.afterChanges });
    check('I03 idle 后当前查询自动重跑', R.afterIdle > R.afterChanges, { afterChanges: R.afterChanges, afterIdle: R.afterIdle });
    check('I03 面板关着时 idle 不白跑', R.afterHidden === R.afterIdle, { afterIdle: R.afterIdle, afterHidden: R.afterHidden });
    check('I03 重开面板后 idle 仍能刷新', R.afterShownIdle > R.afterShow, { afterShow: R.afterShow, afterShownIdle: R.afterShownIdle });

    console.log('[ft-index-events] ' + (fail ? 'FAIL ' : 'PASS ') + '(' + total + ')');
    if (!fail && tmp.startsWith(path.join(os.tmpdir(), 'trove-ft-events-'))) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
    process.exitCode = fail ? 1 : 0;
  }

  main();
}

runSuite(__filename, {
  "fulltext": fulltext,
  "reader-search": readerSearch,
  "boundaries": boundaries,
  "highlight": highlight,
  "paging": paging,
  "restart": restart,
  "worker": worker,
  "index-events": indexEvents,
});
