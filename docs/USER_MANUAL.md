# FlowKase Workspace & Storefront User Manual

## 1. Signing In (Android & Web Browser)
1. Open the **FlowKase** Android app or visit `flowkase.pages.dev`.
2. Enter your **Login ID or Email** and **Password** (tap the eye icon to verify your typing).
3. If Two-Factor Authentication (2FA) is enabled, check your inbox for the 6-digit verification code and enter it within 10 minutes.
4. **Forgot Password:** Tap *Forgot password* to receive an email OTP and set a new password immediately.
5. **Changing Your Own Credentials:** Open **Account** (bottom left user bar in sidebar) -> **Edit Login ID & Password** to update your name, Login ID, email, or password (requires current password).

---

## 2. Navigation & Desktop / Mobile Controls
- **Desktop Web:** Use the left sidebar to switch sections. Click the collapse icon (`Close sidebar`) beside the FlowKase logo to hide the sidebar for full-screen work, and click the top-left menu icon (`Open sidebar`) to reopen it.
- **Mobile Phone:** Tap the top-left menu button to open the drawer; tapping any section closes it automatically.
- **Offline Queue:** Offline-queued updates stay saved locally and automatically sync once connectivity returns.

---

## 3. Daily Business Operations

### A. Leads & Follow-Ups
- Add manual leads or import `.xlsx` / `.csv` sheets under **Leads -> Import leads**.
- Track calls, pipeline stages (`New`, `Qualified`, `Quoted`, `Negotiation`, `Won`, `Lost`), and daily callback reminders under **My follow-ups** (List, Calendar, or Everyone view).

### B. Client Proposal Boards (FlowKases)
1. Open **Customers & FlowKases -> All client boards -> New FlowKase** (or convert a qualified Lead).
2. Add products and share the generated link via WhatsApp (`Copy` or `Open in WhatsApp`).
3. Upload or position client logos interactively in **Mockup studio** (drag/resize/rotate + Laser, UV, Foil, or Normal blend modes).
4. Once the client approves items/mockups on the board, convert straight into billing & production.

### C. Dual Inventory & GST / Without-GST Billing
1. **Adding Stock:** Open **Stock -> Stock levels** or **Products -> Adjust stock** and select either **With GST (`gstStock`)** or **Without GST (`nonGstStock`)**.
2. **Bill Series Settings:** Go to **Settings -> Invoices & channels** to configure separate prefixes and starting serial numbers for With-GST bills (e.g. `GST-`) and Without-GST bills (e.g. `BILL-`).
3. **Generating Bills:** Under **Payments & invoices**, choose **With GST bill** (calculates GST & deducts `gstStock`), **Without GST bill** (0% tax & deducts `nonGstStock`), or **Proforma quote** (no stock deduction).
4. **Printable Links & CSV Exports:** Tap a bill to generate a signed client invoice link (`/invoice/:id?t=...`) or export CSV reports for Tally/Zoho.

### D. WhatsApp Web Assistant
1. Open **WhatsApp assistant -> QR Link & Status** and tap **Connect WhatsApp Web**, then scan the QR code from **WhatsApp -> Linked Devices** on your phone.
2. Open **Assistant Chat** to type natural commands (e.g. create a category link for a client name/number and send directly).
3. Monitor every outbound link & reply under **Web Activity**, and customize greetings/keywords in **Auto-Replies**.

### E. Catalogue Sheet & PDF/Image OCR Import
- **Sheet view:** Bulk edit selling rates, MOQ slabs, and GST/Non-GST stock like a spreadsheet.
- **CSV / PDF import:** Upload a `.csv` sheet or any supplier **PDF or photo**. What is read becomes drafts you can correct. For the rest, tap **Mark on a page**, draw a box around the product and type its price. Without a price it is saved as a draft that clients cannot see.
- **Videos:** Up to 2 per product, 60 seconds and 200 MB each. They are made small on the server and also play on the product's link.
- **DTF price by size:** In the product form choose **By size (DTF)** and enter the rate per inch. The client types width and height; cart, order, quote and bill use the same price.
- **See as customer:** On every product card. It only shows the product, separate from Edit.

### F. Backups & Privacy Compliance
- Automated gzipped database backups run every 6 hours, and Owners can trigger instant snapshots under Workspace Backup.
- Staff cannot view supplier buying prices unless their role (`Owner`, `Manager`, `Production`) includes cost permissions.
