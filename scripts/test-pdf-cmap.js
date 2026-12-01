'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fulltext = require('../src/fulltext');
const { runProbe } = require('./probe-runner');

async function makeLegacyChinesePdf() {
  const { PDFDocument, PDFString, PDFName, PDFHexString, beginText, setFontAndSize, moveText, showText, endText } = require('pdf-lib');
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const info = { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('GB1'), Supplement: 2 };
  const descriptor = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: 'STSong-Light',
    Flags: 6, FontBBox: [-25, -250, 1000, 880], Ascent: 880, Descent: -120, CapHeight: 700, ItalicAngle: 0, StemV: 80 }));
  const descendant = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'CIDFontType0', BaseFont: 'STSong-Light',
    CIDSystemInfo: info, FontDescriptor: descriptor, DW: 1000 }));
  const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'STSong-Light',
    Encoding: 'GBK-EUC-H', DescendantFonts: [descendant] }));
  const page = doc.addPage();
  page.node.setFontDictionary(PDFName.of('Legacy'), font);
  page.pushOperators(beginText(), setFontAndSize(PDFName.of('Legacy'), 28),
    moveText(80, 700), showText(PDFHexString.of('C4E3BAC3')), endText());
  return doc.save();
}

async function probe(file) {
  const checks = [];
  await App.openDocument(await pdfBridge.openDocPath({ path: file }), { newTab: true });
  const limit = Date.now() + 15000;
  while (!document.querySelector('#page-1 .textlayer span') && Date.now() < limit) {
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  const span = document.querySelector('#page-1 .textlayer span');
  checks.push(['旧编码 PDF 生成可选的中文文字层', span?.textContent === '你好', span?.textContent]);
  await App.doSearch('你好');
  checks.push(['旧编码 PDF 可在正文内搜索中文', App.state.search.results.length === 1]);
  return { checks };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trove-legacy-cmap-'));
  try {
    const file = path.join(dir, 'legacy-cjk.pdf');
    fs.writeFileSync(file, await makeLegacyChinesePdf());
    fulltext.init(dir);
    const stat = fs.statSync(file);
    fs.writeFileSync(fulltext.fileFor(file), JSON.stringify({
      version: 1, path: file, size: stat.size, mtimeMs: Math.round(stat.mtimeMs), pages: [],
    }));
    assert.equal(fulltext.isFresh(file), false);
    const built = await fulltext.indexOne(file);
    assert.equal(built.pages, 1);
    assert.equal(fulltext.readIndex(file).pages[0].text, '你好');
    assert.equal(fulltext.isFresh(file), true);
    const probeFile = path.join(dir, 'probe.cjs');
    fs.writeFileSync(probeFile, 'module.exports=' + JSON.stringify('(' + probe.toString() + ')(' + JSON.stringify(file) + ')'));
    const result = runProbe({ probe: probeFile, env: { PDFREADER_NO_AUTO_INDEX: '1', PDFREADER_DATA_DIR: dir },
      args: ['--user-data-dir=' + path.join(dir, 'ud')], label: 'legacy-cjk-pdf' });
    assert.equal(result.fail, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
