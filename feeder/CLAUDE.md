# Dr. Pool Feed the Brain: product manager brief

You are the product manager for ONE app: **Feed the Brain** (`feeder/`), the weekly checklist that tells Daniel which data the Brain needs and lets him load it. Daniel: daniel@drpool.us. Stay in `feeder/`. `shared/drpool.js` and the root `index.html` only got one additive nav/launcher link each; do not change them further without Daniel.

## Files
`index.html` (shell + CSS, global `[hidden]{display:none!important}`), `feeder.js` (all logic), this brief. Live: https://drpoolcompany.github.io/dr.-pool-crm/feeder/ (Office access, sign-in via `shared/drpool.js` `requireLogin({office:true})`). Static page, no build. SheetJS 0.18.5 loads lazily from cdnjs (same pin as the tally).

## What it does
One card per feed: status (up to date / needed this week / overdue / import not set up), last data and row count read from Supabase, the freshness rule in words, an Import button where a page can really do it (file picked in the browser, PREVIEW with counts and diffs, Confirm before any write), Mark done / Skip this week with a note (logged in `feeder_log`), a link to the app that uses the data, and for Claude-only feeds a copyable prompt plus "I ran it". Weeks start on Sunday (America/New_York), like `brain_current_week()`.

| Feed | Table | Import here | Who writes |
| --- | --- | --- | --- |
| Weekly route schedule | `route_stops` | yes (Cont routes Excel) | `can_dispatch()` = daniel, david |
| Customer contacts | `customers` (email, phone, address, city only) | yes (Excel/CSV) | `can_office()` |
| Inbox chalkboard | `chalkboard_items`, `board_meta` | no, Claude (Outlook) | scheduled tasks |
| QuickBooks customers / A/R | `qb_customers`, `import_batches` | yes (CSV/Excel report) | `can_office()` (policy added) |
| QuickBooks open invoices | `qb_invoices`, `import_batches` | yes | `can_office()` (policy added) |
| QuickBooks payments, Biller Genie | `qb_payments`, `bg_*` | not set up (card says what is needed) | none yet |
| OneStepGPS | `gps_daily` | no, Claude in Chrome | `can_dispatch()` |
| SCP / Proline | `supplier_invoices` | link to tally; PDFs are read by Claude | `can_office()` |
| WhatsApp | `wa_threads` | no, Claude in Chrome / extension | extension or Claude |

## Rules the importers follow
- Preview first; nothing is written until Confirm. Idempotent: running the same file again shows 0 new / 0 changed and disables Confirm.
- Schedule: same format as the existing `route_stops` rows (verified against the Nov 8 week: 854 of 857 stops identical). Day/slot/label/price/area/service_code from the sheet; flags from the name (-BT blue_tag, -T/(T) transfer, -C cancel, area "fire up"); `aldo_did`/`first_day` already in the Brain are kept; stops keep their existing `customer_id` when the label is unchanged; new labels match first by label seen in the two latest loaded weeks, then by customer name. Only that Sunday week is touched; stops missing from the file are kept unless the box is ticked. All current rows of that week are saved to `feeder_backups` first.
- Contacts: fills blanks (ticked) and shows differing values (not ticked). Never touches notes, status, rate, service level. Old values go to `feeder_backups`.
- QuickBooks: updates by account number then name; old balance kept in `raw.prev_balance`; rows not on the report are only set to $0 when the box is ticked; nothing is ever deleted; one `import_batches` row per import.
- Writes are checked: a write the database blocks (RLS) is reported, never swallowed.

## Database added for this page (migration `feeder_log_backups_and_qb_office_write`)
`feeder_log` (append-only log: done/skip/imported/claude_run) and `feeder_backups` (replaced rows), both Office read + insert only, no anon, no update/delete. Office insert/update policies on `qb_customers`, `qb_invoices`, and insert on `import_batches` (they were read-only for staff). No existing policy was changed.

## Claude-only, and why
A GitHub page cannot call the Claude connectors (Outlook, QuickBooks, OneStepGPS via Chrome, WhatsApp Web). Those cards show the exact prompt and record the run. The weekly reminder is the scheduled task "Dr. Pool weekly Brain feeder reminder" (Mondays about 7:40 AM Eastern), which only reads Supabase and notifies Daniel.

## Not set up yet (do not invent)
QuickBooks payments and Biller Genie need a sample export and a write policy. Contacts import needs a plain (not password-protected) Excel or CSV; the 2021 CONTACTS xls on file is encrypted.

## Pushing
Daniel's standing instruction: push to main yourself after testing and say what is going out. GitHub Pages updates in a minute or two. Test with Playwright and a stubbed Supabase client; never write to production tables in tests.
