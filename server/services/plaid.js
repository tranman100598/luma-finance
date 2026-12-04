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
    // Fetch 365 days (up to 4 pages / 2,000 txs) so monthly, quarterly & annual subscriptions are all captured
    const start = new Date(Date.now() - 365 * 86400 * 1000).toISOString().slice(0, 10);
    let offset = 0;
    for (let page = 0; page < 4; page++) {
      const resp = await plaidPost('/transactions/get', {
        access_token: item.accessToken,
        start_date: start,
        end_date: end,
        options: { count: 500, offset }
      }, fetchImpl);
      const batch = Array.isArray(resp?.transactions) ? resp.transactions : [];
      txList.push(...batch);
      const totalTx = Number(resp?.total_transactions) || txList.length;
      if (batch.length === 0 || txList.length >= totalTx) break;
      offset = txList.length;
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
      const depSubtype = String(acc.subtype || 'checking').toLowerCase();
      if (existingA) {
        existingA.value = bal;
        existingA.subtype = depSubtype;
        existingA.mask = acc.mask || existingA.mask || '';
        existingA.institution = instName;
      } else {
        next.assets.push({
          id: `ast-${extId}`,
          externalId: extId,
          institution: instName,
          mask: acc.mask || '',
          subtype: depSubtype,
          name: `${instName} ${acc.name}`.trim(),
          value: bal,
          type: depSubtype === 'savings' ? 'Savings' : 'Checking',
          expectedReturn: depSubtype === 'savings' ? 4.0 : 0.1
        });
      }
    }
  }

  // Transactions (capture posted & raw descriptor + Plaid personal_finance_category for deep subscription scanning)
  let syncedTxCount = 0;
  for (const tx of txList) {
    if (tx.pending) continue;
    const extTxId = `plaid-tx-${tx.transaction_id}`;
    const pfcDetailed = tx.personal_finance_category?.detailed || tx.personal_finance_category?.primary || '';
    const existingTx = next.transactions.find((t) => t.externalId === extTxId);
    if (existingTx) {
      if (!existingTx.rawName && tx.name) existingTx.rawName = tx.name;
      if (!existingTx.pfc && pfcDetailed) existingTx.pfc = pfcDetailed;
      continue;
    }
    const title = tx.merchant_name || tx.name || 'Transaction';
    // Plaid convention: positive amount = outflow (expense), negative = inflow (income/credit)
    const isIncome = tx.amount < 0;
    const cat = isIncome ? 'Other' : autoCategorizeMerchant(title);
    next.transactions.push({
      id: `tx-${extTxId}`,
      externalId: extTxId,
      accountId: tx.account_id || '',
      title,
      rawName: tx.name || '',
      pfc: pfcDetailed,
      amount: Math.abs(tx.amount),
      type: isIncome ? 'income' : 'expense',
      category: cat,
      bucket: getBucketForCategory(cat),
      date: tx.date,
      note: instName
    });
    syncedTxCount++;
  }

  // Recurring bills & subscriptions via Plaid /transactions/recurring/get + smart multi-price cadence detector
  next.recurring = Array.isArray(next.recurring) ? next.recurring : [];
  const accNameById = new Map(accounts.map((a) => [a.account_id, `${instName} ${a.name}${a.mask ? ` ••${a.mask}` : ''}`.trim()]));

  // 1. Official Plaid Recurring Transactions ML endpoint
  // Only pass eligible credit/depository account_ids first; if Plaid rejects account_ids, retry without it
  let recData = null;
  const eligibleIds = accounts.filter((a) => a.type === 'credit' || a.type === 'depository').map((a) => a.account_id).filter(Boolean);
  try {
    recData = await plaidPost('/transactions/recurring/get', {
      access_token: item.accessToken,
      ...(eligibleIds.length ? { account_ids: eligibleIds } : {})
    }, fetchImpl);
  } catch {
    try {
      recData = await plaidPost('/transactions/recurring/get', { access_token: item.accessToken }, fetchImpl);
    } catch { /* institution or product may not have mature recurring streams yet */ }
  }

  const streams = Array.isArray(recData?.outflow_streams) ? recData.outflow_streams : [];
  for (const st of streams) {
    if (st.is_active === false || String(st.status || '').toUpperCase() === 'TOMBSTONED') continue;
    const title = String(st.merchant_name || st.description || '').trim();
    if (!title || isIgnoredRecurringMerchant(title, '')) continue;
    const amt = Math.abs(Number(st.last_amount?.amount ?? st.average_amount?.amount) || 0);
    if (amt <= 0) continue;
    const extKey = `plaid-stream-${st.stream_id}`;
    const pfc = st.personal_finance_category?.detailed || st.personal_finance_category?.primary || '';
    const cls = classifyRecurringMerchant(`${title} ${st.description || ''}`, pfc);
    const existingR = next.recurring.find((r) =>
      r.externalId === extKey ||
      (normalizeMerchantKey(r.name) === normalizeMerchantKey(title) && amountsMatch(r.amount, amt))
    );
    const patch = {
      amount: Number(amt.toFixed(2)),
      frequency: mapPlaidFrequency(st.frequency),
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

  // 2. Smart local subscription & bill detector over all synced transactions (handles Apple/Google multi-tier subs, annual subs, PFC categories, and cadence)
  detectRecurringFromTransactions(next, accNameById, instName);

  // Upsert connection record
  const nowIso = new Date().toISOString();
  const nowLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const accLabels = accounts.map((a) => `${a.name}${a.mask ? ` (••${a.mask})` : ''}`);
  const existingConn = next.connections.find((c) => c.institution === instName && c.provider === 'Plaid');
  if (existingConn) {
    existingConn.accounts = accLabels;
    existingConn.lastSync = `Synced ${nowLabel}`;
    existingConn.lastSyncedAt = nowIso;
    existingConn.status = 'live';
  } else {
    next.connections.push({
      id: `conn-plaid-${item.itemId}`,
      institution: instName,
      provider: 'Plaid',
      category: accounts.some((a) => a.type === 'loan') ? 'Cards & Loans' : 'Credit Cards',
      status: 'live',
      lastSync: `Synced ${nowLabel}`,
      lastSyncedAt: nowIso,
      accounts: accLabels
    });
  }
  next.lastSyncedAt = nowIso;

  return {
    state: next,
    syncedAccounts: accounts.length,
    syncedTransactions: syncedTxCount,
    detectedRecurring: next.recurring.filter((r) => r.source === 'Plaid' && r.status !== 'cancelled').length
  };
}

function normalizeMerchantKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\b(inc|llc|corp|co|ltd|com|bill|billing|recur|recurring|subscr|subscription|autopay|payment|pmt|usa|us)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 3)
    .join(' ');
}

