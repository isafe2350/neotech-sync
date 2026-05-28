/**
 * Neotech Scraper + WooCommerce Fetcher — Combined App
 *
 * Requires: npm install puppeteer express dotenv
 * Run:      node server.js
 */

require('dotenv').config();
const express = require('express');
const { EventEmitter } = require('events');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const WC_URL = process.env.WC_URL;
const WC_KEY = process.env.WC_KEY;
const WC_SECRET = process.env.WC_SECRET;

const OUTPUT_FILE = 'neotech_products.json';

// ── Shared event bus ──────────────────────────────────────────────────────────
const bus = new EventEmitter();
function emit(channel, data = {}) {
  bus.emit('update', { channel, ...data, ts: Date.now() });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ══════════════════════════════════════════════════════════════════════════════
// SCRAPER STATE & LOGIC
// ══════════════════════════════════════════════════════════════════════════════

const CATEGORIES = [
  { name: 'AJAX', url: 'https://shop.neotech.ge/ajax/?items_per_page=96' },
  { name: 'ვიდეო სამეთვალყურეო', url: 'https://shop.neotech.ge/cctv-ka/?items_per_page=96' },
  { name: 'მონაცემთა შემნახველი', url: 'https://shop.neotech.ge/storage-devices-ka/?items_per_page=96' },
  { name: 'სახანძრო სისტემები', url: 'https://shop.neotech.ge/ka-8/?items_per_page=96' },
  { name: 'დაცვითი სიგნალიზაცია', url: 'https://shop.neotech.ge/wireless/?items_per_page=96' },
  { name: 'დაშვების სისტემები', url: 'https://shop.neotech.ge/ka-5/?items_per_page=96' },
  { name: 'ქსელური მოწყობილობები', url: 'https://shop.neotech.ge/ka-9/?items_per_page=96' },
  { name: 'კაბელები', url: 'https://shop.neotech.ge/ka-7/?items_per_page=96' },
];

let scraperState = {
  status: 'idle',       // idle | running | done | error
  currentCategory: '',
  categoryIndex: 0,
  totalCategories: CATEGORIES.length,
  currentPage: 0,
  totalPages: 0,
  productsFound: 0,
  log: [],
  results: null,
  error: null,
};

function scraperLog(msg, level = 'info') {
  const entry = { msg, level, ts: Date.now() };
  scraperState.log.push(entry);
  emit('scraper_log', entry);
  emit('scraper_state', { state: publicScraperState() });
}

function publicScraperState() {
  const { results, ...rest } = scraperState;
  return { ...rest, hasResults: !!results };
}

async function getPageUrls(page, baseUrl) {
  const extra = await page.evaluate(() => {
    const links = document.querySelectorAll('.ty-pagination__items a');
    const urls = new Set();
    for (const a of links) {
      if (a.href && a.href.includes('page=')) urls.add(a.href);
    }
    return [...urls];
  });
  const all = [baseUrl, ...extra].filter((u, i, a) => a.indexOf(u) === i);
  all.sort((a, b) => {
    const pa = parseInt(new URL(a).searchParams.get('page') || '1');
    const pb = parseInt(new URL(b).searchParams.get('page') || '1');
    return pa - pb;
  });
  return all;
}

async function scrapeCurrentPage(page) {
  return page.evaluate(() => {
    const cards = document.querySelectorAll('#categories_view_pagination_contents .ty-column3');
    const results = [];
    for (const card of cards) {
      const nameEl = card.querySelector('.ty-grid-list__item-name a, .product-title a, a.product-title');
      const priceEl = card.querySelector('.ty-price-num, .ty-price bdi, .cm-ajax.ty-price');
      const imgEl = card.querySelector('img.ty-pict, img[data-src], img');
      const linkEl = card.querySelector('a[href*="/ajax/"], a[href*="/cctv"]') || card.querySelector('a');
      const codeEl = card.querySelector('.ty-control-group__item, [class*="product-code"]');
      let price = null;
      if (priceEl) {
        const digits = priceEl.textContent.replace(/[^\d]/g, '');
        if (digits.length > 0) price = parseFloat((parseInt(digits, 10) / 100).toFixed(2));
      }
      const inStock = card.textContent.includes('გაყიდვაშია');
      results.push({
        name: nameEl ? nameEl.textContent.trim() : null,
        price,
        in_stock: inStock,
        image: imgEl ? (imgEl.dataset.src || imgEl.src || null) : null,
        url: linkEl ? linkEl.href : null,
        code: codeEl ? codeEl.textContent.trim() : null,
      });
    }
    return results;
  });
}

async function runScraper() {
  if (scraperState.status === 'running') return;

  scraperState = {
    status: 'running',
    currentCategory: '',
    categoryIndex: 0,
    totalCategories: CATEGORIES.length,
    currentPage: 0,
    totalPages: 0,
    productsFound: 0,
    log: [],
    results: null,
    error: null,
  };
  emit('scraper_state', { state: publicScraperState() });
  scraperLog('სკრეიპინგი იწყება...', 'info');

  let browser;
  try {
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36');
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });

    const allResults = {};
    let grandTotal = 0;

    for (let ci = 0; ci < CATEGORIES.length; ci++) {
      const category = CATEGORIES[ci];
      scraperState.categoryIndex = ci + 1;
      scraperState.currentCategory = category.name;
      scraperLog(`კატეგორია: ${category.name}`, 'info');
      emit('scraper_state', { state: publicScraperState() });

      await page.goto(category.url, { waitUntil: 'networkidle2', timeout: 60_000 });

      try {
        await page.waitForSelector('#categories_view_pagination_contents .ty-column3', { timeout: 20_000 });
      } catch {
        scraperLog(`⚠ ${category.name} — პროდუქტები არ მოიძებნა`, 'warn');
        allResults[category.name] = [];
        continue;
      }

      const pageUrls = await getPageUrls(page, category.url);
      scraperState.totalPages = pageUrls.length;
      scraperLog(`  გვერდები: ${pageUrls.length}`, 'info');
      emit('scraper_state', { state: publicScraperState() });

      const products = [];

      for (let i = 0; i < pageUrls.length; i++) {
        const url = pageUrls[i];
        const pageNo = new URL(url).searchParams.get('page') || '1';
        scraperState.currentPage = i + 1;

        if (i > 0) {
          await page.goto(url, { waitUntil: 'networkidle2', timeout: 60_000 });
          try {
            await page.waitForSelector('#categories_view_pagination_contents .ty-column3', { timeout: 20_000 });
          } catch {
            scraperLog(`  ⚠ გვერდი ${pageNo} — ცარიელი`, 'warn');
            continue;
          }
          await sleep(400);
        }

        const batch = await scrapeCurrentPage(page);
        products.push(...batch);
        scraperState.productsFound = grandTotal + products.length;
        scraperLog(`  გვერდი ${pageNo}: ${batch.length} პროდუქტი`, 'info');
        emit('scraper_state', { state: publicScraperState() });
      }

      allResults[category.name] = products;
      grandTotal += products.length;
      scraperState.productsFound = grandTotal;
      scraperLog(`✓ ${category.name}: ${products.length} პროდუქტი`, 'success');
      emit('scraper_state', { state: publicScraperState() });
    }

    await browser.close();
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(allResults, null, 2), 'utf8');

    scraperState.status = 'done';
    scraperState.results = allResults;
    scraperLog(`✅ დასრულდა — ${grandTotal} პროდუქტი სულ`, 'success');
    emit('scraper_state', { state: publicScraperState() });

  } catch (err) {
    if (browser) try { await browser.close(); } catch { }
    scraperState.status = 'error';
    scraperState.error = err.message;
    scraperLog(`⚠ შეცდომა: ${err.message}`, 'error');
    emit('scraper_state', { state: publicScraperState() });
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// WC FETCHER STATE & LOGIC
// ══════════════════════════════════════════════════════════════════════════════

let wcState = {
  status: 'idle',
  wcTotal: 0,
  wcScanned: 0,
  wcPage: 0,
  wcTotalPages: 0,
  error: null,
  log: [],
  products: [],
};

function wcLog(msg, level = 'info') {
  const entry = { msg, level, ts: Date.now() };
  wcState.log.push(entry);
  emit('wc_log', entry);
  emit('wc_state', { state: publicWcState() });
}

function publicWcState() {
  const { products, ...rest } = wcState;
  return { ...rest, hasProducts: products.length > 0 };
}

async function runWcFetch() {
  if (wcState.status === 'fetching') return;
  if (!WC_URL || !WC_KEY || !WC_SECRET) {
    wcState.status = 'error';
    wcState.error = 'WC env vars not set (.env: WC_URL, WC_KEY, WC_SECRET)';
    emit('wc_state', { state: publicWcState() });
    return;
  }

  wcState = { status: 'fetching', wcTotal: 0, wcScanned: 0, wcPage: 0, wcTotalPages: 0, error: null, log: [], products: [] };
  emit('wc_state', { state: publicWcState() });
  wcLog('🛒 WooCommerce-იდან პროდუქტების ჩატვირთვა...', 'info');

  const base = WC_URL.replace(/\/$/, '');
  const auth = `consumer_key=${encodeURIComponent(WC_KEY)}&consumer_secret=${encodeURIComponent(WC_SECRET)}`;
  let page = 1;
  let totalPages = 1;

  try {
    while (page <= totalPages) {
      wcState.wcPage = page;
      emit('wc_state', { state: publicWcState() });

      const url = `${base}/wp-json/wc/v3/products?per_page=100&page=${page}&status=any&${auth}`;
      let res;
      try { res = await fetch(url); }
      catch (err) { throw new Error(`ქსელის შეცდომა: ${err.message}`); }

      if (!res.ok) {
        const txt = await res.text();
        throw new Error(`WC API ${res.status}: ${txt}`);
      }

      totalPages = parseInt(res.headers.get('X-WP-TotalPages') || '1', 10);
      wcState.wcTotalPages = totalPages;
      const products = await res.json();
      if (!Array.isArray(products) || products.length === 0) break;

      wcState.wcScanned += products.length;
      const filtered = products.filter(p =>
        Array.isArray(p.meta_data) &&
        p.meta_data.some(m => m.key === 'source' && m.value === 'neotech')
      );
      wcState.products.push(...filtered);
      wcState.wcTotal = wcState.products.length;

      wcLog(`  გვერდი ${page}/${totalPages} — ${products.length} სკანირდა, ${filtered.length} neotech`, 'info');
      emit('wc_state', { state: publicWcState() });
      page++;
      await sleep(200);
    }

    wcState.status = 'done';
    wcLog(`✅ დასრულდა — ${wcState.wcTotal} neotech პროდუქტი ${wcState.wcScanned}-იდან`, 'success');
    emit('wc_state', { state: publicWcState() });

  } catch (err) {
    wcState.status = 'error';
    wcState.error = err.message;
    wcLog(`⚠ შეცდომა: ${err.message}`, 'error');
    emit('wc_state', { state: publicWcState() });
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// EXPRESS ROUTES
// ══════════════════════════════════════════════════════════════════════════════

app.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  // Send current state on connect
  res.write(`data: ${JSON.stringify({ channel: 'init', scraper: publicScraperState(), wc: publicWcState() })}\n\n`);
  const handler = d => res.write(`data: ${JSON.stringify(d)}\n\n`);
  bus.on('update', handler);
  req.on('close', () => bus.off('update', handler));
});

app.get('/scraper/state', (req, res) => res.json(publicScraperState()));
app.post('/scraper/start', (req, res) => { res.json({ ok: true }); runScraper(); });
app.get('/scraper/download', (req, res) => {
  if (!scraperState.results) return res.status(404).json({ error: 'No results yet' });
  res.setHeader('Content-Disposition', 'attachment; filename="neotech_products.json"');
  res.json(scraperState.results);
});

app.get('/wc/state', (req, res) => res.json(publicWcState()));
app.post('/wc/start', (req, res) => { res.json({ ok: true }); runWcFetch(); });
app.get('/wc/products', (req, res) => res.json(wcState.products));

// ══════════════════════════════════════════════════════════════════════════════
// SKU MATCHER
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Normalise a WC SKU:
 *   "NEO-12345" → "12345"
 *   "12345"     → "12345"
 * Strips the leading "NEO-" prefix (case-insensitive) and trims whitespace.
 */
function normaliseSku(sku) {
  if (!sku) return null;
  return String(sku).trim().replace(/^NEO-/i, '');
}

/**
 * Build a flat lookup map from the neotech scraper results:
 *   code (trimmed, lowercased) → array of matching product objects
 */
function buildNeotechIndex(results) {
  const index = new Map();
  for (const [category, products] of Object.entries(results)) {
    for (const p of products) {
      if (!p.code) continue;
      const key = p.code.trim().toLowerCase();
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({ ...p, category });
    }
  }
  return index;
}

app.get('/match', (req, res) => {
  // Need both data sources to be ready
  if (!scraperState.results || !wcState.products.length) {
    return res.status(400).json({
      ok: false,
      reason: 'Both scraper results and WC products must be available first.',
    });
  }

  const neotechIndex = buildNeotechIndex(scraperState.results);

  const rows = wcState.products.map(wcProduct => {
    const rawSku = wcProduct.sku || '';
    const hadPrefix = /^NEO-/i.test(rawSku.trim());
    const normSku = normaliseSku(rawSku);
    const lookupKey = (normSku || '').toLowerCase();
    const matches = lookupKey ? (neotechIndex.get(lookupKey) || []) : [];

    // Current WC values
    // Round both sides to 2dp — WC returns price as string ('25.99'),
    // Neotech scraper builds it via parseInt/100 which can drift in float.
    const wcPriceRaw = wcProduct.price != null && wcProduct.price !== '' ? parseFloat(wcProduct.price) : null;
    const wcPrice = wcPriceRaw != null ? Math.round(wcPriceRaw * 100) / 100 : null;
    // 'onbackorder' counts as available; only 'outofstock' is truly out
    const wcInStock = wcProduct.stock_status !== 'outofstock';

    // Pick the best Neotech match for sync (first match)
    let neoPrice = null;
    let neoInStock = null;
    if (matches.length > 0) {
      const best = matches[0];
      neoPrice = best.price != null ? Math.round(best.price * 100) / 100 : null;
      neoInStock = best.in_stock != null ? Boolean(best.in_stock) : null;
    }

    // Only flag changed when both sides have a value to compare
    const priceChanged = matches.length > 0 && neoPrice !== null && wcPrice !== null && wcPrice !== neoPrice;
    const stockChanged =
      matches.length > 0 &&
      neoInStock !== null &&
      wcInStock !== neoInStock;
    const needsUpdate = priceChanged || stockChanged;

    return {
      wc_id: wcProduct.id,
      wc_name: wcProduct.name,
      raw_sku: rawSku,
      had_prefix: hadPrefix,
      norm_sku: normSku,
      match_count: matches.length,
      matches,
      // sync fields
      wc_price: wcPrice,
      neo_price: neoPrice,
      wc_in_stock: wcInStock,
      neo_in_stock: neoInStock,
      price_changed: priceChanged,
      stock_changed: stockChanged,
      needs_update: needsUpdate,
    };
  });

  const matched = rows.filter(r => r.match_count > 0).length;
  const unmatched = rows.length - matched;
  const priceUpdates = rows.filter(r => r.price_changed).length;
  const stockUpdates = rows.filter(
  r => r.match_count > 0 && r.stock_changed
).length;

  res.json({
    ok: true,
    summary: {
      wc_total: rows.length,
      matched,
      unmatched,
      total_neotech_hits: rows.reduce((s, r) => s + r.match_count, 0),
      price_updates: priceUpdates,
      stock_updates: stockUpdates,
    },
    rows,
  });
});

// Debug endpoint — shows first 20 matched rows with raw comparison values
app.get('/match/debug', (req, res) => {
  if (!scraperState.results || !wcState.products.length)
    return res.status(400).json({ ok: false, reason: 'Run scraper + WC first' });
  const neotechIndex = buildNeotechIndex(scraperState.results);
  const debug = wcState.products.slice(0, 50).map(p => {
    const normSku = normaliseSku(p.sku || '');
    const matches = normSku ? (neotechIndex.get(normSku.toLowerCase()) || []) : [];
    const best = matches[0] || null;
    return {
      wc_id: p.id,
      wc_name: p.name,
      sku: p.sku,
      wc_price_raw: p.price,
      wc_price_type: typeof p.price,
      wc_stock_status: p.stock_status,
      wc_manage_stock: p.manage_stock,
      wc_stock_qty: p.stock_quantity,
      neo_price_raw: best ? best.price : null,
      neo_in_stock: best ? best.in_stock : null,
      match_count: matches.length,
    };
  });
  res.json(debug);
});

// ══════════════════════════════════════════════════════════════════════════════
// SYNC — update WC products whose price or stock differs from Neotech
// ══════════════════════════════════════════════════════════════════════════════

let syncState = {
  status: 'idle',   // idle | running | done | error
  total: 0,
  done: 0,
  failed: 0,
  results: [],      // { wc_id, wc_name, ok, error, price_changed, stock_changed }
};

function buildSyncQueue() {
  if (!scraperState.results || !wcState.products.length) return null;
  const neotechIndex = buildNeotechIndex(scraperState.results);

  return wcState.products
    .map(wcProduct => {
      const normSku = normaliseSku(wcProduct.sku || '');
      const lookupKey = (normSku || '').toLowerCase();
      const matches = lookupKey ? (neotechIndex.get(lookupKey) || []) : [];
      if (!matches.length) return null;

      const best = matches[0];
      const wcPriceRaw = wcProduct.price != null && wcProduct.price !== '' ? parseFloat(wcProduct.price) : null;
      const wcPrice = wcPriceRaw != null ? Math.round(wcPriceRaw * 100) / 100 : null;
      const wcInStock = wcProduct.stock_status !== 'outofstock';
      const neoPrice = best.price != null ? Math.round(best.price * 100) / 100 : null;
      const neoInStock = best.in_stock != null ? Boolean(best.in_stock) : null;

      const priceChanged = neoPrice !== null && wcPrice !== null && wcPrice !== neoPrice;
      const stockChanged = neoInStock !== null && wcInStock !== neoInStock;
      if (!priceChanged && !stockChanged) return null;

      return {
        wc_id: wcProduct.id,
        wc_name: wcProduct.name,
        neo_price: neoPrice,
        neo_in_stock: neoInStock,
        price_changed: priceChanged,
        stock_changed: stockChanged,
      };
    })
    .filter(Boolean);
}

app.post('/sync', async (req, res) => {
  if (syncState.status === 'running')
    return res.status(409).json({ ok: false, reason: 'Sync already running' });
  if (!WC_URL || !WC_KEY || !WC_SECRET)
    return res.status(400).json({ ok: false, reason: 'WC env vars not set' });

  const queue = buildSyncQueue();
  if (!queue) return res.status(400).json({ ok: false, reason: 'Run scraper + WC fetch first' });
  if (!queue.length) return res.json({ ok: true, message: 'Nothing to update', results: [] });

  syncState = { status: 'running', total: queue.length, done: 0, failed: 0, results: [] };
  emit('sync_state', { state: { ...syncState } });

  // Respond immediately so the client knows sync started — include exact wc_ids being processed
  res.json({ ok: true, total: queue.length, queued_ids: queue.map(q => q.wc_id) });

  const base = WC_URL.replace(/\/$/, '');
  const authHeader = 'Basic ' + Buffer.from(`${WC_KEY}:${WC_SECRET}`).toString('base64');

  for (const item of queue) {
    const body = {};
    if (item.price_changed) body.regular_price = String(item.neo_price);
    if (item.stock_changed) body.stock_status = item.neo_in_stock ? 'instock' : 'outofstock';

    try {
      const r = await fetch(`${base}/wp-json/wc/v3/products/${item.wc_id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Authorization': authHeader },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const txt = await r.text();
        throw new Error(`HTTP ${r.status}: ${txt.slice(0, 120)}`);
      }
      syncState.done++;
      syncState.results.push({
        wc_id: item.wc_id, wc_name: item.wc_name, ok: true,
        price_changed: item.price_changed, stock_changed: item.stock_changed
      });
    } catch (err) {
      syncState.failed++;
      syncState.results.push({
        wc_id: item.wc_id, wc_name: item.wc_name, ok: false,
        error: err.message, price_changed: item.price_changed, stock_changed: item.stock_changed
      });
    }

    emit('sync_state', { state: { ...syncState } });
    await sleep(100); // gentle rate-limit
  }

  syncState.status = syncState.failed > 0 ? 'done_with_errors' : 'done';
  emit('sync_state', { state: { ...syncState } });
});

app.get('/sync/state', (req, res) => res.json(syncState));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.listen(PORT, () => {
  console.log(`\n✅ Combined app running: http://localhost:${PORT}\n`);
  if (!WC_URL || !WC_KEY || !WC_SECRET) console.warn('⚠  WC env vars not set — WooCommerce panel will show error\n');
});