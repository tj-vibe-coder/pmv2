# pmv2 — Data Model Reference

Covers Firestore collections, TypeScript interfaces, LocalStorage keys, and entity relationships.

---

## 1. Entity Relationship Overview

```
users ──┐                     (cash_advances.user_id → users.id)
         ├── owns → cash_advances
         ├── owns → liquidations
         └── creates → payrollRuns

clients ──┐                   (projects.client_id → clients.id)
          └── referenced_by → projects

projects ──┬── has → project_attachments      (project_attachments.project_id → projects.id)
           ├── can_be_linked_to → cash_advances (optional)
           └── referenceable → estimates/BOM

suppliers ──┐                  (supplier_products.supplier_id → suppliers.id)
            └── has → supplier_products

payrollRuns ─┐
             ├── has → dtrEntries (subcollection)
             └── has → payslips   (subcollection, 1 per employee)

employees ── standalone collection, linked to payrollRuns via employeeId in payslips
phHolidays ── standalone collection
```

---

## 2. Firestore Collections

### 2.1 `users`

**Document ID:** Auto-generated (`abc123`)

| Field | Type | Required | Notes |
|---|---|---|---|
| `username` | string | Yes | Unique, login identifier |
| `email` | string | Yes | |
| `password_hash` | string | Yes | base64 of plaintext — **not secure**, legacy |
| `role` | string | Yes | `"superadmin"` \| `"admin"` \| `"user"` \| `"viewer"` |
| `approved` | number | Yes | `0` = pending, `1` = approved |
| `full_name` | string\|null | No | |
| `designation` | string\|null | No | |
| `project_monitoring` | boolean | No | Staff (`user`/`viewer`) only: may open Project Monitoring (`/dashboard`, `/projects/:id`). Set in User Management; admins always can. |
| `created_at` | number | Yes | Unix seconds |
| `updated_at` | number | Yes | Unix seconds |

**Password storage** (`server/passwords.js`): `password_hash` is `scrypt$<N>$<r>$<p>$<salt>$<hash>`
for every password set or changed since 2026-10-26. Older records hold a legacy reversible
encoding; login still accepts it and rewrites the record as scrypt on that user's next
successful sign-in, so no reset is needed. Never read or compare `password_hash` directly —
go through `verifyPassword()` / `hashPassword()`.

**No startup seed.** The former `createDefaultUsers()` was removed on 2026-10-26. Accounts
come only from `POST /api/auth/register` (self-service, `user`/`viewer`, unapproved) or the
superadmin's User Management screen. A fresh database therefore has no login at all: create the
first superadmin directly in Firestore (`role: 'superadmin'`, `approved: 1`, `password_hash`
from `hashPassword()`), or temporarily register and promote via a one-off admin script.

**Login attempt limits** (`server/loginThrottle.js`, collection `login_throttle`): 5 failed
logins per account or 30 per client address in 15 minutes lock for 15 minutes; register and
forgot-password allow 5 per address per hour. Locked attempts get `429 { success: false, error }`.
A browser that has signed in to an account before sends a `device_token` and gets its own
budget (`login_devices`, doc id = SHA-256 of the token: `{ username, user_id, created_at }`), so
wrong guesses made elsewhere don't lock out the owner's own devices. The token is not a credential.

**Bookkeeping collections added 2026-12-17** (written only by the server):
- `onedrive_uploads/{itemId}`: `{ by, at }` — who uploaded a OneDrive file through the app. The
  drive itself only knows "the app", so this decides who may replace, rename, move or delete it.
- `liquidation_submit_claims/{userId}_{hash}`: a short-lived claim that stops the same new
  liquidation being submitted twice at once.

### 2.2 `projects`

**Document ID:** Auto-generated

60+ fields covering financial tracking, scheduling, and progress monitoring.

**Identifier fields:**
| Field | Type | Example |
|---|---|---|
| `item_no` | number | `1` |
| `year` | number | `2026` |
| `project_no` | string (may not exist in all docs) | `"P-2026-001"` |
| `ovp_number` | string | `"OVP-2026-001"` |
| `po_number` | string | `"PO-2026-001"` |
| `qtn_no` | string | `"QTN-001"` |
| `project_name` | string | `"CLARKTEL PAMPANGA"` |

**Client/party fields:**
| Field | Type | Notes |
|---|---|---|
| `account_name` | string | Resolved from `clients` if `client_id` set |
| `client_id` | number\|null | Foreign key to `clients` document ID |
| `client_status` | string | |
| `client_approver` | string | Auto-built: `"contact_person – designation"` |
| `project_director` | string | |
| `am` | string | Account manager |