function amountsMatch(a, b) {
  const x = Math.abs(Number(a) || 0);
  const y = Math.abs(Number(b) || 0);
  if (x === 0 || y === 0) return false;
  const diff = Math.abs(x - y);
  return diff <= 1.75 || (diff / Math.max(x, y)) <= 0.16;
}

function mapPlaidFrequency(f) {
  const s = String(f || '').toUpperCase();
  if (s === 'WEEKLY') return 'weekly';
  if (s === 'BIWEEKLY') return 'biweekly';
  if (s === 'QUARTERLY') return 'quarterly';
  if (s === 'SEMI_ANNUAL' || s === 'SEMIANNUAL') return 'semiannual';
  if (s === 'ANNUALLY' || s === 'YEARLY') return 'annual';
  return 'monthly';
}

function isIgnoredRecurringMerchant(title, rawName = '') {
  const text = `${title || ''} ${rawName || ''}`.toLowerCase();
  if (/payment\s*thank|online\s*payment|ach\s*payment|credit\s*crd|electronic\s*payment|autopay\s*pymt|transfer|zelle|venmo|cash\s*app|atm\s*withdraw|wire\s*transfer|interest\s*charge|late\s*fee|balance\s*transfer/.test(text)) {
    return true;
  }
  return false;
}

const KNOWN_SUBSCRIPTION_RE = /netflix|spotify|hulu|disney\+|disney plus|disneyplus|peacock|paramount|max\.com|hbo|apple tv|apple music|apple one|apple\.com\/bill|apple services|icloud|youtube|audible|kindle|siriusxm|sirius|pandora|tidal|crunchyroll|espn\+|espn plus|fubo|sling|directv|openai|chatgpt|claude|anthropic|cursor|github|vercel|render\.com|netlify|heroku|digitalocean|adobe|microsoft 365|msft \*|google one|google storage|google play|dropbox|notion|1password|bitwarden|lastpass|dashlane|figma|canva|linkedin|grammarly|zoom\.us|slack|linear|amazon prime|amzn prime|prime video|walmart\+|walmart plus|costco|sam'?s club|uber one|uber pass|dashpass|instacart|shipt|clearme|clear\+|oura|whoop|strava|peloton|equinox|planet fitness|la fitness|24 hour fitness|anytime fitness|crunch fitness|lifetime fitness|ymca|classpass|orangetheory|soulcycle|headspace|calm\.com|duolingo|nytimes|new york times|wsj|wall street journal|washington post|the athletic|economist|bloomberg|patreon|substack|onlyfans|discord|twitch|playstation|psn|xbox|nintendo|ea play|chewy|hellofresh|factor75|blue apron|ipsy|hims|hers|curology|nordvpn|expressvpn|surfshark|proton|ring\.com|simplisafe|adt|backblaze|geico|progressive|state farm|allstate|liberty mutual|usaa|farmers ins|nationwide|root ins|lemonade|metlife|travelers|t-mobile|tmobile|verizon|at&t|att\*|mint mobile|visible|google fi|xfinity|comcast|spectrum|cox comm|frontier|starlink|google fiber|optimum|centurylink|bilt rent|avalon|greystar|camden|equity res/i;

