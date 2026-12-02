'use strict';

const path = require('node:path');
const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
const assetDir = (name) => path.join(root, name).split(path.sep).join('/') + '/';

module.exports = {
  cMapUrl: assetDir('cmaps'),
  cMapPacked: true,
  standardFontDataUrl: assetDir('standard_fonts'),
  iccUrl: assetDir('iccs'),
  wasmUrl: assetDir('wasm'),
};
