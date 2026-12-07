'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');

const isBox = (box) => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) &&
  box[2] > box[0] && box[3] > box[1];

async function readTranslationAlignment(sourcePath, translationPath, translationBytes) {
  if (typeof sourcePath !== 'string' || !sourcePath || !translationBytes) return null;
  const path = translationPath + '.alignment.json';
  try {
    const stat = await fs.promises.stat(path);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return null;
    const map = JSON.parse(await fs.promises.readFile(path, 'utf8'));
    if (map.version !== 1 || !Array.isArray(map.pages) ||
        createHash('sha256').update(translationBytes).digest('hex') !== map.translationSha256) return null;
    const sourceHash = createHash('sha256');
    for await (const chunk of fs.createReadStream(sourcePath)) sourceHash.update(chunk);
    if (sourceHash.digest('hex') !== map.sourceSha256) return null;
    return map.pages.map((page) => Array.isArray(page)
      ? page.filter((pair) => Array.isArray(pair) && isBox(pair[0]) && isBox(pair[1])) : []);
  } catch (_) {
    return null;
  }
}

module.exports = { readTranslationAlignment };