**Financial fields:**
| Field | Type | Notes |
|---|---|---|
| `contract_amount` | number | Original contract value |
| `updated_contract_amount` | number | Current contract value (used for KPIs) |
| `down_payment_percent` | number | |
| `retention_percent` | number | |
| `contract_billed` | number | Gross billed |
| `contract_billed_gross_percent` | number | |
| `amount_contract_billed_net` | number | Net billed amount |
| `contract_billed_net_percent` | number | |
| `total_contract_balance` | number | |
| `updated_contract_balance_net` | number | Outstanding balance |
| `updated_contract_balance_net_percent` | number | |
| `for_retention_billing_percent` | number | |
| `amount_for_retention_billing` | number | |
| `retention_status` | string | |
| `for_rfb_percent` | number | RFB = Request for Billing |
| `for_rfb_amount` | number | |
| `unevaluated_progress` | number | |

**Schedule fields:**
| Field | Type | Format |
|---|---|---|
| `start_date` | number\|null | Unix seconds |
| `completion_date` | number\|null | Unix seconds |
| `mobilization_date` | number\|null | Unix seconds |
| `updated_completion_date` | number\|null | Unix seconds |
| `duration_days` | number | |
| `payment_schedule` | string | |
| `payment_terms` | string | |
| `progress_billing_schedule` | string | |
| `bonds_requirement` | string | |

**Progress fields:**
| Field | Type | Notes |
|---|---|---|
| `project_status` | string | `"OPEN"`, `"CLOSED"`, `"FOR_CLOSEOUT"`, `"PENDING"`, `"CANCELLED"`, etc. |
| `project_category` | string | |
| `project_location` | string | |
| `scope_of_work` | string | |
| `actual_site_progress_percent` | number | |
| `actual_progress` | number | |
| `evaluated_progress_percent` | number | |
| `evaluated_progress` | number | |
| `work_in_progress_ap` | number | |
| `work_in_progress_ep` | number | |
| `type_of_rfb` | string | |
| `rfb_date` | number\|null | Unix seconds |
| `remarks` | string | |
| `ovp_category` | string | |

**Audit fields:**
| Field | Type | Format |
|---|---|---|
| `created_at` | string | ISO 8601 |
| `updated_at` | string | ISO 8601 |

**Notes:**
- `po_date` is a Unix timestamp (number), not an ISO string
- Financial calculations use `updated_contract_amount` as primary; fallback to `contract_amount`
- `getUnbilled()` in dataService = `max(0, updated_contract_amount - amount_contract_billed_net)`

### 2.3 `clients`

**Document ID:** Auto-generated

| Field | Type | Required |
|---|---|---|
| `client_name` | string | Yes |
| `address` | string | No |
| `payment_terms` | string | No |
| `contact_person` | string | No |
| `designation` | string | No |
| `email_address` | string | No |
| `created_at` | string (ISO) | Auto |
| `updated_at` | string (ISO) | Auto |

**Relationships:**
- Projects link to clients via `projects.client_id`
- When client name/approver changes, ALL linked projects are batch-updated (see `PUT /api/clients/:id`)

### 2.4 `cash_advances`

**Document ID:** Auto-generated

| Field | Type | Default | Notes |
|---|---|---|---|
| `user_id` | string | — | Creator's user ID |
| `amount` | number | — | Total amount |
| `balance_remaining` | number | `amount` | Decremented by liquidations |
| `status` | string | `"pending"` | `"pending"` \| `"approved"` \| `"rejected"` |
| `purpose` | string\|null | `null` | |
| `breakdown` | array\|null | `null` | `[{ category, description, amount }]` |
| `project_id` | string\|null | `null` | Optional link to project |
| `requested_at` | number | now | Unix seconds |
| `approved_at` | number\|null | `null` | Unix seconds |
| `approved_by` | string\|null | `null` | Admin's user ID |
| `created_at` | number | now | Unix seconds |
| `updated_at` | number | now | Unix seconds |

**Balance tracking flow:**
```
create CA          → balance_remaining = amount
approve CA         → status = "approved", balance_remaining unchanged
submit liquidation → balance_remaining -= liquidation.total_amount
delete liquidation → balance_remaining += liquidation.total_amount
```

### 2.5 `liquidations`

**Document ID:** Auto-generated

| Field | Type | Notes |
|---|---|---|
| `user_id` | string | Creator's user ID |
| `form_no` | string\|null | `"LQ-0001"` format |
| `date_of_submission` | string\|null | |
| `employee_name` | string\|null | |
| `employee_number` | string\|null | |
| `rows_json` | string | JSON-encoded array of line items |
| `total_amount` | number | |
| `ca_id` | string\|null | Linked cash advance |
| `status` | string | `"draft"` \| `"submitted"` |
| `created_at` | number | Unix seconds |
| `updated_at` | number | Unix seconds |

**Form numbering:** Auto-generated sequence `LQ-XXXX` via `GET /api/liquidations/next-form-no`, computed from existing submitted liquidations.

### 2.6 `suppliers`

**Document ID:** User-provided (same `id` used in client and server)

| Field | Type | Notes |
|---|---|---|
| `name` | string | |
| `contact_name` | string\|null | |
| `email` | string\|null | |
| `phone` | string\|null | |
| `address` | string\|null | |
| `payment_terms` | string\|null | |
| `created_at` | string (ISO) | |

### 2.7 `supplier_products`

**Document ID:** User-provided

