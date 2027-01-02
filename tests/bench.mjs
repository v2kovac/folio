import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function parseArgs(argv) {
  const opts = { runs: 3, pdf: null, save: null, compare: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs' && argv[i + 1]) opts.runs = Math.max(1, parseInt(argv[++i], 10) || 3);
    else if (a === '--pdf' && argv[i + 1]) opts.pdf = path.resolve(argv[++i]);
    else if (a === '--save' && argv[i + 1]) opts.save = path.resolve(argv[++i]);
    else if (a === '--compare' && argv[i + 1]) opts.compare = path.resolve(argv[++i]);
  }
  return opts;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function ensureHeavyFixturePdf() {
  const cachePath = path.join(os.tmpdir(), 'folio-bench-heavy-1000p.pdf');
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 500_000) {
    return cachePath;
  }
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.TimesRomanBold);
  const para =
    'In the course of further interpretation it becomes clear that dense typography, footnotes, vector rules, and mixed serif weights stress PDFium rasterization much more realistically than empty pages.';

  for (let i = 0; i < 1000; i++) {
    const pg = doc.addPage([612, 792]);
    pg.drawRectangle({ x: 42, y: 740, width: 528, height: 1.5, color: rgb(0.2, 0.2, 0.25) });
    pg.drawText(`Chapter ${Math.floor(i / 25) + 1} — Section ${(i % 25) + 1}`, { x: 44, y: 748, size: 12, font: bold });
    pg.drawText(`${i + 1}`, { x: 540, y: 748, size: 10, font });
    for (let row = 0; row < 34; row++) {
      const y = 716 - row * 19;
      const line =
        row === 10 && i % 50 === 7
          ? `UNIQUE_NEEDLE_MATCH on page ${i + 1}: ${para.slice(0, 58)}`
          : `${row + 1}. ${para.slice((row * 7) % 45, (row * 7) % 45 + 88)}`;
      pg.drawText(line, { x: 44, y, size: 9.5, font });
    }
    pg.drawRectangle({ x: 42, y: 56, width: 528, height: 0.75, color: rgb(0.5, 0.5, 0.55) });
  }
  const bytes = await doc.save({ useObjectStreams: true });
  fs.writeFileSync(cachePath, bytes);
  return cachePath;
}

