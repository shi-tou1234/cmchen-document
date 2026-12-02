'use strict';

/* global pdfjsLib */
const PdfOcr = (() => {
  async function render(page, rotation) {
    const unit = page.getViewport({ scale: 1, rotation });
    const scale = Math.min(3, 3199 / Math.max(unit.width, unit.height),
      Math.sqrt(6_000_000 / (unit.width * unit.height)));
    const viewport = page.getViewport({ scale, rotation });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    try {
      await page.render({
        canvasContext: canvas.getContext('2d', { alpha: false }),
        viewport,
        annotationMode: pdfjsLib.AnnotationMode.DISABLE,
      }).promise;
      const blob = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 10000);
        canvas.toBlob((value) => { clearTimeout(timer); resolve(value); }, 'image/png');
      });
      if (!blob) throw new Error('PNG encoding failed');
      return { png: new Uint8Array(await blob.arrayBuffer()), viewport };
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  function wordBox(word, viewport) {
    const { x, y, width, height } = word;
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
    const baseline = y + height * 0.8;
    const origin = viewport.convertToPdfPoint(x, baseline);
    const next = viewport.convertToPdfPoint(x + height, baseline);
    const above = viewport.convertToPdfPoint(x, baseline - height);
    return {
      str: word.text, dir: 'ltr', ocr: true, hasEOL: false,
      width: width / viewport.scale, height: height / viewport.scale,
      transform: [next[0] - origin[0], next[1] - origin[1],
        above[0] - origin[0], above[1] - origin[1], ...origin],
    };
  }

  const EAST_ASIAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
  function needsSpace(previous, next) {
    const before = Array.from(previous.text).at(-1);
    const after = Array.from(next.text)[0];
    return !(EAST_ASIAN.test(before) && EAST_ASIAN.test(after))
      && !/^[,.;:!?…，。；：！？、）】》]$/u.test(after)
      && !/^[（【《(]$/u.test(before);
  }

  function textItems(lines, viewport) {
    const items = [];
    for (const line of lines || []) {
      let prev;
      for (const word of line.words || []) {
        if (!word?.text?.trim()) continue;
        const item = wordBox(word, viewport);
        if (!item) continue;
        if (prev && needsSpace(prev, word)) {
          const x = prev.x + prev.width;
          const gap = { ...prev, x, width: Math.max(1, word.x - x), text: ' ' };
          // 保留英文词间空格，同时让鼠标落点沿用原始单词矩形。
          items.push(wordBox(gap, viewport));
        }
        items.push(item);
        prev = word;
      }
      if (prev) items.at(-1).hasEOL = true;
    }
    return items;
  }

  function hitRect(tx, offset, width, height) {
    const angle = Math.atan2(tx[1], tx[0]);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const x = tx[4] + cos * offset + sin * height * 0.8;
    const y = tx[5] + sin * offset - cos * height * 0.8;
    const dx = cos * width, dy = sin * width;
    const downX = -sin * height, downY = cos * height;
    return { x: x + Math.min(0, dx) + Math.min(0, downX), y: y + Math.min(0, dy) + Math.min(0, downY),
      w: Math.abs(dx) + Math.abs(downX), h: Math.abs(dy) + Math.abs(downY) };
  }

  return { render, textItems, hitRect };
})();
window.PdfOcr = PdfOcr;
