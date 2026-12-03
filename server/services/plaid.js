import { autoCategorizeMerchant, getBucketForCategory } from './importer.js';

/**
 * Official Plaid REST API integration (zero SDK bloat — uses native Node 22 fetch).
 * Supports checking, credit cards, loans/liabilities, and brokerage holdings
 * (Chase, Morgan Stanley, Vanguard, Fidelity, BofA, Schwab, Robinhood, etc.).
 */

function getPlaidBaseUrl() {
  const env = (process.env.PLAID_ENV || 'sandbox').toLowerCase();
  if (env === 'production') return 'https://production.plaid.com';
  if (env === 'development') return 'https://development.plaid.com';
  return 'https://sandbox.plaid.com';
}

export function isPlaidConfigured() {
  return Boolean((process.env.PLAID_CLIENT_ID || '').trim() && (process.env.PLAID_SECRET || '').trim());
}

async function plaidPost(endpoint, body, fetchImpl = fetch) {
  if (!isPlaidConfigured()) {
    throw new Error('Plaid credentials are not configured. Set PLAID_CLIENT_ID and PLAID_SECRET in .env.');
  }
  const res = await fetchImpl(`${getPlaidBaseUrl()}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.PLAID_CLIENT_ID.trim(),
      secret: process.env.PLAID_SECRET.trim(),
      ...body
    })
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.error_message || `Plaid API error on ${endpoint} (HTTP ${res.status})`);
    err.plaidErrorCode = data.error_code || '';
    err.plaidErrorType = data.error_type || '';
    throw err;
  }
  return data;
}

export async function createPlaidLinkToken(userId = 'pence-owner', fetchImpl = fetch, mode = 'bank') {
  const isBrokerage = mode === 'brokerage';
  const payload = {
    user: { client_user_id: userId },
    client_name: 'Pence Personal Finance',
    products: isBrokerage ? ['investments'] : ['transactions'],
    optional_products: isBrokerage ? ['transactions'] : ['investments', 'liabilities'],
    country_codes: ['US'],
    language: 'en'
  };
  const redirectUri = (process.env.PLAID_REDIRECT_URI || '').trim();
  if (redirectUri) payload.redirect_uri = redirectUri;

  try {
    return await plaidPost('/link/token/create', payload, fetchImpl);
  } catch (err) {
    const msg = String(err?.message || '');
    const code = String(err?.plaidErrorCode || '');
    const isProductAuthErr =
      code === 'INVALID_PRODUCT' ||
      code === 'UNAUTHORIZED_PRODUCT' ||
      /not authorized|use case|product/i.test(msg);

    // If Plaid only approved the primary product (e.g. Transactions) and not optional_products
    // (Investments / Liabilities), automatically retry with just the primary product.
    if (isProductAuthErr && payload.optional_products?.length) {
      const { optional_products: _drop, ...minimalPayload } = payload;
      try {
        return await plaidPost('/link/token/create', minimalPayload, fetchImpl);
      } catch (retryErr) {
        if (isBrokerage && /not authorized|use case|product/i.test(String(retryErr?.message || ''))) {
          throw new Error('Your Plaid Production account does not have the Investments product enabled yet. Enable Investments in Plaid Dashboard → Developers → Products (or Team Settings → Use Cases), or use Connect Bank for checking & credit cards.');
        }
        throw retryErr;
      }
    }
    throw err;
  }
}

export async function exchangePlaidPublicToken(publicToken, fetchImpl = fetch) {
  return plaidPost('/item/public_token/exchange', { public_token: publicToken }, fetchImpl);
}

export async function removePlaidItem(accessToken, fetchImpl = fetch) {
  return plaidPost('/item/remove', { access_token: accessToken }, fetchImpl);
}

export async function syncPlaidItemIntoState(state, item, fetchImpl = fetch) {
  const next = structuredClone(state || {});
  delete next.isSample;
  next.assets = next.assets || [];
  next.debts = next.debts || [];
  next.holdings = next.holdings || [];
  next.transactions = next.transactions || [];
  next.connections = next.connections || [];

  const instName = item.institution || 'Plaid Institution';
  const accResp = await plaidPost('/accounts/get', { access_token: item.accessToken }, fetchImpl);
  const accounts = accResp.accounts || [];

  // Optional products (gracefully ignored if institution doesn't support one)
  let holdingsData = null;
  try {
    holdingsData = await plaidPost('/investments/holdings/get', { access_token: item.accessToken }, fetchImpl);
  } catch { /* non-investment institution */ }

  let liabilitiesData = null;
  try {
    liabilitiesData = await plaidPost('/liabilities/get', { access_token: item.accessToken }, fetchImpl);
  } catch { /* no liabilities product */ }

  let txData = null;
  try {
    const end = new Date().toISOString().slice(0, 10);
    const start = new Date(Date.now() - 60 * 86400 * 1000).toISOString().slice(0, 10);
    txData = await plaidPost('/transactions/get', {
      access_token: item.accessToken,
      start_date: start,
      end_date: end,
      options: { count: 250, offset: 0 }
    }, fetchImpl);
  } catch { /* investment-only institution */ }

  // Map liabilities APR & minimum payments by account_id
  // Note: Plaid returns `null` (not `[]`) for empty liability categories (e.g. student: null, mortgage: null)
  const liabByAcc = new Map();
  if (liabilitiesData?.liabilities) {
    const liab = liabilitiesData.liabilities;
    const credit = Array.isArray(liab.credit) ? liab.credit : [];
    const student = Array.isArray(liab.student) ? liab.student : [];
    const mortgage = Array.isArray(liab.mortgage) ? liab.mortgage : [];
    credit.forEach((c) => {
      if (!c?.account_id) return;
      const aprs = Array.isArray(c.aprs) ? c.aprs : [];
      const purchaseApr = aprs.find((a) => a?.apr_type === 'purchase_apr')?.apr_percentage || aprs[0]?.apr_percentage || 20.99;
      liabByAcc.set(c.account_id, { apr: purchaseApr, minPayment: c.minimum_payment_amount || 35 });
    });
    student.forEach((s) => {
      if (!s?.account_id) return;
      liabByAcc.set(s.account_id, { apr: s.interest_rate_percentage || 5.5, minPayment: s.minimum_payment_amount || 100 });
    });
    mortgage.forEach((m) => {
      if (!m?.account_id) return;
      liabByAcc.set(m.account_id, { apr: m.interest_rate?.percentage || 6.2, minPayment: m.last_payment_amount || 1200 });
    });
  }

  // Track which investment accounts have detailed holdings so we don't double-count
  const invAccountHasHoldings = new Set();
  if (Array.isArray(holdingsData?.holdings) && holdingsData.holdings.length) {
    const secMap = new Map((Array.isArray(holdingsData.securities) ? holdingsData.securities : []).map((s) => [s.security_id, s]));
    for (const h of holdingsData.holdings) {
      const sec = secMap.get(h.security_id);
      const ticker = (sec?.ticker_symbol || sec?.name || 'SEC').toUpperCase().slice(0, 8);
      const shares = Number(h.quantity) || 0;
      const price = Number(h.institution_price || sec?.close_price) || 0;
      if (shares <= 0 || price <= 0) continue;
      invAccountHasHoldings.add(h.account_id);
      const avgCost = h.cost_basis && shares > 0 ? Number(h.cost_basis) / shares : price;
      const acc = accounts.find((a) => a.account_id === h.account_id);
      const existing = next.holdings.find((x) => x.ticker === ticker && x.brokerage === instName);
      if (existing) {
        existing.shares = shares;
        existing.price = Number(price.toFixed(2));
        existing.avgCost = Number(avgCost.toFixed(2));
      } else {
        next.holdings.push({
          id: `h-plaid-${h.account_id}-${ticker}`,
          ticker,
          name: sec?.name || ticker,
          brokerage: instName,
          accountType: acc?.name || 'Brokerage',
          shares,
          avgCost: Number(avgCost.toFixed(2)),
          price: Number(price.toFixed(2)),
          dayChangePct: 0,
          divYield: 0
        });
      }
    }
  }

  // Accounts -> Assets or Debts
  for (const acc of accounts) {
    const bal = Number(acc.balances?.current ?? acc.balances?.available ?? 0);
    const extId = `plaid-acc-${acc.account_id}`;
    if (acc.type === 'credit' || acc.type === 'loan') {
      const liab = liabByAcc.get(acc.account_id);
      const existingD = next.debts.find((d) => d.externalId === extId);
      if (existingD) {
        existingD.balance = Math.abs(bal);
        if (liab) { existingD.apr = liab.apr; existingD.minPayment = liab.minPayment; }
      } else if (Math.abs(bal) > 0) {
        next.debts.push({
          id: `debt-${extId}`,
          externalId: extId,
          name: `${instName} ${acc.name}`,
          balance: Math.abs(bal),
          apr: liab?.apr || (acc.type === 'credit' ? 21.99 : 6.0),
          minPayment: liab?.minPayment || Math.max(25, Math.round(Math.abs(bal) * 0.025)),
          type: acc.type === 'credit' ? 'Credit Card' : 'Loan'
        });
      }
    } else if (!invAccountHasHoldings.has(acc.account_id)) {
      const assetType = acc.type === 'depository' ? 'Cash'
        : /401k|ira|roth/i.test(acc.subtype || acc.name) ? 'Retirement' : 'Investments';
      const existingA = next.assets.find((a) => a.externalId === extId);
      if (existingA) {
        existingA.value = bal;
      } else {
        next.assets.push({
          id: `ast-${extId}`,
          externalId: extId,
          name: `${instName} ${acc.name}`,
          value: bal,
          type: assetType,
          expectedReturn: assetType === 'Cash' ? 4.0 : 7.5
        });
      }
    }
  }

  // Transactions
  let syncedTxCount = 0;
  for (const tx of txData?.transactions || []) {
    if (tx.pending) continue;
    const extTxId = `plaid-tx-${tx.transaction_id}`;
    if (next.transactions.some((t) => t.externalId === extTxId)) continue;
    const title = tx.merchant_name || tx.name || 'Transaction';
    // Plaid convention: positive amount = outflow (expense), negative = inflow (income)
    const isIncome = tx.amount < 0;
    const cat = isIncome ? 'Other' : autoCategorizeMerchant(title);
    next.transactions.push({
      id: `tx-${extTxId}`,
      externalId: extTxId,
      title,
      amount: Math.abs(tx.amount),
      type: isIncome ? 'income' : 'expense',
      category: cat,
      bucket: getBucketForCategory(cat),
      date: tx.date,
      note: instName
    });
    syncedTxCount++;
  }

  // Upsert connection record
  const nowLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const accLabels = accounts.map((a) => `${a.name}${a.mask ? ` (••${a.mask})` : ''}`);
  const existingConn = next.connections.find((c) => c.institution === instName && c.provider === 'Plaid');
  if (existingConn) {
    existingConn.accounts = accLabels;
    existingConn.lastSync = `Synced ${nowLabel}`;
    existingConn.status = 'live';
  } else {
    next.connections.push({
      id: `conn-plaid-${item.itemId}`,
      institution: instName,
      provider: 'Plaid',
      category: accounts.some((a) => a.type === 'investment') ? 'Brokerage' : 'Bank & Cards',
      status: 'live',
      lastSync: `Synced ${nowLabel}`,
      accounts: accLabels
    });
  }

  return { state: next, syncedAccounts: accounts.length, syncedTransactions: syncedTxCount };
}
