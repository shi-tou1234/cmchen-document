module.exports = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const checks = [];
  const push = (n, ok, d) => checks.push([n, !!ok, d === undefined ? '' : String(d)]);
  const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 8000)) { if (fn()) return true; await sleep(60); } return !!fn(); };

  const loaded = await waitFor(() => window.App && App.state.pdfDoc && App.state.numPages >= 1 && App.state.rendered.get(1), 15000);
  push('夹具 PDF 已加载（探针前提）', loaded, 'pages=' + (window.App ? App.state.numPages : 0));
  if (!loaded) return { checks, stage: 'load' };

  // 页面上应该能定位到那张内嵌位图
  const page = await App.state.pdfDoc.getPage(1);
  const imgs = await PdfImages.collect(page);
  push('能定位到页面里的内嵌位图', imgs.length === 1, 'count=' + imgs.length);
  if (!imgs.length) return { checks, stage: 'images' };
  const rect = imgs[0];
  push('图片矩形尺寸合理', rect.w > 20 && rect.h > 20, 'w=' + rect.w.toFixed(1) + ' h=' + rect.h.toFixed(1));

  // 切到看图模式
  const toolBtn = document.querySelector('.ntool[data-tool="image"]');
  push('工具栏有「看图」按钮', !!toolBtn);
  if (toolBtn) toolBtn.click();
  await sleep(120);
  push('已进入看图模式', document.body.classList.contains('tool-image'), document.body.className);

  // 点图片中心
  const el = App.pageEl(1);
  const r = el.getBoundingClientRect();
  const s = App.state.scale || 1;
  const cx = r.left + (rect.x + rect.w / 2) * s;
  const cy = r.top + (rect.y + rect.h / 2) * s;
  el.dispatchEvent(new MouseEvent('click', { clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
  const opened = await waitFor(() => window.Lightbox && Lightbox.isOpen(), 8000);
  push('点图片打开灯箱', opened, 'isOpen=' + (window.Lightbox ? Lightbox.isOpen() : 'n/a'));
  if (!opened) return { checks, stage: 'open' };

  const counter = document.querySelector('#pdf-image-lightbox .lb-counter');
  push('灯箱有计数', !!counter && /1\\s*\\/\\s*1/.test(counter.textContent || ''), counter ? counter.textContent : 'null');
  const preview = document.querySelector('#pdf-image-lightbox .lb-preview');
  push('灯箱里画出了图', !!preview && preview.width > 10 && preview.height > 10,
    preview ? preview.width + 'x' + preview.height : 'null');
  const cap = document.querySelector('#pdf-image-lightbox .lb-caption');
  push('灯箱有说明文字', !!cap && /第 1 页/.test(cap.textContent || ''), cap ? cap.textContent : 'null');

  // 缩放：点「＋」后百分比变大
  const zoomIn = document.querySelector('#pdf-image-lightbox [data-lb-zoom-in]');
  const label = document.querySelector('#pdf-image-lightbox [data-lb-zoom-reset]');
  const before = label ? label.textContent : '';
  if (zoomIn) zoomIn.click();
  await sleep(150);
  const after = label ? label.textContent : '';
  push('点「＋」能放大', before !== after && /%$/.test(after), before + ' -> ' + after);

  // 复位
  const zoomReset = document.querySelector('#pdf-image-lightbox [data-lb-zoom-reset]');
  if (zoomReset) zoomReset.click();
  await sleep(150);
  push('点百分比能复位缩放', (label ? label.textContent : '') === '100%', label ? label.textContent : 'null');

  // 滚轮缩放（以指针为中心）
  if (preview) {
    const pr = preview.getBoundingClientRect();
    preview.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: pr.left + pr.width / 2, clientY: pr.top + pr.height / 2, bubbles: true, cancelable: true }));
    await sleep(150);
    push('滚轮能缩放', (label ? label.textContent : '') !== '100%', label ? label.textContent : 'null');
    if (zoomReset) zoomReset.click();
  }

  // 触控板：一次手势连发很多小 delta，不能一下把缩放冲到上限（那会看着闪）
  if (preview) {
    const s0 = Lightbox.state.scale;
    const pr2 = preview.getBoundingClientRect();
    for (let i = 0; i < 24; i++) {
      preview.dispatchEvent(new WheelEvent('wheel', { deltaY: -3, clientX: pr2.left + pr2.width / 2, clientY: pr2.top + pr2.height / 2, bubbles: true, cancelable: true }));
    }
    await sleep(300);
    const s1 = Lightbox.state.scale;
    push('触控板连发小 delta 缩放平缓（不直接冲到上限）', s1 > s0 && s1 <= 2.5, 'before=' + s0 + ' after=' + s1.toFixed(2));
    push('缩放后没有超出上限', s1 <= Lightbox.MAX_SCALE + 0.001, 'scale=' + s1);
  }

  // 键盘：Esc 关闭
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(200);
  push('Esc 能关闭灯箱', !Lightbox.isOpen(), 'isOpen=' + Lightbox.isOpen());

  // 点非图片区域 → 不再弹「局部放大」（2026-10-21 两模式分离：看图模式只认内嵌位图）
  await toolBtn.click();
  await sleep(100);
  const el2 = App.pageEl(1);
  const r2 = el2.getBoundingClientRect();
  const px = r2.left + 12, py = r2.top + 12;
  el2.dispatchEvent(new MouseEvent('click', { clientX: px, clientY: py, bubbles: true, cancelable: true }));
  await sleep(1500);
  push('点空白处不再弹灯箱', window.Lightbox ? !Lightbox.isOpen() : true, 'isOpen=' + (window.Lightbox ? Lightbox.isOpen() : 'n/a'));

  // 右键菜单同款「放大看这一块」：高清重渲染进灯箱，任何模式可用（不依赖看图模式）
  await App.openRegionLightbox(el2, px, py);
  const openedRegion = await waitFor(() => window.Lightbox && Lightbox.isOpen(), 12000);
  push('「放大看这一块」能进灯箱', openedRegion, 'isOpen=' + (window.Lightbox ? Lightbox.isOpen() : 'n/a'));
  if (openedRegion) {
    const cap2 = document.querySelector('#pdf-image-lightbox .lb-caption');
    push('局部放大有说明文字', !!cap2 && /局部放大/.test(cap2.textContent || ''), cap2 ? cap2.textContent : 'null');
    const pv = document.querySelector('#pdf-image-lightbox .lb-preview');
    push('局部放大画出了内容', !!pv && pv.width > 10 && pv.height > 10, pv ? pv.width + 'x' + pv.height : 'null');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(200);
  }

  App.setViewMode('page');
  App.scrollToPage(2, false);
  if (await waitFor(() => App.state.rendered.get(2), 8000)) {
    const gallery = App.pageEl(2);
    const galleryImages = await PdfImages.collect(gallery._pdfPage);
    const last = galleryImages.at(-1);
    const ctm = gallery.querySelector('.anno').getScreenCTM();
    const center = new DOMPoint(last.x + last.w / 2, last.y + last.h / 2).matrixTransform(ctm);
    const point = { clientX: center.x, clientY: center.y };
    toolBtn.click();
    gallery.dispatchEvent(new MouseEvent('click', { ...point, bubbles: true, cancelable: true }));
    const openedGallery = await waitFor(() => Lightbox.isOpen(), 8000);
    push('点第 13 张图会打开指定图片', openedGallery && cap.textContent.includes('图 13 / 13'), JSON.stringify({ caption: cap.textContent, toast: document.querySelector('#toast')?.textContent,
      count: galleryImages.length, last, point, unit: App.clientToUnit(gallery, Math.trunc(point.clientX), Math.trunc(point.clientY)) }));
    if (openedGallery) {
      const previous = document.querySelector('.lb-root [data-lb-prev]');
      previous.click();
      const saved = App.saveImageAnno;
      let placed;
      try {
        App.saveImageAnno = (_canvas, ctx) => { placed = ctx.rect; };
        document.querySelector('.lb-root [data-lb-save-anno]').click();
      } finally {
        App.saveImageAnno = saved;
      }
      const want = galleryImages.at(-2);
      push('翻到上一张后保存标注使用显示图片的位置', placed?.x === want.x && placed?.y === want.y, JSON.stringify(placed));
    }
  } else {
    push('多图页渲染完成', false);
  }

  const cropRect = { x: rect.x + 25, y: rect.y + 33, w: 86, h: 97 };
  const viewport = page.getViewport({ scale: 1 });
  const reference = document.createElement('canvas');
  reference.width = Math.ceil(viewport.width);
  reference.height = Math.ceil(viewport.height);
  const referenceCtx = reference.getContext('2d');
  await page.render({ canvasContext: referenceCtx, viewport }).promise;
  const getPixels = (ctx, x, y, w, h) => ctx.getImageData(x, y, w, h).data;
  const expected = getPixels(referenceCtx, cropRect.x, cropRect.y, cropRect.w, cropRect.h);
  let paintPixels = 0;
  const clippingPage = {
    getViewport: (opts) => page.getViewport(opts),
    render: (opts) => {
      const canvas = opts.canvasContext.canvas;
      paintPixels = canvas.width * canvas.height;
      return page.render(opts);
    },
  };
  const crop = await renderImageRegion(clippingPage, cropRect, cropRect.w);
  const actual = getPixels(crop.getContext('2d'), 0, 0, crop.width, crop.height);
  push('只分配目标尺寸，局部图像与同位置整页像素一致',
    paintPixels === cropRect.w * cropRect.h && actual.length === expected.length && actual.every((v, i) => v === expected[i]));
  const edge = await renderImageRegion(page, { x: -2, y: -2, w: 10, h: 10 }, 10);
  const alpha = getPixels(edge.getContext('2d'), 0, 0, 5, 5);
  push('局部取图维持页边外透明', alpha[3] === 0 && alpha[(2 * 5 + 2) * 4 + 3] === 255);

  const kind = pdfjsLib.ImageKind;
  const rgb = { width: 2, height: 1, kind: kind.RGB_24BPP, data: Uint8Array.of(230, 20, 40, 15, 35, 240) };
  const rgbPage = { objs: { get: () => rgb } };
  const rgbCanvas = await PdfImages.extract(rgbPage, { objId: 'img-test' });
  const pixels = (canvas, width, height) => canvas
    ? Array.from(canvas.getContext('2d').getImageData(0, 0, width, height).data) : null;
  const rgbPixels = pixels(rgbCanvas, 2, 1);
  push('RGB 原始像素保持颜色和尺寸', String(rgbPixels) === '230,20,40,255,15,35,240,255', rgbPixels);

  const gray = { width: 2, height: 2, kind: kind.GRAYSCALE_1BPP, data: Uint8Array.of(128, 64) };
  const inlinePage = {
    getOperatorList: async () => ({
      fnArray: [pdfjsLib.OPS.transform, pdfjsLib.OPS.paintInlineImageXObject],
      argsArray: [[30, 0, 0, 30, 20, 20], [gray]],
    }),
    getViewport: () => ({ transform: [1, 0, 0, 1, 0, 0] }),
  };
  const [inline] = await PdfImages.collect(inlinePage);
  const grayCanvas = await PdfImages.extract(inlinePage, inline);
  const grayPixels = pixels(grayCanvas, 2, 2);
  push('内联单色图正确保留换行和黑白顺序',
    String(grayPixels) === '255,255,255,255,0,0,0,255,0,0,0,255,255,255,255,255', grayPixels);

  return { checks };
})()`;