function startStaticServer(distDir) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm',
    '.pdf': 'application/pdf',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.webmanifest': 'application/manifest+json',
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
    const fp = path.join(distDir, rel);
    if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    res.setHeader('Content-Type', mime[path.extname(fp)] || 'application/octet-stream');
    fs.createReadStream(fp).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}/` });
    });
  });
}

async function runSingleSuite(engineName, browser, url, pdfPath, isMobile) {
  const ctx = await browser.newContext(
    isMobile
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
      : { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 }
  );
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'networkidle' });
    // Let prewarmPdfWorker compile WASM just like a real user pausing 300ms on Home before clicking a PDF
    await page.waitForTimeout(350);

    // 1. Cold open from file picker -> Page 1 painted & Home hidden
    const tOpen0 = Date.now();
    await page.setInputFiles('#file-open-input', pdfPath);
    await page.waitForFunction(() => {
      const home = document.querySelector('.home-view');
      const c = document.querySelector('.pdf-page[data-page-index="0"] canvas.pdf-canvas:not(.is-pending)');
      return Boolean(home?.hidden && c && c.width > 100);
    }, undefined, { timeout: 20_000 });
    const coldOpenMs = Date.now() - tOpen0;

    // Wait briefly for initial IndexedDB/OPFS save to settle, go Home, then measure Reopen from Recent
    await page.waitForFunction(() => document.querySelector('[data-save-badge]')?.textContent === 'Saved', undefined, { timeout: 10_000 }).catch(() => {});
    await page.click('[data-home]');
    await page.waitForSelector('.recent-card', { timeout: 8000 });
    await page.waitForTimeout(150);

    const tReopen0 = Date.now();
    await page.locator('.recent-card').first().click();
    await page.waitForFunction(() => {
      const home = document.querySelector('.home-view');
      const c = document.querySelector('.pdf-page[data-page-index="0"] canvas.pdf-canvas:not(.is-pending)');
      return Boolean(home?.hidden && c && c.width > 100);
    }, undefined, { timeout: 20_000 });
    const reopenRecentMs = Date.now() - tReopen0;

    const totalPages = await page.evaluate(() => Number(document.querySelector('.viewer-stack')?.dataset.totalPages || 0));
    const targetMid = Math.min(Math.max(0, totalPages - 2), 200);
    const targetFar = Math.min(Math.max(0, totalPages - 2), 899);

    // Jump to Page ~200 and settle so we measure real mid-book behavior
    await page.evaluate((idx) => {
      const sc = document.querySelector('.viewer-scroll');
      const total = Number(document.querySelector('.viewer-stack')?.dataset.totalPages || 1);
      sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * (idx / Math.max(1, total - 1)));
    }, targetMid);
    await page.waitForFunction((idx) => {
      const c = document.querySelector(`.pdf-page[data-page-index="${idx}"] canvas.pdf-canvas:not(.is-pending)`);
      return Boolean(c && c.width > 100);
    }, targetMid, { timeout: 15_000 });
    await page.waitForTimeout(120);

    // 2. Sidebar open -> all visible thumbnail cards painted
    const sidebarInitiallyVisible = await page.evaluate(() => !document.querySelector('.sidebar')?.classList.contains('is-collapsed'));
    if (sidebarInitiallyVisible) {
      await page.click('[data-sidebar-toggle]');
      await page.waitForTimeout(80);
    }
    const tSbOpen0 = Date.now();
    await page.click('[data-sidebar-toggle]');
    await page.waitForFunction(() => {
      const list = document.querySelector('.sidebar-list');
      if (!list) return false;
      const lr = list.getBoundingClientRect();
      const visCards = Array.from(document.querySelectorAll('.sidebar .thumb-card')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom > lr.top && r.top < lr.bottom;
      });
      if (visCards.length === 0) return false;
      return visCards.every((el) => {
        const c = el.querySelector('canvas.thumb-canvas:not(.is-pending)');
        return Boolean(c && c.width > 10);
      });
    }, undefined, { timeout: 15_000 });
    const sidebarOpenMs = Date.now() - tSbOpen0;

    // 3. Sidebar scroll 3,000px down -> all newly visible thumbnails painted
    const tSbScroll0 = Date.now();
    await page.evaluate(() => {
      const list = document.querySelector('.sidebar-list');
      if (list) list.scrollTop += 3000;
    });
    await page.waitForFunction(() => {
      const list = document.querySelector('.sidebar-list');
      if (!list) return false;
      const lr = list.getBoundingClientRect();
      const visCards = Array.from(document.querySelectorAll('.sidebar .thumb-card')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom > lr.top && r.top < lr.bottom;
      });
      if (visCards.length === 0) return false;
      return visCards.every((el) => {
        const c = el.querySelector('canvas.thumb-canvas:not(.is-pending)');
        return Boolean(c && c.width > 10);
      });
    }, undefined, { timeout: 15_000 });
    const sidebarScrollMs = Date.now() - tSbScroll0;

    // Close sidebar before viewer scroll/zoom tests
    await page.click('[data-sidebar-toggle]');
    await page.waitForTimeout(80);

    // 4. Scrub jump to Page ~900 -> landing canvas painted
    const tScrub0 = Date.now();
    await page.evaluate((idx) => {
      const sc = document.querySelector('.viewer-scroll');
      const total = Number(document.querySelector('.viewer-stack')?.dataset.totalPages || 1);
      sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * (idx / Math.max(1, total - 1)));
    }, targetFar);
    await page.waitForFunction((idx) => {
      const c = document.querySelector(`.pdf-page[data-page-index="${idx}"] canvas.pdf-canvas:not(.is-pending)`);
      return Boolean(c && c.width > 100);
    }, targetFar, { timeout: 15_000 });
    const scrubJumpMs = Date.now() - tScrub0;

    // 5. Jump back to recently visited Page ~200 -> cache hit latency
    const tCache0 = Date.now();
    await page.evaluate((idx) => {
      const sc = document.querySelector('.viewer-scroll');
      const total = Number(document.querySelector('.viewer-stack')?.dataset.totalPages || 1);
      sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * (idx / Math.max(1, total - 1)));
    }, targetMid);
    await page.waitForFunction((idx) => {
      const c = document.querySelector(`.pdf-page[data-page-index="${idx}"] canvas.pdf-canvas:not(.is-pending)`);
      return Boolean(c && c.width > 100);
    }, targetMid, { timeout: 15_000 });
    const cacheBackMs = Date.now() - tCache0;

    // Wait for Page 200 to settle at full resolution before measuring Zoom +45% -> sharp
    await page.waitForTimeout(220);

    // 6. Zoom in 3 steps (+45%) -> sharpened canvas painted
    const zoomBtn = isMobile ? '[data-m-zoom-in]' : '[data-zoom-in]';
    const beforeCanvasW = await page.evaluate((idx) => {
      const c = document.querySelector(`.pdf-page[data-page-index="${idx}"] canvas.pdf-canvas:not(.is-pending)`);
      return c ? c.width : 0;
    }, targetMid);
    const tZoom0 = Date.now();
    await page.click(zoomBtn);
    await page.click(zoomBtn);
    await page.click(zoomBtn);
    await page.waitForFunction(
      ({ idx, prevW }) => {
        const c = document.querySelector(`.pdf-page[data-page-index="${idx}"] canvas.pdf-canvas:not(.is-pending)`);
        return Boolean(c && c.width > prevW + 20);
      },
      { idx: targetMid, prevW: beforeCanvasW },
      { timeout: 15_000 }
    );
    const zoomSharpenMs = Date.now() - tZoom0;

    // 7. Search latency across all pages (first match & full completion)
    await page.click('[data-find-trigger]');
    await page.waitForSelector('.find-bar:not([hidden])');
    const query = pdfPath.endsWith('folio-bench-heavy-1000p.pdf') ? 'UNIQUE_NEEDLE_MATCH' : 'the';
    const tSearch0 = Date.now();
    await page.fill('.find-input', query);
    await page.waitForFunction(() => document.querySelectorAll('.search-highlight').length > 0, undefined, { timeout: 15_000 });
    const searchFirstMs = Date.now() - tSearch0;
    await page.waitForFunction(() => {
      const txt = document.querySelector('[data-find-count]')?.textContent || '';
      return txt.includes('/') && !txt.includes('…');
    }, undefined, { timeout: 25_000 });
    const searchDoneMs = Date.now() - tSearch0;

    return {
      engine: engineName,
      coldOpenMs,
      reopenRecentMs,
      sidebarOpenMs,
      sidebarScrollMs,
      scrubJumpMs,
      cacheBackMs,
      zoomSharpenMs,
      searchFirstMs,
      searchDoneMs,
    };
  } finally {
    await ctx.close();
  }
}

function summarize(samples) {
  const keys = [
    'coldOpenMs',
    'reopenRecentMs',
    'sidebarOpenMs',
    'sidebarScrollMs',
    'scrubJumpMs',
    'cacheBackMs',
    'zoomSharpenMs',
    'searchFirstMs',
    'searchDoneMs',
  ];
  const out = {};
  for (const k of keys) {
    const vals = samples.map((s) => s[k]);
    out[k] = { median: median(vals), min: Math.min(...vals), max: Math.max(...vals) };
  }
  return out;
}

function formatTable(results, baseline) {
  const metrics = [
    ['coldOpenMs', 'Cold open -> Page 1'],
    ['reopenRecentMs', 'Reopen recent (OPFS)'],
    ['sidebarOpenMs', 'Sidebar open (all visible)'],
    ['sidebarScrollMs', 'Sidebar scroll 3000px'],
    ['scrubJumpMs', 'Scrub jump -> Page 900'],
    ['cacheBackMs', 'Jump back (preview cache)'],
    ['zoomSharpenMs', 'Zoom +45% -> sharp'],
    ['searchFirstMs', 'Search -> 1st match'],
    ['searchDoneMs', 'Search -> full 1000p done'],
  ];

  for (const [env, stats] of Object.entries(results)) {
    console.log(`\n### ${env}`);
    console.log('| Metric | Median | Min..Max |' + (baseline?.[env] ? ' Delta vs Baseline |' : ''));
    console.log('| --- | ---: | ---: |' + (baseline?.[env] ? ' ---: |' : ''));
    for (const [k, label] of metrics) {
      const s = stats[k];
      let deltaCol = '';
      if (baseline?.[env]?.[k]) {
        const b = baseline[env][k].median;
        const diff = s.median - b;
        const pct = b > 0 ? Math.round((diff / b) * 100) : 0;
        const sign = diff > 0 ? '+' : '';
        deltaCol = ` ${sign}${diff}ms (${sign}${pct}%) |`;
      }
      console.log(`| ${label} | ${s.median}ms | ${s.min}..${s.max}ms |${deltaCol}`);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const distDir = path.resolve('dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    console.error('dist/ not found — run npm run build first.');
    process.exit(1);
  }

  const pdfPath = opts.pdf ?? (await ensureHeavyFixturePdf());
  const sizeMb = (fs.statSync(pdfPath).size / (1024 * 1024)).toFixed(2);
  console.log(`Benchmarking Folio against ${path.basename(pdfPath)} (${sizeMb} MB), ${opts.runs} run(s) per engine...`);

  const { server, url } = await startStaticServer(distDir);
  const chromePath = findChrome();
  const chromeBrowser = await chromium.launch({ executablePath: chromePath });
  const wkBrowser = await webkit.launch();

  try {
    const chromeSamples = [];
    const wkSamples = [];
    for (let r = 0; r < opts.runs; r++) {
      chromeSamples.push(await runSingleSuite('chromium-desktop', chromeBrowser, url, pdfPath, false));
      wkSamples.push(await runSingleSuite('webkit-mobile', wkBrowser, url, pdfPath, true));
    }

    const summary = {
      pdf: path.basename(pdfPath),
      runs: opts.runs,
      timestamp: new Date().toISOString(),
      results: {
        'Chromium Desktop (1280x860 @2x)': summarize(chromeSamples),
        'WebKit Mobile (390x844 @2x)': summarize(wkSamples),
      },
    };

    const baseline = opts.compare && fs.existsSync(opts.compare)
      ? JSON.parse(fs.readFileSync(opts.compare, 'utf8')).results
      : null;

    formatTable(summary.results, baseline);

    if (opts.save) {
      fs.writeFileSync(opts.save, JSON.stringify(summary, null, 2));
      console.log(`\nSaved benchmark baseline to ${opts.save}`);
    }
  } finally {
    await wkBrowser.close();
    await chromeBrowser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
