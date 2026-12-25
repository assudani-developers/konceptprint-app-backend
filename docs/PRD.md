# Product Requirements Document (PRD) — FlowKase & Koncept Print Ecosystem

**Brand / Studio App:** FlowKase (`com.konceptflow.assudani`)  
**Public Storefront:** Koncept Print  
**Platforms:** Flutter (Android, iOS, Mobile & Desktop Web) · Next.js (Storefront & Admin) · Node.js / Express Backends

---

## 1. Product Vision & Goals

Unify custom-printing B2B workflows, corporate gifting client proposal boards, dual GST / Without-GST inventory & billing, WhatsApp Web AI assistance, and retail/corporate e-commerce into one offline-resilient, real-time system that keeps cloud database costs minimal while guaranteeing zero data loss or overselling under heavy concurrent traffic.

---

## 2. User Personas & RBAC Roles

| Role | Access Scope |
| :--- | :--- |
| **Owner** | Full workspace access including team/RBAC management, billing, tax settings, staff deletion, backups, and observability. |
| **Manager** | Operations, storefront/CMS, catalogue, orders, quotes, reports, suppliers, and CRM; restricted from deleting users or modifying staff owner privileges. |
| **Sales** | CRM leads, follow-ups, client proposal boards (FlowKases), quotes, order tracking, and WhatsApp Web Assistant; supplier buying costs hidden. |
| **Production** | Logo mockup studio/approvals, printing stages, purchase orders, job work, and stock movements. |
| **Dispatch** | Packing readiness, multi-part shipments, vehicle/LR/e-way bill details, and sample loan returns. |
| **Viewer** | Read-only visibility across dashboards, stock ledger, and billing analytics. |
| **Customer / Reseller / Business** | Product catalogue, live pricing tiers, logo mockup canvas preview, cart/checkout, GST invoices, and order tracking. |

---

## 3. Core Functional Modules

### 3.1 Workspace & Proposal Boards (FlowKases)
- Curate category/product selections into shareable client links (`/showcase/:slug`, `/board/:slug`) with Open Graph rich link previews.
- Clients shortlist items, pick variants/quantities, preview uploaded logos directly on product canvases, request changes, or approve quotes.
- Approved boards automatically create Customer records and transition into Confirmed Orders.

### 3.2 Dual Inventory & Dual Billing Series (With-GST vs Without-GST)
- Every stocked product maintains independent `gstStock` and `nonGstStock` pools (`total stock = gstStock + nonGstStock`).
- **Billing Modes:**
  - **With GST Tax Invoice (`gst`):** Configurable prefix & next sequence (`GST-`), intra-state CGST+SGST vs inter-state IGST calculation, HSN summary, amount in words. Deducts stock exclusively from `gstStock` atomically.
  - **Without GST Bill (`non_gst`):** Configurable independent prefix & next sequence (`BILL-`), zero GST tax calculation. Deducts stock exclusively from `nonGstStock` atomically.
  - **Proforma Quote (`proforma`):** Non-stock-deducting estimate convertible to tax bill.
- Cancelling a bill automatically returns quantities to its matching `gstStock` or `nonGstStock` pool.

### 3.3 WhatsApp Web Assistant & CRM (`whatsapp-web.js` Puppeteer)
- Links studio WhatsApp directly via QR scan (no Meta Business API bulk fees required).
- Supports natural-language assistant commands (e.g., generating personalized category links for a client and dispatching directly), auto-replies, keyword triggers, and a live Web Activity feed synchronized via Socket.IO.

### 3.4 Product Sheet Editor, CSV Import & Free OCR Catalogue Parser
- Excel-like bulk Sheet View (`productsSheet`) for editing prices, GST%, MOQ, SKUs, and GST/Non-GST stock.
- CSV batch import (`parseProductsCsv`) and free on-server PDF/Image OCR catalogue importer (`pdf-parse` + Tesseract CLI / `tesseract.js`) without paid AI APIs.

### 3.5 Interactive Logo Mockup Studio
- Works across touchscreens (pinch/rotate/drag) and desktop mice/trackpads (drag + precision sliders for size, rotation, opacity, surface blend mode: Normal, Laser/Deboss, Light/Foil).
- Exports composite artwork PNGs to backend/Cloudinary and links them to quotes or orders.

### 3.6 Offline-First Mobile & Responsive Cross-Platform UX
- Offline mutations queue locally in SQLite on Android/iOS (and bounded `localStorage` on Web) and flush idempotently on reconnect.
- Collapsible sidebar on desktop Web, drawer navigation on phones, two-column adaptive product & mockup studio screens on wide displays, and accessible show/hide eye toggles on every password field.

### 3.7 Play Store & Legal Compliance (DPDP Act 2023 / IT Rules)
- Hosted HTML & API legal endpoints: `/privacy-policy`, `/terms-and-conditions`, `/refund-cancellation-policy`, `/shipping-policy`, `/data-safety`, `/account-deletion`, `/grievance-redressal`.
- Self-service authenticated account deletion and anonymized DPDP export/removal flow.
