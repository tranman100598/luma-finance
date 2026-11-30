/**
 * Smart Statement Parser for Vanguard, Morgan Stanley, Fidelity, Schwab,
 * Chase, Bank of America, Amex CSVs and standard OFX/QFX bank files.
 */

const CATEGORY_BUCKETS = {
  'Housing': 'Needs',
  'Food & Dining': 'Needs',
  'Utilities & Bills': 'Needs',
  'Transportation': 'Needs',
  'Health & Wellness': 'Needs',
  'Shopping': 'Wants',
  'Entertainment': 'Wants',
  'Subscriptions': 'Wants',
  'Savings & Investing': 'Savings',
  'Debt Payment': 'Savings',
  'Other': 'Wants'
};

export function getBucketForCategory(cat) {
  return CATEGORY_BUCKETS[cat] || 'Wants';
}

export function autoCategorizeMerchant(title) {
  const t = String(title || '').toLowerCase();
  if (/rent|mortgage|lease|apartment|hoa/.test(t)) return 'Housing';
  if (/trader joe|whole foods|grocery|kroger|safeway|costco|chipotle|starbucks|coffee|restaurant|sushi|uber eats|doordash|cafe|pizza|dining/.test(t)) return 'Food & Dining';
  if (/electric|water|gas bill|comcast|xfinity|verizon|at&t|t-mobile|fiber|internet|utility|pg&e/.test(t)) return 'Utilities & Bills';
  if (/shell|chevron|exxon|fuel|uber|lyft|transit|metro|parking|geico|progressive|auto ins/.test(t)) return 'Transportation';
  if (/gym|fitness|pharmacy|cvs|walgreens|doctor|dental|health|equinox/.test(t)) return 'Health & Wellness';
  if (/netflix|spotify|apple one|icloud|hulu|disney|openai|claude|youtube|prime|subscription/.test(t)) return 'Subscriptions';
  if (/amazon|target|walmart|nike|apple store|best buy|uniqlo|clothing/.test(t)) return 'Shopping';
  if (/concert|cinema|amc|ticketmaster|steam|game|bowling|bar/.test(t)) return 'Entertainment';
  if (/vanguard|morgan stanley|fidelity|schwab|savings|transfer to hysa|401k|ira/.test(t)) return 'Savings & Investing';
  if (/credit card payment|loan payment|autopay chase|student loan/.test(t)) return 'Debt Payment';
  return 'Other';
}

export function parseCSVLine(line) {
  const res = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') { inQuotes = false; }
      else { cur += ch; }
    } else {
      if (ch === '"') { inQuotes = true; }
      else if (ch === ',') { res.push(cur.trim()); cur = ''; }
      else { cur += ch; }
    }
  }
  res.push(cur.trim());
  return res;
}

export function normalizeDate(raw) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (mdy) {
    const yr = mdy[3].length === 2 ? `20${mdy[3]}` : mdy[3];
    return `${yr}-${mdy[1].padStart(2, '0')}-${mdy[2].padStart(2, '0')}`;
  }
  const ofx = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (ofx) return `${ofx[1]}-${ofx[2]}-${ofx[3]}`;
  return new Date().toISOString().slice(0, 10);
}

