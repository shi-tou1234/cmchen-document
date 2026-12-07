'use strict';

const fs = require('node:fs/promises');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');

const release = 'v4.0.33';
const project = 'https://github.com/xxnuo/MTranServer';
const target = path.resolve(__dirname, '../build/translation-payload/mtran');
const sha256 = '70999a5842984247aeacbd381bc1df26737a129e1a6683be3572bd0cc1b5a798';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error('HTTP ' + response.status + ' · ' + url);
  return Buffer.from(await response.arrayBuffer());
}

async function stage() {
  await fs.mkdir(target, { recursive: true });
  if (process.platform !== 'win32' || process.arch !== 'x64') return;
  const executable = path.join(target, 'mtranserver.exe');
  const cached = await fs.readFile(executable).catch(() => null);
  if (!cached || digest(cached) !== sha256) {
    const bytes = await download(project + '/releases/download/' + release + '/mtranserver-4.0.33-windows-amd64.exe');
    if (digest(bytes) !== sha256) throw new Error('MTranServer 校验值不匹配');
    await fs.writeFile(executable, bytes);
  }
  const models = path.join(target, 'models');
  const config = path.join(target, 'download-config');
  const records = path.join(config, 'records.json');
  const files = ['lex.50.50.enzh.s2t.bin', 'model.enzh.intgemm.alphas.bin', 'srcvocab.enzh.spm', 'trgvocab.enzh.spm'];
  const complete = () => Promise.all(files.map((file) =>
    fs.stat(path.join(models, 'en_zh-Hans', file)).then((stat) => stat.size > 0, () => false)));
  if (!(await complete()).every(Boolean) || !await fs.access(records).then(() => true, () => false)) {
    const run = spawnSync(executable, ['--config-dir', config, '--model-dir', models, '--host', '127.0.0.1',
      '--no-check-update', '--download', 'en-zh'], { stdio: 'inherit', windowsHide: true, timeout: 180_000 });
    if (run.status !== 0 || !(await complete()).every(Boolean)) throw run.error || new Error('下载英译中模型失败');
  }
  await fs.copyFile(records, path.join(target, 'records.json'));
  await Promise.all([
    ['LICENSE-MTranServer', 'https://raw.githubusercontent.com/xxnuo/MTranServer/' + release + '/LICENSE'],
    ['LICENSE-Firefox-Translations', 'https://raw.githubusercontent.com/mozilla/translations/main/LICENSE'],
  ].map(async ([name, url]) => {
    const file = path.join(target, name);
    if (!await fs.access(file).then(() => true, () => false)) await fs.writeFile(file, await download(url));
  }));
  await fs.writeFile(path.join(target, 'NOTICE-Trove.txt'),
    'MTranServer ' + release + ' (Apache-2.0). Source: ' + project + '/tree/' + release + '\n' +
    'Mozilla Firefox Translations English to Simplified Chinese model (MPL-2.0). Source and model registry: ' +
    'https://github.com/mozilla/translations\n');
}

stage().catch((error) => { console.error(error); process.exitCode = 1; });
