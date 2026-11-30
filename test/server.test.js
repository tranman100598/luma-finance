import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EncryptedVault } from '../server/services/vault.js';
import { decodeSetupToken, mergeSimpleFINIntoState } from '../server/services/simplefin.js';
import { parseStatement } from '../server/services/importer.js';
import { createApp } from '../server/index.js';

test('EncryptedVault encrypts state and bank secrets at rest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-vault-'));
  const vault = new EncryptedVault(dir);

  vault.saveState({ currency: '$', holdings: [{ ticker: 'VOO', shares: 10, price: 540 }] });
  vault.addSimpleFINAccessUrl('https://user:secretpass@beta-bridge.simplefin.org/simplefin');
  vault.addPlaidItem({ itemId: 'item-1', accessToken: 'access-sandbox-xyz', institution: 'Morgan Stanley' });

  // Raw file must NOT contain plaintext secrets
  const rawDisk = fs.readFileSync(path.join(dir, 'users', 'default.vault.enc.json'), 'utf8');
  assert.equal(rawDisk.includes('secretpass'), false);
  assert.equal(rawDisk.includes('access-sandbox-xyz'), false);

  // Re-opening vault decrypts cleanly
  const vault2 = new EncryptedVault(dir);
  assert.equal(vault2.getState().holdings[0].ticker, 'VOO');
  assert.equal(vault2.getSecrets().simplefinAccessUrls.length, 1);
  assert.equal(vault2.getSecrets().plaidItems[0].institution, 'Morgan Stanley');
});

test('SimpleFIN decodeSetupToken validates Base64 HTTPS claim URL', () => {
  const claimUrl = 'https://beta-bridge.simplefin.org/simplefin/claim/abc123';
  const token = Buffer.from(claimUrl, 'utf8').toString('base64');
  assert.equal(decodeSetupToken(token), claimUrl);
  assert.throws(() => decodeSetupToken('not-valid-base64-url'));
});

test('mergeSimpleFINIntoState normalizes Vanguard holdings, Chase checking & credit card debt', () => {
  const payload = {
    accounts: [
      {
        id: 'acc-1',
        name: 'Total Checking',
        balance: '4250.50',
        org: { name: 'Chase' },
        transactions: [
          { id: 't1', posted: 1764000000, amount: '-92.40', description: 'TRADER JOES #201' }
        ]
      },
      {
        id: 'acc-2',
        name: 'Sapphire Reserve Card',
        balance: '-1850.00',
        org: { name: 'Chase' },
        transactions: []
      },
      {
        id: 'acc-3',
        name: 'Individual Brokerage',
        balance: '27140.00',
        org: { name: 'Vanguard' },
        holdings: [
          { symbol: 'VOO', description: 'Vanguard S&P 500 ETF', shares: '50', market_value: '27140', cost_basis: '22000' }
        ],
        transactions: []
      }
    ]
  };

  const { state, syncedAccounts, syncedTransactions } = mergeSimpleFINIntoState({}, payload);
  assert.equal(syncedAccounts, 3);
  assert.equal(syncedTransactions, 1);
  assert.equal(state.assets[0].value, 4250.5);
  assert.equal(state.debts[0].balance, 1850);
  assert.equal(state.holdings[0].ticker, 'VOO');
  assert.equal(state.holdings[0].brokerage, 'Vanguard');
  assert.equal(state.transactions[0].category, 'Food & Dining');
});

test('parseStatement detects Morgan Stanley holdings CSV and OFX bank export', () => {
  const msCsv = [
    'Morgan Stanley Holdings Export',
    'Symbol,Description,Quantity,Price,Market Value,Cost Basis',
    'AAPL,Apple Inc.,20,235.00,4700.00,3600.00',
    'MSFT,Microsoft Corp.,10,430.00,4300.00,3750.00'
  ].join('\n');

  const parsedMs = parseStatement(msCsv, 'morgan_stanley_positions.csv');
  assert.equal(parsedMs.kind, 'holdings');
  assert.equal(parsedMs.brokerage, 'Morgan Stanley');
  assert.equal(parsedMs.holdings.length, 2);
  assert.equal(parsedMs.holdings[0].ticker, 'AAPL');
  assert.equal(parsedMs.holdings[0].avgCost, 180);

  const ofx = '<OFX><STMTTRN><DTPOSTED>20261124<TRNAMT>-15.99<NAME>SPOTIFY USA</STMTTRN></OFX>';
  const parsedOfx = parseStatement(ofx, 'statement.qfx');
  assert.equal(parsedOfx.kind, 'transactions');
  assert.equal(parsedOfx.transactions[0].category, 'Subscriptions');
  assert.equal(parsedOfx.transactions[0].date, '2026-11-24');
});

