'use strict';

// ============================================================
// CONSTANTS
// ============================================================

const GENESIS_TIME    = 1606824023; // Unix seconds — Dec 1, 2020 12:00:23 UTC
const SLOT_DURATION   = 12;         // seconds per slot
const SLOTS_PER_EPOCH = 32;
const GWEI            = 1e9;
const WEI             = 1e18;
const CACHE_VERSION   = 2;
const MERGE_SLOT      = 4700013;    // Sep 15, 2022 — first post-merge slot

const BEACONCHAIN = 'https://beaconcha.in/api/v1';
const COINBASE    = 'https://api.exchange.coinbase.com';

// ============================================================
// API KEY MANAGEMENT
// ============================================================

const API_KEY_STORAGE = 'eth-tax-beaconchain-apikey';

function getApiKey() {
  return localStorage.getItem(API_KEY_STORAGE) || '';
}

function saveApiKey(key) {
  if (key) localStorage.setItem(API_KEY_STORAGE, key);
}

/** Appends the API key to a Beaconcha.in URL as a query parameter. */
function withKey(url) {
  const key = getApiKey();
  if (!key) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}apikey=${encodeURIComponent(key)}`;
}

// ============================================================
// EPOCH / TIME UTILITIES
// ============================================================

function getCurrentEpoch() {
  const now = Math.floor(Date.now() / 1000);
  if (now <= GENESIS_TIME) return 0;
  return Math.floor((now - GENESIS_TIME) / SLOT_DURATION / SLOTS_PER_EPOCH);
}

function epochToUnix(epoch) {
  return GENESIS_TIME + epoch * SLOTS_PER_EPOCH * SLOT_DURATION;
}

function slotToUnix(slot) {
  return GENESIS_TIME + slot * SLOT_DURATION;
}

/** Returns the epoch number at the start of a UTC date string (YYYY-MM-DD). */
function dateStringToEpoch(dateStr) {
  const ts = Date.UTC(
    parseInt(dateStr.slice(0, 4)),
    parseInt(dateStr.slice(5, 7)) - 1,
    parseInt(dateStr.slice(8, 10))
  ) / 1000;
  if (ts <= GENESIS_TIME) return 0;
  const slot = Math.floor((ts - GENESIS_TIME) / SLOT_DURATION);
  return Math.floor(slot / SLOTS_PER_EPOCH);
}

function unixToDateString(ts) {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

// ============================================================
// LOCAL STORAGE CACHE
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
  } catch { /* quota exceeded — ignore */ }
}

const DAY_MS  = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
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
const FETCH_INTERVAL_MS = 150; // ~6–7 req/sec — polite without a key

async function apiFetch(url) {
  checkCancelled();
  const wait = FETCH_INTERVAL_MS - (Date.now() - lastFetchAt);
  if (wait > 0) await sleep(wait);
  lastFetchAt = Date.now();

  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(`Network error fetching ${url}: ${err.message}`);
  }

  if (res.status === 429) {
    // Back off 65 seconds and retry once
    setProgressLabel('Rate limited — waiting 65 s before retrying…');
    await sleep(65_000);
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
// BEACONCHAIN — VALIDATOR LOOKUP
// ============================================================

/**
 * Accepts an array of validator index strings/numbers and returns
 * an array of validator objects from the beaconcha.in API.
 */
async function fetchValidatorInfo(indices) {
  const key = cacheKey('valinfo', indices.sort().join(','));
  const hit = cacheGet(key);
  if (hit) return hit;

  const data = await apiFetch(withKey(`${BEACONCHAIN}/validator/${indices.join(',')}`));
  if (data.status !== 'OK') throw new Error('Beaconcha.in: could not load validator info.');

  const result = Array.isArray(data.data) ? data.data : [data.data];
  cacheSet(key, result, DAY_MS);
  return result;
}

/**
 * Returns validator objects associated with an ETH1 withdrawal/fee-recipient address.
 */
async function fetchValidatorsByAddress(address) {
  const key = cacheKey('eth1', address.toLowerCase());
  const hit = cacheGet(key);
  if (hit) return hit;

  const data = await apiFetch(withKey(`${BEACONCHAIN}/validator/eth1/${address}`));
  if (data.status !== 'OK') throw new Error('No validators found for that address.');

  const result = Array.isArray(data.data) ? data.data : [data.data];
  cacheSet(key, result, DAY_MS);
  return result;
}

// ============================================================
// BEACONCHAIN — BALANCE HISTORY
// ============================================================

/**
 * Fetches one page of balance history (newest epochs first).
 * offset = number of epoch records to skip from the most recent.
 */
async function fetchBalancePage(validatorIndex, offset, limit = 100) {
  const key = cacheKey('balpage', validatorIndex, offset, limit);
  const hit = cacheGet(key);
  if (hit) return hit;

  const data = await apiFetch(
    withKey(`${BEACONCHAIN}/validator/${validatorIndex}/balancehistory?limit=${limit}&offset=${offset}`)
  );
  if (data.status !== 'OK' || !data.data) return [];

  const result = Array.isArray(data.data) ? data.data : [data.data];
  cacheSet(key, result, WEEK_MS);
  return result;
}

/**
 * Fetches all balance epochs for a validator within a given year.
 * Uses offset to jump directly to the target year rather than paging
 * through all recent history.
 *
 * Returns an array sorted ascending by epoch.
 */
async function fetchBalanceHistoryForYear(validatorIndex, year, onProgress) {
  const ck = cacheKey('balyear', validatorIndex, year);
  const hit = cacheGet(ck);
  if (hit) return hit;

  const startEpoch = dateStringToEpoch(`${year}-01-01`);
  const endEpoch   = dateStringToEpoch(`${year + 1}-01-01`);

  // Also grab the last day of the prior year to use as the starting baseline for Jan 1.
  const prevYearLastEpoch = dateStringToEpoch(`${year}-01-01`) - 1;

  const currentEpoch = getCurrentEpoch();

  // Jump to the offset that lands near the end of our target year.
  // The API returns newest-first, so offset = how many recent epochs to skip.
  const startOffset = Math.max(0, currentEpoch - endEpoch - 5); // -5 for safety

  const LIMIT = 100;
  let offset  = startOffset;
  let allData = [];
  let gotPriorDay = false;

  while (true) {
    checkCancelled();
    const page = await fetchBalancePage(validatorIndex, offset, LIMIT);
    if (!page.length) break;

    for (const entry of page) {
      if (entry.epoch >= startEpoch && entry.epoch < endEpoch) {
        allData.push(entry);
      }
      // Grab one epoch from the prior year end as a baseline
      if (!gotPriorDay && entry.epoch < startEpoch && entry.epoch >= prevYearLastEpoch - SLOTS_PER_EPOCH * 10) {
        allData.push(entry);
        gotPriorDay = true;
      }
    }

    const minEpoch = Math.min(...page.map(e => e.epoch));

    if (onProgress) {
      const covered = endEpoch - Math.max(minEpoch, startEpoch);
      const total   = endEpoch - startEpoch;
      onProgress(Math.min(covered / total, 1));
    }

    // Stop once we've gone past the start of our year
    if (minEpoch < startEpoch - SLOTS_PER_EPOCH * 2) break;

    offset += LIMIT;
  }

  allData.sort((a, b) => a.epoch - b.epoch);
  cacheSet(ck, allData, WEEK_MS);
  return allData;
}

// ============================================================
// BEACONCHAIN — BLOCK PROPOSALS (Execution layer rewards)
// ============================================================

/**
 * Fetches all block proposals for a validator (paginated).
 * Returns only successfully proposed blocks in the target year.
 */
async function fetchProposalsForYear(validatorIndex, year) {
  const ck = cacheKey('proposals', validatorIndex, year);
  const hit = cacheGet(ck);
  if (hit) return hit;

  const yearStart = Date.UTC(year, 0, 1) / 1000;
  const yearEnd   = Date.UTC(year + 1, 0, 1) / 1000;

  let all    = [];
  let offset = 0;
  const LIMIT = 100;

  while (true) {
    checkCancelled();
    const data = await apiFetch(
      withKey(`${BEACONCHAIN}/validator/${validatorIndex}/proposals?limit=${LIMIT}&offset=${offset}`)
    );
    if (data.status !== 'OK' || !data.data || !data.data.length) break;

    const page = Array.isArray(data.data) ? data.data : [data.data];
    all.push(...page);

    if (page.length < LIMIT) break;
    offset += LIMIT;
  }

  // Filter to successful post-merge proposals in the target year
  const result = all.filter(p => {
    const isProposed = p.status === '1' || p.status === 1;
    if (!isProposed) return false;

    const slot = p.slot || 0;
    if (slot < MERGE_SLOT) return false; // pre-merge: no execution rewards

    const ts = p.exec_timestamp
      ? p.exec_timestamp
      : slotToUnix(slot);

    return ts >= yearStart && ts < yearEnd;
  });

  cacheSet(ck, result, WEEK_MS);
  return result;
}

// ============================================================
// COINBASE EXCHANGE — ETH/USD PRICE HISTORY
// ============================================================

/**
 * Fetches daily ETH/USD closing prices for a full calendar year
 * from the Coinbase Exchange public candles API (no key required).
 *
 * Endpoint returns max 300 candles per request, descending order:
 *   [unix_seconds, low, high, open, close, volume]
 *
 * We page forward through the year in 300-day windows.
 */
async function fetchEthPrices(year) {
  const ck = cacheKey('prices-cb', year);
  const hit = cacheGet(ck);
  if (hit) return hit;

  const yearStart = Date.UTC(year, 0, 1);
  const yearEnd   = Date.UTC(year + 1, 0, 1);
  const WINDOW_MS = 300 * 86400 * 1000; // 300-day window per request
  const GRANULARITY = 86400;            // daily candles

  const map = {};
  let windowStart = yearStart;

  while (windowStart < yearEnd) {
    const windowEnd = Math.min(windowStart + WINDOW_MS, yearEnd);

    const start = new Date(windowStart).toISOString();
    const end   = new Date(windowEnd).toISOString();

    const data = await apiFetch(
      `${COINBASE}/products/ETH-USD/candles?granularity=${GRANULARITY}&start=${start}&end=${end}`
    );

    if (!Array.isArray(data)) throw new Error('Coinbase API returned an unexpected response.');

    for (const [ts, , , , close] of data) {
      const date = new Date(ts * 1000).toISOString().slice(0, 10);
      // Keep the first value seen per date (candles are newest-first)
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
// REWARD CALCULATION — CONSENSUS LAYER
// ============================================================

/**
 * Given epoch-level balance history and an ETH price map, returns
 * daily consensus reward rows for the given year.
 *
 * Logic:
 *   - Sample the last epoch of each UTC day.
 *   - reward = max(0, today_balance_gwei - yesterday_balance_gwei)
 *   - Increases = staking rewards.  Decreases = withdrawals/penalties (not income).
 */
function calcConsensusRewards(epochs, priceMap, validatorIndex, year) {
  if (!epochs.length) return [];

  // Build date -> last epoch of that day
  const daily = {};
  for (const e of epochs) {
    const date = unixToDateString(epochToUnix(e.epoch));
    if (!daily[date] || e.epoch > daily[date].epoch) {
      daily[date] = e;
    }
  }

  const dates = Object.keys(daily).sort();
  const rows  = [];

  const yearPrefix = `${year}-`;

  for (let i = 1; i < dates.length; i++) {
    const prevDate = dates[i - 1];
    const currDate = dates[i];

    // Only emit rows that fall within the requested year
    if (!currDate.startsWith(yearPrefix)) continue;

    const prevBal = daily[prevDate].balance; // Gwei
    const currBal = daily[currDate].balance; // Gwei

    const rewardGwei = Math.max(0, currBal - prevBal);
    if (rewardGwei === 0) continue;

    const rewardEth = rewardGwei / GWEI;
    const price     = priceMap[currDate];
    if (!price) continue;

    rows.push({
      date:          currDate,
      type:          'Consensus',
      validatorIndex,
      rewardEth,
      ethPriceUsd:   price,
      incomeUsd:     rewardEth * price,
    });
  }

  return rows;
}

// ============================================================
// REWARD CALCULATION — EXECUTION LAYER
// ============================================================

/**
 * Attempts to extract the execution reward (in ETH) from a proposal object.
 *
 * Beaconcha.in may return the reward in different fields depending on
 * API version and whether MEV-boost was used. We try several known field
 * names and fall back to gas-based estimation if none are present.
 *
 * Returns { rewardEth, source } or null if the reward cannot be determined.
 */
function extractExecutionReward(proposal) {
  // Priority: explicit reward fields (wei or gwei depending on API version)
  const weiCandidates = [
    proposal.exec_mev_reward,
    proposal.mev_reward,
    proposal.exec_total_reward,
    proposal.total_reward,
  ];

  for (const v of weiCandidates) {
    if (v != null && v !== '' && v !== '0') {
      try {
        // May be a string (BigInt-safe) or a number
        const wei = BigInt(v);
        return { rewardEth: Number(wei) / WEI, source: 'direct' };
      } catch { /* try next */ }
    }
  }

  // Fallback: estimate from gas data if available.
  // execution_reward ≈ exec_gas_used × avg_priority_fee
  // We can't know the priority fee without full tx data, so we skip estimation
  // and return null — the UI will show a notice.
  return null;
}

function calcExecutionRewards(proposals, priceMap, validatorIndex) {
  const rows      = [];
  let missingCount = 0;

  for (const p of proposals) {
    const ts   = p.exec_timestamp ? p.exec_timestamp : slotToUnix(p.slot || 0);
    const date = unixToDateString(ts);
    const price = priceMap[date];
    if (!price) continue;

    const reward = extractExecutionReward(p);
    if (!reward) {
      missingCount++;
      continue;
    }

    rows.push({
      date,
      type:          'Execution',
      validatorIndex,
      rewardEth:     reward.rewardEth,
      ethPriceUsd:   price,
      incomeUsd:     reward.rewardEth * price,
    });
  }

  return { rows, missingCount };
}

// ============================================================
// CSV GENERATION
// ============================================================

function buildCSV(allRows, year, validators) {
  const lines = [];

  // Header metadata
  lines.push(`# Ethereum Staking Tax Report — Tax Year ${year}`);
  lines.push(`# Generated: ${new Date().toISOString()}`);
  lines.push(`# Validators: ${validators.join(', ')}`);
  lines.push(`# DISCLAIMER: Not tax advice. Consult a qualified tax professional.`);
  lines.push('');

  // Column headers
  lines.push('Date,Type,Validator Index,Reward ETH,ETH Price USD,Income USD');

  // Sort by date then type
  const sorted = [...allRows].sort((a, b) =>
    a.date.localeCompare(b.date) || a.type.localeCompare(b.type)
  );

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

  // Summary
  const consensusRows  = sorted.filter(r => r.type === 'Consensus');
  const executionRows  = sorted.filter(r => r.type === 'Execution');
  const totalEth       = sorted.reduce((s, r) => s + r.rewardEth, 0);
  const totalUsd       = sorted.reduce((s, r) => s + r.incomeUsd, 0);
  const consEth        = consensusRows.reduce((s, r) => s + r.rewardEth, 0);
  const consUsd        = consensusRows.reduce((s, r) => s + r.incomeUsd, 0);
  const execEth        = executionRows.reduce((s, r) => s + r.rewardEth, 0);
  const execUsd        = executionRows.reduce((s, r) => s + r.incomeUsd, 0);

  lines.push('');
  lines.push('# Summary');
  lines.push(`Consensus Layer Total,,, ${consEth.toFixed(8)},, ${consUsd.toFixed(2)}`);
  lines.push(`Execution Layer Total,,, ${execEth.toFixed(8)},, ${execUsd.toFixed(2)}`);
  lines.push(`Grand Total,,, ${totalEth.toFixed(8)},, ${totalUsd.toFixed(2)}`);

  return lines.join('\n');
}

