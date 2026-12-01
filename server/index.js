import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EncryptedVault } from './services/vault.js';
import {
  clearSessionCookie,
  createSessionToken,
  getSessionFromReq,
  loginEmailUser,
  registerEmailUser,
  setSessionCookie,
  verifyGoogleCredential
} from './services/auth.js';
import { claimSetupToken, fetchSimpleFINAccounts, mergeSimpleFINIntoState } from './services/simplefin.js';
import {
  createPlaidLinkToken,
  exchangePlaidPublicToken,
  isPlaidConfigured,
  removePlaidItem,
  syncPlaidItemIntoState
} from './services/plaid.js';
import { fetchQuotes } from './services/quotes.js';
import { parseStatement } from './services/importer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp({ vault = new EncryptedVault(), fetchImpl = fetch } = {}) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // Optional CORS support when hosting frontend separately (e.g., GitHub Pages -> Render backend)
  app.use((req, res, next) => {
    const allowed = String(process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
    const origin = req.headers.origin;
    if (origin && allowed.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    }
    return next();
  });

  // Attach signed-in session user (if cookie present)
  app.use((req, _res, next) => {
    req.user = getSessionFromReq(req, vault);
    next();
  });

  const requireAuth = (req, res, next) => {
    if (!req.user?.uid) {
      return res.status(401).json({ error: 'Authentication required. Please sign in.' });
    }
    return next();
  };

  // Health & configured capabilities
  app.get('/api/health', (req, res) => {
    const secrets = req.user?.uid ? vault.getSecrets(req.user.uid) : null;
    const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
    res.json({
      ok: true,
      user: req.user ? { id: req.user.uid, email: req.user.email, name: req.user.name, provider: req.user.provider, picture: req.user.picture } : null,
      googleClientId: googleClientId || null,
      plaidConfigured: isPlaidConfigured(),
      plaidEnv: process.env.PLAID_ENV || 'sandbox',
      simplefinConfigured: secrets ? secrets.simplefinAccessUrls.length > 0 : false,
      linkedSimpleFINCount: secrets ? secrets.simplefinAccessUrls.length : 0,
      linkedPlaidCount: secrets ? secrets.plaidItems.length : 0,
      quotesProvider: process.env.FINNHUB_API_KEY ? 'finnhub+yahoo' : 'yahoo'
    });
  });

  // ============================================================
  // AUTH ROUTES (Email + Password & Google Sign-In)
  // ============================================================

  app.get('/api/auth/me', (req, res) => {
    res.json({
      ok: true,
      user: req.user ? { id: req.user.uid, email: req.user.email, name: req.user.name, provider: req.user.provider, picture: req.user.picture } : null
    });
  });

  app.post('/api/auth/register', (req, res) => {
    try {
      const user = registerEmailUser(vault, req.body || {});
      const token = createSessionToken(user, vault.getSigningSecret());
      setSessionCookie(res, token);
      res.status(201).json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Registration failed' });
    }
  });

  app.post('/api/auth/login', (req, res) => {
    try {
      const user = loginEmailUser(vault, req.body || {});
      const token = createSessionToken(user, vault.getSigningSecret());
      setSessionCookie(res, token);
      const saved = vault.getState(user.id);
      res.json({ ok: true, user, hasData: Boolean(saved), state: saved });
    } catch (err) {
      res.status(401).json({ error: err.message || 'Sign-in failed' });
    }
  });

  app.post('/api/auth/google', async (req, res) => {
    try {
      const { credential } = req.body || {};
      const user = await verifyGoogleCredential(vault, credential, fetchImpl);
      const token = createSessionToken(user, vault.getSigningSecret());
      setSessionCookie(res, token);
      const saved = vault.getState(user.id);
      res.json({ ok: true, user, hasData: Boolean(saved), state: saved });
    } catch (err) {
      res.status(401).json({ error: err.message || 'Google Sign-In failed' });
    }
  });

  app.post('/api/auth/logout', (_req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  // ============================================================
  // PER-USER ENCRYPTED STATE & BANK SYNC ROUTES (AUTH REQUIRED)
  // ============================================================

  app.get('/api/state', requireAuth, (req, res) => {
    const saved = vault.getState(req.user.uid);
    res.json({ hasData: Boolean(saved), state: saved });
  });

  app.put('/api/state', requireAuth, (req, res) => {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'Invalid state payload' });
    }
    vault.saveState(req.body, req.user.uid);
    res.json({ ok: true });
  });

  // Live stock & ETF quotes
  app.get('/api/quotes', requireAuth, async (req, res) => {
    const symbols = String(req.query.symbols || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!symbols.length) return res.status(400).json({ error: 'Provide ?symbols=VOO,AAPL,MSFT' });
    try {
      const quotes = await fetchQuotes(symbols, fetchImpl);
      res.json({ ok: true, quotes });
    } catch (err) {
      res.status(502).json({ error: err.message || 'Quote fetch failed' });
    }
  });

  // SimpleFIN Bridge
  app.post('/api/simplefin/connect', requireAuth, async (req, res) => {
    try {
      const uid = req.user.uid;
      const { setupToken } = req.body || {};
      const accessUrl = await claimSetupToken(setupToken, fetchImpl);
      vault.addSimpleFINAccessUrl(accessUrl, 'SimpleFIN Bridge', uid);

      const sfPayload = await fetchSimpleFINAccounts(accessUrl, 60, fetchImpl);
      const merged = mergeSimpleFINIntoState(vault.getState(uid) || {}, sfPayload);
      vault.saveState(merged.state, uid);

      res.json({ ok: true, syncedAccounts: merged.syncedAccounts, syncedTransactions: merged.syncedTransactions, state: merged.state });
    } catch (err) {
      res.status(400).json({ error: err.message || 'SimpleFIN connection failed' });
    }
  });

  // Anti-surprise-bill guardrails for Plaid Pay As You Go
  const lastSyncByUser = new Map();
  const linkTokenTimesByUser = new Map();
  const getPlaidMaxItems = () => Math.max(1, Number(process.env.PLAID_MAX_ITEMS) || 10);
  const getSyncCooldownMs = () => {
    const raw = process.env.PLAID_SYNC_COOLDOWN_MINUTES;
    const mins = raw === undefined || raw === '' ? 15 : Number(raw);
    return Math.max(0, isNaN(mins) ? 15 : mins) * 60 * 1000;
  };

  // Plaid Link
  app.post('/api/plaid/link-token', requireAuth, async (req, res) => {
    try {
      const uid = req.user.uid;
      const maxItems = getPlaidMaxItems();
      const currentCount = vault.getSecrets(uid).plaidItems.length;
      if (currentCount >= maxItems) {
        return res.status(403).json({
          error: `Reached Plaid institution limit (${maxItems}). Remove an old bank first or increase PLAID_MAX_ITEMS.`
        });
      }
      const now = Date.now();
      const recent = (linkTokenTimesByUser.get(uid) || []).filter((t) => now - t < 3600000);
      if (recent.length >= 10) {
        return res.status(429).json({ error: 'Too many Plaid link attempts in the last hour. Please wait before trying again.' });
      }
      recent.push(now);
      linkTokenTimesByUser.set(uid, recent);

      const mode = req.body?.mode === 'brokerage' ? 'brokerage' : 'bank';
      const data = await createPlaidLinkToken(uid, fetchImpl, mode);
      res.json({ ok: true, link_token: data.link_token, expiration: data.expiration, mode, maxItems, linkedPlaidCount: currentCount });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to create Plaid link token' });
    }
  });

  app.post('/api/plaid/exchange', requireAuth, async (req, res) => {
    try {
      const uid = req.user.uid;
      const { public_token, institution = 'Linked Institution' } = req.body || {};
      if (!public_token) return res.status(400).json({ error: 'public_token is required' });

      const existingItems = vault.getSecrets(uid).plaidItems;
      const duplicateOld = existingItems.find((x) => x.institution && x.institution.toLowerCase() === String(institution).toLowerCase());
      const maxItems = getPlaidMaxItems();
      if (!duplicateOld && existingItems.length >= maxItems) {
        return res.status(403).json({ error: `Reached Plaid institution limit (${maxItems}).` });
      }

      const exchanged = await exchangePlaidPublicToken(public_token, fetchImpl);
      // If re-linking the same institution, remove the old Plaid item so Plaid stops billing for the duplicate!
      if (duplicateOld && duplicateOld.itemId !== exchanged.item_id) {
        try { await removePlaidItem(duplicateOld.accessToken, fetchImpl); } catch { /* best-effort remote revoke */ }
        vault.removePlaidItem(duplicateOld.itemId, uid);
      }

      const item = { itemId: exchanged.item_id, accessToken: exchanged.access_token, institution };
      vault.addPlaidItem(item, uid);

      const synced = await syncPlaidItemIntoState(vault.getState(uid) || {}, item, fetchImpl);
      vault.saveState(synced.state, uid);
      lastSyncByUser.set(uid, Date.now());

      res.json({ ok: true, syncedAccounts: synced.syncedAccounts, syncedTransactions: synced.syncedTransactions, state: synced.state });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Plaid exchange failed' });
    }
  });

  // Unlink a Plaid bank & call Plaid /item/remove to stop monthly billing immediately
  app.delete('/api/plaid/items/:itemId', requireAuth, async (req, res) => {
    try {
      const uid = req.user.uid;
      const itemId = String(req.params.itemId || '').trim();
      const removed = vault.removePlaidItem(itemId, uid);
      if (removed?.accessToken) {
        try { await removePlaidItem(removed.accessToken, fetchImpl); } catch { /* ignore if already revoked */ }
      }
      const curState = vault.getState(uid);
      if (curState && Array.isArray(curState.connections)) {
        curState.connections = curState.connections.filter((c) => c.id !== `conn-plaid-${itemId}`);
        vault.saveState(curState, uid);
      }
      res.json({ ok: true, removed: Boolean(removed), linkedPlaidCount: vault.getSecrets(uid).plaidItems.length });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to remove Plaid item' });
    }
  });

  // Sync all linked institutions + quotes for active user (with cooldown guard)
  app.post('/api/sync', requireAuth, async (req, res) => {
    try {
      const uid = req.user.uid;
      const cooldownMs = getSyncCooldownMs();
      const last = lastSyncByUser.get(uid) || 0;
      if (cooldownMs > 0 && Date.now() - last < cooldownMs) {
        const waitMin = Math.max(1, Math.ceil((cooldownMs - (Date.now() - last)) / 60000));
        return res.status(429).json({ error: `Already synced recently. Next refresh available in ${waitMin} min.` });
      }
      lastSyncByUser.set(uid, Date.now());

      let currentState = vault.getState(uid) || {};
      const secrets = vault.getSecrets(uid);
      let totalAccounts = 0, totalTx = 0;

      for (const sf of secrets.simplefinAccessUrls) {
        const merged = mergeSimpleFINIntoState(currentState, await fetchSimpleFINAccounts(sf.accessUrl, 30, fetchImpl));
        currentState = merged.state;
        totalAccounts += merged.syncedAccounts;
        totalTx += merged.syncedTransactions;
      }
      for (const item of secrets.plaidItems) {
        const synced = await syncPlaidItemIntoState(currentState, item, fetchImpl);
        currentState = synced.state;
        totalAccounts += synced.syncedAccounts;
        totalTx += synced.syncedTransactions;
      }
      if (Array.isArray(currentState.holdings) && currentState.holdings.length > 0) {
        const quotes = await fetchQuotes(currentState.holdings.map((h) => h.ticker), fetchImpl);
        currentState.holdings.forEach((h) => {
          const q = quotes[String(h.ticker || '').toUpperCase()];
          if (q?.price > 0) {
            h.price = Number(q.price.toFixed(2));
            if (typeof q.changePct === 'number') h.dayChangePct = Number(q.changePct.toFixed(2));
          }
        });
      }

      vault.saveState(currentState, uid);
      res.json({ ok: true, syncedAccounts: totalAccounts, syncedTransactions: totalTx, state: currentState });
    } catch (err) {
      res.status(502).json({ error: err.message || 'Sync failed' });
    }
  });

  app.post('/api/import/parse', requireAuth, (req, res) => {
    const { content, filename } = req.body || {};
    if (!content) return res.status(400).json({ error: 'File content is required' });
    res.json({ ok: true, ...parseStatement(content, filename || '') });
  });

  const publicDir = path.resolve(__dirname, '../public');
  app.use(express.static(publicDir));
  app.get('*', (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT) || 3456;
  const host = process.env.HOST || '0.0.0.0';
  createApp().listen(port, host, () => {
    console.log(`Pence Personal Financial Advisor running on http://${host}:${port}`);
  });
}
