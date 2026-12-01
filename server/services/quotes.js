/**
 * Live Stock & ETF Quotes service with 5-minute TTL cache.
 * Primary: Finnhub (if FINNHUB_API_KEY is configured).
 * Fallback (zero API key required): Yahoo Finance v8 chart API.
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
const quoteCache = new Map();

async function fetchFinnhubQuote(symbol, apiKey, fetchImpl) {
  const res = await fetchImpl(
    `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(apiKey)}`
  );
  if (!res.ok) return null;
  const data = await res.json();
  if (!data || !data.c || data.c <= 0) return null;
  return {
    symbol,
    price: Number(data.c),
    change: Number(data.d || 0),
    changePct: Number(data.dp || 0),
    prevClose: Number(data.pc || data.c),
    provider: 'finnhub',
    updatedAt: new Date().toISOString()
  };
}

async function fetchYahooQuote(symbol, fetchImpl) {
  const res = await fetchImpl(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=2d`,
    { headers: { 'User-Agent': 'PenceFinance/1.0' } }
  );
  if (!res.ok) return null;
  const data = await res.json();
  const meta = data?.chart?.result?.[0]?.meta;
  if (!meta || !meta.regularMarketPrice) return null;
  const price = Number(meta.regularMarketPrice);
  const prevClose = Number(meta.chartPreviousClose || meta.previousClose || price);
  const change = price - prevClose;
  const changePct = prevClose > 0 ? (change / prevClose) * 100 : 0;
  return {
    symbol,
    name: meta.shortName || meta.longName || symbol,
    price,
    change,
    changePct,
    prevClose,
    currency: meta.currency || 'USD',
    provider: 'yahoo',
    updatedAt: new Date().toISOString()
  };
}

export async function fetchQuotes(symbols, fetchImpl = fetch) {
  const unique = [...new Set(
    (symbols || [])
      .map((s) => String(s || '').trim().toUpperCase())
      .filter((s) => /^[A-Z0-9.-]{1,10}$/.test(s))
  )].slice(0, 40);

  const finnhubKey = (process.env.FINNHUB_API_KEY || '').trim();
  const quotes = {};
  const now = Date.now();

  await Promise.all(
    unique.map(async (sym) => {
      const cached = quoteCache.get(sym);
      if (cached && now - cached.ts < CACHE_TTL_MS) {
        quotes[sym] = cached.quote;
        return;
      }
      let quote = null;
      try {
        if (finnhubKey) quote = await fetchFinnhubQuote(sym, finnhubKey, fetchImpl);
        if (!quote) quote = await fetchYahooQuote(sym, fetchImpl);
      } catch {
        quote = null;
      }
      if (quote) {
        quoteCache.set(sym, { ts: now, quote });
        quotes[sym] = quote;
      }
    })
  );

  return quotes;
}
