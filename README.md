# Luma — Personal Financial Advisor

Luma is a modern personal financial advisor web app built with a clean **Copilot-inspired UI** (Light & Dark mode, rounded typography). It tracks your cashflow, paychecks & work bonuses, subscriptions, savings goals, debt payoff timelines, stocks & brokerages (**Morgan Stanley**, **Vanguard**, **Fidelity**, **Chase**, etc.), and 30-year net worth projections.

- **Live Web App (Instant Browser Edition):** https://tranman100598.github.io/luma-finance/
- **Full-Stack Self-Hosted Mode:** Includes an Express backend with AES-256-GCM per-user encrypted vaults, Email + Password & Google Sign-In, SimpleFIN Bridge, Plaid OAuth, live stock/ETF quotes, and CSV/OFX import.

## Features

- **Home & Overview**: Hero Net Worth with interactive sparkline (`1M` / `6M` / `1Y` / `ALL`), Safe Daily Spend, Monthly Net Pay, Spending tracker, Upcoming Paycheck / Work Bonus / Bills, and Quick Affordability Check.
- **Pay & Bonuses Studio**: 50-state + D.C. tax engine, scheduled work bonuses with exact payout date & net take-home estimate, custom pre-tax/post-tax/non-taxable pay items, and **Pay Stub Upload Calibration** (`.pdf`, `.csv`, `.txt`, `.json`) to improve future paycheck accuracy.
- **Spending & Subscriptions Analyzer**: Dedicated **Need / Maybe / Cut** subscription auditor with usage frequency, duplicate-category & unused detection, after-tax hours-of-work cost, 10-year invested savings calculation, 1-click cancellation, budgets & 50/30/20 breakdown, and searchable transactions.
- **Goals & Debt Payoff Simulator**: Compound APY savings goals with interactive boost sliders, plus Minimums vs. Avalanche vs. Snowball debt payoff simulator with extra-payment slider and SVG trajectory chart.
- **Stocks & 30-Year Net Worth**: Portfolio grouped by brokerage (`Vanguard`, `Morgan Stanley`, `Fidelity`, `Charles Schwab`, `Robinhood`, `E*TRADE`, `Other`), live stock/ETF quotes, and 30-year wealth projector.
- **Email & Google Sign-In**: Works immediately in the browser (local accounts) and upgrades automatically to salted `scrypt` password auth, `HttpOnly` signed session cookies, and Google Identity Services ID token verification when hosted with the Node.js backend.
- **Bank & Brokerage Sync**: SimpleFIN Bridge (`/api/simplefin/connect`), Plaid OAuth (`/api/plaid/link-token`), and Smart CSV/OFX/QFX Statement Importer.

## Quick Start (Local Full-Stack Server)

```bash
cp .env.example .env
npm install
npm start
```

Open `http://localhost:3456` in your browser.

## Deploy Full-Stack Backend (for Real Bank Sync + Encrypted Cloud Vault)

### Option 1 — Render (One-Click Blueprint)
1. Click **New → Blueprint** in [Render](https://render.com) and select this repository (`render.yaml` is pre-configured).
2. Add any optional environment variables (`GOOGLE_CLIENT_ID`, `PLAID_CLIENT_ID`, `PLAID_SECRET`, `FINNHUB_API_KEY`).

### Option 2 — Docker Self-Hosting
```bash
cp .env.example .env
docker compose up -d --build
```

## Connecting Real Accounts & Google Sign-In

### Google Sign-In (Full-Stack Mode)
1. Create an OAuth 2.0 Web Client ID in [Google Cloud Console](https://console.cloud.google.com/apis/credentials).
2. Add your deployed URL to **Authorized JavaScript origins**.
3. Set `GOOGLE_CLIENT_ID=...` in `.env` and restart the server.

### SimpleFIN Bridge (Recommended for Personal Bank/Brokerage Sync)
1. Create an account at [beta-bridge.simplefin.org](https://beta-bridge.simplefin.org) and connect Chase, Morgan Stanley, Vanguard, Fidelity, etc.
2. Generate a one-time **Setup Token**.
3. Open Luma → click **Connect** → paste the Setup Token under **SimpleFIN Bridge** → click **Link**.

### Plaid (Official OAuth)
1. Sign up at [dashboard.plaid.com](https://dashboard.plaid.com).
2. Add `PLAID_CLIENT_ID`, `PLAID_SECRET`, and `PLAID_ENV=sandbox` (or `production`) to `.env`.

### Offline Statement Import
Download a CSV or OFX/QFX export from Vanguard, Morgan Stanley, Chase, Amex, BofA, or Fidelity, then click **Connect → Upload CSV / OFX / QFX**.

## Running Tests

```bash
npm test
```
