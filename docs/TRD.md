# Technical Requirements Document (TRD) & Architecture — FlowKase

## 1. System Topology & Tech Stack

| Component | Stack & Responsibilities | Hosting / Domain |
| :--- | :--- | :--- |
| **FlowKase App** (`app/`) | Flutter 3 / Dart (`http`, `socket_io_client`, `sqflite`, `shared_preferences`, `file_picker`, `image_picker`, `url_launcher`). Deferred library splitting on Web, bundled Inter & PlayfairDisplay fonts, WebP logo (`flowkase_logo.webp`), offline sync queue. | Android APK/AAB (`com.konceptflow.assudani`) & Cloudflare Pages (`flowkase.pages.dev`) |
| **App Backend** (`app-backend/`) | Node.js ESM + Express 5 + Socket.IO + Redis Adapter (`ioredis`) + PostgreSQL (`pg`) / MongoDB dual adapter + Puppeteer (`whatsapp-web.js`) + `pdf-parse` / Tesseract OCR + Nodemailer SMTP + Zod validation. | PM2 on VPS (`konceptapp.piyushassudani.in`) |
| **Storefront Website** (`website/`) | Next.js App Router, SEO SSR/metadata, JSON-LD schema, WebP media delivery, cart/OTP checkout/order tracking. | Vercel (`konceptprint-website-frontend.vercel.app`) |
| **Website Backend** (`website-backend/`) | Node.js ESM + Express 5 + PostgreSQL (`pg`) + Redis + Socket.IO + Razorpay / PhonePe + Shiprocket + Cloudinary WebP pipeline + PDFKit invoices. | PM2 on VPS (`konceptwebsite.piyushassudani.in`) |
| **Admin Portal** (`admin/`) | Next.js CRM/storefront administration panel. | Deployed web panel |

---

## 2. Database Design & Indexing Strategy

Both backends initialize idempotent PostgreSQL relational tables (`lib/infra/schema.sql`) and matching MongoDB indexes (`mongoAdapter.js`):

- **RBAC Normalization (`app-backend` & `website-backend`):**
  - `roles (id, name, description, is_system)`
  - `permissions (id, key, description, module)`
  - `role_permissions (role_id REFERENCES roles, permission_id REFERENCES permissions, PRIMARY KEY (role_id, permission_id))`
  - `users` (`idx_users_email` unique lower-case, `idx_users_login_id` partial unique) & `admins` (`idx_admins_email` unique)
- **Transactional & Operational Tables:**
  - `categories`, `products` (`idx_products_category`, `idx_products_featured`, unique `slug`)
  - `orders` (`idx_orders_number`, `idx_orders_idem` partial unique, `idx_orders_user_created`, `idx_orders_status_created`)
  - `payments` (`idx_payments_order`, `idx_payments_txn`)
  - `stock_moves` (`idx_stock_moves_product`)
  - `idempotency_keys` (`idx_idempotency_expires`)
  - `error_logs` (`idx_error_logs_created`), `audit_logs` (`idx_audit_logs_created`)
  - `collections` (`idx_collections_name_created`, partial `slug` & `status` indexes)
- **Connection Pooling & Timeout Budgets:**
  - PostgreSQL `Pool({ max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 })` (`PG_POOL_MAX`).
  - MongoDB `MongoClient({ maxPoolSize: 12, minPoolSize: 1, serverSelectionTimeoutMS: 8000, socketTimeoutMS: 20000 })`.
  - Cursor/Keyset pagination (`cursorPaginate`) used to avoid deep `OFFSET` scans.

---

## 3. Scalability, Caching & Concurrency Guarantees

1. **Multi-Layer Read Caching & Stampede Protection (`lib/infra/redisClient.js`):**
   - `getOrLoadWithStampedeGuard(key, ttlSec, loader)` collapses N concurrent misses (`150–200+`) via in-process promise coalescing + distributed Redis `SET ... PX NX` mutex lock so only **1 DB read** runs per cache expiry.
   - Public catalog reads (`/api/settings`, `/api/categories`, `/api/products`) use stampede-guarded Redis caching (with automatic local LRU fallback if Redis is down) and auto-invalidate via `cacheDelPrefix('api:')` on mutations.
   - Multi-instance state synchronization via Redis pub/sub (`SYNC_CHANNEL`) + `@socket.io/redis-adapter`.

