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
    client_name: 'Pence Credit & Loans',
    products: isBrokerage ? ['investments'] : ['transactions'],
    optional_products: isBrokerage ? ['transactions'] : ['liabilities'],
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
    // (Liabilities), automatically retry with just the primary product.
    if (isProductAuthErr && payload.optional_products?.length) {
      const { optional_products: _drop, ...minimalPayload } = payload;
      try {
        return await plaidPost('/link/token/create', minimalPayload, fetchImpl);
      } catch (retryErr) {
        if (isBrokerage && /not authorized|use case|product/i.test(String(retryErr?.message || ''))) {
          throw new Error('Your Plaid Production account does not have the Investments product enabled yet. Enable Investments in Plaid Dashboard → Developers → Products.');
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

function classifyLoanType(acc) {
  if (acc.type === 'credit') return 'Credit Card';
  const sub = `${acc.subtype || ''} ${acc.name || ''}`.toLowerCase();
  if (/student/.test(sub)) return 'Student Loan';
  if (/mortgage|home/.test(sub)) return 'Mortgage';
  if (/auto|car|vehicle/.test(sub)) return 'Auto Loan';
  return 'Loan';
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
  const accounts = Array.isArray(accResp.accounts) ? accResp.accounts : [];

  // Optional products (gracefully ignored if institution doesn't support one)
  let liabilitiesData = null;
  try {
    liabilitiesData = await plaidPost('/liabilities/get', { access_token: item.accessToken }, fetchImpl);
  } catch { /* no liabilities product */ }

  let txList = [];
  try {
    const end = new Date().toISOString().slice(0, 10);
    // Fetch 365 days so Annual, Semi-Annual, Quarterly & Monthly benefits all auto-detect exact usage
    const start = new Date(Date.now() - 365 * 86400 * 1000).toISOString().slice(0, 10);
    const page1 = await plaidPost('/transactions/get', {
      access_token: item.accessToken,
      start_date: start,
      end_date: end,
      options: { count: 500, offset: 0 }
    }, fetchImpl);
    txList = Array.isArray(page1?.transactions) ? [...page1.transactions] : [];
    const totalTx = Number(page1?.total_transactions) || txList.length;
    if (totalTx > txList.length && txList.length > 0) {
      try {
        const page2 = await plaidPost('/transactions/get', {
          access_token: item.accessToken,
          start_date: start,
          end_date: end,
          options: { count: 500, offset: txList.length }
        }, fetchImpl);
        if (Array.isArray(page2?.transactions)) txList.push(...page2.transactions);
      } catch { /* best-effort second page */ }
    }
  } catch { /* non-transaction institution */ }

  // Map liabilities statement balance, due date, APR & minimum payments by account_id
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
      liabByAcc.set(c.account_id, {
        apr: purchaseApr,
        minPayment: Number(c.minimum_payment_amount) || 0,
        statementBalance: c.last_statement_balance != null ? Number(c.last_statement_balance) : null,
        lastStatementDate: c.last_statement_issue_date || '',
        nextPaymentDueDate: c.next_payment_due_date || '',
        lastPaymentAmount: c.last_payment_amount != null ? Number(c.last_payment_amount) : null,
        lastPaymentDate: c.last_payment_date || '',
        isOverdue: Boolean(c.is_overdue)
      });
    });
    student.forEach((s) => {
      if (!s?.account_id) return;
      liabByAcc.set(s.account_id, {
        apr: Number(s.interest_rate_percentage) || 5.5,
        minPayment: Number(s.minimum_payment_amount) || 0,
        statementBalance: s.last_statement_balance != null ? Number(s.last_statement_balance) : (Number(s.minimum_payment_amount) || null),
        lastStatementDate: s.last_statement_issue_date || '',
        nextPaymentDueDate: s.next_payment_due_date || '',
        lastPaymentAmount: s.last_payment_amount != null ? Number(s.last_payment_amount) : null,
        lastPaymentDate: s.last_payment_date || '',
        isOverdue: Boolean(s.is_overdue),
        originationPrincipal: Number(s.origination_principal_amount) || 0
      });
    });
    mortgage.forEach((m) => {
      if (!m?.account_id) return;
      const monthly = Number(m.next_monthly_payment ?? m.last_payment_amount) || 0;
      liabByAcc.set(m.account_id, {
        apr: Number(m.interest_rate?.percentage) || 6.2,
        minPayment: monthly,
        statementBalance: monthly || null,
        lastStatementDate: '',
        nextPaymentDueDate: m.next_payment_due_date || '',
        lastPaymentAmount: m.last_payment_amount != null ? Number(m.last_payment_amount) : null,
        lastPaymentDate: m.last_payment_date || '',
        isOverdue: false,
        originationPrincipal: Number(m.origination_principal_amount) || 0
      });
    });
  }

  // Sum pending charges per account_id so we can project upcoming statement balances accurately
  const pendingByAcc = new Map();
  for (const tx of txList) {
    if (tx.pending && tx.account_id && Number(tx.amount) > 0) {
      pendingByAcc.set(tx.account_id, (pendingByAcc.get(tx.account_id) || 0) + Number(tx.amount));
    }
  }

  // Accounts -> Credit Cards & Loans (keep ALL credit/loan accounts, even $0 balance!)
  for (const acc of accounts) {
    const bal = Number(acc.balances?.current ?? acc.balances?.available ?? 0);
    const extId = `plaid-acc-${acc.account_id}`;
    if (acc.type === 'credit' || acc.type === 'loan') {
      const liab = liabByAcc.get(acc.account_id);
      const pendingAmt = Number((pendingByAcc.get(acc.account_id) || 0).toFixed(2));
      const creditLimit = Number(acc.balances?.limit) || 0;
      const debtType = classifyLoanType(acc);
      const existingD = next.debts.find((d) => d.externalId === extId);
      const plaidStmt = liab?.statementBalance != null ? Math.abs(liab.statementBalance) : null;
      const baseRecord = {
        institution: instName,
        accountId: acc.account_id,
        mask: acc.mask || '',
        balance: Math.abs(bal),
        pendingAmount: pendingAmt,
        creditLimit,
        type: debtType,
        apr: liab?.apr ?? (existingD?.apr || (acc.type === 'credit' ? 21.99 : 6.0)),
        minPayment: liab?.minPayment || existingD?.minPayment || (Math.abs(bal) > 0 ? Math.max(25, Math.round(Math.abs(bal) * 0.025)) : 0),
        plaidStatementBalance: plaidStmt,
        statementBalance: existingD?.manualStatementLock && existingD?.statementBalance != null
          ? existingD.statementBalance
          : (plaidStmt != null ? plaidStmt : (existingD?.statementBalance ?? null)),
        lastStatementDate: liab?.lastStatementDate || existingD?.lastStatementDate || '',
        nextPaymentDueDate: liab?.nextPaymentDueDate || existingD?.nextPaymentDueDate || '',
        lastPaymentAmount: liab?.lastPaymentAmount ?? existingD?.lastPaymentAmount ?? null,
        lastPaymentDate: liab?.lastPaymentDate || existingD?.lastPaymentDate || '',
        isOverdue: Boolean(liab?.isOverdue),
        originationPrincipal: liab?.originationPrincipal || existingD?.originationPrincipal || 0
      };
      if (existingD) {
        Object.assign(existingD, baseRecord);
      } else {
        next.debts.push({
          id: `debt-${extId}`,
          externalId: extId,
          name: `${instName} ${acc.name}`.trim(),
          ...baseRecord
        });
      }
    } else if (acc.type === 'depository') {
      const existingA = next.assets.find((a) => a.externalId === extId);
      if (existingA) {
        existingA.value = bal;
      } else {
        next.assets.push({
          id: `ast-${extId}`,
          externalId: extId,
          name: `${instName} ${acc.name}`.trim(),
          value: bal,
          type: 'Cash',
          expectedReturn: 4.0
        });
      }
    }
  }

  // Transactions (capture posted & pending with accountId for card-specific benefit/coupon auto-matching)
  let syncedTxCount = 0;
  for (const tx of txList) {
    if (tx.pending) continue;
    const extTxId = `plaid-tx-${tx.transaction_id}`;
    if (next.transactions.some((t) => t.externalId === extTxId)) continue;
    const title = tx.merchant_name || tx.name || 'Transaction';
    // Plaid convention: positive amount = outflow (expense), negative = inflow (income/credit)
    const isIncome = tx.amount < 0;
    const cat = isIncome ? 'Other' : autoCategorizeMerchant(title);
    next.transactions.push({
      id: `tx-${extTxId}`,
      externalId: extTxId,
      accountId: tx.account_id || '',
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
      category: accounts.some((a) => a.type === 'loan') ? 'Cards & Loans' : 'Credit Cards',
      status: 'live',
      lastSync: `Synced ${nowLabel}`,
      accounts: accLabels
    });
  }

  return { state: next, syncedAccounts: accounts.length, syncedTransactions: syncedTxCount };
}
