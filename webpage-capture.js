const { nativeImage } = require('electron');

const PREPARE_PAGE_JS = `
(() => {
  try {
    const style = document.getElementById('tilbi-capture-style') || document.createElement('style');
    style.id = 'tilbi-capture-style';
    style.textContent = 'html,body{scroll-behavior:auto !important} ::-webkit-scrollbar{width:0 !important;height:0 !important;display:none !important} video,audio,iframe[src*="youtube"],iframe[src*="vimeo"]{visibility:hidden !important;pointer-events:none !important;max-height:1px !important;overflow:hidden !important}';
    (document.documentElement || document.head).appendChild(style);
    document.querySelectorAll('video').forEach((v) => { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {} });
    document.querySelectorAll('audio').forEach((a) => { try { a.pause(); a.removeAttribute('src'); } catch (e) {} });
    document.querySelectorAll('img[loading="lazy"]').forEach((img) => { img.loading = 'eager'; });
  } catch (e) {}
  return true;
})()
`;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isValidCaptureImage(image) {
  if (!image || typeof image.isEmpty !== 'function' || image.isEmpty()) return false;
  const size = image.getSize ? image.getSize() : { width: 0, height: 0 };
  return size.width >= 20 && size.height >= 20;
}

async function evalPage(wc, script, fallback) {
  try {
    return await Promise.race([
      wc.executeJavaScript(script),
      delay(8000).then(() => fallback)
    ]);
  } catch (_) {
    return fallback;
  }
}

function stitchSlices(slices, totalHeight) {
  const width = slices[0].image.getSize().width;
  const height = Math.max(1, totalHeight);
  const out = Buffer.alloc(width * height * 4);
  for (let i = 0; i < slices.length; i++) {
    const slice = slices[i];
    const size = slice.image.getSize();
    const bmp = slice.image.toBitmap();
    const rowBytes = size.width * 4;
    const copyW = Math.min(width, size.width);
    const nextY = i + 1 < slices.length ? slices[i + 1].deviceY : height;
    const rows = Math.max(0, Math.min(size.height, nextY - slice.deviceY, height - slice.deviceY));
    for (let row = 0; row < rows; row++) {
      const dest = (slice.deviceY + row) * width * 4;
      if (dest < 0 || dest + copyW * 4 > out.length) continue;
      bmp.copy(out, dest, row * rowBytes, row * rowBytes + copyW * 4);
    }
  }
  return nativeImage.createFromBitmap(out, { width, height, scaleFactor: 1 });
}

async function setChromeVisibility(wc, mode) {
  const script = `
    (() => {
      const mode = ${JSON.stringify(mode)};
      const nodes = document.body ? document.body.querySelectorAll('*') : [];
      const limit = Math.min(nodes.length, 2500);
      const viewH = window.innerHeight || 800;
      for (let i = 0; i < limit; i++) {
        const el = nodes[i];
        if (!el || el.id === 'tilbi-capture-btn') continue;
        let pos = '';
        try { pos = getComputedStyle(el).position; } catch (e) {}
        if (pos !== 'fixed' && pos !== 'sticky') continue;
        if (el.offsetHeight > viewH * 0.6) continue;
        if (mode === 'show') {
          if (el.dataset && el.dataset.tilbiVis !== undefined) el.style.visibility = el.dataset.tilbiVis;
          continue;
        }
        const rect = el.getBoundingClientRect();
        const header = rect.top < viewH * 0.4;
        const footer = rect.bottom > viewH * 0.7;
        const hide = mode === 'middle' || (mode === 'last' && header && !footer);
        if (!hide) {
          if (el.dataset && el.dataset.tilbiVis !== undefined) el.style.visibility = el.dataset.tilbiVis;
          continue;
        }
        if (el.dataset && el.dataset.tilbiVis === undefined) el.dataset.tilbiVis = el.style.visibility || '';
        el.style.setProperty('visibility', 'hidden', 'important');
      }
      return true;
    })()
  `;
  await evalPage(wc, script, false);
}

