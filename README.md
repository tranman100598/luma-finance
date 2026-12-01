# Pence — Personal Financial Advisor

Pence is a modern personal financial advisor web app built with a clean **Copilot-inspired UI** (Light & Dark mode, rounded typography). It tracks your real net worth, paychecks & work bonuses, subscriptions, credit card rewards & coupon books, savings goals, debt payoff timelines, stocks & brokerages (**Vanguard**, **Morgan Stanley**, **Fidelity**, **Chase**, **Amex**, etc.), and 30-year wealth projections.

- **Live Web App:** https://tranman100598.github.io/luma-finance/
- **Full-Stack Mode:** Express backend with AES-256-GCM per-user encrypted vaults, official Google Sign-In & Email auth, Plaid OAuth (banks, credit cards, loans & brokerages), live stock/ETF quotes, and built-in Plaid Pay-As-You-Go cost guardrails.

## Features

- **Home & Overview**: Real Net Worth history sparkline (`1M` / `6M` / `1Y` / `ALL`), Safe Daily Spend, Monthly Net Pay, Spent This Month, Upcoming Paycheck / Work Bonus / Bills / Expiring Card Benefits, and Quick Affordability Check.
- **Pay & Bonuses Studio**: 50-state + D.C. tax engine, scheduled work bonuses with exact payout date & net take-home estimate, custom pre-tax/post-tax/non-taxable pay items, and **Pay Stub Upload Calibration** (`.pdf`, `.csv`, `.txt`, `.json`).
- **Spending & Subscriptions Analyzer**: Dedicated **Need / Maybe / Cut** subscription auditor with usage frequency, duplicate-category & unused detection, after-tax hours-of-work cost, 10-year invested savings calculation, 1-click cancellation, budgets & 50/30/20 breakdown, and searchable transactions.
- **Cards & Coupon Book**: Built-in credit card benefits & coupon books (**Amex Platinum**, **Amex Gold**, **Chase Sapphire Reserve/Preferred**, **Capital One Venture X**, **Hilton Aspire**, **Marriott Bonvoy Brilliant**, **Blue Cash Preferred**, **Bilt**, and custom cards), auto-matched against real transactions, reset countdown reminders, **Import / Paste Offers**, points balances, earning multipliers, and annual fee ROI.
- **Goals & Debt Payoff Simulator**: Compound APY savings goals with interactive boost sliders, plus Minimums vs. Avalanche vs. Snowball debt payoff simulator with extra-payment slider and SVG trajectory chart.
- **Stocks & 30-Year Net Worth**: Portfolio grouped by brokerage, live stock/ETF quotes, and 30-year wealth projector.
- **Plaid Bank & Brokerage Sync + Cost Guardrails**: Dedicated **Bank / Credit Card** (`transactions`, `liabilities`) and **Brokerage** (`investments`) Plaid Link flows, plus `ALLOWED_EMAILS` owner lock, `PLAID_MAX_ITEMS` cap, automatic `/item/remove` billing cancellation on unlink/re-link, and sync cooldown.

## Quick Start (Local)

```bash
cp .env.example .env
npm install
npm start
```

Open `http://localhost:3456` in your browser.

## Deploy Full-Stack Backend on Render

1. Open [render.com](https://render.com) → **New → Blueprint** → select this repository with Blueprint Path `render.yaml`.
2. In Render **Environment**, set:
   - `ALLOWED_EMAILS` = your email address (locks the server to only you)
   - `PLAID_CLIENT_ID`, `PLAID_SECRET`, and `PLAID_ENV=production` (or `sandbox`)
3. Add your Render URL to **Authorized JavaScript origins** in [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials).

## Running Tests

```bash
npm test
```
