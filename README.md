# Ethereum Staking Tax Helper

A client-side, static web app that helps US-based Ethereum validators identify their staking income for a given tax year. No server, no backend, no API key required.

Inspired by [ethstaker.tax](https://github.com/serenita-org/ethstaker.tax) (now archived).

**Live site:** https://davisnicholasj.github.io/ethereum-stake-tax-helper

---

## What it does

- Accepts validator index numbers or a withdrawal/fee-recipient address
- Fetches daily balance history for each validator (consensus layer rewards)
- Fetches block proposals and execution layer rewards (priority fees / MEV, post-merge)
- Looks up historical ETH/USD closing prices
- Calculates daily staking income: `reward_ETH × price_on_that_day`
- Outputs a downloadable CSV suitable for tax software or a CPA

## What it does NOT cover

- **Capital gains** from selling, swapping, or spending ETH — out of scope
- Pre-merge execution rewards (the merge was September 15, 2022)
- Liquid staking tokens (Lido, Rocket Pool, etc.)
- This is not tax advice — consult a qualified tax professional

---

## Data sources

| Source | Used for | Rate limit (no key) |
|--------|----------|---------------------|
| [Beaconcha.in API v1](https://beaconcha.in/api/v1) | Validator balances, block proposals | ~10 req/min |
| [CoinGecko API v3](https://www.coingecko.com/en/api) | ETH/USD price history | ~10–30 req/min |

Results are cached in the browser's `localStorage` after the first fetch. Repeat lookups for the same validator/year are instant.

---

## US tax treatment

Under current IRS guidance, staking rewards are treated as **ordinary income** at the fair market value at the time of receipt (see [IRS Rev. Rul. 2023-14](https://www.irs.gov/irb/2023-35_IRB)).

This tool uses **daily closing prices** as the fair market value. Some tax professionals prefer the price at the moment of each epoch — that level of granularity requires a paid API key and is outside the scope of this tool.

---

## Execution layer rewards — known limitation

Beaconcha.in's public proposal API may not always include the exact ETH reward paid to the fee recipient. When reward data is unavailable, those block proposals are flagged in the UI and excluded from the CSV. The downloaded report notes which blocks were affected so you can look them up manually on [Etherscan](https://etherscan.io) using your fee recipient address.

---

## Running locally

No build step required — just serve the files:

```bash
# Python
python -m http.server 8080

# Node (npx)
npx serve .
```

Then open http://localhost:8080.

---

## Deploying to GitHub Pages

1. Push this repository to GitHub as `ethereum-stake-tax-helper`
2. Go to **Settings → Pages**
3. Set source to `main` branch, root `/`
4. The app will be live at `https://davisnicholasj.github.io/ethereum-stake-tax-helper`

---

## License

MIT