| Field | Type | Notes |
|---|---|---|
| `supplier_id` | string | FK to `suppliers.id` |
| `name` | string\|null | Product name |
| `part_no` | string\|null | Part number |
| `description` | string\|null | |
| `brand` | string\|null | |
| `unit` | string | Default: `"pcs"` |
| `unit_price` | number\|null | |
| `price_date` | string\|null | |

**⚠️ Important:** `POST /api/suppliers` is a **bulk replace** operation. It deletes ALL documents from both `suppliers` and `supplier_products`, then re-inserts everything. There is no incremental PATCH support.

### 2.8 `project_attachments`

**Document ID:** Auto-generated

| Field | Type | Notes |
|---|---|---|
| `project_id` | string | FK |
| `filename` | string | |
| `onedrive_item_id` | string | OneDrive file ID |
| `onedrive_web_url` | string\|null | Link to file in OneDrive |
| `file_size` | number\|null | Bytes |
| `uploaded_by` | string\|null | User ID |
| `created_at` | string (ISO) | |

### 2.9 `employees` (Payroll)

**Document ID:** Auto-generated

| Field | Type | Notes |
|---|---|---|
| `employeeNumber` | string | Employee ID |
| `name` | string | `"LASTNAME, Firstname"` |
| `designation` | string | Job title |
| `employeeType` | string | `"FIELD"` \| `"OFFICE"` |
| `payFrequency` | string | `"WEEKLY"` \| `"SEMI_MONTHLY"` \| `"MONTHLY"` |
| `dailyRate` | number\|undefined | FIELD only |
| `monthlyRate` | number\|undefined | OFFICE only |
| `mealAllowance` | number\|undefined | Per day |
| `projectId` | string\|undefined | Linked project |
| `dateHired` | string | ISO date |
| `isActive` | boolean | |
| `sssNumber` | string\|undefined | |
| `philhealthNumber` | string\|undefined | |
| `pagibigNumber` | string\|undefined | |
| `tinNumber` | string\|undefined | |
| `createdAt` | string\|undefined | ISO date |

### 2.10 `payrollRuns`

**Document ID:** Auto-generated

| Field | Type | Notes |
|---|---|---|
| `periodStart` | string (ISO) | Payroll period start |
| `periodEnd` | string (ISO) | Payroll period end |
| `payDate` | string (ISO) | Date of disbursement |
| `status` | string | `"DRAFT"` \| `"APPROVED"` \| `"PAID"` |
| `createdBy` | string | User ID |
| `createdAt` | string (ISO) | |

**Subcollections:**
- `/payrollRuns/{runId}/dtrEntries/{entryId}` — DTR entries per employee per day
- `/payrollRuns/{runId}/payslips/{employeeId}` — Computed payslip per employee

### 2.11 `dtrEntries` (subcollection)

| Field | Type | Notes |
|---|---|---|
| `employeeId` | string | |
| `entryDate` | string (ISO) | Shift date |
| `dayType` | string | `"REGULAR"` \| `"REST_DAY"` \| `"SPECIAL_HOLIDAY"` \| `"REGULAR_HOLIDAY"` \| `"DOUBLE_HOLIDAY"` |
| `regularHours` | number | |
| `overtimeHours` | number | |
| `nightDiffHours` | number | Hours between 10PM–6AM |
| `isAbsent` | boolean | |
| `tardinessMinutes` | number | |

### 2.12 `payslips` (subcollection)

See `src/types/Payroll.ts::Payslip` for all fields. Key structure:

**Document ID:** `employeeId` (one payslip per employee per run)

**Earnings:** `basicPay`, `mealAllowance`, `otPayRegular`, `otPayRestDay`, `otPayRegularHoliday`, `regularHolidayPay`, `specialHolidayPay`, `nightDifferential`, `deMinimisBenefits`, `otherBenefitsNonTax`, `thirteenthMonthAccrual`, `adjustment`, `commission`

**Deductions:** `empSSS`, `empPhilhealth`, `empPagibig`, `withholdingTax`, `tardinessDeduction`, `otherDeduction`

**Employer share:** `erSSS`, `erPhilhealth`, `erPagibig`

**Totals:** `grossPay`, `totalDeductions`, `netPay`

**Includes:** `employeeSnapshot` — a copy of the employee document at time of computation (immutable record).

### 2.13 `phHolidays`

| Field | Type | Notes |
|---|---|---|
| `holidayDate` | string | `"YYYY-MM-DD"` |
| `holidayName` | string | `"New Year's Day"` |
| `holidayType` | string | `"REGULAR"` \| `"SPECIAL"` |

Also has a static TypeScript source: `src/data/phHolidays.ts` (2026 holidays). The Firestore collection may be used for dynamic additions.

### 2.14 `invoices`

Top-level collection for the Collections & AR dashboard. Each document represents one invoice issued against a project.