export function parseStatement(text, filename = '') {
  const content = String(text || '');
  if (/<OFX>|<STMTTRN>/i.test(content) || /\.(ofx|qfx)$/i.test(filename)) {
    const blocks = content.match(/<STMTTRN>[\s\S]*?<\/STMTTRN>/gi) || content.split(/<STMTTRN>/i).slice(1);
    const transactions = [];
    for (const b of blocks) {
      const pick = (tag) => {
        const m = b.match(new RegExp(`<${tag}>([^<\\r\\n]+)`, 'i'));
        return m ? m[1].trim() : '';
      };
      const amtRaw = parseFloat(pick('TRNAMT').replace(/[^0-9.-]/g, ''));
      const title = pick('NAME') || pick('MEMO');
      if (!title || !amtRaw) continue;
      const isIncome = amtRaw > 0;
      const category = isIncome ? 'Other' : autoCategorizeMerchant(title);
      transactions.push({
        title,
        amount: Math.abs(amtRaw),
        type: isIncome ? 'income' : 'expense',
        category,
        bucket: getBucketForCategory(category),
        date: normalizeDate(pick('DTPOSTED')),
        note: 'OFX/QFX import'
      });
    }
    return { kind: 'transactions', format: 'ofx', transactions, holdings: [] };
  }

  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { kind: 'empty', format: 'csv', transactions: [], holdings: [] };

  // Detect brokerage holdings CSV (Vanguard, Morgan Stanley, Fidelity, Schwab)
  const headerIdx = lines.findIndex((l) => /symbol|ticker/i.test(l) && /shares|quantity|qty/i.test(l));
  if (headerIdx !== -1) {
    const hdr = parseCSVLine(lines[headerIdx]).map((h) => h.toLowerCase());
    const idxSym = hdr.findIndex((h) => /symbol|ticker/.test(h));
    const idxName = hdr.findIndex((h) => /name|description|investment|security/.test(h));
    const idxShares = hdr.findIndex((h) => /shares|quantity|qty/.test(h));
    const idxPrice = hdr.findIndex((h) => /share price|last price|price/.test(h));
    const idxVal = hdr.findIndex((h) => /total value|market value|current value/.test(h));
    const idxCost = hdr.findIndex((h) => /cost|average cost|avg cost|basis/.test(h));
    const brokerage = /vanguard/i.test(content + filename) ? 'Vanguard'
      : /morgan\s*stanley|e\*?trade/i.test(content + filename) ? 'Morgan Stanley'
      : /fidelity/i.test(content + filename) ? 'Fidelity'
      : /schwab/i.test(content + filename) ? 'Charles Schwab' : 'Other';

    const holdings = [];
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const cols = parseCSVLine(lines[i]);
      if (cols.length <= idxSym || cols.length <= idxShares) continue;
      const ticker = (cols[idxSym] || '').replace(/[^A-Za-z0-9.-]/g, '').toUpperCase();
      const shares = parseFloat((cols[idxShares] || '').replace(/[^0-9.-]/g, '')) || 0;
      if (!ticker || ticker.length > 8 || shares <= 0) continue;
      let price = idxPrice >= 0 ? (parseFloat((cols[idxPrice] || '').replace(/[^0-9.-]/g, '')) || 0) : 0;
      const totalVal = idxVal >= 0 ? (parseFloat((cols[idxVal] || '').replace(/[^0-9.-]/g, '')) || 0) : 0;
      if (price <= 0 && totalVal > 0) price = totalVal / shares;
      let avgCost = idxCost >= 0 ? (parseFloat((cols[idxCost] || '').replace(/[^0-9.-]/g, '')) || 0) : price;
      if (avgCost > price * 2 && shares > 1) avgCost = avgCost / shares;
      if (price <= 0) price = avgCost || 1;
      holdings.push({
        ticker,
        name: (idxName >= 0 && cols[idxName]) ? cols[idxName] : ticker,
        brokerage,
        accountType: 'Imported',
        shares,
        avgCost: Number((avgCost || price).toFixed(2)),
        price: Number(price.toFixed(2)),
        dayChangePct: 0,
        divYield: 0
      });
    }
    if (holdings.length > 0) {
      return { kind: 'holdings', format: 'csv', brokerage, transactions: [], holdings };
    }
  }

  // Bank/Card Transactions CSV
  const firstCols = parseCSVLine(lines[0]).map((c) => c.toLowerCase());
  const hasHeader = /date|description|title|amount|merchant/.test(firstCols.join(' '));
  const startRow = hasHeader ? 1 : 0;
  const iDate = hasHeader ? Math.max(0, firstCols.findIndex((h) => /date/.test(h))) : 0;
  const iDesc = hasHeader ? firstCols.findIndex((h) => /description|title|merchant|payee|name/.test(h)) : 1;
  const iAmt = hasHeader ? firstCols.findIndex((h) => /amount|debit|total/.test(h)) : -1;
  const transactions = [];

  for (let i = startRow; i < lines.length; i++) {
    const cols = parseCSVLine(lines[i]);
    if (cols.length < 3) continue;
    const title = cols[iDesc >= 0 ? iDesc : 1] || '';
    const rawAmt = iAmt >= 0 ? cols[iAmt] : cols[cols.length - 1];
    const signed = parseFloat(String(rawAmt || '').replace(/[^0-9.-]/g, '')) || 0;
    if (!title || signed === 0) continue;
    const isIncome = signed > 0 && /deposit|payroll|direct dep|dividend|interest/i.test(title);
    const category = isIncome ? 'Other' : autoCategorizeMerchant(title);
    transactions.push({
      title,
      amount: Math.abs(signed),
      type: isIncome ? 'income' : 'expense',
      category,
      bucket: getBucketForCategory(category),
      date: normalizeDate(cols[iDate]),
      note: filename ? `Imported (${filename})` : ''
    });
  }

  return { kind: 'transactions', format: 'csv', transactions, holdings: [] };
}
