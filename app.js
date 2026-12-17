'use strict';

// ============================================================
// CONSTANTS
// ============================================================

const BLOCKSCOUT  = 'https://eth.blockscout.com/api/v2';
const COINBASE    = 'https://api.exchange.coinbase.com';

// Sep 15 2022 06:42:59 UTC — first post-merge slot
const MERGE_TS    = 1663224179;
// Apr 12 2023 22:27:35 UTC — Shanghai/Capella activation (withdrawals enabled)
const SHANGHAI_TS = 1681338455;

const WEI     = 1e18;
const CACHE_VERSION = 3;

// ============================================================
// CACHE
// ============================================================

function cacheKey(...parts) {
  return `eth-tax-v${CACHE_VERSION}:${parts.join(':')}`;
}

function cacheGet(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const { data, expires } = JSON.parse(raw);
    if (Date.now() > expires) { localStorage.removeItem(key); return null; }
    return data;
  } catch { return null; }
}

function cacheSet(key, data, ttlMs) {
  try {
    localStorage.setItem(key, JSON.stringify({ data, expires: Date.now() + ttlMs }));
  } catch { /* quota exceeded */ }
}

const DAY_MS  = 86_400_000;
const YEAR_MS = 365 * DAY_MS;

// ============================================================
// CANCELLATION
// ============================================================

let cancelled = false;

function checkCancelled() {
  if (cancelled) throw new Error('CANCELLED');
}

// ============================================================
// RATE-LIMITED FETCH
// ============================================================

let lastFetchAt = 0;
const FETCH_INTERVAL_MS = 200;

async function apiFetch(url) {
  checkCancelled();
  const wait = FETCH_INTERVAL_MS - (Date.now() - lastFetchAt);
  if (wait > 0) await sleep(wait);
  lastFetchAt = Date.now();

  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(`Network error: ${err.message}`);
  }

  if (res.status === 429) {
    setProgressLabel('Rate limited — waiting 30 s…');
    await sleep(30_000);
    checkCancelled();
    res = await fetch(url);
  }

  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================
// BLOCKSCOUT — CONSENSUS REWARDS (WITHDRAWALS)
// ============================================================

/**
 * Fetches all beacon chain withdrawal sweeps to `address` within `year`.
 * These represent consensus layer staking rewards automatically swept
 * post-Shanghai (April 2023). Returns array of Blockscout withdrawal objects.
 */
async function fetchWithdrawals(address, year) {
  const ck = cacheKey('withdrawals', address.toLowerCase(), year);
  const hit = cacheGet(ck);
  if (hit) return hit;

  const yearStart = Date.UTC(year, 0, 1) / 1000;
  const yearEnd   = Date.UTC(year + 1, 0, 1) / 1000;

  const all    = [];
  let   cursor = null;
  let   page   = 0;

  while (true) {
    checkCancelled();
    let url = `${BLOCKSCOUT}/addresses/${address}/withdrawals`;
    if (cursor) url += `?${new URLSearchParams(cursor)}`;

    const data = await apiFetch(url);
    page++;

    if (!data.items || !data.items.length) break;

    let haveOlderThanYear = false;

    for (const w of data.items) {
      const ts = new Date(w.timestamp).getTime() / 1000;
      if (ts >= yearStart && ts < yearEnd) {
        all.push(w);
      }
      if (ts < yearStart) haveOlderThanYear = true;
    }

    if (haveOlderThanYear || !data.next_page_params) break;

    cursor = data.next_page_params;

    if (page % 5 === 0) {
      setProgressLabel(`Fetching consensus withdrawals… (${all.length} so far)`);
    }
  }

  const isCurrentYear = year === new Date().getFullYear();
  cacheSet(ck, all, isCurrentYear ? DAY_MS : YEAR_MS);
  return all;
}

// ============================================================
// BLOCKSCOUT — EXECUTION REWARDS (INCOMING TRANSACTIONS)
// ============================================================

/**
 * Fetches execution layer rewards for `address` within `year`.
 * Post-merge block proposals pay the fee recipient as a regular ETH transfer.
 *
 * Filters applied:
 *  - Only post-merge transactions (Sep 15 2022+)
 *  - Only transactions with ETH value > 0
 *  - Excludes deposits >= 10 ETH (initial 32 ETH stake appears here)
 *  - Only successful transactions
 */