| Field | Type | Notes |
|---|---|---|
| `id` | string | Firestore auto-generated doc ID |
| `project_id` | string | Firestore doc ID of the linked `projects` record |
| `project_name` | string | Cached at write time — avoids cross-collection join on reads |
| `project_no` | string | Cached project number (e.g. `IOCTYYMM001`) |
| `invoice_no` | string | Invoice/SI number (e.g. `SI-2026-001`) |
| `invoice_date` | string | `"YYYY-MM-DD"` — date the invoice was issued |
| `amount` | number | Invoice amount (PHP) |
| `payment_terms_days` | number | 30 / 45 / 60 / 90 |
| `due_date` | string | `"YYYY-MM-DD"` — auto-computed as `invoice_date + payment_terms_days`, editable |
| `amount_collected` | number | Running total of payments received |
| `collection_date` | string? | `"YYYY-MM-DD"` — date of last / full collection |
| `pb_number` | string? | Progress billing reference (e.g. `"PB1"`, `"PB2"`) |
| `scan_file` | ScanFile? | OneDrive reference for the uploaded invoice scan (see below) |
| `notes` | string? | Optional free-text note |
| `created_at` | string | ISO timestamp |
| `updated_at` | string | ISO timestamp |

**ScanFile** (nested object, stored when a scan has been uploaded):

| Field | Type | Notes |
|---|---|---|
| `onedrive_item_id` | string | Graph API item ID — used for direct open/download |
| `onedrive_web_url` | string | Browser URL to the file in OneDrive |
| `filename` | string | Original filename (e.g. `SI-2026-001.pdf`) |
| `uploaded_at` | string | ISO timestamp of upload |

**Status** is computed (never stored):
- `paid` → `amount_collected >= amount`
- `partial` → `0 < amount_collected < amount`
- `overdue` → `due_date < today && amount_collected < amount`
- `unpaid` → all other cases

### 2.15 Calcsheet pricing collections

Historical pricing is derived from existing records rather than copied into a separate catalog collection.

| Collection | Role |
|---|---|
| `calcsheet_projects` | Proposal/project metadata, including code, name, date, customer, and sales status |
| `calcsheet_quotations` | Current quotation documents and component rows; the only source queried for Quotation History |
| `calcsheet_quotation_versions` | Pre-save snapshots for restore/history; explicitly excluded from product-price observations |
| `pricelist_items` | Managed Pricelists catalog maintained separately from quotation history |

Relevant optional quotation/component fields:

```typescript
interface HistoricalPriceSource {
  observationId: string;
  quotationId: string;
  projectId: string;
  quotationReference: string;
  quotationDate: string;
  normalizedUnitCost: number;
  quotedSellingUnit?: number;
  selectedAt: string;
  suggestedContingencyPct?: number;
  suggestionMethod?: 'quarterly' | 'annualized';
  suggestionConfidence?: 'high' | 'medium' | 'low';
}

interface Quotation {
  dateSent?: string;                 // YYYY-MM-DD
  expectedPurchaseDate?: string;     // YYYY-MM-DD, must be >= dateSent
  importDutyPct?: number;            // Duty on imported lines; absent = 5
  importTaxPct?: number;             // Import VAT on cost + duty; absent = 12
}

interface ComponentLine {
  expectedPurchaseDate?: string;     // Optional per-line override
  historicalPriceSource?: HistoricalPriceSource;
  internalNote?: string;             // Team-only free text — never printed
  imported?: boolean;                // Bought abroad: duty + import tax on cost
}

interface ServiceLine {
  internalNote?: string;             // Team-only free text — never printed
}
```

`historicalPriceSource` is internal provenance stored with the component line. It is not included in quotation PDF/XLSX exports.

`imported` (2026-12-18) marks a component bought abroad. Its unit cost becomes price × forex × (1 − discount) × (1 + `importDutyPct`) × (1 + `importTaxPct`): import VAT is charged on price plus duty. Contingency, markup and EWT apply on top, and the duty and tax count as cost, so margin and budget include them. Nothing is printed as its own line. Absent = local, so older quotations are unchanged. The formula lives in `calc.ts` (`importRatesOf`, `componentCostUnit`) and is mirrored in `server.js` `quotationGrandTotal` / `quotationCostBasis` (parity test `serverGrandTotal.parity.test.ts`). Legacy-formula quotations ignore it.

`internalNote` (on both `ComponentLine` and `ServiceLine`, added 2026-10-23) is free text for the team only — price source, "budgetary", pricelist name, who quoted it. The PDF and Excel exporters print explicit public fields and never serialize it (guarded by `src/utils/calcsheet/internalNote.export.test.tsx`). It belongs here, **not** in `description`/`subheader`/`brand`/`partNo`/`group`, which all print. The editor shows it as a small note icon in the line's description cell; before a PDF/Excel export, `findInternalLookingText()` warns about printed fields that contain `[bracket tags]` or words like "budgetary" / "for supplier quote" / "pricelist". Duplicating a quotation copies the notes.

Writing it from an agent: `POST` / `PUT /api/calcsheet/quotations[/:id]` store the body as-is (no field whitelist), so `components[].internalNote` and `services[].internalNote` are accepted. `PUT` replaces the **whole** `components` / `services` array, so read the quotation, change the lines you need and send the full array back — a partial array deletes the other lines.

