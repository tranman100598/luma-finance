import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EncryptedVault } from '../server/services/vault.js';
import { decodeSetupToken, mergeSimpleFINIntoState } from '../server/services/simplefin.js';
import { parseStatement } from '../server/services/importer.js';
import { generateTotpCode } from '../server/services/totp.js';
import { createPlaidLinkToken, syncPlaidItemIntoState } from '../server/services/plaid.js';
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

test('Plaid billing guardrails enforce ALLOWED_EMAILS, PLAID_MAX_ITEMS, /item/remove, and sync cooldown', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-guard-'));
  const vault = new EncryptedVault(dir);
  process.env.ALLOWED_EMAILS = 'owner@gmail.com';
  process.env.PLAID_CLIENT_ID = 'test-client';
  process.env.PLAID_SECRET = 'test-secret';
  process.env.PLAID_MAX_ITEMS = '1';
  process.env.PLAID_SYNC_COOLDOWN_MINUTES = '15';

  const plaidCalls = [];
  const mockFetch = async (url, opts) => {
    const u = String(url);
    plaidCalls.push({ url: u, body: opts?.body ? JSON.parse(opts.body) : null });
    if (u.endsWith('/link/token/create')) return { ok: true, json: async () => ({ link_token: 'link-sandbox-123', expiration: '2099-01-01' }) };
    if (u.endsWith('/item/public_token/exchange')) return { ok: true, json: async () => ({ item_id: 'item-chase-1', access_token: 'access-sandbox-1' }) };
    if (u.endsWith('/accounts/get')) return { ok: true, json: async () => ({ accounts: [{ account_id: 'a1', name: 'Checking', type: 'depository', balances: { current: 1000 } }] }) };
    if (u.endsWith('/item/remove')) return { ok: true, json: async () => ({ request_id: 'req-rm' }) };
    return { ok: false, status: 400, json: async () => ({ error_message: 'not supported' }) };
  };

  const app = createApp({ vault, fetchImpl: mockFetch });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Stranger blocked by ALLOWED_EMAILS
    const stranger = await fetch(`${base}/api/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Stranger', email: 'stranger@evil.com', password: 'password123' })
    });
    assert.equal(stranger.status, 400);

    // 2. Owner allowed
    const owner = await fetch(`${base}/api/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Owner', email: 'owner@gmail.com', password: 'password123' })
    });
    assert.equal(owner.status, 201);
    let cookie = owner.headers.get('set-cookie').split(';')[0];

    // 2b. By default (MFA optional), Plaid Link works immediately without forcing TOTP setup
    const ltOptional = await fetch(`${base}/api/plaid/link-token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ mode: 'brokerage' })
    });
    assert.equal(ltOptional.status, 200);

    // 2c. When PLAID_REQUIRE_MFA=true, Plaid Link MUST be blocked before TOTP MFA is enabled
    process.env.PLAID_REQUIRE_MFA = 'true';
    const ltBeforeMfa = await fetch(`${base}/api/plaid/link-token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ mode: 'brokerage' })
    });
    assert.equal(ltBeforeMfa.status, 403);
    const ltBeforeMfaBody = await ltBeforeMfa.json();
    assert.equal(ltBeforeMfaBody.mfaSetupRequired, true);

    // 2d. Enroll TOTP MFA & confirm with live RFC 6238 code
    const setupRes = await fetch(`${base}/api/auth/mfa/setup`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(setupRes.status, 200);
    const { secret, otpauthUri } = await setupRes.json();
    assert.equal(typeof secret, 'string');
    assert.equal(otpauthUri.startsWith('otpauth://totp/'), true);

    const confirmRes = await fetch(`${base}/api/auth/mfa/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ code: generateTotpCode(secret) })
    });
    assert.equal(confirmRes.status, 200);
    cookie = confirmRes.headers.get('set-cookie').split(';')[0];

    // 2e. Subsequent login must require MFA verification before /api/state or Plaid access
    const reLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@gmail.com', password: 'password123' })
    });
    assert.equal(reLogin.status, 200);
    const reLoginBody = await reLogin.json();
    assert.equal(reLoginBody.mfaRequired, true);
    const pendingCookie = reLogin.headers.get('set-cookie').split(';')[0];

    const blockedState = await fetch(`${base}/api/state`, { headers: { Cookie: pendingCookie } });
    assert.equal(blockedState.status, 403);

    const verifyRes = await fetch(`${base}/api/auth/mfa/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: pendingCookie },
      body: JSON.stringify({ code: generateTotpCode(secret) })
    });
    assert.equal(verifyRes.status, 200);
    cookie = verifyRes.headers.get('set-cookie').split(';')[0];
    delete process.env.PLAID_REQUIRE_MFA;

    // 3. Link 1st bank succeeds now that MFA is active & verified
    const lt1 = await fetch(`${base}/api/plaid/link-token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ mode: 'brokerage' })
    });
    assert.equal(lt1.status, 200);
    assert.deepEqual(plaidCalls[0].body.products, ['investments']);

    const ex1 = await fetch(`${base}/api/plaid/exchange`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ public_token: 'pub-1', institution: 'Chase' })
    });
    assert.equal(ex1.status, 200);

    // 4. 2nd link token blocked by PLAID_MAX_ITEMS=1
    const lt2 = await fetch(`${base}/api/plaid/link-token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ mode: 'bank' })
    });
    assert.equal(lt2.status, 403);

    // 5. Immediate /api/sync blocked by 15-min cooldown
    const sync1 = await fetch(`${base}/api/sync`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(sync1.status, 429);

    // 6. DELETE /api/plaid/items/item-chase-1 calls Plaid /item/remove to stop billing!
    const del = await fetch(`${base}/api/plaid/items/item-chase-1`, { method: 'DELETE', headers: { Cookie: cookie } });
    assert.equal(del.status, 200);
    assert.equal(plaidCalls.some((c) => c.url.endsWith('/item/remove')), true);
  } finally {
    delete process.env.ALLOWED_EMAILS;
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.PLAID_SECRET;
    delete process.env.PLAID_MAX_ITEMS;
    delete process.env.PLAID_SYNC_COOLDOWN_MINUTES;
    server.close();
  }
});

