# Pence — Information Security & Access Control Policy (ISP)

**Effective Date:** December 2, 2026  
**Last Reviewed:** December 2, 2026  
**Review Cadence:** Semi-Annual / Annual  
**Security Contact / Owner:** Pence Application Owner / Solo Developer  

---

## 1. Purpose & Governance
This Information Security Policy (ISP) defines the security controls, access management rules, vulnerability patching SLAs, and end-of-life (EOL) software practices enforced for **Pence**, a read-only personal financial advisor web application integrating with the Plaid API (`Transactions`, `Investments`, and `Liabilities`).

Pence is operated as a single-owner personal application with **zero employees and zero external contractors**. All controls below are implemented operationally and reviewed at least every 6 months.

---

## 2. Access Control Policy & Role-Based Access Control (RBAC)
1. **Least Privilege & Single-Owner Boundary:** Only the application owner holds administrative credentials for hosting (Render), source control (GitHub), OAuth configuration (Google Cloud), and Plaid Dashboard.
2. **Application-Level RBAC:**
   - Every authenticated user is assigned an explicit role (`owner` or `member`) in `server/services/auth.js`.
   - Sensitive bank-integration routes (`POST /api/plaid/link-token`, `POST /api/plaid/exchange`, `DELETE /api/plaid/items/:itemId`, `POST /api/sync`) enforce `requireAuth` + `requireOwner` + `requireMfaForPlaid`.
   - Public sign-ups are disabled on production instances via the `ALLOWED_EMAILS` environment allowlist.
3. **Zero-Trust Per-Request Verification:**
   - Every protected `/api/*` endpoint independently verifies the HMAC-SHA256 signed `HttpOnly; Secure; SameSite=Lax` session cookie, session expiration, MFA verification claim (`mfaVerified`), and role on every request—with zero implicit trust of internal networks or client state.
4. **Access Revocation & De-Provisioning:**
   - Pence currently has zero employees or contractors. If another person were ever granted temporary access, revoking their email from `ALLOWED_EMAILS`, removing them from GitHub/Render, and rotating `PENCE_ENCRYPTION_KEY` immediately terminates all active sessions and access.

---

## 3. Multi-Factor Authentication (MFA) Standard
1. **Consumer MFA (App-Level TOTP & Google OAuth):**
   - Pence implements **RFC 6238 TOTP Authenticator App MFA** (`server/services/totp.js`, compatible with Apple Passwords, Google Authenticator, and 1Password), available to users in their Account settings.
   - When a user enables MFA on their account, every subsequent sign-in requires both primary authentication (Google OAuth or `scrypt` password) and a valid 6-digit TOTP code before any financial data is returned.
   - Strict pre-Plaid MFA enforcement (`requireMfaForPlaid`) is built into `POST /api/plaid/link-token` and `POST /api/plaid/exchange` and can be toggled via `PLAID_REQUIRE_MFA=true`.
2. **Internal / Administrative MFA:**
   - All critical infrastructure accounts storing or processing consumer data (Render, GitHub, Google Cloud, and Plaid Dashboard) require strong MFA (Passkeys / biometrics or TOTP authenticator).

---

## 4. Network & Data Encryption Standard
- **In Transit:** All browser-to-server and server-to-Plaid/Google communications require HTTPS with TLS 1.2 or TLS 1.3.
- **At Rest:** All Plaid `access_token` values, user credentials (`scrypt` salted hashes), MFA secrets, and financial state are encrypted at rest with **AES-256-GCM** (`server/services/vault.js`) using an environment-managed 256-bit key (`PENCE_ENCRYPTION_KEY`). Secrets are never committed to source control.

---

## 5. Vulnerability Management, Patching SLA & End-of-Life (EOL) Software
1. **Automated Scanning:**
   - GitHub **Dependabot** (`.github/dependabot.yml`) runs weekly automated vulnerability and dependency scans across `npm` packages and Docker base images.
   - `npm run security:check` audits production dependencies (`npm audit --omit=dev`) and verifies the Node.js runtime is on an active LTS release.
2. **Patching SLA:**
   - **Critical / High vulnerabilities:** Patched and redeployed within **7 days** (target: 48 hours).
   - **Medium vulnerabilities:** Patched within **30 days**.
   - **Low vulnerabilities:** Patched during the next scheduled maintenance cycle (within **90 days**).
3. **End-of-Life (EOL) Software Monitoring:**
   - Production runs on Render's managed container runtime pinned to **Node.js 22 Active LTS** (`package.json` `engines.node >= 20.0.0`, Docker `node:22-alpine`).
   - Runtime and dependency lifecycles are reviewed quarterly; Node.js versions are upgraded at least **90 days prior** to upstream LTS End-of-Life.
   - The owner's development device maintains automatic OS and browser security updates.

---

## 6. Periodic Access Review & Audit Log
Access across Render, GitHub, Google Cloud, Plaid Dashboard, and `ALLOWED_EMAILS` is audited every 6 months.

| Review Date | Reviewer | Systems Audited | Findings & Actions |
| :--- | :--- | :--- | :--- |
| 2026-12-02 | Owner / Developer | GitHub, Render, Google Cloud, Plaid, `ALLOWED_EMAILS` | Confirmed sole-owner access only, zero exposed secrets in Git history, AES-256-GCM active, TOTP MFA & RBAC enforced, Dependabot enabled. |