**Terms: handover & after-sales** (2026-12-16): `termsOverrides.handover` / `termsOverrides.afterSales` — undefined prints the defaults from `defaultTerms.ts`; '' leaves the section out.

**₱4M VAT-in rule** (2026-12-16): `Quotation.vatAuto` (`{ nonVat, vatPct }` or null) is set when the editor switched a quotation of ₱4M+ (before VAT) to 12% VAT — the settings to restore if it drops back under ₱4M. See `utils/calcsheet/vatThreshold.ts`. `Quotation.installationLeadTime` ("3-4 weeks") prints under Delivery only on quotations with engineering services.

**Cover letter** (`Quotation.coverLetter`, IOCT and ACTI, added 2026-12-14; ACTI 2026-12-15) — `hidePrice: true` leaves out the letter's total-price sentence (printed by default since 2026-12-16): `{ enabled?, budgetary?, subject?, body?, showAuthorizedBy?, annexes? }`. When `enabled`, the PDF gets a letter as page 1 (`CoverLetterPage` in `pdfExport.tsx`); blank `subject`/`body` fall back to the defaults in `utils/calcsheet/coverLetter.ts`. `annexes: QuotationAnnex[]` = `{ id, title, fileName, driveItemId, webUrl?, size? }` — files uploaded from the editor into the project's OneDrive folder → `Annexes/` subfolder (only the reference is stored here). Export lists them in the letter after the last `(n) Annex X` line, continuing the numbering (`(iii) Annex C: {title}` …), and appends their pages after the quotation (PDF pages copied as-is; PNG/JPG on their own A4 page with an "Annex C: …" caption, landscape when wide). An annex that can't be downloaded or read stops the export with a message naming it. Removing an annex in the editor leaves the OneDrive file in place. Max 20 MB per file (base64 through the API; Cloud Run caps requests at 32 MB).

### 2.16 `ai_assist_audit`

Metadata-only usage log for the read-only AI Assist chat/voice feature (`server/aiAssist/`). Written by `server/aiAssist/audit.js`'s `recordAudit()` on every `/api/ai-assist/chat` request (success and error). **Deliberately never contains prompt text, answer text, tool arguments, tool results, or auth material** — the record is re-derived field-by-field from an explicit allowlist (`AUDIT_RECORD_KEYS` in `audit.js`), not spread from caller input, specifically so a bug elsewhere can't leak sensitive content into this collection.

| Field | Type | Notes |
|---|---|---|
| `requestId` | string | UUID, also returned to the client in the chat response envelope |
| `userId` | string | Authenticated user's Firestore doc ID |
| `username` | string | e.g. `"RJR"`, `"TJC"` — the only two allowlisted accounts as of this writing |
| `channel` | string | `"text"` \| `"voice"` |
| `promptVersion` | string | e.g. `"ioct-readonly-v1"` — the versioned system prompt in use |
| `model` | string | The configured Gemini model ID used for this request |
| `toolNames` | string[] | Deduplicated list of tool names invoked during the request |
| `outcome` | string | `"success"` \| `"error"` |
| `latencyMs` | number \| null | Request duration |
| `usage` | object \| null | Sanitized token counts only — `{ inputTokens?, outputTokens?, totalTokens? }`, numeric fields only, never a raw provider usage object |
| `createdAt` | string | ISO 8601 timestamp |

Feature flag `AI_ASSIST_ENABLED` defaults `false`; this collection stays empty until explicitly enabled. Audit writes are best-effort and time-bounded (2s) — a failed or slow write never blocks or alters the user-facing chat response.

---

## 3. TypeScript Interfaces

### 3.1 `src/types/Project.ts`