const DESCRIPTOR_SUB_RE = /\b(subscr|subscription|recurring|membership|monthly plan|annual plan|auto.?renew|insurance|wireless|internet|broadband)\b/i;

const RECURRING_PFC_RE = /^(RENT_AND_UTILITIES_(RENT|INTERNET_AND_CABLE|TELEPHONE|GAS_AND_ELECTRICITY|WATER|SEWAGE_AND_WASTE_MANAGEMENT)|ENTERTAINMENT_TV_AND_MOVIES|GENERAL_SERVICES_INSURANCE)$/i;

const ONE_TIME_RETAIL_RE = /\b(starbucks|dunkin|mcdonald|chipotle|chick-fil-a|sweetgreen|panera|subway|taco bell|wendy|burger king|in-n-out|panda express|trader joe|whole foods|kroger|safeway|publix|aldi|wegmans|ralphs|vons|target|walmart(?!\+| plus)|home depot|lowe'?s|cvs|walgreens|rite aid|shell|chevron|exxon|mobil|bp |arco|76 |valero|7-eleven|wawa|circle k|amzn mktp|amazon mktp|amazon\.com(?!\*prime)|lyft(?! pink)|uber\s*\*?\s*trip|uber eats|doordash(?!.*dashpass)|grubhub|postmates|airline|delta|united|american air|southwest|airbnb|marriott|hilton|hyatt)\b/i;

function classifyRecurringMerchant(rawText, pfc = '') {
  const t = String(rawText || '').toLowerCase();
  const p = String(pfc || '').toUpperCase();
  if (/rent|apartment|apt|property|realty|bilt|lease|avalon|equity res|greystar|camden/.test(t) || p === 'RENT_AND_UTILITIES_RENT') {
    return { kind: 'bill', category: 'Rent / Apartment' };
  }
  if (/geico|progressive|state farm|allstate|liberty mutual|usaa|farmers|nationwide|root ins|lemonade|metlife|travelers|aaa ins|insurance/.test(t) || p === 'GENERAL_SERVICES_INSURANCE') {
    return { kind: 'bill', category: 'Car Insurance' };
  }
  if (/electric|power|water|gas|pg&e|pge|coned|duke energy|sce|ladwp|sewer|trash|utility|utilities/.test(t) || /^RENT_AND_UTILITIES_(GAS|WATER|SEWAGE)/.test(p)) {
    return { kind: 'bill', category: 'Utilities' };
  }
  if (/verizon|t-mobile|tmobile|at&t|att\*|mint mobile|visible|google fi|comcast|xfinity|spectrum|cox|frontier|starlink|google fiber|optimum|centurylink|wireless|internet|broadband/.test(t) || /^RENT_AND_UTILITIES_(INTERNET|TELEPHONE)/.test(p)) {
    return { kind: 'bill', category: 'Phone & Internet' };
  }
  if (/netflix|spotify|hulu|disney|peacock|paramount|max\.com|hbo|apple tv|apple music|youtube|audible|sirius|pandora|tidal|crunchyroll|espn|fubo|sling|directv|twitch/.test(t) || p === 'ENTERTAINMENT_TV_AND_MOVIES') {
    return { kind: 'subscription', category: 'Streaming' };
  }
  if (/openai|chatgpt|claude|anthropic|cursor|github|vercel|render|netlify|heroku|digitalocean|adobe|microsoft|msft|icloud|apple\.com\/bill|apple services|apple one|google one|google storage|google play|dropbox|notion|1password|bitwarden|lastpass|dashlane|figma|canva|linkedin|grammarly|zoom|slack|linear|discord|nordvpn|expressvpn|surfshark|proton|backblaze/.test(t)) {
    return { kind: 'subscription', category: 'Software & AI' };
  }
  if (/equinox|planet fitness|la fitness|24 hour|anytime fitness|crunch fitness|lifetime|ymca|peloton|classpass|orangetheory|soulcycle|barry|whoop|oura|strava|headspace|calm|gym|fitness/.test(t)) {
    return { kind: 'subscription', category: 'Gym & Fitness' };
  }
  if (/amazon prime|amzn prime|prime video|walmart\+|walmart plus|costco|sam'?s club|uber one|uber pass|dashpass|instacart|shipt|clearme|clear\+|nytimes|new york times|wsj|washington post|the athletic|economist|bloomberg|patreon|substack|playstation|psn|xbox|nintendo|ea play|chewy|hellofresh|factor|blue apron|ring|simplisafe|adt|membership/.test(t)) {
    return { kind: 'subscription', category: 'Membership' };
  }
  return { kind: 'subscription', category: 'Subscription' };
}

function predictNextDateFromFreq(isoDate, frequency) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return '';
  const dt = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(dt.getTime())) return '';
  const today = new Date();
  let guard = 0;
  while (dt.getTime() < today.getTime() - 86400000 && guard < 24) {
    if (frequency === 'weekly') dt.setUTCDate(dt.getUTCDate() + 7);
    else if (frequency === 'biweekly') dt.setUTCDate(dt.getUTCDate() + 14);
    else if (frequency === 'quarterly') dt.setUTCMonth(dt.getUTCMonth() + 3);
    else if (frequency === 'semiannual') dt.setUTCMonth(dt.getUTCMonth() + 6);
    else if (frequency === 'annual') dt.setUTCFullYear(dt.getUTCFullYear() + 1);
    else dt.setUTCMonth(dt.getUTCMonth() + 1);
    guard++;
  }
  if (guard === 0) {
    if (frequency === 'weekly') dt.setUTCDate(dt.getUTCDate() + 7);
    else if (frequency === 'biweekly') dt.setUTCDate(dt.getUTCDate() + 14);
    else if (frequency === 'quarterly') dt.setUTCMonth(dt.getUTCMonth() + 3);
    else if (frequency === 'semiannual') dt.setUTCMonth(dt.getUTCMonth() + 6);
    else if (frequency === 'annual') dt.setUTCFullYear(dt.getUTCFullYear() + 1);
    else dt.setUTCMonth(dt.getUTCMonth() + 1);
  }
  return dt.toISOString().slice(0, 10);
}

