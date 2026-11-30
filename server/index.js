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
  syncPlaidItemIntoState
} from './services/plaid.js';
import { fetchQuotes } from './services/quotes.js';
import { parseStatement } from './services/importer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp({ vault = new EncryptedVault(), fetchImpl = fetch } = {}) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  // Attach signed-in session user (if cookie present)
  app.use((req, _res, next) => {
    req.user = getSessionFromReq(req, vault);
    next();
  });

  const activeUserId = (req) => req.user?.uid || 'default';

  // Health & configured capabilities
  app.get('/api/health', (req, res) => {
    const uid = activeUserId(req);
    const secrets = vault.getSecrets(uid);
    const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
    res.json({
      ok: true,
      user: req.user ? { id: req.user.uid, email: req.user.email, name: req.user.name, provider: req.user.provider, picture: req.user.picture } : null,
      googleClientId: googleClientId || null,
      plaidConfigured: isPlaidConfigured(),
      plaidEnv: process.env.PLAID_ENV || 'sandbox',
      simplefinConfigured: secrets.simplefinAccessUrls.length > 0,
      linkedSimpleFINCount: secrets.simplefinAccessUrls.length,
      linkedPlaidCount: secrets.plaidItems.length,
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
  // PER-USER ENCRYPTED STATE & BANK SYNC ROUTES
  // ============================================================

  app.get('/api/state', (req, res) => {
    const saved = vault.getState(activeUserId(req));
    res.json({ hasData: Boolean(saved), state: saved });
  });

  app.put('/api/state', (req, res) => {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'Invalid state payload' });
    }
    vault.saveState(req.body, activeUserId(req));
    res.json({ ok: true });
  });

  // Live stock & ETF quotes
  app.get('/api/quotes', async (req, res) => {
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
  app.post('/api/simplefin/connect', async (req, res) => {
    try {
      const uid = activeUserId(req);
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

  // Plaid Link
  app.post('/api/plaid/link-token', async (req, res) => {
    try {
      const data = await createPlaidLinkToken(activeUserId(req), fetchImpl);
      res.json({ ok: true, link_token: data.link_token, expiration: data.expiration });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to create Plaid link token' });
    }
  });

  app.post('/api/plaid/exchange', async (req, res) => {
    try {
      const uid = activeUserId(req);
      const { public_token, institution = 'Linked Institution' } = req.body || {};
      if (!public_token) return res.status(400).json({ error: 'public_token is required' });

      const exchanged = await exchangePlaidPublicToken(public_token, fetchImpl);
      const item = { itemId: exchanged.item_id, accessToken: exchanged.access_token, institution };
      vault.addPlaidItem(item, uid);

      const synced = await syncPlaidItemIntoState(vault.getState(uid) || {}, item, fetchImpl);
      vault.saveState(synced.state, uid);

      res.json({ ok: true, syncedAccounts: synced.syncedAccounts, syncedTransactions: synced.syncedTransactions, state: synced.state });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Plaid exchange failed' });
    }
  });

  // Sync all linked institutions + quotes for active user
  app.post('/api/sync', async (req, res) => {
    try {
      const uid = activeUserId(req);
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

  app.post('/api/import/parse', (req, res) => {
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
    console.log(`Luma Personal Financial Advisor running on http://${host}:${port}`);
  });
}