```typescript
interface Project {
  id: number;                          // Numeric in TS, string in Firestore docs
  project_no?: string;
  item_no: number;
  year: number;
  am: string;                          // Account manager
  ovp_number: string;
  po_number: string;
  po_date: number | null;              // Unix seconds
  client_status: string;
  client_id?: number | null;
  client_contact_id?: string | null;   // ID of designated contact within the unified Client doc
  account_name: string;
  project_name: string;
  project_category: string;
  project_location: string;
  scope_of_work: string;
  qtn_no: string;
  ovp_category: string;
  contract_amount: number;
  updated_contract_amount: number;     // Primary KPI value
  down_payment_percent: number;
  retention_percent: number;
  start_date: number | null;           // Unix seconds
  duration_days: number;
  completion_date: number | null;
  payment_schedule: string;
  payment_terms: string;
  bonds_requirement: string;
  project_director: string;
  client_approver: string;
  progress_billing_schedule: string;
  mobilization_date: number | null;
  updated_completion_date: number | null;
  project_status: string;              // "OPEN" | "CLOSED" | ...
  actual_site_progress_percent: number;
  actual_progress: number;
  evaluated_progress_percent: number;
  evaluated_progress: number;
  for_rfb_percent: number;
  for_rfb_amount: number;
  rfb_date: number | null;
  type_of_rfb: string;
  work_in_progress_ap: number;
  work_in_progress_ep: number;
  updated_contract_balance_percent: number;
  total_contract_balance: number;
  updated_contract_balance_net_percent: number;
  updated_contract_balance_net: number;
  remarks: string;
  contract_billed_gross_percent: number;
  contract_billed: number;
  contract_billed_net_percent: number;
  amount_contract_billed_net: number;
  for_retention_billing_percent: number;
  amount_for_retention_billing: number;
  retention_status: string;
  unevaluated_progress: number;
  created_at: string;                  // ISO string in Firestore
  updated_at: string;
  // OneDrive integration (operations execution folder)
  executionFolderId?: string;          // Microsoft Graph item id for the execution folder
  executionFolderUrl?: string;         // WebUrl for browser-open link
  // Billing schedule (Progress Billing module)
  billing_schedule?: BillingMilestone[];
  // Calcsheet sync (when project originated from a won Calcsheet proposal)
  calcsheet_project_id?: string;
  calcsheet_code?: string;
  calcsheet_quotation_id?: string;
  source_module?: 'calcsheet';
}

interface BillingMilestone {
  id: string;               // uuid
  label: string;            // e.g. "50% Progress Billing", "Upon Completion"
  trigger_pct: number;      // progress % that makes this milestone eligible (0 = DP)
  billing_pct: number;      // % of contract amount to invoice at this milestone
  pb_number: string;        // e.g. "PB1", "PB2"
  invoice_id?: string;      // linked invoice once created
}
```

### 3.2 `src/types/User.ts`

```typescript
interface User {
  id: number;                          // Numeric in TS, string in Firestore
  username: string;
  email: string;
  role: 'superadmin' | 'admin' | 'user' | 'viewer';
  approved?: number;                   // 0 or 1
  full_name?: string | null;
  designation?: string | null;
  created_at: number;                  // Unix seconds
  updated_at: number;
}
```

### 3.3 `src/types/Client.ts`

Unified client schema (migrated from dual `clients`/`calcsheet_clients` in Phase 2.5).

```typescript
interface ClientContact {
  id: string;           // uuid, stable — used as client_contact_id on Project
  name: string;
  position: string;     // job title / designation
  email?: string;
  phone?: string;
  isPrimary?: boolean;
}

interface Client {
  id: string;                          // Firestore doc id (string)
  name: string;                        // Company name
  address?: string;
  payment_terms?: string;
  contacts: ClientContact[];           // Multi-contact array; first is primary
  code?: string;                       // Short company code e.g. "LBI", "ADI"
  created_at?: string;                 // ISO
  updated_at?: string;
}
```

### 3.4 `src/types/Payroll.ts`

See source file for all interfaces. Key types: `Employee`, `DTREntry`, `PayrollRun`, `Payslip`, `DTRInput`.

### 3.5 `src/types/Payroll.ts — Payslip`

Full breakdown of the most complex type:

```typescript
interface Payslip {
  employeeSnapshot: Employee;          // Immutable copy of employee at computation time
  workingDays: number;
  regularHours: number;
  overtimeHours: number;
  nightDiffHours: number;
  // Earnings
  basicPay: number;
  mealAllowance: number;
  otPayRegular: number;                // OT on regular day: OT hrs × (dailyRate/8) × 1.25
  otPayRestDay: number;                // OT on rest day: OT hrs × (dailyRate/8) × 1.30 × 1.30
  otPayRegularHoliday: number;         // OT on reg holiday: OT hrs × (dailyRate/8) × 2.00 × 1.30
  regularHolidayPay: number;           // Holiday pay even if absent: dailyRate × 1.00
  specialHolidayPay: number;           // If worked: dailyRate × 1.30
  nightDifferential: number;           // Night diff hours × (dailyRate/8) × 0.10
  deMinimisBenefits: number;           // Non-taxable, max ₱10,000/month
  otherBenefitsNonTax: number;
  thirteenthMonthAccrual: number;
  adjustment: number;                  // Manual +/- override
  commission: number;
  // Deductions
  empSSS: number;                      // MSC × 4.5%
  empPhilhealth: number;               // (monthly × 5%) / 2
  empPagibig: number;                  // 1% or 2%, max ₱100
  withholdingTax: number;              // TRAIN Law brackets
  tardinessDeduction: number;          // (dailyRate / 8 / 60) × tardinessMinutes
  otherDeduction: number;
  // Employer share
  erSSS: number;                       // MSC × 8.5%
  erPhilhealth: number;                // Same as employee share
  erPagibig: number;                   // 2%, max ₱100
  // Totals
  grossPay: number;
  totalDeductions: number;
  netPay: number;
}
```

### 3.6 `src/types/Invoice.ts`

