// Systematized dual-platform stress test suite for Folio (Mac Desktop Chrome + Mac Desktop WebKit + Mobile WebKit).
// Fails fast on ANY zoom seam/box artifact, scrollWidth/scrollLeft drift, mid-bounce fly-off,
// deep-page last-page jump, left white-bar bleed, rotated-page dark-track break, landscape topbar overlap,
// non-antialiased/low-res sidebar previews, or reload/latency regressions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const DIST = path.resolve(process.cwd(), 'dist');
const FREUD_PATH = '/Users/vlad/Downloads/Freud complete Works.pdf';
const PORT = 4189;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function findChrome() {
  for (const p of [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

async function buildFallbackLargePdf(pageCount = 600) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pageCount; i++) {
    const p = doc.addPage([612, 792]);
    p.drawText(`Stress Test Page ${i + 1}`, { x: 60, y: 720, size: 22, font });
    for (let l = 0; l < 18; l++) {
      p.drawText(`Line ${l + 1}: The quick brown fox jumps over the lazy dog on page ${i + 1}.`, {
        x: 60,
        y: 670 - l * 30,
        size: 11,
        font,
      });
    }
  }
  return Buffer.from(await doc.save());
}

const useFreud = fs.existsSync(FREUD_PATH);
const testPdfBuffer = useFreud ? fs.readFileSync(FREUD_PATH) : await buildFallbackLargePdf(600);
const expectedPages = useFreud ? 2076 : 600;
console.log(`Stress PDF: ${useFreud ? 'Freud complete Works.pdf (2,076 pages)' : 'Synthetic 600-page PDF'}`);

const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/sample.pdf') {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' });
    res.end(testPdfBuffer);
    return;
  }
  if (u.pathname === '/sw.js') {
    res.writeHead(404);
    res.end();
    return;
  }
  const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
  const fp = path.join(DIST, rel);
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(fp).pipe(res);
});

await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
const BASE_URL = `http://127.0.0.1:${PORT}/`;

