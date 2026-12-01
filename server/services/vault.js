import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Multi-user AES-256-GCM encrypted vault for Pence financial state,
 * bank/brokerage access tokens, and user accounts.
 */
export class EncryptedVault {
  constructor(dataDir = process.env.PENCE_DATA_DIR || process.env.LUMA_DATA_DIR || path.resolve(process.cwd(), 'data')) {
    this.dataDir = dataDir;
    this.usersDir = path.join(this.dataDir, 'users');
    this.keyFile = path.join(this.dataDir, '.vault.key');
    this.accountsFile = path.join(this.dataDir, 'accounts.enc.json');
    fs.mkdirSync(this.usersDir, { recursive: true });
    this.key = this.#resolveKey();
  }

  #resolveKey() {
    const envKey = (process.env.PENCE_ENCRYPTION_KEY || process.env.LUMA_ENCRYPTION_KEY || '').trim();
    if (envKey) {
      if (/^[0-9a-fA-F]{64}$/.test(envKey)) return Buffer.from(envKey, 'hex');
      return crypto.createHash('sha256').update(envKey).digest();
    }
    if (fs.existsSync(this.keyFile)) {
      return Buffer.from(fs.readFileSync(this.keyFile, 'utf8').trim(), 'hex');
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFile, generated.toString('hex'), { mode: 0o600 });
    return generated;
  }

  getSigningSecret() {
    return this.key;
  }

  #safeUserId(userId = 'default') {
    return String(userId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
  }

  #userVaultPath(userId = 'default') {
    return path.join(this.usersDir, `${this.#safeUserId(userId)}.vault.enc.json`);
  }

  #encrypt(obj) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return { v: 1, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64'), data: ciphertext.toString('base64') };
  }

  #decrypt(payload) {
    const iv = Buffer.from(payload.iv, 'base64');
    const tag = Buffer.from(payload.tag, 'base64');
    const ciphertext = Buffer.from(payload.data, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
  }

  #readEncryptedFile(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    return this.#decrypt(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  }

  #writeEncryptedFile(filePath, data) {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.#encrypt(data), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  // User account registry
  readAccounts() {
    return this.#readEncryptedFile(this.accountsFile, { users: [] });
  }

  writeAccounts(accountsData) {
    this.#writeEncryptedFile(this.accountsFile, accountsData);
  }

  // Per-user financial state & bank secrets
  readAll(userId = 'default') {
    const file = this.#userVaultPath(userId);
    const dec = this.#readEncryptedFile(file, null);
    if (!dec) {
      return { state: null, secrets: { simplefinAccessUrls: [], plaidItems: [] } };
    }
    return {
      state: dec.state || null,
      secrets: {
        simplefinAccessUrls: dec.secrets?.simplefinAccessUrls || [],
        plaidItems: dec.secrets?.plaidItems || []
      }
    };
  }

  writeAll(vaultData, userId = 'default') {
    this.#writeEncryptedFile(this.#userVaultPath(userId), vaultData);
  }

  getState(userId = 'default') {
    return this.readAll(userId).state;
  }

  saveState(state, userId = 'default') {
    const cur = this.readAll(userId);
    cur.state = state;
    this.writeAll(cur, userId);
  }

  addSimpleFINAccessUrl(accessUrl, label = 'SimpleFIN Bridge', userId = 'default') {
    const cur = this.readAll(userId);
    if (!cur.secrets.simplefinAccessUrls.some((x) => x.accessUrl === accessUrl)) {
      cur.secrets.simplefinAccessUrls.push({
        id: `sf-${Date.now().toString(36)}`,
        label,
        accessUrl,
        addedAt: new Date().toISOString()
      });
      this.writeAll(cur, userId);
    }
  }

  addPlaidItem({ itemId, accessToken, institution }, userId = 'default') {
    const cur = this.readAll(userId);
    const existing = cur.secrets.plaidItems.find((x) => x.itemId === itemId);
    if (existing) {
      existing.accessToken = accessToken;
      existing.institution = institution;
    } else {
      cur.secrets.plaidItems.push({ itemId, accessToken, institution, addedAt: new Date().toISOString() });
    }
    this.writeAll(cur, userId);
  }

  removePlaidItem(itemId, userId = 'default') {
    const cur = this.readAll(userId);
    const removed = cur.secrets.plaidItems.find((x) => x.itemId === itemId) || null;
    cur.secrets.plaidItems = cur.secrets.plaidItems.filter((x) => x.itemId !== itemId);
    this.writeAll(cur, userId);
    return removed;
  }

  getSecrets(userId = 'default') {
    return this.readAll(userId).secrets;
  }
}
