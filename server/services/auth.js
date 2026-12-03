import crypto from 'node:crypto';
import { buildOtpAuthUri, generateTotpSecret, verifyTotpCode } from './totp.js';

/**
 * Multi-user authentication, RBAC, and TOTP MFA service supporting:
 * 1. Email + Password (scrypt salted hashing + HMAC-SHA256 signed HttpOnly session cookies)
 * 2. Google Sign-In (verifies Google Identity Services ID token against GOOGLE_CLIENT_ID)
 * 3. Role-Based Access Control (owner vs. member) + ALLOWED_EMAILS allowlist
 * 4. RFC 6238 TOTP Authenticator App MFA (required before Plaid Link)
 */

const COOKIE_NAME = 'pence_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MFA_PENDING_TTL_MS = 10 * 60 * 1000; // 10 minutes for pending 2FA challenge

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, expectedHex] = String(stored || '').split(':');
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function resolveUserRole(email, existingUsersCount) {
  const norm = String(email || '').trim().toLowerCase();
  const explicitOwners = String(process.env.OWNER_EMAILS || process.env.ALLOWED_EMAILS || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (explicitOwners.length > 0) {
    return explicitOwners.includes(norm) ? 'owner' : 'member';
  }
  return existingUsersCount === 0 ? 'owner' : 'member';
}

export function publicUserView(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    provider: user.provider || 'email',
    picture: user.picture || '',
    role: user.role || 'owner',
    mfaEnabled: Boolean(user.mfaEnabled && user.mfaSecret)
  };
}

export function createSessionToken(user, secret, { mfaVerified = !user.mfaEnabled } = {}) {
  const ttl = mfaVerified ? SESSION_TTL_MS : MFA_PENDING_TTL_MS;
  const payload = {
    uid: user.id,
    email: user.email,
    name: user.name,
    provider: user.provider || 'email',
    picture: user.picture || '',
    role: user.role || 'owner',
    mfaEnabled: Boolean(user.mfaEnabled),
    mfaVerified: Boolean(mfaVerified),
    exp: Date.now() + ttl
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifySessionToken(token, secret) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig || '');
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  const out = {};
  String(cookieHeader || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  });
  return out;
}

export function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`
  );
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

export function getSessionFromReq(req, vault) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[COOKIE_NAME];
  return verifySessionToken(token, vault.getSigningSecret());
}

export function isEmailAllowed(email) {
  const raw = (process.env.ALLOWED_EMAILS || '').trim();
  if (!raw) return true;
  const allowed = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) return true;
  return allowed.includes(String(email || '').trim().toLowerCase());
}

function assertEmailAllowed(email) {
  if (!isEmailAllowed(email)) {
    throw new Error('This private Pence instance is restricted to approved email addresses.');
  }
}

export function registerEmailUser(vault, { email, password, name }) {
  const normEmail = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail)) {
    throw new Error('Please enter a valid email address.');
  }
  assertEmailAllowed(normEmail);
  if (String(password || '').length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }
  const db = vault.readAccounts();
  if (db.users.some((u) => u.email === normEmail)) {
    throw new Error('An account with this email already exists. Try signing in.');
  }
  const user = {
    id: `usr_${crypto.randomBytes(8).toString('hex')}`,
    email: normEmail,
    name: String(name || '').trim() || normEmail.split('@')[0],
    provider: 'email',
    role: resolveUserRole(normEmail, db.users.length),
    mfaEnabled: false,
    mfaSecret: '',
    passwordHash: hashPassword(password),
    createdAt: new Date().toISOString()
  };
  db.users.push(user);
  vault.writeAccounts(db);
  return publicUserView(user);
}

export function loginEmailUser(vault, { email, password }) {
  const normEmail = String(email || '').trim().toLowerCase();
  assertEmailAllowed(normEmail);
  const db = vault.readAccounts();
  const user = db.users.find((u) => u.email === normEmail);
  if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
    throw new Error('Invalid email or password.');
  }
  if (!user.role) {
    user.role = resolveUserRole(normEmail, 0);
    vault.writeAccounts(db);
  }
  return publicUserView(user);
}

export async function verifyGoogleCredential(vault, credential, fetchImpl = fetch) {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  if (!clientId) {
    throw new Error('Google Sign-In is not configured on this server yet. Add GOOGLE_CLIENT_ID to .env.');
  }
  if (!credential) {
    throw new Error('Missing Google ID token credential.');
  }
  const res = await fetchImpl(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
  if (!res.ok) {
    throw new Error('Google token verification failed.');
  }
  const info = await res.json();
  if (info.aud !== clientId) {
    throw new Error('Google token audience does not match GOOGLE_CLIENT_ID.');
  }
  if (String(info.email_verified) !== 'true' || !info.email) {
    throw new Error('Google account email is not verified.');
  }

  const normEmail = info.email.toLowerCase();
  assertEmailAllowed(normEmail);
  const db = vault.readAccounts();
  let user = db.users.find((u) => u.email === normEmail);
  if (!user) {
    user = {
      id: `usr_${crypto.randomBytes(8).toString('hex')}`,
      email: normEmail,
      name: info.name || normEmail.split('@')[0],
      picture: info.picture || '',
      provider: 'google',
      role: resolveUserRole(normEmail, db.users.length),
      mfaEnabled: false,
      mfaSecret: '',
      createdAt: new Date().toISOString()
    };
    db.users.push(user);
    vault.writeAccounts(db);
  } else if (!user.role) {
    user.role = resolveUserRole(normEmail, 0);
    vault.writeAccounts(db);
  }
  return publicUserView(user);
}

export function startMfaSetup(vault, userId) {
  const db = vault.readAccounts();
  const user = db.users.find((u) => u.id === userId);
  if (!user) throw new Error('Account not found.');
  const secret = generateTotpSecret();
  user.mfaPendingSecret = secret;
  vault.writeAccounts(db);
  return {
    secret,
    otpauthUri: buildOtpAuthUri({ secret, email: user.email, issuer: 'Pence' })
  };
}

export function confirmMfaSetup(vault, userId, code) {
  const db = vault.readAccounts();
  const user = db.users.find((u) => u.id === userId);
  if (!user || !user.mfaPendingSecret) {
    throw new Error('No pending MFA setup found. Start MFA setup first.');
  }
  if (!verifyTotpCode(user.mfaPendingSecret, code)) {
    throw new Error('Invalid 6-digit authenticator code. Please try again.');
  }
  user.mfaSecret = user.mfaPendingSecret;
  user.mfaEnabled = true;
  delete user.mfaPendingSecret;
  vault.writeAccounts(db);
  return publicUserView(user);
}

export function verifyUserMfaLogin(vault, userId, code) {
  const db = vault.readAccounts();
  const user = db.users.find((u) => u.id === userId);
  if (!user || !user.mfaEnabled || !user.mfaSecret) {
    throw new Error('MFA is not enabled on this account.');
  }
  if (!verifyTotpCode(user.mfaSecret, code)) {
    throw new Error('Invalid 6-digit authenticator code.');
  }
  return publicUserView(user);
}

export function disableUserMfa(vault, userId, code) {
  const db = vault.readAccounts();
  const user = db.users.find((u) => u.id === userId);
  if (!user || !user.mfaEnabled || !user.mfaSecret) {
    throw new Error('MFA is not currently enabled.');
  }
  if (!verifyTotpCode(user.mfaSecret, code)) {
    throw new Error('Enter your current 6-digit authenticator code to disable MFA.');
  }
  user.mfaEnabled = false;
  user.mfaSecret = '';
  delete user.mfaPendingSecret;
  vault.writeAccounts(db);
  return publicUserView(user);
}
