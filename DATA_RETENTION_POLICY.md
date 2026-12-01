# Pence — Data Retention and Disposal Policy

**Effective Date:** December 1, 2026  
**Last Reviewed:** December 1, 2026  
**Review Cadence:** Annual (or upon material architecture or regulatory changes)  
**Owner:** Pence Application Owner / Developer  

---

## 1. Purpose & Scope
This policy defines how **Pence** retains, protects, revokes, and permanently disposes of user account information and consumer financial data retrieved via the **Plaid API** (`Transactions`, `Investments`, and `Liabilities`) or uploaded directly by the user.

Pence is a read-only personal financial advisor web application. It does not sell, rent, broker, or share consumer financial data with third parties, and does not initiate payments or money transfers.

---

## 2. Data Classification & Retention Schedule

| Data Category | Examples | Storage & Encryption | Retention Period |
| :--- | :--- | :--- | :--- |
| **User Account Identity** | Name, email address, hashed password (`scrypt` + per-user salt) or Google subject ID | Encrypted at rest (`AES-256-GCM`) in `accounts.enc.json` | Retained while account is active; deleted upon account deletion request or data wipe |
| **Plaid Access Tokens & Item Metadata** | Plaid `access_token`, `item_id`, institution name | Encrypted at rest (`AES-256-GCM`) in isolated per-user vault (`users/<uid>.vault.enc.json`) | Retained only while the financial institution remains linked; **immediately revoked and deleted** upon bank unlink |
| **Financial Account Data (from Plaid or CSV/OFX)** | Account balances, transaction history, investment holdings, credit card/loan liabilities, user budgets & goals | Encrypted at rest (`AES-256-GCM`) in per-user vault and local browser storage | Retained while the account is active; **immediately erased** upon user-triggered data reset or account deletion |
| **Session Cookies** | HMAC-SHA256 signed `HttpOnly; Secure; SameSite=Lax` cookie (`pence_session`) | Browser cookie (no plaintext financial data) | Max 30 days or immediately cleared upon Sign Out |
| **Server Logs** | Standard HTTP / runtime error logs | Managed PaaS runtime logs (Render) | Never intentionally logs Plaid access tokens, passwords, or raw financial payloads; rotated automatically by hosting provider |

---

## 3. Data Disposal & Revocation Procedures

### A. Unlinking a Financial Institution (Immediate Revocation)
When a user removes a Plaid-connected bank or brokerage inside Pence (`DELETE /api/plaid/items/:itemId`), or re-links an existing institution:
1. Pence calls Plaid's `/item/remove` endpoint using the stored `access_token` to invalidate the token on Plaid's servers and halt further data access and billing.
2. Pence immediately deletes the `access_token` and Item record from the user's encrypted vault (`EncryptedVault.removePlaidItem`) and atomically rewrites the encrypted vault file.

### B. Full User Data Erasure
When a user selects **Backup & Reset → Clear All Data** inside Pence (or submits a deletion request):
1. All stored accounts, transactions, investment holdings, liabilities, pay profiles, goals, and credit card benefit records are immediately cleared from both the encrypted server vault and browser `localStorage`.
2. Any remaining Plaid Items are revoked via `/item/remove` before deletion.
3. Because all server-side vaults are encrypted with `AES-256-GCM`, deleting the vault file or rotating/destroying `PENCE_ENCRYPTION_KEY` renders all historical ciphertext cryptographically unrecoverable (crypto-shredding).

### C. Inactive Data & Hosting Cleanup
- Temporary `.tmp` atomic write files are immediately renamed/removed upon write completion.
- If the Pence server instance is decommissioned, all Plaid Items are revoked via `/item/remove`, persistent storage volumes are deleted in the hosting provider (Render), and encryption keys are destroyed.

---

## 4. Compliance & Policy Review
- Pence enforces data minimization (requesting only read-only financial management products needed for personal budgeting, net worth, and investment tracking).
- This policy is reviewed at least **annually** and updated whenever new data sources, storage mechanisms, or applicable privacy requirements (such as CCPA/CPRA) change.