async function captureWebpageImage(targetWindow, hiRes) {
  const wc = targetWindow.webContents;
  if (!wc || wc.isDestroyed()) throw new Error('Page closed before capture');

  await evalPage(wc, PREPARE_PAGE_JS, true);
  await delay(80);

  const layoutWidth = hiRes ? 1600 : 1440;
  const layoutHeight = 900;
  try { wc.setZoomFactor(1); } catch (_) {}
  try { targetWindow.setContentSize(layoutWidth, layoutHeight); } catch (_) {}
  await delay(120);
  const screenScale = Number(await evalPage(wc, 'window.devicePixelRatio || 1', 1)) || 1;
  if (screenScale < 1.75) {
    try { wc.setZoomFactor(2); } catch (_) {}
    try { targetWindow.setContentSize(layoutWidth * 2, layoutHeight * 2); } catch (_) {}
    await delay(160);
  }

  const first = await evalPage(wc, `({
    width: Math.max(document.documentElement.scrollWidth || 0, (document.body && document.body.scrollWidth) || 0, 800),
    height: Math.max(document.documentElement.scrollHeight || 0, (document.body && document.body.scrollHeight) || 0, 600),
    view: window.innerHeight || 700
  })`, { width: layoutWidth, height: 5000, view: layoutHeight });

  let pageHeight = Math.max(600, Math.ceil(first.height) || 600);
  let view = layoutHeight;
  const readMetrics = async () => evalPage(wc, `({
    height: Math.max(document.documentElement.scrollHeight || 0, (document.body && document.body.scrollHeight) || 0, 600),
    view: window.innerHeight || 700,
    scroll: window.scrollY || window.pageYOffset || 0
  })`, { height: pageHeight, view, scroll: 0 });

  let metrics = await readMetrics();
  pageHeight = Math.max(pageHeight, Math.ceil(metrics.height) || 0);
  view = Math.max(200, Math.ceil(metrics.view) || layoutHeight);

  const maxDeviceHeight = hiRes ? 28000 : 24000;
  let y = 0;
  let steps = 0;
  while (y < pageHeight && steps < 30) {
    steps += 1;
    await evalPage(wc, `window.scrollTo(0, ${Math.round(y)})`, true);
    await delay(70);
    metrics = await readMetrics();
    pageHeight = Math.max(pageHeight, Math.ceil(metrics.height) || 0);
    view = Math.max(200, Math.ceil(metrics.view) || view);
    if ((metrics.scroll || 0) + view >= pageHeight - 4) break;
    const next = (metrics.scroll || 0) + view;
    if (next <= y + 1) break;
    y = next;
  }

  await evalPage(wc, 'window.scrollTo(0, 0)', true);
  await delay(180);
  metrics = await readMetrics();
  pageHeight = Math.max(pageHeight, Math.ceil(metrics.height) || 0);
  view = Math.max(200, Math.ceil(metrics.view) || view);

  const slices = [];
  y = 0;
  let guard = 0;
  while (guard < 40) {
    guard += 1;
    const atEndPreview = y + view >= pageHeight - 4;
    if (slices.length === 1) await setChromeVisibility(wc, 'middle');
    if (atEndPreview && slices.length > 0) await setChromeVisibility(wc, 'last');
    await evalPage(wc, `window.scrollTo(0, ${Math.round(y)})`, true);
    await delay(140);
    metrics = await readMetrics();
    const scrollY = Number(metrics.scroll) || 0;
    view = Math.max(200, Math.ceil(metrics.view) || view);
    pageHeight = Math.max(pageHeight, Math.ceil(metrics.height) || 0);

    let image = null;
    try { image = await wc.capturePage(); } catch (_) {}
    if (!isValidCaptureImage(image)) {
      await delay(220);
      try { image = await wc.capturePage(); } catch (_) {}
    }
    if (!isValidCaptureImage(image)) break;

    const bitmapH = image.getSize().height;
    const scale = bitmapH / Math.max(1, view);
    const deviceY = Math.max(0, Math.round(scrollY * scale));
    if (deviceY >= maxDeviceHeight) break;
    slices.push({ image, deviceY, scale });

    const capCss = Math.floor(maxDeviceHeight / Math.max(scale, 0.5));
    if (scrollY + view >= Math.min(pageHeight, capCss) - 4) break;
    const next = scrollY + view;
    if (next <= y + 1) break;
    y = next;
  }

  await setChromeVisibility(wc, 'show');
  if (!slices.length) throw new Error('Could not capture this page');

  const scale = slices[slices.length - 1].scale || 1;
  const last = slices[slices.length - 1];
  const cappedCss = Math.min(pageHeight, Math.floor(maxDeviceHeight / Math.max(scale, 0.5)));
  const total = Math.min(
    maxDeviceHeight,
    Math.max(last.deviceY + Math.min(last.image.getSize().height, Math.round(view * scale)), Math.round(cappedCss * scale))
  );
  const stitched = slices.length === 1 ? slices[0].image : stitchSlices(slices, total);
  if (!isValidCaptureImage(stitched)) throw new Error('Could not capture this page');
  return stitched;
}

module.exports = {
  captureWebpageImage,
  isValidCaptureImage
};
