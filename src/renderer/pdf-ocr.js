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

  function bounds(x, y, width, height, angle) {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const dx = cos * width, dy = sin * width;
    const downX = -sin * height, downY = cos * height;
    return { x: x + Math.min(0, dx) + Math.min(0, downX), y: y + Math.min(0, dy) + Math.min(0, downY),
      w: Math.abs(dx) + Math.abs(downX), h: Math.abs(dy) + Math.abs(downY) };
  }

  function hitRect(tx, offset, width, height) {
    const angle = Math.atan2(tx[1], tx[0]);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    return bounds(tx[4] + cos * offset + sin * height * 0.8,
      tx[5] + sin * offset - cos * height * 0.8, width, height, angle);
  }

  function isCovered(word, boxes) {
    const right = word.x + word.width;
    const bottom = word.y + word.height;
    let covered = 0;
    let end = word.x;
    for (const box of boxes) {
      if (box.x >= right) break;
      const overlapY = Math.min(bottom, box.y + box.h) - Math.max(word.y, box.y);
      const next = Math.min(right, box.x + box.w);
      if (overlapY < word.height * 0.4 || next <= end) continue;
      covered += next - Math.max(end, box.x);
      if (covered >= word.width * 0.65) return true;
      end = next;
    }
    return false;
  }

  function recognizedRuns(lines, viewport, boxes) {
    const runs = [];
    for (const line of lines || []) {
      let prev;
      let run;
      for (const word of line.words || []) {
        if (!word?.text?.trim()) continue;
        const item = wordBox(word, viewport);
        if (!item) continue;
        if (isCovered(word, boxes)) {
          // 同一 OCR 行可能同时扫到原生标题和图片文字。
          prev = null;
          continue;
        }
        if (!prev) {
          run = { x: word.x, y: word.y, h: word.height, items: [] };
          runs.push(run);
        } else {
          run.items.at(-1).hasEOL = false;
          if (needsSpace(prev, word)) {
            const x = prev.x + prev.width;
            run.items.push(wordBox({ ...prev, x, width: Math.max(1, word.x - x), text: ' ' }, viewport));
          }
        }
        item.hasEOL = true;
        run.items.push(item);
        prev = word;
      }
    }
    return runs;
  }

  function mergeText(lines, viewport, original, nativeBox) {
    const boxes = [];
    const rows = [];
    let row;
    let start = 0;
    for (const [index, item] of original.entries()) {
      const shape = item?.str?.trim() ? nativeBox(item) : null;
      if (shape?.width > 0) {
        const box = bounds(shape.left, shape.top, shape.width, shape.height, shape.angle);
        boxes.push(box);
        if (!row) row = { ...box, index: start };
        else row.x = Math.min(row.x, box.x);
      }
      if (item?.hasEOL) {
        if (row) rows.push(row);
        row = null;
        start = index + 1;
      }
    }
    if (row) rows.push(row);
    boxes.sort((a, b) => a.x - b.x);

    const runs = recognizedRuns(lines, viewport, boxes);
    if (!runs.length) return null;
    if (!rows.length) return runs.flatMap((run) => run.items);

    // 原有文字保留 PDF 自带的阅读顺序，只在合适的原生行前插入新片段。
    const insertions = new Map();
    for (const run of runs) {
      const anchor = rows.find((candidate) => {
        const dy = candidate.y + candidate.h / 2 - (run.y + run.h / 2);
        const sameLine = Math.abs(dy) <= Math.min(run.h, candidate.h) * 0.5;
        return sameLine ? candidate.x > run.x : dy > 0;
      });
      const index = anchor?.index ?? original.length;
      if (!insertions.has(index)) insertions.set(index, []);
      insertions.get(index).push(run.items);
    }
    const parts = [];
    let cursor = 0;
    for (const index of [...insertions.keys()].sort((a, b) => a - b)) {
      if (cursor < index) {
        const slice = original.slice(cursor, index);
        const last = slice.at(-1);
        if (!last?.hasEOL) slice[slice.length - 1] = { ...last, hasEOL: true };
        parts.push(slice);
      }
      parts.push(...insertions.get(index));
      cursor = index;
    }
    parts.push(original.slice(cursor));
    return parts.flat();
  }

  return { render, mergeText, hitRect };
})();
window.PdfOcr = PdfOcr;
