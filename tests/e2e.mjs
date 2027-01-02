import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { chromium, webkit } from 'playwright-core';
import { PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';

const PORT = 4179;
const URL = `http://127.0.0.1:${PORT}/`;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  // Fall back to Playwright's bundled Chromium (e.g. inside mcr.microsoft.com/playwright container)
  return undefined;
}

async function waitForServer(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Preview server did not start at ${url}`);
}

const server = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
  stdio: 'ignore',
});

let browser;
let wkBrowser;
const startedAt = Date.now();
const consoleErrors = [];
const pageErrors = [];

try {
  await waitForServer(URL);
  browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    acceptDownloads: true,
  });

  // Track window.open calls for About commands & count Web Worker spawns:
  // - PDFium WASM worker must stay <= 1 across all doc opens/closes/thumbnails
  // - Ephemeral export workers must all terminate cleanly (0 live when idle)
  await context.addInitScript(() => {
    window.__openedUrls = [];
    window.__workerCount = 0;
    window.__exportWorkersSpawned = 0;
    window.__liveExportWorkers = 0;
    const OrigWorker = window.Worker;
    window.Worker = function (u, opts) {
      const urlStr = String(u);
      const isExport = /exportWorker/i.test(urlStr);
      const w = new OrigWorker(u, opts);
      if (isExport) {
        window.__exportWorkersSpawned++;
        window.__liveExportWorkers++;
        let terminated = false;
        const origTerminate = w.terminate.bind(w);
        w.terminate = () => {
          if (!terminated) {
            terminated = true;
            window.__liveExportWorkers = Math.max(0, window.__liveExportWorkers - 1);
          }
          return origTerminate();
        };
      } else {
        window.__workerCount++;
      }
      return w;
    };
    window.Worker.prototype = OrigWorker.prototype;
    window.open = (u) => {
      window.__openedUrls.push(String(u));
      return null;
    };
  });

  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  async function openPalette() {
    await page.click('[data-palette-trigger]');
    await page.waitForSelector('.palette-backdrop:not([hidden])');
  }

  async function runCommand(query, expectedTitle) {
    await openPalette();
    await page.fill('.palette-input', query);
    const first = page.locator('.palette-item').first();
    await first.waitFor({ state: 'visible' });
    if (expectedTitle) {
      const text = await first.locator('.palette-item-title').innerText();
      assert.equal(text.trim(), expectedTitle, `Expected top command "${expectedTitle}", got "${text}" for query "${query}"`);
    }
    await page.keyboard.press('Enter');
    await page.waitForSelector('.palette-backdrop[hidden]', { state: 'attached' });
  }

  async function step(name, fn) {
    const t0 = Date.now();
    await fn();
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  }

  console.log('Running Folio E2E tests against built dist/...');

  await step('Load home screen & verify Esc closes palette even without input focus', async () => {
    await page.goto(URL, { waitUntil: 'networkidle' });
    await openPalette();
    // Blur input intentionally, then press Escape
    await page.evaluate(() => document.querySelector('.palette-input')?.blur());
    await page.keyboard.press('Escape');
    const isHidden = await page.locator('.palette-backdrop').isHidden();
    assert.equal(isHidden, true, 'Escape should close palette even when input is blurred');
  });

  await step('Open Sample Interactive Form via palette & verify rendered canvases + fields', async () => {
    await runCommand('sample', 'Open Sample Interactive Form');
    await page.waitForSelector('.pdf-page');
    await page.waitForSelector('.pdf-form-input');
    // Wait until page 1 canvas actually painted non-empty visible content
    await page.waitForFunction(() => {
      const c = document.querySelector('.pdf-page canvas:not(.is-pending)');
      if (!c || c.width < 100 || c.height < 100 || getComputedStyle(c).opacity !== '1') return false;
      const d = c.getContext('2d').getImageData(0, 0, c.width, Math.min(200, c.height)).data;
      let nonWhite = 0;
      for (let i = 0; i < d.length; i += 16) {
        if (d[i] < 245 || d[i + 1] < 245 || d[i + 2] < 245) nonWhite++;
      }
      return nonWhite > 50;
    });
    assert.equal(await page.locator('.pdf-page').count(), 2);
    assert.equal(await page.locator('.thumb-card').count(), 2);
    assert.ok((await page.locator('.pdf-form-input, .pdf-form-checkbox').count()) >= 7, 'AcroForm fields should render');
    assert.ok((await page.locator('.detected-input, .detected-checkbox').count()) >= 2, 'Auto-detected fields should render');

    // Verify native PDF text selection works across single-line & multi-line drags with ZERO stray (0,0) rects!
    await page.waitForSelector('.pdf-page .pdf-text-layer span');
    const titleSpanBox = await page.evaluate(() => {
      const spans = Array.from(document.querySelectorAll('.pdf-page:first-child .pdf-text-layer span'));
      const l1 = spans.find((s) => (s.textContent || '').includes('PROJECT HANDOFF'));
      const l2 = spans.find((s) => (s.textContent || '').includes('Sample interactive'));
      if (!l1 || !l2) return null;
      const r1 = l1.getBoundingClientRect();
      const r2 = l2.getBoundingClientRect();
      return {
        x: r1.left,
        y: (r1.top + r1.bottom) / 2,
        top: r1.top,
        bottom: r1.bottom,
        endX: r1.right,
        line2EndX: r2.left + r2.width * 0.45,
        line2Y: (r2.top + r2.bottom) / 2,
        line2Bottom: r2.bottom,
      };
    });
    assert.ok(titleSpanBox, 'Text layer should render selectable PDF text spans');
    await page.mouse.move(titleSpanBox.x + 1, titleSpanBox.y);
    await page.mouse.down();
    await page.mouse.move(titleSpanBox.endX - 1, titleSpanBox.y, { steps: 8 });
    await page.mouse.up();
    const singleSel = await page.evaluate(() => {
      const sel = window.getSelection();
      const rects = sel && sel.rangeCount > 0
        ? Array.from(sel.getRangeAt(0).getClientRects()).map((r) => ({ top: r.top, bottom: r.bottom, width: r.width, height: r.height }))
        : [];
      return { text: sel?.toString() || '', rects };
    });
    assert.ok(singleSel.text.includes('PROJECT HANDOFF'), `Expected selected PDF text to include "PROJECT HANDOFF", got "${singleSel.text}"`);
    for (const r of singleSel.rects) {
      if (r.width < 0.5 || r.height < 0.5) continue;
      assert.ok(r.top >= titleSpanBox.top - 12 && r.bottom <= titleSpanBox.bottom + 12, `Stray single-line selection rect: ${JSON.stringify(r)}`);
    }

    // Drag across 2 lines ("PROJECT ... Sample interactive") and verify newlines + zero stray rects
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await page.mouse.move(titleSpanBox.x + 1, titleSpanBox.y);
    await page.mouse.down();
    await page.mouse.move(titleSpanBox.line2EndX - 1, titleSpanBox.line2Y, { steps: 10 });
    await page.mouse.up();
    const multiSel = await page.evaluate(() => {
      const sel = window.getSelection();
      const rects = sel && sel.rangeCount > 0
        ? Array.from(sel.getRangeAt(0).getClientRects()).map((r) => ({ top: r.top, bottom: r.bottom, width: r.width, height: r.height }))
        : [];
      return { text: sel?.toString() || '', rects };
    });
    assert.ok(multiSel.text.includes('PROJECT HANDOFF') && multiSel.text.includes('\n') && multiSel.text.includes('Sample'), `Expected multi-line selection with newline, got ${JSON.stringify(multiSel.text)}`);
    for (const r of multiSel.rects) {
      if (r.width < 0.5 || r.height < 0.5) continue;
      assert.ok(r.top >= titleSpanBox.top - 12 && r.bottom <= titleSpanBox.line2Bottom + 12, `Stray multi-line selection rect: ${JSON.stringify(r)}`);
    }
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // Verify canvas is locked 1:1 with the .pdf-page wrapper (never desynced from form/overlay layers)
    const alignment = await page.evaluate(() => {
      const p = document.querySelector('.pdf-page').getBoundingClientRect();
      const c = document.querySelector('.pdf-page canvas').getBoundingClientRect();
      return { dw: Math.abs(p.width - c.width), dh: Math.abs(p.height - c.height) };
    });
    assert.ok(alignment.dw <= 1 && alignment.dh <= 1, `Canvas must match page wrapper 1:1, got diff ${JSON.stringify(alignment)}`);
  });

  await step('Fill AcroForm fields & auto-detected flat field on page 2', async () => {
    await page.fill('.pdf-form-input[data-field-name="full_name"]', 'Jane Doe');
    await page.selectOption('.pdf-form-select[data-field-name="role"]', 'Founder');
    await page.locator('.pdf-form-checkbox[data-field-name="check_palette"]').check();

    // Scroll to page 2 and type into an auto-detected blank line + click auto-detected checkbox
    const page2 = page.locator('.pdf-page').nth(1);
    await page2.scrollIntoViewIfNeeded();
    await page2.locator('.detected-input').first().waitFor({ state: 'visible' });
    assert.equal(await page2.locator('.detected-input').count(), 4, 'Page 2 must detect all 4 text/textarea blanks including inline underscore runs');
    assert.equal(await page2.locator('.detected-checkbox').count(), 2, 'Page 2 must detect both checkboxes');
    await page2.locator('.detected-input').first().fill('Vlad Kovac');
    const detCb = page2.locator('.detected-checkbox').first();
    await detCb.click();
    assert.equal(await detCb.getAttribute('aria-pressed'), 'true', 'Auto-detected checkbox must visibly toggle to checked on click');
    assert.equal(await detCb.locator('svg').count(), 1, 'Auto-detected checkbox must render checkmark SVG immediately');
    assert.equal(await page.locator('[data-undo]').isDisabled(), false, 'Undo must be enabled after editing auto-detected fields');

    // Verify no duplicate category headers in the command palette
    await openPalette();
    const groups = await page.locator('.palette-group').allInnerTexts();
    assert.equal(new Set(groups).size, groups.length, `Duplicate palette group headers found: ${groups.join(', ')}`);
    await page.keyboard.press('Escape');

    // Return to top of page 1
    await page.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      if (sc) sc.scrollTop = 0;
    });
    await page.waitForTimeout(150);
    assert.equal(await page.locator('.thumb-card').first().evaluate((el) => el.classList.contains('is-active')), true, 'Page 1 must be active when viewing Page 1');
  });

  await step('Run all editing tools via palette (Text, Date, Check, Sign, Highlight, Whiteout, Draw)', async () => {
    const p1 = page.locator('.pdf-page').first();
    const box = await p1.boundingBox();
    assert.ok(box);

    // Text tool:
    // 1) Clicking Red dot, Bold, A+, A- BEFORE typing must keep the empty text box alive & focused!
    await runCommand('Add Text', 'Add Text');
    await page.mouse.click(box.x + 12, box.y + box.height * 0.14);
    const pillBox = await p1.locator('.overlay-item.is-text .overlay-pill').boundingBox();
    const viewerBox = await page.locator('.viewer-scroll').boundingBox();
    assert.ok(pillBox && viewerBox && pillBox.x >= viewerBox.x, `Selection pill must clamp inside viewport, got pill.x=${pillBox?.x} vs viewer.x=${viewerBox?.x}`);

    await p1.locator('.overlay-item.is-text .pill-dot[data-color="#dc2626"]').click();
    assert.equal(await p1.locator('.overlay-item.is-text').count(), 1, 'Clicking Red dot on an empty text box must NOT delete it');
    await p1.locator('.overlay-item.is-text .pill-btn[title="Toggle bold"]').click();
    await p1.locator('.overlay-item.is-text .pill-btn[title="Larger font"]').click();
    await p1.locator('.overlay-item.is-text .pill-btn[title="Larger font"]').click();
    await p1.locator('.overlay-item.is-text .pill-btn[title="Smaller font"]').click();
    // Focus must still be inside the text editor so typing works immediately!
    await page.keyboard.type('Approved Note');
    const textStyle = await p1.locator('.overlay-item.is-text .overlay-text-edit').evaluate((el) => ({
      text: el.innerText,
      color: el.style.color,
      weight: el.style.fontWeight,
      fontSize: parseFloat(el.style.fontSize),
    }));
    assert.equal(textStyle.text, 'Approved Note', 'Typing after clicking pill style buttons must go straight into the text box');
    assert.equal(textStyle.weight, 'bold', 'Bold must be applied');
    assert.ok(textStyle.color.includes('220'), `Red color must be applied, got ${textStyle.color}`);
    assert.ok(textStyle.fontSize >= 14.5, `Font size should have grown to ~15px, got ${textStyle.fontSize}`);
    await page.mouse.click(box.x + 10, box.y + 10);
    assert.equal(await p1.locator('.overlay-item.is-text').count(), 1);

    // 2) Clicking away from an untouched empty text box should clean it up automatically
    await runCommand('Add Text', 'Add Text');
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.14);
    assert.equal(await p1.locator('.overlay-item.is-text').count(), 2);
    await page.mouse.click(box.x + 10, box.y + 10);
    assert.equal(await p1.locator('.overlay-item.is-text').count(), 1, 'Clicking away from an empty text box should remove it');
    const activeAfterClickOff = await page.evaluate(() => ({
      editing: Boolean(document.querySelector('.overlay-text-edit.is-editing')),
      activeIsEditable: Boolean((document.activeElement)?.isContentEditable),
    }));
    assert.equal(activeAfterClickOff.editing, false, 'Clicking off text box must exit editing state');
    assert.equal(activeAfterClickOff.activeIsEditable, false, 'Clicking off text box must blur active contentEditable');

    // 3) Clicking off a filled form input onto the page must immediately blur it
    const nameInput = p1.locator('.pdf-form-input[data-field-name="full_name"]');
    await nameInput.click();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-field-name')), 'full_name');
    await page.mouse.click(box.x + 10, box.y + 10);
    assert.notEqual(
      await page.evaluate(() => document.activeElement?.getAttribute('data-field-name')),
      'full_name',
      'Clicking off a form field onto the PDF page must blur it'
    );

    assert.equal(
      await page.locator('.thumb-badge').count(),
      0,
      'Sidebar thumbnails should not show confusing unlabeled purple badge counts'
    );

    // Date tool
    await runCommand('Stamp Today', 'Stamp Today’s Date');
    await page.mouse.click(box.x + box.width * 0.65, box.y + 180);
    assert.equal(await p1.locator('.overlay-item.is-text').count(), 2);

    // Checkmark tool + test symbol switcher pills (cross, dot, check)
    await runCommand('Place Checkmark', 'Place Checkmark');
    await page.mouse.click(box.x + box.width * 0.85, box.y + 120);
    assert.equal(await p1.locator('.overlay-item.is-check').count(), 1);
    await p1.locator('.overlay-item.is-check .pill-btn[title="cross"]').click();
    assert.equal(await p1.locator('.overlay-item.is-check .overlay-check-svg line').count(), 2, 'Cross pill must render X lines');
    await p1.locator('.overlay-item.is-check .pill-btn[title="dot"]').click();
    assert.equal(await p1.locator('.overlay-item.is-check .overlay-check-svg circle').count(), 1, 'Dot pill must render circle');
    await p1.locator('.overlay-item.is-check .pill-btn[title="check"]').click();
    assert.equal(await p1.locator('.overlay-item.is-check .overlay-check-svg polyline').count(), 1, 'Check pill must render checkmark');

    // Sign tool -> modal -> Esc closes -> reopen via Manage -> Type signature -> place
    await runCommand('Sign Document', 'Sign Document');
    await page.waitForSelector('.sig-dialog');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.sig-dialog').isVisible(), false, 'Escape should close signature modal');

    await runCommand('Create or Switch Signature', 'Create or Switch Signature…');
    await page.click('.sig-tab[data-tab="type"]');
    await page.fill('.sig-type-input', 'Jane Doe');
    await page.click('[data-apply]');
    await page.mouse.click(box.x + box.width * 0.3, box.y + 240);
    await p1.locator('.overlay-item.is-signature').waitFor({ state: 'visible' });

    // Highlight drag — verify selection pill stays crisp at opacity 1 & color switching works
    await runCommand('Highlight', 'Highlight');
    await page.mouse.move(box.x + box.width * 0.12, box.y + 80);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, box.y + 105);
    await page.mouse.up();
    assert.equal(await p1.locator('.overlay-item.is-highlight').count(), 1);
    const hlOpacity = await p1.locator('.overlay-item.is-highlight').evaluate((el) => getComputedStyle(el).opacity);
    assert.equal(hlOpacity, '1', 'Highlight overlay wrapper/pill must stay opacity 1 while fill is translucent');
    await p1.locator('.overlay-item.is-highlight .pill-dot[data-color="#f9a8d4"]').click();
    const hlBg = await p1.locator('.overlay-item.is-highlight .overlay-highlight-fill').evaluate((el) => el.style.background);
    assert.ok(hlBg.includes('249'), `Highlight color dot must update fill color, got ${hlBg}`);

    // Whiteout drag
    await runCommand('Whiteout', 'Whiteout / Cover');
    await page.mouse.move(box.x + box.width * 0.55, box.y + 80);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.72, box.y + 105);
    await page.mouse.up();
    assert.equal(await p1.locator('.overlay-item.is-whiteout').count(), 1);

    // Freehand Draw
    await runCommand('Freehand Draw', 'Freehand Draw');
    await page.mouse.move(box.x + box.width * 0.15, box.y + 320);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.25, box.y + 340);
    await page.mouse.move(box.x + box.width * 0.35, box.y + 315);
    await page.mouse.up();
    assert.equal(await p1.locator('.overlay-item.is-ink').count(), 1);

    // Select, Drag-to-move, Resize handle, Duplicate, Delete, Undo, Redo
    await runCommand('Select / Fill', 'Select / Fill Forms');
    const sigLoc = p1.locator('.overlay-item.is-signature').first();
    await sigLoc.click();
    const sigBefore = await sigLoc.boundingBox();
    assert.ok(sigBefore);
    await page.mouse.move(sigBefore.x + sigBefore.width / 2, sigBefore.y + sigBefore.height / 2);
    await page.mouse.down();
    await page.mouse.move(sigBefore.x + sigBefore.width / 2 + 40, sigBefore.y + sigBefore.height / 2 + 25);
    await page.mouse.up();
    const sigMoved = await sigLoc.boundingBox();
    assert.ok(sigMoved.x > sigBefore.x + 20, 'Dragging overlay must move it');

    const handleBox = await sigLoc.locator('.resize-handle').boundingBox();
    assert.ok(handleBox);
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox.x + handleBox.width / 2 + 35, handleBox.y + handleBox.height / 2 + 20);
    await page.mouse.up();
    const sigResized = await sigLoc.boundingBox();
    assert.ok(sigResized.width > sigMoved.width + 15, 'Dragging resize handle must enlarge overlay');

    const beforeTotal = await p1.locator('.overlay-item').count();
    await p1.locator('.overlay-item.is-check').first().click();
    await runCommand('Duplicate Selected', 'Duplicate Selected Item');
    assert.equal(await p1.locator('.overlay-item').count(), beforeTotal + 1);
    await runCommand('Delete Selected', 'Delete Selected Item');
    assert.equal(await p1.locator('.overlay-item').count(), beforeTotal);
    await runCommand('Undo', 'Undo');
    assert.equal(await p1.locator('.overlay-item').count(), beforeTotal + 1);
    await runCommand('Redo', 'Redo');
    assert.equal(await p1.locator('.overlay-item').count(), beforeTotal);

    // Verify Find searches BOTH user-added Text overlays ("Approved Note") AND filled AcroForm fields ("Jane Doe"),
    // AND updates live when an edited overlay is removed via Undo while Find is still open!
    await page.click('[data-find-trigger]');
    await page.fill('.find-input', 'Approved Note');
    await page.waitForSelector('.search-highlight.is-active', { timeout: 5000 });
    assert.equal((await page.locator('.find-count').innerText()).trim(), '1 / 1', 'Find must match user-added Text overlays');
    await page.fill('.find-input', 'Jane Doe');
    await page.waitForSelector('.search-highlight.is-active', { timeout: 5000 });
    assert.equal((await page.locator('.find-count').innerText()).trim(), '1 / 1', 'Find must match filled AcroForm text inputs');
    await page.click('[data-find-close]');

    // Live Find refresh: place a temporary Text overlay, find it, Undo while Find stays open -> drops to 0 highlights live
    await page.keyboard.press('t');
    await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.62);
    await page.waitForSelector('.overlay-text-edit');
    await page.keyboard.type('LiveFindToken');
    await page.keyboard.press('Escape');
    await page.click('[data-find-trigger]');
    await page.fill('.find-input', 'LiveFindToken');
    await page.waitForSelector('.search-highlight.is-active', { timeout: 5000 });
    assert.equal((await page.locator('.find-count').innerText()).trim(), '1 / 1');
    await page.click('[data-undo]');
    await page.waitForFunction(() => {
      const txt = document.querySelector('.find-count')?.textContent || '';
      return txt.includes('No matches') || txt.includes('0 / 0');
    }, { timeout: 5000 });
    assert.equal(await page.locator('.search-highlight').count(), 0, 'Undoing a matched text overlay must clear highlights live');
    await page.click('[data-find-close]');
  });

  await step('Rotate CW, rapid double-rotate, and Rotate CCW (no duplicate pages, correct aspect ratio)', async () => {
    const getP1Size = () => page.locator('.pdf-page').first().boundingBox();
    const orig = await getP1Size();
    assert.ok(orig.height > orig.width, 'Page 1 starts portrait');

    await runCommand('Rotate Page Clockwise', 'Rotate Page Clockwise');
    await page.waitForFunction(() => {
      const r = document.querySelector('.pdf-page')?.getBoundingClientRect();
      return r && r.width > r.height;
    });
    assert.equal(await page.locator('.pdf-page').count(), 2, 'Page count stays 2 after rotate CW');

    // Verify rotated 90 CW text selection works cleanly along the rotated axis (on unobstructed text)
    await page.waitForSelector('.pdf-page:first-child .pdf-text-layer span');
    const rotSelBox = await page.evaluate(() => {
      const spans = Array.from(document.querySelectorAll('.pdf-page:first-child .pdf-text-layer span'));
      const line = spans.find((s) => (s.textContent || '').includes('Verification Checklist'));
      if (!line) return null;
      const r = line.getBoundingClientRect();
      return { x1: (r.left + r.right) / 2, y1: r.top + 2, x2: (r.left + r.right) / 2, y2: r.bottom - 2 };
    });
    assert.ok(rotSelBox, 'Rotated 90 page must render selectable Verification Checklist span');
    await page.mouse.move(rotSelBox.x1, rotSelBox.y1);
    await page.mouse.down();
    await page.mouse.move(rotSelBox.x2, rotSelBox.y2, { steps: 8 });
    await page.mouse.up();
    const rotSelText = await page.evaluate(() => window.getSelection()?.toString() || '');
    assert.ok(rotSelText.includes('Verification Checklist'), `Rotated 90 text selection failed, got "${rotSelText}"`);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // Rapid double rotate via keyboard shortcut R twice back-to-back to catch race conditions
    await page.keyboard.press('r');
    await page.keyboard.press('r');
    await page.waitForTimeout(250);
    assert.equal(await page.locator('.pdf-page').count(), 2, 'Rapid double-rotate must never duplicate pages');

    // Rotate CCW back to 180, verify 180° actually flips canvas pixels (not stale PageHost reuse!)
    await runCommand('Rotate Page Counter-Clockwise', 'Rotate Page Counter-Clockwise');
    await page.waitForFunction(() => {
      const p = document.querySelector('.pdf-page');
      const r = p?.getBoundingClientRect();
      const c = p?.querySelector('canvas.pdf-canvas:not(.is-pending)');
      return r && r.height > r.width && c && c.height > c.width;
    });
    const flippedInk = await page.evaluate(() => {
      const c = document.querySelector('.pdf-page canvas.pdf-canvas:not(.is-pending)');
      const ctx = c.getContext('2d');
      const top = ctx.getImageData(0, 0, c.width, Math.floor(c.height * 0.25)).data;
      const bot = ctx.getImageData(0, Math.floor(c.height * 0.75), c.width, Math.floor(c.height * 0.25)).data;
      let tInk = 0, bInk = 0;
      for (let i = 0; i < top.length; i += 16) if (top[i] < 180) tInk++;
      for (let i = 0; i < bot.length; i += 16) if (bot[i] < 180) bInk++;
      return { tInk, bInk };
    });
    assert.ok(flippedInk.bInk > flippedInk.tInk * 1.3, `180° rotation must move Page 1 header ink to bottom (${JSON.stringify(flippedInk)})`);

    // Bring back to upright 0°
    await runCommand('Rotate Page Clockwise', 'Rotate Page Clockwise');
    await runCommand('Rotate Page Clockwise', 'Rotate Page Clockwise');
    await page.waitForFunction(() => {
      const r = document.querySelector('.pdf-page')?.getBoundingClientRect();
      return r && r.height > r.width;
    });
    assert.equal(await page.locator('.pdf-page').count(), 2);

    // Rotate non-active Page 2 directly from sidebar while viewing Page 1 -> Page 2 must rotate in main viewer too!
    await page.evaluate(() => document.querySelector('.thumb-card[data-index="1"] [data-rotate]')?.click());
    await page.waitForFunction(() => {
      const r2 = document.querySelector('.pdf-page[data-page-index="1"]')?.getBoundingClientRect();
      return r2 && r2.width > r2.height;
    }, { timeout: 5000 });
    const p1StillPortrait = await page.locator('.pdf-page[data-page-index="0"]').boundingBox();
    assert.ok(p1StillPortrait.height > p1StillPortrait.width, 'Rotating Page 2 must not affect Page 1');
    await runCommand('Undo', 'Undo');
    await page.waitForFunction(() => {
      const r2 = document.querySelector('.pdf-page[data-page-index="1"]')?.getBoundingClientRect();
      return r2 && r2.height > r2.width;
    }, { timeout: 5000 });
  });

  await step('Page navigation, Duplicate Page, Delete Page, and Clear Page Edits', async () => {
    await runCommand('Next Page', 'Next Page');
    await page.waitForTimeout(200);
    await runCommand('Duplicate Current Page', 'Duplicate Current Page');
    await page.waitForFunction(() => document.querySelectorAll('.pdf-page').length === 3);
    assert.equal(await page.locator('.thumb-card').count(), 3);

    await runCommand('Delete Current Page', 'Delete Current Page');
    await page.waitForFunction(() => document.querySelectorAll('.pdf-page').length === 2);

    await runCommand('Previous Page', 'Previous Page');
    await page.waitForTimeout(200);
    const p1CountBefore = await page.locator('.pdf-page').first().locator('.overlay-item').count();
    assert.ok(p1CountBefore >= 5);
    await runCommand('Clear Edits on Current Page', 'Clear Edits on Current Page');
    assert.equal(await page.locator('.pdf-page').first().locator('.overlay-item').count(), 0);
    await runCommand('Undo', 'Undo');
    assert.equal(await page.locator('.pdf-page').first().locator('.overlay-item').count(), p1CountBefore);
  });

  await step('View commands (Zoom In/Out, Actual Size, Fit Width, Sidebar, Detected Fields, Theme)', async () => {
    // Jump to Page 2 and confirm zooming in/out keeps Page 2 active (never jumps back to Page 1!)
    await page.locator('.thumb-card').nth(1).click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('.thumb-card').nth(1).evaluate((el) => el.classList.contains('is-active')), true, 'Clicking Page 2 thumbnail must jump instantly to Page 2');

    await runCommand('Actual Size', 'Actual Size (100%)');
    assert.equal(await page.locator('[data-zoom-fit]').innerText(), '100%');
    await runCommand('Zoom In', 'Zoom In');
    assert.equal(await page.locator('[data-zoom-fit]').innerText(), '115%');
    await page.waitForTimeout(150);
    assert.equal(await page.locator('.thumb-card').nth(1).evaluate((el) => el.classList.contains('is-active')), true, 'Zooming In on Page 2 must stay on Page 2');
    await runCommand('Zoom Out', 'Zoom Out');
    assert.equal(await page.locator('[data-zoom-fit]').innerText(), '100%');
    await page.waitForTimeout(150);
    assert.equal(await page.locator('.thumb-card').nth(1).evaluate((el) => el.classList.contains('is-active')), true, 'Zooming Out on Page 2 must stay on Page 2');

    // Desktop trackpad pinch (ctrlKey wheel) must zoom the PDF (not browser page) and keep Page 2 active
    const canvasWidthBeforeZoomOut = await page.locator('.pdf-page').nth(1).locator('canvas.pdf-canvas').evaluate((c) => c.width);
    const pinchResult = await page.evaluate(() => {
      const el = document.querySelector('.viewer-scroll');
      const r = el.getBoundingClientRect();
      const ev = new WheelEvent('wheel', {
        deltaY: -40,
        ctrlKey: true,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    assert.equal(pinchResult, true, 'Trackpad pinch (ctrl+wheel) must call preventDefault() to stop browser page zoom');
    // Trackpad wheel zoom is rAF-coalesced so 120Hz wheel streams apply once per frame
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const zoomedPct = parseInt(await page.locator('[data-zoom-fit]').innerText(), 10);
    assert.ok(zoomedPct > 110, `Expected trackpad pinch-in to zoom PDF above 110%, got ${zoomedPct}%`);
    await page.waitForTimeout(200);
    const canvasWidthHigh = await page.locator('.pdf-page').nth(1).locator('canvas.pdf-canvas').evaluate((c) => c.width);
    assert.ok(canvasWidthHigh >= canvasWidthBeforeZoomOut, 'Zooming in should sharpen or keep canvas resolution');

    // Zooming OUT via trackpad must NOT downgrade/blur the already-sharp canvas
    await page.evaluate(() => {
      const el = document.querySelector('.viewer-scroll');
      const r = el.getBoundingClientRect();
      el.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: 90,
          ctrlKey: true,
          clientX: r.left + r.width / 2,
          clientY: r.top + r.height / 2,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    await page.waitForTimeout(200);
    const canvasWidthAfterZoomOut = await page.locator('.pdf-page').nth(1).locator('canvas.pdf-canvas').evaluate((c) => c.width);
    assert.equal(canvasWidthAfterZoomOut, canvasWidthHigh, 'Zooming out must keep existing high-res canvas without re-rendering blurry');

    await runCommand('Fit Page to Width', 'Fit Page to Width');
    await page.locator('.thumb-card').first().click();

    await runCommand('Toggle Page Sidebar', 'Toggle Page Sidebar');
    assert.equal(await page.locator('.sidebar').isVisible(), false);
    await runCommand('Toggle Page Sidebar', 'Toggle Page Sidebar');
    assert.equal(await page.locator('.sidebar').isVisible(), true);

    await runCommand('Toggle Bottom Toolbar', 'Toggle Bottom Toolbar');
    assert.equal(await page.locator('.tool-dock').isVisible(), false, 'Bottom toolbar must hide when toggled');
    await page.click('[data-toolbar-toggle]');
    assert.equal(await page.locator('.tool-dock').isVisible(), true, 'Bottom toolbar must reappear on toggle button click');

    // Searching "hide" in palette must surface Sidebar, Bottom Toolbar, and Auto-Detected Fields, all with descriptions
    await openPalette();
    await page.fill('.palette-input', 'hide');
    const hideItems = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.palette-item')).map((el) => ({
        title: el.querySelector('.palette-item-title')?.textContent?.trim(),
        sub: el.querySelector('.palette-item-sub')?.textContent?.trim(),
      }))
    );
    const hideTitles = hideItems.map((i) => i.title);
    assert.ok(hideTitles.includes('Toggle Page Sidebar'), `Expected "hide" to match Toggle Page Sidebar, got ${hideTitles}`);
    assert.ok(hideTitles.includes('Toggle Bottom Toolbar'), `Expected "hide" to match Toggle Bottom Toolbar, got ${hideTitles}`);
    assert.ok(hideItems.every((i) => Boolean(i.sub)), 'Every palette command should have a description subtitle');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.palette-backdrop[hidden]', { state: 'attached' });

    await runCommand('Toggle Auto-Detected', 'Toggle Auto-Detected Text Fields');
    assert.equal(await page.locator('.viewer-scroll').getAttribute('data-detect'), 'off');
    await runCommand('Toggle Auto-Detected', 'Toggle Auto-Detected Text Fields');
    assert.equal(await page.locator('.viewer-scroll').getAttribute('data-detect'), 'on');

    const themeBefore = await page.evaluate(() => document.documentElement.dataset.theme);
    await runCommand('Toggle Light / Dark', 'Toggle Light / Dark Mode');
    const themeAfter = await page.evaluate(() => document.documentElement.dataset.theme);
    assert.notEqual(themeBefore, themeAfter, 'Theme should flip');

    // Find in PDF: open via topbar icon, search across both pages, step to next match, Esc clears highlights
    await page.click('[data-find-trigger]');
    await page.waitForSelector('.find-bar:not([hidden])');
    await page.fill('.find-input', 'Folio');
    await page.waitForFunction(() => document.querySelectorAll('.search-highlight').length >= 3);
    assert.ok((await page.locator('[data-find-count]').innerText()).startsWith('1 / '), 'Find should show 1 / N match count');
    await page.click('[data-find-next]');
    assert.ok((await page.locator('[data-find-count]').innerText()).startsWith('2 / '), 'Next button should advance to match 2');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.find-bar[hidden]', { state: 'attached' });
    assert.equal(await page.locator('.search-highlight').count(), 0, 'Closing Find must clear search highlights');

    // Command palette fallback: typing PDF text ("Handoff") and pressing Enter opens Find directly
    await openPalette();
    await page.fill('.palette-input', 'Handoff');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.find-bar:not([hidden])');
    await page.waitForFunction(() => document.querySelectorAll('.search-highlight.is-active').length === 1);
    await page.click('[data-find-close]');
  });

  await step('Rename Document, Export PDF & Flattened PDF, verify valid PDF bytes', async () => {
    await runCommand('Rename Document', 'Rename Document');
    const focused = await page.evaluate(() => document.activeElement?.classList.contains('doc-title-input'));
    assert.equal(focused, true, 'Rename command should focus document title input');
    await page.fill('.doc-title-input', 'Signed Contract');
    await page.keyboard.press('Enter');

    const [dl1] = await Promise.all([
      page.waitForEvent('download'),
      runCommand('Export PDF', 'Export PDF'),
    ]);
    assert.equal(dl1.suggestedFilename(), 'Signed Contract.pdf');
    const p1Bytes = fs.readFileSync(await dl1.path());
    const parsed1 = await PDFDocument.load(p1Bytes);
    assert.equal(parsed1.getPageCount(), 2);
    assert.equal(parsed1.getForm().getTextField('full_name').getText(), 'Jane Doe');

    const [dl2] = await Promise.all([
      page.waitForEvent('download'),
      runCommand('Export Flattened', 'Export Flattened PDF'),
    ]);
    assert.equal(dl2.suggestedFilename(), 'Signed Contract-flattened.pdf');
    const p2Bytes = fs.readFileSync(await dl2.path());
    const parsed2 = await PDFDocument.load(p2Bytes);
    assert.equal(parsed2.getPageCount(), 2);

    // Export menu -> Print… builds PDF blob iframe and cleans up cleanly on afterprint
    await page.click('[data-export]');
    await page.waitForSelector('.export-menu:not([hidden]) [data-export-item="print"]');
    await page.click('[data-export-item="print"]');
    await page.waitForSelector('iframe.folio-print-frame', { state: 'attached', timeout: 5000 });
    const printCheck = await page.evaluate(async () => {
      const f = document.querySelector('iframe.folio-print-frame');
      const src = f?.getAttribute('src') ?? '';
      let isPdf = false;
      if (src.startsWith('blob:')) {
        const buf = await (await fetch(src)).arrayBuffer();
        const head = new Uint8Array(buf.slice(0, 5));
        isPdf = String.fromCharCode(...head) === '%PDF-';
      }
      return { src, isPdf };
    });
    assert.ok(printCheck.src.startsWith('blob:') && printCheck.isPdf, `Print frame must hold valid PDF blob: ${JSON.stringify(printCheck)}`);
    // Trigger afterprint and confirm cleanup removes the print iframe
    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    await page.waitForFunction(() => !document.querySelector('iframe.folio-print-frame'), undefined, { timeout: 3000 });
  });

  await step('About commands (Star & Report Issue) open expected GitHub URLs', async () => {
    await runCommand('Drop a Star', 'Drop a Star for the Dev');
    await runCommand('Report an Issue', 'Report an Issue');
    const opened = await page.evaluate(() => window.__openedUrls);
    assert.equal(opened[0], 'https://github.com/v2kovac/folio');
    assert.ok(opened[1].startsWith('https://github.com/v2kovac/folio/issues/new?body='));
  });

  await step('Back to Recent Documents, full page reload, verify live thumbnail & IndexedDB persistence', async () => {
    await runCommand('Back to Recent', 'Back to Recent Documents');
    await page.waitForSelector('.recent-card');
    assert.ok((await page.locator('.recent-name').first().innerText()).includes('Signed Contract'));
    const editedThumb = await page.locator('.recent-thumb img').first().getAttribute('src');
    assert.ok(editedThumb && editedThumb.startsWith('data:image/jpeg'), 'Edited doc should have a live thumbnail');

    // Open a fresh unedited sample and confirm its thumbnail differs from the edited doc's thumbnail
    await runCommand('sample', 'Open Sample Interactive Form');
    await page.waitForSelector('.pdf-page');
    await runCommand('Back to Recent', 'Back to Recent Documents');
    await page.waitForSelector('.recent-card');
    const thumbs = await page.locator('.recent-thumb img').evaluateAll((imgs) => imgs.map((i) => i.src));
    assert.equal(thumbs.length, 2);
    assert.notEqual(thumbs[0], thumbs[1], 'Edited document thumbnail must reflect live page 1 edits, not the blank upload');

    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.recent-card');

    // Verify OPFS offloaded immutable PDF binaries out of IndexedDB (so big books open with zero IDB blob copy)
    const opfsCheck = await page.evaluate(async () => {
      if (!navigator.storage?.getDirectory) return { supported: false };
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('folio-db');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const docs = await new Promise((res, rej) => {
        const tx = db.transaction('documents', 'readonly');
        const r = tx.objectStore('documents').getAll();
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      db.close();
      const contract = docs.find((d) => d.name === 'Signed Contract');
      return {
        supported: true,
        opfsCount: contract?.opfsSources?.length ?? 0,
        inlineCount: Object.keys(contract?.sourceDocs ?? {}).length,
      };
    });
    if (opfsCheck.supported) {
      assert.ok(opfsCheck.opfsCount >= 1, `Expected OPFS source offload for Signed Contract, got ${JSON.stringify(opfsCheck)}`);
      assert.equal(opfsCheck.inlineCount, 0, `Expected 0 inline sourceDocs blobs in IndexedDB when OPFS is active, got ${opfsCheck.inlineCount}`);

      // Regression guard: opening the EXACT SAME OPFS PDF simultaneously in 2 tabs must work without OPFS lock failure
      await page.locator('.recent-card', { hasText: 'Signed Contract' }).first().click();
      await page.waitForSelector('.pdf-page canvas', { timeout: 8000 });
      const docUrl = page.url();
      const tab2 = await context.newPage();
      const tab2Errors = [];
      tab2.on('pageerror', (e) => tab2Errors.push(e.message));
      tab2.on('console', (m) => { if (m.type() === 'error') tab2Errors.push(m.text()); });
      await tab2.goto(docUrl, { waitUntil: 'networkidle' });
      await tab2.waitForSelector('.pdf-page canvas', { timeout: 8000 });
      const tab2Pages = await tab2.locator('.pdf-page').count();
      assert.ok(tab2Pages >= 2, `Second tab opening same OPFS PDF simultaneously must render all pages, got ${tab2Pages}`);
      assert.equal(tab2Errors.length, 0, `Second tab opening same OPFS PDF must have 0 errors, got ${JSON.stringify(tab2Errors)}`);
      await tab2.close();
      await page.click('[data-home]');
      await page.waitForSelector('.recent-card');
    }

    // Home page document search: filter, empty state, clear, and palette search
    await page.fill('.recent-search-input', 'Contract');
    assert.equal(await page.locator('.recent-card').count(), 1, 'Home search should filter to matching document');
    assert.equal((await page.locator('.recent-name').first().innerText()).trim(), 'Signed Contract');
    await page.fill('.recent-search-input', 'definitely-not-a-doc');
    assert.equal(await page.locator('.recent-card').count(), 0);
    await page.waitForSelector('.recent-empty');
    await page.click('[data-recent-clear]');
    assert.equal(await page.locator('.recent-card').count(), 2, 'Clearing Home search must restore all documents');

    await page.locator('.recent-card', { hasText: 'Signed Contract' }).first().click();
    await page.waitForSelector('.pdf-form-input[data-field-name="full_name"]');
    assert.equal(await page.locator('.pdf-form-input[data-field-name="full_name"]').inputValue(), 'Jane Doe');
    const ovBeforeUndo = await page.locator('.pdf-page').first().locator('.overlay-item').count();
    assert.ok(ovBeforeUndo >= 5);

    // Cross-session Undo/Redo: undo stack must persist across Home + full reload!
    assert.equal(await page.locator('[data-undo]').isDisabled(), false, 'Undo button must stay enabled across sessions');
    await page.click('[data-undo]');
    await page.waitForTimeout(100);
    await page.click('[data-redo]');
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.pdf-page').first().locator('.overlay-item').count(), ovBeforeUndo, 'Cross-session Undo + Redo must restore exact overlays');

    // Cross-session view state resume: jump to Page 2, zoom to 130%, go Home, reload, reopen -> resumes on Page 2 at 130%!
    await page.locator('.thumb-card').nth(1).click();
    await page.waitForTimeout(120);
    await runCommand('Actual Size', 'Actual Size (100%)');
    await page.click('[data-zoom-in]');
    await page.click('[data-zoom-in]');
    assert.equal(await page.locator('[data-zoom-fit]').innerText(), '130%');
    const savedScrollTop = await page.evaluate(() => document.querySelector('.viewer-scroll').scrollTop);
    assert.ok(savedScrollTop > 400, `Expected scrolled onto Page 2 before leaving, got scrollTop=${savedScrollTop}`);

    await page.click('[data-home]');
    await page.waitForSelector('.recent-card');
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.recent-card');
    await page.locator('.recent-card', { hasText: 'Signed Contract' }).first().click();
    await page.waitForSelector('.pdf-page[data-page-index="1"] canvas:not(.is-pending)');
    assert.equal(await page.locator('[data-zoom-fit]').innerText(), '130%', 'Reopening doc on same viewport must resume saved zoom');
    assert.equal(
      await page.locator('.thumb-card').nth(1).evaluate((el) => el.classList.contains('is-active')),
      true,
      'Reopening doc must resume directly on Page 2'
    );
    const resumedScrollTop = await page.evaluate(() => document.querySelector('.viewer-scroll').scrollTop);
    assert.ok(Math.abs(resumedScrollTop - savedScrollTop) < 40, `Expected resumed scrollTop ~${savedScrollTop}, got ${resumedScrollTop}`);

    // Return to Page 1 + Fit Width so URL routing check verifies Page 1 form cleanly
    await page.locator('.thumb-card').first().click();
    await runCommand('Fit Page to Width', 'Fit Page to Width');
    await page.waitForSelector('.pdf-form-input[data-field-name="full_name"]');

    // URL routing: open doc sets ?doc=<id>, reload stays in the same doc, Back returns to Home, Forward re-opens it
    assert.ok(new globalThis.URL(page.url()).searchParams.get('doc'), 'Opening a doc must set ?doc=<id> in URL');
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.pdf-form-input[data-field-name="full_name"]');
    assert.equal(await page.locator('.pdf-form-input[data-field-name="full_name"]').inputValue(), 'Jane Doe', 'Reloading /?doc=<id> must restore the open doc');
    await page.goBack();
    await page.waitForSelector('.recent-card');
    assert.equal(new globalThis.URL(page.url()).searchParams.get('doc'), null, 'Browser Back must return to Home (/)');
    await page.goForward();
    await page.waitForSelector('.pdf-form-input[data-field-name="full_name"]');
    assert.equal(await page.locator('.pdf-form-input[data-field-name="full_name"]').inputValue(), 'Jane Doe', 'Browser Forward must reopen the doc');

    // Open a second tab concurrently while the first tab holds folio-db open: recent docs & saving must never block
    const tab2 = await context.newPage();
    await tab2.goto(URL, { waitUntil: 'networkidle' });
    await tab2.waitForSelector('.recent-card', { timeout: 5000 });
    assert.ok((await tab2.locator('.recent-card').count()) >= 2, 'Second tab must read recent docs without blocking');
    await tab2.click('[data-sample]');
    await tab2.waitForSelector('.pdf-page');
    await tab2.waitForFunction(() => document.querySelector('[data-save-badge]')?.textContent === 'Saved', { timeout: 5000 });
    await tab2.close();
  });

  await Promise.all([
    step('Transition from previous IndexedDB schema (v1 held open in old tab + multi-doc + v2)', async () => {
    // Build a tiny real PDF with one AcroForm field to seed into an older folio-db
    const legacyPdf = await PDFDocument.create();
    const lp = legacyPdf.addPage([612, 792]);
    const lf = legacyPdf.getForm().createTextField('legacy_name');
    lf.addToPage(lp, { x: 72, y: 680, width: 200, height: 24 });
    lf.setFontSize(11);
    const legacyBytes = Array.from(await legacyPdf.save());

    // Case 1: v1 DB with 3 docs, held OPEN in another tab with NO onversionchange (simulating an old client)
    const v1Ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await v1Ctx.route(`${URL}__seed`, (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>seed</body></html>' })
    );
    const oldTab = await v1Ctx.newPage();
    await oldTab.goto(`${URL}__seed`);
    await oldTab.evaluate((bytes) => new Promise((resolve, reject) => {
      const req = indexedDB.open('folio-db', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('documents', { keyPath: 'id' }).createIndex('updatedAt', 'updatedAt');
        db.createObjectStore('signatures', { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
      };
      req.onsuccess = () => {
        const db = req.result;
        window.__heldV1Db = db; // Keep open with no onversionchange
        const tx = db.transaction('documents', 'readwrite');
        const store = tx.objectStore('documents');
        const buf = new Uint8Array(bytes).buffer;
        for (let i = 1; i <= 3; i++) {
          store.put({
            id: `legacy_${i}`,
            name: `Legacy Doc ${i}`,
            createdAt: Date.now() - i * 10000,
            updatedAt: Date.now() - i * 10000,
            thumbnailDataUrl: '',
            sourceDocs: { [`src_${i}`]: buf.slice(0) },
            pages: [{ id: `pg_${i}`, docId: `src_${i}`, sourcePageIndex: 0, rotation: 0 }],
            formValues: i === 1 ? { legacy_name: 'Legacy User' } : {},
            overlays: [],
          });
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    }), legacyBytes);

    const newTab = await v1Ctx.newPage();
    newTab.on('pageerror', (err) => pageErrors.push(`v1-upgrade: ${err.message}`));
    newTab.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`v1-upgrade: ${msg.text()}`);
    });
    await newTab.goto(URL, { waitUntil: 'networkidle' });
    await newTab.waitForSelector('.recent-card', { timeout: 5000 });
    const names = await newTab.locator('.recent-name').allInnerTexts();
    assert.deepEqual(names, ['Legacy Doc 1', 'Legacy Doc 2', 'Legacy Doc 3'], 'All 3 legacy v1 docs must load');

    // Open Legacy Doc 1 and confirm it stays open with saved form data intact
    await newTab.locator('.recent-card', { hasText: 'Legacy Doc 1' }).first().click();
    await newTab.waitForSelector('.pdf-form-input[data-field-name="legacy_name"]', { timeout: 5000 });
    assert.equal(await newTab.locator('.pdf-form-input[data-field-name="legacy_name"]').inputValue(), 'Legacy User');
    await newTab.waitForTimeout(200);
    assert.equal(await newTab.locator('.editor-shell').isVisible(), true, 'Opened legacy doc must stay open');

    // Return Home, open a new Sample Form, and verify it saves promptly (never stuck Saving...)
    await newTab.click('[data-home]');
    await newTab.waitForSelector('.recent-card');
    await newTab.click('[data-sample]');
    await newTab.waitForSelector('.pdf-page');
    await newTab.waitForFunction(() => document.querySelector('[data-save-badge]')?.textContent === 'Saved', { timeout: 5000 });
    await v1Ctx.close();

    // Case 2: Existing v2 DB (from earlier v26) opens cleanly without VersionError
    const v2Ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await v2Ctx.route(`${URL}__seed`, (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>seed</body></html>' })
    );
    const v2Seed = await v2Ctx.newPage();
    await v2Seed.goto(`${URL}__seed`);
    await v2Seed.evaluate((bytes) => new Promise((resolve, reject) => {
      const req = indexedDB.open('folio-db', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('documents', { keyPath: 'id' }).createIndex('updatedAt', 'updatedAt');
        db.createObjectStore('summaries', { keyPath: 'id' }).createIndex('updatedAt', 'updatedAt');
        db.createObjectStore('signatures', { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('documents', 'readwrite');
        const buf = new Uint8Array(bytes).buffer;
        tx.objectStore('documents').put({
          id: 'v2_doc',
          name: 'Existing V2 Doc',
          createdAt: Date.now() - 5000,
          updatedAt: Date.now() - 5000,
          thumbnailDataUrl: '',
          sourceDocs: { src_v2: buf },
          pages: [{ id: 'pg_v2', docId: 'src_v2', sourcePageIndex: 0, rotation: 0 }],
          formValues: {},
          overlays: [],
        });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    }), legacyBytes);

    const v2App = await v2Ctx.newPage();
    v2App.on('pageerror', (err) => pageErrors.push(`v2-upgrade: ${err.message}`));
    v2App.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`v2-upgrade: ${msg.text()}`);
    });
    await v2App.goto(URL, { waitUntil: 'networkidle' });
    await v2App.waitForSelector('.recent-card', { timeout: 5000 });
    assert.equal(await v2App.locator('.recent-name').first().textContent(), 'Existing V2 Doc');
    await v2Ctx.close();
    }),
    step('PDF link annotations (TOC GoTo, named dest Y-offset, external URI, unsafe scheme filter, rotated link)', async () => {
    const linkPdf = await PDFDocument.create();
    const font = await linkPdf.embedFont(StandardFonts.Helvetica);
    const p1 = linkPdf.addPage([612, 792]);
    const p2 = linkPdf.addPage([612, 792]);
    const p3 = linkPdf.addPage([612, 792]);
    p1.drawText('TABLE OF CONTENTS', { x: 72, y: 740, size: 16, font });
    p1.drawText('Jump to Chapter 3 Top', { x: 72, y: 690, size: 12, font });
    p1.drawText('Jump to Chapter 3 Middle', { x: 72, y: 650, size: 12, font });
    p1.drawText('External Freud Reference', { x: 72, y: 610, size: 12, font });
    p1.drawText('Selectable Plain Text Outside Links', { x: 72, y: 520, size: 12, font });
    p2.drawText('CHAPTER 2', { x: 72, y: 740, size: 16, font });
    p3.drawText('CHAPTER 3 TOP', { x: 72, y: 740, size: 16, font });
    p3.drawText('CHAPTER 3 MIDDLE SECTION', { x: 72, y: 380, size: 16, font });

    // Named destination pointing to Page 3 at y = 380 (middle of page)
    const namedDestArr = linkPdf.context.obj([p3.ref, PDFName.of('XYZ'), 0, 380, 0]);
    const destsTree = linkPdf.context.obj({ Names: [PDFString.of('chap3_mid'), namedDestArr] });
    linkPdf.catalog.set(PDFName.of('Names'), linkPdf.context.obj({ Dests: destsTree }));

    const aTop = linkPdf.context.register(
      linkPdf.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [70, 685, 260, 708],
        Dest: [p3.ref, PDFName.of('Fit')],
      })
    );
    const aMid = linkPdf.context.register(
      linkPdf.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [70, 645, 260, 668],
        A: { Type: 'Action', S: 'GoTo', D: PDFString.of('chap3_mid') },
      })
    );
    const aUri = linkPdf.context.register(
      linkPdf.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [70, 605, 260, 628],
        A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com/freud') },
      })
    );
    const aBad = linkPdf.context.register(
      linkPdf.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [70, 565, 260, 588],
        A: { Type: 'Action', S: 'URI', URI: PDFString.of('javascript:alert(1)') },
      })
    );
    p1.node.set(PDFName.of('Annots'), linkPdf.context.obj([aTop, aMid, aUri, aBad]));
    const linkPdfBytes = Buffer.from(await linkPdf.save());

    const linkCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const linkPage = await linkCtx.newPage();
    linkPage.on('pageerror', (err) => pageErrors.push(`links: ${err.message}`));
    await linkPage.goto(URL, { waitUntil: 'networkidle' });
    await linkPage.setInputFiles('#file-open-input', {
      name: 'freud-links.pdf',
      mimeType: 'application/pdf',
      buffer: linkPdfBytes,
    });
    await linkPage.waitForSelector('.pdf-page[data-page-index="0"] .pdf-link-hotspot', { timeout: 6000 });

    const hotspots = await linkPage.evaluate(() =>
      Array.from(document.querySelectorAll('.pdf-page[data-page-index="0"] .pdf-link-hotspot')).map((el) => ({
        tag: el.tagName,
        href: el.getAttribute('href'),
        target: el.getAttribute('target'),
        rel: el.getAttribute('rel'),
        dest: el.getAttribute('data-dest-page-index'),
        left: parseFloat(el.style.left),
        top: parseFloat(el.style.top),
      }))
    );
    assert.equal(hotspots.length, 3, `Expected 3 safe links (javascript: filtered out), got ${JSON.stringify(hotspots)}`);
    const ext = hotspots.find((h) => h.tag === 'A');
    assert.equal(ext?.href, 'https://example.com/freud');
    assert.equal(ext?.target, '_blank');
    assert.equal(ext?.rel, 'noopener noreferrer');
    assert.equal(hotspots.filter((h) => h.tag === 'BUTTON' && h.dest === '2').length, 2, 'Both direct /Dest and named GoTo must target Page 3');

    // Click direct /Dest link (index 0) -> jumps to Page 3 top
    await linkPage.locator('.pdf-page[data-page-index="0"] button.pdf-link-hotspot').nth(0).click();
    await linkPage.waitForFunction(() => {
      const c = document.querySelector('.pdf-page[data-page-index="2"] canvas:not(.is-pending)');
      return c && c.width > 100 && getComputedStyle(c).opacity === '1';
    }, { timeout: 6000 });
    const scrollTopP3Top = await linkPage.evaluate(() => document.querySelector('.viewer-scroll').scrollTop);

    // Return to Page 1 & click named-dest middle link (index 1) -> scrolls deeper into Page 3!
    await linkPage.locator('.thumb-card[data-index="0"]').click();
    await linkPage.waitForSelector('.pdf-page[data-page-index="0"] button.pdf-link-hotspot');
    await linkPage.locator('.pdf-page[data-page-index="0"] button.pdf-link-hotspot').nth(1).click();
    await linkPage.waitForTimeout(150);
    const scrollTopP3Mid = await linkPage.evaluate(() => document.querySelector('.viewer-scroll').scrollTop);
    assert.ok(scrollTopP3Mid > scrollTopP3Top + 150, `Named dest Y-offset link should scroll deeper into Page 3 (${scrollTopP3Top} -> ${scrollTopP3Mid})`);

    // Return to Page 1 -> verify text selection outside link rects still works cleanly
    await linkPage.locator('.thumb-card[data-index="0"]').click();
    await linkPage.waitForSelector('.pdf-page[data-page-index="0"] .pdf-text-layer span');
    const plainBox = await linkPage.evaluate(() => {
      const span = Array.from(document.querySelectorAll('.pdf-page[data-page-index="0"] .pdf-text-layer span')).find(
        (s) => (s.textContent || '').includes('Selectable Plain Text')
      );
      if (!span) return null;
      const r = span.getBoundingClientRect();
      return { x1: r.left + 2, y: (r.top + r.bottom) / 2, x2: r.right - 2 };
    });
    assert.ok(plainBox);
    await linkPage.mouse.move(plainBox.x1, plainBox.y);
    await linkPage.mouse.down();
    await linkPage.mouse.move(plainBox.x2, plainBox.y, { steps: 6 });
    await linkPage.mouse.up();
    const selPlain = await linkPage.evaluate(() => window.getSelection()?.toString() || '');
    assert.ok(selPlain.includes('Selectable Plain Text'), `Link layer must not block text selection, got "${selPlain}"`);

    // Rotate Page 1 90° CW -> verify link hotspot moves to rotated coordinates AND clicking it still jumps to Page 3!
    const beforeLeft = hotspots[0].left;
    await linkPage.keyboard.press('r');
    await linkPage.waitForFunction(() => {
      const r = document.querySelector('.pdf-page[data-page-index="0"]')?.getBoundingClientRect();
      const btn = document.querySelector('.pdf-page[data-page-index="0"] button.pdf-link-hotspot');
      return r && r.width > r.height && Boolean(btn);
    }, { timeout: 5000 });
    const rotLeft = await linkPage.evaluate(() =>
      parseFloat(document.querySelector('.pdf-page[data-page-index="0"] button.pdf-link-hotspot').style.left)
    );
    assert.ok(rotLeft > beforeLeft + 50, `Rotating Page 1 90° CW must rotate link hotspot to right side (${beforeLeft}% -> ${rotLeft}%)`);
    await linkPage.locator('.pdf-page[data-page-index="0"] button.pdf-link-hotspot').first().click();
    await linkPage.waitForTimeout(150);
    const activeAfterRotClick = await linkPage.locator('.thumb-card[data-index="2"]').evaluate((el) => el.classList.contains('is-active'));
    assert.equal(activeAfterRotClick, true, 'Clicking a rotated internal link must still jump to Page 3');

    await linkCtx.close();
    }),
    step('Mobile viewport (390x844, ~62% zoom): detected inputs stay inside bounds & never overflow underline', async () => {
    const mobCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const mobPage = await mobCtx.newPage();
    mobPage.on('pageerror', (err) => pageErrors.push(`mobile: ${err.message}`));
    await mobPage.goto(URL, { waitUntil: 'networkidle' });
    assert.equal(await mobPage.locator('[data-theme-toggle]').isVisible(), true, 'Theme toggle should be visible on mobile Home screen');
    await mobPage.click('[data-sample]');
    await mobPage.waitForSelector('.pdf-form-input');
    assert.equal(await mobPage.locator('[data-theme-toggle]').isVisible(), false, 'Theme toggle should hide inside open doc on mobile to keep topbar clean');
    assert.equal(await mobPage.locator('[data-find-trigger]').isVisible(), true, 'Find button should be visible inside open doc on mobile');

    const p2 = mobPage.locator('.pdf-page').nth(1);
    await p2.scrollIntoViewIfNeeded();
    await p2.locator('.detected-input').first().waitFor({ state: 'visible' });
    await p2.locator('.detected-input').first().fill('Abc');
    assert.equal(await p2.locator('.detected-input').first().inputValue(), 'Abc', 'Detected input value must persist');

    // Also test switching straight from an active text overlay on Page 1 into a Page 2 detected field (must not drop focus/value!)
    const p1 = mobPage.locator('.pdf-page').first();
    await p1.scrollIntoViewIfNeeded();
    const p1Box = await p1.boundingBox();
    await mobPage.click('.dock-btn[data-tool-id="text"]');
    await mobPage.mouse.click(p1Box.x + 20, p1Box.y + p1Box.height * 0.2);
    await mobPage.keyboard.type('Overlay Text');
    await p2.scrollIntoViewIfNeeded();
    await p2.locator('.detected-input').nth(1).fill('2026-12-28');
    assert.equal(await p2.locator('.detected-input').nth(1).inputValue(), '2026-12-28', 'Typing into detected field directly from active text overlay must not be dropped');

    // Every detected input must fit strictly inside its wrapper (no downward overflow over the underline)
    const overflows = await p2.evaluate(() => {
      const bad = [];
      for (const wrap of document.querySelectorAll('.pdf-page:nth-child(2) .detected-field-wrap')) {
        const input = wrap.querySelector('.detected-input');
        if (!input) continue;
        const wr = wrap.getBoundingClientRect();
        const ir = input.getBoundingClientRect();
        if (ir.height > wr.height + 1.5 || ir.bottom > wr.bottom + 1.5) {
          bad.push({ wrapH: wr.height, inputH: ir.height, diff: ir.bottom - wr.bottom });
        }
      }
      return bad;
    });
    assert.deepEqual(overflows, [], `Detected inputs overflowed their box at mobile zoom: ${JSON.stringify(overflows)}`);
    await mobCtx.close();
    }),
  ]);

  await step('Performance regression suite: 1,000-page dense book on 4x-throttled mobile (open, scroll, zoom, search typing, zero black-flash)', async () => {
    // Generate a 1,000-page dense serif PDF cleanly in ~100ms
    const base = await PDFDocument.create();
    const font = await base.embedFont(StandardFonts.TimesRoman);
    const tplCount = 20;
    for (let t = 0; t < tplCount; t++) {
      const p = base.addPage([612, 792]);
      p.drawText(`CHAPTER ${t + 1} — PERFORMANCE REGRESSION BOOK`, { x: 64, y: 730, size: 13, font });
      for (let line = 0; line < 28; line++) {
        const kw = t === 7 && line === 10 ? ' professor of philology and psychoanalysis ' : ' ';
        p.drawText(`Line ${line + 1}: The interpretation of dreams${kw}shapes human memory and thought.`, {
          x: 64,
          y: 695 - line * 20,
          size: 10.5,
          font,
        });
      }
    }
    const src = await PDFDocument.load(await base.save());
    const book = await PDFDocument.create();
    const copied = await book.copyPages(src, Array.from({ length: 1000 }, (_, i) => i % tplCount));
    for (const p of copied) book.addPage(p);
    const bookBytes = Buffer.from(await book.save());

    const perfCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
    });
    const perfPage = await perfCtx.newPage();
    perfPage.on('pageerror', (err) => pageErrors.push(`perf: ${err.message}`));
    const cdp = await perfCtx.newCDPSession(perfPage);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await perfPage.goto(URL, { waitUntil: 'networkidle' });

    // 1) Open 1,000-page book & check initial paint + bounded DOM/canvases (zero 0x0 canvases!)
    const tOpen = Date.now();
    await perfPage.setInputFiles('#file-open-input', {
      name: 'perf-book-1000.pdf',
      mimeType: 'application/pdf',
      buffer: bookBytes,
    });
    await perfPage.waitForFunction(() => {
      const c = document.querySelector('.pdf-page canvas:not(.is-pending)');
      return c && c.width > 100 && c.height > 100 && getComputedStyle(c).opacity === '1';
    }, { timeout: 8000 });
    const openMs = Date.now() - tOpen;
    assert.ok(openMs < 2000, `1,000-page mobile open took ${openMs}ms (budget < 2000ms under 4x CPU)`);

    const openStats = await perfPage.evaluate(() => {
      const canvases = Array.from(document.querySelectorAll('.pdf-page canvas, .thumb-card canvas'));
      return {
        totalPages: Number(document.querySelector('.viewer-stack')?.getAttribute('data-total-pages') || 0),
        mountedPages: document.querySelectorAll('.pdf-page').length,
        canvases: canvases.length,
        zeroCanvases: canvases.filter((c) => c.width === 0 || c.height === 0).length,
        stages: document.querySelectorAll('.pdf-stage').length,
        thumbs: document.querySelectorAll('.thumb-card').length,
      };
    });
    assert.equal(openStats.totalPages, 1000);
    assert.ok(openStats.mountedPages <= 30, `Virtualized viewer must keep mounted .pdf-page nodes O(1), got ${openStats.mountedPages}`);
    assert.equal(openStats.zeroCanvases, 0, 'Must never leave 0x0 canvases in DOM (causes WebKit black flashes)');
    assert.ok(openStats.canvases <= 20, `Canvas count must stay bounded, got ${openStats.canvases}`);
    assert.ok(openStats.stages <= 20, `Mounted stage count must stay bounded, got ${openStats.stages}`);
    assert.equal(openStats.thumbs, 0, 'Collapsed mobile sidebar must defer building 1,000 thumbnail cards');

    // 2) Fast scroll jumps across 1,000 pages: zero 0x0 canvases mid-scroll & bounded eviction
    for (const targetIdx of [120, 480, 920]) {
      const tJump = Date.now();
      await perfPage.evaluate((idx) => {
        const sc = document.querySelector('.viewer-scroll');
        if (sc) sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * (idx / 999));
      }, targetIdx);
      const midZero = await perfPage.evaluate(
        () => Array.from(document.querySelectorAll('.pdf-page canvas, .thumb-card canvas')).filter((c) => c.width === 0 || c.height === 0).length
      );
      assert.equal(midZero, 0, `Mid-scroll at page ${targetIdx + 1} must have 0 unrendered 0x0 canvases`);
      await perfPage.waitForFunction((idx) => {
        const c = document.querySelector(`.pdf-page[data-page-index="${idx}"] canvas:not(.is-pending)`);
        return c && c.width > 100 && c.height > 100 && getComputedStyle(c).opacity === '1';
      }, targetIdx, { timeout: 6000 });
      const jumpMs = Date.now() - tJump;
      assert.ok(jumpMs < 1000, `Scroll jump to page ${targetIdx + 1} took ${jumpMs}ms (budget < 1000ms under 4x CPU)`);
      const afterJump = await perfPage.evaluate(() => {
        const canvases = Array.from(document.querySelectorAll('.pdf-page canvas, .thumb-card canvas'));
        return {
          mountedPages: document.querySelectorAll('.pdf-page').length,
          canvases: canvases.length,
          zeroCanvases: canvases.filter((c) => c.width === 0 || c.height === 0).length,
          stages: document.querySelectorAll('.pdf-stage').length,
          textPages: Array.from(document.querySelectorAll('.pdf-text-layer')).filter((el) => el.childElementCount > 0).length,
        };
      });
      assert.ok(afterJump.mountedPages <= 30, `Virtualized page count leaked: ${afterJump.mountedPages}`);
      assert.equal(afterJump.zeroCanvases, 0, 'Eviction must remove canvases rather than leaving 0x0 canvases');
      assert.ok(afterJump.canvases <= 20, `Canvas eviction failed — ${afterJump.canvases} canvases remain in DOM`);
      assert.ok(afterJump.stages <= 20, `Stage eviction failed — ${afterJump.stages} stages remain mounted`);
      assert.ok(afterJump.textPages <= 20, `Text layer eviction failed — ${afterJump.textPages} pages still hold text spans`);
    }

    // 3) O(1) zoom latency (including forced style/layout) on 1,000 pages
    const zoomMs = await perfPage.evaluate(() => {
      const t0 = performance.now();
      document.querySelector('[data-m-zoom-in]').click();
      void document.querySelector('.viewer-scroll').scrollHeight;
      return performance.now() - t0;
    });
    assert.ok(zoomMs < 25, `Virtualized zoom on 1,000-page doc took ${zoomMs.toFixed(1)}ms (budget < 25ms under 4x CPU)`);

    // 4) Search typing latency under 4x mobile CPU throttling (every keystroke must stay snappy!)
    await perfPage.click('[data-find-trigger]');
    await perfPage.waitForSelector('.find-bar:not([hidden])');
    let maxKeyMs = 0;
    for (const ch of 'philology') {
      const keyMs = await perfPage.evaluate(
        (c) =>
          new Promise((resolve) => {
            const input = document.querySelector('.find-input');
            const t0 = performance.now();
            input.value += c;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            requestAnimationFrame(() => resolve(performance.now() - t0));
          }),
        ch
      );
      if (keyMs > maxKeyMs) maxKeyMs = keyMs;
      await perfPage.waitForTimeout(160);
    }
    assert.ok(maxKeyMs < 50, `Search typing lagged (${maxKeyMs.toFixed(1)}ms max keystroke->frame, budget < 50ms under 4x CPU)`);
    await perfPage.waitForFunction(() => document.querySelectorAll('.search-highlight.is-active').length === 1, { timeout: 6000 });
    await perfPage.click('[data-find-close]');
    assert.equal(await perfPage.locator('.search-highlight').count(), 0, 'Closing Find must clear highlights');
    // Reuse the 1,000-page book buffer for WebKit too
    globalThis.__perfBookBytes = bookBytes;
    await perfCtx.close();
  });

  await step('WebKit (Safari/iOS engine, 390x844 mobile): first-paint compositor check, text selection, palette scroll, and 1,000-page scroll/search', async () => {
    wkBrowser = await webkit.launch({ headless: true });
    const wkCtx = await wkBrowser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
    });
    const wkPage = await wkCtx.newPage();
    wkPage.on('pageerror', (err) => pageErrors.push(`webkit: ${err.message}`));
    wkPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`webkit: ${msg.text()}`);
    });

    await wkPage.goto(URL, { waitUntil: 'networkidle' });

    // 1) Open Sample with ZERO scrolling — verify BOTH visible pages (Page 1 AND Page 2 on mobile 390x844) are painted
    //    the exact frame the editor reveals (0ms blank Page 2 gap!), and verify WebKit's actual composited GPU screenshot
    const sampleTiming = await wkPage.evaluate(async () => {
      const t0 = performance.now();
      document.querySelector('[data-sample]').click();
      let tReveal = -1, tP1 = -1, tP2 = -1;
      await new Promise((resolve) => {
        const tick = () => {
          const homeHidden = document.querySelector('.home-view')?.hidden;
          const pages = document.querySelectorAll('.pdf-page');
          const p1 = pages[0]?.querySelector('canvas:not(.is-pending)');
          const p2 = pages[1]?.querySelector('canvas:not(.is-pending)');
          const now = performance.now() - t0;
          if (homeHidden && tReveal < 0) tReveal = now;
          if (p1 && p1.width > 100 && getComputedStyle(p1).opacity === '1' && tP1 < 0) tP1 = now;
          if (p2 && p2.width > 100 && getComputedStyle(p2).opacity === '1' && tP2 < 0) tP2 = now;
          if (tReveal >= 0 && tP1 >= 0 && tP2 >= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      return { tReveal: Math.round(tReveal), tP1: Math.round(tP1), tP2: Math.round(tP2), p2Gap: Math.round(tP2 - tReveal) };
    });
    assert.ok(sampleTiming.p2Gap <= 34, `Visible Page 2 stayed blank ${sampleTiming.p2Gap}ms after reveal (${JSON.stringify(sampleTiming)})`);
    assert.ok(sampleTiming.tP2 < (process.env.CI ? 6000 : 1000), `WebKit Sample took ${sampleTiming.tP2}ms to paint both visible pages`);
    await wkPage.waitForSelector('.pdf-page .pdf-text-layer span');

    // Capture WebKit's ACTUAL composited framebuffer for Page 1 (catches GPU-process "blank until scroll" bugs!)
    const p1Png = await wkPage.locator('.pdf-page').first().screenshot({ type: 'png' });
    const p1Pixels = await wkPage.evaluate(async (b64) => {
      const img = new Image();
      await new Promise((res, rej) => {
        img.onload = res;
        img.onerror = rej;
        img.src = `data:image/png;base64,${b64}`;
      });
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, Math.min(350, c.height)).data;
      let darkInk = 0;
      let pureBlack = 0;
      let total = 0;
      for (let i = 0; i < d.length; i += 16) {
        total++;
        if (d[i] < 200 && d[i + 1] < 200 && d[i + 2] < 200) darkInk++;
        if (d[i] < 5 && d[i + 1] < 5 && d[i + 2] < 5) pureBlack++;
      }
      return { darkInk, pureBlackRatio: pureBlack / Math.max(1, total) };
    }, p1Png.toString('base64'));
    assert.ok(p1Pixels.darkInk > 40, `WebKit composited Page 1 appears blank without scrolling (darkInk=${p1Pixels.darkInk})`);
    assert.ok(p1Pixels.pureBlackRatio < 0.2, `WebKit Page 1 flashed black (pureBlackRatio=${p1Pixels.pureBlackRatio.toFixed(2)})`);

    // 2) Verify AcroForm input + native PDF text selection in WebKit
    await wkPage.fill('.pdf-form-input[data-field-name="full_name"]', 'WebKit User');
    assert.equal(await wkPage.locator('.pdf-form-input[data-field-name="full_name"]').inputValue(), 'WebKit User');
    const titleBox = await wkPage.evaluate(() => {
      const spans = Array.from(document.querySelectorAll('.pdf-page:first-child .pdf-text-layer span'));
      const l1 = spans.find((el) => (el.textContent || '').includes('PROJECT HANDOFF'));
      const l2 = spans.find((el) => (el.textContent || '').includes('Sample interactive'));
      if (!l1 || !l2) return null;
      const r1 = l1.getBoundingClientRect();
      const r2 = l2.getBoundingClientRect();
      return {
        x: r1.left,
        y: (r1.top + r1.bottom) / 2,
        top: r1.top,
        bottom: r1.bottom,
        endX: r1.right,
        midWordX: r1.left + r1.width * 0.35,
        line2EndX: r2.left + r2.width * 0.45,
        line2Y: (r2.top + r2.bottom) / 2,
        line2Bottom: r2.bottom,
      };
    });
    assert.ok(titleBox, 'WebKit text layer must render selectable spans');
    // Verify WebKit word-granularity selection (what iOS long-press invokes) selects ONE word, never the whole line!
    const wkWord = await wkPage.evaluate(({ x, y }) => {
      const range = document.caretRangeFromPoint(x, y);
      if (!range) return '';
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      sel.modify('move', 'backward', 'word');
      sel.modify('extend', 'forward', 'word');
      const out = sel.toString().trim();
      sel.removeAllRanges();
      return out;
    }, { x: titleBox.midWordX, y: titleBox.y });
    assert.ok(wkWord.length > 0 && !wkWord.includes(' '), `WebKit long-press word granularity must select 1 word, got "${wkWord}"`);
    await wkPage.mouse.move(titleBox.x + 1, titleBox.y);
    await wkPage.mouse.down();
    await wkPage.mouse.move(titleBox.endX - 1, titleBox.y, { steps: 8 });
    await wkPage.mouse.up();
    const wkSel = await wkPage.evaluate(() => {
      const sel = window.getSelection();
      const rects = sel && sel.rangeCount > 0
        ? Array.from(sel.getRangeAt(0).getClientRects()).map((r) => ({ top: r.top, bottom: r.bottom, width: r.width, height: r.height }))
        : [];
      return { text: sel?.toString() || '', rects };
    });
    assert.ok(wkSel.text.includes('PROJECT HANDOFF'), `WebKit text selection failed, got "${wkSel.text}"`);
    for (const r of wkSel.rects) {
      if (r.width < 0.5 || r.height < 0.5) continue;
      assert.ok(r.top >= titleBox.top - 12 && r.bottom <= titleBox.bottom + 12, `WebKit stray single-line rect: ${JSON.stringify(r)}`);
    }
    await wkPage.evaluate(() => window.getSelection()?.removeAllRanges());
    await wkPage.mouse.move(titleBox.x + 1, titleBox.y);
    await wkPage.mouse.down();
    await wkPage.mouse.move(titleBox.line2EndX - 1, titleBox.line2Y, { steps: 10 });
    await wkPage.mouse.up();
    const wkMulti = await wkPage.evaluate(() => {
      const sel = window.getSelection();
      const rects = sel && sel.rangeCount > 0
        ? Array.from(sel.getRangeAt(0).getClientRects()).map((r) => ({ top: r.top, bottom: r.bottom, width: r.width, height: r.height }))
        : [];
      return { text: sel?.toString() || '', rects };
    });
    assert.ok(wkMulti.text.includes('PROJECT HANDOFF') && wkMulti.text.includes('\n'), `WebKit multi-line selection failed, got ${JSON.stringify(wkMulti.text)}`);
    for (const r of wkMulti.rects) {
      if (r.width < 0.5 || r.height < 0.5) continue;
      assert.ok(r.top >= titleBox.top - 12 && r.bottom <= titleBox.line2Bottom + 12, `WebKit stray multi-line rect: ${JSON.stringify(r)}`);
    }
    await wkPage.evaluate(() => window.getSelection()?.removeAllRanges());

    // 3) Verify Command Palette scrolls smoothly in mobile WebKit
    await wkPage.click('[data-palette-trigger]');
    await wkPage.waitForSelector('.palette-backdrop:not([hidden])');
    const scrolled = await wkPage.evaluate(() => {
      const list = document.querySelector('.palette-list');
      if (!list) return false;
      list.scrollTop = 120;
      return list.scrollTop > 0;
    });
    assert.equal(scrolled, true, 'Command palette list must scroll in mobile WebKit');
    await wkPage.keyboard.press('Escape');

    // 4) Open 1,000-page dense book in mobile WebKit: scroll eviction, zero 0x0 canvases, O(1) zoom, snappy search typing
    await wkPage.setInputFiles('#file-open-input', {
      name: 'webkit-book-1000.pdf',
      mimeType: 'application/pdf',
      buffer: globalThis.__perfBookBytes,
    });
    await wkPage.waitForFunction(() => {
      if (Number(document.querySelector('.viewer-stack')?.getAttribute('data-total-pages') || 0) !== 1000) return false;
      const c = document.querySelector('.pdf-page canvas:not(.is-pending)');
      return c && c.width > 100 && c.height > 100 && getComputedStyle(c).opacity === '1';
    }, { timeout: 10000 });

    for (const targetIdx of [120, 480, 920]) {
      await wkPage.evaluate((idx) => {
        const sc = document.querySelector('.viewer-scroll');
        if (sc) sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * (idx / 999));
      }, targetIdx);
      await wkPage.waitForFunction((idx) => {
        const c = document.querySelector(`.pdf-page[data-page-index="${idx}"] canvas:not(.is-pending)`);
        return c && c.width > 100 && c.height > 100 && getComputedStyle(c).opacity === '1';
      }, targetIdx, { timeout: 8000 });
      const st = await wkPage.evaluate(() => {
        const canvases = Array.from(document.querySelectorAll('.pdf-page canvas, .thumb-card canvas'));
        return {
          mountedPages: document.querySelectorAll('.pdf-page').length,
          canvases: canvases.length,
          zeroCanvases: canvases.filter((c) => c.width === 0 || c.height === 0).length,
          stages: document.querySelectorAll('.pdf-stage').length,
          textPages: Array.from(document.querySelectorAll('.pdf-text-layer')).filter((el) => el.childElementCount > 0).length,
        };
      });
      assert.ok(st.mountedPages <= 30, `WebKit virtualized page count leaked: ${st.mountedPages}`);
      assert.equal(st.zeroCanvases, 0, `WebKit must never leave 0x0 canvases in DOM at page ${targetIdx + 1}`);
      assert.ok(st.canvases <= 20, `WebKit canvas count exceeded bound: ${st.canvases}`);
      assert.ok(st.stages <= 20, `WebKit mounted stage count exceeded bound: ${st.stages}`);
      assert.ok(st.textPages <= 20, `WebKit text layer count exceeded bound: ${st.textPages}`);
    }

    // Verify O(1) zoom speed on 1,000-page book in real WebKit (< 15ms even with forced layout!)
    const wkZoomMs = await wkPage.evaluate(() => {
      const t0 = performance.now();
      document.querySelector('[data-m-zoom-in]').click();
      void document.querySelector('.viewer-scroll').scrollHeight;
      return performance.now() - t0;
    });
    assert.ok(wkZoomMs < (process.env.CI ? 20 : 8), `WebKit 1,000-page zoom lagged (${wkZoomMs.toFixed(1)}ms)`);

    // Verify virtualized sidebar on 1,000-page book opens scrolled to active page, preserves scroll on rotate, and cleans up on close
    await wkPage.click('[data-palette-trigger]');
    await wkPage.fill('.palette-input', '200');
    await wkPage.keyboard.press('Enter');
    await wkPage.waitForFunction(() => {
      const c = document.querySelector('.pdf-page[data-page-index="199"] canvas:not(.is-pending)');
      return c && c.width > 100 && getComputedStyle(c).opacity === '1';
    }, { timeout: 8000 });

    await wkPage.click('[data-sidebar-toggle]');
    const sbStats = await wkPage.evaluate(() => ({
      cards: document.querySelectorAll('.sidebar .thumb-card').length,
      scrollTop: document.querySelector('.sidebar-list')?.scrollTop ?? 0,
      hasCard200: Boolean(document.querySelector('.sidebar .thumb-card[data-index="199"]')),
    }));
    assert.ok(sbStats.cards > 0 && sbStats.cards <= 30, `WebKit sidebar must virtualize cards on 1,000-page book, got ${sbStats.cards}`);
    assert.ok(sbStats.hasCard200 && sbStats.scrollTop > 10000, `Sidebar must open scrolled to active page 200, got ${JSON.stringify(sbStats)}`);

    // Clicking Rotate on Page 200 in sidebar must NOT jump sidebar scroll back to Page 1, AND must actually rotate Page 200 in the main viewer!
    const beforeRotateScroll = sbStats.scrollTop;
    await wkPage.evaluate(() => {
      document.querySelector('.sidebar .thumb-card[data-index="199"] [data-rotate]')?.click();
    });
    await wkPage.waitForFunction(() => {
      const p = document.querySelector('.pdf-page[data-page-index="199"]');
      if (!p) return false;
      const r = p.getBoundingClientRect();
      const c = p.querySelector('canvas:not(.is-pending)');
      return r.width > r.height && c && c.width > c.height;
    }, { timeout: 8000 });
    const afterRotateScroll = await wkPage.evaluate(() => document.querySelector('.sidebar-list')?.scrollTop ?? 0);
    assert.ok(
      Math.abs(afterRotateScroll - beforeRotateScroll) < 50,
      `Rotating page 200 must preserve sidebar scroll position (${beforeRotateScroll} -> ${afterRotateScroll})`
    );
    // Also rotate a non-active page (Page 201) from sidebar and verify main viewer Page 201 rotates too (catches shared PageSpec mutation bug!)
    await wkPage.evaluate(() => {
      document.querySelector('.sidebar .thumb-card[data-index="200"] [data-rotate]')?.click();
    });
    await wkPage.waitForFunction(() => {
      const p = document.querySelector('.pdf-page[data-page-index="200"]');
      if (!p) return false;
      const r = p.getBoundingClientRect();
      return r.width > r.height;
    }, { timeout: 8000 });

    await wkPage.waitForSelector('.sidebar .thumb-card canvas.thumb-canvas:not(.is-pending)', { timeout: 5000 });
    await wkPage.click('[data-sidebar-toggle]');
    const sbClosedCards = await wkPage.locator('.sidebar .thumb-card').count();
    assert.equal(sbClosedCards, 0, `Closed sidebar must release mounted cards, got ${sbClosedCards}`);

    // Reopening sidebar on mobile must immediately restore cached thumbnails synchronously (zero popping in/out!)
    await wkPage.click('[data-sidebar-toggle]');
    const cachedThumbsOnReopen = await wkPage.evaluate(() =>
      document.querySelectorAll('.sidebar .thumb-card canvas.thumb-canvas:not(.is-pending)').length
    );
    assert.ok(cachedThumbsOnReopen >= 1, `Expected cached sidebar thumbnails on reopen without waiting, got ${cachedThumbsOnReopen}`);
    await wkPage.click('[data-sidebar-toggle]');

    // Uniform column width guard: rotating Page 200/201 to landscape must keep EVERY page the EXACT same
    // width at Fit Width (zero horizontal scroll wobble, zero shift on portrait siblings, landscape stays landscape!).
    await wkPage.click('[data-m-zoom-fit]');
    const mixedCenter = await wkPage.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      const p199 = document.querySelector('.pdf-page[data-page-index="198"]')?.getBoundingClientRect();
      const p200 = document.querySelector('.pdf-page[data-page-index="199"]')?.getBoundingClientRect();
      return p199 && p200
        ? {
            scrollW: sc.scrollWidth,
            vw: sc.clientWidth,
            p199W: p199.width,
            p200W: p200.width,
            p200H: p200.height,
            centerDelta: Math.abs((p199.left + p199.right) / 2 - sc.clientWidth / 2),
          }
        : null;
    });
    assert.ok(
      mixedCenter &&
        mixedCenter.scrollW <= mixedCenter.vw + 1 &&
        Math.abs(mixedCenter.p200W - mixedCenter.p199W) < 1.5 &&
        mixedCenter.p200W > mixedCenter.p200H &&
        mixedCenter.centerDelta <= 2,
      `Rotated landscape page must match column width with zero horizontal overflow: ${JSON.stringify(mixedCenter)}`
    );
    // Zoom in and back out to Fit Width -> must return with zero horizontal drift (scrollLeft === 0)
    await wkPage.click('[data-m-zoom-in]');
    await wkPage.click('[data-m-zoom-in]');
    await wkPage.click('[data-m-zoom-fit]');
    const afterZoomBack = await wkPage.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      return { scrollLeft: sc.scrollLeft, scrollW: sc.scrollWidth, vw: sc.clientWidth };
    });
    assert.equal(afterZoomBack.scrollLeft, 0, `Zooming in & back to Fit Width must leave scrollLeft=0: ${JSON.stringify(afterZoomBack)}`);
    assert.ok(afterZoomBack.scrollW <= afterZoomBack.vw + 1, `Fit Width must have zero horizontal latitude: ${JSON.stringify(afterZoomBack)}`);

    // Scrubbing back to a previously visited page (Page 121 -> Page 921 -> Page 121) must paint synchronously
    // from the in-memory preview cache with zero blank flash!
    await wkPage.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      if (sc) sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * (120 / 999));
    });
    const instantCacheHit = await wkPage.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const c = document.querySelector('.pdf-page[data-page-index="120"] canvas:not(.is-pending)');
          resolve(Boolean(c && c.width > 100 && getComputedStyle(c).opacity === '1'));
        });
      });
    }));
    assert.equal(instantCacheHit, true, 'Scrubbing back to a recently visited page must paint immediately from preview cache without flashing blank');

    await wkPage.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      if (sc) sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * (920 / 999));
    });
    await wkPage.waitForFunction(() => {
      const c = document.querySelector('.pdf-page[data-page-index="920"] canvas:not(.is-pending)');
      return c && c.width > 100 && getComputedStyle(c).opacity === '1';
    }, { timeout: 8000 });

    // Tapping the floating page pill opens inline Go to Page and jumps directly to the typed page
    await wkPage.waitForSelector('.scroll-page-badge.is-visible .scroll-page-btn');
    await wkPage.click('.scroll-page-btn');
    await wkPage.waitForSelector('.scroll-page-badge.is-editing .scroll-page-input');
    await wkPage.fill('.scroll-page-input', '350');
    await wkPage.keyboard.press('Enter');
    await wkPage.waitForFunction(() => {
      const c = document.querySelector('.pdf-page[data-page-index="349"] canvas:not(.is-pending)');
      return c && c.width > 100 && getComputedStyle(c).opacity === '1';
    }, { timeout: 8000 });
    // Jump back to 921 for composited screenshot verification
    await wkPage.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      if (sc) sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * (920 / 999));
    });
    await wkPage.waitForFunction(() => {
      const c = document.querySelector('.pdf-page[data-page-index="920"] canvas:not(.is-pending)');
      return c && c.width > 100 && getComputedStyle(c).opacity === '1';
    }, { timeout: 8000 });

    // Verify composited WebKit screenshot on page 921 isn't black or blank!
    const p921Png = await wkPage.locator('.pdf-page[data-page-index="920"]').screenshot({ type: 'png' });
    const p921Px = await wkPage.evaluate(async (b64) => {
      const img = new Image();
      await new Promise((res, rej) => {
        img.onload = res;
        img.onerror = rej;
        img.src = `data:image/png;base64,${b64}`;
      });
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, Math.min(350, c.height)).data;
      let darkInk = 0;
      let pureBlack = 0;
      let total = 0;
      for (let i = 0; i < d.length; i += 16) {
        total++;
        if (d[i] < 200 && d[i + 1] < 200 && d[i + 2] < 200) darkInk++;
        if (d[i] < 5 && d[i + 1] < 5 && d[i + 2] < 5) pureBlack++;
      }
      return { darkInk, pureBlackRatio: pureBlack / Math.max(1, total) };
    }, p921Png.toString('base64'));
    assert.ok(p921Px.darkInk > 40, `WebKit page 921 appeared blank after jump scroll (darkInk=${p921Px.darkInk})`);
    assert.ok(p921Px.pureBlackRatio < 0.2, `WebKit page 921 flashed black (pureBlackRatio=${p921Px.pureBlackRatio.toFixed(2)})`);

    // Search typing latency & highlight accuracy in mobile WebKit (measure in-page at true 150ms cadence without IPC jitter)
    await wkPage.click('[data-find-trigger]');
    await wkPage.waitForSelector('.find-bar:not([hidden])');
    await wkPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const wkKeys = await wkPage.evaluate(async () => {
      const input = document.querySelector('.find-input');
      const samples = [];
      for (const c of 'philology') {
        const t0 = performance.now();
        input.value += c;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const syncMs = performance.now() - t0;
        const rafMs = await new Promise((resolve) => requestAnimationFrame(() => resolve(performance.now() - t0)));
        samples.push({ c, syncMs: Math.round(syncMs * 10) / 10, rafMs: Math.round(rafMs * 10) / 10 });
        await new Promise((r) => setTimeout(r, 150));
      }
      return samples;
    });
    const maxSyncMs = Math.max(...wkKeys.map((k) => k.syncMs));
    const sortedRaf = wkKeys.map((k) => k.rafMs).sort((a, b) => a - b);
    const medianRafMs = sortedRaf[Math.floor(sortedRaf.length / 2)];
    const p75RafMs = sortedRaf[Math.floor(sortedRaf.length * 0.75)];
    const maxWkKeyMs = sortedRaf[sortedRaf.length - 1];
    assert.ok(maxSyncMs < 16, `WebKit sync input handler blocked main thread (${maxSyncMs}ms, keys=${JSON.stringify(wkKeys)})`);
    assert.ok(medianRafMs < 25, `WebKit median keystroke->frame lagged (${medianRafMs}ms, keys=${JSON.stringify(wkKeys)})`);
    if (process.env.CI) {
      assert.ok(p75RafMs < 45, `WebKit p75 keystroke->frame lagged (${p75RafMs}ms, keys=${JSON.stringify(wkKeys)})`);
    } else {
      assert.ok(maxWkKeyMs < 50, `WebKit search typing lagged (${maxWkKeyMs.toFixed(1)}ms max keystroke->frame, keys=${JSON.stringify(wkKeys)})`);
    }
    await wkPage.waitForFunction(() => document.querySelectorAll('.search-highlight.is-active').length === 1, { timeout: 8000 });
    await wkPage.click('[data-find-close]');
    assert.equal(await wkPage.locator('.search-highlight').count(), 0);

    // 5) Merging a huge 2400x3200 scanned PDF into a normal 612x792 PDF normalizes both to the exact same column width!
    const normDoc = await PDFDocument.create();
    normDoc.addPage([612, 792]);
    const giantDoc = await PDFDocument.create();
    giantDoc.addPage([2400, 3200]);
    await wkPage.setInputFiles('#file-open-input', {
      name: 'normal-letter.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(await normDoc.save()),
    });
    await wkPage.waitForFunction(() => Number(document.querySelector('.viewer-stack')?.dataset.totalPages) === 1);
    await wkPage.setInputFiles('#file-merge-input', {
      name: 'giant-scan.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(await giantDoc.save()),
    });
    await wkPage.waitForFunction(() => Number(document.querySelector('.viewer-stack')?.dataset.totalPages) === 2);
    const mergedSizes = await wkPage.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      const p1 = document.querySelector('.pdf-page[data-page-index="0"]').getBoundingClientRect();
      const p2 = document.querySelector('.pdf-page[data-page-index="1"]').getBoundingClientRect();
      return { p1W: p1.width, p2W: p2.width, scrollW: sc.scrollWidth, vw: sc.clientWidth };
    });
    assert.ok(
      Math.abs(mergedSizes.p1W - mergedSizes.p2W) < 1.5 && mergedSizes.scrollW <= mergedSizes.vw + 1,
      `Merged 2400x3200 page must match 612x792 column width with zero overflow: ${JSON.stringify(mergedSizes)}`
    );

    // 6) Live 1:1 pinch sharpening BEFORE release + staggered 1-finger lift + rotated page keeps .is-uniform-track!
    await wkPage.setInputFiles('#file-open-input', {
      name: 'book-1000-live-pinch.pdf',
      mimeType: 'application/pdf',
      buffer: globalThis.__perfBookBytes,
    });
    await wkPage.waitForFunction(() => Number(document.querySelector('.viewer-stack')?.dataset.totalPages) === 1000);
    // Rotate page 1 (index 0) and confirm viewport-locked .viewer-backdrop stays active OUTSIDE .viewer-scroll and .viewer-window has opaque bg
    await wkPage.keyboard.press('r');
    await wkPage.waitForTimeout(200);
    const trackWithRot = await wkPage.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      const bd = document.querySelector('.viewer-backdrop');
      const tr = document.querySelector('.viewer-backdrop-track');
      const win = document.querySelector('.viewer-window');
      return {
        outsideScroll: Boolean(bd && sc && !sc.contains(bd)),
        backdropVisible: Boolean(bd && !bd.hidden && bd.getBoundingClientRect().width > 50),
        trackBg: tr ? getComputedStyle(tr).backgroundImage : '',
        winBg: win ? getComputedStyle(win).backgroundColor : '',
      };
    });
    assert.equal(trackWithRot.outsideScroll, true, `.viewer-backdrop must sit outside .viewer-scroll to avoid CoreAnimation tile eviction: ${JSON.stringify(trackWithRot)}`);
    assert.equal(trackWithRot.backdropVisible, true, `Rotated page must NOT disable .viewer-backdrop: ${JSON.stringify(trackWithRot)}`);
    assert.ok(trackWithRot.trackBg.includes('gradient'), `.viewer-backdrop-track must paint white page gradient: ${JSON.stringify(trackWithRot)}`);
    assert.ok(trackWithRot.winBg && trackWithRot.winBg !== 'rgba(0, 0, 0, 0)', `viewer-window must have opaque canvas bg: ${JSON.stringify(trackWithRot)}`);

    // Jump to page 400, pinch IN continuously, verify 1:1 .pinch-sharpen-canvas paints BEFORE touchend,
    // verify lifting 1 finger (touches.length === 1) does NOT prematurely commit zoom, then release final finger!
    await wkPage.evaluate(() => {
      const sc = document.querySelector('.viewer-scroll');
      if (sc) sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.4);
    });
    await wkPage.waitForFunction(() => document.querySelector('.pdf-page[data-page-index="400"] canvas:not(.is-pending)'));
    const pinchRes = await wkPage.evaluate(async () => {
      const sc = document.querySelector('.viewer-scroll');
      const rect = sc.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const fireTouch = (type, pts) => {
        const ev = new Event(type, { cancelable: true, bubbles: true });
        const touches = pts.map(([id, x, y]) => ({ identifier: id, target: sc, clientX: x, clientY: y, pageX: x, pageY: y }));
        Object.defineProperty(ev, 'touches', { value: touches });
        Object.defineProperty(ev, 'targetTouches', { value: touches });
        Object.defineProperty(ev, 'changedTouches', { value: touches });
        sc.dispatchEvent(ev);
      };
      fireTouch('touchstart', [[1, cx - 35, cy], [2, cx + 35, cy]]);
      for (let step = 1; step <= 6; step++) {
        const half = 35 + step * 14;
        fireTouch('touchmove', [[1, cx - half, cy], [2, cx + half, cy]]);
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 140));
      const overlayWhileHolding = Array.from(document.querySelectorAll('.pinch-sharpen-canvas')).map((c) => ({
        w: c.width,
        h: c.height,
        inOverlay: Boolean(c.closest('.pinch-sharpen-layer')),
        insideWindow: Boolean(c.closest('.viewer-window')),
      }));
      const trackHiddenDuringPinch = Boolean(document.querySelector('.viewer-backdrop')?.hidden);
      // Lift finger 1 ONLY (1 finger still touching): must keep GPU zoom active and NOT commit yet!
      fireTouch('touchend', [[2, cx + 119, cy]]);
      const stillInGpuAfterOneFingerLift = Boolean(document.querySelector('.viewer-window')?.style.transform);
      // Now lift final finger (touches.length === 0): commits zoom and promotes crop canvas!
      fireTouch('touchend', []);
      await new Promise((r) => setTimeout(r, 260));
      const promotedCrops = Array.from(document.querySelectorAll('.pdf-crop-canvas')).map((c) => ({ w: c.width, h: c.height }));
      const overlayAfterRelease = document.querySelectorAll('.pinch-sharpen-canvas').length;
      const trackRestoredAfterRelease = Boolean(document.querySelector('.viewer-backdrop') && !document.querySelector('.viewer-backdrop')?.hidden);
      return {
        overlayWhileHolding,
        trackHiddenDuringPinch,
        stillInGpuAfterOneFingerLift,
        promotedCrops,
        overlayAfterRelease,
        trackRestoredAfterRelease,
      };
    });
    assert.ok(
      pinchRes.overlayWhileHolding.length >= 1 && pinchRes.overlayWhileHolding[0].w > 400 && !pinchRes.overlayWhileHolding[0].insideWindow,
      `1:1 pinch-sharpen-canvas must paint OUTSIDE .viewer-window BEFORE release: ${JSON.stringify(pinchRes)}`
    );
    assert.equal(pinchRes.trackHiddenDuringPinch, true, 'Static uniform track must hide during GPU pinch to prevent left-edge white bars');
    assert.equal(pinchRes.stillInGpuAfterOneFingerLift, true, `Lifting 1 of 2 fingers must defer commitGpuZoom until all fingers lift: ${JSON.stringify(pinchRes)}`);
    assert.ok(pinchRes.promotedCrops.length >= 1 && pinchRes.overlayAfterRelease === 0 && pinchRes.trackRestoredAfterRelease, `Final release must promote live crop & restore track: ${JSON.stringify(pinchRes)}`);

    await wkCtx.close();
    await wkBrowser.close();
    wkBrowser = null;
  });

  const workerStats = await page.evaluate(() => ({
    pdfium: window.__workerCount,
    liveExport: window.__liveExportWorkers,
  }));
  assert.ok(
    workerStats.pdfium <= 1,
    `Expected at most 1 PDFium Web Worker across doc opens/closes/thumbnails, got ${workerStats.pdfium}`
  );
  assert.equal(
    workerStats.liveExport,
    0,
    `Expected 0 leaked export workers after idle/close, got ${workerStats.liveExport}`
  );

  assert.deepEqual(pageErrors, [], `Uncaught page errors: ${pageErrors.join('; ')}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);

  console.log(`\nALL E2E CHECKS PASSED in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
} finally {
  if (wkBrowser) await wkBrowser.close();
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
