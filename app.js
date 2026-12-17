'use strict';

// ============================================================
// CONSTANTS
// ============================================================

const BLOCKSCOUT   = 'https://eth.blockscout.com/api/v2';
const COINBASE     = 'https://api.exchange.coinbase.com';

const GENESIS_TIME    = 1606824023; // Dec 1 2020 12:00:23 UTC
const SLOT_DURATION   = 12;         // seconds
const GWEI            = 1e9;
const WEI             = 1e18;
const MERGE_TS        = 1663224179; // Sep 15 2022 — first post-merge slot
const CACHE_VERSION   = 4;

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
// ALCHEMY KEY MANAGEMENT
// ============================================================

const ALCHEMY_KEY_STORAGE = 'eth-tax-alchemy-key';

function getAlchemyKey() {
  return localStorage.getItem(ALCHEMY_KEY_STORAGE) || '';
}

function saveAlchemyKey(key) {
  if (key) localStorage.setItem(ALCHEMY_KEY_STORAGE, key.trim());
  else localStorage.removeItem(ALCHEMY_KEY_STORAGE);
}

function alchemyBase() {
  return `https://eth-mainnetbeacon.g.alchemy.com/v2/${getAlchemyKey()}`;
}

// ============================================================
// SLOT / EPOCH MATH
// ============================================================

/**
 * Returns the beacon chain slot number at the start of a given UTC date.
 * Uses the standard formula: slot = floor((unix_ts - genesis) / slot_duration)
 */
function dateToSlot(year, month, day) {
  const ts = Date.UTC(year, month, day) / 1000; // month is 0-indexed
  if (ts <= GENESIS_TIME) return 0;
  return Math.floor((ts - GENESIS_TIME) / SLOT_DURATION);
}

// ============================================================
// CANCELLATION + RATE-LIMITED FETCH
// ============================================================

let cancelled = false;

function checkCancelled() {
  if (cancelled) throw new Error('CANCELLED');
}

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
// VALIDATOR DISCOVERY (from Blockscout withdrawals)
// ============================================================

/**
 * Discovers unique validator indices associated with an address by scanning
 * its beacon chain withdrawal history on Blockscout.
 * Returns a sorted array of validator index numbers.
 */
async function discoverValidatorIndices(address) {
  const ck  = cacheKey('valindices', address.toLowerCase());
  const hit = cacheGet(ck);
  if (hit) return hit;

  const seen   = new Set();
  let   cursor = null;
  let   pages  = 0;

  while (pages < 20) { // cap at 20 pages to avoid runaway
    checkCancelled();
    let url = `${BLOCKSCOUT}/addresses/${address}/withdrawals`;
    if (cursor) url += `?${new URLSearchParams(cursor)}`;

    const data = await apiFetch(url);
    pages++;

    if (!data.items || !data.items.length) break;
    data.items.forEach(w => seen.add(w.validator_index));

    if (!data.next_page_params) break;
    cursor = data.next_page_params;
  }

  const result = [...seen].sort((a, b) => a - b);
  if (result.length) cacheSet(ck, result, DAY_MS);
  return result;
}

// ============================================================
// ALCHEMY BEACON — DAILY BALANCE QUERIES
// ============================================================

/**
 * Fetches the balance (in Gwei) for one or more validators at a specific slot.
 * Uses the standard Ethereum Beacon API batch endpoint.
 * Returns { validatorIndex (number): balanceGwei (number) }
 */
async function fetchBalancesAtSlot(slot, validatorIndices) {
  const ck  = cacheKey('slot', slot, validatorIndices.join(','));
  const hit = cacheGet(ck);
  if (hit) return hit;

  const ids  = validatorIndices.join(',');
  const data = await apiFetch(`${alchemyBase()}/eth/v1/beacon/states/${slot}/validators?id=${ids}`);

  if (!data.data) throw new Error(`Alchemy returned no validator data for slot ${slot}.`);

  const result = {};
  for (const v of data.data) {
    result[Number(v.index)] = Number(v.balance); // balance in Gwei
  }

  // Cache finalized slots indefinitely; unfinalized for 1 hour
  const finalized = data.finalized === true;
  cacheSet(ck, result, finalized ? YEAR_MS * 10 : DAY_MS);
  return result;
}

/**
 * Fetches one balance snapshot per UTC day for the entire year, plus Dec 31
 * of the prior year as the opening baseline.
 *
 * Returns an array of { date, balances: { validatorIndex: gwei } } objects
 * sorted chronologically.
 */