test('RBAC restricts bank linking and sync endpoints to owner role while isolating member state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luma-rbac-'));
  const vault = new EncryptedVault(dir);
  process.env.PLAID_CLIENT_ID = 'test-client';
  process.env.PLAID_SECRET = 'test-secret';

  const app = createApp({ vault });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // First registered user becomes 'owner'
    const ownerRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Owner', email: 'admin@example.com', password: 'password123' })
    });
    assert.equal(ownerRes.status, 201);
    const ownerBody = await ownerRes.json();
    assert.equal(ownerBody.user.role, 'owner');

    // Second registered user gets 'member' role
    const memberRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Member', email: 'member@example.com', password: 'password123' })
    });
    assert.equal(memberRes.status, 201);
    const memberBody = await memberRes.json();
    assert.equal(memberBody.user.role, 'member');
    const memberCookie = memberRes.headers.get('set-cookie').split(';')[0];

    // Member can access their own /api/state
    const stateRes = await fetch(`${base}/api/state`, { headers: { Cookie: memberCookie } });
    assert.equal(stateRes.status, 200);

    // Member MUST be blocked by RBAC on Plaid Link & bank sync endpoints
    const plaidBlocked = await fetch(`${base}/api/plaid/link-token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({ mode: 'bank' })
    });
    assert.equal(plaidBlocked.status, 403);

    const syncBlocked = await fetch(`${base}/api/sync`, {
      method: 'POST', headers: { Cookie: memberCookie }
    });
    assert.equal(syncBlocked.status, 403);
  } finally {
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.PLAID_SECRET;
    server.close();
  }
});

test('createPlaidLinkToken falls back to primary product when optional_products is not enabled in Plaid use case', async () => {
  process.env.PLAID_CLIENT_ID = 'test-client';
  process.env.PLAID_SECRET = 'test-secret';
  const bodies = [];
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (body.optional_products?.length) {
      return {
        ok: false,
        status: 400,
        json: async () => ({
          error_type: 'INVALID_REQUEST',
          error_code: 'INVALID_PRODUCT',
          error_message: 'client is not authorized to access the following products: [investments, liabilities]. Please update your use case in Plaid Dashboard.'
        })
      };
    }
    return { ok: true, json: async () => ({ link_token: 'link-prod-fallback-ok' }) };
  };

  try {
    const res = await createPlaidLinkToken('owner-1', mockFetch, 'bank');
    assert.equal(res.link_token, 'link-prod-fallback-ok');
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0].optional_products, ['liabilities']);
    assert.equal(bodies[1].optional_products, undefined);
    assert.deepEqual(bodies[1].products, ['transactions']);
  } finally {
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.PLAID_SECRET;
  }
});

test('syncPlaidItemIntoState captures statement balance, due date, pending charges, $0 cards, and null liabilities', async () => {
  process.env.PLAID_CLIENT_ID = 'test-client';
  process.env.PLAID_SECRET = 'test-secret';
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/accounts/get')) {
      return {
        ok: true,
        json: async () => ({
          accounts: [
            { account_id: 'amex-1', name: 'Platinum Card', mask: '1008', type: 'credit', balances: { current: 842.50, limit: 25000 } },
            { account_id: 'amex-2', name: 'Gold Card', mask: '2004', type: 'credit', balances: { current: 0 } }
          ]
        })
      };
    }
    if (u.endsWith('/liabilities/get')) {
      return {
        ok: true,
        json: async () => ({
          liabilities: {
            credit: [{
              account_id: 'amex-1',
              aprs: null,
              minimum_payment_amount: 45,
              last_statement_balance: 612.30,
              last_statement_issue_date: '2026-11-28',
              next_payment_due_date: '2026-12-23'
            }],
            student: null,
            mortgage: null
          }
        })
      };
    }
    if (u.endsWith('/transactions/get')) {
      return {
        ok: true,
        json: async () => ({
          transactions: [
            { transaction_id: 't-amex-1', account_id: 'amex-1', name: 'LULULEMON', amount: 75.00, date: '2026-12-01', pending: false },
            { transaction_id: 't-amex-p', account_id: 'amex-1', name: 'RESY DINING', amount: 110.00, date: '2026-12-03', pending: true }
          ]
        })
      };
    }
    return { ok: false, status: 400, json: async () => ({ error_message: 'unsupported' }) };
  };

  try {
    const synced = await syncPlaidItemIntoState({}, { itemId: 'item-amex', accessToken: 'access-prod-amex', institution: 'American Express' }, mockFetch);
    assert.equal(synced.syncedAccounts, 2);
    assert.equal(synced.syncedTransactions, 1);
    assert.equal(synced.state.debts.length, 2);
    const plat = synced.state.debts.find((d) => d.accountId === 'amex-1');
    assert.equal(plat.balance, 842.5);
    assert.equal(plat.statementBalance, 612.3);
    assert.equal(plat.nextPaymentDueDate, '2026-12-23');
    assert.equal(plat.pendingAmount, 110);
    assert.equal(plat.creditLimit, 25000);
    assert.equal(plat.mask, '1008');
    assert.equal(plat.minPayment, 45);
    assert.equal(synced.state.transactions[0].title, 'LULULEMON');
  } finally {
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.PLAID_SECRET;
  }
});

test('syncPlaidItemIntoState detects subscriptions & bills from Plaid /transactions/recurring/get and tx cadence', async () => {
  process.env.PLAID_CLIENT_ID = 'test-client';
  process.env.PLAID_SECRET = 'test-secret';
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/accounts/get')) {
      return {
        ok: true,
        json: async () => ({
          accounts: [{ account_id: 'amex-1', name: 'Platinum Card', mask: '1008', type: 'credit', balances: { current: 500 } }]
        })
      };
    }
    if (u.endsWith('/transactions/get')) {
      return {
        ok: true,
        json: async () => ({
          transactions: [
            { transaction_id: 't1', account_id: 'amex-1', name: 'OPENAI *CHATGPT SUBSCR', amount: 20.00, date: '2026-11-05', pending: false },
            { transaction_id: 't2', account_id: 'amex-1', name: 'OPENAI *CHATGPT SUBSCR', amount: 20.00, date: '2026-12-05', pending: false }
          ]
        })
      };
    }
    if (u.endsWith('/transactions/recurring/get')) {
      return {
        ok: true,
        json: async () => ({
          outflow_streams: [
            {
              stream_id: 'str-spotify',
              account_id: 'amex-1',
              merchant_name: 'Spotify',
              frequency: 'MONTHLY',
              is_active: true,
              last_amount: { amount: 11.99 },
              last_date: '2026-11-18',
              predicted_next_date: '2026-12-18'
            },
            {
              stream_id: 'str-geico',
              account_id: 'amex-1',
              merchant_name: 'GEICO Auto Insurance',
              frequency: 'MONTHLY',
              is_active: true,
              last_amount: { amount: 148.50 },
              last_date: '2026-11-10',
              predicted_next_date: '2026-12-10'
            }
          ]
        })
      };
    }
    return { ok: false, status: 400, json: async () => ({ error_message: 'unsupported' }) };
  };

  try {
    const synced = await syncPlaidItemIntoState({}, { itemId: 'item-sub', accessToken: 'access-sub', institution: 'American Express' }, mockFetch);
    const recs = synced.state.recurring || [];
    assert.equal(recs.length, 3);
    const sp = recs.find((r) => r.name === 'Spotify');
    assert.equal(sp.kind, 'subscription');
    assert.equal(sp.amount, 11.99);
    assert.equal(sp.nextDueDate, '2026-12-18');
    const geico = recs.find((r) => r.name === 'GEICO Auto Insurance');
    assert.equal(geico.kind, 'bill');
    assert.equal(geico.category, 'Car Insurance');
    const gpt = recs.find((r) => /chatgpt/i.test(r.name));
    assert.equal(Boolean(gpt), true);
    assert.equal(gpt.amount, 20);
  } finally {
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.PLAID_SECRET;
  }
});

test('syncPlaidItemIntoState detects multi-price Apple subs, retries recurring without account_ids, and tags checking accounts', async () => {
  process.env.PLAID_CLIENT_ID = 'test-client';
  process.env.PLAID_SECRET = 'test-secret';
  let recCalls = 0;
  const mockFetch = async (url, opts) => {
    const u = String(url);
    const body = opts?.body ? JSON.parse(opts.body) : {};
    if (u.endsWith('/accounts/get')) {
      return {
        ok: true,
        json: async () => ({
          accounts: [
            { account_id: 'chk-1', name: 'Total Checking', mask: '4321', type: 'depository', subtype: 'checking', balances: { current: 5420.50 } },
            { account_id: 'cc-1', name: 'Sapphire Reserve', mask: '9012', type: 'credit', balances: { current: 800 } }
          ]
        })
      };
    }
    if (u.endsWith('/transactions/get')) {
      return {
        ok: true,
        json: async () => ({
          transactions: [
            { transaction_id: 'a1', account_id: 'cc-1', name: 'APPLE.COM/BILL', amount: 2.99, date: '2026-10-12', pending: false },
            { transaction_id: 'a2', account_id: 'cc-1', name: 'APPLE.COM/BILL', amount: 2.99, date: '2026-11-12', pending: false },
            { transaction_id: 'a3', account_id: 'cc-1', name: 'APPLE.COM/BILL', amount: 10.99, date: '2026-10-18', pending: false },
            { transaction_id: 'a4', account_id: 'cc-1', name: 'APPLE.COM/BILL', amount: 10.99, date: '2026-11-18', pending: false },
            { transaction_id: 'a5', account_id: 'cc-1', name: 'STARBUCKS #123', amount: 6.50, date: '2026-11-20', pending: false }
          ]
        })
      };
    }
    if (u.endsWith('/transactions/recurring/get')) {
      recCalls++;
      // Simulate failure when account_ids is provided; succeed on fallback without account_ids
      if (Array.isArray(body.account_ids)) {
        return { ok: false, status: 400, json: async () => ({ error_message: 'invalid account_ids' }) };
      }
      return {
        ok: true,
        json: async () => ({
          outflow_streams: [
            { stream_id: 's-nf', account_id: 'cc-1', merchant_name: 'Netflix', frequency: 'MONTHLY', is_active: true, last_amount: { amount: 15.49 }, last_date: '2026-11-15', predicted_next_date: '2026-12-15' }
          ]
        })
      };
    }
    return { ok: false, status: 400, json: async () => ({ error_message: 'unsupported' }) };
  };

  try {
    const synced = await syncPlaidItemIntoState({}, { itemId: 'item-chase', accessToken: 'access-chase', institution: 'Chase' }, mockFetch);
    assert.equal(recCalls, 2);
    assert.ok(synced.state.lastSyncedAt);
    const chk = synced.state.assets.find((a) => a.mask === '4321');
    assert.equal(chk.type, 'Checking');
    assert.equal(chk.value, 5420.5);

    const recs = synced.state.recurring || [];
    // Netflix from recurring fallback + BOTH $2.99 and $10.99 Apple.com/bill subs (Starbucks excluded)
    assert.equal(recs.some((r) => r.name === 'Netflix' && r.amount === 15.49), true);
    assert.equal(recs.some((r) => /apple/i.test(r.name) && r.amount === 2.99), true);
    assert.equal(recs.some((r) => /apple/i.test(r.name) && r.amount === 10.99), true);
    assert.equal(recs.some((r) => /starbucks/i.test(r.name)), false);
  } finally {
    delete process.env.PLAID_CLIENT_ID;
    delete process.env.PLAID_SECRET;
  }
});
