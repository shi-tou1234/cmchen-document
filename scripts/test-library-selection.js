'use strict';
/*
 * 文献库多选、删除与设置字号的隔离回归。
 * 运行：node scripts/test-library-selection.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runProbe } = require('./probe-runner');

let code = 0;
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-selection-'));
  const ud = path.join(dir, 'ud');
  fs.mkdirSync(ud);
  try {
    const item = (key, title, colls) => ({
      key, itemType: 'journalArticle', title, creators: [], year: '2024',
      publication: '', tags: [], collectionIds: colls, attachment: null, page: 0,
      created: 1, updated: 1,
    });
    fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({
      version: 8,
      collections: [],
      searches: [],
      tagColors: {},
      annoMeta: {},
      items: Array.from({length: 300}, (_, i) => item('k'+i, 'Paper '+i, [])),
    }, null, 2));

    const { fail } = runProbe({
      probePath: path.join(__dirname, 'probe-library-selection.js'),
      tmpDir: dir,
      env: {
        PDFREADER_DATA_DIR: dir,
        PDFREADER_LIBRARY: path.join(dir, 'library.json'),
        PDFREADER_NO_AUTO_INDEX: '1',
      },
      args: ['--user-data-dir=' + ud],
      label: 'library-selection',
      timeout: 180000,
    });
    code = fail ? 2 : 0;
  } catch (e) {
    console.error('[library-selection] ERROR', e && e.message ? e.message : e);
    code = 3;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(code);
})();