async function fetchYearlyDailyBalances(validatorIndices, year, onProgress) {
  const ck  = cacheKey('yearbal', validatorIndices.join(','), year);
  const hit = cacheGet(ck);
  if (hit) return hit;

  const days = [];

  // Dec 31 of prior year as the opening baseline for Jan 1 deltas
  days.push({ year: year - 1, month: 11, day: 31 }); // month 11 = December (0-indexed)

  // Every day of the target year
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInYear = isLeap ? 366 : 365;
  const start = new Date(Date.UTC(year, 0, 1));
  for (let d = 0; d < daysInYear; d++) {
    const dt = new Date(start.getTime() + d * DAY_MS);
    days.push({ year: dt.getUTCFullYear(), month: dt.getUTCMonth(), day: dt.getUTCDate() });
  }

  const snapshots = [];

  for (let i = 0; i < days.length; i++) {
    checkCancelled();
    const { year: y, month: m, day: d } = days[i];
    const slot     = dateToSlot(y, m, d);
    const dateStr  = new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
    const balances = await fetchBalancesAtSlot(slot, validatorIndices);

    snapshots.push({ date: dateStr, balances });

    if (onProgress) onProgress((i + 1) / days.length);
  }

  cacheSet(ck, snapshots, DAY_MS);
  return snapshots;
}