test('Express API serves health, encrypted state, and mocked live quotes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-api-'));
  const vault = new EncryptedVault(dir);
  const mockFetch = async (url) => {
    if (String(url).includes('yahoo.com')) {
      return {
        ok: true,
        json: async () => ({
          chart: {
            result: [{
              meta: { shortName: 'Vanguard S&P 500 ETF', regularMarketPrice: 545.25, chartPreviousClose: 540.0 }
            }]
          }
        })
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const app = createApp({ vault, fetchImpl: mockFetch });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const h = await (await fetch(`${base}/api/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.user, null);

    // Unauthenticated requests MUST be blocked with 401
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/quotes?symbols=VOO`)).status, 401);
    assert.equal((await fetch(`${base}/api/sync`, { method: 'POST' })).status, 401);

    // Register & sign in first
    const reg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Jordan', email: 'jordan@example.com', password: 'password123' })
    });
    assert.equal(reg.status, 201);
    const cookie = reg.headers.get('set-cookie').split(';')[0];

    const put = await fetch(`${base}/api/state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ currency: '$', assets: [{ name: 'Checking', value: 2500, type: 'Cash' }] })
    });
    assert.equal(put.status, 200);

    const got = await (await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(got.hasData, true);
    assert.equal(got.state.assets[0].value, 2500);

    const q = await (await fetch(`${base}/api/quotes?symbols=VOO`, { headers: { Cookie: cookie } })).json();
    assert.equal(q.ok, true);
    assert.equal(q.quotes.VOO.price, 545.25);
  } finally {
    server.close();
  }
});

test('Email+Password and Google Sign-In isolate encrypted user vaults', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-auth-'));
  const vault = new EncryptedVault(dir);
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';

  const mockFetch = async (url) => {
    if (String(url).includes('oauth2.googleapis.com/tokeninfo')) {
      return {
        ok: true,
        json: async () => ({
          aud: process.env.GOOGLE_CLIENT_ID,
          email: 'alex@gmail.com',
          email_verified: 'true',
          name: 'Alex Rivera'
        })
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const app = createApp({ vault, fetchImpl: mockFetch });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Register email user A
    const regA = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Sam Lee', email: 'sam@example.com', password: 'password123' })
    });
    assert.equal(regA.status, 201);
    const cookieA = regA.headers.get('set-cookie').split(';')[0];

    // Save private state for user A
    const saveA = await fetch(`${base}/api/state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ currency: '$', assets: [{ name: 'Sam Secret Account', value: 99000, type: 'Cash' }] })
    });
    assert.equal(saveA.status, 200);

    // Wrong password rejected
    const badLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sam@example.com', password: 'wrongpassword' })
    });
    assert.equal(badLogin.status, 401);

    // 2. Google Sign-In as user B (alex@gmail.com)
    const gLogin = await fetch(`${base}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'fake-valid-google-id-token' })
    });
    assert.equal(gLogin.status, 200);
    const gData = await gLogin.json();
    assert.equal(gData.user.email, 'alex@gmail.com');
    assert.equal(gData.user.provider, 'google');
    const cookieB = gLogin.headers.get('set-cookie').split(';')[0];

    // User B must NOT see User A's state
    const stateB = await (await fetch(`${base}/api/state`, { headers: { Cookie: cookieB } })).json();
    assert.equal(stateB.hasData, false);

    // User A still sees User A's state
    const stateA = await (await fetch(`${base}/api/state`, { headers: { Cookie: cookieA } })).json();
    assert.equal(stateA.hasData, true);
    assert.equal(stateA.state.assets[0].name, 'Sam Secret Account');
  } finally {
    delete process.env.GOOGLE_CLIENT_ID;
    server.close();
  }
});
