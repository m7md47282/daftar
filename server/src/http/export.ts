// CSV export (§28.4). Text that a spreadsheet could execute (= + - @ tab CR) is neutralised with a
// leading apostrophe; amounts stay plain numbers with all their halalas. UTF-8 BOM for Arabic in Excel.
const TEXT_DANGER = /^[=+\-@\t\r]/;
function cell(v: unknown, numeric = false) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (numeric && /^-?\d+(\.\d+)?$/.test(s)) return s;
  if (TEXT_DANGER.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const row = (cols: unknown[], numeric: boolean[] = []) => cols.map((c, i) => cell(c, numeric[i])).join(',');

export function toCsv(type: string, d: any): string {
  const out: string[] = [];
  const N = (k: number, ...ix: number[]) => Array.from({ length: k }, (_, i) => ix.includes(i));
  if (type === 'journal') {
    out.push(row(['الرقم', 'التاريخ', 'الغرض', 'البيان', 'المرجع', 'الإجمالي', 'رحّله', 'وقت الترحيل']));
    for (const e of d) out.push(row([e.number, e.date, e.purpose_label, e.description, e.reference, e.total, e.posted_by_name, e.created_at], N(8, 5)));
  } else if (type === 'trial_balance') {
    const viewLabel = d.view === 'leaves' ? 'حسابات الحركة فقط' : d.view === 'level' ? `المستوى ${d.level} فقط` : `حتى المستوى ${d.level ?? ''}`;
    out.push(row([d.company_name ?? '', `ميزان المراجعة — ${d.mode_label}`, `${d.from} إلى ${d.to}`, 'SAR', d.branch_name ?? 'جميع الفروع', d.cycle_name ?? 'كل دورات المراجعة', d.group ? `${d.group.code} ${d.group.name}` : 'جميع الحسابات', viewLabel, d.include_zero ? 'مع الحسابات الصفرية' : 'دون الحسابات الصفرية', `إصدار القراءة ${d.book_version ?? ''}`, d.issued_at ?? '']));
    out.push(row(['الرمز', 'الحساب', 'تجميعي', 'المستوى', 'افتتاحي مدين', 'افتتاحي دائن', 'حركة مدين', 'حركة دائن', 'ختامي مدين', 'ختامي دائن', 'صافي', 'جهة الصافي', 'ملاحظة']));
    for (const r of d.rows) out.push(row([r.code, r.name, r.is_group ? 'نعم' : '', r.tree_level, r.opening_debit, r.opening_credit, r.debit, r.credit, r.closing_debit, r.closing_credit, r.net, r.net_side, r.short_leaf ? 'حساب حركة ينتهي قبل المستوى المختار' : ''], N(13, 3, 4, 5, 6, 7, 8, 9, 10)));
    const t = d.totals;
    out.push(row(['', 'الإجمالي من الحسابات النهائية', '', '', t.opening_debit, t.opening_credit, t.debit, t.credit, t.closing_debit, t.closing_credit, '', '', ''], N(13, 4, 5, 6, 7, 8, 9)));
  } else if (type === 'worksheet') {
    out.push(row([d.company_name ?? '', `${d.from} إلى ${d.to}`, d.branch_name ?? 'جميع الفروع', d.cycle_name ?? 'كل دورات المراجعة', `إصدار القراءة ${d.book_version ?? ''}`, d.issued_at ?? '']));
    out.push(row(['الرمز', 'الحساب', 'قبل مدين', 'قبل دائن', 'تسوية مدين', 'تسوية دائن', 'بعد مدين', 'بعد دائن']));
    for (const r of d.rows) out.push(row([r.code, r.name, r.before.debit, r.before.credit, r.adjustments.debit, r.adjustments.credit, r.after.debit, r.after.credit], N(8, 2, 3, 4, 5, 6, 7)));
  } else if (type === 'ledger') {
    out.push(row([d.company_name ?? '', `دفتر الأستاذ — ${d.account.code} ${d.account.name}`, `${d.from} إلى ${d.to}`, d.mode_label, d.branch_name ?? 'جميع الفروع', d.cycle_name ?? 'كل دورات المراجعة', `إصدار القراءة ${d.book_version ?? ''}`, d.issued_at ?? '']));
    out.push(row(['التاريخ', 'القيد', 'البيان', 'مدين', 'دائن', 'الرصيد', 'الجهة']));
    out.push(row(['', '', 'رصيد قبل المدة', '', '', d.opening, d.opening_side], N(7, 5)));
    for (const l of d.lines) out.push(row([l.date, l.number, l.description, l.debit, l.credit, l.balance, l.balance_side], N(7, 3, 4, 5)));
  } else if (type === 'cash_flow') {
    const cur = d.current ?? d, cmp = d.comparison?.data;
    out.push(row(['قائمة التدفقات النقدية', `${cur.from} إلى ${cur.to}`, cur.currency, cur.method, 'أساس IAS 7 تصميمي؛ لا شهادة امتثال IFRS كاملة']));
    out.push(row(['النطاق', cur.partial_scope ? 'تحليل فرع جزئي' : 'الشركة الموحدة']));
    if (cmp) out.push(row(['المقارنة', d.comparison.label, `${cmp.from} إلى ${cmp.to}`, d.comparison.profile_version]));
    if (cur.policy) {
      out.push(row(['فترة السياسة', cur.policy.valid_from, cur.policy.valid_to, 'بداية السنة المالية', cur.policy.annual_period_start]));
      out.push(row(['أساس النشاط المعلن', cur.policy.entity_basis, 'نظام السياسة', cur.policy.regime]));
      const activityNames: Record<string, string> = { operating: 'تشغيل', investing: 'استثمار', financing: 'تمويل' };
      for (const [key, label] of Object.entries({ interest_paid: 'فوائد مدفوعة', interest_received: 'فوائد مقبوضة',
        dividends_received: 'توزيعات مقبوضة', dividends_paid: 'توزيعات مدفوعة', income_taxes: 'ضرائب دخل' })) {
        out.push(row([label, activityNames[cur.policy[key]]]));
      }
      out.push(row(['مبرر السياسة', cur.policy.rationale]));
    }
    out.push(row(['مشكلات تمنع الاعتماد', ...(cur.issues ?? []).map((x: any) => x.message)]));
    out.push(row(['النشاط', 'مقبوضات', 'مدفوعات', 'صافي', ...(cmp ? ['صافي المقارنة'] : [])]));
    cur.sections.forEach((s: any, i: number) => out.push(row([s.name ?? s.activity, s.receipts, s.payments, s.net, ...(cmp ? [cmp.sections[i]?.net ?? ''] : [])], [false, true, true, true, true])));
    out.push(row(['تسوية النقد', 'المبلغ']));
    const reconciliationLabels: Record<string, string> = {
      opening_cash: 'النقد قبل بداية المدة', foundational_opening: 'أرصدة التأسيس داخل المدة',
      cash_closing_entries: 'نقد في قيود الإقفال — يحتاج مراجعة', net_cash_flow: 'صافي التدفقات',
      expected_closing: 'النقد الختامي المحسوب', closing_cash: 'النقد الختامي في الدفتر', difference: 'فرق المطابقة',
    };
    for (const [key, value] of Object.entries(cur.reconciliation)) {
      if (typeof value === 'string') out.push(row([reconciliationLabels[key] ?? key, value], [false, true]));
    }
    out.push(row(['النقد وما في حكمه', 'افتتاح', 'ختام', 'بند المركز المالي']));
    cur.cash_accounts.forEach((a: any) => out.push(row([a.name, a.opening, a.closing, a.balance_sheet_amount], [false, true, true, true])));
    out.push(row(['تتبع التدفقات', 'القيد', 'معرّف القيد', 'معرّف السطر', 'ترتيب السطر', 'التاريخ', 'الحساب', 'المبلغ', 'الأسطر المقابلة']));
    for (const s of cur.sections) for (const l of s.lines) {
      out.push(row([s.name, l.number, l.entry_id, l.line_id, l.line_no, l.date, l.account_code, l.amount,
        l.counterpart_line_ids.join(' / ')], N(9, 7)));
    }
  } else {
    // statements with optional comparison: both periods, the comparison type and the profile version
    const cur = d.current, cmp = d.comparison;
    out.push(row([type, `${cur.from ?? ''} ${cur.to}`, cur.profile_version]));
    if (cmp) out.push(row(['مقارنة', cmp.label, `${cmp.data.from ?? ''} ${cmp.data.to ?? ''}`, cmp.profile_version, cmp.snapshot_id ?? '']));
    const lines = (st: any) => type === 'equity_changes' ? st.components.map((x: any) => [x.name, x.closing])
      : type === 'balance_sheet' ? [...st.assets, ...st.liabilities, ...st.equity].map((x: any) => [x.name, x.amount]) : st.lines.map((x: any) => [x.name, x.amount]);
    const c1 = lines(cur), c2 = cmp ? lines(cmp.data) : [];
    out.push(row(['البند', 'الفترة الحالية', ...(cmp ? ['المقارنة'] : [])]));
    c1.forEach((l: any, i: number) => out.push(row([l[0], l[1], ...(cmp ? [c2[i]?.[1] ?? ''] : [])], [false, true, true])));
    const tot = cur.totals ?? {};
    for (const [k, v] of Object.entries(tot)) out.push(row([k, v, ...(cmp ? [(cmp.data.totals ?? {})[k] ?? ''] : [])], [false, true, true]));
  }
  return '﻿' + out.join('\r\n') + '\r\n';
}
