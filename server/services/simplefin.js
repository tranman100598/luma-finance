import { autoCategorizeMerchant, getBucketForCategory } from './importer.js';

/**
 * SimpleFIN Bridge Protocol implementation.
 * Spec: https://www.simplefin.org/protocol.html
 * Connects US/CA banks, Morgan Stanley, Vanguard, Fidelity, Chase, etc.
 */

export function decodeSetupToken(setupToken) {
  const cleaned = String(setupToken || '').trim();
  if (!cleaned) throw new Error('SimpleFIN Setup Token is required.');
  const claimUrl = Buffer.from(cleaned, 'base64').toString('utf8').trim();
  let parsed;
  try {
    parsed = new URL(claimUrl);
  } catch {
    throw new Error('Invalid SimpleFIN Setup Token (expected Base64-encoded HTTPS claim URL).');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('SimpleFIN claim URL must use HTTPS.');
  }
  return claimUrl;
}

export async function claimSetupToken(setupToken, fetchImpl = fetch) {
  const claimUrl = decodeSetupToken(setupToken);
  const res = await fetchImpl(claimUrl, { method: 'POST' });
  if (!res.ok) {
    throw new Error(`SimpleFIN claim failed (HTTP ${res.status}). Tokens can only be claimed once.`);
  }
  const accessUrl = (await res.text()).trim();
  if (!accessUrl.startsWith('https://')) {
    throw new Error('SimpleFIN returned an invalid Access URL.');
  }
  return accessUrl;
}

export async function fetchSimpleFINAccounts(accessUrl, daysBack = 60, fetchImpl = fetch) {
  const parsed = new URL(accessUrl);
  const username = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  const authHeader = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');

  const base = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/$/, '')}`;
  const startDate = Math.floor((Date.now() - daysBack * 86400 * 1000) / 1000);
  const url = `${base}/accounts?start-date=${startDate}`;

  const res = await fetchImpl(url, {
    headers: { Authorization: authHeader, Accept: 'application/json' }
  });
  if (!res.ok) {
    throw new Error(`SimpleFIN sync failed (HTTP ${res.status}).`);
  }
  return res.json();
}

export function mergeSimpleFINIntoState(state, sfPayload) {
  const next = structuredClone(state || {});
  next.isSample = false;
  next.assets = next.assets || [];
  next.debts = next.debts || [];
  next.holdings = next.holdings || [];
  next.transactions = next.transactions || [];
  next.connections = next.connections || [];

  const accounts = sfPayload?.accounts || [];
  const orgMap = new Map();
  let syncedTxCount = 0;

  for (const acc of accounts) {
    const orgName = acc.org?.name || acc.org?.domain || 'SimpleFIN Institution';
    const balance = parseFloat(acc.balance) || 0;
    const accName = acc.name || 'Account';
    const syncId = `sf-acc-${acc.id}`;

    if (!orgMap.has(orgName)) orgMap.set(orgName, []);
    orgMap.get(orgName).push(accName);

    const lower = `${orgName} ${accName}`.toLowerCase();
    const isDebt = balance < 0 || /credit|card|loan|mortgage|sapphire|amex/.test(lower);
    const isRetirement = /401k|401\(k\)|ira|roth|retirement/.test(lower);
    const isInvestment = /vanguard|morgan stanley|fidelity|schwab|brokerage|investment|etrade/.test(lower);

    if (isDebt && Math.abs(balance) > 0) {
      const existing = next.debts.find((d) => d.externalId === syncId);
      if (existing) {
        existing.balance = Math.abs(balance);
      } else {
        next.debts.push({
          id: `debt-${syncId}`,
          externalId: syncId,
          name: `${orgName} — ${accName}`,
          balance: Math.abs(balance),
          apr: /card|amex|sapphire/.test(lower) ? 19.99 : 6.5,
          minPayment: Math.max(25, Math.round(Math.abs(balance) * 0.025)),
          type: /card|amex|sapphire/.test(lower) ? 'Credit Card' : 'Loan'
        });
      }
    } else if (balance >= 0) {
      // If holdings exist inside SimpleFIN payload, import them; otherwise track as an asset
      if (Array.isArray(acc.holdings) && acc.holdings.length > 0) {
        for (const h of acc.holdings) {
          const ticker = String(h.symbol || h.ticker || '').toUpperCase();
          const shares = parseFloat(h.shares) || 0;
          const marketVal = parseFloat(h.market_value) || 0;
          const costBasis = parseFloat(h.cost_basis) || marketVal;
          if (!ticker || shares <= 0) continue;
          const price = marketVal > 0 ? marketVal / shares : (costBasis / shares || 1);
          const avgCost = costBasis > 0 ? costBasis / shares : price;
          const existingH = next.holdings.find((x) => x.ticker === ticker && x.brokerage === orgName);
          if (existingH) {
            existingH.shares = shares;
            existingH.price = Number(price.toFixed(2));
            existingH.avgCost = Number(avgCost.toFixed(2));
          } else {
            next.holdings.push({
              id: `h-${syncId}-${ticker}`,
              ticker,
              name: h.description || ticker,
              brokerage: orgName,
              accountType: accName,
              shares,
              avgCost: Number(avgCost.toFixed(2)),
              price: Number(price.toFixed(2)),
              dayChangePct: 0,
              divYield: 0
            });
          }
        }
      } else {
        const assetType = isRetirement ? 'Retirement' : isInvestment ? 'Investments' : 'Cash';
        const existingA = next.assets.find((a) => a.externalId === syncId);
        if (existingA) {
          existingA.value = balance;
        } else {
          next.assets.push({
            id: `ast-${syncId}`,
            externalId: syncId,
            name: `${orgName} — ${accName}`,
            value: balance,
            type: assetType,
            expectedReturn: assetType === 'Cash' ? 4.0 : 7.5
          });
        }
      }
    }

    // Transactions
    for (const tx of acc.transactions || []) {
      const extTxId = `sf-tx-${acc.id}-${tx.id}`;
      if (next.transactions.some((t) => t.externalId === extTxId)) continue;
      const amt = parseFloat(tx.amount) || 0;
      if (amt === 0) continue;
      const title = tx.description || tx.payee || tx.memo || 'Transaction';
      const dateStr = tx.posted
        ? new Date(tx.posted * 1000).toISOString().slice(0, 10)
        : new Date().toISOString().slice(0, 10);
      const isIncome = amt > 0;
      const cat = isIncome ? 'Other' : autoCategorizeMerchant(title);
      next.transactions.push({
        id: `tx-${extTxId}`,
        externalId: extTxId,
        title,
        amount: Math.abs(amt),
        type: isIncome ? 'income' : 'expense',
        category: cat,
        bucket: getBucketForCategory(cat),
        date: dateStr,
        note: `${orgName} (${accName})`
      });
      syncedTxCount++;
    }
  }

  // Upsert connection entries
  const nowLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  for (const [orgName, accNames] of orgMap.entries()) {
    const existing = next.connections.find((c) => c.institution === orgName && c.provider === 'SimpleFIN');
    if (existing) {
      existing.accounts = accNames;
      existing.lastSync = `Synced ${nowLabel}`;
      existing.status = 'live';
    } else {
      next.connections.push({
        id: `conn-sf-${orgName.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
        institution: orgName,
        provider: 'SimpleFIN',
        category: 'Bank & Brokerage',
        status: 'live',
        lastSync: `Synced ${nowLabel}`,
        accounts: accNames
      });
    }
  }

  return { state: next, syncedAccounts: accounts.length, syncedTransactions: syncedTxCount };
}
