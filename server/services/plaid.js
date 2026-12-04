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

  // Recurring bills & subscriptions via Plaid /transactions/recurring/get + local cadence detection
  next.recurring = Array.isArray(next.recurring) ? next.recurring : [];
  const accNameById = new Map(accounts.map((a) => [a.account_id, `${instName} ${a.name}${a.mask ? ` ••${a.mask}` : ''}`.trim()]));

  const classifyRecurring = (rawName) => {
    const t = String(rawName || '').toLowerCase();
    if (/rent|apartment|apt|property|realty|bilt|lease|avalon|equity res|greystar|camden/.test(t)) return { kind: 'bill', category: 'Rent / Apartment' };
    if (/geico|progressive|state farm|allstate|liberty mutual|usaa|farmers|nationwide|root ins|lemonade|aaa ins|insurance/.test(t)) return { kind: 'bill', category: 'Car Insurance' };
    if (/electric|power|water|gas|pg&e|pge|coned|duke energy|sce|ladwp|sewer|trash|utility|utilities/.test(t)) return { kind: 'bill', category: 'Utilities' };
    if (/verizon|t-mobile|tmobile|at&t|att|mint mobile|visible|comcast|xfinity|spectrum|cox|frontier|starlink|google fiber|internet/.test(t)) return { kind: 'bill', category: 'Phone & Internet' };
    if (/netflix|spotify|hulu|disney|peacock|paramount|max\.com|hbo|apple tv|youtube|audible|sirius|crunchyroll|espn|tidal/.test(t)) return { kind: 'subscription', category: 'Streaming' };
    if (/openai|chatgpt|claude|anthropic|cursor|github|adobe|microsoft 365|icloud|apple\.com\/bill|google one|dropbox|notion|1password|dashlane|figma|canva|linkedin/.test(t)) return { kind: 'subscription', category: 'Software & AI' };
    if (/equinox|planet fitness|la fitness|24 hour|ymca|peloton|classpass|orangetheory|soulcycle|barry|gym|fitness/.test(t)) return { kind: 'subscription', category: 'Gym & Fitness' };
    if (/amazon prime|walmart\+|walmart plus|costco|uber one|dashpass|doordash|instacart|clearme|oura|nytimes|wsj|washington post|patreon|substack/.test(t)) return { kind: 'subscription', category: 'Membership' };
    return { kind: 'subscription', category: 'Subscription' };
  };

  const mapPlaidFreq = (f) => {
    const s = String(f || '').toUpperCase();
    if (s === 'WEEKLY') return 'weekly';
    if (s === 'BIWEEKLY') return 'biweekly';
    if (s === 'ANNUALLY' || s === 'YEARLY') return 'annual';
    if (s === 'SEMI_ANNUAL') return 'semiannual';
    return 'monthly';
  };

  const isIgnoredTransfer = (title) => /payment\s*thank|autopay|online\s*payment|ach\s*payment|credit\s*crd|electronic\s*payment|transfer|zelle|venmo|atm\s*withdraw/i.test(String(title || ''));

  // 1. Official Plaid Recurring Transactions ML endpoint
  try {
    const recData = await plaidPost('/transactions/recurring/get', {
      access_token: item.accessToken,
      account_ids: accounts.map((a) => a.account_id).filter(Boolean)
    }, fetchImpl);
    const streams = Array.isArray(recData?.outflow_streams) ? recData.outflow_streams : [];
    for (const st of streams) {
      if (st.is_active === false) continue;
      const title = String(st.merchant_name || st.description || '').trim();
      if (!title || isIgnoredTransfer(title)) continue;
      const amt = Math.abs(Number(st.last_amount?.amount ?? st.average_amount?.amount) || 0);
      if (amt <= 0) continue;
      const extKey = `plaid-stream-${st.stream_id}`;
      const cls = classifyRecurring(title);
      const existingR = next.recurring.find((r) => r.externalId === extKey || r.name.toLowerCase() === title.toLowerCase());
      const patch = {
        amount: Number(amt.toFixed(2)),
        frequency: mapPlaidFreq(st.frequency),
        nextDueDate: st.predicted_next_date || existingR?.nextDueDate || '',
        lastDate: st.last_date || existingR?.lastDate || '',
        source: 'Plaid',
        accountName: accNameById.get(st.account_id) || instName
      };
      if (existingR) {
        Object.assign(existingR, patch);
      } else {
        next.recurring.push({
          id: `rec-${st.stream_id || Math.random().toString(36).slice(2, 9)}`,
          externalId: extKey,
          name: title,
          kind: cls.kind,
          category: cls.category,
          status: 'active',
          ...patch
        });
      }
    }
  } catch { /* institution or product may not have mature recurring streams yet */ }

  // 2. Local smart subscription detector fallback from synced transactions
  const txGroups = new Map();
  for (const tx of next.transactions) {
    if (tx.type !== 'expense' || !tx.title || isIgnoredTransfer(tx.title)) continue;
    const norm = tx.title.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' ');
    if (norm.length < 3) continue;
    if (!txGroups.has(norm)) txGroups.set(norm, []);
    txGroups.get(norm).push(tx);
  }
  const knownSubRe = /netflix|spotify|hulu|disney|peacock|paramount|max\.com|hbo|youtube|apple\.com\/bill|icloud|openai|chatgpt|claude|cursor|adobe|microsoft 365|google one|dropbox|notion|1password|amazon prime|walmart\+|walmart plus|uber one|dashpass|instacart|equinox|planet fitness|peloton|nytimes|wsj|audible|sirius|geico|progressive|state farm|allstate|t-mobile|verizon|at&t|xfinity|spectrum|comcast/i;
  for (const [, list] of txGroups) {
    const sorted = [...list].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    const latest = sorted[sorted.length - 1];
    const isKnown = knownSubRe.test(latest.title);
    let looksMonthly = false;
    if (sorted.length >= 2) {
      const prev = sorted[sorted.length - 2];
      const gap = Math.round((new Date(latest.date) - new Date(prev.date)) / 86400000);
      const amtDiff = Math.abs(latest.amount - prev.amount) / Math.max(1, prev.amount);
      if (gap >= 24 && gap <= 37 && amtDiff <= 0.20) looksMonthly = true;
    }
    if (!isKnown && !looksMonthly) continue;
    const already = next.recurring.some((r) => r.name.toLowerCase().includes(latest.title.toLowerCase().slice(0, 10)) || latest.title.toLowerCase().includes(r.name.toLowerCase().slice(0, 10)));
    if (already) continue;
    const cls = classifyRecurring(latest.title);
    let predicted = '';
    if (latest.date && /^\d{4}-\d{2}-\d{2}$/.test(latest.date)) {
      const dt = new Date(`${latest.date}T12:00:00Z`);
      dt.setUTCMonth(dt.getUTCMonth() + 1);
      predicted = dt.toISOString().slice(0, 10);
    }
    next.recurring.push({
      id: `rec-auto-${Math.random().toString(36).slice(2, 9)}`,
      externalId: `auto-${latest.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20)}`,
      name: latest.title,
      amount: Number((Number(latest.amount) || 0).toFixed(2)),
      frequency: 'monthly',
      kind: cls.kind,
      category: cls.category,
      nextDueDate: predicted,
      lastDate: latest.date || '',
      source: 'Plaid',
      accountName: accNameById.get(latest.accountId) || latest.note || instName,
      status: 'active'
    });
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