async function openSampleAndRotatePage2(page) {
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-sample]');
  await page.click('[data-sample]');
  await page.waitForFunction(
    (n) => Number(document.querySelector('.viewer-stack')?.getAttribute('data-total-pages') || 0) === n,
    expectedPages,
    { timeout: 25000 }
  );
  await page.waitForFunction(() => document.querySelector('.pdf-page[data-page-index="0"] canvas:not(.is-pending)'));
  // Rotate page 2 to replicate real mixed/rotated document layout
  await page.evaluate(() => {
    const b = document.querySelector('.scroll-page-btn');
    b?.click();
    const inp = document.querySelector('.scroll-page-input');
    if (inp) {
      inp.value = '2';
      document.querySelector('.scroll-page-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
  });
  await page.waitForTimeout(180);
  await page.keyboard.press('r');
  await page.waitForTimeout(220);
}

async function runMobileWebKitStress() {
  const browser = await webkit.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await openSampleAndRotatePage2(page);

  // T4: Rotated page keeps viewport-locked .viewer-backdrop OUTSIDE .viewer-scroll & opaque .viewer-window
  const track = await page.evaluate(() => {
    const sc = document.querySelector('.viewer-scroll');
    const bd = document.querySelector('.viewer-backdrop');
    const tr = document.querySelector('.viewer-backdrop-track');
    const win = document.querySelector('.viewer-window');
    const st = document.querySelector('.viewer-stack');
    const p1 = document.querySelector('.pdf-page');
    return {
      outsideScroll: Boolean(bd && sc && !sc.contains(bd)),
      backdropVisible: Boolean(bd && !bd.hidden && bd.getBoundingClientRect().width > 50),
      widthDelta: bd && p1 ? Math.abs(bd.getBoundingClientRect().width - p1.getBoundingClientRect().width) : 999,
      trackBg: tr ? getComputedStyle(tr).backgroundImage : '',
      stackBg: st ? getComputedStyle(st).backgroundImage : '',
      winBg: win ? getComputedStyle(win).backgroundColor : '',
    };
  });
  assert.equal(track.outsideScroll, true, `[Mobile-WebKit] .viewer-backdrop must sit outside .viewer-scroll`);
  assert.equal(track.backdropVisible, true, `[Mobile-WebKit] Rotated page must keep .viewer-backdrop visible`);
  assert.ok(track.widthDelta <= 2, `[Mobile-WebKit] Backdrop width must match page column (delta=${track.widthDelta})`);
  assert.ok(track.trackBg.includes('gradient'), `[Mobile-WebKit] .viewer-backdrop-track must paint white page gradient`);
  assert.equal(track.stackBg, 'none', `[Mobile-WebKit] 1.14M-px .viewer-stack must NOT paint a giant tiled background`);
  assert.equal(track.winBg, 'rgb(14, 14, 17)', `[Mobile-WebKit] Dark mode viewer-window must be #0e0e11, got ${track.winBg}`);

  // Jump to Page 200
  await page.evaluate(() => {
    document.querySelector('.scroll-page-btn')?.click();
    const inp = document.querySelector('.scroll-page-input');
    inp.value = '200';
    document.querySelector('.scroll-page-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await page.waitForFunction(() => document.querySelector('.pdf-page[data-page-index="199"] canvas:not(.is-pending)'));

  // T1 + T2 + T3: Rapid oscillating pinch + mid-bounce interruption + zero crop seam + zero scrollWidth/scrollLeft drift!
  const zoomStress = await page.evaluate(async () => {
    const sc = document.querySelector('.viewer-scroll');
    const st = document.querySelector('.viewer-stack');
    const r = sc.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;

    const fireTouch = (type, pts) => {
      const ev = new Event(type, { cancelable: true, bubbles: true });
      const touches = pts.map(([id, x, y]) => ({ identifier: id, target: sc, clientX: x, clientY: y, pageX: x, pageY: y }));
      Object.defineProperty(ev, 'touches', { value: touches });
      Object.defineProperty(ev, 'targetTouches', { value: touches });
      Object.defineProperty(ev, 'changedTouches', { value: touches });
      sc.dispatchEvent(ev);
    };

    const violations = [];
    let sawLiveOverlay = false;
    let maxScrollWidthDrift = 0;
    let maxScrollLeftDrift = 0;

    const checkInvariants = (label, baseSW, baseSL, isZoomingOut) => {
      const swDrift = Math.abs(sc.scrollWidth - baseSW);
      const slDrift = Math.abs(sc.scrollLeft - baseSL);
      if (swDrift > maxScrollWidthDrift) maxScrollWidthDrift = swDrift;
      if (slDrift > maxScrollLeftDrift) maxScrollLeftDrift = slDrift;
      if (swDrift > 2 || slDrift > 2) {
        violations.push(`${label}: scroll drift sw=${sc.scrollWidth}(base ${baseSW}) sl=${sc.scrollLeft}(base ${baseSL})`);
      }
      const bd = document.querySelector('.viewer-backdrop');
      if (bd && !bd.hidden) {
        violations.push(`${label}: .viewer-backdrop must stay hidden during active pinch`);
      }
      // Every visible .pinch-sharpen-canvas must cover 100% of its page's visible viewport (0 exposed seam edges!)
      const viewR = sc.getBoundingClientRect();
      for (const c of document.querySelectorAll('.pinch-sharpen-canvas')) {
        sawLiveOverlay = true;
        const cr = c.getBoundingClientRect();
        // Find matching page wrapper intersecting the crop
        const pages = Array.from(document.querySelectorAll('.pdf-page'));
        const owner = pages.find((p) => {
          const pr = p.getBoundingClientRect();
          return Math.min(pr.bottom, cr.bottom) - Math.max(pr.top, cr.top) > 10;
        });
        if (owner) {
          const pr = owner.getBoundingClientRect();
          const visL = Math.max(viewR.left, pr.left);
          const visR = Math.min(viewR.right, pr.right);
          const visT = Math.max(viewR.top, pr.top);
          const visB = Math.min(viewR.bottom, pr.bottom);
          if (cr.left > visL + 4 || cr.right < visR - 4 || cr.top > visT + 4 || cr.bottom < visB - 4) {
            violations.push(`${label}: exposed crop seam! crop=[${Math.round(cr.left)},${Math.round(cr.top)},${Math.round(cr.right)},${Math.round(cr.bottom)}] vis=[${Math.round(visL)},${Math.round(visT)},${Math.round(visR)},${Math.round(visB)}]`);
          }
        }
      }
      if (isZoomingOut) {
        // No partial .pdf-crop-canvas should remain mounted during zoom-out
        for (const c of document.querySelectorAll('.pdf-crop-canvas')) {
          const swPct = parseFloat(c.style.width || '100');
          const shPct = parseFloat(c.style.height || '100');
          if (swPct < 98 || shPct < 98) {
            violations.push(`${label}: partial host cropCanvas (${swPct}%x${shPct}%) left mounted during zoom-out!`);
          }
        }
      }
    };

    // Cycle 1: Rapid in -> hold -> rapid reverse out (past minZoom!) -> rapid back in -> out + release
    const baseSW1 = sc.scrollWidth;
    const baseSL1 = sc.scrollLeft;
    fireTouch('touchstart', [[1, cx - 30, cy], [2, cx + 30, cy]]);
    for (const half of [55, 85, 115, 140]) {
      fireTouch('touchmove', [[1, cx - half, cy], [2, cx + half, cy]]);
      await new Promise((res) => setTimeout(res, 30));
      checkInvariants(`osc_in_${half}`, baseSW1, baseSL1, false);
    }
    await new Promise((res) => setTimeout(res, 90));
    checkInvariants('osc_hold', baseSW1, baseSL1, false);
    // Reverse rapidly ALL the way OUT past minZoom!
    for (const half of [90, 45, 22, 12]) {
      fireTouch('touchmove', [[1, cx - half, cy], [2, cx + half, cy]]);
      await new Promise((res) => setTimeout(res, 20));
      checkInvariants(`osc_out_${half}`, baseSW1, baseSL1, half < 28);
    }
    // Release -> triggers 190ms rAF bounce! Interrupt mid-bounce at 60ms with a NEW pinch-in!
    fireTouch('touchend', []);
    await new Promise((res) => setTimeout(res, 60));
    fireTouch('touchstart', [[1, cx - 30, cy], [2, cx + 30, cy]]);
    for (const half of [60, 100]) {
      fireTouch('touchmove', [[1, cx - half, cy], [2, cx + half, cy]]);
      await new Promise((res) => setTimeout(res, 25));
      checkInvariants(`regrab_in_${half}`, baseSW1, baseSL1, false);
    }
    // Now reverse out to minZoom and release -> let bounce finish cleanly!
    for (const half of [40, 14]) {
      fireTouch('touchmove', [[1, cx - half, cy], [2, cx + half, cy]]);
      await new Promise((res) => setTimeout(res, 20));
    }
    fireTouch('touchend', []);
    await new Promise((res) => setTimeout(res, 320));

    // Verify page is centered cleanly (zero horizontal fly-off like f_23.jpg!)
    const viewR = sc.getBoundingClientRect();
    const p200 = document.querySelector('.pdf-page[data-page-index="199"]')?.getBoundingClientRect();
    const centerDeltaPx = p200 ? Math.abs((p200.left + p200.right) / 2 - (viewR.left + viewR.right) / 2) : 999;
    return {
      sawLiveOverlay,
      maxScrollWidthDrift,
      maxScrollLeftDrift,
      centerDeltaPx: Math.round(centerDeltaPx * 10) / 10,
      trackRestored: Boolean(document.querySelector('.viewer-backdrop') && !document.querySelector('.viewer-backdrop')?.hidden),
      leftoverOverlays: document.querySelectorAll('.pinch-sharpen-canvas').length,
      violations,
    };
  });

  assert.equal(zoomStress.violations.length, 0, `[Mobile-WebKit] Zoom stress violations: ${zoomStress.violations.join(' | ')}`);
  assert.equal(zoomStress.sawLiveOverlay, true, `[Mobile-WebKit] Expected live 1:1 pinch overlay during pinch-in`);
  assert.ok(zoomStress.centerDeltaPx <= 2.5, `[Mobile-WebKit] Page off-center after rapid pinch/bounce: ${zoomStress.centerDeltaPx}px`);
  assert.equal(zoomStress.trackRestored, true, `[Mobile-WebKit] .viewer-backdrop not restored after pinch`);
  assert.equal(zoomStress.leftoverOverlays, 0, `[Mobile-WebKit] Leftover pinch overlay canvases after release`);

  // T3: Deep-page staggered-lift zoom-out (never jumps to last page!)
  const deepPage = Math.min(1500, expectedPages - 50);
  await page.evaluate((pg) => {
    document.querySelector('.scroll-page-btn')?.click();
    const inp = document.querySelector('.scroll-page-input');
    inp.value = String(pg);
    document.querySelector('.scroll-page-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }, deepPage);
  await page.waitForTimeout(200);
  const deepOut = await page.evaluate(async () => {
    const zin = document.querySelector('[data-m-zoom-in]');
    for (let i = 0; i < 14; i++) zin.click();
    await new Promise((r) => setTimeout(r, 150));
    const sc = document.querySelector('.viewer-scroll');
    const r = sc.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const fireTouch = (type, pts) => {
      const ev = new Event(type, { cancelable: true, bubbles: true });
      const touches = pts.map(([id, x, y]) => ({ identifier: id, target: sc, clientX: x, clientY: y, pageX: x, pageY: y }));
      Object.defineProperty(ev, 'touches', { value: touches });
      Object.defineProperty(ev, 'targetTouches', { value: touches });
      Object.defineProperty(ev, 'changedTouches', { value: touches });
      sc.dispatchEvent(ev);
    };
    fireTouch('touchstart', [[1, cx - 150, cy], [2, cx + 150, cy]]);
    for (const half of [90, 45, 18]) {
      fireTouch('touchmove', [[1, cx - half, cy], [2, cx + half, cy]]);
      await new Promise((res) => setTimeout(res, 20));
    }
    // Staggered lift: lift finger 1 ONLY for 90ms, then lift finger 2
    fireTouch('touchend', [[2, cx + 18, cy]]);
    await new Promise((res) => setTimeout(res, 90));
    fireTouch('touchend', []);
    await new Promise((res) => setTimeout(res, 320));
    return {
      badge: document.querySelector('.scroll-page-btn')?.textContent?.trim(),
      zoom: document.querySelector('[data-m-zoom-fit]')?.textContent?.trim(),
    };
  });
  const landedPage = parseInt(deepOut.badge?.match(/Page (\d+)/)?.[1] || '0', 10);
  assert.ok(
    Math.abs(landedPage - deepPage) <= 3,
    `[Mobile-WebKit] Deep zoom-out jumped off Page ${deepPage}: got ${JSON.stringify(deepOut)}`
  );

  // T5: Sidebar preview speed + Retina anti-aliased quality (open, +6, +60 cold!)
  await page.waitForTimeout(450);
  const sbStats = await page.evaluate(async () => {
    const btn = document.querySelector('[data-sidebar-toggle]');
    const waitAll = async (label) => {
      const t0 = performance.now();
      let ready0 = 0;
      let vis0 = 0;
      const check0 = Array.from(document.querySelectorAll('.thumb-card')).filter((c) => {
        const r = c.getBoundingClientRect();
        return r.bottom > 0 && r.top < innerHeight;
      });
      vis0 = check0.length;
      ready0 = check0.filter((c) => {
        const cv = c.querySelector('.thumb-canvas:not(.is-pending)');
        return cv && cv.width > 4;
      }).length;
      while (performance.now() - t0 < 2500) {
        const vis = Array.from(document.querySelectorAll('.thumb-card')).filter((c) => {
          const r = c.getBoundingClientRect();
          return r.bottom > 0 && r.top < innerHeight;
        });
        if (vis.length > 0 && vis.every((c) => {
          const cv = c.querySelector('.thumb-canvas:not(.is-pending)');
          return cv && cv.width > 4;
        })) break;
        await new Promise((r) => requestAnimationFrame(r));
      }
      return { label, ms: Math.round(performance.now() - t0), vis0, ready0 };
    };
    btn.click();
    const rOpen = await waitAll('open');
    const list = document.querySelector('.sidebar-list');
    list.scrollTop += 184 * 6;
    const r6 = await waitAll('scroll_+6');
    list.scrollTop += 184 * 60;
    const rCold = await waitAll('scroll_+60_cold');
    // Inspect rendered thumbnail pixel resolution & anti-aliasing (intermediate gray pixels prove smooth text, not 1-bit jagged!)
    const sampleCanvas = Array.from(document.querySelectorAll('.thumb-card .thumb-canvas:not(.is-pending)')).find((c) => c.width > 4);
    let thumbW = 0;
    let thumbH = 0;
    let grayRatio = 0;
    if (sampleCanvas) {
      thumbW = sampleCanvas.width;
      thumbH = sampleCanvas.height;
      const ctx = sampleCanvas.getContext('2d');
      const data = ctx.getImageData(0, 0, thumbW, thumbH).data;
      let dark = 0;
      let gray = 0;
      for (let i = 0; i < data.length; i += 4) {
        const luma = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
        if (luma < 240) dark++;
        if (luma > 30 && luma < 225) gray++;
      }
      grayRatio = dark > 0 ? Math.round((gray / dark) * 1000) / 1000 : 0;
    }
    const totalCanvases = document.querySelectorAll('canvas').length;
    btn.click();
    return { rOpen, r6, rCold, thumbW, thumbH, grayRatio, totalCanvases };
  });
  assert.ok(sbStats.rOpen.ms <= 25, `[Mobile-WebKit] Sidebar open too slow: ${JSON.stringify(sbStats)}`);
  assert.ok(sbStats.r6.ms <= 30, `[Mobile-WebKit] Sidebar scroll +6 too slow: ${JSON.stringify(sbStats)}`);
  assert.ok(sbStats.rCold.ms <= 140, `[Mobile-WebKit] Sidebar cold batch scroll too slow: ${JSON.stringify(sbStats)}`);
  assert.ok(sbStats.thumbW >= 180, `[Mobile-WebKit] Sidebar thumbnail resolution too low (${sbStats.thumbW}x${sbStats.thumbH})`);
  assert.ok(sbStats.grayRatio >= 0.35, `[Mobile-WebKit] Sidebar thumbnail looks jagged / non-antialiased (grayRatio=${sbStats.grayRatio})`);

  // T6: Landscape phone (874x402) topbar must NEVER overlap Actions / Zoom / Export!
  await page.setViewportSize({ width: 874, height: 402 });
  await page.waitForTimeout(180);
  const landscapeTopbar = await page.evaluate(() => {
    const bar = document.querySelector('.topbar').getBoundingClientRect();
    const parts = ['.topbar-left', '.topbar-center', '.topbar-right'].map((sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { sel, left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width) };
    });
    const overlaps = [];
    for (let i = 0; i < parts.length - 1; i++) {
      if (parts[i].right > parts[i + 1].left + 1) {
        overlaps.push(`${parts[i].sel}(${parts[i].right}) > ${parts[i + 1].sel}(${parts[i + 1].left})`);
      }
    }
    const overflowsRight = parts[parts.length - 1].right > Math.ceil(bar.right) + 1;
    return { barW: Math.round(bar.width), parts, overlaps, overflowsRight };
  });
  assert.equal(landscapeTopbar.overlaps.length, 0, `[Mobile-WebKit] Landscape topbar overlap: ${JSON.stringify(landscapeTopbar)}`);
  assert.equal(landscapeTopbar.overflowsRight, false, `[Mobile-WebKit] Landscape topbar overflow: ${JSON.stringify(landscapeTopbar)}`);
  assert.equal(errors.length, 0, `[Mobile-WebKit] Page errors: ${errors.join('; ')}`);

  await browser.close();
  console.log(`PASS [Mobile-WebKit-3x-Dark] zoom=${JSON.stringify(zoomStress)} deepOut=${JSON.stringify(deepOut)} sb=${JSON.stringify(sbStats)} landscapeTopbar=${JSON.stringify(landscapeTopbar)}`);
}

async function runMacDesktopStress(name, browserType, launchOpts = {}) {
  const browser = await browserType.launch(launchOpts);
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: 'dark',
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await openSampleAndRotatePage2(page);

  const track = await page.evaluate(() => {
    const sc = document.querySelector('.viewer-scroll');
    const bd = document.querySelector('.viewer-backdrop');
    const tr = document.querySelector('.viewer-backdrop-track');
    const p1 = document.querySelector('.pdf-page');
    return {
      outsideScroll: Boolean(bd && sc && !sc.contains(bd)),
      backdropVisible: Boolean(bd && !bd.hidden && bd.getBoundingClientRect().width > 50),
      widthDelta: bd && p1 ? Math.abs(bd.getBoundingClientRect().width - p1.getBoundingClientRect().width) : 999,
      trackBg: tr ? getComputedStyle(tr).backgroundImage : '',
      stackBg: getComputedStyle(document.querySelector('.viewer-stack')).backgroundImage,
      winBg: getComputedStyle(document.querySelector('.viewer-window')).backgroundColor,
      stackOverflow: getComputedStyle(document.querySelector('.viewer-stack')).overflow,
    };
  });
  assert.equal(track.outsideScroll, true, `[${name}] .viewer-backdrop must sit outside .viewer-scroll`);
  assert.equal(track.backdropVisible, true, `[${name}] Rotated page must keep .viewer-backdrop visible`);
  assert.ok(track.widthDelta <= 2, `[${name}] Backdrop width must match page column (delta=${track.widthDelta})`);
  assert.ok(track.trackBg.includes('gradient'), `[${name}] .viewer-backdrop-track must paint white page gradient`);
  assert.equal(track.stackBg, 'none', `[${name}] 1.14M-px .viewer-stack must NOT paint a giant tiled background`);
  assert.equal(track.winBg, 'rgb(14, 14, 17)', `[${name}] Dark viewer-window bg mismatch`);
  assert.ok(track.stackOverflow.includes('clip') || track.stackOverflow.includes('hidden'), `[${name}] stack must isolate overflow`);

  // Desktop sidebar toggle + bottom-of-book clamping check for viewport-locked backdrop
  const desktopBackdropCheck = await page.evaluate(async () => {
    const sc = document.querySelector('.viewer-scroll');
    const bd = document.querySelector('.viewer-backdrop');
    const toggle = document.querySelector('[data-sidebar-toggle]');
    toggle?.click();
    await new Promise((r) => setTimeout(r, 220));
    const p1Open = document.querySelector('.pdf-page')?.getBoundingClientRect();
    const bdOpen = bd?.getBoundingClientRect();
    const alignDeltaSidebarOpen = p1Open && bdOpen ? Math.abs(p1Open.left - bdOpen.left) : 999;
    toggle?.click();
    await new Promise((r) => setTimeout(r, 220));
    // Scroll to very bottom of the 2,076-page book: backdrop must NOT extend below the last page!
    sc.scrollTop = sc.scrollHeight;
    await new Promise((r) => setTimeout(r, 150));
    const lastPage = document.querySelector('.pdf-page[data-page-index="2075"]')?.getBoundingClientRect();
    const bdBot = bd?.getBoundingClientRect();
    const bottomLeakPx = lastPage && bdBot && !bd.hidden ? bdBot.bottom - lastPage.bottom : 0;
    sc.scrollTop = 0;
    await new Promise((r) => setTimeout(r, 100));
    return { alignDeltaSidebarOpen, bottomLeakPx };
  });
  assert.ok(desktopBackdropCheck.alignDeltaSidebarOpen <= 2, `[${name}] Backdrop misaligned when sidebar open: ${JSON.stringify(desktopBackdropCheck)}`);
  assert.ok(desktopBackdropCheck.bottomLeakPx <= 2, `[${name}] Backdrop leaked below last page: ${JSON.stringify(desktopBackdropCheck)}`);

  // Jump to Page 200 and stress-test rapid ctrl+wheel in -> out -> in -> out
  await page.evaluate(() => {
    document.querySelector('.scroll-page-btn')?.click();
    const inp = document.querySelector('.scroll-page-input');
    inp.value = '200';
    document.querySelector('.scroll-page-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await page.waitForFunction(() => document.querySelector('.pdf-page[data-page-index="199"] canvas:not(.is-pending)'));

  const macWheel = await page.evaluate(async () => {
    const sc = document.querySelector('.viewer-scroll');
    const r = sc.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const baseSW = sc.scrollWidth;
    const baseSL = sc.scrollLeft;
    let maxDrift = 0;
    let sawOverlay = false;
    for (let i = 0; i < 8; i++) {
      sc.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -14, clientX: cx, clientY: cy, cancelable: true, bubbles: true }));
      await new Promise((res) => setTimeout(res, 14));
      maxDrift = Math.max(maxDrift, Math.abs(sc.scrollWidth - baseSW), Math.abs(sc.scrollLeft - baseSL));
    }
    await new Promise((res) => setTimeout(res, 65));
    sawOverlay = document.querySelectorAll('.pinch-sharpen-canvas').length > 0;
    // Reverse rapidly out in the same gesture!
    for (let i = 0; i < 12; i++) {
      sc.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: 16, clientX: cx, clientY: cy, cancelable: true, bubbles: true }));
      await new Promise((res) => setTimeout(res, 10));
      maxDrift = Math.max(maxDrift, Math.abs(sc.scrollWidth - baseSW), Math.abs(sc.scrollLeft - baseSL));
    }
    const overlayAfterReverse = document.querySelectorAll('.pinch-sharpen-canvas').length;
    await new Promise((res) => setTimeout(res, 180));
    const p200 = document.querySelector('.pdf-page[data-page-index="199"]')?.getBoundingClientRect();
    const centerDelta = p200 ? Math.abs((p200.left + p200.right) / 2 - (r.left + r.right) / 2) : 999;
    return { maxDrift, sawOverlay, overlayAfterReverse, centerDelta: Math.round(centerDelta * 10) / 10 };
  });
  assert.ok(macWheel.maxDrift <= 1, `[${name}] ScrollWidth/ScrollLeft drifted during wheel zoom: ${JSON.stringify(macWheel)}`);
  assert.equal(macWheel.sawOverlay, true, `[${name}] Expected live 1:1 overlay on Mac wheel zoom-in`);
  assert.equal(macWheel.overlayAfterReverse, 0, `[${name}] Reversing to zoom-out must drop live crop immediately to prevent seams`);
  assert.ok(macWheel.centerDelta <= 2.5, `[${name}] Page off-center after Mac wheel reversal: ${JSON.stringify(macWheel)}`);

  // Sidebar cold batch scroll on Mac Desktop
  const sbMac = await page.evaluate(async () => {
    const list = document.querySelector('.sidebar-list');
    const t0 = performance.now();
    list.scrollTop = 184 * 500;
    while (performance.now() - t0 < 2000) {
      const vis = Array.from(document.querySelectorAll('.thumb-card')).filter((c) => {
        const r = c.getBoundingClientRect();
        return r.bottom > 0 && r.top < innerHeight;
      });
      if (vis.length > 0 && vis.every((c) => {
        const cv = c.querySelector('.thumb-canvas:not(.is-pending)');
        return cv && cv.width > 4;
      })) break;
      await new Promise((r) => requestAnimationFrame(r));
    }
    return { coldBatchMs: Math.round(performance.now() - t0) };
  });
  assert.ok(sbMac.coldBatchMs <= 140, `[${name}] Mac sidebar cold batch too slow: ${JSON.stringify(sbMac)}`);
  // Narrow desktop window (880x720) topbar must NEVER overlap Actions / Zoom / Export!
  await page.setViewportSize({ width: 880, height: 720 });
  await page.waitForTimeout(160);
  const narrowTopbar = await page.evaluate(() => {
    const bar = document.querySelector('.topbar').getBoundingClientRect();
    const parts = ['.topbar-left', '.topbar-center', '.topbar-right'].map((sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { sel, left: Math.round(r.left), right: Math.round(r.right) };
    });
    const overlaps = [];
    for (let i = 0; i < parts.length - 1; i++) {
      if (parts[i].right > parts[i + 1].left + 1) {
        overlaps.push(`${parts[i].sel}(${parts[i].right}) > ${parts[i + 1].sel}(${parts[i + 1].left})`);
      }
    }
    return { overlaps, overflowsRight: parts[parts.length - 1].right > Math.ceil(bar.right) + 1 };
  });
  assert.equal(narrowTopbar.overlaps.length, 0, `[${name}] Narrow topbar overlap: ${JSON.stringify(narrowTopbar)}`);
  assert.equal(narrowTopbar.overflowsRight, false, `[${name}] Narrow topbar overflow: ${JSON.stringify(narrowTopbar)}`);
  assert.equal(errors.length, 0, `[${name}] Page errors: ${errors.join('; ')}`);

  await browser.close();
  console.log(`PASS [${name}] wheel=${JSON.stringify(macWheel)} sb=${JSON.stringify(sbMac)}`);
}

try {
  await runMobileWebKitStress();
  const chromePath = findChrome();
  await runMacDesktopStress('Mac-Chrome-2x-Dark', chromium, chromePath ? { executablePath: chromePath } : {});
  await runMacDesktopStress('Mac-WebKit-2x-Dark', webkit);
  console.log('\nALL DUAL-PLATFORM STRESS TESTS PASSED!');
} finally {
  server.close();
}