// ============================================================
// BLOCKSCOUT — EXECUTION REWARDS (INCOMING TRANSACTIONS)
// ============================================================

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
      if (ts < MERGE_TS)       { haveOlderThanYear = true; continue; }
      if (ts < yearStart)      { haveOlderThanYear = true; continue; }
      if (ts >= yearEnd)       continue;
      if (tx.status !== 'ok') continue;

      const value = BigInt(tx.value || '0');
      if (value === 0n)        continue;
      if (Number(value) / WEI >= 10) continue; // exclude 32 ETH deposit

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

    for (const [ts, , , , close] of data) {
      const date = new Date(ts * 1000).toISOString().slice(0, 10);
      if (!map[date]) map[date] = close;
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

/**
 * Computes daily consensus rewards from Alchemy balance snapshots.
 *
 * reward_D = max(0, balance_D_gwei - balance_{D-1}_gwei)
 *
 * Positive deltas = staking rewards accrued.
 * Negative deltas = withdrawal sweeps or penalties — not income, ignored.
 * Activation day (prev balance = 0) is skipped to avoid counting 32 ETH deposit.
 */
function calcConsensusRewards(snapshots, priceMap, year) {
  const rows = [];
  const yearPrefix = `${year}-`;

  for (let i = 1; i < snapshots.length; i++) {
    const prevSnap = snapshots[i - 1];
    const currSnap = snapshots[i];

    if (!currSnap.date.startsWith(yearPrefix)) continue;

    const price = priceMap[currSnap.date];
    if (!price) continue;

    for (const [idxStr, currGwei] of Object.entries(currSnap.balances)) {
      const idx      = Number(idxStr);
      const prevGwei = prevSnap.balances[idx] ?? 0;

      // Skip activation day — prev balance 0 means validator just deposited
      if (prevGwei === 0) continue;

      const deltaGwei = currGwei - prevGwei;
      if (deltaGwei <= 0) continue; // withdrawal sweep or no change

      const rewardEth = deltaGwei / GWEI;
      rows.push({
        date:          currSnap.date,
        type:          'Consensus',
        validatorIndex: idx,
        rewardEth,
        ethPriceUsd:   price,
        incomeUsd:     rewardEth * price,
      });
    }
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

function buildCSV(allRows, year, address, validatorIndices) {
  const lines = [];
  lines.push(`# Ethereum Staking Tax Report — Tax Year ${year}`);
  lines.push(`# Generated: ${new Date().toISOString()}`);
  lines.push(`# Address: ${address}`);
  lines.push(`# Validators: ${validatorIndices.join(', ')}`);
  lines.push(`# Method: Alchemy beacon archive daily balance delta (consensus) + Blockscout incoming ETH (execution)`);
  lines.push(`# Consensus income recognized daily at the fair market value of rewards earned each day.`);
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

  const consRows = allRows.filter(r => r.type === 'Consensus');
  const execRows = allRows.filter(r => r.type === 'Execution');
  const totalEth = allRows.reduce((s, r) => s + r.rewardEth, 0);
  const totalUsd = allRows.reduce((s, r) => s + r.incomeUsd, 0);

  lines.push('');
  lines.push('# Summary');
  lines.push(`Consensus Layer Total,,,${consRows.reduce((s,r) => s+r.rewardEth, 0).toFixed(8)},,${consRows.reduce((s,r) => s+r.incomeUsd, 0).toFixed(2)}`);
  lines.push(`Execution Layer Total,,,${execRows.reduce((s,r) => s+r.rewardEth, 0).toFixed(8)},,${execRows.reduce((s,r) => s+r.incomeUsd, 0).toFixed(2)}`);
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

  for (let y = currentYear; y >= 2020; y--) {
    const opt = document.createElement('option');
    opt.value = y;
    opt.textContent = y;
    if (y === currentYear - 1) opt.selected = true; // default to last full year
    sel.appendChild(opt);
  }

  sel.addEventListener('change', () => {
    const y = parseInt(sel.value);
    const noteEl = $('year-note');
    if (y === currentYear) {
      noteEl.textContent = '(year in progress — data through yesterday)';
    } else if (y === 2020) {
      noteEl.textContent = '(Beacon Chain launched Dec 1 — only December data available)';
    } else {
      noteEl.textContent = '';
    }
  });

  sel.dispatchEvent(new Event('change'));
}

// ============================================================
// RENDER RESULTS
// ============================================================

function renderResults(allRows, year, address, validatorIndices) {
  const consRows = allRows.filter(r => r.type === 'Consensus');
  const execRows = allRows.filter(r => r.type === 'Execution');

  const consEth = consRows.reduce((s, r) => s + r.rewardEth, 0);
  const consUsd = consRows.reduce((s, r) => s + r.incomeUsd, 0);
  const execEth = execRows.reduce((s, r) => s + r.rewardEth, 0);
  const execUsd = execRows.reduce((s, r) => s + r.incomeUsd, 0);

  $('results-year-label').textContent = `— ${year}`;
  $('stat-consensus-eth').textContent = `${fmtEth(consEth)} ETH`;
  $('stat-consensus-usd').textContent = fmtUsd(consUsd);
  $('stat-execution-eth').textContent = `${fmtEth(execEth)} ETH`;
  $('stat-execution-usd').textContent = fmtUsd(execUsd);
  $('stat-total-eth').textContent     = `${fmtEth(consEth + execEth)} ETH`;
  $('stat-total-usd').textContent     = fmtUsd(consUsd + execUsd);

  const notice = $('execution-notice');
  notice.textContent =
    `Consensus rewards calculated from daily beacon chain balance deltas via Alchemy archive node ` +
    `(${consRows.length} days with rewards). Income recognized at the daily closing ETH/USD price. ` +
    `Execution rewards reflect the exact block proposal date.`;
  notice.hidden = false;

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
    downloadCSV(buildCSV(allRows, year, address, validatorIndices), year);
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
    setProgress(5);

    // Step 2 — Discover validator indices from Blockscout withdrawal history
    setProgressLabel('Discovering validator indices from withdrawal history…');
    let validatorIndices = [];

    const manualInput = $('validator-indices').value.trim();
    if (manualInput) {
      validatorIndices = manualInput
        .split(/[\s,]+/)
        .map(s => s.trim())
        .filter(s => /^\d+$/.test(s))
        .map(Number);
    }

    if (!validatorIndices.length) {
      validatorIndices = await discoverValidatorIndices(address);
    }

    if (!validatorIndices.length) {
      showCard('input-card');
      showError(
        'Could not discover validator indices for this address. ' +
        'Enter your validator index number(s) manually in the optional field above.'
      );
      return;
    }

    setProgressLabel(`Found validator(s): ${validatorIndices.join(', ')}`);
    setProgress(10);

    // Step 3 — Daily balance snapshots via Alchemy
    setProgressLabel(`Fetching daily balances for ${year} (this takes ~1 minute)…`);
    const snapshots = await fetchYearlyDailyBalances(validatorIndices, year, frac => {
      setProgress(10 + frac * 70); // 10–80%
      setProgressLabel(
        `Fetching daily beacon balances… ${Math.round(frac * 100)}% ` +
        `(day ${Math.round(frac * 366)}/366)`
      );
    });
    setProgress(80);

    // Step 4 — Calculate consensus rewards from balance deltas
    const consensusRows = calcConsensusRewards(snapshots, priceMap, year);
    setProgressLabel(`Consensus: ${consensusRows.length} days with rewards.`);
    setProgress(85);

    // Step 5 — Execution rewards via Blockscout
    setProgressLabel('Fetching execution rewards from Blockscout…');
    const execTxs  = await fetchExecutionRewards(address, year);
    const execRows = calcExecutionRewards(execTxs, priceMap);
    setProgressLabel(`Execution: ${execRows.length} block proposal reward(s).`);
    setProgress(95);

    const allRows = [...consensusRows, ...execRows];

    if (!allRows.length) {
      showCard('input-card');
      showError(`No staking rewards found for ${year}. Check the address and year.`);
      return;
    }

    setProgress(100);
    renderResults(allRows, year, address, validatorIndices);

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

  // Pre-fill Alchemy key from localStorage
  const keyInput = $('alchemy-key');
  keyInput.value = getAlchemyKey();
  keyInput.addEventListener('input', () => saveAlchemyKey(keyInput.value));

  $('calculate-btn').addEventListener('click', async () => {
    hideError();

    const address = $('staking-address').value.trim();
    const year    = parseInt($('tax-year').value);

    if (!getAlchemyKey()) {
      showError('An Alchemy API key is required. Get a free one at alchemy.com.');
      return;
    }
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
  $('reset-btn').addEventListener('click', () => { showCard('input-card'); hideError(); });
});