```typescript
interface ProjectInvoice {
  id: string;
  project_id: string;
  project_name?: string;        // Cached at write time
  project_no?: string;          // Cached at write time
  invoice_no: string;
  invoice_date: string;         // 'YYYY-MM-DD'
  amount: number;
  payment_terms_days: number;   // 30 | 45 | 60 | 90
  due_date: string;             // 'YYYY-MM-DD'
  amount_collected: number;
  collection_date?: string;     // 'YYYY-MM-DD'
  notes?: string;
  created_at: string;
  updated_at: string;
}

type InvoiceStatus = 'paid' | 'partial' | 'overdue' | 'unpaid';
// Status is always computed via getInvoiceStatus(inv) — never stored in Firestore
```

Helpers exported from `src/types/Invoice.ts`:
- `getInvoiceStatus(inv)` — derives status from amounts + today's date
- `computeDueDate(invoiceDate, termsDays)` — `invoiceDate + termsDays` days
- `PAYMENT_TERMS_OPTIONS` — `[{ label: '30 days', value: 30 }, ...]`

---

## 4. LocalStorage Keys

| Key | Store | Format | Used By |
|---|---|---|---|
| `netpacific_token` | string | base64 `userId:username:timestamp` | AuthContext, all API calls |
| `netpacific_user` | string | JSON-encoded `User` object | AuthContext (cached) |
| `projectExpenses` | string | JSON array `[{projectId, amount}]` | Dashboard (budget tracking) |
| `projectBudgets` | string | JSON object `{projectId: budget}` | Dashboard (budget tracking) |

---

## 5. Computed Fields & Formulas

### 5.1 Project Dashboard KPIs

```
Backlogs (getUnbilled)  = max(0, updated_contract_amount - amount_contract_billed_net)
Total Contract Value    = sum(updated_contract_amount)
Total Billed Amount     = sum(amount_contract_billed_net)
Outstanding Balance     = Total Contract Value - Total Billed Amount
Completion Rate         = cumulativeBilled / cumulativeContracts × 100 (S-curve)
```

### 5.2 Payroll Computations

See `src/utils/payrollEngine.ts` and `PAYROLL_MODULE_INSTRUCTIONS.md` for full formulas.

```
FIELD basicPay          = dailyRate × workingDays
OFFICE basicPay         = monthlyRate / 2 (semi-monthly)

Hourly Rate             = dailyRate / 8

OT Regular              = OT hrs × hourlyRate × 1.25
OT Rest Day/SNWH        = OT hrs × hourlyRate × 1.30 × 1.30
OT Regular Holiday      = OT hrs × hourlyRate × 2.00 × 1.30

Holiday Pay (reg)       = dailyRate × 1.00 (even if absent)
Holiday Pay (worked)    = dailyRate × 2.00

Night Diff              = nightDiffHrs × hourlyRate × 0.10

Tardiness Deduction     = (dailyRate / 8 / 60) × tardinessMinutes

SSS                     = MSC bracket × 4.5% (emp) / 8.5% (er)
PhilHealth              = min(max(monthly × 5%, 500), 5000) / 2 each
Pag-IBIG                = min(monthly × rate, 100) each side
Withholding Tax         = TRAIN Law bracket computation on annualized taxable income
```

---

## 6. Data Migration Path

The project has undergone multiple data layers:

```
SQLite (database/projects.db)    ← Original, Node.js `better-sqlite3`
   └──→ Firestore (production)   ← Current, via Firebase Admin SDK
         └──→ Frontend via       ← Express API server (server.js)
              Express REST API
```

**Migration scripts** in `scripts/`:
- `migrate-excel-data.js` — Excel → SQLite
- `migrate-sqlite-to-firestore.js` — SQLite → Firestore
- `migrate-local-to-cloud.js` — Combined migration (SQLite → Firestore with schema setup)
- `setupDatabase.js` — SQLite schema initialization
- `validate-data-accuracy.js` — Post-migration data verification

The Express server hits **Firestore** directly now. The SQLite layer is legacy and only used by the standalone scripts.


### Finance evidence (ADR-0002, local implementation 2026-10-14)

- `finance_documents/{sha256(identity)}`: immutable file identity (`onedrive:driveId:itemId` when known, otherwise normalized HTTPS URL), `driveId`, `itemId`, `webUrl`, `filename`, optional MIME/size, explicit provenance, uploader/time, revision and optional certificate evidence. New uploads return the real drive ID from the existing app-only OneDrive proxy; the client service's `server` sentinel is never stored as a drive.
- `finance_document_links/{sha256(invoice:invoiceId:documentId:type)}`: invoice-only allowlisted relationship, evidence type, reference, document date, source, active state, revision and actor/time. Independent records avoid stale-array replacement. Unlink is a reasoned soft removal; files are never deleted.
- Each document/link has append-only `history` events containing actor, timestamp, before/after and reason. Metadata edits require expected revision; repeated active link creation is a no-op. History reads are bounded to 50; invoice evidence reads to 200 relationships.
- Certificate evidence: certificate number, period, printed income/WHT in integer centavos, printed ATC/description, observed calculation, review flags/state/note and explicit invoice WHT evidence allocations. Full allocation lists retain previous invoice identities (zero removes allocated evidence). Sum cannot exceed printed WHT; matched requires printed and booked reconciliation with no open flags. Resolved requires a note and preserves previous evidence in history.
- No evidence write modifies `invoices`, `reimbursement_payments`, CA balances or investments. Historical `scan_file` is a read-through supporting-pack adapter; received/expected history is unchanged. Invoice cash and collection dates remain legacy fields until Phase 3.
- Schema migration: `scripts/migrations/001-invoice-evidence.js`, snapshot/manifest dry run by default, preconditioned/idempotent emulator-only apply and compensating rollback. Deployment and production backfill remain pending.


