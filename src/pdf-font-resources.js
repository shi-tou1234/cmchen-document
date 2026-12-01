'use strict';

const path = require('node:path');
const root = path.dirname(require.resolve('pdfjs-dist/package.json'));

module.exports = {
  cMapUrl: path.join(root, 'cmaps') + path.sep,
  cMapPacked: true,
  standardFontDataUrl: path.join(root, 'standard_fonts') + path.sep,
};