async function fetchExecutionRewards(address, year) {
  const ck = cacheKey('execrewards', address.toLowerCase(), year);
  const hit = cacheGet(ck);
  if (hit) return hit;

  const yearStart = Date.UTC(year, 0, 1) / 1000;
  const yearEnd   = Date.UTC(year + 1, 0, 1) / 1000;

  const all    = [];
  let   cursor = null;

  while (true) {
    checkCancelled();
    let url = `${BLOCKSCOUT}/addresses/${address}/transactions?filter=to`;
    if (cursor) url += `&${new URLSearchParams(cursor)}`;

    const data = await apiFetch(url);
    if (!data.items || !data.items.length) break;

    let haveOlderThanYear = false;

    for (const tx of data.items) {
      const ts = new Date(tx.timestamp).getTime() / 1000;

      if (ts < MERGE_TS) { haveOlderThanYear = true; continue; }
      if (ts < yearStart || ts >= yearEnd) {
        if (ts < yearStart) haveOlderThanYear = true;
        continue;
      }
      if (tx.status !== 'ok') continue;

      const value = BigInt(tx.value || '0');
      if (value === 0n) continue;

      const ethValue = Number(value) / WEI;
      if (ethValue >= 10) continue; // Exclude initial deposit (32 ETH)

      all.push(tx);
    }

    if (haveOlderThanYear || !data.next_page_params) break;
    cursor = data.next_page_params;
  }

  const isCurrentYear = year === new Date().getFullYear();
  cacheSet(ck, all, isCurrentYear ? DAY_MS : YEAR_MS);
  return all;
}

// ============================================================
// COINBASE EXCHANGE — ETH/USD PRICE HISTORY
// ============================================================

/**
 * Fetches daily ETH/USD closing prices for `year` from Coinbase Exchange.
 * No API key required. Returns { 'YYYY-MM-DD': closePrice } map.
 * Pages through the year in 300-day windows (Coinbase max per request).
 */
async function fetchEthPrices(year) {
  const ck = cacheKey('prices-cb', year);
  const hit = cacheGet(ck);
  if (hit) return hit;

  const yearStart = Date.UTC(year, 0, 1);
  const yearEnd   = Date.UTC(year + 1, 0, 1);
  const WINDOW_MS = 300 * 86400 * 1000;

  const map = {};
  let   windowStart = yearStart;

  while (windowStart < yearEnd) {
    const windowEnd = Math.min(windowStart + WINDOW_MS, yearEnd);
    const start = new Date(windowStart).toISOString();
    const end   = new Date(windowEnd).toISOString();

    const data = await apiFetch(
      `${COINBASE}/products/ETH-USD/candles?granularity=86400&start=${start}&end=${end}`
    );

    if (!Array.isArray(data)) throw new Error('Unexpected response from Coinbase price API.');

    // Candles: [unix_seconds, low, high, open, close, volume] — newest first
    for (const [ts, , , , close] of data) {
      const date = new Date(ts * 1000).toISOString().slice(0, 10);
      if (!map[date]) map[date] = close; // first seen = newest candle for that day
    }

    windowStart = windowEnd;
  }

  if (!Object.keys(map).length) throw new Error('No price data returned from Coinbase for that year.');

  const isCurrentYear = year === new Date().getFullYear();
  cacheSet(ck, map, isCurrentYear ? DAY_MS : YEAR_MS);
  return map;
}

// ============================================================
// REWARD CALCULATION
// ============================================================

function calcConsensusRewards(withdrawals, priceMap) {
  const rows = [];

  for (const w of withdrawals) {
    const date     = w.timestamp.slice(0, 10);
    const rewardEth = parseInt(w.amount) / WEI;
    const price    = priceMap[date];
    if (!price || rewardEth <= 0) continue;

    rows.push({
      date,
      type:          'Consensus',
      validatorIndex: w.validator_index,
      rewardEth,
      ethPriceUsd:   price,
      incomeUsd:     rewardEth * price,
    });
  }

  return rows;
}

function calcExecutionRewards(txs, priceMap) {
  const rows = [];

  for (const tx of txs) {
    const date      = tx.timestamp.slice(0, 10);
    const rewardEth = Number(BigInt(tx.value)) / WEI;
    const price     = priceMap[date];
    if (!price || rewardEth <= 0) continue;

    rows.push({
      date,
      type:          'Execution',
      validatorIndex: 'fee-recipient',
      rewardEth,
      ethPriceUsd:   price,
      incomeUsd:     rewardEth * price,
    });
  }

  return rows;
}

// ============================================================
// CSV GENERATION
// ============================================================