function downloadCSV(csv, year) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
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

function setProgressLabel(text) {
  $('progress-label').textContent = text;
}

function setProgress(fraction) {
  $('progress-bar').style.width = `${Math.round(fraction * 100)}%`;
}

function showCard(id) {
  document.querySelectorAll('.card').forEach(c => {
    c.hidden = c.id !== id;
  });
}

function showError(msg) {
  const el = $('input-error');
  el.textContent = msg;
  el.hidden = false;
}

function hideError() {
  $('input-error').hidden = true;
}

function fmt(n, decimals = 8) {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function fmtUsd(n) {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

// ============================================================
// UI — POPULATE YEAR DROPDOWN
// ============================================================

function populateYearDropdown() {
  const sel         = $('tax-year');
  const currentYear = new Date().getFullYear();

  // Beacon chain started Dec 1 2020 — first useful full year is 2021
  for (let y = currentYear; y >= 2020; y--) {
    const opt   = document.createElement('option');
    opt.value   = y;
    opt.textContent = y;
    sel.appendChild(opt);
  }

  sel.addEventListener('change', () => {
    const y = parseInt(sel.value);
    const noteEl = $('year-note');
    if (y === currentYear) {
      noteEl.textContent = '(year in progress — data through yesterday)';
    } else if (y === 2020) {
      noteEl.textContent = '(Beacon Chain launched Dec 1 — only December data)';
    } else {
      noteEl.textContent = '';
    }
    // Trigger once on load
  });

  sel.dispatchEvent(new Event('change'));
}

// ============================================================
// UI — RENDER RESULTS
// ============================================================

function renderResults(allRows, missingExecCount, year, validatorIndices) {
  const consensusRows = allRows.filter(r => r.type === 'Consensus');
  const executionRows = allRows.filter(r => r.type === 'Execution');

  const consEth = consensusRows.reduce((s, r) => s + r.rewardEth, 0);
  const consUsd = consensusRows.reduce((s, r) => s + r.incomeUsd, 0);
  const execEth = executionRows.reduce((s, r) => s + r.rewardEth, 0);
  const execUsd = executionRows.reduce((s, r) => s + r.incomeUsd, 0);
  const totEth  = consEth + execEth;
  const totUsd  = consUsd + execUsd;

  $('results-year-label').textContent = `— ${year}`;
  $('stat-consensus-eth').textContent  = `${fmt(consEth)} ETH`;
  $('stat-consensus-usd').textContent  = fmtUsd(consUsd);
  $('stat-execution-eth').textContent  = `${fmt(execEth)} ETH`;
  $('stat-execution-usd').textContent  = fmtUsd(execUsd);
  $('stat-total-eth').textContent      = `${fmt(totEth)} ETH`;
  $('stat-total-usd').textContent      = fmtUsd(totUsd);

  // Show notice if some execution rewards had no data
  const notice = $('execution-notice');
  if (missingExecCount > 0) {
    notice.textContent =
      `Note: ${missingExecCount} block proposal(s) could not be assigned an execution reward ` +
      `because the reward amount was not available in the Beaconcha.in API response. ` +
      `Those blocks are excluded from this report. You may need to look up execution rewards ` +
      `manually via your fee recipient address on Etherscan.`;
    notice.hidden = false;
  } else {
    notice.hidden = true;
  }

  // Preview table (first 50 rows sorted by date)
  const sorted  = [...allRows].sort((a, b) => a.date.localeCompare(b.date));
  const preview = sorted.slice(0, 50);
  const tbody   = $('preview-body');
  tbody.innerHTML = '';

  for (const r of preview) {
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

  // Wire download button
  $('download-btn').onclick = () => {
    const csv = buildCSV(allRows, year, validatorIndices);
    downloadCSV(csv, year);
  };

  showCard('results-card');
}

// ============================================================
// MAIN CALCULATION FLOW
// ============================================================

async function runCalculation(validatorIndices, year) {
  cancelled = false;
  showCard('progress-card');
  setProgress(0);

  const totalSteps = validatorIndices.length * 2 + 1; // bal + proposals per validator + prices
  let   stepsComplete = 0;

  function bumpProgress(label) {
    stepsComplete++;
    setProgress(stepsComplete / totalSteps);
    setProgressLabel(label);
  }

  try {
    // 1. Fetch ETH prices
    setProgressLabel(`Fetching ETH/USD prices for ${year}…`);
    const priceMap = await fetchEthPrices(year);
    bumpProgress('ETH prices loaded.');

    let allRows       = [];
    let totalMissing  = 0;

    for (let i = 0; i < validatorIndices.length; i++) {
      const idx = validatorIndices[i];

      // 2. Consensus layer: balance history
      setProgressLabel(`Validator ${idx}: fetching consensus balance history…`);
      const epochs = await fetchBalanceHistoryForYear(idx, year, frac => {
        const base = (stepsComplete + frac * 0.9) / totalSteps;
        setProgress(base);
        setProgressLabel(`Validator ${idx}: fetching balance history (${Math.round(frac * 100)}%)…`);
      });

      const consensusRows = calcConsensusRewards(epochs, priceMap, idx, year);
      allRows.push(...consensusRows);
      bumpProgress(`Validator ${idx}: consensus rewards calculated (${consensusRows.length} days).`);

      // 3. Execution layer: block proposals
      setProgressLabel(`Validator ${idx}: fetching block proposals…`);
      const proposals = await fetchProposalsForYear(idx, year);
      const { rows: execRows, missingCount } = calcExecutionRewards(proposals, priceMap, idx);
      allRows.push(...execRows);
      totalMissing += missingCount;
      bumpProgress(
        proposals.length
          ? `Validator ${idx}: ${execRows.length} execution reward(s) found.`
          : `Validator ${idx}: no block proposals in ${year}.`
      );
    }

    setProgress(1);
    setProgressLabel('Done!');

    renderResults(allRows, totalMissing, year, validatorIndices);

  } catch (err) {
    if (err.message === 'CANCELLED') {
      showCard('input-card');
      return;
    }
    showCard('input-card');
    showError(`Error: ${err.message}`);
  }
}

// ============================================================
// ENTRY POINT / EVENT WIRING
// ============================================================

document.addEventListener('DOMContentLoaded', () => {
  populateYearDropdown();

  // Pre-fill API key from localStorage and save on change
  const apiKeyInput = $('api-key');
  apiKeyInput.value = getApiKey();
  apiKeyInput.addEventListener('input', () => saveApiKey(apiKeyInput.value.trim()));

  $('calculate-btn').addEventListener('click', async () => {
    hideError();

    const indicesRaw = $('validator-indices').value.trim();
    const addressRaw = $('withdrawal-address').value.trim();
    const year       = parseInt($('tax-year').value);

    if (!getApiKey()) {
      showError('A Beaconcha.in API key is required. Get a free one at beaconcha.in/user/settings.');
      return;
    }

    if (!indicesRaw && !addressRaw) {
      showError('Enter at least one validator index or a withdrawal address.');
      return;
    }

    $('calculate-btn').disabled = true;

    try {
      let validatorIndices = [];

      if (indicesRaw) {
        // Parse comma/whitespace/newline separated indices
        validatorIndices = indicesRaw
          .split(/[\s,]+/)
          .map(s => s.trim())
          .filter(s => /^\d+$/.test(s))
          .map(Number);

        if (!validatorIndices.length) {
          showError('Could not parse any valid validator indices. Use numbers separated by commas.');
          return;
        }
      }

      if (addressRaw) {
        if (!/^0x[0-9a-fA-F]{40}$/.test(addressRaw)) {
          showError('Withdrawal address must be a valid 0x Ethereum address (42 characters).');
          return;
        }
        setProgressLabel('Looking up validators for address…');
        showCard('progress-card');
        setProgress(0.05);

        const validators = await fetchValidatorsByAddress(addressRaw);
        const fromAddress = validators.map(v => v.validatorindex);

        // Merge with any explicitly entered indices (deduplicate)
        const merged = [...new Set([...validatorIndices, ...fromAddress])];
        validatorIndices = merged;

        if (!validatorIndices.length) {
          throw new Error('No active validators found for that address.');
        }
      }

      if (validatorIndices.length > 50) {
        showError(`Found ${validatorIndices.length} validators. Please limit to 50 at a time to avoid rate limiting.`);
        showCard('input-card');
        return;
      }

      await runCalculation(validatorIndices, year);

    } catch (err) {
      if (err.message !== 'CANCELLED') {
        showCard('input-card');
        showError(`Error: ${err.message}`);
      }
    } finally {
      $('calculate-btn').disabled = false;
    }
  });

  $('cancel-btn').addEventListener('click', () => {
    cancelled = true;
  });

  $('reset-btn').addEventListener('click', () => {
    showCard('input-card');
    hideError();
  });
});