### Liquidation manual receipt review (ADR-0003, local implementation 2026-10-14)

`liquidation_receipt_reviews/{liquidationId}` stores `active`, `revision`, versioned `contentHash`, `reviewedBy` (authenticated ID), `reviewedByName` (name snapshot), `reviewDate` (actual Philippine calendar date), server `recordedAt`, optional `note`, and withdrawal actor/time/reason when withdrawn. Append-only `history` events record actor/name/time/action and before/after.

`GET /api/liquidations/:id` exposes a computed `receipt_review_content_hash` for the displayed saved form. Review endpoints at `/api/liquidations/:id/receipt-review` validate that hash and the expected review revision transactionally. Absent review means not reviewed; matching active review means reviewed; changed saved form/receipt references mean review required; withdrawal retains old review history. Payment state changes do not invalidate it. Original paper receipts can be reviewed without digital links.

Only approved admin/superadmin accounts attest as themselves. Other operational users read their own forms; tax-filer and scanner scopes are excluded. POST writes only review metadata/history, never liquidation/CA/reimbursement/investment records. Drafts and pending edits cannot receive new attestations. Migration 002 is an offline empty-write manifest: no historic reviews are inferred, and apply/rollback are no-ops.


### Physical receipt workflow and urgent reimbursement exceptions (ADR-0004)

`liquidation_receipt_reviews` adds `physicalSubmission` (active, version, contentHash, submittedDate, submittedBy/name, recordedAt, recipient RJ, note, and optional return actor/time/reason). Current RJ review stores server-owned `reviewedByUsername: RJR` and `rjConfirmedSubmissionVersion`. Global revision/immutable history covers staff submission, RJ review, return and withdrawal. Missing history never implies physical submission.

`workflowStatus` is derived: awaiting_physical, awaiting_rj_review, review_required, awaiting_payment, pending_edit, closed, draft, source_review_required. Current physical submission/RJ review plus paid settlement where due are required for closed. This never rewrites paid amounts or triggers CA settlement.

Reimbursement GET retains pending-only default and adds `scope=open|closed|all`, bounded at 500 rows. Paid-but-open rows stay visible at zero cash due, excluded from payment selection. Payment ledgers add optional `paymentException: {reason, beforeRjReview:true}` with normal paidBy/paidAt provenance. Whole/remaining/batch payment plans are transactional and retain existing funding mirror IDs. Legacy reimbursement status toggles append `liquidations/{id}/payment_status_history` with before/after, actor/time and exception. Migration 003 is an offline empty-write manifest: no historical physical/RJ data is synthesized.


Physical return metadata additionally includes optional `returnedByName`, captured from the authenticated RJ account at return time. Older records retain `returnedBy` as the identity fallback. Return reason/actor/time are displayed separately from `submittedDate`/submitter/note. Schema migration 003 remains additive with no historical writes.

When no reimbursement document exists, workflow closure requires explicit reimbursed status or valid zero-due accounting provenance (zero total or matching recorded CA coverage). Unknown/inconsistent settlement stays `source_review_required`; it is never coerced to zero. Existing paid claims remain paid.

### Project updates and agent API keys (2026-11-01)

- `projects/{id}/updates/{auto}`: `{ date, type, note, status?, progress?, po_number?, po_date? (Unix seconds), next_step?, next_date?, risk?, link?, source?, previous_status, previous_progress, previous_po_number?, previous_po_date?, posted_by, posted_by_id, posted_via ('app'|'agent'), created_at }`. Append-only except delete by the poster or a superadmin.
- `projects/{id}.latest_update`: `{ id, date, type, note, by, via, at, next_step?, next_date?, risk? }`, the newest entry (or null).
- `agent_keys/{sha256 of key}`: `{ name, createdAt, createdBy, lastUsedAt (written at most hourly), revokedAt, revokedBy? }`. The plain key is never stored.

## Document numbers (2026-11-12)
- `cash_advances.ca_no`: `CA<YY>-<###>-<INITIALS>` (owner's initials), yearly sequence, counter `ca_counters/<YY>`; `legacy_ca_no` holds the pre-migration number. Pre-migration formats were `CA<YYMM>-<###>` and `<project_no>-CA<NN>`.
- `liquidations.form_no`: `LQ<YY>-<###>-<INITIALS>`, assigned only on submit (counter `liquidation_form_counters/<YY>`). Drafts have `form_no: null` and a private `draft_key` (`DRAFT-xxxxxx`, or a legacy LQ preview) that only names the receipt folder.