function buildCSV(allRows, year, address) {
  const lines = [];
  lines.push(`# Ethereum Staking Tax Report — Tax Year ${year}`);
  lines.push(`# Generated: ${new Date().toISOString()}`);
  lines.push(`# Address: ${address}`);
  lines.push(`# Method: Blockscout withdrawal sweeps (consensus) + incoming ETH transfers (execution)`);
  lines.push(`# Note: Consensus rewards reflect withdrawal dates (post-Shanghai, April 2023+).`);
  lines.push(`# DISCLAIMER: Not tax advice. Consult a qualified tax professional.`);
  lines.push('');
  lines.push('Date,Type,Validator Index,Reward ETH,ETH Price USD,Income USD');

  const sorted = [...allRows].sort((a, b) => a.date.localeCompare(b.date));
  for (const r of sorted) {
    lines.push([
      r.date,
      r.type,
      r.validatorIndex,
      r.rewardEth.toFixed(8),
      r.ethPriceUsd.toFixed(2),
      r.incomeUsd.toFixed(2),
    ].join(','));
  }

  const totalEth = allRows.reduce((s, r) => s + r.rewardEth, 0);
  const totalUsd = allRows.reduce((s, r) => s + r.incomeUsd, 0);
  const consRows = allRows.filter(r => r.type === 'Consensus');
  const execRows = allRows.filter(r => r.type === 'Execution');

  lines.push('');
  lines.push('# Summary');
  lines.push(`Consensus Layer Total,,,${consRows.reduce((s, r) => s + r.rewardEth, 0).toFixed(8)},,${consRows.reduce((s, r) => s + r.incomeUsd, 0).toFixed(2)}`);
  lines.push(`Execution Layer Total,,,${execRows.reduce((s, r) => s + r.rewardEth, 0).toFixed(8)},,${execRows.reduce((s, r) => s + r.incomeUsd, 0).toFixed(2)}`);
  lines.push(`Grand Total,,,${totalEth.toFixed(8)},,${totalUsd.toFixed(2)}`);

  return lines.join('\n');
}

function downloadCSV(csv, year) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url;
  a.download = `eth-staking-tax-${year}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ============================================================
// UI HELPERS
// ============================================================

function $(id) { return document.getElementById(id); }

function setProgressLabel(text) { $('progress-label').textContent = text; }
function setProgress(pct) { $('progress-bar').style.width = `${Math.min(100, Math.round(pct))}%`; }

function showCard(id) {
  document.querySelectorAll('.card').forEach(c => { c.hidden = c.id !== id; });
}

function showError(msg) {
  const el = $('input-error');
  el.textContent = msg;
  el.hidden = false;
}

function hideError() { $('input-error').hidden = true; }

function fmtEth(n) {
  return n.toLocaleString('en-US', { minimumFractionDigits: 8, maximumFractionDigits: 8 });
}

function fmtUsd(n) {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

// ============================================================
// YEAR DROPDOWN
// ============================================================

function populateYearDropdown() {
  const sel         = $('tax-year');
  const currentYear = new Date().getFullYear();

  for (let y = currentYear; y >= 2022; y--) {
    const opt = document.createElement('option');
    opt.value = y;
    opt.textContent = y;
    sel.appendChild(opt);
  }

  sel.addEventListener('change', () => {
    const y      = parseInt(sel.value);
    const noteEl = $('year-note');
    const shanghaiYear = new Date(SHANGHAI_TS * 1000).getFullYear(); // 2023

    if (y === currentYear) {
      noteEl.textContent = '(year in progress — data through most recent withdrawal)';
    } else if (y < shanghaiYear) {
      noteEl.textContent = '(pre-Shanghai: only execution rewards available for Sep–Dec 2022)';
    } else {
      noteEl.textContent = '';
    }
  });

  sel.dispatchEvent(new Event('change'));
}

// ============================================================
// RENDER RESULTS
// ============================================================

function renderResults(allRows, year, address) {
  const consRows = allRows.filter(r => r.type === 'Consensus');
  const execRows = allRows.filter(r => r.type === 'Execution');

  const consEth = consRows.reduce((s, r) => s + r.rewardEth, 0);
  const consUsd = consRows.reduce((s, r) => s + r.incomeUsd, 0);
  const execEth = execRows.reduce((s, r) => s + r.rewardEth, 0);
  const execUsd = execRows.reduce((s, r) => s + r.incomeUsd, 0);

  $('results-year-label').textContent     = `— ${year}`;
  $('stat-consensus-eth').textContent     = `${fmtEth(consEth)} ETH`;
  $('stat-consensus-usd').textContent     = fmtUsd(consUsd);
  $('stat-execution-eth').textContent     = `${fmtEth(execEth)} ETH`;
  $('stat-execution-usd').textContent     = fmtUsd(execUsd);
  $('stat-total-eth').textContent         = `${fmtEth(consEth + execEth)} ETH`;
  $('stat-total-usd').textContent         = fmtUsd(consUsd + execUsd);

  // Method note
  const notice = $('execution-notice');
  notice.textContent =
    'Consensus rewards reflect the date ETH was withdrawn to your wallet ' +
    '(post-Shanghai sweep dates), not the date each epoch was earned. ' +
    'Execution rewards reflect the exact date of each block proposal. ' +
    'Pre-April 2023 consensus rewards are not captured by this method.';
  notice.hidden = false;

  // Preview table
  const sorted = [...allRows].sort((a, b) => a.date.localeCompare(b.date));
  const tbody  = $('preview-body');
  tbody.innerHTML = '';
  for (const r of sorted.slice(0, 50)) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${r.date}</td>
      <td class="type-${r.type.toLowerCase()}">${r.type}</td>
      <td>${r.validatorIndex}</td>
      <td>${r.rewardEth.toFixed(8)}</td>
      <td>${r.ethPriceUsd.toFixed(2)}</td>
      <td>${r.incomeUsd.toFixed(2)}</td>
    `;
    tbody.appendChild(tr);
  }

  $('preview-count').textContent = allRows.length.toLocaleString();

  $('download-btn').onclick = () => {
    downloadCSV(buildCSV(allRows, year, address), year);
  };

  showCard('results-card');
}

