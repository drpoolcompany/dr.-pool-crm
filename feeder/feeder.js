/* Dr. Pool: Feed the Brain. A weekly checklist of every data feed the Brain depends on.
   Each card reads its freshness from Supabase and, where a page can really do it, imports a file
   (preview first, Confirm to write) through the signed-in session. Everything that only Claude can
   do (Outlook, QuickBooks connector, OneStepGPS, WhatsApp Web, invoice PDFs) shows the exact prompt to paste.
   Writes follow the existing table formats and rules; see feeder/CLAUDE.md. */
(function () {
  'use strict';
  const TZ = 'America/New_York';
  const XLSX_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
  const BRAIN_URL = 'https://drpoolcompany.github.io/dr.-pool-crm/feeder/';
  const PROJECT = 'nulgnedluaydgkcqonoh';

  /* ---------- small helpers ---------- */
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = n => n == null || n === '' || isNaN(n) ? '-' : (n < 0 ? '-$' : '$') + Math.abs(Number(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const NOW = () => (window.__FEEDER_NOW ? new Date(window.__FEEDER_NOW) : new Date());
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function etParts(d) {
    const p = {};
    new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(d).forEach(x => { p[x.type] = x.value; });
    return { date: p.year + '-' + p.month + '-' + p.day, dow: DOW.indexOf(p.weekday), hour: (+p.hour) + (+p.minute) / 60 };
  }
  const etDate = ts => (ts ? etParts(new Date(ts)).date : null);
  const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const dowOf = iso => new Date(iso + 'T12:00:00Z').getUTCDay();
  const weekStart = iso => addDays(iso, -dowOf(iso));
  const fmtDay = iso => iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : '-';
  const fmtShort = iso => iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) : '-';
  const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);
  function agoText(ts) {
    if (!ts) return 'never';
    const m = (NOW() - new Date(ts)) / 60000;
    if (m < 2) return 'just now';
    if (m < 90) return Math.round(m) + ' min ago';
    if (m < 2880) return Math.round(m / 60) + ' h ago';
    return Math.round(m / 1440) + ' days ago';
  }
  const num = n => Number(n || 0).toLocaleString('en-US');

  /* ---------- name / number normalising (shared by the importers) ---------- */
  const strip = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '');
  const normName = s => strip(s).toLowerCase().replace(/[*.,"'()]/g, ' ').replace(/\s*&\s*/g, ' and ').replace(/\s+/g, ' ').trim();
  const normPhone = s => { const d = String(s || '').replace(/\D/g, ''); return d.length > 10 ? d.slice(-10) : d; };
  const normEmail = s => String(s || '').toLowerCase().split(/[;, ]+/).filter(Boolean)[0] || '';
  const acctSegs = a => String(a || '').split('*').map(x => x.trim()).filter(Boolean);
  function parseMoney(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    let s = String(v == null ? '' : v).trim();
    if (!s) return null;
    const neg = /^\(.*\)$/.test(s) || /^-/.test(s);
    s = s.replace(/[()$,\s-]/g, '');
    if (!/^\d*\.?\d+$/.test(s)) return null;
    return neg ? -Number(s) : Number(s);
  }
  function parseDate(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && window.XLSX && XLSX.SSF) { const o = XLSX.SSF.parse_date_code(v); return o ? o.y + '-' + String(o.m).padStart(2, '0') + '-' + String(o.d).padStart(2, '0') : null; }
    const s = String(v).trim();
    let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(s);
    if (m) { let y = +m[3]; if (y < 100) y += 2000; return y + '-' + String(m[1]).padStart(2, '0') + '-' + String(m[2]).padStart(2, '0'); }
    return null;
  }

  /* ---------- weekly schedule parser (same sheet rules the Brain and the tally use) ----------
     Sheet "Cont routes": a "ROUTE # NN NAME" line starts a route; then per stop two rows:
     row 1 = slot number in column A, then name + price for Mon..Sat (pairs of columns);
     row 2 = area + service code under each name. Flags come from the name: -BT blue tag, -T / (T) transfer,
     -C cancel; area "fire up" = fire up. aldo_did / first_day are set by hand in the Brain and are kept. */
  const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  function flagOf(label, area) {
    const l = String(label || '').trim();
    if (/(?:^|[\s\-(])BT\)?\s*$/i.test(l)) return 'blue_tag';
    if (/(?:[-(]\s*|\s)T\)?\s*$/.test(l)) return 'transfer';
    if (/(?:[-(]\s*|\s)C\)?\s*$/.test(l)) return 'cancel';
    if (/fire\s*up/i.test(area || '')) return 'fire_up';
    return null;
  }
  function labelBase(label, flag) {
    let l = String(label || '').trim().replace(/^\*+\s*/, '');
    if (flag === 'blue_tag' || flag === 'transfer' || flag === 'cancel') l = l.replace(/\s*(?:[-(]\s*|\s)(?:BT|T|C|S)\)?\s*$/i, '');
    else l = l.replace(/\s*[-(]\s*S\)?\s*$/i, '');
    return l.trim();
  }
  function parseSchedule(wb) {
    const sn = wb.SheetNames.filter(n => /cont\s*routes/i.test(n))[0];
    if (!sn) throw new Error('This workbook has no "Cont routes" sheet. Choose the weekly schedule Excel (SCHEDULE_..._to_....xlsx).');
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: null });
    const stops = [], routes = {}, warnings = [];
    let rt = null, prev = null;
    const txt = v => (v == null ? '' : String(v).trim());
    const flush = (p, row2) => {
      for (let d = 0; d < 6; d++) {
        const nm = txt(p.row[1 + 2 * d]);
        if (!nm) continue;
        const pr = p.row[2 + 2 * d];
        const price = typeof pr === 'number' && isFinite(pr) ? pr : (parseMoney(pr));
        const area = row2 ? txt(row2[1 + 2 * d]) || null : null;
        const code = row2 ? txt(row2[2 + 2 * d]) || null : null;
        stops.push({ route_no: p.rt, day: DAYS[d], slot: p.slot, label: nm, price: price == null ? null : price, area, service_code: code, flag: flagOf(nm, area) });
      }
    };
    for (const row of rows) {
      const a = row[0], at = txt(a);
      const m = /^ROUTE\s*#\s*(\d+)\s*(.*)$/i.exec(at);
      if (m) { if (prev) { flush(prev, null); prev = null; } rt = parseInt(m[1], 10); routes[rt] = { name: m[2].replace(/\s+/g, ' ').trim() }; continue; }
      if (rt != null && /^\d+$/.test(at)) { if (prev) flush(prev, null); prev = { rt, slot: parseInt(at, 10), row }; continue; }
      if (prev && at === '') { flush(prev, row); prev = null; }
    }
    if (prev) flush(prev, null);
    if (!stops.length) throw new Error('No stops were found in the Cont routes sheet.');
    const seen = new Set();
    stops.forEach(s => { const k = s.route_no + '|' + s.day + '|' + s.slot; if (seen.has(k)) warnings.push('Duplicate stop ' + k + ' in the file (last one wins).'); seen.add(k); });
    return { stops, routes, warnings };
  }
  function weekFromFilename(fn) {
    const m = /(\d{1,2})[-_.](\d{1,2})[-_.](\d{4})/.exec(fn || '');
    if (!m) return '';
    const iso = m[3] + '-' + String(m[1]).padStart(2, '0') + '-' + String(m[2]).padStart(2, '0');
    if (isNaN(new Date(iso + 'T12:00:00Z'))) return '';
    return weekStart(iso); /* the file starts on Monday; the Brain week is the Sunday before it */
  }

  /* ---------- customer matching (label -> customers) ---------- */
  function buildCustomerIndex(customers) {
    const byName = new Map(), byNameNoNum = new Map(), byAcct = new Map();
    customers.forEach(c => {
      const k = normName(c.name); if (!k) return;
      (byName.get(k) || byName.set(k, []).get(k)).push(c);
      const k2 = k.replace(/\s+\d+$/, '');
      (byNameNoNum.get(k2) || byNameNoNum.set(k2, []).get(k2)).push(c);
      acctSegs(c.account_no).forEach(a => { if (!byAcct.has(a)) byAcct.set(a, c); });
    });
    return { byName, byNameNoNum, byAcct };
  }
  function pickCandidate(list, hint) {
    if (!list || !list.length) return null;
    if (list.length === 1) return list[0];
    if (hint) { const h = list.filter(c => acctSegs(c.account_no).includes(hint) || normName(c.name).endsWith(' ' + hint)); if (h.length === 1) return h[0]; }
    const act = list.filter(c => c.status === 'active');
    return act.length === 1 ? act[0] : null; /* still ambiguous: leave it for a person */
  }
  function matchLabel(label, flag, idx, labelMap) {
    const mem = labelMap && labelMap.get(String(label).trim().toLowerCase());
    if (mem) return { id: mem, how: 'previous week' };
    const base = normName(labelBase(label, flag));
    if (!base) return null;
    let hint = null, c = pickCandidate(idx.byName.get(base));
    if (c) return { id: c.id, how: 'name' };
    const m = /^(.*?)\s+(\d+)$/.exec(base);
    if (m) { hint = m[2]; c = pickCandidate(idx.byNameNoNum.get(m[1]), hint) || pickCandidate(idx.byName.get(m[1]), hint); }
    else c = pickCandidate(idx.byNameNoNum.get(base));
    if (c) return { id: c.id, how: 'name' };
    return null;
  }

  /* ---------- generic table reader for contacts / QuickBooks exports ---------- */
  let xlsxLoading = null;
  function loadXLSX() {
    if (window.XLSX) return Promise.resolve();
    if (xlsxLoading) return xlsxLoading;
    xlsxLoading = new Promise((ok, bad) => {
      const s = document.createElement('script'); s.src = XLSX_URL;
      s.onload = () => ok();
      s.onerror = () => { xlsxLoading = null; bad(new Error('The Excel reader could not load. Check the connection and try again.')); };
      document.head.appendChild(s);
    });
    return xlsxLoading;
  }
  async function readWorkbook(file) {
    await loadXLSX();
    const buf = await file.arrayBuffer();
    try { return XLSX.read(buf, { type: 'array', cellDates: false }); }
    catch (e) {
      if (/password|encrypt/i.test(e.message || '')) throw new Error('This file is password-protected. Open it in Excel, save a copy without a password (or as CSV), and choose that copy.');
      throw new Error('That file could not be read as Excel or CSV (' + (e.message || 'unknown error') + ').');
    }
  }
  const HDR = {
    account: /^(acc(ount)?\.?\s*(no|number|num|#)?\.?|acct\.?\s*(no|#)?\.?|customer\s*(no|number|#|id)\.?|cust\.?\s*(no|#)?|id)$/i,
    name: /^(customer|customer name|name|full name|display name|company|company name|client|customer:job)$/i,
    email: /^(e-?mail|email address|main email|e-?mail address)$/i,
    phone: /^(phone|phone number|main phone|phone numbers|telephone|tel|mobile|cell|primary phone)$/i,
    address: /^(address|street|street address|billing address|bill to|bill to 1|bill address|address 1|service address|ship to)$/i,
    city: /^city$/i,
    balance: /^(balance|balance total|total balance|open balance|current balance|total|a\/r balance|amount due|balance due)$/i,
    num: /^(num|number|invoice|invoice #|invoice no\.?|doc number|ref no\.?|no\.)$/i,
    date: /^(date|invoice date|txn date|transaction date)$/i,
    due: /^(due date|due)$/i,
    amount: /^(amount|original amount|orig\.? amount|total amount|invoice total)$/i,
    memo: /^(memo|description|memo\/description)$/i
  };
  function readTable(wb, need, opts) {
    for (const sn of wb.SheetNames) {
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: null });
      for (let i = 0; i < Math.min(rows.length, 25); i++) {
        const cells = rows[i].map(c => String(c == null ? '' : c).trim());
        const map = {};
        cells.forEach((h, ci) => { for (const k in HDR) { if (!(k in map) && h && HDR[k].test(h)) map[k] = ci; } });
        /* A/R Aging Summary: first header cell is blank (it holds the customer names) */
        if (opts && opts.firstColName && !('name' in map) && 'balance' in map && !cells[0]) map.name = 0;
        if (need.every(k => k in map)) return { sheet: sn, map, headerRow: i, rows: rows.slice(i + 1), headers: cells };
      }
    }
    return null;
  }
  const cell = (r, map, k) => (k in map ? (r[map[k]] == null ? '' : r[map[k]]) : '');

  /* ---------- state ---------- */
  const S = { me: null, sb: null, W: null, today: null, ctx: null, data: {}, logs: [], err: {}, PV: {}, busy: {}, claudeOpen: {}, notes: {} };

  /* ---------- feed definitions ---------- */
  const isDispatch = me => !!me && ['daniel', 'david'].includes(String(me.username || '').toLowerCase());
  const isOffice = me => !!me && !!me.office;

  function weeklyRule(ctx, lastTs) {
    const d = etDate(lastTs);
    if (!d) return { state: 'needed', why: 'Nothing recorded yet.' };
    if (d >= ctx.W) return { state: 'ok', why: 'Loaded this week (' + fmtDay(d) + ').' };
    if (d < addDays(ctx.W, -7) || ctx.dow >= 4) return { state: 'overdue', why: 'Last loaded ' + fmtDay(d) + '; nothing this week yet.' };
    return { state: 'needed', why: 'Last loaded ' + fmtDay(d) + '; nothing this week yet.' };
  }
  function lastWorkClose(ctx) { /* most recent weekday 6 PM Eastern that has already passed, as a date string */
    let d = ctx.today;
    if (ctx.dow >= 1 && ctx.dow <= 5 && ctx.hour >= 18) return d;
    d = addDays(d, -1);
    while ([0, 6].includes(dowOf(d))) d = addDays(d, -1);
    return d;
  }
  const FEEDS = [
    {
      key: 'schedule', title: 'Weekly route schedule', icon: 'S',
      desc: 'The schedule Excel (the file with the Cont routes sheet). Every stop with its day, slot, price, area, service and flag. The CRM, Route Planner, Pool Boys dashboard, WhatsApp picker and the Chemical Tally all read it.',
      table: 'route_stops', who: 'Only Daniel and David can write the schedule (database rule can_dispatch).',
      rule: 'Up to date once the Brain has a schedule week starting on or after this Sunday. Needed Sunday to Tuesday, overdue from Wednesday.',
      app: { href: '../brain/', label: 'Open Brain (edit schedule)' }, app2: { href: '../tally/', label: 'Open Chemical Tally' },
      can: isDispatch, cantMsg: 'Your sign-in cannot write the schedule. Daniel or David loads it (the database only allows them).',
      import: 'schedule',
      async load(sb) {
        const r = await sb.from('v_route_summary').select('week_of,stops,pools,income').order('week_of', { ascending: false }).limit(200);
        if (r.error) throw r.error;
        const weeks = {};
        r.data.forEach(x => { const w = weeks[x.week_of] || (weeks[x.week_of] = { week: x.week_of, stops: 0, pools: 0, income: 0 }); w.stops += +x.stops; w.pools += +x.pools; w.income += +x.income; });
        const list = Object.values(weeks).sort((a, b) => (a.week < b.week ? 1 : -1));
        return { weeks: list, latest: list[0] || null };
      },
      fresh(ctx, d) {
        if (!d.latest) return { state: 'needed', why: 'No schedule loaded.' };
        const w = d.latest.week;
        if (w >= ctx.W) return { state: 'ok', why: 'Schedule for the week of ' + fmtDay(w) + ' is loaded.' };
        return { state: ctx.dow >= 3 || w < addDays(ctx.W, -7) ? 'overdue' : 'needed', why: 'Latest loaded week starts ' + fmtDay(w) + '. This week starts ' + fmtDay(ctx.W) + '.' };
      },
      last(d) { return d.latest ? 'Week of ' + fmtDay(d.latest.week) + ' · ' + num(d.latest.stops) + ' stops · ' + num(d.latest.pools) + ' pools · ' + money(d.latest.income) + ' a week' : 'none'; }
    },
    {
      key: 'contacts', title: 'Customer contacts', icon: 'C',
      desc: 'A contacts export (Excel or CSV) with account number or name plus email, phone, address and city. Fills blanks and shows changes for you to approve. The CRM keeps its own notes, status, rate and service level; those are never touched.',
      table: 'customers', who: 'Office access can update customers.',
      rule: 'Up to date once contacts were imported (or marked done) since this Sunday. Overdue if nothing for 7 days, or from Thursday.',
      app: { href: '../crm/', label: 'Open CRM' }, can: isOffice, cantMsg: 'Needs Office access.', import: 'contacts',
      async load(sb) {
        const r = await sb.from('customers').select('id', { count: 'exact', head: true });
        if (r.error) throw r.error;
        const l = await sb.from('customers').select('updated_at').order('updated_at', { ascending: false }).limit(1);
        return { count: r.count, lastEdit: l.data && l.data[0] && l.data[0].updated_at };
      },
      fresh(ctx, d, logs) { const li = lastImportTs(logs, 'contacts'); return li ? weeklyRule(ctx, li) : { state: ctx.dow >= 4 ? 'overdue' : 'needed', why: 'No contacts import has been recorded from this page yet.' }; },
      last(d, logs) { const li = lastImportTs(logs, 'contacts'); return num(d.count) + ' customers · last contacts import ' + (li ? agoText(li) : 'not recorded') + ' · last customer edit ' + agoText(d.lastEdit); }
    },
    {
      key: 'board', title: 'Inbox chalkboard (Outlook)', icon: 'B',
      desc: 'Open to-dos from the info@drpool.us inbox. The hourly task checks Outlook and writes the board; the 6:30 AM task also emails the overview.',
      table: 'chalkboard_items, board_meta', who: 'Written by the scheduled Claude tasks (they use the Outlook connector). A web page cannot read Outlook.',
      rule: 'Up to date if the board was refreshed in the last 3 hours during weekday working hours (7 AM to 6 PM Eastern), or since the last weekday 6 PM otherwise. Otherwise overdue.',
      app: { href: '../board/', label: 'Open Chalkboard' }, claude: 'board',
      async load(sb) {
        const m = await sb.from('board_meta').select('value,updated_at').eq('key', 'board').maybeSingle();
        const o = await sb.from('chalkboard_items').select('id', { count: 'exact', head: true }).eq('done', false);
        if (m.error) throw m.error;
        const v = m.data && m.data.value || {};
        return { updatedAt: v.updatedAt || (m.data && m.data.updated_at) || null, open: o.count };
      },
      fresh(ctx, d) {
        if (!d.updatedAt) return { state: 'overdue', why: 'The board has never been refreshed.' };
        const ageH = (NOW() - new Date(d.updatedAt)) / 3.6e6;
        const working = ctx.dow >= 1 && ctx.dow <= 5 && ctx.hour >= 7 && ctx.hour < 18;
        if (working) return ageH <= 3 ? { state: 'ok', why: 'Refreshed ' + agoText(d.updatedAt) + '.' } : { state: 'overdue', why: 'Last refresh ' + agoText(d.updatedAt) + '; it should refresh hourly on weekdays.' };
        const close = lastWorkClose(ctx);
        return etDate(d.updatedAt) >= close ? { state: 'ok', why: 'Refreshed ' + agoText(d.updatedAt) + ' (outside working hours).' } : { state: 'overdue', why: 'Last refresh ' + agoText(d.updatedAt) + '.' };
      },
      last(d) { return 'Refreshed ' + agoText(d.updatedAt) + ' · ' + num(d.open) + ' open items'; }
    },
    {
      key: 'qb_customers', title: 'QuickBooks customers and A/R balances', icon: 'Q',
      desc: 'Who owes what. Import a QuickBooks report as CSV or Excel (Customer Balance Summary, A/R Aging Summary or Customer Contact List with balance). Updates the billing line on every customer in the CRM and Brain.',
      table: 'qb_customers (+ import_batches)', who: 'Office access (a new Office-only write rule was added for this page).',
      rule: 'Up to date once imported (or marked done) since this Sunday. Overdue if nothing for 7 days, or from Thursday.',
      app: { href: '../crm/', label: 'Open CRM' }, can: isOffice, cantMsg: 'Needs Office access.', import: 'qb_customers', claude: 'qb_customers',
      async load(sb) {
        const r = await sb.from('qb_customers').select('balance,imported_at').limit(5000);
        if (r.error) throw r.error;
        let last = null, owe = 0, n = 0;
        r.data.forEach(x => { if (x.imported_at && (!last || x.imported_at > last)) last = x.imported_at; if (+x.balance > 0) { owe += +x.balance; n++; } });
        return { count: r.data.length, last, owe, nOwe: n };
      },
      fresh(ctx, d, logs) { return weeklyRule(ctx, maxTs(d.last, lastImportTs(logs, 'qb_customers'))); },
      last(d) { return num(d.count) + ' customers · ' + num(d.nOwe) + ' owe money (' + money(d.owe) + ') · loaded ' + agoText(d.last); }
    },
    {
      key: 'qb_invoices', title: 'QuickBooks open invoices', icon: 'I',
      desc: 'Open invoices from QuickBooks (Open Invoices report as CSV or Excel). Invoices that are no longer open are set to a $0 balance, never deleted.',
      table: 'qb_invoices (+ import_batches)', who: 'Office access (a new Office-only write rule was added for this page).',
      rule: 'Same as the QuickBooks customers feed: needed once a week, overdue from Thursday.',
      app: { href: '../crm/', label: 'Open CRM' }, can: isOffice, cantMsg: 'Needs Office access.', import: 'qb_invoices', claude: 'qb_invoices',
      async load(sb) {
        const r = await sb.from('qb_invoices').select('balance,imported_at').limit(5000);
        if (r.error) throw r.error;
        let last = null, open = 0, tot = 0;
        r.data.forEach(x => { if (x.imported_at && (!last || x.imported_at > last)) last = x.imported_at; if (+x.balance > 0) { open++; tot += +x.balance; } });
        return { count: r.data.length, last, open, tot };
      },
      fresh(ctx, d, logs) { return weeklyRule(ctx, maxTs(d.last, lastImportTs(logs, 'qb_invoices'))); },
      last(d) { return num(d.count) + (d.count === 1 ? ' invoice stored · ' : ' invoices stored · ') + num(d.open) + ' open (' + money(d.tot) + ') · loaded ' + agoText(d.last); }
    },
    {
      key: 'qb_payments', title: 'QuickBooks payments', icon: 'P', notSetUp: true,
      desc: 'Customer payments received. The table exists (qb_payments) but is empty and no import format has been agreed yet.',
      table: 'qb_payments', who: 'Not set up: no write rule exists for this table.',
      needs: 'Needs: (1) Daniel picks the QuickBooks report to use (for example Customer Payments or Deposit Detail) and sends one sample export; (2) an Office-only insert/update rule on qb_payments; (3) a parser. Until then the weekly A/R balances cover who owes what.',
      rule: 'Not tracked until it is set up.', app: null,
      async load(sb) { const r = await sb.from('qb_payments').select('qb_id', { count: 'exact', head: true }); if (r.error) throw r.error; return { count: r.count }; },
      fresh() { return { state: 'na', why: 'Import not set up.' }; },
      last(d) { return num(d.count) + ' rows stored'; }
    },
    {
      key: 'biller_genie', title: 'Biller Genie (autopay and payments)', icon: 'G', notSetUp: true,
      desc: 'Autopay flags and card payments from Biller Genie. Tables bg_customers and bg_payments exist and are empty.',
      table: 'bg_customers, bg_payments', who: 'Not set up: no write rule and no export format.',
      needs: 'Needs: a sample Biller Genie export (customers with autopay, and payments), an Office-only write rule on both tables, and a parser. Listed as a future feed in the Brain brief.',
      rule: 'Not tracked until it is set up.', app: null,
      async load(sb) { const r = await sb.from('bg_customers').select('bg_id', { count: 'exact', head: true }); if (r.error) throw r.error; return { count: r.count }; },
      fresh() { return { state: 'na', why: 'Import not set up.' }; },
      last(d) { return num(d.count) + ' customers stored' }
    },
    {
      key: 'gps', title: 'OneStepGPS weekly miles', icon: 'T',
      desc: 'Miles, stops, first-out and last-back times and idle minutes per vehicle per day, one week behind. Feeds the Pool Boys dashboard.',
      table: 'gps_daily', who: 'Only Daniel and David can write it (can_dispatch), and the data comes from OneStepGPS through Claude in Chrome.',
      rule: 'The Saturday task loads Monday to Friday of the week before last. Up to date if the latest day is on or after that Friday; overdue if more than 7 days behind it.',
      app: { href: 'https://track.onestepgps.com', label: 'Open OneStepGPS', ext: true }, claude: 'gps',
      async load(sb) {
        const l = await sb.from('gps_daily').select('day').order('day', { ascending: false }).limit(1);
        if (l.error) throw l.error;
        const day = l.data && l.data[0] && l.data[0].day;
        let veh = 0;
        if (day) { const v = await sb.from('gps_daily').select('vehicle_id').eq('day', day); veh = v.data ? v.data.length : 0; }
        return { day, veh };
      },
      fresh(ctx, d) {
        let sat = ctx.today; while (dowOf(sat) !== 6) sat = addDays(sat, -1);
        const expected = addDays(sat, -8);
        if (!d.day) return { state: 'needed', why: 'No GPS days stored.' };
        if (d.day >= expected) return { state: 'ok', why: 'Latest day ' + fmtDay(d.day) + ' covers the expected week (through ' + fmtDay(expected) + ').' };
        return { state: daysBetween(d.day, expected) > 7 ? 'overdue' : 'needed', why: 'Latest day ' + fmtDay(d.day) + '; expected data through ' + fmtDay(expected) + '.' };
      },
      last(d) { return d.day ? 'Latest day ' + fmtDay(d.day) + ' · ' + d.veh + ' vehicles that day' : 'none'; }
    },
    {
      key: 'supplies', title: 'SCP and Proline invoices', icon: 'V',
      desc: 'Chemical supplier invoices by route (SCP/Pool360 and Proline). Invoices are added in the Chemical Tally (Claude reads the PDFs and phone orders); price and backorder alerts are calculated there.',
      table: 'supplier_invoices, supplier_invoice_lines', who: 'Office access in the tally. PDFs are read by Claude, so the staff page has no PDF import.',
      rule: 'Up to date if the newest invoice is 7 days old or less; needed up to 14 days; overdue beyond that.',
      app: { href: '../tally/', label: 'Open Chemical Tally (add invoices)' }, claude: 'supplies',
      async load(sb) {
        const l = await sb.from('supplier_invoices').select('invoice_date,supplier,invoice_no').order('invoice_date', { ascending: false }).limit(1);
        if (l.error) throw l.error;
        const c = await sb.from('supplier_invoices').select('id', { count: 'exact', head: true });
        const p = await sb.from('supplier_invoices').select('id', { count: 'exact', head: true }).eq('source', 'phone');
        const x = l.data && l.data[0];
        return { day: x && x.invoice_date, no: x && x.invoice_no, sup: x && x.supplier, count: c.count, phone: p.count };
      },
      fresh(ctx, d) {
        if (!d.day) return { state: 'needed', why: 'No invoices stored.' };
        const age = daysBetween(d.day, ctx.today);
        return { state: age <= 7 ? 'ok' : age <= 14 ? 'needed' : 'overdue', why: 'Newest invoice is ' + fmtDay(d.day) + ' (' + age + ' days ago).' };
      },
      last(d) { return d.day ? 'Newest ' + esc(d.sup || '') + ' ' + esc(d.no || '') + ' on ' + fmtDay(d.day) + ' · ' + num(d.count) + ' invoices · ' + num(d.phone) + ' phone orders not yet matched to a real invoice' : 'none'; },
      lastHtml: true
    },
    {
      key: 'whatsapp', title: 'WhatsApp route chats', icon: 'W',
      desc: 'Tech reports from the route group chats (problems, photos, which pool). Read from WhatsApp Web by Claude in Chrome (the WhatsApp chalkboard skill) and the WhatsApp extension.',
      table: 'wa_threads, wa_messages', who: 'Written through Claude in Chrome or the Dr. Pool WhatsApp extension. A web page cannot read WhatsApp.',
      rule: 'Up to date if a thread changed in the last 3 days; needed up to 7 days; overdue beyond that.',
      app: { href: '../whatsapp/', label: 'Open WhatsApp board' }, claude: 'whatsapp',
      async load(sb) {
        const l = await sb.from('wa_threads').select('updated_at').order('updated_at', { ascending: false }).limit(1);
        if (l.error) throw l.error;
        const o = await sb.from('wa_threads').select('id', { count: 'exact', head: true }).eq('done', false);
        return { last: l.data && l.data[0] && l.data[0].updated_at, open: o.count };
      },
      fresh(ctx, d) {
        if (!d.last) return { state: 'needed', why: 'No threads stored.' };
        const age = (NOW() - new Date(d.last)) / 864e5;
        return { state: age <= 3 ? 'ok' : age <= 7 ? 'needed' : 'overdue', why: 'Latest thread change ' + agoText(d.last) + '.' };
      },
      last(d) { return 'Latest thread change ' + agoText(d.last) + ' · ' + num(d.open) + ' not handled' }
    }
  ];
  const FEED = Object.fromEntries(FEEDS.map(f => [f.key, f]));
  const maxTs = (a, b) => (!a ? b : !b ? a : (a > b ? a : b));
  const lastImportTs = (logs, key) => { const x = logs.find(l => l.feed === key && l.kind === 'imported'); return x ? x.created_at : null; };

  /* ---------- prompts for the things only Claude can do ---------- */
  function promptFor(kind) {
    const W = S.W;
    const logSql = (feed, note) => 'Then record it: insert into public.feeder_log (feed, week_of, kind, note, row_count, created_by) values (\'' + feed + '\', \'' + W + '\', \'claude_run\', \'' + note + '\', <rows written>, \'claude\');';
    const common = 'Supabase project id ' + PROJECT + ' (load mcp__Supabase__* with ToolSearch; use execute_sql, dollar-quote text, batch writes, never DELETE, never alter tables). ';
    const P = {
      board: 'Run the "Dr. Pool hourly board refresh (Supabase)" task steps now: re-check every open row in public.chalkboard_items against Outlook (shared info@drpool.us mailbox, Microsoft 365 connector, read only), add new emails from Inbox, APPROVED ESTIMATES and Dr Pool Receipts, and upsert board_meta key \'board\'. ' + common + logSql('board', 'manual board refresh'),
      qb_customers: 'Use the QuickBooks connector (read only) to get the customer A/R balances: qbo_accounting_get_ar_aging_summary (and qbo_contact_search_customer if you need names). Save them into public.qb_customers in ' + common + 'Match existing rows by account_no first, then by display_name; update balance and imported_at only (put the old balance in raw->prev_balance); insert unmatched customers only when an account number is known; create one public.import_batches row (source \'quickbooks\', report_type \'ar_aging\', file_name \'connector ' + W + '\') and set batch_id. List customers that have a balance in QuickBooks but no account number, and customers I have with a balance that QuickBooks no longer shows (do not zero them without asking). ' + logSql('qb_customers', 'A/R balances via connector'),
      qb_invoices: 'Use the QuickBooks connector (read only): qbo_sales_get_invoices for invoices with an open balance. Upsert into public.qb_invoices (qb_id = \'QBO-INV-\' || doc_number, qb_customer_id, doc_number, txn_date, due_date, total, balance, customer_name, memo, imported_at, batch_id) in ' + common + 'Create one import_batches row first. Invoices that were open before but are not returned now: set balance 0 (never delete). If the connector\'s customers do not match the Desktop account numbers, stop and tell me instead of guessing. ' + logSql('qb_invoices', 'open invoices via connector'),
      gps: 'Run the "Dr. Pool weekly GPS update (week behind)" steps now: open OneStepGPS (https://track.onestepgps.com) in my Chrome with Claude in Chrome, read the History for the 14 vehicles for Monday to Friday of the week that is two weeks back, and save them into public.gps_daily (vehicle_id, day, miles, stops, out_time, back_time, engine_on_min, idle_min) with ON CONFLICT (vehicle_id, day) DO UPDATE in ' + common + 'If it shows the login page, stop and tell me to sign in. ' + logSql('gps', 'weekly GPS'),
      supplies: 'Run the "Dr. Pool weekly SCP/Pool360 + Proline two-way invoice check" now (read only) and tell me which vendor invoices are not in the Chemical Tally yet, so I can add them in the tally (https://drpoolcompany.github.io/dr.-pool-crm/tally/) or in the Claude SCP Chemical Tally. ' + common + 'Use Claude in Chrome with my already signed-in Pool360 and Proline sessions; never type passwords. ' + logSql('supplies', 'two-way invoice check'),
      whatsapp: 'Run the WhatsApp chalkboard skill: read the tech route-group chats in WhatsApp Web with Claude in Chrome (my signed-in session), save new reports into public.wa_threads / public.wa_messages in ' + common + 'Skip photos beyond photo_notes and never store customer phone numbers in wa_training_examples. ' + logSql('whatsapp', 'WhatsApp chats')
    };
    return P[kind] || '';
  }

  /* ---------- data access ---------- */
  async function fetchAll(q, cols, apply) {
    const out = []; let from = 0;
    for (;;) {
      let b = S.sb.from(q).select(cols); if (apply) b = apply(b);
      const r = await b.range(from, from + 999);
      if (r.error) throw r.error;
      out.push(...r.data);
      if (r.data.length < 1000) break;
      from += 1000;
    }
    return out;
  }
  async function logEntry(feed, kind, note, rowCount, detail, weekOf) {
    const row = { feed, week_of: weekOf || S.W, kind, note: note || null, row_count: rowCount == null ? null : rowCount, detail: detail || null, created_by: S.me.username || S.me.email };
    const r = await S.sb.from('feeder_log').insert(row);
    if (r.error) throw new Error('Could not record that: ' + r.error.message);
  }
  async function backup(feed, week, rows) {
    if (!rows || !rows.length) return;
    const r = await S.sb.from('feeder_backups').insert({ feed, week_of: week || null, row_count: rows.length, data: rows, created_by: S.me.username || S.me.email });
    if (r.error) throw new Error('Could not save the backup of the rows being replaced, so nothing was changed: ' + r.error.message);
  }
  async function writeBatches(table, rows, onConflict, label) {
    let done = 0;
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const r = await S.sb.from(table).upsert(chunk, { onConflict }).select(onConflict.split(',')[0]);
      if (r.error) throw new Error((label || table) + ': ' + r.error.message + ' (' + done + ' of ' + rows.length + ' written before this; running the import again is safe).');
      if (!r.data || r.data.length !== chunk.length) throw new Error((label || table) + ': the database accepted ' + (r.data ? r.data.length : 0) + ' of ' + chunk.length + ' rows (permission?). ' + done + ' written before this; running the import again is safe.');
      done += chunk.length;
    }
    return done;
  }

  /* ---------- load everything ---------- */
  async function loadAll() {
    const n = etParts(NOW());
    S.today = n.date; S.W = weekStart(n.date);
    S.ctx = { today: n.date, dow: n.dow, hour: n.hour, W: S.W };
    const lr = await S.sb.from('feeder_log').select('*').order('created_at', { ascending: false }).limit(150);
    S.logs = lr.error ? [] : lr.data;
    S.logErr = lr.error ? lr.error.message : null;
    await Promise.all(FEEDS.map(async f => {
      try { S.data[f.key] = await f.load(S.sb); S.err[f.key] = null; }
      catch (e) { S.data[f.key] = null; S.err[f.key] = e.message || String(e); }
    }));
  }
  function statusOf(f) {
    if (S.err[f.key]) return { state: 'na', why: 'Could not read: ' + S.err[f.key], label: 'Unavailable' };
    let r = f.fresh(S.ctx, S.data[f.key], S.logs);
    const mark = S.logs.find(l => l.feed === f.key && l.week_of === S.W && (l.kind === 'done' || l.kind === 'skip'));
    if (r.state !== 'ok' && r.state !== 'na' && mark) {
      return { state: 'ok', why: (mark.kind === 'skip' ? 'Skipped this week' : 'Marked done this week') + ' by ' + (mark.created_by || '?') + (mark.note ? ': ' + mark.note : '') + '. (' + r.why + ')', label: mark.kind === 'skip' ? 'Skipped this week' : 'Marked done' };
    }
    const label = { ok: 'Up to date', needed: 'Needed this week', overdue: 'Overdue', na: f.notSetUp ? 'Import not set up' : 'n/a' }[r.state];
    return { ...r, label };
  }

  /* ---------- rendering ---------- */
  const app = () => document.getElementById('app');
  function render() {
    const sts = FEEDS.map(f => ({ f, st: statusOf(f) }));
    const c = k => sts.filter(x => x.st.state === k).length;
    const wk = S.W;
    app().innerHTML = `<div class="top"><div><h1>Feed the Brain</h1>
      <div class="sub">Week being loaded: <b>Sunday ${esc(fmtDay(wk))} to Saturday ${esc(fmtDay(addDays(wk, 6)))}</b> (Brain weeks start on Sunday). Signed in as ${esc(S.me.name)}${S.me.office ? ' (Office)' : ''}${isDispatch(S.me) ? ', can load the schedule' : ''}.</div></div>
      <button class="o" id="rf" type="button">Refresh status</button></div>
      <div class="sum"><span class="chip overdue">${c('overdue')} overdue</span><span class="chip needed">${c('needed')} needed this week</span><span class="chip ok">${c('ok')} up to date</span><span class="chip na">${c('na')} not tracked</span></div>
      <p class="sub">Each card shows when its data was last loaded, the rule it is judged by, and a button to load it. Files are read in your browser, previewed, and only written when you press Confirm. Anything that needs Outlook, QuickBooks, OneStepGPS or WhatsApp can only be refreshed through Claude: copy the prompt and paste it into Claude (a web page cannot reach those connectors).</p>
      ${S.logErr ? `<div class="msg err">The feeder log could not be read (${esc(S.logErr)}). Status still works; Mark done and Skip will not save until this is fixed.</div>` : ''}
      <div class="cards" id="cards">${sts.map(x => card(x.f, x.st)).join('')}</div>`;
    document.getElementById('rf').onclick = refresh;
  }
  function card(f, st) {
    const d = S.data[f.key], key = f.key;
    const can = f.can ? f.can(S.me) : false;
    const last = d ? (f.lastHtml ? f.last(d, S.logs) : esc(f.last(d, S.logs))) : '-';
    const flog = S.logs.filter(l => l.feed === key).slice(0, 4);
    const pv = S.PV[key];
    const claudeOpen = S.claudeOpen[key];
    return `<section class="card ${st.state}" data-feed="${key}" aria-labelledby="h-${key}">
      <h2 id="h-${key}"><span>${esc(f.title)}</span><span class="badge ${st.state}">${esc(st.label)}</span></h2>
      <p class="sub" style="margin:4px 0 0">${esc(f.desc)}</p>
      <dl class="kv"><dt>Status</dt><dd>${esc(st.why)}</dd><dt>Last data</dt><dd>${last}</dd><dt>Lands in</dt><dd>${esc(f.table)}</dd><dt>Who can load</dt><dd>${esc(f.who)}</dd></dl>
      <div class="rule">Rule: ${esc(f.rule)}</div>
      ${f.notSetUp ? `<div class="msg info"><b>Import not set up.</b> ${esc(f.needs)}</div>` : ''}
      <div class="row">
        ${f.import ? (can ? `<label class="btn" for="file-${key}" tabindex="0" role="button">${S.busy[key] ? 'Working...' : 'Choose file to import'}</label><input type="file" id="file-${key}" data-act="file" data-feed="${key}" accept=".xlsx,.xlsm,.xls,.csv,.tsv,.txt" hidden>` : `<button type="button" disabled title="${esc(f.cantMsg)}">Import (no access)</button><span class="sub">${esc(f.cantMsg)}</span>`) : ''}
        ${f.claude ? `<button type="button" class="o" data-act="claude" data-feed="${key}">${claudeOpen ? 'Hide' : 'Run in Claude'}</button>` : ''}
        ${f.app ? `<a class="btn o" href="${esc(f.app.href)}" ${f.app.ext ? 'target="_blank" rel="noopener"' : ''}>${esc(f.app.label)}</a>` : ''}
        ${f.app2 ? `<a class="btn o" href="${esc(f.app2.href)}">${esc(f.app2.label)}</a>` : ''}
      </div>
      ${f.claude && claudeOpen ? claudeBox(f) : ''}
      ${pv ? previewHtml(key, pv) : ''}
      ${!f.notSetUp ? `<div class="row"><input class="note" type="text" maxlength="300" placeholder="Note (optional), e.g. who sent it or why skipped" data-note="${key}" value="${esc(S.notes[key] || '')}" aria-label="Note for ${esc(f.title)}">
        <button type="button" class="o" data-act="done" data-feed="${key}">Mark done this week</button><button type="button" class="o" data-act="skip" data-feed="${key}">Skip this week</button></div>` : ''}
      ${flog.length ? `<details><summary>Recent activity (${flog.length})</summary><ul style="margin:6px 0;padding-left:18px">${flog.map(l => `<li>${esc(l.kind === 'claude_run' ? 'Claude run' : l.kind)} · ${esc(agoText(l.created_at))} · ${esc(l.created_by || '')}${l.row_count != null ? ' · ' + num(l.row_count) + ' rows' : ''}${l.note ? ' · ' + esc(l.note) : ''}</li>`).join('')}</ul></details>` : ''}
    </section>`;
  }
  function claudeBox(f) {
    const p = promptFor(f.claude);
    return `<div class="panel"><h3>Claude only: ${esc(f.title)}</h3>
      <div class="sub">A web page cannot call the ${f.claude === 'gps' ? 'OneStepGPS site' : f.claude === 'whatsapp' ? 'WhatsApp Web session' : f.claude === 'supplies' ? 'vendor sites' : f.claude === 'board' ? 'Outlook connector' : 'QuickBooks connector'}. Copy this into Claude (desktop app or claude.ai with the connectors on). It runs under your sign-ins and records itself in the log. Scheduled tasks may also be doing this on their own; this is the manual run.</div>
      <pre class="prompt" id="pr-${f.key}">${esc(p)}</pre>
      <div class="row"><button type="button" data-act="copy" data-feed="${f.key}">Copy prompt</button><button type="button" class="o" data-act="ran" data-feed="${f.key}">I ran it (log it)</button><span class="sub" id="cp-${f.key}"></span></div></div>`;
  }

  /* ---------- previews ---------- */
  function previewHtml(key, pv) {
    if (pv.loading) return `<div class="panel"><h3>${esc(pv.title || 'Reading file')}</h3><div class="sub">${esc(pv.loading)}</div></div>`;
    if (pv.error) return `<div class="panel"><div class="msg err">${esc(pv.error)}</div><div class="row"><button class="o" type="button" data-act="cancel" data-feed="${key}">Close</button></div></div>`;
    if (pv.done) return `<div class="panel"><div class="msg ok">${esc(pv.done)}</div><div class="row"><button class="o" type="button" data-act="cancel" data-feed="${key}">Close</button></div></div>`;
    return `<div class="panel"><h3>Preview: ${esc(pv.title)}</h3>
      ${pv.controls || ''}
      <div class="stats">${pv.stats.map(s => `<span class="stat ${s.cls || ''}"><b>${esc(s.n)}</b> ${esc(s.l)}</span>`).join('')}</div>
      ${pv.warnings && pv.warnings.length ? `<div class="msg info"><b>Check these:</b><ul style="margin:4px 0;padding-left:18px">${pv.warnings.slice(0, 12).map(w => `<li>${esc(w)}</li>`).join('')}${pv.warnings.length > 12 ? `<li>and ${pv.warnings.length - 12} more</li>` : ''}</ul></div>` : ''}
      ${pv.table ? `<div class="tw">${pv.table}</div>` : ''}
      ${pv.msg ? `<div class="msg ${pv.msgCls || 'info'}">${esc(pv.msg)}</div>` : ''}
      <div class="row"><button type="button" data-act="confirm" data-feed="${key}" ${pv.busy || !pv.canConfirm ? 'disabled' : ''}>${pv.busy ? 'Writing...' : esc(pv.confirmLabel || 'Confirm and write')}</button><button class="o" type="button" data-act="cancel" data-feed="${key}" ${pv.busy ? 'disabled' : ''}>Cancel (nothing is written)</button></div></div>`;
  }
  const tbl = (head, rows) => `<table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

  /* ---------- importer: schedule ---------- */
  async function prepSchedule(file) {
    const wb = await readWorkbook(file);
    const parsed = parseSchedule(wb);
    const pv = { title: 'schedule Excel ' + file.name, file: file.name, parsed, week: weekFromFilename(file.name) || S.W, removeOn: false };
    await buildScheduleDiff(pv);
    return pv;
  }
  async function buildScheduleDiff(pv) {
    const week = pv.week, parsed = pv.parsed, warnings = [...parsed.warnings];
    pv.canConfirm = false;
    if (dowOf(week) !== 0) warnings.push('The week must start on a Sunday (the Brain stores weeks by their Sunday). ' + fmtDay(week) + ' is a ' + DOW[dowOf(week)] + '.');
    const [techs, existing, customers, weeks] = await Promise.all([
      S.sb.from('technicians').select('id,route_no'),
      fetchAll('route_stops', 'id,week_of,route_no,technician_id,day,slot,customer_id,label,price,area,service_code,flag', b => b.eq('week_of', week)),
      fetchAll('customers', 'id,name,account_no,status'),
      S.sb.from('v_route_summary').select('week_of').order('week_of', { ascending: false }).limit(60)
    ]);
    if (techs.error) throw techs.error;
    const techBy = {}; techs.data.forEach(t => { if (t.route_no != null) techBy[t.route_no] = t.id; });
    /* labels seen in the two most recent loaded weeks keep their customer link */
    const labelMap = new Map();
    const others = [...new Set((weeks.data || []).map(x => x.week_of))].filter(w => w !== week).slice(0, 2);
    for (const w of others.reverse()) {
      const rows = await fetchAll('route_stops', 'label,customer_id', b => b.eq('week_of', w).not('customer_id', 'is', null));
      rows.forEach(r => labelMap.set(String(r.label).trim().toLowerCase(), r.customer_id));
    }
    const idx = buildCustomerIndex(customers);
    const ex = new Map(existing.map(r => [r.route_no + '|' + r.day + '|' + r.slot, r]));
    const fileKeys = new Set(), inserts = [], updates = [], same = [], unmatched = [], noTech = new Set(), flags = { blue_tag: 0, transfer: 0, cancel: 0, fire_up: 0 };
    const byRoute = {};
    const seenKey = new Map();
    parsed.stops.forEach(s => seenKey.set(s.route_no + '|' + s.day + '|' + s.slot, s));
    for (const s of seenKey.values()) {
      const k = s.route_no + '|' + s.day + '|' + s.slot; fileKeys.add(k);
      const old = ex.get(k);
      const tech = techBy[s.route_no] || null; if (!tech) noTech.add(s.route_no);
      let flag = s.flag || (old && (old.flag === 'aldo_did' || old.flag === 'first_day') ? old.flag : null);
      if (flag && flags[flag] != null) flags[flag]++;
      let cid = old ? old.customer_id : null;
      if (!old || String(old.label).trim() !== s.label || !cid) {
        const m = matchLabel(s.label, s.flag, idx, labelMap);
        if (m) cid = m.id; else if (!old || String(old.label).trim() !== s.label) cid = null;
      }
      if (!cid && s.price != null && s.price > 0) unmatched.push(s);
      const row = { week_of: week, route_no: s.route_no, technician_id: tech, day: s.day, slot: s.slot, customer_id: cid, label: s.label, price: s.price, area: s.area, service_code: s.service_code, flag };
      const R = byRoute[s.route_no] || (byRoute[s.route_no] = { stops: 0, pools: 0, income: 0 });
      R.stops++; if ((s.price || 0) > 0) R.pools++; R.income += s.price || 0;
      if (!old) { inserts.push(row); continue; }
      const diffs = [];
      const cmp = (f, a, b) => { if (String(a == null ? '' : a).trim() !== String(b == null ? '' : b).trim()) diffs.push([f, a, b]); };
      cmp('label', old.label, row.label);
      if ((old.price == null) !== (row.price == null) || (old.price != null && Math.abs(+old.price - +row.price) > 0.001)) diffs.push(['price', old.price, row.price]);
      cmp('area', old.area, row.area); cmp('service_code', old.service_code, row.service_code); cmp('flag', old.flag, row.flag);
      if ((old.technician_id || null) !== (row.technician_id || null)) diffs.push(['technician', old.technician_id, row.technician_id]);
      if ((old.customer_id || null) !== (row.customer_id || null)) diffs.push(['customer', old.customer_id ? 'linked' : 'none', row.customer_id ? 'linked' : 'none']);
      if (diffs.length) updates.push({ row, old, diffs }); else same.push(row);
    }
    const removed = existing.filter(r => !fileKeys.has(r.route_no + '|' + r.day + '|' + r.slot));
    if (noTech.size) warnings.push('No technician found for route ' + [...noTech].sort((a, b) => a - b).join(', ') + '. Those stops are saved without a technician (as route 0 Geffet is today).');
    if (unmatched.length) warnings.push(unmatched.length + ' priced stops have no matching customer (they are saved with the name only, like before): ' + unmatched.slice(0, 6).map(s => s.label).join('; ') + (unmatched.length > 6 ? '...' : ''));
    if (existing.length) warnings.push('This week already has ' + existing.length + ' stops. Only the ' + (inserts.length + updates.length) + ' new or changed ones are written, and the ' + existing.length + ' current rows are backed up first.');
    if (removed.length) warnings.push(removed.length + ' stops are in the Brain for this week but not in the file (kept unless you tick the box below).');
    if (!(parsed.stops.length > 400)) warnings.push('Only ' + parsed.stops.length + ' stops were read; a normal week has about 850. Check this is the right file.');
    const pools = Object.values(byRoute).reduce((a, r) => a + r.pools, 0), income = Object.values(byRoute).reduce((a, r) => a + r.income, 0);
    pv.inserts = inserts; pv.updates = updates; pv.removed = removed; pv.existing = existing; pv.same = same;
    pv.stats = [
      { n: parsed.stops.length, l: 'stops in file' }, { n: pools, l: 'pools (priced stops)' }, { n: money(income), l: 'income a week' },
      { n: inserts.length, l: 'new', cls: inserts.length ? 'okc' : '' }, { n: updates.length, l: 'changed', cls: updates.length ? 'warnc' : '' }, { n: same.length, l: 'unchanged' },
      { n: removed.length, l: 'only in Brain', cls: removed.length ? 'warnc' : '' }, { n: unmatched.length, l: 'no customer match', cls: unmatched.length ? 'warnc' : '' },
      { n: flags.transfer + ' T / ' + flags.cancel + ' C / ' + flags.blue_tag + ' BT / ' + flags.fire_up + ' fire up', l: 'flags' }
    ];
    pv.warnings = warnings;
    const sample = updates.slice(0, 25).map(u => [u.row.route_no + ' ' + u.row.day + ' #' + u.row.slot, u.row.label, u.diffs.map(d => d[0] + ': ' + (d[1] == null || d[1] === '' ? '(blank)' : d[1]) + ' > ' + (d[2] == null || d[2] === '' ? '(blank)' : d[2])).join('; ')]);
    pv.table = (sample.length ? tbl(['Stop', 'Name', 'What changes'], sample) + (updates.length > 25 ? `<div class="sub" style="padding:4px 8px">and ${updates.length - 25} more changed stops</div>` : '') : '') +
      (!sample.length && inserts.length ? tbl(['Route', 'Stops', 'Pools', 'Income'], Object.keys(byRoute).sort((a, b) => a - b).map(r => [r, byRoute[r].stops, byRoute[r].pools, money(byRoute[r].income)])) : '');
    pv.controls = `<div class="row" style="margin:0 0 6px"><label class="sub">Brain week (Sunday) <input type="date" id="wk-sched" value="${esc(week)}"></label></div>
      ${removed.length ? `<label class="sub" style="display:block;margin:4px 0"><input type="checkbox" id="rm-sched" ${pv.removeOn ? 'checked' : ''}> Also remove the ${removed.length} stops that are not in this file (they are backed up first)</label>` : ''}`;
    const nothing = !inserts.length && !updates.length && !(pv.removeOn && removed.length);
    pv.canConfirm = dowOf(week) === 0 && !nothing && parsed.stops.length > 0 && isDispatch(S.me);
    pv.msg = dowOf(week) !== 0 ? 'Pick a Sunday.' : nothing ? 'Nothing to write: the Brain already has exactly this schedule for that week.' : '';
    pv.msgCls = 'info';
    pv.confirmLabel = 'Confirm: write ' + (inserts.length + updates.length) + ' stops to the Brain for the week of ' + fmtShort(week);
  }
  async function applySchedule(pv) {
    const rows = [...pv.inserts, ...pv.updates.map(u => u.row)];
    if (pv.existing.length) await backup('schedule', pv.week, pv.existing);
    const written = rows.length ? await writeBatches('route_stops', rows, 'week_of,route_no,day,slot', 'Schedule') : 0;
    let removedN = 0;
    if (pv.removeOn && pv.removed.length) {
      const ids = pv.removed.map(r => r.id);
      for (let i = 0; i < ids.length; i += 100) {
        const r = await S.sb.from('route_stops').delete().eq('week_of', pv.week).in('id', ids.slice(i, i + 100)).select('id');
        if (r.error) throw new Error('Removing old stops: ' + r.error.message);
        removedN += r.data.length;
      }
    }
    const c = await S.sb.from('route_stops').select('id', { count: 'exact', head: true }).eq('week_of', pv.week);
    const expect = pv.existing.length + pv.inserts.length - removedN;
    await logEntry('schedule', 'imported', pv.file, written, { week: pv.week, inserted: pv.inserts.length, updated: pv.updates.length, removed: removedN, file: pv.file }, S.W);
    return `Done. Wrote ${written} stops (${pv.inserts.length} new, ${pv.updates.length} changed), removed ${removedN}. The Brain now has ${c.count} stops for the week of ${fmtDay(pv.week)}${c.count === expect ? '' : ' (expected ' + expect + ', check it)'}. The CRM, Route Planner, dashboard and tally read it right away.`;
  }

  /* ---------- importer: contacts ---------- */
  const CFIELDS = [['email', 'Email'], ['phone', 'Phone'], ['address', 'Address'], ['city', 'City']];
  async function prepContacts(file) {
    const wb = await readWorkbook(file);
    let t = readTable(wb, ['name']);
    if (!t) t = readTable(wb, ['account']);
    if (!t) throw new Error('Could not find a header row with a Name or Account column. Expected columns such as Account No, Customer or Name, Email, Phone, Address, City.');
    if (!['email', 'phone', 'address', 'city'].some(k => k in t.map)) throw new Error('The file has no Email, Phone, Address or City column to import. Columns found: ' + t.headers.filter(Boolean).join(', '));
    const customers = await fetchAll('customers', 'id,account_no,name,email,phone,address,city,status');
    const idx = buildCustomerIndex(customers);
    const groups = [], notFound = [], same = [];
    let ambiguous = 0;
    t.rows.forEach((r, ri) => {
      const nm = String(cell(r, t.map, 'name') || '').trim(), ac = String(cell(r, t.map, 'account') || '').trim();
      if (!nm && !ac) return;
      let c = null, how = '';
      if (ac) { acctSegs(ac).some(a => { const x = idx.byAcct.get(a); if (x) { c = x; how = 'account'; return true; } return false; }); }
      if (!c && nm) { const base = normName(nm), list = idx.byName.get(base) || idx.byNameNoNum.get(base.replace(/\s+\d+$/, '')); c = pickCandidate(list); if (c) how = 'name'; else if (list && list.length > 1) { ambiguous++; return; } }
      if (!c) { notFound.push(nm || ac); return; }
      const fv = { email: String(cell(r, t.map, 'email') || '').trim(), phone: String(cell(r, t.map, 'phone') || '').trim(), address: String(cell(r, t.map, 'address') || '').trim(), city: String(cell(r, t.map, 'city') || '').trim() };
      const items = [];
      CFIELDS.forEach(([f]) => {
        const nv = fv[f]; if (!nv) return;
        const ov = c[f] == null ? '' : String(c[f]);
        const eq = f === 'phone' ? normPhone(nv) === normPhone(ov) : f === 'email' ? normEmail(nv) === normEmail(ov) : normName(nv) === normName(ov);
        if (eq) return;
        items.push({ f, ov, nv, kind: ov.trim() ? 'change' : 'fill', on: !ov.trim() });
      });
      if (items.length) groups.push({ c, how, items }); else same.push(c.id);
    });
    const pv = { title: 'contacts ' + file.name, file: file.name, groups, notFound, ambiguous };
    contactsStats(pv, t.sheet, same.length);
    return pv;
  }
  function contactsStats(pv, sheet, sameN) {
    pv.sameN = sameN != null ? sameN : pv.sameN;
    const fills = pv.groups.reduce((a, g) => a + g.items.filter(i => i.kind === 'fill').length, 0), changes = pv.groups.reduce((a, g) => a + g.items.filter(i => i.kind === 'change').length, 0);
    const on = pv.groups.reduce((a, g) => a + g.items.filter(i => i.on).length, 0);
    pv.stats = [{ n: pv.groups.length, l: 'customers with differences' }, { n: fills, l: 'blanks to fill', cls: fills ? 'okc' : '' }, { n: changes, l: 'existing values that differ (not ticked)', cls: changes ? 'warnc' : '' }, { n: pv.sameN, l: 'customers already the same' }, { n: pv.notFound.length, l: 'not in the Brain (skipped)' }, { n: on, l: 'changes ticked' }];
    pv.warnings = [];
    if (pv.notFound.length) pv.warnings.push(pv.notFound.length + ' rows match no Brain customer and are skipped (new customers are added in the CRM): ' + pv.notFound.slice(0, 6).join('; ') + (pv.notFound.length > 6 ? '...' : ''));
    if (pv.ambiguous) pv.warnings.push(pv.ambiguous + ' rows match more than one customer by name and are skipped. Add the account number column to match them.');
    const rows = [];
    pv.groups.forEach((g, gi) => g.items.forEach((it, ii) => rows.push([`<input type="checkbox" data-cx="${gi}:${ii}" ${it.on ? 'checked' : ''} aria-label="apply">`, esc(g.c.name), esc(g.c.account_no || ''), esc(it.f), it.ov ? esc(it.ov) : '<i>(blank)</i>', esc(it.nv), it.kind === 'fill' ? 'fill' : 'change'])));
    pv.table = rows.length ? `<table><thead><tr><th></th><th>Customer</th><th>Acct</th><th>Field</th><th>Brain now</th><th>File</th><th></th></tr></thead><tbody>${rows.slice(0, 400).map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>${rows.length > 400 ? `<div class="sub" style="padding:4px 8px">Showing the first 400 of ${rows.length} differences; all ticked ones are written.</div>` : ''}` : '';
    pv.canConfirm = on > 0;
    pv.msg = on ? '' : 'Nothing ticked to write.';
    pv.confirmLabel = 'Confirm: update ' + on + ' fields';
  }
  async function applyContacts(pv) {
    const todo = pv.groups.map(g => ({ g, items: g.items.filter(i => i.on) })).filter(x => x.items.length);
    await backup('contacts', null, todo.map(x => ({ id: x.g.c.id, account_no: x.g.c.account_no, name: x.g.c.name, old: Object.fromEntries(x.items.map(i => [i.f, i.ov || null])) })));
    let n = 0, fields = 0;
    for (let i = 0; i < todo.length; i += 5) {
      await Promise.all(todo.slice(i, i + 5).map(async x => {
        const patch = Object.fromEntries(x.items.map(it => [it.f, it.nv]));
        const r = await S.sb.from('customers').update(patch).eq('id', x.g.c.id).select('id');
        if (r.error) throw new Error('Updating ' + x.g.c.name + ': ' + r.error.message + ' (' + n + ' customers done before this; running it again is safe).');
        if (!r.data || r.data.length !== 1) throw new Error('Updating ' + x.g.c.name + ' was blocked (permission). ' + n + ' customers done before this.');
        n++; fields += x.items.length;
      }));
    }
    await logEntry('contacts', 'imported', pv.file, n, { fields, file: pv.file });
    return `Done. Updated ${fields} fields on ${n} customers. Backup of the old values was saved first.`;
  }

  /* ---------- importers: QuickBooks ---------- */
  async function newBatch(report, file, rowCount, matched) {
    const r = await S.sb.from('import_batches').insert({ source: 'quickbooks_desktop', report_type: report, file_name: file, row_count: rowCount, matched_count: matched, imported_by: S.me.username || S.me.email, notes: 'Imported from the Feed the Brain page' }).select('id').single();
    if (r.error) throw new Error('Could not record the import batch: ' + r.error.message);
    return r.data.id;
  }
  async function prepQbCustomers(file) {
    const wb = await readWorkbook(file);
    const t = readTable(wb, ['name', 'balance'], { firstColName: true });
    if (!t) throw new Error('Could not find a header row with a customer Name and a Balance column. Export Customer Balance Summary, A/R Aging Summary (the Total column) or the Customer List with Balance from QuickBooks as CSV or Excel. Columns seen: ' + ((readTableHeaders(wb)).join(', ') || 'none'));
    const [exist, customers] = await Promise.all([fetchAll('qb_customers', 'qb_id,display_name,account_no,email,phone,bill_address,balance,raw,batch_id,imported_at'), fetchAll('customers', 'id,name,account_no,status')]);
    const byAcct = new Map(), byName = new Map();
    exist.forEach(e => { if (e.account_no) byAcct.set(String(e.account_no).trim(), e); byName.set(normName(e.display_name), e); });
    const cidx = buildCustomerIndex(customers);
    const rows = [], skipped = [], seen = new Set();
    let zeroSeen = false;
    t.rows.forEach(r => {
      const nm = String(cell(r, t.map, 'name') || '').trim();
      if (!nm || /^(total|grand total|subtotal|tbd)/i.test(nm)) return;
      const bal = parseMoney(cell(r, t.map, 'balance'));
      if (bal == null) { if (String(cell(r, t.map, 'balance')).trim() !== '') skipped.push(nm + ' (balance "' + cell(r, t.map, 'balance') + '")'); return; }
      if (bal === 0) zeroSeen = true;
      let acct = String(cell(r, t.map, 'account') || '').trim();
      let ex = acct ? byAcct.get(acct) : null;
      if (!ex) ex = byName.get(normName(nm)) || null;
      if (!acct && ex) acct = ex.account_no || '';
      if (!acct) { const c = pickCandidate(cidx.byName.get(normName(nm))); if (c) acct = acctSegs(c.account_no)[0] || ''; }
      const qid = ex ? ex.qb_id : (acct ? 'DESKTOP-' + acct : null);
      if (!qid) { skipped.push(nm + ' (no account number and no customer match)'); return; }
      if (seen.has(qid)) { skipped.push(nm + ' (duplicate of ' + qid + ')'); return; }
      seen.add(qid);
      rows.push({ qid, name: nm, acct, bal, ex, email: String(cell(r, t.map, 'email') || '').trim(), phone: String(cell(r, t.map, 'phone') || '').trim(), addr: String(cell(r, t.map, 'address') || '').trim() });
    });
    if (!rows.length) throw new Error('No customer rows could be used from this file.' + (skipped.length ? ' Skipped: ' + skipped.slice(0, 5).join('; ') : ''));
    const pv = { title: 'QuickBooks customers ' + file.name, file: file.name, rows, skipped, exist, zeroOthers: !zeroSeen && exist.length > rows.length / 2 && rows.length < exist.length };
    qbCustStats(pv);
    return pv;
  }
  function readTableHeaders(wb) { const r = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: null }); return (r.find(x => x.filter(Boolean).length > 1) || []).filter(Boolean).map(String); }
  function qbCustStats(pv) {
    const ids = new Set(pv.rows.map(r => r.qid));
    pv.news = pv.rows.filter(r => !r.ex); pv.changed = pv.rows.filter(r => r.ex && Math.abs(+r.ex.balance - r.bal) > 0.004); pv.same = pv.rows.filter(r => r.ex && Math.abs(+r.ex.balance - r.bal) <= 0.004);
    pv.others = pv.exist.filter(e => !ids.has(e.qb_id) && +e.balance !== 0);
    const before = pv.exist.reduce((a, e) => a + (+e.balance > 0 ? +e.balance : 0), 0);
    const after = pv.rows.reduce((a, r) => a + (r.bal > 0 ? r.bal : 0), 0) + (pv.zeroOthers ? 0 : pv.others.reduce((a, e) => a + (+e.balance > 0 ? +e.balance : 0), 0));
    pv.stats = [{ n: pv.rows.length, l: 'customers in file' }, { n: pv.news.length, l: 'new', cls: pv.news.length ? 'okc' : '' }, { n: pv.changed.length, l: 'balance changed', cls: pv.changed.length ? 'warnc' : '' }, { n: pv.same.length, l: 'unchanged' }, { n: pv.others.length, l: 'not in file but have a balance', cls: pv.others.length ? 'warnc' : '' }, { n: money(before) + ' > ' + money(after), l: 'total owed (positive balances)' }];
    pv.warnings = pv.skipped.length ? [pv.skipped.length + ' rows skipped: ' + pv.skipped.slice(0, 6).join('; ') + (pv.skipped.length > 6 ? '...' : '')] : [];
    const top = [...pv.changed].sort((a, b) => Math.abs(b.bal - b.ex.balance) - Math.abs(a.bal - a.ex.balance)).slice(0, 15);
    pv.table = top.length || pv.news.length ? tbl(['Customer', 'Acct', 'Was', 'Now'], [...top.map(r => [r.name, r.acct, money(r.ex.balance), money(r.bal)]), ...pv.news.slice(0, 8).map(r => [r.name + ' (new)', r.acct, '-', money(r.bal)])]) : '';
    pv.controls = pv.others.length ? `<label class="sub" style="display:block;margin:4px 0"><input type="checkbox" id="zero-qbc" ${pv.zeroOthers ? 'checked' : ''}> This report only lists customers who owe money: set the ${pv.others.length} customers not in it to a $0 balance</label>` : '';
    pv.canConfirm = pv.news.length + pv.changed.length + (pv.zeroOthers ? pv.others.length : 0) > 0;
    pv.msg = pv.canConfirm ? '' : 'Nothing to write: the Brain already has these balances.';
    pv.confirmLabel = 'Confirm: write ' + (pv.news.length + pv.changed.length + (pv.zeroOthers ? pv.others.length : 0)) + ' customers';
  }
  async function applyQbCustomers(pv) {
    const now = new Date().toISOString();
    const batch = await newBatch('customer_balance', pv.file, pv.rows.length, pv.rows.length - pv.news.length);
    const out = [], bk = [];
    pv.news.forEach(r => out.push({ qb_id: r.qid, display_name: r.name, account_no: r.acct || null, email: r.email || null, phone: r.phone || null, bill_address: r.addr || null, balance: r.bal, raw: { source: pv.file }, imported_at: now, batch_id: batch }));
    pv.changed.forEach(r => { const e = r.ex; bk.push(e); out.push({ qb_id: e.qb_id, display_name: e.display_name, account_no: e.account_no || r.acct || null, email: r.email || e.email, phone: r.phone || e.phone, bill_address: r.addr || e.bill_address, balance: r.bal, raw: { ...(e.raw || {}), prev_balance: e.balance, prev_imported_at: e.imported_at, source: pv.file }, imported_at: now, batch_id: batch }); });
    if (pv.zeroOthers) pv.others.forEach(e => { bk.push(e); out.push({ qb_id: e.qb_id, display_name: e.display_name, account_no: e.account_no, email: e.email, phone: e.phone, bill_address: e.bill_address, balance: 0, raw: { ...(e.raw || {}), prev_balance: e.balance, prev_imported_at: e.imported_at, source: pv.file, zeroed: 'not on report' }, imported_at: now, batch_id: batch }); });
    await backup('qb_customers', null, bk);
    const n = await writeBatches('qb_customers', out, 'qb_id', 'QuickBooks customers');
    await logEntry('qb_customers', 'imported', pv.file, n, { new: pv.news.length, changed: pv.changed.length, zeroed: pv.zeroOthers ? pv.others.length : 0, batch });
    return `Done. Wrote ${n} customers (${pv.news.length} new, ${pv.changed.length} balances changed${pv.zeroOthers ? ', ' + pv.others.length + ' set to $0' : ''}). Previous values were backed up and kept in each row's raw.prev_balance.`;
  }
  async function prepQbInvoices(file) {
    const wb = await readWorkbook(file);
    const t = readTable(wb, ['num', 'balance']) || readTable(wb, ['num', 'amount']);
    if (!t) throw new Error('Could not find a header row with Num (invoice number) and Open Balance. Export the Open Invoices report from QuickBooks as CSV or Excel.');
    const [exist, qbc, cust] = await Promise.all([fetchAll('qb_invoices', 'qb_id,qb_customer_id,doc_number,txn_date,due_date,total,balance,customer_name,account_no,memo,raw,batch_id,imported_at'), fetchAll('qb_customers', 'qb_id,display_name,account_no'), fetchAll('customers', 'id,name,account_no,status')]);
    const byDoc = new Map(exist.map(e => [String(e.doc_number), e]));
    const qByName = new Map(qbc.map(q => [normName(q.display_name), q]));
    const rows = [], skipped = [], seen = new Set();
    let curName = '';
    t.rows.forEach(r => {
      const num = String(cell(r, t.map, 'num') || '').trim();
      const nmCell = String(cell(r, t.map, 'name') || '').trim();
      if (nmCell && !/^total/i.test(nmCell)) curName = nmCell;
      if (/^total/i.test(String(r[0] || '')) || /^total/i.test(nmCell)) return;
      if (!num) return;
      const bal = parseMoney(cell(r, t.map, 'balance')); const amt = parseMoney(cell(r, t.map, 'amount'));
      if (bal == null && amt == null) { skipped.push('Invoice ' + num + ' (no amount)'); return; }
      if (seen.has(num)) { skipped.push('Invoice ' + num + ' (duplicate row)'); return; }
      seen.add(num);
      const nm = nmCell || curName;
      const q = qByName.get(normName(nm));
      rows.push({ doc: num, name: nm, acct: q ? q.account_no : null, qcid: q ? q.qb_id : null, date: parseDate(cell(r, t.map, 'date')), due: parseDate(cell(r, t.map, 'due')), bal: bal != null ? bal : amt, total: amt != null ? amt : bal, memo: String(cell(r, t.map, 'memo') || '').trim() || null, ex: byDoc.get(num) || null });
    });
    if (!rows.length) throw new Error('No invoice rows could be used from this file.');
    const pv = { title: 'QuickBooks open invoices ' + file.name, file: file.name, rows, skipped, exist, closeOthers: true };
    qbInvStats(pv);
    return pv;
  }
  function qbInvStats(pv) {
    const docs = new Set(pv.rows.map(r => r.doc));
    pv.news = pv.rows.filter(r => !r.ex); pv.changed = pv.rows.filter(r => r.ex && (Math.abs(+r.ex.balance - r.bal) > 0.004));
    pv.closing = pv.exist.filter(e => !docs.has(String(e.doc_number)) && +e.balance > 0);
    const unl = pv.rows.filter(r => !r.acct).length;
    pv.stats = [{ n: pv.rows.length, l: 'open invoices in file' }, { n: money(pv.rows.reduce((a, r) => a + (r.bal || 0), 0)), l: 'open total' }, { n: pv.news.length, l: 'new', cls: pv.news.length ? 'okc' : '' }, { n: pv.changed.length, l: 'balance changed', cls: pv.changed.length ? 'warnc' : '' }, { n: pv.closing.length, l: 'no longer open (set to $0)', cls: pv.closing.length ? 'warnc' : '' }, { n: unl, l: 'not linked to a QuickBooks customer' }];
    pv.warnings = pv.skipped.length ? [pv.skipped.length + ' rows skipped: ' + pv.skipped.slice(0, 6).join('; ')] : [];
    pv.table = pv.news.length || pv.changed.length || pv.closing.length ? tbl(['Invoice', 'Customer', 'Date', 'Open', 'Change'], [...pv.news.slice(0, 10).map(r => [r.doc, r.name, r.date || '', money(r.bal), 'new']), ...pv.changed.slice(0, 10).map(r => [r.doc, r.name, r.date || '', money(r.bal), 'was ' + money(r.ex.balance)]), ...pv.closing.slice(0, 10).map(e => [e.doc_number, e.customer_name || '', e.txn_date || '', '$0.00', 'was ' + money(e.balance)])]) : '';
    pv.controls = pv.closing.length ? `<label class="sub" style="display:block;margin:4px 0"><input type="checkbox" id="close-qbi" ${pv.closeOthers ? 'checked' : ''}> Invoices that were open before but are not in this report are paid or closed: set their balance to $0 (never deleted)</label>` : '';
    const n = pv.news.length + pv.changed.length + (pv.closeOthers ? pv.closing.length : 0);
    pv.canConfirm = n > 0; pv.msg = n ? '' : 'Nothing to write: the Brain already has these open invoices.';
    pv.confirmLabel = 'Confirm: write ' + n + ' invoices';
  }
  async function applyQbInvoices(pv) {
    const now = new Date().toISOString();
    const batch = await newBatch('open_invoices', pv.file, pv.rows.length, pv.rows.filter(r => r.acct).length);
    const out = [], bk = [];
    [...pv.news, ...pv.changed].forEach(r => { if (r.ex) bk.push(r.ex); out.push({ qb_id: r.ex ? r.ex.qb_id : 'DESKTOP-INV-' + r.doc, qb_customer_id: r.qcid || (r.ex && r.ex.qb_customer_id) || null, doc_number: r.doc, txn_date: r.date || (r.ex && r.ex.txn_date) || null, due_date: r.due || (r.ex && r.ex.due_date) || null, total: r.total, balance: r.bal, customer_name: r.name, account_no: r.acct || (r.ex && r.ex.account_no) || null, memo: r.memo, raw: { ...((r.ex && r.ex.raw) || {}), prev_balance: r.ex ? r.ex.balance : null, source: pv.file }, imported_at: now, batch_id: batch }); });
    if (pv.closeOthers) pv.closing.forEach(e => { bk.push(e); out.push({ ...e, balance: 0, raw: { ...(e.raw || {}), prev_balance: e.balance, source: pv.file, closed: 'not on open-invoice report' }, imported_at: now, batch_id: batch }); });
    await backup('qb_invoices', null, bk);
    const n = await writeBatches('qb_invoices', out, 'qb_id', 'QuickBooks invoices');
    await logEntry('qb_invoices', 'imported', pv.file, n, { new: pv.news.length, changed: pv.changed.length, closed: pv.closeOthers ? pv.closing.length : 0, batch });
    return `Done. Wrote ${n} invoices (${pv.news.length} new, ${pv.changed.length} changed, ${pv.closeOthers ? pv.closing.length : 0} closed to $0). Old balances were backed up and kept in raw.prev_balance.`;
  }

  /* ---------- events ---------- */
  const PREP = { schedule: prepSchedule, contacts: prepContacts, qb_customers: prepQbCustomers, qb_invoices: prepQbInvoices };
  const APPLY = { schedule: applySchedule, contacts: applyContacts, qb_customers: applyQbCustomers, qb_invoices: applyQbInvoices };
  async function refresh() { await loadAll(); render(); }
  function cardEl(key) { return document.querySelector('section[data-feed="' + key + '"]'); }
  function rerenderCard(key) {
    const el = cardEl(key); if (!el) return render();
    const f = FEED[key], tmp = document.createElement('div'); tmp.innerHTML = card(f, statusOf(f));
    el.replaceWith(tmp.firstElementChild);
  }
  function wire() {
    const root = document.getElementById('app');
    root.addEventListener('change', async ev => {
      const t = ev.target, key = t.dataset && t.dataset.feed;
      if (t.dataset && t.dataset.act === 'file' && t.files && t.files[0]) {
        const file = t.files[0]; t.value = '';
        S.PV[key] = { loading: 'Reading ' + file.name + '...' }; S.busy[key] = true; rerenderCard(key);
        try { S.PV[key] = await PREP[key](file); }
        catch (e) { S.PV[key] = { error: (e && e.message) || String(e) }; }
        S.busy[key] = false; rerenderCard(key); return;
      }
      const sec = t.closest && t.closest('section[data-feed]'); if (!sec) return;
      const k = sec.dataset.feed, pv = S.PV[k]; if (!pv) return;
      if (t.id === 'wk-sched') { pv.week = t.value; pv.loading = null; try { await buildScheduleDiff(pv); } catch (e) { pv.error = e.message; } rerenderCard(k); }
      else if (t.id === 'rm-sched') { pv.removeOn = t.checked; const nothing = !pv.inserts.length && !pv.updates.length && !(pv.removeOn && pv.removed.length); pv.canConfirm = dowOf(pv.week) === 0 && !nothing && isDispatch(S.me); pv.msg = nothing ? 'Nothing to write.' : ''; rerenderCard(k); }
      else if (t.id === 'zero-qbc') { pv.zeroOthers = t.checked; qbCustStats(pv); rerenderCard(k); }
      else if (t.id === 'close-qbi') { pv.closeOthers = t.checked; qbInvStats(pv); rerenderCard(k); }
      else if (t.dataset && t.dataset.cx) { const [g, i] = t.dataset.cx.split(':').map(Number); pv.groups[g].items[i].on = t.checked; contactsStats(pv); rerenderCard(k); }
    });
    root.addEventListener('input', ev => { const t = ev.target; if (t.dataset && t.dataset.note) S.notes[t.dataset.note] = t.value; });
    root.addEventListener('keydown', ev => { if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches && ev.target.matches('label.btn[for]')) { ev.preventDefault(); document.getElementById(ev.target.getAttribute('for')).click(); } });
    root.addEventListener('click', async ev => {
      const b = ev.target.closest && ev.target.closest('button[data-act]'); if (!b) return;
      const key = b.dataset.feed, act = b.dataset.act, f = FEED[key];
      try {
        if (act === 'claude') { S.claudeOpen[key] = !S.claudeOpen[key]; rerenderCard(key); }
        else if (act === 'copy') {
          const text = promptFor(f.claude), m = document.getElementById('cp-' + key);
          try { await navigator.clipboard.writeText(text); m.textContent = 'Copied.'; }
          catch (e) { const pre = document.getElementById('pr-' + key); const r = document.createRange(); r.selectNodeContents(pre); const s = getSelection(); s.removeAllRanges(); s.addRange(r); m.textContent = 'Select and copy the text above (copy was blocked).'; }
        }
        else if (act === 'ran') { b.disabled = true; await logEntry(key, 'claude_run', S.notes[key] || 'Ran the Claude prompt manually'); await refresh(); }
        else if (act === 'done' || act === 'skip') { b.disabled = true; await logEntry(key, act, S.notes[key] || null); S.notes[key] = ''; await refresh(); }
        else if (act === 'cancel') { delete S.PV[key]; rerenderCard(key); }
        else if (act === 'confirm') {
          const pv = S.PV[key]; if (!pv || pv.busy) return;
          pv.busy = true; pv.msg = 'Writing... please keep this page open.'; pv.msgCls = 'info'; rerenderCard(key);
          try { const msg = await APPLY[key](pv); S.PV[key] = { done: msg }; await loadAll(); render(); }
          catch (e) { pv.busy = false; pv.msg = (e && e.message) || String(e); pv.msgCls = 'err'; rerenderCard(key); }
        }
      } catch (e) { const el = cardEl(key); if (el) el.insertAdjacentHTML('beforeend', '<div class="msg err">' + esc(e.message || e) + '</div>'); }
    });
  }

  /* ---------- start ---------- */
  window.FeederLib = { parseSchedule, flagOf, labelBase, weekFromFilename, normName, buildCustomerIndex, matchLabel, parseMoney, parseDate, weeklyRule, etParts, weekStart, addDays, FEEDS, statusOf, S, readTable };
  (async function init() {
    if (!window.DrPool) { document.getElementById('app').innerHTML = '<h1>Feed the Brain</h1><p class="err">The app files did not load (shared/drpool.js is missing or blocked).</p>'; return; }
    const me = await DrPool.requireLogin({ office: true });
    if (!me) return;
    DrPool.topBar('feeder');
    S.me = me; S.sb = DrPool.sb;
    wire();
    try { await loadAll(); render(); }
    catch (e) { document.getElementById('app').innerHTML = '<h1>Feed the Brain</h1><div class="msg err">Could not load: ' + esc(e.message) + ' <button type="button" id="rt">Try again</button></div>'; document.getElementById('rt').onclick = () => location.reload(); }
  })();
})();