2. **Row-Level Locks & Concurrency Storm Prevention:**
   - Checkout (`POST /api/orders`) and bill/dispatch stock deductions execute `withTransaction(client => atomicStockDelta(...))` with PostgreSQL `SELECT ... FOR UPDATE` row locking (or MongoDB conditional `$gte` atomic update), preventing negative stock or overselling.
   - PO receiving uses `atomicPoTransition` with `FOR UPDATE` locking to stop concurrent double-taps from double-crediting stock.
   - **Serialized Invoice Numbering (`runWithSerializedLock`):** Sequential GST (`GST-xxxx`), Without-GST (`BILL-xxxx`), and App Order invoice creation serialize through an in-process async queue + Redis mutex lock (`acquireLock('serial:invoice-seq')`), guaranteeing zero duplicate bill numbers across parallel requests.
   - **Idempotency Keys:** `Idempotency-Key` headers persist SHA-256 request hashes & status responses in `idempotency_keys`, replaying the exact created order safely on retries.

3. **Resilience, Exponential Backoff, Circuit Breakers & Queues:**
   - Outbound third-party calls (`smtp` mailer, payment gateways, Shiprocket, Cloudinary) run inside `runWithResilience` with explicit timeouts, exponential backoff + random jitter, and trip-open circuit breakers (`failureThreshold`, `resetMs`).
   - Persistent Redis Sorted-Set (`ZSET`) job queue (`enqueueJob`) with exponential retry backoff and Dead-Letter Queue (`DLQ_KEY`).

4. **Stateless Auth & Security Controls:**
   - Stateless JWT authentication (`Authorization: Bearer <token>`) with unique `jti` support and Redis-backed token revocation (`revokeTokenId`, `isTokenRevoked`).
   - 2FA email OTP (`10 min` expiry) & password hashing via `bcryptjs` (`10` rounds).
   - Security middleware (`lib/infra/security.js`): Helmet headers, deep request sanitization (`deepSanitize`), Zod schema validation, tiered Redis rate limiters + automatic IP temporary banning, and CORS allowlist validation.
   - Zero secrets in git: `.env`, `*.jks`, `key.properties`, `backups/`, `uploads/` strictly excluded in `.gitignore`. Seed scripts read admin credentials from env vars (`NODE_ENV === 'test'` fixtures only).

5. **Observability, Backups & Graceful Shutdown:**
   - `requestObservabilityMiddleware()` attaches/echoes `X-Request-Id` via `AsyncLocalStorage` and records route P50/P95/P99 latency (`GET /api/workspace/observability`).
   - `errorTracker` logs 5xx errors without exposing stack traces in production.
   - Automatic gzipped JSON snapshots (`runJsonBackup`) every 6 hours (retained up to 14 snapshots) + on-demand `POST /api/workspace/backup`.
   - `SIGINT` / `SIGTERM` handlers close keep-alive HTTP connections, DB pools, and Redis cleanly.

---

## 4. Flutter App Engineering Rules

- **Offline-First Persistence (`offline_sync.dart`):** SQLite `kv_cache` & `sync_queue` on mobile (`Android`/`iOS`), with `300 KB` `localStorage` guard on Web (`kIsWeb`).
- **Cross-Platform Web + Mobile Compatibility:**
  - `openLink()` uses `LaunchMode.platformDefault` (`_blank`) on Web and `LaunchMode.externalApplication` on Mobile, with automatic clipboard fallback.
  - `_WebFriendlyScrollBehavior` enables touch, mouse, trackpad, and stylus drag/scroll.
  - Responsive `Shell` with collapsible desktop sidebar (`AnimatedContainer` + `OverflowBox`), adaptive 2-column layouts on `ProductScreen` (`>= 880px`) and `MockupCanvasEditorScreen` (`>= 900px`), and `WebWidthClamp` containers + `640px` max-width bottom sheets.
  - Bundled `Inter` and `PlayfairDisplay` `.ttf` fonts + compressed `.webp` logo (`flowkase_logo.webp`, `4.2 KB`).