// ============================================================
// MAIN CALCULATION FLOW
// ============================================================

async function runCalculation(address, year) {
  cancelled = false;
  showCard('progress-card');
  setProgress(0);

  try {
    // Step 1 — ETH prices
    setProgressLabel(`Fetching ETH/USD prices for ${year}…`);
    const priceMap = await fetchEthPrices(year);
    setProgress(20);

    // Step 2 — Consensus withdrawals (post-Shanghai only)
    const shanghaiYear = new Date(SHANGHAI_TS * 1000).getFullYear();
    let consensusRows = [];

    if (year >= shanghaiYear) {
      setProgressLabel('Fetching consensus withdrawal history…');
      const withdrawals = await fetchWithdrawals(address, year);
      consensusRows = calcConsensusRewards(withdrawals, priceMap);
      setProgressLabel(`Found ${withdrawals.length} withdrawal event(s).`);
    } else {
      setProgressLabel('Pre-Shanghai year — skipping consensus withdrawals.');
    }
    setProgress(60);

    // Step 3 — Execution rewards (post-merge only)
    setProgressLabel('Fetching execution reward transactions…');
    const execTxs    = await fetchExecutionRewards(address, year);
    const execRows   = calcExecutionRewards(execTxs, priceMap);
    setProgressLabel(`Found ${execTxs.length} execution reward(s).`);
    setProgress(90);

    const allRows = [...consensusRows, ...execRows];

    if (!allRows.length) {
      showCard('input-card');
      showError(
        `No staking rewards found for ${year}. ` +
        (year < shanghaiYear
          ? 'Pre-April 2023 consensus rewards cannot be tracked without a beacon archive node. '
          : '') +
        'Double-check the address and year.'
      );
      return;
    }

    setProgress(100);
    renderResults(allRows, year, address);

  } catch (err) {
    if (err.message === 'CANCELLED') { showCard('input-card'); return; }
    showCard('input-card');
    showError(`Error: ${err.message}`);
  }
}

// ============================================================
// EVENT WIRING
// ============================================================

document.addEventListener('DOMContentLoaded', () => {
  populateYearDropdown();

  $('calculate-btn').addEventListener('click', async () => {
    hideError();

    const address = $('staking-address').value.trim();
    const year    = parseInt($('tax-year').value);

    if (!address) {
      showError('Enter your withdrawal / fee recipient address.');
      return;
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      showError('Address must be a valid 0x Ethereum address (42 characters).');
      return;
    }

    $('calculate-btn').disabled = true;
    try {
      await runCalculation(address, year);
    } finally {
      $('calculate-btn').disabled = false;
    }
  });

  $('cancel-btn').addEventListener('click', () => { cancelled = true; });

  $('reset-btn').addEventListener('click', () => {
    showCard('input-card');
    hideError();
  });
});
