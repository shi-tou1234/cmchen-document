'use strict';

const { spawnSync } = require('node:child_process');

module.exports = function runSuite(file, cases) {
  const [selected, ...flags] = process.argv.slice(2);
  if (selected && !selected.startsWith('--')) {
    if (!Object.hasOwn(cases, selected)) {
      console.error('未知用例 ' + selected + '。可选用例：' + Object.keys(cases).join(', '));
      process.exitCode = 2;
      return;
    }
    cases[selected]();
    return;
  }
  for (const name of Object.keys(cases)) {
    console.log('\n' + name);
    const result = spawnSync(process.execPath, [file, name, ...(selected ? [selected, ...flags] : [])], {
      stdio: 'inherit',
    });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) process.exitCode = 1;
  }
};