/**
 * Smart multi-price & multi-cadence recurring bill/subscription detector over synced transactions.
 * Handles multi-tier billing platforms (e.g., Apple.com/bill $2.99 + $10.99), annual/quarterly/monthly
 * schedules, known subscription merchants, raw statement descriptors, and Plaid personal_finance_category.
 */
export function detectRecurringFromTransactions(next, accNameById = new Map(), fallbackInstName = '') {
  next.recurring = Array.isArray(next.recurring) ? next.recurring : [];
  const txs = Array.isArray(next.transactions) ? next.transactions : [];
  if (!txs.length) return 0;

  // Build (merchantKey -> price clusters) so multiple Apple/Google/Amazon subscriptions don't collide
  const merchantClusters = new Map();
  for (const tx of txs) {
    if (tx.type !== 'expense' || !tx.title || Number(tx.amount) <= 0) continue;
    if (isIgnoredRecurringMerchant(tx.title, tx.rawName)) continue;
    const key = normalizeMerchantKey(tx.title) || normalizeMerchantKey(tx.rawName);
    if (key.length < 2) continue;
    if (!merchantClusters.has(key)) merchantClusters.set(key, []);
    const clusters = merchantClusters.get(key);
    let bucket = clusters.find((c) => amountsMatch(c.refAmount, tx.amount));
    if (!bucket) {
      bucket = { refAmount: Number(tx.amount), items: [] };
      clusters.push(bucket);
    }
    bucket.items.push(tx);
  }

  let addedCount = 0;
  const nowMs = Date.now();

  for (const [merchantKey, clusters] of merchantClusters) {
    for (const cluster of clusters) {
      const sorted = [...cluster.items].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
      const latest = sorted[sorted.length - 1];
      const combinedText = `${latest.title || ''} ${latest.rawName || ''}`.trim();
      const pfc = String(latest.pfc || '');

      const isKnownSub = KNOWN_SUBSCRIPTION_RE.test(combinedText);
      const hasSubDesc = DESCRIPTOR_SUB_RE.test(combinedText);
      const hasRecPfc = RECURRING_PFC_RE.test(pfc);
      const isOneTimeRetail = !isKnownSub && !hasSubDesc && ONE_TIME_RETAIL_RE.test(combinedText);

      // Detect cadence across consecutive pairs in this price cluster
      let detectedFreq = null;
      if (sorted.length >= 2) {
        for (let idx = sorted.length - 1; idx >= 1; idx--) {
          const curDt = new Date(`${sorted[idx].date}T12:00:00Z`).getTime();
          const prevDt = new Date(`${sorted[idx - 1].date}T12:00:00Z`).getTime();
          if (Number.isNaN(curDt) || Number.isNaN(prevDt)) continue;
          const gap = Math.round((curDt - prevDt) / 86400000);
          if (gap >= 22 && gap <= 40) { detectedFreq = 'monthly'; break; }
          if (gap >= 12 && gap <= 16) { detectedFreq = 'biweekly'; break; }
          if (gap >= 5 && gap <= 9 && !isOneTimeRetail) { detectedFreq = 'weekly'; break; }
          if (gap >= 80 && gap <= 105) { detectedFreq = 'quarterly'; break; }
          if (gap >= 170 && gap <= 200) { detectedFreq = 'semiannual'; break; }
          if (gap >= 340 && gap <= 395) { detectedFreq = 'annual'; break; }
        }
      }

      // Skip one-time retail (Starbucks, Uber rides, Target, gas stations) unless truly recurring 3+ times at matching price
      if (isOneTimeRetail && (!detectedFreq || sorted.length < 3)) continue;

      // Single-occurrence charges are only kept if recent & clearly a known subscription, descriptor, or recurring PFC
      const latestMs = latest.date ? new Date(`${latest.date}T12:00:00Z`).getTime() : NaN;
      const daysAgo = Number.isNaN(latestMs) ? 999 : Math.round((nowMs - latestMs) / 86400000);
      const isRecentSingle = daysAgo <= 95 && (isKnownSub || hasSubDesc || hasRecPfc);
      const isAnnualSingle = daysAgo <= 370 && /annual|yearly|amazon prime|costco|sam'?s club|clearme|oura|1password|dropbox|microsoft 365/i.test(combinedText) && Number(latest.amount) >= 40;

      if (!detectedFreq && !isRecentSingle && !isAnnualSingle) continue;

      const freq = detectedFreq || (isAnnualSingle ? 'annual' : 'monthly');
      const amt = Number((Number(latest.amount) || 0).toFixed(2));

      // Deduplicate by merchant + similar price so multiple Apple/Google subscriptions coexist cleanly
      const existing = next.recurring.find((r) => {
        const rKey = normalizeMerchantKey(r.name);
        const sameName = rKey === merchantKey || (rKey.length >= 5 && merchantKey.length >= 5 && (rKey.includes(merchantKey) || merchantKey.includes(rKey)));
        return sameName && amountsMatch(r.amount, amt);
      });
      if (existing) {
        if (latest.date && (!existing.lastDate || latest.date > existing.lastDate)) {
          existing.lastDate = latest.date;
          existing.amount = amt;
          if (!existing.nextDueDate) existing.nextDueDate = predictNextDateFromFreq(latest.date, existing.frequency || freq);
        }
        continue;
      }

      const cls = classifyRecurringMerchant(combinedText, pfc);
      // Differentiate display name if multiple price tiers exist on same merchant (e.g., Apple.com/bill)
      const labelName = clusters.length > 1 ? `${latest.title} ($${amt.toFixed(2)})` : latest.title;
      next.recurring.push({
        id: `rec-auto-${Math.random().toString(36).slice(2, 9)}`,
        externalId: `auto-${merchantKey.replace(/\s+/g, '-')}-${Math.round(amt)}`,
        name: labelName,
        amount: amt,
        frequency: freq,
        kind: cls.kind,
        category: cls.category,
        nextDueDate: predictNextDateFromFreq(latest.date, freq),
        lastDate: latest.date || '',
        source: 'Plaid',
        accountName: accNameById.get(latest.accountId) || latest.note || fallbackInstName,
        status: 'active'
      });
      addedCount++;
    }
  }
  return addedCount;
}
