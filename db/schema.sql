-- دفتر — one shared database for all companies (decision D4, 2026-10-14).
-- Every business row carries company_id and is protected by row-level security:
-- the app connects as a role that owns nothing and sets app.company_id per transaction.
-- Unset context ⇒ nothing visible (fail closed).
-- Money in the accounting core is numeric(20,2) end to end (no floats anywhere).

create extension if not exists btree_gist;

-- ============================================================ context helpers
create function ctx_company() returns int language sql stable as $$
  select nullif(current_setting('app.company_id', true), '')::int
$$;
-- 'all' for company-wide access, or a branch id for a branch-limited employee (extension D2)
create function branch_ok(b int) returns boolean language sql stable as $$
  select coalesce(current_setting('app.branch_scope', true), '') = 'all'
      or (b is not null and b::text = current_setting('app.branch_scope', true))
$$;

-- ============================================================ platform & identity
create table users (
  id            serial primary key,
  username      text not null unique,
  email         text,
  password_hash text not null,
  full_name     text not null,
  is_platform_admin boolean not null default false,
  active        boolean not null default true,       -- the person's global identity
  ui_mode       text not null default 'system' check (ui_mode in ('system','ai')),
  created_at    timestamptz not null default now()
);
create unique index users_email on users (lower(email)) where email is not null;

create table sessions (
  token_hash text primary key,
  user_id    int not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- §13.3 personal re-confirmation: 5 minutes, one user+company+action, single use
create table reauth_tokens (
  token_hash text primary key,
  user_id    int not null references users(id),
  company_id int not null,
  action     text not null,
  expires_at timestamptz not null,
  used_at    timestamptz
);
create table reauth_failures (
  id      bigserial primary key,
  user_id int not null references users(id),
  at      timestamptz not null default now()
);

create table platform_settings (
  key        text primary key,
  value      text not null,
  is_secret  boolean not null default false,
  updated_at timestamptz not null default now()
);

create table platform_audit (
  id      bigserial primary key,
  at      timestamptz not null default now(),
  user_id int,
  company_id int,
  action  text not null,
  detail  jsonb
);

-- §8 published, versioned chart templates (immutable once published)
create table chart_templates (
  id           serial primary key,
  slug         text not null,
  version      text not null,
  name         text not null,
  activity     text not null,
  currency     text not null default 'SAR',
  description  text,
  content      jsonb not null,           -- accounts, reference functions, presentation profile
  content_hash text not null,
  status       text not null default 'draft' check (status in ('draft','published')),
  published_at timestamptz,
  published_by int references users(id),
  unique (slug, version)
);
create function forbid_published_template_change() returns trigger language plpgsql as $$
begin
  if old.status = 'published' then raise exception 'القالب المنشور ثابت؛ انشر إصداراً جديداً بدل التعديل'; end if;
  return new;
end $$;
create trigger chart_templates_immutable before update or delete on chart_templates
  for each row execute function forbid_published_template_change();

-- ============================================================ companies
create table companies (
  id            serial primary key,
  code          text not null unique,
  name          text not null,
  name_en       text,
  currency      text not null default 'SAR' check (currency = 'SAR'),
  activity      text not null default 'تجارة الأقمشة',
  chart_state   text not null default 'pending_template'
                check (chart_state in ('pending_template','manual','inherited','from_template')),
  template_choice text not null default 'platform' check (template_choice in ('platform','manager')),
  template_id   int references chart_templates(id),
  template_applied_at timestamptz,
  template_applied_by int references users(id),
  chart_start_date date,
  seat_limit    int not null default 2 check (seat_limit >= 0),
  result_account_id int,                  -- FK added after accounts
  book_version  bigint not null default 0, -- bumps on every posting / definition change (§7.1)
  pack_accounts jsonb not null default '{}', -- trader pack: {sales, sales_returns, cogs, inventory, ...} → account ids
  status        text not null default 'active' check (status in ('active','suspended')),
  is_demo       boolean not null default false,
  expires_at    timestamptz,
  -- trader-pack / invoice settings
  vat_number    text,
  cr_number     text,
  address       text,
  phone         text,
  invoice_footer text,
  paper         text not null default 'A4' check (paper in ('A4','80mm')),
  allow_negative_stock boolean not null default false,
  -- AI accountant (billing data)
  ai_enabled    boolean not null default false,
  ai_credits_milli bigint not null default 0,
  created_at    timestamptz not null default now(),
  created_by    int references users(id)
);

-- §5–6 membership is separate from the person's identity
create table memberships (
  id         serial primary key,
  company_id int not null references companies(id),
  user_id    int not null references users(id),
  role       text not null check (role in ('manager','employee')),
  branch_id  int,                                   -- optional branch restriction (D2 extension)
  status     text not null default 'active' check (status in ('active','inactive')),
  created_at timestamptz not null default now(),
  ended_at   timestamptz,
  unique (company_id, user_id)
);
create unique index one_active_manager on memberships(company_id) where role = 'manager' and status = 'active';

create table invitations (
  id           serial primary key,
  company_id   int not null references companies(id),
  role         text not null check (role in ('manager','employee')),
  email        text not null,
  display_name text not null,
  branch_id    int,
  token_hash   text not null unique,
  created_by   int not null references users(id),
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  status       text not null default 'pending' check (status in ('pending','accepted','cancelled')),
  accepted_by  int references users(id),
  accepted_at  timestamptz
);

create table ai_credit_ledger (
  id                  bigserial primary key,
  company_id          int not null references companies(id),
  at                  timestamptz not null default now(),
  kind                text not null check (kind in ('topup','usage','adjust')),
  delta_milli         bigint not null,
  balance_after_milli bigint not null,
  note                text,
  user_id             int,
  model               text,
  input_tokens        int,
  output_tokens       int,
  cache_write_tokens  int,
  cache_read_tokens   int,
  cost_usd_micros     bigint
);

-- ============================================================ trader-pack structure (branches etc.)
create table branches (
  id         serial primary key,
  company_id int not null references companies(id),
  name       text not null,
  address    text,
  phone      text,
  cash_account_id int,
  active     boolean not null default true
);
create table warehouses (
  id serial primary key, company_id int not null references companies(id),
  branch_id int not null references branches(id), name text not null
);
create table cost_centers (id serial primary key, company_id int not null references companies(id), name text not null);
create table sales_reps (id serial primary key, company_id int not null references companies(id), name text not null, branch_id int references branches(id));

-- ============================================================ chart of accounts (§9–11)
create table accounts (
  id             serial primary key,
  company_id     int not null references companies(id),
  parent_id      int references accounts(id),
  classification text not null check (classification in ('asset','liability','equity','revenue','expense')),
  is_group       boolean not null,
  nature         text check (nature in ('debit','credit','variable')),          -- descriptive only
  closing        text check (closing in ('permanent','temporary')),
  start_date     date not null,                                                  -- first date accepting entries
  stop_date      date,                                                           -- no new everyday entries after it
  ref_function   text,                                                           -- e.g. 'retained_earnings'
  template_origin text,                                                          -- 'fabric-trading@1.0.0:110101'
  branch_id      int references branches(id),                                    -- branch cash boxes (extension)
  deleted_at     timestamptz,
  created_at     timestamptz not null default now(),
  check (is_group or (nature is not null and closing is not null)),
  check (stop_date is null or stop_date >= start_date)
);
create unique index account_ref_function on accounts(company_id, ref_function) where ref_function is not null and deleted_at is null;
alter table companies add constraint companies_result_account foreign key (result_account_id) references accounts(id);
alter table branches add constraint branches_cash_account foreign key (cash_account_id) references accounts(id);

-- §10 dated name/code/presentation; identity never changes
create table account_definitions (
  id           serial primary key,
  company_id   int not null references companies(id),
  account_id   int not null references accounts(id),
  code         text not null check (length(code) between 1 and 50),
  name         text not null check (length(name) between 1 and 200),
  -- {"type":"fixed","line":1} | {"type":"by_balance","debit_line":7,"credit_line":15} | null (incomplete)
  presentation jsonb,
  valid_from   date not null,
  valid_to     date,
  created_at   timestamptz not null default now(),
  created_by   int,
  exclude using gist (account_id with =, daterange(valid_from, coalesce(valid_to, 'infinity'::date), '[]') with &&)
);
-- a code, once used, belongs to one account identity forever (even after delete)
create table account_codes (
  company_id int not null references companies(id),
  code       text not null,
  account_id int not null references accounts(id),
  primary key (company_id, code)
);

-- ============================================================ fiscal years & periods (§12–13)
create table fiscal_years (
  id          serial primary key,
  company_id  int not null references companies(id),
  name        text not null,
  start_date  date not null,
  end_date    date not null,
  status      text not null default 'open' check (status in ('open','under_review','needs_supplementary','final')),
  gap_reason  text,
  needs_dependency_review boolean not null default false,
  last_closing_run_id int,
  created_at  timestamptz not null default now(),
  check (end_date >= start_date),
  exclude using gist (company_id with =, daterange(start_date, end_date, '[]') with &&)
);
create table periods (
  id         serial primary key,
  company_id int not null references companies(id),
  year_id    int not null references fiscal_years(id),
  start_date date not null,
  end_date   date not null,
  status     text not null default 'open' check (status in ('open','adjustments_only','locked'))
);
create table period_events (
  id         bigserial primary key,
  company_id int not null references companies(id),
  year_id    int references fiscal_years(id),
  period_id  int references periods(id),
  action     text not null,
  from_status text,
  to_status  text,
  reason     text,
  user_id    int not null,
  at         timestamptz not null default now()
);

-- ============================================================ review (§22)
create table review_cycles (
  id         serial primary key,
  company_id int not null references companies(id),
  year_id    int not null references fiscal_years(id),
  name       text not null,
  start_date date not null,
  end_date   date not null,
  status     text not null default 'open' check (status in ('open','closed')),
  created_by int, created_at timestamptz not null default now()
);
create table adjustment_batches (
  id         serial primary key,
  company_id int not null references companies(id),
  cycle_id   int not null references review_cycles(id),
  name       text not null,
  status     text not null default 'open' check (status in ('open','closed')),
  created_by int, created_at timestamptz not null default now()
);

-- ============================================================ journal (§14–17)
create table parties (
  id         serial primary key,
  company_id int not null references companies(id),
  kind       text not null check (kind in ('customer','supplier')),
  name       text not null,
  phone      text, email text, vat_number text, address text,
  branch_id  int references branches(id),
  active     boolean not null default true,
  created_at timestamptz not null default now()
);

create table journal_entries (
  id            serial primary key,
  company_id    int not null references companies(id),
  number        int not null,
  date          date not null,
  year_id       int not null references fiscal_years(id),
  description   text not null check (length(description) between 1 and 500),
  purpose       text not null check (purpose in ('normal','adjustment','opening','closing')),
  batch_id      int references adjustment_batches(id),
  reference     text check (reference is null or length(reference) <= 200),
  equity_class  text check (equity_class in ('contribution','distribution','reserve_transfer','prior_adjustment','other')),
  source_entry_id   int references journal_entries(id),
  reverses_entry_id int references journal_entries(id),
  branch_id     int references branches(id),
  origin        text not null default 'journal' check (origin in ('journal','invoice','voucher','closing','import','item')),
  closing_run_id int,
  request_id    text,
  request_hash  text,
  draft_id      int,
  created_by    int,             -- null only for migrated legacy entries with unknown author
  created_by_name text,
  posted_by     int not null,
  posted_by_name text not null,
  via           text not null default 'web' check (via in ('web','ai','seed','system')),
  created_at    timestamptz not null default now(),
  posted_at     timestamptz not null default now(),
  unique (company_id, number),
  unique (company_id, request_id),
  check ((purpose = 'adjustment') = (batch_id is not null))
);
create unique index one_linked_reversal on journal_entries(reverses_entry_id) where reverses_entry_id is not null;

create table journal_lines (
  id           bigserial primary key,
  company_id   int not null references companies(id),
  entry_id     int not null references journal_entries(id),
  line_no      int not null,
  account_id   int not null references accounts(id),
  account_code text not null,       -- definition in force on the entry date (§14.2)
  account_name text not null,
  description  text check (description is null or length(description) <= 500),
  debit        numeric(20,2) not null default 0 check (debit >= 0 and debit <= 9999999999999999.99),
  credit       numeric(20,2) not null default 0 check (credit >= 0 and credit <= 9999999999999999.99),
  date         date not null,       -- copy of entry date, for fast period sums
  purpose      text not null,       -- copy of entry purpose
  batch_id     int,
  branch_id    int references branches(id),
  party_id     int references parties(id),       -- subsidiary ledger (trader extension)
  cost_center_id int references cost_centers(id),
  check ((debit = 0) <> (credit = 0)),
  unique (entry_id, line_no)
);
create index on journal_lines(company_id, account_id, date);
create index on journal_lines(entry_id);
create index on journal_lines(company_id, party_id) where party_id is not null;

create function check_entry_balanced() returns trigger language plpgsql as $$
declare d numeric; c numeric; n int;
begin
  select coalesce(sum(debit),0), coalesce(sum(credit),0), count(*) into d, c, n from journal_lines where entry_id = new.entry_id;
  if d <> c then raise exception 'القيد غير متوازن: المدين % لا يساوي الدائن %', d, c; end if;
  if n < 2 then raise exception 'القيد يحتاج سطرين مؤثرين على الأقل'; end if;
  return null;
end $$;
create constraint trigger entry_balanced after insert or update on journal_lines
  deferrable initially deferred for each row execute function check_entry_balanced();

create function forbid_change() returns trigger language plpgsql as $$
begin raise exception 'القيود المرحّلة لا تُعدّل ولا تُحذف — التصحيح بقيد جديد'; end $$;
create trigger journal_lines_immutable before update or delete on journal_lines for each row execute function forbid_change();
create trigger journal_entries_immutable before update or delete on journal_entries for each row execute function forbid_change();

create table entry_sequences (company_id int primary key references companies(id), next int not null default 1);

create table drafts (
  id           serial primary key,
  company_id   int not null references companies(id),
  purpose      text not null default 'normal' check (purpose in ('normal','adjustment','opening')),
  date         date,
  description  text,
  reference    text,
  batch_id     int references adjustment_batches(id),
  equity_class text,
  source_entry_id   int references journal_entries(id),
  reverses_entry_id int references journal_entries(id),
  branch_id    int references branches(id),
  lines        jsonb not null default '[]',   -- [{account_id, description, debit:"1.00", credit:"0"}]
  status       text not null default 'draft' check (status in ('draft','posted','cancelled','deferred')),
  status_reason text,
  entry_id     int references journal_entries(id),
  version      int not null default 1,
  created_by   int not null, created_at timestamptz not null default now(),
  updated_by   int not null, updated_at timestamptz not null default now()
);

-- §18 attachments
create table attachments (
  id          serial primary key,
  company_id  int not null references companies(id),
  draft_id    int references drafts(id),
  entry_id    int references journal_entries(id),
  filename    text not null,
  mime        text not null check (mime in ('application/pdf','image/jpeg','image/png')),
  size        int not null check (size > 0 and size <= 10485760),
  sha256      text not null,
  storage_key text not null,
  uploaded_by int not null,
  uploaded_at timestamptz not null default now(),
  excluded_at timestamptz, excluded_by int, exclusion_reason text,
  check (draft_id is not null or entry_id is not null)
);

-- ============================================================ snapshots & closing (§24–25)
create table report_snapshots (
  id           serial primary key,
  company_id   int not null references companies(id),
  report_type  text not null check (report_type in ('trial_balance','income_statement','balance_sheet','equity_changes','worksheet','ledger')),
  params       jsonb not null,
  status       text not null check (status in ('frozen','approved')),
  year_id      int references fiscal_years(id),
  closing_run_id int,
  purpose      text,
  book_version bigint not null,
  last_entry_id int,
  profile_version text not null,
  content      jsonb not null,
  content_hash text not null,
  issued_by    int not null,
  issued_by_name text not null,
  issued_at    timestamptz not null default now()
);
create trigger report_snapshots_immutable before update or delete on report_snapshots for each row execute function forbid_change();

create table closing_runs (
  id           serial primary key,
  company_id   int not null references companies(id),
  year_id      int not null references fiscal_years(id),
  run_no       int not null,
  mode         text not null check (mode in ('preliminary','final')),
  kind         text not null check (kind in ('transfer','verify')),   -- verify = nothing to transfer
  book_version bigint not null,
  result_account_id int not null references accounts(id),
  entry_id     int references journal_entries(id),
  amount       numeric(20,2) not null default 0,
  reason       text not null,
  user_id      int not null,
  user_name    text not null,
  request_id   text,
  at           timestamptz not null default now(),
  unique (year_id, run_no),
  unique (company_id, request_id)
);

-- ============================================================ trader pack documents
create table items (
  id serial primary key, company_id int not null references companies(id),
  code text not null, name_ar text not null, name_en text, category text not null default 'عام',
  base_unit text not null default 'متر', vat_rate_bp int not null default 1500, reorder_level_milli bigint,
  total_qty_milli bigint not null default 0, stock_value bigint not null default 0,
  active boolean not null default true, created_at timestamptz not null default now(),
  unique (company_id, code)
);
create table item_units (
  id serial primary key, company_id int not null references companies(id),
  item_id int not null references items(id) on delete cascade, name text not null,
  factor_milli bigint not null check (factor_milli > 0), price bigint not null default 0,
  barcode text, is_default boolean not null default false, show_in_pos boolean not null default false,
  unique (company_id, barcode)
);
create table item_stock (
  company_id int not null references companies(id),
  item_id int not null references items(id), warehouse_id int not null references warehouses(id),
  branch_id int not null references branches(id), qty_milli bigint not null default 0,
  primary key (item_id, warehouse_id)
);
create table doc_sequences (company_id int not null references companies(id), kind text not null, next int not null default 1, primary key (company_id, kind));

create table invoices (
  id serial primary key, company_id int not null references companies(id),
  kind text not null check (kind in ('sale','sale_return','purchase','purchase_return')),
  number int not null, branch_id int not null references branches(id), date date not null,
  party_id int not null references parties(id), party_name text not null, party_phone text, party_vat text, party_address text,
  sales_rep_id int references sales_reps(id), cost_center_id int references cost_centers(id),
  payment_method text not null check (payment_method in ('cash','credit')), paid bigint not null default 0,
  ref text, notes text, original_invoice_id int references invoices(id),
  subtotal bigint not null, discount bigint not null, vat bigint not null, total bigint not null, cost_total bigint not null default 0,
  entry_id int references journal_entries(id),
  zatca_uuid uuid, zatca_icv int, zatca_pih text, zatca_hash text,
  zatca_type text check (zatca_type in ('simplified','standard')), zatca_status text not null default 'not_submitted', qr text,
  created_by int not null, created_by_name text not null,
  via text not null default 'web' check (via in ('web','ai','seed')),
  request_id text,
  created_at timestamptz not null default now(),
  unique (company_id, kind, number), unique (company_id, request_id)
);
create table invoice_lines (
  id bigserial primary key, company_id int not null references companies(id),
  invoice_id int not null references invoices(id), branch_id int not null references branches(id), line_no int not null,
  item_id int not null references items(id), item_code text not null, item_name text not null, unit_name text not null,
  factor_milli bigint not null, warehouse_id int not null references warehouses(id),
  qty_milli bigint not null check (qty_milli > 0), free_qty_milli bigint not null default 0,
  price bigint not null, discount_bp int not null default 0, discount bigint not null default 0, net bigint not null,
  vat_rate_bp int not null, vat bigint not null, total bigint not null, cost bigint not null default 0
);
create table vouchers (
  id serial primary key, company_id int not null references companies(id),
  kind text not null check (kind in ('receipt','payment')),
  number int not null, branch_id int not null references branches(id), date date not null,
  ref text, sales_rep_id int references sales_reps(id), cost_center_id int references cost_centers(id),
  counterparty text, method text check (method in ('cash','cheque')), cheque_no text, cheque_date date,
  about text, cash_account_id int references accounts(id), cash_memo text, notes text,
  total bigint not null, status text not null default 'posted' check (status in ('posted','voided')),
  entry_id int references journal_entries(id), void_entry_id int references journal_entries(id),
  created_by int not null, created_by_name text not null,
  via text not null default 'web' check (via in ('web','ai','seed')),
  request_id text,
  created_at timestamptz not null default now(),
  unique (company_id, kind, number), unique (company_id, request_id)
);
create table voucher_lines (
  id bigserial primary key, company_id int not null references companies(id),
  voucher_id int not null references vouchers(id), branch_id int not null references branches(id),
  account_id int not null references accounts(id), party_id int references parties(id),
  description text, amount bigint not null, cost_center_id int references cost_centers(id)
);
create table zatca_state (company_id int primary key references companies(id), icv int not null default 0, last_hash text not null);
create table invoice_shares (
  token_hash text primary key, company_id int not null references companies(id),
  invoice_id int not null references invoices(id), branch_id int not null references branches(id),
  expires_at timestamptz not null, created_at timestamptz not null default now()
);
create table send_log (
  id bigserial primary key, company_id int not null references companies(id),
  invoice_id int not null references invoices(id), branch_id int not null references branches(id),
  channel text not null, recipient text not null, status text not null, user_name text not null, at timestamptz not null default now()
);

-- ============================================================ audit & AI state
create table audit_log (
  id         bigserial primary key,
  company_id int,
  at         timestamptz not null default now(),
  user_id    int,
  user_name  text not null,
  via        text not null,
  action     text not null,
  entity     text,
  entity_id  int,
  reason     text,
  before     jsonb,
  after      jsonb
);
create table access_log (
  id bigserial primary key, company_id int not null references companies(id), at timestamptz not null default now(),
  user_id int, user_name text, role text, via text, action text not null, ip text
);
create table ai_conversations (id text primary key, company_id int not null references companies(id), user_id int not null, messages jsonb not null default '[]', updated_at timestamptz not null default now());
create table ai_pending (id text primary key, company_id int not null references companies(id), user_id int not null, tool text not null, input jsonb not null, input_hash text not null, summary text not null, expires_at timestamptz not null);

-- ============================================================ row-level security
do $$
declare t text;
begin
  -- company-scoped tables: only the company in context is visible
  foreach t in array array['memberships','invitations','branches','cost_centers','sales_reps','accounts',
    'account_definitions','account_codes','fiscal_years','periods','period_events','review_cycles','adjustment_batches',
    'entry_sequences','drafts','attachments','report_snapshots','closing_runs','items','item_units',
    'doc_sequences','zatca_state','access_log','ai_conversations','ai_pending','ai_credit_ledger'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_only on %I using (company_id = ctx_company()) with check (company_id = ctx_company())', t);
  end loop;
  -- company + branch scoped tables
  foreach t in array array['journal_entries','journal_lines','warehouses','item_stock','invoices','invoice_lines','vouchers','voucher_lines','invoice_shares','send_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy company_branch on %I using (company_id = ctx_company() and branch_ok(branch_id)) with check (company_id = ctx_company() and branch_ok(branch_id))', t);
  end loop;
end $$;

-- customers/suppliers: shared ones (no branch) are visible to every member of the company
alter table parties enable row level security; alter table parties force row level security;
create policy company_party on parties using (company_id = ctx_company() and (branch_id is null or branch_ok(branch_id)))
  with check (company_id = ctx_company() and (branch_id is null or branch_ok(branch_id)));

-- companies: a session sees only the company in context (platform listings use a separate privileged path)
alter table companies enable row level security; alter table companies force row level security;
create policy company_self on companies using (id = ctx_company() or current_setting('app.platform', true) = 'on')
  with check (id = ctx_company() or current_setting('app.platform', true) = 'on');
-- memberships/invitations also need a platform view (company lists, invitation acceptance)
create policy platform_view on memberships using (current_setting('app.platform', true) = 'on') with check (current_setting('app.platform', true) = 'on');
create policy platform_view on invitations using (current_setting('app.platform', true) = 'on') with check (current_setting('app.platform', true) = 'on');
create policy platform_view on ai_credit_ledger using (current_setting('app.platform', true) = 'on') with check (current_setting('app.platform', true) = 'on');

-- audit log: a company sees its own rows; platform events (company_id null) only on the platform path
alter table audit_log enable row level security; alter table audit_log force row level security;
create policy company_audit on audit_log using (company_id = ctx_company() or current_setting('app.platform', true) = 'on')
  with check (company_id = ctx_company() or (company_id is null and current_setting('app.platform', true) = 'on') or current_setting('app.platform', true) = 'on');
-- branch names are shown in a person's company list (cross-company path)
create policy platform_view on branches using (current_setting('app.platform', true) = 'on');
-- Stage 3A: preserve historical finance; add ownership and immutable-event guards.
-- The migration runner holds an exclusive upgrade lock and rejects unsafe legacy
-- rows before this DDL. NULL construction_xid means an already sealed legacy
-- entry, not an invented historical transaction or author.
alter table journal_entries add column construction_xid xid8;

-- Creation identity is optional; editing an existing draft keeps its separate
-- optimistic version contract. Existing drafts have no fabricated request.
alter table drafts add column request_id text;
alter table drafts add column request_hash text;
alter table drafts add constraint drafts_request_identity unique (company_id, request_id);
alter table drafts add constraint drafts_request_pair check ((request_id is null) = (request_hash is null));

create unique index one_company_opening on journal_entries(company_id) where purpose = 'opening';

create function stamp_journal_construction() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  -- A caller-supplied value can never authorize a later append transaction.
  new.construction_xid := pg_catalog.pg_current_xact_id();
  return new;
end $$;
create trigger journal_construction before insert on journal_entries
  for each row execute function stamp_journal_construction();

-- Commit ordering is represented by a monotonic revision, never now()'s
-- transaction-start timestamp. Every accepted new head owns one increment,
-- including constrained raw app INSERTs; a failed construction rolls it back.
create function guard_book_revision() returns trigger language plpgsql as $$
begin
  if new.book_version < old.book_version then raise exception 'مرجع الدفتر لا يعود إلى إصدار سابق'; end if;
  return new;
end $$;
create trigger companies_book_revision before update of book_version on companies
  for each row execute function guard_book_revision();
create function advance_journal_revision() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  update public.companies set book_version = book_version + 1 where id = new.company_id;
  if not found then raise exception 'شركة القيد غير موجودة في النطاق المسموح'; end if;
  return new;
end $$;
create trigger journal_book_revision after insert on journal_entries
  for each row execute function advance_journal_revision();

create function guard_journal_line_insert() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
declare h public.journal_entries%rowtype;
begin
  select * into h from public.journal_entries where id = new.entry_id;
  if not found or h.construction_xid is distinct from pg_catalog.pg_current_xact_id() then
    raise exception 'أسطر القيد تُبنى مع رأسه في معاملة واحدة؛ القيد الملتزم ثابت';
  end if;
  if new.company_id is distinct from h.company_id or new.date is distinct from h.date
     or new.purpose is distinct from h.purpose or new.batch_id is distinct from h.batch_id then
    raise exception 'شركة سطر القيد وتاريخه وغرضه ودفعة تسويته يجب أن تطابق الرأس';
  end if;
  return new;
end $$;
create trigger journal_lines_construction before insert on journal_lines
  for each row execute function guard_journal_line_insert();

-- Check the head at commit as well: a transaction with no line INSERT must fail.
-- Every line is one-sided/nonzero by the existing CHECK constraints.
drop trigger entry_balanced on journal_lines;
create or replace function check_entry_balanced() returns trigger language plpgsql security definer
set search_path = pg_catalog, public set row_security = off as $$
declare d numeric; c numeric; n int; original public.journal_entries%rowtype;
begin
  select coalesce(sum(debit),0), coalesce(sum(credit),0), count(*) into d, c, n
    from public.journal_lines where entry_id = new.id and company_id = new.company_id;
  if d <> c then raise exception 'القيد غير متوازن: المدين % لا يساوي الدائن %', d, c; end if;
  if n < 2 then raise exception 'القيد يحتاج سطرين مؤثرين على الأقل'; end if;
  if new.reverses_entry_id is not null then
    select * into original from public.journal_entries
      where id = new.reverses_entry_id and company_id = new.company_id;
    if not found or original.purpose = 'closing'
       or new.purpose is distinct from (case when original.purpose = 'adjustment' then 'adjustment' else 'normal' end)
       or new.branch_id is distinct from original.branch_id
       or new.equity_class is distinct from original.equity_class then
      raise exception 'العكس المرتبط لا يطابق الأصل كاملًا في الشركة والأبعاد والغرض';
    end if;
    -- EXCEPT ALL retains duplicate lines and their multiplicity. An employee
    -- seeing a balanced subset of a multi-branch original cannot label it a
    -- full reversal. This private trigger reads only the two fixed entry ids
    -- in NEW.company_id and returns no hidden line, amount, or dimension.
    if exists (
      (select account_id, debit, credit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = original.id and company_id = new.company_id
       except all
       select account_id, credit, debit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = new.id and company_id = new.company_id)
      union all
      (select account_id, credit, debit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = new.id and company_id = new.company_id
       except all
       select account_id, debit, credit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = original.id and company_id = new.company_id)
    ) then raise exception 'العكس المرتبط يجب أن يعكس جميع أسطر الأصل وأبعاده دون سقوط أو تكرار'; end if;
  end if;
  return null;
end $$;
create constraint trigger entry_complete after insert on journal_entries
  deferrable initially deferred for each row execute function check_entry_balanced();

-- Global identities are retained. A composite FK additionally proves ownership
-- without relying on visibility or a caller-controlled company context.
do $$
declare t text;
begin
  foreach t in array array['branches','accounts','parties','cost_centers','fiscal_years','periods',
    'review_cycles','adjustment_batches','journal_entries','drafts','closing_runs','sales_reps',
    'warehouses','items','invoices','vouchers'] loop
    execute format('alter table public.%I add constraint %I unique (company_id, id)', t, t || '_company_identity');
  end loop;
end $$;

do $$
declare r record;
begin
  for r in select * from (values
    ('memberships','branch_id','branches'), ('invitations','branch_id','branches'),
    ('branches','cash_account_id','accounts'), ('warehouses','branch_id','branches'), ('sales_reps','branch_id','branches'),
    ('accounts','parent_id','accounts'), ('accounts','branch_id','branches'),
    ('account_definitions','account_id','accounts'), ('account_codes','account_id','accounts'),
    ('periods','year_id','fiscal_years'), ('period_events','year_id','fiscal_years'), ('period_events','period_id','periods'),
    ('review_cycles','year_id','fiscal_years'), ('adjustment_batches','cycle_id','review_cycles'),
    ('parties','branch_id','branches'),
    ('journal_entries','year_id','fiscal_years'), ('journal_entries','batch_id','adjustment_batches'),
    ('journal_entries','source_entry_id','journal_entries'), ('journal_entries','reverses_entry_id','journal_entries'),
    ('journal_entries','branch_id','branches'), ('journal_entries','closing_run_id','closing_runs'), ('journal_entries','draft_id','drafts'),
    ('journal_lines','entry_id','journal_entries'), ('journal_lines','account_id','accounts'), ('journal_lines','batch_id','adjustment_batches'),
    ('journal_lines','branch_id','branches'), ('journal_lines','party_id','parties'), ('journal_lines','cost_center_id','cost_centers'),
    ('drafts','batch_id','adjustment_batches'), ('drafts','source_entry_id','journal_entries'), ('drafts','reverses_entry_id','journal_entries'),
    ('drafts','branch_id','branches'), ('drafts','entry_id','journal_entries'),
    ('attachments','draft_id','drafts'), ('attachments','entry_id','journal_entries'),
    ('report_snapshots','year_id','fiscal_years'), ('report_snapshots','closing_run_id','closing_runs'),
    ('report_snapshots','last_entry_id','journal_entries'),
    ('closing_runs','year_id','fiscal_years'), ('closing_runs','result_account_id','accounts'), ('closing_runs','entry_id','journal_entries'),
    ('fiscal_years','last_closing_run_id','closing_runs'),
    ('invoices','branch_id','branches'), ('invoices','party_id','parties'), ('invoices','sales_rep_id','sales_reps'),
    ('invoices','cost_center_id','cost_centers'), ('invoices','original_invoice_id','invoices'), ('invoices','entry_id','journal_entries'),
    ('vouchers','branch_id','branches'), ('vouchers','sales_rep_id','sales_reps'), ('vouchers','cost_center_id','cost_centers'),
    ('vouchers','cash_account_id','accounts'), ('vouchers','entry_id','journal_entries'), ('vouchers','void_entry_id','journal_entries'),
    ('voucher_lines','voucher_id','vouchers'), ('voucher_lines','branch_id','branches'), ('voucher_lines','account_id','accounts'),
    ('voucher_lines','party_id','parties'), ('voucher_lines','cost_center_id','cost_centers'),
    ('invoice_lines','invoice_id','invoices'), ('invoice_lines','branch_id','branches'), ('invoice_lines','item_id','items'),
    ('invoice_lines','warehouse_id','warehouses'), ('item_units','item_id','items'),
    ('item_stock','item_id','items'), ('item_stock','warehouse_id','warehouses'), ('item_stock','branch_id','branches'),
    ('invoice_shares','invoice_id','invoices'), ('invoice_shares','branch_id','branches'),
    ('send_log','invoice_id','invoices'), ('send_log','branch_id','branches')
  ) as refs(source_table, source_column, target_table) loop
    execute format('alter table public.%I add constraint %I foreign key (company_id, %I) references public.%I(company_id, id)',
      r.source_table, r.source_table || '_' || r.source_column || '_company_fk', r.source_column, r.target_table);
  end loop;
end $$;
alter table companies add constraint companies_result_account_company_fk
  foreign key (id, result_account_id) references accounts(company_id, id);

-- Drafts remain incomplete and unbalanced by design. Their JSON references must
-- nevertheless be owned by the company; they do not bypass relational FKs.
create function guard_draft_dimensions() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
declare l jsonb; r record; reference_id int; present boolean;
begin
  if jsonb_typeof(new.lines) is distinct from 'array' then raise exception 'أسطر المسودة يجب أن تكون مصفوفة'; end if;
  for l in select value from jsonb_array_elements(new.lines) loop
    if jsonb_typeof(l) is distinct from 'object' then raise exception 'سطر المسودة يجب أن يكون كائنًا'; end if;
    for r in select * from (values ('account_id','accounts'), ('party_id','parties'),
      ('cost_center_id','cost_centers'), ('branch_id','branches')) as refs(field, target_table) loop
      if l ->> r.field is not null then
        reference_id := (l ->> r.field)::int;
        execute format('select exists(select 1 from public.%I where id = $1 and company_id = $2)', r.target_table)
          into present using reference_id, new.company_id;
        if not present then raise exception 'مرجع % في المسودة لا يخص الشركة أو النطاق المخول', r.field; end if;
      end if;
    end loop;
  end loop;
  return new;
end $$;
create trigger drafts_dimensions before insert or update of company_id, lines on drafts
  for each row execute function guard_draft_dimensions();

-- Immutable evidence is distinct from editable operational state. Source search
-- found only INSERTs to these four evidence tables, never legitimate UPDATE/DELETE.
create function forbid_evidence_change() returns trigger language plpgsql as $$
begin raise exception 'دليل التدقيق ثابت ولا يُعدّل أو يُحذف'; end $$;
do $$
declare t text;
begin
  foreach t in array array['audit_log','access_log','period_events','platform_audit'] loop
    execute format('create trigger %I before update or delete on public.%I for each row execute function public.forbid_evidence_change()',
      t || '_immutable', t);
  end loop;
end $$;

-- Only the migration runner supplies this role name; role/table owners remain
-- separate. The application cannot update a seal, disable triggers, or erase
-- fixed evidence. Ordinary INSERTs remain subject to all database guards.
do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  if coalesce(app_role, '') <> '' then
    execute format('revoke update, delete, truncate, trigger on public.journal_entries, public.journal_lines, public.report_snapshots,
      public.audit_log, public.access_log, public.period_events, public.platform_audit from %I', app_role);
    execute format('revoke all on function public.stamp_journal_construction(), public.guard_journal_line_insert(), public.guard_draft_dimensions(),
      public.forbid_evidence_change(), public.check_entry_balanced(), public.guard_book_revision(), public.advance_journal_revision() from %I', app_role);
  end if;
end $$;
revoke all on function stamp_journal_construction(), guard_journal_line_insert(), guard_draft_dimensions(),
  forbid_evidence_change(), check_entry_balanced(), guard_book_revision(), advance_journal_revision() from public;
-- Existing requests remain identifiable but not comparable: NULL does not
-- fabricate the content the original caller accepted. The channel service
-- rejects a replay of that legacy identity with an explicit conflict.
alter table invoices add column request_hash text;
alter table vouchers add column request_hash text;
alter table invoices add constraint invoices_request_hash_format
  check (request_hash is null or (request_id is not null and request_hash ~ '^s3b:[0-9a-f]{64}$'));
alter table vouchers add constraint vouchers_request_hash_format
  check (request_hash is null or (request_id is not null and request_hash ~ '^s3b:[0-9a-f]{64}$'));
-- IAS 7 is a declared design basis for direct cash-flow reports, not an IFRS
-- compliance certificate. No account code/name inference or historical
-- financial backfill is performed: existing companies need explicit metadata.
alter table report_snapshots drop constraint report_snapshots_report_type_check;
alter table report_snapshots add constraint report_snapshots_report_type_check
  check (report_type in ('trial_balance','income_statement','balance_sheet','equity_changes','worksheet','ledger','cash_flow'));

create table cash_flow_policies (
  id serial primary key,
  company_id int not null references companies(id),
  valid_from date not null,
  valid_to date not null,
  annual_period_start date not null,
  regime text not null check (regime in ('ias7_before_ifrs18','ias7_ifrs18_general')),
  entity_basis text not null check (entity_basis='general_no_specified_main_activity'),
  method text not null default 'direct' check (method = 'direct'),
  framework text not null default 'ias7_design_basis' check (framework = 'ias7_design_basis'),
  interest_paid text not null check (interest_paid in ('operating','financing')),
  interest_received text not null check (interest_received in ('operating','investing')),
  dividends_received text not null check (dividends_received in ('operating','investing')),
  dividends_paid text not null check (dividends_paid in ('operating','financing')),
  -- Investing/financing tax attribution needs underlying-operation evidence
  -- beyond this bounded design; the supported policy is operating only.
  income_taxes text not null check (income_taxes = 'operating'),
  rationale text not null check (length(btrim(rationale)) between 1 and 4000),
  created_by int not null references users(id),
  created_at timestamptz not null default clock_timestamp(),
  check (valid_to >= valid_from),
  -- IFRS 18 changes the general-entity options for annual periods beginning
  -- from 2027. The explicit annual period and entity basis prevent silently
  -- borrowing an older or sector-specific policy.
  check ((regime='ias7_before_ifrs18' and annual_period_start<date '2027-01-01')
    or (regime='ias7_ifrs18_general' and annual_period_start>=date '2027-01-01'
      and interest_paid='financing' and dividends_paid='financing'
      and interest_received='investing' and dividends_received='investing')),
  exclude using gist (company_id with =, daterange(valid_from,valid_to,'[]') with &&)
);

-- A new dated definition takes effect from its stated date. Earlier definitions
-- stay present, allowing old snapshots to retain their original metadata.
create table cash_flow_account_definitions (
  id serial primary key,
  company_id int not null references companies(id),
  account_id int not null,
  valid_from date not null,
  kind text not null check (kind in ('cash','cash_equivalent','non_cash')),
  activity text check (activity in ('operating','investing','financing')),
  semantic text not null default 'general' check (semantic in
    ('general','interest_paid','interest_received','dividends_received','dividends_paid','income_taxes')),
  rationale text not null check (length(btrim(rationale)) between 1 and 4000),
  created_by int not null references users(id),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (company_id,account_id) references accounts(company_id,id),
  unique (company_id,account_id,valid_from),
  check (kind='non_cash' or (activity is null and semantic='general'))
);

-- Explicit allocations describe an existing immutable entry; they never alter
-- its amount, line, author, date or source. Latest id is the current revision.
create table cash_flow_entry_classifications (
  id serial primary key,
  company_id int not null references companies(id),
  entry_id int not null,
  allocations jsonb not null default '[]'::jsonb check (jsonb_typeof(allocations)='array'),
  noncash_note text,
  reason text not null check (length(btrim(reason)) between 1 and 4000),
  created_by int not null references users(id),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (company_id,entry_id) references journal_entries(company_id,id)
);
create index cash_flow_entry_classification_revision on cash_flow_entry_classifications(company_id,entry_id,id desc);

create function guard_cash_flow_metadata() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
declare actor int := nullif(current_setting('app.user_id',true),'')::int;
  a public.accounts%rowtype; annual_start date; allocation jsonb; cash_id bigint; other_id bigint;
begin
  if actor is null or current_setting('app.branch_scope',true) is distinct from 'all'
     or not exists(select 1 from public.users u join public.companies co on co.id=new.company_id
       where u.id=actor and u.active and (
         (co.status='active' and (co.expires_at is null or co.expires_at>clock_timestamp())
           and exists(select 1 from public.memberships m where m.company_id=new.company_id
             and m.user_id=actor and m.role='manager' and m.status='active'))
         -- Match resolveCtx's explicit platform-support path. A current employee
         -- membership in a live company takes precedence over global admin.
         or (u.is_platform_admin and not (co.status='active'
           and (co.expires_at is null or co.expires_at>clock_timestamp())
           and exists(select 1 from public.memberships m where m.company_id=new.company_id
             and m.user_id=actor and m.status='active'))))) then
    raise exception 'تعريفات التدفقات تحتاج مدير الشركة ونطاقها الكامل';
  end if;
  -- Metadata actor is taken from the authenticated transaction context.
  new.created_by := actor;
  new.created_at := clock_timestamp();
  if tg_table_name='cash_flow_policies' then
    select start_date into annual_start from public.fiscal_years where company_id=new.company_id
      and new.valid_from>=start_date and new.valid_to<=end_date;
    if not found or new.annual_period_start is distinct from annual_start
       or new.regime is distinct from (case when annual_start<date '2027-01-01'
         then 'ias7_before_ifrs18' else 'ias7_ifrs18_general' end) then
      raise exception 'سياسة التدفقات تحتاج سنة مالية واحدة وأساس إصدار متفقًا مع بدايتها';
    end if;
  elsif tg_table_name='cash_flow_account_definitions' then
    select * into a from public.accounts where company_id=new.company_id and id=new.account_id for share;
    if not found or a.is_group or a.deleted_at is not null or new.valid_from<a.start_date
       or (a.stop_date is not null and new.valid_from>a.stop_date) then
      raise exception 'تعريف التدفق يحتاج حسابًا فرعيًا محليًا ساريًا';
    end if;
    if new.kind in ('cash','cash_equivalent') and (a.classification<>'asset' or a.closing<>'permanent') then
      raise exception 'النقد وما في حكمه يحتاج حساب أصل دائم';
    end if;
  elsif tg_table_name='cash_flow_entry_classifications' then
    if not exists(select 1 from public.journal_entries where company_id=new.company_id
      and id=new.entry_id and purpose not in ('opening','closing')) then
      raise exception 'أرصدة الافتتاح والإقفال ليست أنشطة تدفق';
    end if;
    for allocation in select value from jsonb_array_elements(new.allocations) loop
      if jsonb_typeof(allocation) is distinct from 'object'
         or coalesce(allocation->>'cash_line_id','') !~ '^[1-9][0-9]*$'
         or coalesce(allocation->>'counterpart_line_id','') !~ '^[1-9][0-9]*$'
         or jsonb_typeof(allocation->'amount') is distinct from 'string'
         or coalesce(allocation->>'amount','') !~ '^[0-9]{1,18}(\.[0-9]{1,2})?$'
         or (allocation->>'amount')::numeric<=0 or (allocation->>'amount')::numeric>9999999999999999.99
         or coalesce(allocation->>'activity','') not in ('operating','investing','financing','internal_transfer') then
        raise exception 'تخصيص التدفق يحتاج سطرين ومبلغًا عشريًا موجبًا ونشاطًا معلومًا';
      end if;
      cash_id := (allocation->>'cash_line_id')::bigint;
      other_id := (allocation->>'counterpart_line_id')::bigint;
      if cash_id=other_id or not exists(select 1 from public.journal_lines
           where company_id=new.company_id and entry_id=new.entry_id and id=cash_id)
         or not exists(select 1 from public.journal_lines
           where company_id=new.company_id and entry_id=new.entry_id and id=other_id) then
        raise exception 'أسطر التخصيص يجب أن تنتمي إلى القيد والشركة نفسيهما';
      end if;
    end loop;
  end if;
  return new;
end $$;

create function advance_cash_flow_revision() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  update public.companies set book_version=book_version+1 where id=new.company_id;
  if not found then raise exception 'شركة تعريف التدفق غير موجودة في النطاق المسموح'; end if;
  return new;
end $$;

-- A dated cash meaning already promises an asset leaf. Even an account with
-- no journal use yet must not lose that meaning through a concurrent chart
-- edit. Keeping historical cash definitions also preserves snapshot tracing.
create function guard_cash_flow_account_structure() returns trigger language plpgsql
set search_path = pg_catalog, public as $$
begin
  if (new.is_group or new.classification<>'asset' or new.closing is distinct from 'permanent'
      or new.deleted_at is not null) and exists(select 1 from public.cash_flow_account_definitions
        where company_id=old.company_id and account_id=old.id and kind in ('cash','cash_equivalent')) then
    raise exception 'الحساب ذو تعريف نقدي تاريخي يبقى أصلًا دائمًا فرعيًا';
  end if;
  return new;
end $$;
create trigger cash_flow_account_structure before update of classification,closing,is_group,deleted_at on accounts
  for each row execute function guard_cash_flow_account_structure();

do $$
declare t text; app_role text := current_setting('daftar.app_role',true);
begin
  foreach t in array array['cash_flow_policies','cash_flow_account_definitions','cash_flow_entry_classifications'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('alter table public.%I force row level security',t);
    execute format('create policy company_only on public.%I using (company_id=public.ctx_company()) with check (company_id=public.ctx_company())',t);
    execute format('create trigger %I before insert on public.%I for each row execute function public.guard_cash_flow_metadata()',t||'_valid',t);
    execute format('create trigger %I before update or delete on public.%I for each row execute function public.forbid_evidence_change()',t||'_immutable',t);
    execute format('create trigger %I after insert on public.%I for each row execute function public.advance_cash_flow_revision()',t||'_revision',t);
    if coalesce(app_role,'')<>'' then
      execute format('grant select,insert on public.%I to %I',t,app_role);
      execute format('grant usage,select on sequence public.%I to %I',t||'_id_seq',app_role);
      execute format('revoke update,delete,truncate,trigger on public.%I from %I',t,app_role);
    end if;
  end loop;
  if coalesce(app_role,'')<>'' then
    execute format('revoke all on function public.guard_cash_flow_metadata(),public.advance_cash_flow_revision(),public.guard_cash_flow_account_structure() from %I',app_role);
  end if;
end $$;
revoke all on function guard_cash_flow_metadata(),advance_cash_flow_revision(),guard_cash_flow_account_structure() from public;

-- ==== product pack — generated from db/migrations-product by server/scripts/build-schema-snapshot.ts; do not edit below ====

-- ---- 0004-close-reversal.sql
-- A close correction keeps the original transfer and adds a linked reversal.
-- The replacement close is a later transfer. Nothing here rewrites old runs.
alter table closing_runs drop constraint closing_runs_kind_check;
alter table closing_runs add constraint closing_runs_kind_check
  check (kind in ('transfer', 'verify', 'reversal'));

create or replace function check_entry_balanced() returns trigger language plpgsql security definer
set search_path = pg_catalog, public set row_security = off as $$
declare d numeric; c numeric; n int; original public.journal_entries%rowtype;
begin
  select coalesce(sum(debit),0), coalesce(sum(credit),0), count(*) into d, c, n
    from public.journal_lines where entry_id = new.id and company_id = new.company_id;
  if d <> c then raise exception 'القيد غير متوازن: المدين % لا يساوي الدائن %', d, c; end if;
  if n < 2 then raise exception 'القيد يحتاج سطرين مؤثرين على الأقل'; end if;
  if new.reverses_entry_id is not null then
    select * into original from public.journal_entries
      where id = new.reverses_entry_id and company_id = new.company_id;
    if not found
       or new.branch_id is distinct from original.branch_id
       or new.equity_class is distinct from original.equity_class then
      raise exception 'العكس المرتبط لا يطابق الأصل كاملًا في الشركة والأبعاد والغرض';
    end if;
    -- A closing entry is reversed only by the close service, as another closing entry.
    if original.purpose = 'closing' then
      if new.purpose is distinct from 'closing' or new.origin is distinct from 'closing' or new.closing_run_id is null then
        raise exception 'قيد الإقفال النظامي لا يُعكس إلا بعكس إقفال مخول';
      end if;
    elsif new.purpose is distinct from (case when original.purpose = 'adjustment' then 'adjustment' else 'normal' end) then
      raise exception 'العكس المرتبط لا يطابق الأصل كاملًا في الشركة والأبعاد والغرض';
    end if;
    if exists (
      (select account_id, debit, credit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = original.id and company_id = new.company_id
       except all
       select account_id, credit, debit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = new.id and company_id = new.company_id)
      union all
      (select account_id, credit, debit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = new.id and company_id = new.company_id
       except all
       select account_id, debit, credit, party_id, cost_center_id, branch_id from public.journal_lines
         where entry_id = original.id and company_id = new.company_id)
    ) then raise exception 'العكس المرتبط يجب أن يعكس جميع أسطر الأصل وأبعاده دون سقوط أو تكرار'; end if;
  end if;
  return null;
end $$;

-- ---- 0005-reverse-reason.sql
alter table drafts add column reverse_reason text;

-- ---- 0006-fabric-cycle.sql
-- Fabric purchase and sales documents. Posted amounts stay in the journal.
-- Valuation rows are the company moving average and may change.
-- A posted fabric document is not updated; a correction is a new reversal row.

alter table memberships add column operation_grants text[];
alter table memberships add constraint memberships_operation_grants_known
  check (operation_grants is null or operation_grants <@ array['journal','invoice','fabric']::text[]);

create table item_valuations (
  company_id int not null references companies(id),
  item_id int not null references items(id),
  qty bigint not null default 0,
  value bigint not null default 0,
  average bigint not null default 0,
  last_actual bigint,
  pending_qty bigint not null default 0,
  pending_value bigint not null default 0,
  estimate bigint,
  version int not null default 0,
  primary key (company_id, item_id)
);

create table fabric_documents (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null check (kind in ('shipment','receipt','sale','advance','collection','reversal')),
  number int not null,
  date date not null,
  branch_id int references branches(id),
  party_id int references parties(id),
  entry_id int references journal_entries(id),
  reverses_id int references fabric_documents(id),
  request_id text,
  payload jsonb not null,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, kind, number),
  unique (company_id, request_id)
);
create index fabric_documents_company on fabric_documents(company_id, id desc);

create table fabric_open (
  document_id int primary key references fabric_documents(id),
  company_id int not null references companies(id),
  item_id int references items(id),
  remaining_net bigint not null,
  remaining_gross bigint not null,
  remaining_metres bigint not null
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['item_valuations','fabric_documents','fabric_open'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  create trigger fabric_documents_immutable before update or delete on fabric_documents
    for each row execute function public.forbid_evidence_change();
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.item_valuations to %I', app_role);
    execute format('grant select,insert,update,delete on public.fabric_open to %I', app_role);
    execute format('grant select,insert on public.fabric_documents to %I', app_role);
    execute format('grant usage,select on sequence public.fabric_documents_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.fabric_documents from %I', app_role);
    execute format('revoke delete,truncate,trigger on public.item_valuations from %I', app_role);
    execute format('revoke truncate,trigger on public.fabric_open from %I', app_role);
  end if;
end $$;

-- ---- 0007-purchasing-cycle.sql
-- Fabric purchasing cycle. Posted amounts stay in the journal.
-- Valuations, rolls and open supplier lots are projections and may change.
-- A posted purchasing document is not updated; a correction is a new document.

alter table items add column model text;
alter table items add column color text;
alter table items add column width_cm int;

alter table item_valuations add column bucket_cogs bigint not null default 0;
alter table item_valuations add column bucket_loss bigint not null default 0;
alter table item_valuations add column bucket_rounding bigint not null default 0;
alter table item_valuations add column bucket_variance bigint not null default 0;
alter table item_valuations add column transit_value bigint not null default 0;
alter table item_valuations add column allowance bigint not null default 0;

create table account_role_bindings (
  company_id int not null references companies(id),
  role_key text not null,
  account_id int not null references accounts(id),
  effective_from date not null,
  effective_to date,
  primary key (company_id, role_key, effective_from)
);

create table trade_plans (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null check (kind in ('request','quote','order')),
  number int not null,
  party_id int references parties(id),
  branch_id int references branches(id),
  status text not null default 'draft' check (status in ('draft','approved','cancelled')),
  note text,
  unique (company_id, kind, number)
);

create table shipments (
  id serial primary key,
  company_id int not null references companies(id),
  number int not null,
  name text not null,
  supplier_id int references parties(id),
  branch_id int references branches(id),
  ownership text not null default 'before_control' check (ownership in ('before_control','in_transit','received')),
  closed boolean not null default false,
  unique (company_id, number)
);

create table pur_documents (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null,
  number int not null,
  date date not null,
  branch_id int references branches(id),
  party_id int references parties(id),
  shipment_id int references shipments(id),
  entry_id int references journal_entries(id),
  request_id text,
  external_ref text,
  currency text not null default 'SAR',
  fx_rate bigint not null default 1000000,
  payload jsonb not null,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, kind, number),
  unique (company_id, request_id)
);
create unique index pur_supplier_invoice_ref on pur_documents(company_id, party_id, external_ref)
  where external_ref is not null and kind = 'invoice';

create table shipment_sources (
  id serial primary key,
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  document_id int not null references pur_documents(id),
  item_id int references items(id),
  kind text not null check (kind in ('goods','direct','shared','ineligible')),
  pricing_unit text not null default 'metre' check (pricing_unit in ('metre','roll')),
  base_amount bigint not null,
  metres bigint not null default 0,
  rolls int not null default 0
);

create table item_caps (
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  item_id int not null references items(id),
  pricing_unit text not null default 'metre' check (pricing_unit in ('metre','roll')),
  metres bigint not null default 0,
  rolls int not null default 0,
  revenue bigint not null default 0,
  goods_base bigint not null default 0,
  shared_base bigint not null default 0,
  goods_taken bigint not null default 0,
  shared_taken bigint not null default 0,
  taken_metres bigint not null default 0,
  taken_rolls int not null default 0,
  primary key (shipment_id, item_id)
);

create table allocation_versions (
  id serial primary key,
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  method text not null,
  basis text not null,
  status text not null check (status in ('draft','approved','stale')),
  signature text not null,
  shared_base bigint not null,
  created_by int not null,
  created_at timestamptz not null default now()
);
create table allocation_rows (
  company_id int not null references companies(id),
  version_id int not null references allocation_versions(id),
  item_id int not null references items(id),
  share_base bigint not null,
  direct_base bigint not null,
  primary key (version_id, item_id)
);

create table rolls (
  id serial primary key,
  company_id int not null references companies(id),
  barcode text not null,
  item_id int not null references items(id),
  shipment_id int references shipments(id),
  warehouse_id int references warehouses(id),
  original_length bigint not null,
  remaining_length bigint not null,
  status text not null default 'available' check (status in ('available','in_transit','quarantine','exhausted','returned','consignment')),
  unique (company_id, barcode)
);
create table roll_moves (
  id serial primary key,
  company_id int not null references companies(id),
  roll_id int not null references rolls(id),
  document_id int references pur_documents(id),
  qty bigint not null,
  reason text not null
);

create table stock_events (
  id serial primary key,
  company_id int not null references companies(id),
  item_id int not null references items(id),
  seq int not null,
  kind text not null check (kind in ('receipt','issue','damage','supplier_return')),
  qty bigint not null,
  cost bigint not null default 0,
  claim bigint not null default 0,
  warehouse_id int not null default 0,
  shipment_id int references shipments(id),
  unique (company_id, item_id, seq)
);
create table stock_cost_adjustments (
  id serial primary key,
  company_id int not null references companies(id),
  event_id int not null references stock_events(id),
  amount bigint not null,
  document_id int not null references pur_documents(id)
);

create table stock_places (
  company_id int not null references companies(id),
  item_id int not null references items(id),
  warehouse_id int not null default 0,
  qty bigint not null,
  primary key (company_id, item_id, warehouse_id)
);

create table grni_lines (
  id serial primary key,
  company_id int not null references companies(id),
  event_id int not null references stock_events(id),
  item_id int not null references items(id),
  shipment_id int references shipments(id),
  qty bigint not null,
  matched_qty bigint not null default 0,
  historical_open bigint not null,
  carrying_open bigint not null,
  currency text not null default 'SAR',
  original_open bigint not null default 0,
  rate bigint not null default 1000000
);

create table supplier_open (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  document_id int references pur_documents(id),
  shipment_id int references shipments(id),
  currency text not null,
  kind text not null check (kind in ('payable','advance','credit')),
  original bigint not null,
  remaining_original bigint not null,
  carrying_base bigint not null,
  historical_base bigint not null,
  rate bigint not null
);

create table cash_positions (
  company_id int not null references companies(id),
  account_id int not null references accounts(id),
  currency text not null,
  original bigint not null,
  carrying bigint not null,
  primary key (company_id, account_id)
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array[
    'account_role_bindings','trade_plans','shipments','pur_documents','shipment_sources','item_caps',
    'allocation_versions','allocation_rows','rolls','roll_moves','stock_events','stock_cost_adjustments',
    'stock_places','grni_lines','supplier_open','cash_positions'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array['pur_documents','stock_events','stock_cost_adjustments','roll_moves'] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    foreach t in array array[
      'account_role_bindings','trade_plans','shipments','shipment_sources','item_caps','allocation_versions',
      'rolls','stock_places','grni_lines','supplier_open','cash_positions'
    ] loop
      execute format('grant select,insert,update on public.%I to %I', t, app_role);
    end loop;
    foreach t in array array['pur_documents','allocation_rows','roll_moves','stock_events','stock_cost_adjustments'] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
    end loop;
    execute format('grant usage,select on sequence public.trade_plans_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.shipments_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.pur_documents_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.shipment_sources_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.allocation_versions_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.rolls_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.roll_moves_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.stock_events_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.stock_cost_adjustments_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.grni_lines_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.supplier_open_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.pur_documents from %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.stock_events from %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.stock_cost_adjustments from %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.roll_moves from %I', app_role);
  end if;
end $$;

-- ---- 0008-operation-matrix.sql
-- Finer operation grants, and the same list stored on a pending invitation.
-- journal remains the older bundle. A null list keeps the previous meaning.

alter table memberships drop constraint memberships_operation_grants_known;
alter table memberships add constraint memberships_operation_grants_known
  check (operation_grants is null or operation_grants <@ array['journal','invoice','fabric','view','draft','post','approve','reverse','export','chart','periods']::text[]);

alter table invitations add column operation_grants text[];
alter table invitations add constraint invitations_operation_grants_known
  check (operation_grants is null or operation_grants <@ array['journal','invoice','fabric','view','draft','post','approve','reverse','export','chart','periods']::text[]);

-- ---- 0009-sales-cycle.sql
-- Sales cycle on the shared stock events and journal.
-- Posted sales documents are not updated. Open balances, reservations and payment state may change.

alter table parties add column billing jsonb not null default '{}';
alter table parties add column credit_limit bigint;
alter table parties add column credit_days int;
alter table parties add column stopped boolean not null default false;

alter table stock_events add column pending_qty bigint not null default 0;
alter table stock_events add column pending_cost bigint not null default 0;

do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.stock_events'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%kind%'
  loop
    execute format('alter table public.stock_events drop constraint %I', r.conname);
  end loop;
end $$;

alter table stock_events add constraint stock_events_kind_check
  check (kind in ('receipt','issue','damage','supplier_return','customer_return'));

create table sal_documents (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null,
  number int not null,
  date date not null,
  branch_id int references branches(id),
  party_id int references parties(id),
  entry_id int references journal_entries(id),
  request_id text,
  payload jsonb not null,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, kind, number),
  unique (company_id, request_id)
);
create index sal_documents_company on sal_documents(company_id, id desc);

create table sal_open (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  party_id int not null references parties(id),
  item_id int references items(id),
  kind text not null check (kind in ('ar','deferred','unbilled','advance','credit')),
  remaining_base bigint not null,
  remaining_metres bigint not null default 0,
  vat_remaining bigint not null default 0
);

create table sal_reservations (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  item_id int not null references items(id),
  roll_id int references rolls(id),
  warehouse_id int references warehouses(id),
  metres bigint not null,
  used bigint not null default 0,
  released bigint not null default 0,
  status text not null default 'open' check (status in ('open','closed'))
);

create table sal_payments (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  method text not null check (method in ('cash','transfer','mada')),
  status text not null check (status in ('pending','confirmed','failed','cancelled')),
  amount bigint not null,
  account_id int references accounts(id),
  provider_ref text,
  settled bigint not null default 0
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['sal_documents','sal_open','sal_reservations','sal_payments'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  create trigger sal_documents_immutable before update or delete on sal_documents
    for each row execute function public.forbid_evidence_change();
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.sal_documents to %I', app_role);
    execute format('grant select,insert,update,delete on public.sal_open to %I', app_role);
    execute format('grant select,insert,update on public.sal_reservations to %I', app_role);
    execute format('grant select,insert,update on public.sal_payments to %I', app_role);
    execute format('grant usage,select on sequence public.sal_documents_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.sal_open_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.sal_reservations_id_seq to %I', app_role);
    execute format('grant usage,select on sequence public.sal_payments_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.sal_documents from %I', app_role);
  end if;
end $$;

-- ---- 0010-cargo-shipments.sql
-- Logistics shipments. They track a delivery and may point at an invoice.
-- They do not post a journal entry, do not move stock, and do not change invoice totals.

create table cargo_shipments (
  id serial primary key,
  company_id int not null references companies(id),
  direction text not null check (direction in ('sale', 'purchase')),
  number int not null,
  date date not null,
  status text not null default 'draft' check (status in ('draft', 'prepared', 'in_transit', 'delivered', 'cancelled')),
  party_id int references parties(id),
  invoice_id int references invoices(id),
  branch_id int references branches(id),
  carrier text,
  tracking_no text,
  from_place text,
  to_place text,
  notes text,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, direction, number)
);
create index cargo_shipments_company on cargo_shipments(company_id, direction, id desc);
create index cargo_shipments_invoice on cargo_shipments(company_id, invoice_id);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.cargo_shipments enable row level security;
  alter table public.cargo_shipments force row level security;
  create policy company_only on public.cargo_shipments
    using (company_id = public.ctx_company())
    with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select, insert, update, delete on public.cargo_shipments to %I', app_role);
    execute format('grant usage, select on sequence public.cargo_shipments_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0011-cargo-shipment-invoices.sql
-- A shipment groups many invoices (goods, freight, customs, clearance …); an invoice sits in at most one shipment.
-- The grouping is for viewing the shipment's costs only: it posts no entry and does not touch item cost.
-- A shipment is open when created and is closed once all its costs are in; a closed shipment takes no more invoices.

create table cargo_shipment_invoices (
  company_id int not null references companies(id),
  shipment_id int not null references cargo_shipments(id) on delete cascade,
  invoice_id int not null references invoices(id),
  linked_by int not null,
  linked_at timestamptz not null default now(),
  primary key (invoice_id)
);
create index cargo_shipment_invoices_shipment on cargo_shipment_invoices(company_id, shipment_id);

insert into cargo_shipment_invoices(company_id, shipment_id, invoice_id, linked_by, linked_at)
select distinct on (invoice_id) company_id, id, invoice_id, created_by, created_at
from cargo_shipments where invoice_id is not null
order by invoice_id, id;

drop index cargo_shipments_invoice;
alter table cargo_shipments drop column invoice_id;

alter table cargo_shipments drop constraint cargo_shipments_status_check;
update cargo_shipments set status = case when status in ('delivered', 'cancelled') then 'closed' else 'open' end;
alter table cargo_shipments alter column status set default 'open';
alter table cargo_shipments add constraint cargo_shipments_status_check check (status in ('open', 'closed'));

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.cargo_shipment_invoices enable row level security;
  alter table public.cargo_shipment_invoices force row level security;
  create policy company_only on public.cargo_shipment_invoices
    using (company_id = public.ctx_company())
    with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select, insert, update, delete on public.cargo_shipment_invoices to %I', app_role);
  end if;
end $$;

-- ---- 0012-item-opening.sql
-- Opening quantity on a new item posts its own journal line. The entry stays
-- owned by the item card, so the ledger cannot reverse the stock without the card.

do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.journal_entries'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%origin%'
  loop
    execute format('alter table public.journal_entries drop constraint %I', r.conname);
  end loop;
end $$;

alter table journal_entries add constraint journal_entries_origin_check
  check (origin in ('journal','invoice','voucher','closing','import','item'));

-- ---- 0013-shipment-logistics.sql
-- One purchase shipment carries its own logistics and its own progress.
-- The statuses are separate because they move independently: goods can arrive
-- before the costs are complete, and payment never gates the close.

alter table shipments add column if not exists date date;
alter table shipments add column if not exists carrier text;
alter table shipments add column if not exists tracking_no text;
alter table shipments add column if not exists bill_of_lading text;
alter table shipments add column if not exists from_place text;
alter table shipments add column if not exists to_place text;
alter table shipments add column if not exists etd date;
alter table shipments add column if not exists eta date;
alter table shipments add column if not exists arrived_on date;
alter table shipments add column if not exists notes text;

alter table shipments add column if not exists logistics_status text not null default 'planned';
alter table shipments add column if not exists cost_status text not null default 'open';

do $$ begin
  alter table shipments add constraint shipments_logistics_status_ck
    check (logistics_status in ('planned','shipped','arrived','cleared','delivered'));
exception when duplicate_object then null; end $$;

do $$ begin
  alter table shipments add constraint shipments_cost_status_ck
    check (cost_status in ('open','complete'));
exception when duplicate_object then null; end $$;

update shipments set date = coalesce(date, current_date) where date is null;

-- ---- 0014-purchase-documents.sql
-- A purchase invoice becomes a document with lines instead of a payload blob.
-- A draft may be rewritten; once it posts, the rows are evidence and never change.
-- Nothing here rewrites what 0007 already posted: old documents keep their payload
-- and keep reading, and the engine fills the lines for every new document.

create table purchasing_document_lines (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  line_no int not null,
  kind text not null check (kind in ('goods','direct','shared','ineligible')),
  item_id int references items(id),
  description text,
  pricing_unit text not null default 'metre' check (pricing_unit in ('metre','roll')),
  metres bigint not null default 0,
  rolls int not null default 0,
  -- the supplier's own numbers, before anything is converted
  original_net bigint not null default 0,
  original_discount bigint not null default 0,
  original_tax bigint not null default 0,
  -- the same line in company money
  net_base bigint not null default 0,
  discount_base bigint not null default 0,
  tax_base bigint not null default 0,
  recoverable_ppm bigint not null default 1000000,
  allocation_method text,
  margin_group text,
  unique (document_id, line_no)
);

-- One invoice line can belong to two shipments (PUR-AT35, SET-38). The shares
-- are stored, not recomputed, so a later rate change cannot silently move cost.
create table purchase_line_shipment_allocations (
  id serial primary key,
  company_id int not null references companies(id),
  line_id int not null references purchasing_document_lines(id),
  shipment_id int references shipments(id),
  scope text not null default 'shipment' check (scope in ('shipment','unallocated')),
  base_amount bigint not null,
  metres bigint not null default 0,
  rolls int not null default 0
);

-- Tax is a component of the document, not a rate in code. Import VAT, reverse
-- charge and withholding each arrive as their own component with their own base.
create table document_tax_components (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  line_id int references purchasing_document_lines(id),
  kind text not null check (kind in ('vat','import_vat','reverse_charge','withholding','other')),
  code text,
  rate_ppm bigint not null default 0,
  original_base bigint not null default 0,
  original_amount bigint not null default 0,
  taxable_base bigint not null default 0,
  amount_base bigint not null default 0,
  recoverable_base bigint not null default 0,
  conversion_difference bigint not null default 0
);

-- Where a later cost landed. A cost that arrives after the metres moved cannot
-- all go to stock; these buckets are what the replay actually decided.
create table source_cost_adjustments (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  source_document_id int references pur_documents(id),
  shipment_id int references shipments(id),
  item_id int references items(id),
  bucket text not null check (bucket in ('unreceived','stock','cogs','return','damage','rounding')),
  amount bigint not null
);

alter table pur_documents add column if not exists state text not null default 'posted';
alter table pur_documents add column if not exists reversed_by int references pur_documents(id);
alter table pur_documents add column if not exists reverses int references pur_documents(id);
alter table pur_documents add column if not exists issue_date date;
alter table pur_documents add column if not exists supply_date date;
alter table pur_documents add column if not exists due_date date;
alter table pur_documents add column if not exists tax_point_date date;
alter table pur_documents add column if not exists supplier_snapshot jsonb;

do $$ begin
  alter table pur_documents add constraint pur_documents_state_ck
    check (state in ('draft','review','approved','posted','reversed'));
exception when duplicate_object then null; end $$;

-- A draft is not evidence. The immutability trigger from 0007 refuses every
-- update, so drafts live in their own table until they post.
create table pur_drafts (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null,
  state text not null default 'draft' check (state in ('draft','review','approved')),
  date date not null,
  branch_id int references branches(id),
  party_id int references parties(id),
  shipment_id int references shipments(id),
  external_ref text,
  currency text not null default 'SAR',
  fx_rate bigint not null default 1000000,
  body jsonb not null,
  posted_document_id int references pur_documents(id),
  created_by int not null,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz not null default now()
);

-- Several allocation drafts can sit side by side for comparison. Only one is
-- approved, and it goes stale the moment its sources, rates or quantities move.
alter table allocation_versions add column if not exists label text;
alter table allocation_versions add column if not exists plan jsonb;
alter table allocation_versions add column if not exists planning_only boolean not null default false;
alter table allocation_versions add column if not exists superseded_by int references allocation_versions(id);

alter table allocation_rows add column if not exists method text;
alter table allocation_rows add column if not exists revenue bigint not null default 0;

-- The scope that holds eligible cost nobody has assigned to a shipment yet
-- (PUR-S07, PUR-AT36). It is reclassed into shipments by one later document.
create table unallocated_cost (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  line_id int references purchasing_document_lines(id),
  party_id int references parties(id),
  base_amount bigint not null,
  remaining_base bigint not null,
  reclassed_by int references pur_documents(id)
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array[
    'purchasing_document_lines','purchase_line_shipment_allocations','document_tax_components',
    'source_cost_adjustments','pur_drafts','unallocated_cost'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array[
    'purchasing_document_lines','purchase_line_shipment_allocations','document_tax_components','source_cost_adjustments'
  ] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    foreach t in array array['pur_drafts','unallocated_cost'] loop
      execute format('grant select,insert,update,delete on public.%I to %I', t, app_role);
      execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
    end loop;
    foreach t in array array[
      'purchasing_document_lines','purchase_line_shipment_allocations','document_tax_components','source_cost_adjustments'
    ] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
      execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
      execute format('revoke update,delete,truncate,trigger on public.%I from %I', t, app_role);
    end loop;
  end if;
end $$;

create index purchasing_document_lines_doc on purchasing_document_lines(company_id, document_id);
create index purchase_line_shipment_allocations_line on purchase_line_shipment_allocations(company_id, line_id);
create index document_tax_components_doc on document_tax_components(company_id, document_id);
create index source_cost_adjustments_doc on source_cost_adjustments(company_id, document_id);
create index pur_drafts_open on pur_drafts(company_id, kind, state) where posted_document_id is null;
create index unallocated_cost_open on unallocated_cost(company_id) where reclassed_by is null;

-- ---- 0015-rolls-grni-estimates.sql
-- Rolls keep a supplier number and a reserved state. A GRNI match stores the
-- acquisition / carrying / FX split so a later revaluation cannot be rewritten
-- into inventory. Estimates are dated; only one row wins a given scope.

alter table rolls add column if not exists supplier_roll_no text;
alter table rolls add column if not exists energy_group text;

do $$ begin
  alter table rolls drop constraint if exists rolls_status_check;
exception when undefined_object then null; end $$;

alter table rolls add constraint rolls_status_check
  check (status in ('available','in_transit','quarantine','reserved','exhausted','returned','consignment'));

create table grni_match_bridge (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  grni_id int not null references grni_lines(id),
  historical_acquisition_base bigint not null,
  monetary_carrying_base bigint not null,
  fx_revaluation_released bigint not null,
  unique (document_id)
);

create table item_estimates (
  id serial primary key,
  company_id int not null references companies(id),
  item_id int not null references items(id),
  shipment_id int references shipments(id),
  warehouse_id int references warehouses(id),
  estimate bigint not null,
  effective_from date not null,
  effective_to date,
  reason text not null,
  created_by int not null,
  created_at timestamptz not null default now()
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['grni_match_bridge','item_estimates'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  execute 'create trigger grni_match_bridge_immutable before update or delete on public.grni_match_bridge for each row execute function public.forbid_evidence_change()';
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.grni_match_bridge to %I', app_role);
    execute format('grant usage,select on sequence public.grni_match_bridge_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.grni_match_bridge from %I', app_role);
    execute format('grant select,insert,update on public.item_estimates to %I', app_role);
    execute format('grant usage,select on sequence public.item_estimates_id_seq to %I', app_role);
  end if;
end $$;

create index item_estimates_scope on item_estimates(company_id, item_id, effective_from desc);

-- ---- 0016-settlement.sql
-- Settlement documents keep every allocation component. Credit lots, notes and
-- dated tax files live here so an as-of statement is history, not today's remaining.
-- Withholding and tax profiles stay off until an approved dated file is named.

create table tax_files (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null check (kind in ('vat','import_vat','reverse_charge','partial_recovery','withholding')),
  version int not null,
  name text not null,
  effective_from date not null,
  effective_to date,
  rate_ppm bigint not null default 0,
  recoverable_ppm bigint not null default 1000000,
  gross_up boolean not null default false,
  state text not null default 'draft' check (state in ('draft','approved','revoked')),
  payload jsonb not null default '{}',
  approved_by int,
  approved_at timestamptz,
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (company_id, kind, version)
);

create table settlement_documents (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  party_id int not null references parties(id),
  kind text not null check (kind in ('payment','collection','offset','cross','advance_cancel')),
  cash_account_id int references accounts(id),
  cash_branch_id int references branches(id),
  liability_branch_id int references branches(id),
  currency text not null,
  rate bigint not null,
  fee_base bigint not null default 0,
  fee_account_id int references accounts(id),
  tax_file_id int references tax_files(id),
  withholding_file_id int references tax_files(id),
  unique (document_id)
);

create table settlement_allocations (
  id serial primary key,
  company_id int not null references companies(id),
  settlement_id int not null references settlement_documents(id),
  lot_id int not null references supplier_open(id),
  original_amount bigint not null,
  ap_carrying_removed bigint not null default 0,
  advance_historical_removed bigint not null default 0,
  credit_carrying_removed bigint not null default 0,
  cash_base bigint not null default 0,
  acquisition_cost_adjustment bigint not null default 0,
  realized_fx bigint not null default 0,
  tax_conversion bigint not null default 0,
  fee_component bigint not null default 0
);

create table lot_ledger (
  id serial primary key,
  company_id int not null references companies(id),
  lot_id int not null references supplier_open(id),
  document_id int references pur_documents(id),
  date date not null,
  original_delta bigint not null default 0,
  remaining_delta bigint not null default 0,
  carrying_delta bigint not null default 0,
  historical_delta bigint not null default 0
);

create table supplier_notes (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  source_document_id int references pur_documents(id),
  return_document_id int references pur_documents(id),
  kind text not null check (kind in ('credit','debit')),
  scope text not null check (scope in ('source','rolls','metres','price')),
  metres bigint not null default 0,
  price_only boolean not null default false,
  unique (document_id)
);

create table supplier_note_rolls (
  company_id int not null,
  note_id int not null references supplier_notes(id),
  roll_id int not null references rolls(id),
  metres bigint not null,
  primary key (note_id, roll_id)
);

insert into lot_ledger (company_id, lot_id, document_id, date, original_delta, remaining_delta, carrying_delta, historical_delta)
select s.company_id, s.id, s.document_id, coalesce(d.date, current_date),
       s.original, s.remaining_original, s.carrying_base, s.historical_base
from supplier_open s
left join pur_documents d on d.id = s.document_id
where not exists (select 1 from lot_ledger l where l.lot_id = s.id);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array[
    'tax_files','settlement_documents','settlement_allocations','lot_ledger','supplier_notes','supplier_note_rolls'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array['settlement_documents','settlement_allocations','lot_ledger','supplier_notes','supplier_note_rolls'] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.tax_files to %I', app_role);
    execute format('grant usage,select on sequence public.tax_files_id_seq to %I', app_role);
    foreach t in array array['settlement_documents','settlement_allocations','lot_ledger','supplier_notes','supplier_note_rolls'] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
      if t <> 'supplier_note_rolls' then
        execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
      end if;
      execute format('revoke update,delete,truncate,trigger on public.%I from %I', t, app_role);
    end loop;
  end if;
end $$;

create index lot_ledger_asof on lot_ledger(company_id, lot_id, date);
create index tax_files_live on tax_files(company_id, kind, effective_from desc) where state = 'approved';
create index settlement_allocations_doc on settlement_allocations(company_id, settlement_id);
create index supplier_notes_party on supplier_notes(company_id, document_id);

-- ---- 0017-party-scope.sql
-- Local or foreign is a classification of the customer or supplier, independent of currency and branch.
-- It picks the control account for new documents only. Open items remember the control account
-- they were posted to, so a later settlement follows the source document, not today's card.
-- Rows written before this migration keep a null source and resolve as they did before.

alter table parties add column scope text not null default 'local' check (scope in ('local','foreign'));

alter table sal_open add column account_id int references accounts(id);
alter table supplier_open add column account_id int references accounts(id);

-- ---- 0018-currencies.sql
-- Foreign currencies kept by the company, with their hand-entered rates and their two accounting links.
-- The base currency (the company's own, SAR in this release) is never a row here: it is the company's currency at rate 1.
-- Saving a currency, a rate or a link posts nothing and changes no document; documents keep their own rate snapshot.

create table currencies (
  id serial primary key,
  company_id int not null references companies(id),
  code text not null check (code ~ '^[A-Z]{3}$' and code <> 'SAR'),
  name_ar text not null,
  name_en text not null,
  symbol text not null,
  decimals smallint not null check (decimals between 0 and 4),
  status text not null default 'active' check (status in ('active','suspended')),
  version int not null default 1,
  request_id text,
  created_by int not null,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz not null default now(),
  unique (company_id, code),
  unique (company_id, request_id)
);

-- One rate means one thing: SAR for one unit of the foreign currency. Rows are never changed or removed;
-- a correction for a date is a newer row for that date, and the newest row of a date is the one suggested.
create table currency_rates (
  id serial primary key,
  company_id int not null references companies(id),
  currency_id int not null references currencies(id),
  rate numeric(20,8) not null check (rate > 0),
  effective_date date not null,
  created_by int not null,
  created_at timestamptz not null default now()
);
create index currency_rates_lookup on currency_rates(company_id, currency_id, effective_date, id);

-- The gain and loss accounts of a currency, by account identity, dated. A null start is the first link,
-- in force from the beginning. A later link applies from its date onward; posted entries keep their own accounts.
create table currency_links (
  id serial primary key,
  company_id int not null references companies(id),
  currency_id int not null references currencies(id),
  gain_account_id int not null references accounts(id),
  loss_account_id int not null references accounts(id),
  effective_from date,
  reason text,
  created_by int not null,
  created_at timestamptz not null default now()
);
create unique index currency_links_start on currency_links(currency_id, coalesce(effective_from, '-infinity'::date));

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['currencies','currency_rates','currency_links'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array['currency_rates','currency_links'] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.currencies to %I', app_role);
    foreach t in array array['currencies','currency_rates','currency_links'] loop
      execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
    end loop;
    foreach t in array array['currency_rates','currency_links'] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
      execute format('revoke update,delete,truncate,trigger on public.%I from %I', t, app_role);
    end loop;
  end if;
end $$;

-- ---- 0019-supplier-card.sql
-- The supplier card (handoff «قائمة الموردين وبطاقة إضافة مورد» v1.0). One card per supplier for the whole company.
-- Saving a card posts nothing. Documents keep their own snapshot; a later edit never rewrites them.
-- Address, legal name and VAT status stay in billing (as customers already keep them); the tax number stays in vat_number.

alter table parties add column reference text check (reference is null or length(reference) between 1 and 30);
alter table parties add column trade_name text;
alter table parties add column contact_name text;
alter table parties add column phone2 text;
alter table parties add column email2 text;
alter table parties add column website text;
alter table parties add column currency text;
alter table parties add column payables_account_id int references accounts(id);
alter table parties add column advance_account_id int references accounts(id);
alter table parties add column terms_mode text check (terms_mode in ('settings','custom'));
alter table parties add column terms_days int check (terms_days between 0 and 3650);
alter table parties add column branch_access text not null default 'all' check (branch_access in ('all','selected'));
alter table parties add column bank jsonb not null default '{}';
alter table parties add column custom_fields jsonb not null default '[]';
alter table parties add column notes text;
alter table parties add column linked_customer_id int references parties(id);
alter table parties add column request_id text;
alter table parties add column version int not null default 1;
alter table parties add column created_by int;
alter table parties add column updated_by int;
alter table parties add column updated_at timestamptz;

-- A reference belongs to one supplier forever, stopped ones included; case and outer spaces do not make a new one.
create unique index parties_reference on parties(company_id, kind, upper(btrim(reference))) where reference is not null;
create unique index parties_request on parties(company_id, request_id) where request_id is not null;

-- Explicit day counts kept by older cards stay explicit; nothing is turned into a moving policy.
update parties set terms_mode = 'custom', terms_days = credit_days where kind = 'supplier' and credit_days is not null and credit_days between 0 and 3650;
update parties set terms_mode = 'settings' where kind = 'supplier' and terms_mode is null;

-- Chosen branches. "All branches" is its own mode, so a branch opened later is included without a new snapshot.
create table party_branches (
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  primary key (party_id, branch_id)
);
-- A card created inside one branch before this release keeps that branch as its scope.
insert into party_branches(company_id, party_id, branch_id)
  select company_id, id, branch_id from parties where kind = 'supplier' and branch_id is not null;
update parties set branch_access = 'selected' where kind = 'supplier' and branch_id is not null;

-- Who changed a supplier's accounts or classification, when, why, from what to what. Never edited.
create table party_account_log (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  before jsonb not null,
  after jsonb not null,
  reason text not null,
  created_by int not null,
  created_at timestamptz not null default now()
);

-- Extra posting accounts the company marks as supplier advances (besides 11401). The mark is the permission, not the name.
create table account_tags (
  company_id int not null references companies(id),
  account_id int not null references accounts(id),
  tag text not null check (tag in ('supplier_advance')),
  created_by int not null,
  created_at timestamptz not null default now(),
  primary key (account_id, tag)
);

-- Purchasing defaults. A null term means no company default yet: documents then keep their own due date.
create table purchase_settings (
  company_id int primary key references companies(id),
  payment_days int check (payment_days between 0 and 3650),
  updated_by int,
  updated_at timestamptz not null default now()
);

-- Supplier files reuse the attachment store and its type and size policy.
alter table attachments add column party_id int references parties(id);
alter table attachments drop constraint attachments_check;
alter table attachments add constraint attachments_target check (draft_id is not null or entry_id is not null or party_id is not null);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['party_branches','party_account_log','account_tags','purchase_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  execute 'create trigger party_account_log_immutable before update or delete on public.party_account_log for each row execute function public.forbid_evidence_change()';
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,delete on public.party_branches to %I', app_role);
    execute format('grant select,insert,delete on public.account_tags to %I', app_role);
    execute format('grant select,insert,update on public.purchase_settings to %I', app_role);
    execute format('grant select,insert on public.party_account_log to %I', app_role);
    execute format('grant usage,select on sequence public.party_account_log_id_seq to %I', app_role);
    execute format('revoke update,delete,truncate,trigger on public.party_account_log from %I', app_role);
  end if;
end $$;

-- ---- 0020-vat-settings.sql
-- VAT settings (handoff «شاشة إعدادات ضريبة القيمة المضافة» v1.0). A tax definition holds what never changes
-- (code, category, mechanism); its dated versions hold the rate, names, usage, reason rule and the two accounts.
-- Versions are never rewritten. Documents keep a snapshot of the version they used.

create table tax_definitions (
  id serial primary key,
  company_id int not null references companies(id),
  code text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
  category text not null check (category in ('S','Z','E','O')),
  mechanism text not null check (mechanism in ('domestic','import_paid','reverse_charge','import_return')),
  active boolean not null default true,
  version int not null default 1,
  created_by int not null,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz,
  unique (company_id, code),
  check (mechanism = 'domestic' or category = 'S')
);

create table tax_definition_versions (
  id serial primary key,
  company_id int not null references companies(id),
  definition_id int not null references tax_definitions(id),
  effective_from date not null,
  rate numeric(5,2) not null check (rate >= 0 and rate <= 100),
  name_ar text not null check (length(name_ar) between 1 and 160),
  name_en text check (name_en is null or length(name_en) between 1 and 160),
  for_purchase boolean not null,
  for_sale boolean not null,
  reason_required boolean not null,
  input_account_id int not null references accounts(id),
  output_account_id int not null references accounts(id),
  created_by int not null,
  created_at timestamptz not null default now(),
  unique (definition_id, effective_from),
  check (for_purchase or for_sale)
);

-- The company's reference for paying import VAT through the return. Each change is a new row; the newest is current.
create table tax_import_authorizations (
  id serial primary key,
  company_id int not null references companies(id),
  enabled boolean not null,
  reference text check (reference is null or length(reference) between 1 and 160),
  valid_from date,
  valid_to date,
  created_by int not null,
  created_at timestamptz not null default now(),
  check (not enabled or (reference is not null and valid_from is not null and valid_to is not null and valid_to >= valid_from))
);

-- A customs declaration is one tax event per company, whichever invoice or treatment used it first.
create table customs_declarations (
  id serial primary key,
  company_id int not null references companies(id),
  customs_key text not null,
  reference text not null,
  declaration_date date not null,
  document_id int not null references pur_documents(id),
  mechanism text not null check (mechanism in ('import_paid','import_return')),
  base_halalas bigint not null check (base_halalas > 0),
  tax_halalas bigint not null check (tax_halalas >= 0),
  created_at timestamptz not null default now(),
  unique (company_id, customs_key)
);

-- What a purchase document applied: the definition version as it was, the amounts, and for the unpaid import
-- the disclosure prepared for the return. The disclosure is never posted from the invoice.
create table purchase_tax_snapshots (
  company_id int not null references companies(id),
  document_id int primary key references pur_documents(id),
  definition_id int not null references tax_definitions(id),
  version_id int not null references tax_definition_versions(id),
  mechanism text not null,
  snapshot jsonb not null,
  disclosure jsonb,
  created_at timestamptz not null default now()
);
create index purchase_tax_disclosure on purchase_tax_snapshots(company_id, mechanism);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['tax_definitions','tax_definition_versions','tax_import_authorizations','customs_declarations','purchase_tax_snapshots'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  foreach t in array array['tax_definition_versions','tax_import_authorizations','customs_declarations','purchase_tax_snapshots'] loop
    execute format('create trigger %I_immutable before update or delete on public.%I for each row execute function public.forbid_evidence_change()', t, t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.tax_definitions to %I', app_role);
    foreach t in array array['tax_definitions','tax_definition_versions','tax_import_authorizations','customs_declarations'] loop
      execute format('grant usage,select on sequence public.%I_id_seq to %I', t, app_role);
    end loop;
    foreach t in array array['tax_definition_versions','tax_import_authorizations','customs_declarations','purchase_tax_snapshots'] loop
      execute format('grant select,insert on public.%I to %I', t, app_role);
      execute format('revoke update,delete,truncate,trigger on public.%I from %I', t, app_role);
    end loop;
  end if;
end $$;

-- ---- 0021-units.sql
-- Units and pricing units (handoff «الوحدات ووحدات التسعير» step 1 of 4). A unit is defined once per company; an item
-- picks the units it allows and its defaults. The metre is the stock and cost reference. A roll has no general length:
-- each roll's real length is recorded on receipt. Saving a unit posts nothing and adds no account.

create table units (
  id serial primary key,
  company_id int not null references companies(id),
  key text not null,
  code text not null check (code ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$'),
  name_ar text not null check (length(name_ar) between 1 and 100),
  conversion text not null check (conversion in ('base','fixed','variable')),
  dimension text not null check (dimension in ('length','count')),
  factor numeric(20,8),
  decimals smallint not null check (decimals between 0 and 3),
  active boolean not null default true,
  description text check (description is null or length(description) <= 500),
  version int not null default 1,
  -- once used by an item or a document, the unit's structure is protected for good, even if the link is removed later
  used boolean not null default false,
  created_by int,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz,
  unique (company_id, key),
  check (
    (conversion = 'base' and dimension = 'length' and factor = 1 and decimals = 3 and active) or
    (conversion = 'fixed' and dimension = 'length' and factor > 0) or
    (conversion = 'variable' and dimension = 'count' and factor is null and decimals = 0))
);
create unique index units_code on units(company_id, upper(code));
create unique index units_one_base on units(company_id) where conversion = 'base';

-- The starting units for every company that exists now; later companies get them on first use.
insert into units(company_id, key, code, name_ar, conversion, dimension, factor, decimals, description)
select c.id, u.key, u.code, u.name_ar, u.conversion, u.dimension, u.factor, u.decimals, u.description
from companies c cross join (values
  ('metre', 'M', 'متر', 'base', 'length', 1::numeric, 3, 'مرجع مخزون الأقمشة وتكلفتها.'),
  ('yard', 'YD', 'ياردة', 'fixed', 'length', 0.9144::numeric, 3, 'كل ياردة تساوي 0.9144 متر.'),
  ('roll', 'ROLL', 'لفة / طاقة', 'variable', 'count', null::numeric, 0, 'عدد لفات؛ لكل لفة طول فعلي يسجل عند الاستلام.')
) as u(key, code, name_ar, conversion, dimension, factor, decimals, description)
on conflict do nothing;

-- An item's fabric unit profile: the allowed units (the metre always among them) and the purchase, wholesale and
-- retail defaults, each one of the allowed units.
create table item_unit_profiles (
  company_id int not null references companies(id),
  item_id int primary key references items(id),
  allowed_unit_ids int[] not null,
  purchase_unit_id int not null references units(id),
  wholesale_unit_id int not null references units(id),
  retail_unit_id int not null references units(id),
  version int not null default 1,
  updated_by int,
  updated_at timestamptz not null default now()
);

-- A purchase line keeps the unit and the item's unit profile as they were, with the quantity and price in the
-- contract unit; the metres are a separate conversion. A later rename or stop never changes what the line says.
alter table purchasing_document_lines add column unit_snapshot jsonb;

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['units','item_unit_profiles'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.units to %I', app_role);
    execute format('grant usage,select on sequence public.units_id_seq to %I', app_role);
    execute format('grant select,insert,update on public.item_unit_profiles to %I', app_role);
  end if;
end $$;

-- ---- 0022-item-categories.sql
-- Item categories (handoff «تصنيفات الأصناف» step 2 of 4). An optional organising group for fabric and service cards:
-- no account, tax, price, unit or balance. Items point at a category by its identity, never by its name.
-- code_key and name_key hold the uniqueness form (NFKC, case folded, spaces collapsed); search folding is wider and
-- lives in the application only.

create table item_categories (
  id serial primary key,
  company_id int not null references companies(id),
  code text not null check (length(code) between 1 and 60 and code !~ '[[:cntrl:]]'),
  code_key text not null,
  name text not null check (length(name) between 1 and 160),
  name_key text not null,
  description text check (description is null or length(description) <= 2000),
  active boolean not null default true,
  version int not null default 1,
  -- the sample set's stable key (DEMO-CAT-*), so loading the samples again never duplicates or overwrites
  demo_key text,
  created_by int,
  created_at timestamptz not null default now(),
  updated_by int,
  updated_at timestamptz,
  unique (company_id, code_key),
  unique (company_id, name_key),
  unique (company_id, demo_key)
);

alter table items add column category_id int references item_categories(id);

-- The free-text categories items carried before become real categories (CAT-0001…, by name), linked by identity.
-- «عام» was the blank default and stays as no category.
insert into item_categories(company_id, code, code_key, name, name_key)
select company_id, 'CAT-' || lpad(n::text, 4, '0'), 'cat-' || lpad(n::text, 4, '0'), name, key
from (
  select company_id, min(btrim(category)) as name, lower(regexp_replace(btrim(normalize(category, NFKC)), '\s+', ' ', 'g')) as key,
         row_number() over (partition by company_id order by min(btrim(category))) as n
  from items where btrim(coalesce(category, '')) not in ('', 'عام')
  group by company_id, lower(regexp_replace(btrim(normalize(category, NFKC)), '\s+', ' ', 'g'))
) legacy;
update items i set category_id = k.id from item_categories k
where k.company_id = i.company_id and k.name_key = lower(regexp_replace(btrim(normalize(i.category, NFKC)), '\s+', ' ', 'g'));

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.item_categories enable row level security;
  alter table public.item_categories force row level security;
  create policy company_only on public.item_categories using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.item_categories to %I', app_role);
    execute format('grant usage,select on sequence public.item_categories_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0023-fabric-card.sql
-- The fabric card (handoff «الأصناف وبطاقات المنتجات: بطاقة القماش» step 3 of 4). One shared items table for fabrics
-- and (later) services, so a SKU is unique across both. Saving a card creates no stock, cost or entry.

alter table items add column kind text not null default 'fabric' check (kind in ('fabric','service'));
-- SKU uniqueness form: NFKC, case folded, inner spaces collapsed. The code column stays the SKU as typed.
alter table items add column sku_key text;
update items set sku_key = lower(regexp_replace(btrim(normalize(code, NFKC)), '\s+', ' ', 'g'));
-- two older codes that only differ by case or spacing keep their own key, marked by their identity
update items i set sku_key = i.sku_key || '#' || i.id
from (select company_id, sku_key from items group by company_id, sku_key having count(*) > 1) d
where d.company_id = i.company_id and d.sku_key = i.sku_key
  and i.id <> (select min(id) from items x where x.company_id = i.company_id and x.sku_key = i.sku_key);
alter table items alter column sku_key set not null;
create unique index items_sku_key on items(company_id, sku_key);

-- model, colour and width already exist (purchasing cycle, filled once); the width takes two decimal places now
update items set model = nullif(btrim(model), ''), color = nullif(btrim(color), '');
alter table items add constraint items_model_len check (model is null or length(model) between 1 and 100);
alter table items add constraint items_color_len check (color is null or length(color) between 1 and 100);
alter table items alter column width_cm type numeric(12,2);
alter table items add constraint items_width_positive check (width_cm is null or width_cm > 0);
alter table items add column barcode text check (barcode is null or length(barcode) between 1 and 100);
alter table items add column purchasable boolean not null default true;
alter table items add column sellable boolean not null default true;
alter table items add column composition text check (composition is null or length(composition) <= 200);
alter table items add column origin text check (origin is null or length(origin) <= 100);
alter table items add column description text check (description is null or length(description) <= 2000);
alter table items add column terms text check (terms is null or length(terms) <= 2000);
alter table items add column purchase_tax_id int references tax_definitions(id);
alter table items add column sale_tax_id int references tax_definitions(id);
alter table items add column inventory_account_id int references accounts(id);
alter table items add column revenue_account_id int references accounts(id);
alter table items add column cogs_account_id int references accounts(id);
alter table items add column version int not null default 1;
alter table items add column created_by int;
alter table items add column updated_by int;
alter table items add column updated_at timestamptz;
alter table items add constraint items_usable check (purchasable or sellable);

-- Suggested prices per allowed unit, in SAR halalas. A blank price is null, never zero; each row says whether its
-- purchase and its sale prices include VAT. These are suggestions only: no conversion between units, no average.
create table item_prices (
  company_id int not null references companies(id),
  item_id int not null references items(id),
  unit_id int not null references units(id),
  purchase_price bigint check (purchase_price >= 0),
  wholesale_price bigint check (wholesale_price >= 0),
  retail_price bigint check (retail_price >= 0),
  purchase_includes_tax boolean not null default false,
  sale_includes_tax boolean not null default false,
  primary key (item_id, unit_id)
);

-- What a purchase line saw of its item when it was posted: name, SKU, specs and accounts.
alter table purchasing_document_lines add column item_snapshot jsonb;

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.item_prices enable row level security;
  alter table public.item_prices force row level security;
  create policy company_only on public.item_prices using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.item_prices to %I', app_role);
  end if;
end $$;

-- ---- 0024-service-card.sql
-- The service card (handoff «بطاقة الخدمة» step 4 of 4): the same items table, kind 'service'. A service has no metres,
-- rolls, stock value or inventory account. Its unit is free text (hour, visit…), not a fabric unit, so its single price
-- row lives on the card. A blank price is null, never zero. Saving a card posts nothing.

alter table items add column service_unit text check (service_unit is null or length(service_unit) between 1 and 50);
alter table items add column expense_account_id int references accounts(id);
alter table items add column service_purchase_price bigint check (service_purchase_price >= 0);
alter table items add column service_sale_price bigint check (service_sale_price >= 0);
-- kept for compatibility with stored sample data; the service card shows one sale price
alter table items add column service_wholesale_price bigint check (service_wholesale_price >= 0);
alter table items add column service_purchase_includes_tax boolean not null default false;
alter table items add column service_sale_includes_tax boolean not null default false;
alter table items add constraint items_service_unit check (kind <> 'service' or service_unit is not null);

-- ---- 0025-purchase-orders.sql
-- Purchase orders, and the links the purchasing handoff of 2026-10-20 asks for (files 03, 04, 05, 06, 08).
-- An order plans quantities and prices; it posts nothing, moves no stock and opens no supplier balance.
-- Invoices consume an order line by its identity; only posted, unreversed invoices reduce what is left to bill.

create table purchase_orders (
  id serial primary key,
  company_id int not null references companies(id),
  -- editable while the order is a draft; unique per company after trimming, NFKC and case folding
  reference text not null check (length(reference) between 1 and 40),
  reference_key text not null,
  date date not null,
  party_id int references parties(id),
  branch_id int not null references branches(id),
  warehouse_id int references warehouses(id),
  description text check (description is null or length(description) <= 2000),
  valid_until date,
  expected_date date,
  terms_mode text not null default 'supplier' check (terms_mode in ('supplier','custom')),
  terms_days int check (terms_days is null or terms_days between 0 and 3650),
  currency text not null default 'SAR',
  -- SAR per unit of the order currency, integer millionths like the engine's RATE; planning only
  rate bigint not null default 1000000 check (rate > 0),
  rate_date date,
  route text not null default 'undecided' check (route in ('undecided','direct','shipment')),
  delivery_address text check (delivery_address is null or length(delivery_address) <= 1000),
  payment_conditions text check (payment_conditions is null or length(payment_conditions) <= 2000),
  delivery_conditions text check (delivery_conditions is null or length(delivery_conditions) <= 2000),
  notes text check (notes is null or length(notes) <= 4000),
  state text not null default 'draft' check (state in ('draft','approved','cancelled')),
  revision int not null default 1,
  copied_from int references purchase_orders(id),
  cancel_reason text,
  -- the supplier, branch and warehouse as they were at approval; reading an approved order never uses today's cards
  snapshot jsonb,
  request_id text,
  created_by int references users(id),
  created_at timestamptz not null default now(),
  updated_by int references users(id),
  updated_at timestamptz not null default now(),
  approved_by int references users(id),
  approved_at timestamptz,
  cancelled_by int references users(id),
  cancelled_at timestamptz,
  unique (company_id, request_id)
);
create unique index purchase_orders_reference on purchase_orders(company_id, reference_key);
create index purchase_orders_party on purchase_orders(company_id, party_id, state);

create table purchase_order_lines (
  id serial primary key,
  company_id int not null references companies(id),
  order_id int not null references purchase_orders(id) on delete cascade,
  line_no int not null,
  kind text not null check (kind in ('fabric','service')),
  item_id int references items(id),
  unit_id int references units(id),
  -- the order's own quantity in its contract unit, up to three places; a roll count is whole
  quantity numeric(18,3) check (quantity is null or quantity > 0),
  -- money in the order currency's hundredths
  price bigint check (price is null or price >= 0),
  discount bigint not null default 0 check (discount >= 0),
  tax_definition_id int references tax_definitions(id),
  tax_reason text check (tax_reason is null or length(tax_reason) <= 1000),
  deductible_percent numeric(5,2) not null default 100 check (deductible_percent between 0 and 100),
  planned_metres bigint check (planned_metres is null or planned_metres > 0),
  planned_rolls int check (planned_rolls is null or planned_rolls > 0),
  note text check (note is null or length(note) <= 1000),
  price_source text not null default 'manual' check (price_source in ('manual','card')),
  item_snapshot jsonb,
  unit_snapshot jsonb,
  tax_snapshot jsonb,
  unique (order_id, line_no)
);
create index purchase_order_lines_order on purchase_order_lines(order_id);

-- An order can serve several shipments and a shipment several orders (and suppliers). Linking is not billing.
create table purchase_order_shipments (
  company_id int not null references companies(id),
  order_id int not null references purchase_orders(id),
  shipment_id int not null references shipments(id),
  order_revision int not null,
  linked_by int references users(id),
  linked_at timestamptz not null default now(),
  primary key (order_id, shipment_id)
);

-- The invoice line knows the order line it bills and how much of it, in the order's unit.
alter table purchasing_document_lines add column order_id int references purchase_orders(id);
alter table purchasing_document_lines add column order_line_id int references purchase_order_lines(id);
alter table purchasing_document_lines add column order_quantity numeric(18,3) check (order_quantity is null or order_quantity > 0);
create index purchasing_document_lines_order_line on purchasing_document_lines(order_line_id) where order_line_id is not null;
alter table pur_documents add column order_id int references purchase_orders(id);

-- One supplier invoice number per supplier whatever its spaces, letter case or Unicode form (PINV-17).
create unique index pur_supplier_invoice_key on pur_documents(company_id, party_id, lower(normalize(regexp_replace(external_ref, '\s+', '', 'g'), NFKC)))
  where external_ref is not null and kind = 'invoice';
-- A cost paid directly from the journal screen carries its document reference once per company (JRN-09).
create unique index pur_cash_cost_ref on pur_documents(company_id, lower(normalize(regexp_replace(external_ref, '\s+', '', 'g'), NFKC)))
  where external_ref is not null and kind = 'cash_cost';

-- Ownership, close and reopen of a shipment are recorded with who, when and why (file 04 §9).
create table shipment_events (
  id serial primary key,
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  action text not null check (action in ('ownership','close','reopen','link_order','unlink_order')),
  reason text,
  evidence text,
  before jsonb,
  after jsonb,
  created_by int references users(id),
  created_at timestamptz not null default now()
);

-- A goods receipt before the invoice records the documented exception when it goes beyond the ordered quantity (RCV-04).
alter table grni_lines add column exception_reason text;

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['purchase_orders','purchase_order_lines','purchase_order_shipments','shipment_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.purchase_orders to %I', app_role);
    execute format('grant usage,select on sequence public.purchase_orders_id_seq to %I', app_role);
    execute format('grant select,insert,update,delete on public.purchase_order_lines to %I', app_role);
    execute format('grant usage,select on sequence public.purchase_order_lines_id_seq to %I', app_role);
    execute format('grant select,insert,delete on public.purchase_order_shipments to %I', app_role);
    execute format('grant select,insert on public.shipment_events to %I', app_role);
    execute format('grant usage,select on sequence public.shipment_events_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0026-reversal-claims-shortage.sql
-- Reversing a posted purchasing document, shipment shortages and quantity amendments, and a claims ledger
-- (handoff 2026-10-20, files 05 §12 PINV-18, 06 §11–12, 09 §4).

-- A posted purchasing document stays evidence: its only change is being marked reversed once, by the document that
-- reverses it. Every other update, and every delete, is still refused.
create function public.pur_document_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'المستند المرحّل سجل إثبات ولا يُحذف'; end if;
  if (to_jsonb(new) - 'reversed_by' - 'state') <> (to_jsonb(old) - 'reversed_by' - 'state')
     or old.reversed_by is not null or new.reversed_by is null or new.state <> 'reversed' then
    raise exception 'المستند المرحّل لا يُعدل؛ التصحيح بمستند عكس أو تسوية';
  end if;
  return new;
end $$;
drop trigger if exists pur_documents_immutable on pur_documents;
create trigger pur_documents_immutable before update or delete on pur_documents for each row execute function public.pur_document_guard();

-- What a shipment settled without receiving it: a shortage (to loss or to a claim) or an accepted amendment of the
-- source quantity. A shortage moves its share of the shipment's clearing balance; an amendment posts nothing.
create table shipment_adjustments (
  id serial primary key,
  company_id int not null references companies(id),
  shipment_id int not null references shipments(id),
  item_id int not null references items(id),
  kind text not null check (kind in ('shortage','amend')),
  metres bigint not null,
  amount bigint not null default 0,
  outcome text check (outcome in ('loss','claim')),
  reason text not null,
  document_id int references pur_documents(id),
  claim_id int,
  created_by int references users(id),
  created_at timestamptz not null default now()
);

-- One claim per counterparty and source: what is owed to the company by a supplier or carrier, what was collected
-- and what was written off. Collections and write-offs never exceed the claim's own open amount.
create table supplier_claims (
  id serial primary key,
  company_id int not null references companies(id),
  number int not null,
  party_id int not null references parties(id),
  shipment_id int references shipments(id),
  source_document_id int references pur_documents(id),
  reason text not null,
  amount bigint not null check (amount > 0),
  collected bigint not null default 0,
  written_off bigint not null default 0,
  status text not null default 'open' check (status in ('open','partial','closed')),
  date date not null,
  document_id int references pur_documents(id),
  created_by int references users(id),
  created_at timestamptz not null default now(),
  unique (company_id, number),
  check (collected + written_off <= amount)
);
create table supplier_claim_moves (
  id serial primary key,
  company_id int not null references companies(id),
  claim_id int not null references supplier_claims(id),
  kind text not null check (kind in ('collect','write_off')),
  amount bigint not null check (amount > 0),
  date date not null,
  document_id int references pur_documents(id),
  created_by int references users(id),
  created_at timestamptz not null default now()
);

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['shipment_adjustments','supplier_claims','supplier_claim_moves'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant update (reversed_by, state) on public.pur_documents to %I', app_role);
    execute format('grant select,insert on public.shipment_adjustments to %I', app_role);
    execute format('grant usage,select on sequence public.shipment_adjustments_id_seq to %I', app_role);
    execute format('grant select,insert,update on public.supplier_claims to %I', app_role);
    execute format('grant usage,select on sequence public.supplier_claims_id_seq to %I', app_role);
    execute format('grant select,insert on public.supplier_claim_moves to %I', app_role);
    execute format('grant usage,select on sequence public.supplier_claim_moves_id_seq to %I', app_role);
    execute format('grant delete on public.shipment_sources to %I', app_role);
  end if;
end $$;

-- ---- 0027-reversal-caps.sql
-- Reversing an untouched purchase invoice removes the item rows it alone created on a shipment (nothing received, nothing
-- allocated on them). Only the reversal path deletes them.
do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  if coalesce(app_role, '') <> '' then
    execute format('grant delete on public.item_caps to %I', app_role);
  end if;
end $$;

-- ---- 0028-allocation-groups-and-controls.sql
-- AI implementation spec of 2026-10-20: allocation groups per order line with a second rounding level, the price
-- variance reason against the order, cancelling an order's remainder, attachments on purchasing records, a price
-- change log with an effective date, roll release events, and the currency of a claim.

-- Each shipment source knows the invoice line it came from and its allocation group: the order line it bills
-- ('ol:<id>') or, without an order, the invoice line itself ('dl:<id>'). A direct cost names the group it serves.
alter table shipment_sources add column line_id int references purchasing_document_lines(id);
alter table shipment_sources add column group_key text check (group_key is null or group_key ~ '^(ol|dl):[0-9]+$');

-- The shares a saved allocation version gives each group, and each group's share split over its acquisition lines
-- (the second rounding level). Item totals stay in allocation_rows.
create table allocation_line_shares (
  id serial primary key,
  company_id int not null references companies(id),
  version_id int not null references allocation_versions(id),
  group_key text not null,
  item_id int not null references items(id),
  source_id int references shipment_sources(id),
  line_id int references purchasing_document_lines(id),
  group_share bigint not null,
  share bigint not null,
  weight bigint not null
);
create index allocation_line_shares_version on allocation_line_shares(version_id);

-- A price that differs from the order line's price is billed only with its reason, by a manager.
alter table purchasing_document_lines add column price_reason text check (price_reason is null or length(price_reason) <= 1000);

-- What is left of an approved order can be cancelled with a reason; billed and received history stays.
alter table purchase_order_lines add column cancelled_quantity numeric(18,3) not null default 0 check (cancelled_quantity >= 0);
alter table purchase_orders add column remainder_cancelled_at timestamptz;
alter table purchase_orders add column remainder_cancelled_by int references users(id);
alter table purchase_orders add column remainder_cancel_reason text check (remainder_cancel_reason is null or length(remainder_cancel_reason) <= 1000);

-- Evidence attached to a purchasing record (an order, a shipment, a purchasing document, a claim). Files are kept
-- like journal attachments: by content hash, never edited; a wrong file is excluded with a reason, not deleted.
create table record_attachments (
  id serial primary key,
  company_id int not null references companies(id),
  owner_kind text not null check (owner_kind in ('purchase_order','shipment','pur_document','claim')),
  owner_id int not null,
  filename text not null check (length(filename) between 1 and 200),
  mime text not null check (mime in ('application/pdf','image/jpeg','image/png')),
  size int not null check (size > 0 and size <= 10485760),
  sha256 text not null,
  storage_key text not null,
  uploaded_by int not null references users(id),
  uploaded_at timestamptz not null default now(),
  excluded_at timestamptz, excluded_by int references users(id), exclusion_reason text
);
create index record_attachments_owner on record_attachments(company_id, owner_kind, owner_id);

-- Card prices changed from a pricing scenario: before and after, unit, tier and the date they apply from.
create table item_price_changes (
  id serial primary key,
  company_id int not null references companies(id),
  item_id int not null references items(id),
  unit_id int not null references units(id),
  tier text not null check (tier in ('purchase_price','wholesale_price','retail_price')),
  before_price bigint,
  after_price bigint not null check (after_price >= 0),
  effective_from date not null,
  shipment_id int references shipments(id),
  reason text,
  changed_by int references users(id),
  changed_at timestamptz not null default now()
);

-- Holding and releasing rolls (inspection and quarantine). Moves no value and no company quantity.
create table roll_events (
  id serial primary key,
  company_id int not null references companies(id),
  roll_id int not null references rolls(id),
  kind text not null check (kind in ('hold','release','split')),
  metres bigint not null check (metres > 0),
  from_status text not null,
  to_status text not null,
  new_roll_id int references rolls(id),
  reason text,
  created_by int references users(id),
  created_at timestamptz not null default now()
);

alter table supplier_claims add column currency text not null default 'SAR';

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['allocation_line_shares','record_attachments','item_price_changes','roll_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.allocation_line_shares to %I', app_role);
    execute format('grant usage,select on sequence public.allocation_line_shares_id_seq to %I', app_role);
    execute format('grant select,insert,update on public.record_attachments to %I', app_role);
    execute format('grant usage,select on sequence public.record_attachments_id_seq to %I', app_role);
    execute format('grant select,insert on public.item_price_changes to %I', app_role);
    execute format('grant usage,select on sequence public.item_price_changes_id_seq to %I', app_role);
    execute format('grant select,insert on public.roll_events to %I', app_role);
    execute format('grant usage,select on sequence public.roll_events_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0029-receipt-links.sql
-- A receipt document names the stock events and rolls it created (spec 2026-10-20 C §10: the receipts list shows each
-- operation with its rolls and entry). Stock events and roll moves are append-only, so the link is its own row.
create table pur_document_links (
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  event_id int references stock_events(id),
  roll_id int references rolls(id),
  check ((event_id is null) <> (roll_id is null))
);
create index pur_document_links_document on pur_document_links(document_id);
create index pur_document_links_roll on pur_document_links(roll_id) where roll_id is not null;

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.pur_document_links enable row level security;
  alter table public.pur_document_links force row level security;
  create policy company_only on public.pur_document_links using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.pur_document_links to %I', app_role);
  end if;
end $$;

-- ---- 0030-metre-ten-thousandths.sql
-- Fabric quantities move from metre hundredths to metre ten-thousandths (spec 2026-10-20 §9: quantities and
-- conversions keep the 0.9144 yard exact; 10 yd = 9.144 m). Every stored engine quantity is multiplied by 100 once.
-- Money columns and per-metre prices (average, last actual, estimate: halalas per metre) do not change.
-- The retired fabric-cycle table (fabric_open) is left as it was.
-- Evidence rows are protected against edits by triggers; this one change of unit (not of content) runs with the user
-- triggers of those tables switched off inside this migration's transaction and switched back on at its end.
alter table stock_events disable trigger user;
alter table roll_moves disable trigger user;
alter table purchasing_document_lines disable trigger user;
alter table purchase_line_shipment_allocations disable trigger user;
alter table supplier_notes disable trigger user;
alter table supplier_note_rolls disable trigger user;
alter table sal_open disable trigger user;
alter table sal_reservations disable trigger user;
update item_valuations set qty = qty * 100, pending_qty = pending_qty * 100;
update stock_events set qty = qty * 100, pending_qty = pending_qty * 100;
update stock_places set qty = qty * 100;
update item_caps set metres = metres * 100, taken_metres = taken_metres * 100;
update shipment_sources set metres = metres * 100;
update rolls set original_length = original_length * 100, remaining_length = remaining_length * 100;
update roll_moves set qty = qty * 100;
update roll_events set metres = metres * 100;
update grni_lines set qty = qty * 100, matched_qty = matched_qty * 100;
update sal_open set remaining_metres = remaining_metres * 100;
update sal_reservations set metres = metres * 100, used = used * 100, released = released * 100;
update purchasing_document_lines set metres = metres * 100;
update purchase_line_shipment_allocations set metres = metres * 100;
update supplier_notes set metres = metres * 100;
update supplier_note_rolls set metres = metres * 100;
update purchase_order_lines set planned_metres = planned_metres * 100 where planned_metres is not null;
update shipment_adjustments set metres = metres * 100;
update allocation_line_shares set weight = weight * 100 where version_id in (select id from allocation_versions where basis = 'metre');

alter table stock_events enable trigger user;
alter table roll_moves enable trigger user;
alter table purchasing_document_lines enable trigger user;
alter table purchase_line_shipment_allocations enable trigger user;
alter table supplier_notes enable trigger user;
alter table supplier_note_rolls enable trigger user;
alter table sal_open enable trigger user;
alter table sal_reservations enable trigger user;

-- ---- 0031-sales-currency.sql
-- A customer receivable in a foreign currency (spec 2026-10-20 K39): the receivable keeps its original currency amount
-- and the rate it was recognised at; remaining_base stays its SAR book value. A receipt settles an amount of the
-- original currency, releases its share of the book value, and the SAR actually received differs by exchange gain or loss.
alter table sal_open add column currency text not null default 'SAR' check (currency ~ '^[A-Z]{3}$');
alter table sal_open add column remaining_original bigint;
alter table sal_open add column rate bigint not null default 1000000 check (rate > 0);

-- ---- 0032-roll-tracking.sql
-- Physical roll tracking follows every exit (spec 2026-10-21 D01): a sale, issue, write-off or supplier return takes
-- its metres from named rolls; a customer return puts them back; a transfer moves them. Each roll move names the stock
-- event it belongs to. A reconciliation of rolls already out of step is its own event with a reason and a manager.
alter table roll_moves add column event_id int references stock_events(id);
alter table roll_events drop constraint roll_events_kind_check;
alter table roll_events add constraint roll_events_kind_check check (kind in ('hold','release','split','move','reconcile'));

-- ---- 0033-invoice-collections.sql
-- Receipts against a sale invoice of the older invoice screen (spec 2026-10-21 D03): the invoice's own remaining
-- balance falls with each receipt, the customer's ledger with it, and the same request posts once.
create table invoice_collections (
  id serial primary key,
  company_id int not null references companies(id),
  invoice_id int not null references invoices(id),
  amount bigint not null check (amount > 0),
  date date not null,
  cash_account_id int not null references accounts(id),
  entry_id int references journal_entries(id),
  ref text,
  request_id text,
  created_by int references users(id),
  created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create index invoice_collections_invoice on invoice_collections(invoice_id);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.invoice_collections enable row level security;
  alter table public.invoice_collections force row level security;
  create policy company_only on public.invoice_collections using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.invoice_collections to %I', app_role);
    execute format('grant usage,select on sequence public.invoice_collections_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0034-line-tax.sql
-- A purchase invoice line may carry its own domestic tax treatment (spec 2026-10-21 D06): the rule and its version, the
-- tax point, category, base, amount, reason and deductible share, kept as the line's snapshot. Import and reverse
-- charge stay invoice-level treatments with their declaration evidence.
alter table purchasing_document_lines add column tax_snapshot jsonb;

-- ---- 0035-return-source.sql
-- A supplier return names the purchase invoice it returns from (spec 2026-10-21 D08), so the metres returned against
-- that invoice and item add up and never exceed what it invoiced.
alter table pur_documents add column source_document_id int references pur_documents(id);
create index pur_documents_source on pur_documents(source_document_id) where source_document_id is not null;

-- ---- 0036-grni-cleared.sql
-- A GRNI line matched against the shipment's own posted invoice (spec 2026-10-21 §9.8): the invoice already put the
-- actual cost on clearing, so the match releases clearing instead of opening a second payable, and those metres count
-- as taken on the shipment. cleared_qty keeps them apart so the receipt cap does not count them twice.
alter table grni_lines add column cleared_qty bigint not null default 0 check (cleared_qty >= 0 and cleared_qty <= matched_qty);

-- ---- 0037-roll-event-request.sql
-- A release sent twice (double click, retry after a timeout) must not release twice (spec 2026-10-21 §9.9): the
-- request key of the operation is kept on its roll event, unique per company.
alter table roll_events add column request_id text;
create unique index roll_events_request on roll_events(company_id, request_id) where request_id is not null;

-- ---- 0038-sales-module.sql
-- Sales additions (handoff 2026-10-21, files 01–04): customer card and credit, price lists, quotes and sales orders,
-- roll reservations, dispatch to owned transit, delivery parts with control evidence, physical returns, samples, the
-- three invoice paths, notes, customer credits, receipt allocation, representative custody, commissions, impairment and
-- the internal e-invoice log. Commercial documents post nothing. Posted documents stay in sal_documents (immutable);
-- the tables here keep their lines, the source each line consumed and the progress that later events change.
-- Quantities in a contract unit are numeric(20,8); stock metres stay the engine's ten-thousandths (bigint).

-- ---------------------------------------------------------------- customers
alter table parties add column rep_id int references sales_reps(id);
alter table parties add column category text check (category is null or length(category) <= 100);
alter table parties add column allowed_currencies text[] not null default '{}';
alter table parties add column price_list_id int;
alter table parties add column contract_discount_bp int check (contract_discount_bp is null or contract_discount_bp between 0 and 10000);
-- a zero or empty credit limit means no uncovered credit; unlimited credit is its own authorised choice
alter table parties add column credit_unlimited boolean not null default false;
alter table parties add column credit_policy text check (credit_policy is null or credit_policy in ('block','warn'));
alter table parties add column guarantee jsonb not null default '{}';
alter table parties add column stop_reason text;

create table customer_addresses (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  label text not null check (length(label) between 1 and 100),
  country text, city text, district text, street text, building text, postal_code text, extra text,
  recipient text, phone text,
  is_default boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index customer_addresses_party on customer_addresses(party_id);

create table sales_settings (
  company_id int primary key references companies(id),
  credit_policy text not null default 'block' check (credit_policy in ('block','warn')),
  credit_include_orders boolean not null default true,
  quote_days int not null default 15 check (quote_days between 0 and 3650),
  payment_days int not null default 0 check (payment_days between 0 and 3650),
  allow_negative boolean not null default false,
  unit_discount boolean not null default true,
  separate_approver boolean not null default false,
  updated_by int,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- representatives and commission plans
alter table sales_reps add column code text check (code is null or length(code) between 1 and 30);
alter table sales_reps add column kind text not null default 'employee' check (kind in ('employee','external'));
alter table sales_reps add column status text not null default 'active' check (status in ('active','stopped'));
alter table sales_reps add column valid_from date;
alter table sales_reps add column custody_account_id int references accounts(id);
alter table sales_reps add column plan_root_id int;
alter table sales_reps add column phone text;
alter table sales_reps add column email text;
alter table sales_reps add column notes text;
alter table sales_reps add column branch_access text not null default 'all' check (branch_access in ('all','selected'));
alter table sales_reps add column stop_reason text;
alter table sales_reps add column version int not null default 1;
alter table sales_reps add column created_by int;
alter table sales_reps add column updated_at timestamptz;
create unique index sales_reps_code on sales_reps(company_id, upper(btrim(code))) where code is not null;
create table sales_rep_branches (
  company_id int not null references companies(id),
  rep_id int not null references sales_reps(id),
  branch_id int not null references branches(id),
  primary key (rep_id, branch_id)
);

create table commission_plans (
  id serial primary key,
  company_id int not null references companies(id),
  root_id int references commission_plans(id),
  version int not null default 1,
  code text not null,
  name text not null,
  basis text check (basis is null or basis in ('revenue','collection','margin')),
  rate_bp int check (rate_bp is null or rate_bp between 0 and 10000),
  tiers jsonb not null default '[]',
  valid_from date,
  valid_to date,
  include_services boolean not null default true,
  clawback boolean not null default true,
  status text not null default 'draft' check (status in ('draft','approved','stopped')),
  reason text,
  approved_by int, approved_at timestamptz,
  created_by int, created_at timestamptz not null default now()
);
create unique index commission_plans_version on commission_plans(company_id, upper(code), version);

create table commission_accruals (
  id serial primary key,
  company_id int not null references companies(id),
  rep_id int not null references sales_reps(id),
  plan_id int references commission_plans(id),
  kind text not null check (kind in ('accrual','adjustment')),
  date date not null,
  basis_amount bigint not null default 0,
  amount bigint not null,
  paid bigint not null default 0,
  document_id int,
  adjusts_id int references commission_accruals(id),
  reason text,
  request_id text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
-- one source counts once per plan family and kind: an invoice is not accrued twice, a note is not clawed back twice
create table commission_sources (
  id serial primary key,
  company_id int not null references companies(id),
  accrual_id int not null references commission_accruals(id),
  plan_root_id int not null,
  source_document_id int not null,
  kind text not null,
  basis bigint not null,
  amount bigint not null,
  unique (plan_root_id, source_document_id, kind)
);

-- ---------------------------------------------------------------- price lists
create table price_lists (
  id serial primary key,
  company_id int not null references companies(id),
  root_id int references price_lists(id),
  version int not null default 1,
  code text not null check (length(code) between 1 and 40),
  name text not null check (length(name) between 1 and 200),
  status text not null default 'draft' check (status in ('draft','approved','stopped','superseded')),
  currency text not null default 'SAR',
  branch_id int references branches(id),
  scope text not null default 'general' check (scope in ('general','group','customer')),
  party_id int references parties(id),
  customer_group text,
  valid_from date not null,
  valid_to date,
  tax_inclusive boolean not null default false,
  note text,
  reason text,
  stopped_from date,
  stop_reason text,
  approved_by int, approved_at timestamptz,
  created_by int, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (valid_to is null or valid_to >= valid_from),
  check ((scope = 'customer') = (party_id is not null)),
  check ((scope = 'group') = (customer_group is not null))
);
create unique index price_lists_version on price_lists(company_id, upper(code), version);
alter table parties add constraint parties_price_list foreign key (price_list_id) references price_lists(id);

create table price_list_lines (
  id serial primary key,
  company_id int not null references companies(id),
  list_id int not null references price_lists(id) on delete cascade,
  line_no int not null,
  item_id int references items(id),
  unit_id int references units(id),
  price bigint check (price is null or price > 0),
  -- the tier threshold in its own declared unit, and its exact metres for fabric so 10 yd is never read as 10 m
  min_qty numeric(20,8) not null default 0 check (min_qty >= 0),
  min_unit_id int references units(id),
  min_base numeric(24,8) not null default 0,
  max_discount_bp int check (max_discount_bp is null or max_discount_bp between 0 and 10000),
  min_price bigint check (min_price is null or min_price >= 0),
  unique (list_id, line_no)
);

-- ---------------------------------------------------------------- quotes
create table sales_quotes (
  id serial primary key,
  company_id int not null references companies(id),
  root_id int references sales_quotes(id),
  version int not null default 1,
  reference text not null,
  date date not null,
  valid_until date,
  party_id int references parties(id),
  prospect jsonb,
  branch_id int not null references branches(id),
  rep_id int references sales_reps(id),
  currency text not null default 'SAR',
  rate bigint not null default 1000000 check (rate > 0),
  address jsonb,
  terms_days int,
  payment_terms text,
  delivery_terms text,
  need_date date,
  notes text,
  header_discount bigint not null default 0 check (header_discount >= 0),
  status text not null default 'saved' check (status in ('saved','submitted','accepted','rejected','superseded','cancelled')),
  accept_ref text, accept_note text, reject_reason text,
  decided_by int, decided_at timestamptz,
  submitted_at timestamptz,
  remainder_reason text,
  copied_from int references sales_quotes(id),
  renewed_from int references sales_quotes(id),
  snapshot jsonb,
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create unique index sales_quotes_reference on sales_quotes(company_id, upper(reference), version);

create table sales_quote_lines (
  id serial primary key,
  company_id int not null references companies(id),
  quote_id int not null references sales_quotes(id) on delete cascade,
  line_no int not null,
  -- the commercial identity of a line across versions of one quote
  line_key int not null,
  kind text not null check (kind in ('fabric','service')),
  item_id int not null references items(id),
  unit_id int references units(id),
  unit_snapshot jsonb,
  item_snapshot jsonb,
  qty numeric(20,8) not null check (qty > 0),
  base_metres numeric(24,8),
  planned_lengths jsonb,
  price bigint not null check (price >= 0),
  price_source jsonb not null default '{"type":"manual"}',
  discount_type text not null default 'amount' check (discount_type in ('amount','percent','unit')),
  discount_value bigint not null default 0,
  discount bigint not null default 0,
  header_share bigint not null default 0,
  tax_definition_id int references tax_definitions(id),
  tax_snapshot jsonb,
  tax_inclusive boolean not null default false,
  net bigint not null,
  vat bigint not null,
  alternative_of int,
  note text,
  need_date date,
  cancelled_qty numeric(20,8) not null default 0,
  unique (quote_id, line_no)
);

-- what an order took from a quote line, in the quote line's contract unit; a release is explicit and recorded
create table sales_quote_conversions (
  id serial primary key,
  company_id int not null references companies(id),
  quote_line_id int not null references sales_quote_lines(id),
  order_id int not null,
  order_line_id int not null,
  qty numeric(20,8) not null check (qty > 0),
  released boolean not null default false,
  release_reason text,
  created_at timestamptz not null default now()
);
create index sales_quote_conversions_line on sales_quote_conversions(quote_line_id);

-- ---------------------------------------------------------------- orders
create table sales_orders (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  revision int not null default 1,
  date date not null,
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  rep_id int references sales_reps(id),
  quote_id int references sales_quotes(id),
  quote_version int,
  currency text not null default 'SAR',
  rate bigint not null default 1000000 check (rate > 0),
  terms_days int,
  address jsonb,
  recipient text,
  control_terms text not null default 'delivery' check (control_terms in ('delivery','shipment')),
  need_date date,
  warehouse_id int references warehouses(id),
  notes text,
  header_discount bigint not null default 0 check (header_discount >= 0),
  status text not null default 'draft' check (status in ('draft','pending','approved','rejected','revision')),
  credit_status text check (credit_status in ('accepted','warning','blocked','override')),
  credit_snapshot jsonb,
  remainder_status text not null default 'active' check (remainder_status in ('active','cancelled','closed')),
  remainder_reason text,
  approved_by int, approved_at timestamptz,
  snapshot jsonb,
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create unique index sales_orders_reference on sales_orders(company_id, upper(reference));

create table sales_order_lines (
  id serial primary key,
  company_id int not null references companies(id),
  order_id int not null references sales_orders(id) on delete cascade,
  line_no int not null,
  kind text not null check (kind in ('fabric','service')),
  item_id int not null references items(id),
  unit_id int references units(id),
  unit_snapshot jsonb,
  item_snapshot jsonb,
  qty numeric(20,8) not null check (qty > 0),
  base_metres numeric(24,8),
  price bigint not null check (price >= 0),
  price_source jsonb not null default '{"type":"manual"}',
  discount_type text not null default 'amount' check (discount_type in ('amount','percent','unit')),
  discount_value bigint not null default 0,
  discount bigint not null default 0,
  header_share bigint not null default 0,
  tax_definition_id int references tax_definitions(id),
  tax_snapshot jsonb,
  tax_inclusive boolean not null default false,
  net bigint not null,
  vat bigint not null,
  quote_line_id int references sales_quote_lines(id),
  need_date date,
  warehouse_id int references warehouses(id),
  cancelled_qty numeric(20,8) not null default 0 check (cancelled_qty >= 0),
  note text,
  unique (order_id, line_no)
);
create index sales_order_lines_order on sales_order_lines(order_id);

create table sales_order_revisions (
  id serial primary key,
  company_id int not null references companies(id),
  order_id int not null references sales_orders(id),
  revision int not null,
  before jsonb not null,
  reason text not null,
  created_by int, created_at timestamptz not null default now()
);

-- a commercial exception (credit, price or discount): one customer, one order revision, a ceiling, an expiry, a count
create table sales_exceptions (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  order_id int references sales_orders(id),
  order_revision int,
  kind text not null check (kind in ('credit','price','discount')),
  amount_limit bigint not null check (amount_limit > 0),
  valid_until date not null,
  uses int not null default 1 check (uses > 0),
  used int not null default 0,
  reason text not null,
  status text not null default 'requested' check (status in ('requested','approved','rejected')),
  decision_reason text,
  requested_by int, requested_at timestamptz not null default now(),
  decided_by int, decided_at timestamptz
);

-- ---------------------------------------------------------------- reservations
create table sales_reservations (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  date date not null,
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  order_id int references sales_orders(id),
  order_line_id int references sales_order_lines(id),
  item_id int not null references items(id),
  warehouse_id int not null references warehouses(id),
  unit_snapshot jsonb,
  metres bigint not null check (metres > 0),
  used bigint not null default 0,
  released bigint not null default 0,
  expires date,
  note text,
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  check (used + released <= metres),
  unique (company_id, request_id)
);
create table sales_reservation_rolls (
  id serial primary key,
  company_id int not null references companies(id),
  reservation_id int not null references sales_reservations(id),
  roll_id int not null references rolls(id),
  metres bigint not null check (metres > 0),
  used bigint not null default 0,
  released bigint not null default 0,
  check (used + released <= metres)
);
create index sales_reservation_rolls_roll on sales_reservation_rolls(roll_id);
create table sales_reservation_events (
  id serial primary key,
  company_id int not null references companies(id),
  reservation_id int not null references sales_reservations(id),
  kind text not null check (kind in ('release','use','renew')),
  metres bigint not null default 0,
  reason text,
  dispatch_id int,
  request_id text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);

-- ---------------------------------------------------------------- dispatch to owned transit
create table sales_dispatches (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  date date not null,
  branch_id int not null references branches(id),
  party_id int not null references parties(id),
  order_id int references sales_orders(id),
  invoice_document_id int references sal_documents(id),
  reservation_id int references sales_reservations(id),
  warehouse_id int not null references warehouses(id),
  carrier text, waybill text, recipient text, expected_date date, notes text,
  document_id int references sal_documents(id),
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create table sales_dispatch_lines (
  id serial primary key,
  company_id int not null references companies(id),
  dispatch_id int not null references sales_dispatches(id),
  line_no int not null,
  item_id int not null references items(id),
  order_line_id int references sales_order_lines(id),
  invoice_line_id int,
  reservation_id int references sales_reservations(id),
  unit_snapshot jsonb,
  contract_qty numeric(20,8) not null check (contract_qty > 0),
  metres bigint not null check (metres > 0),
  delivered bigint not null default 0,
  returned bigint not null default 0,
  delivered_qty numeric(20,8) not null default 0,
  returned_qty numeric(20,8) not null default 0,
  check (delivered + returned <= metres)
);
create table sales_dispatch_rolls (
  id serial primary key,
  company_id int not null references companies(id),
  dispatch_line_id int not null references sales_dispatch_lines(id),
  source_roll_id int references rolls(id),
  roll_id int not null references rolls(id),
  metres bigint not null check (metres > 0),
  delivered bigint not null default 0,
  returned bigint not null default 0
);
create table sales_dispatch_returns (
  id serial primary key,
  company_id int not null references companies(id),
  dispatch_id int not null references sales_dispatches(id),
  date date not null,
  warehouse_id int not null references warehouses(id),
  reason text not null,
  evidence text,
  lines jsonb not null,
  document_id int references sal_documents(id),
  request_id text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);

-- ---------------------------------------------------------------- delivery parts and every stock exit of a sale
create table sales_delivery_parts (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  dispatch_id int not null references sales_dispatches(id),
  date date not null,
  branch_id int not null references branches(id),
  party_id int not null references parties(id),
  evidence_ref text not null,
  recipient text,
  attachment_id int,
  control_basis text not null,
  document_id int references sal_documents(id),
  -- the invoice that bills this part; a part is billed once
  invoice_document_id int references sal_documents(id),
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create unique index sales_delivery_parts_invoice on sales_delivery_parts(invoice_document_id) where invoice_document_id is not null;

-- one exit of fabric to a customer (a delivery part, a direct sale or a sample): what left, at what cost, from which rolls
create table sales_issue_lines (
  id serial primary key,
  company_id int not null references companies(id),
  source_type text not null check (source_type in ('delivery','direct','sample')),
  document_id int references sal_documents(id),
  party_id int references parties(id),
  item_id int not null references items(id),
  warehouse_id int not null,
  metres bigint not null check (metres > 0),
  covered_qty bigint not null,
  covered_cost bigint not null,
  pending_qty bigint not null default 0,
  pending_cost bigint not null default 0,
  cost_source text,
  event_id int references stock_events(id),
  rolls jsonb not null default '[]',
  returned bigint not null default 0,
  returned_pending bigint not null default 0,
  created_at timestamptz not null default now(),
  check (returned <= metres)
);

create table sales_delivery_lines (
  id serial primary key,
  company_id int not null references companies(id),
  part_id int not null references sales_delivery_parts(id),
  dispatch_line_id int not null references sales_dispatch_lines(id),
  order_line_id int references sales_order_lines(id),
  invoice_line_id int,
  issue_line_id int not null references sales_issue_lines(id),
  item_id int not null references items(id),
  contract_qty numeric(20,8) not null,
  metres bigint not null,
  net bigint not null,
  vat bigint not null,
  -- what part of the recognised consideration is still unbilled, after corrections of FIN09.2
  unbilled_net bigint not null default 0,
  unbilled_vat bigint not null default 0,
  billed boolean not null default false
);

-- ---------------------------------------------------------------- invoices, notes and their lines
create table sales_invoice_lines (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  line_no int not null,
  path text not null check (path in ('direct','before','after')),
  kind text not null check (kind in ('fabric','service')),
  item_id int not null references items(id),
  unit_snapshot jsonb,
  item_snapshot jsonb,
  contract_qty numeric(20,8) not null check (contract_qty > 0),
  base_metres numeric(24,8),
  metres bigint,
  price bigint not null,
  discount_type text not null default 'amount',
  discount_value bigint not null default 0,
  discount bigint not null default 0,
  header_share bigint not null default 0,
  tax_definition_id int references tax_definitions(id),
  tax_snapshot jsonb,
  tax_inclusive boolean not null default false,
  net bigint not null,
  vat bigint not null,
  revenue_account_id int references accounts(id),
  order_line_id int references sales_order_lines(id),
  delivery_line_id int references sales_delivery_lines(id),
  issue_line_id int references sales_issue_lines(id),
  -- progress of a line billed before delivery: what was fulfilled and how much of its contract liability was released
  fulfilled_qty numeric(20,8) not null default 0,
  fulfilled_metres bigint not null default 0,
  released_net bigint not null default 0,
  dispatched_qty numeric(20,8) not null default 0,
  -- what notes took from the line
  credited_net bigint not null default 0,
  credited_vat bigint not null default 0,
  unique (document_id, line_no)
);
create index sales_invoice_lines_order_line on sales_invoice_lines(order_line_id) where order_line_id is not null;

create table sales_returns (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  date date not null,
  branch_id int not null references branches(id),
  party_id int not null references parties(id),
  invoice_document_id int references sal_documents(id),
  delivery_part_id int references sales_delivery_parts(id),
  warehouse_id int not null references warehouses(id),
  reason text not null,
  receipt_ref text,
  document_id int references sal_documents(id),
  request_id text, request_hash text,
  created_by int, created_at timestamptz not null default now(),
  unique (company_id, request_id)
);
create table sales_return_lines (
  id serial primary key,
  company_id int not null references companies(id),
  return_id int not null references sales_returns(id),
  issue_line_id int not null references sales_issue_lines(id),
  invoice_line_id int references sales_invoice_lines(id),
  delivery_line_id int references sales_delivery_lines(id),
  item_id int not null references items(id),
  condition text not null check (condition in ('sound','quarantine','damaged')),
  metres bigint not null check (metres > 0),
  contract_qty numeric(20,8),
  actual_qty bigint not null,
  actual_cost bigint not null,
  pending_qty bigint not null default 0,
  pending_cost bigint not null default 0,
  -- the consideration this return can still settle by a note, and what notes have settled
  net bigint not null default 0,
  vat bigint not null default 0,
  settled_net bigint not null default 0,
  settled_vat bigint not null default 0,
  roll_id int references rolls(id),
  -- the stock event this return line made and the rolls (by the roll the sale took) it restored
  event_id int references stock_events(id),
  rolls jsonb not null default '[]'
);

create table sales_note_lines (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  invoice_line_id int references sales_invoice_lines(id),
  return_line_id int references sales_return_lines(id),
  delivery_line_id int references sales_delivery_lines(id),
  target text not null check (target in ('revenue','contract','unbilled')),
  account_id int not null references accounts(id),
  net bigint not null,
  vat bigint not null
);

-- ---------------------------------------------------------------- money: allocations, requests, custody, impairment
create table sales_allocations (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references sal_documents(id),
  source_kind text not null check (source_kind in ('receipt','advance','credit')),
  source_document_id int not null references sal_documents(id),
  target_document_id int not null references sal_documents(id),
  amount bigint not null check (amount > 0),
  reversed bigint not null default 0,
  created_at timestamptz not null default now()
);
create index sales_allocations_target on sales_allocations(target_document_id);

create table sales_advance_requests (
  id serial primary key,
  company_id int not null references companies(id),
  reference text not null,
  date date not null,
  party_id int not null references parties(id),
  branch_id int not null references branches(id),
  order_id int references sales_orders(id),
  amount bigint not null check (amount > 0),
  currency text not null default 'SAR',
  note text,
  status text not null default 'open' check (status in ('open','received','cancelled')),
  advance_document_id int references sal_documents(id),
  created_by int, created_at timestamptz not null default now()
);

create table sales_custody (
  id serial primary key,
  company_id int not null references companies(id),
  rep_id int not null references sales_reps(id),
  document_id int not null references sal_documents(id),
  kind text not null check (kind in ('receipt','deposit','transfer_out','transfer_in')),
  amount bigint not null,
  created_at timestamptz not null default now()
);

create table sales_ecl (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  date date not null,
  scope jsonb not null,
  previous bigint not null,
  target bigint not null check (target >= 0),
  delta bigint not null,
  method text,
  evidence text,
  document_id int references sal_documents(id),
  created_by int, created_at timestamptz not null default now()
);
create table sales_writeoffs (
  id serial primary key,
  company_id int not null references companies(id),
  party_id int not null references parties(id),
  source_document_id int not null references sal_documents(id),
  document_id int not null references sal_documents(id),
  amount bigint not null check (amount > 0),
  allowance_used bigint not null,
  loss bigint not null,
  recovered bigint not null default 0,
  reason text not null,
  created_at timestamptz not null default now(),
  check (recovered <= amount)
);

-- the internal tax record of an invoice, advance or note; submission to the authority is a separate integration
create table sales_tax_documents (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null unique references sal_documents(id),
  doc_kind text not null,
  invoice_type text not null,
  uuid uuid not null,
  icv int not null,
  hash text not null,
  previous_hash text,
  qr text,
  status text not null default 'internal' check (status in ('internal','pending_clearance','cleared','reported','rejected','unknown')),
  original_document_id int references sal_documents(id),
  attempts jsonb not null default '[]',
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- engine tables the new events extend
alter table sal_payments drop constraint sal_payments_method_check;
alter table sal_payments add constraint sal_payments_method_check check (method in ('cash','transfer','mada','card','rep'));
alter table sal_payments add column rep_id int references sales_reps(id);
alter table sal_payments add column reversed bigint not null default 0;
alter table sal_open add column due_date date;
alter table sal_open add column line_id int;
alter table sal_documents add column branch_note text;

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['customer_addresses','sales_settings','sales_rep_branches','commission_plans','commission_accruals','commission_sources',
    'price_lists','price_list_lines','sales_quotes','sales_quote_lines','sales_quote_conversions','sales_orders','sales_order_lines',
    'sales_order_revisions','sales_exceptions','sales_reservations','sales_reservation_rolls','sales_reservation_events',
    'sales_dispatches','sales_dispatch_lines','sales_dispatch_rolls','sales_dispatch_returns','sales_delivery_parts','sales_issue_lines',
    'sales_delivery_lines','sales_invoice_lines','sales_returns','sales_return_lines','sales_note_lines','sales_allocations',
    'sales_advance_requests','sales_custody','sales_ecl','sales_writeoffs','sales_tax_documents'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
    if coalesce(app_role, '') <> '' then
      execute format('grant select,insert,update on public.%I to %I', t, app_role);
    end if;
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant delete on public.customer_addresses, public.sales_rep_branches, public.price_list_lines, public.sales_quote_lines, public.sales_order_lines to %I', app_role);
    foreach t in array array['customer_addresses','commission_plans','commission_accruals','commission_sources','price_lists','price_list_lines',
      'sales_quotes','sales_quote_lines','sales_quote_conversions','sales_orders','sales_order_lines','sales_order_revisions','sales_exceptions',
      'sales_reservations','sales_reservation_rolls','sales_reservation_events','sales_dispatches','sales_dispatch_lines','sales_dispatch_rolls',
      'sales_dispatch_returns','sales_delivery_parts','sales_issue_lines','sales_delivery_lines','sales_invoice_lines','sales_returns',
      'sales_return_lines','sales_note_lines','sales_allocations','sales_advance_requests','sales_custody','sales_ecl','sales_writeoffs',
      'sales_tax_documents'] loop
      execute format('grant usage,select on sequence public.%I to %I', t || '_id_seq', app_role);
    end loop;
  end if;
end $$;

-- a returned piece is linked to the roll it was cut from
alter table roll_events drop constraint roll_events_kind_check;
alter table roll_events add constraint roll_events_kind_check check (kind in ('hold','release','split','move','reconcile','return'));

-- An incomplete screen draft of a sales document (COM-02): kept as typed, never a source for another document. Once its
-- operation succeeds it points to the result and cannot produce it again.
create table sales_drafts (
  id serial primary key,
  company_id int not null references companies(id),
  kind text not null check (kind in ('customer','price_list','quote','order','reservation','dispatch','delivery','invoice','return','note','receipt','advance','sample','rep','plan')),
  title text,
  payload jsonb not null,
  result_kind text,
  result_id int,
  created_by int not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index sales_drafts_owner on sales_drafts(company_id, kind, created_by);
do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.sales_drafts enable row level security;
  alter table public.sales_drafts force row level security;
  create policy company_only on public.sales_drafts using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.sales_drafts to %I', app_role);
    execute format('grant usage,select on sequence public.sales_drafts_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0039-allocation-version-inputs.sql
-- An allocation version keeps the inputs its unit costs were read from (review 2026-10-22 R02/R03): the source metres of
-- each item at the time, the roll count its roll method used, and the count typed for showing an average roll cost.
-- A saved column then converts metre, yard and roll averages from its own snapshot, never from today's shipment.
-- Older versions keep null: they are read against the current snapshot only while their signature still matches.
alter table allocation_rows add column metres bigint;
alter table allocation_rows add column base_rolls bigint;
alter table allocation_rows add column display_rolls int check (display_rolls is null or display_rolls > 0);

-- ---- 0040-source-corrections.sql
-- One correction balance per purchase invoice (fix ledger 2026-10-22 A02/A03/B06): every supplier return and every
-- supplier note on a named invoice records the net, VAT, deductible VAT and metres it consumed of that invoice. A later
-- return or note reads what is left from these rows (debit notes add back), so no value or VAT is consumed twice
-- whichever path corrects it. A return also keeps the supplier's own document: its reference, kind, date and reason.
create table pur_source_corrections (
  id serial primary key,
  company_id int not null references companies(id),
  document_id int not null references pur_documents(id),
  source_document_id int not null references pur_documents(id),
  item_id int references items(id),
  kind text not null check (kind in ('return','credit_note','debit_note')),
  metres bigint not null default 0,
  net_base bigint not null default 0,
  tax_base bigint not null default 0,
  recoverable_base bigint not null default 0,
  variance_reason text,
  supplier_doc_kind text,
  supplier_doc_date date,
  reason text,
  created_at timestamptz not null default now()
);
create index pur_source_corrections_source on pur_source_corrections(company_id, source_document_id);
create unique index pur_source_corrections_doc on pur_source_corrections(document_id, coalesce(item_id, 0));

-- history: returns already posted against a named invoice (claim on their stock event, VAT = supplier debit − claim)
insert into pur_source_corrections(company_id, document_id, source_document_id, item_id, kind, metres, net_base, tax_base, recoverable_base)
select r.company_id, r.id, r.source_document_id, e.item_id, 'return', e.qty, coalesce(e.claim, 0),
       greatest(coalesce(ap.d, 0) - coalesce(e.claim, 0), 0), greatest(coalesce(ap.d, 0) - coalesce(e.claim, 0), 0)
from pur_documents r
join lateral (select min(k.event_id) as event_id from pur_document_links k where k.document_id = r.id and k.event_id is not null) k on true
join stock_events e on e.id = k.event_id
left join lateral (select (sum(l.debit) * 100)::bigint as d from journal_lines l where l.entry_id = r.entry_id and l.party_id = r.party_id) ap on true
where r.kind = 'supplier_return' and r.source_document_id is not null;

-- history: price notes on a named invoice (gross from the supplier lines, VAT from the input VAT lines)
insert into pur_source_corrections(company_id, document_id, source_document_id, kind, net_base, tax_base, recoverable_base)
select d.company_id, d.id, n.source_document_id, case n.kind when 'credit' then 'credit_note' else 'debit_note' end,
       coalesce(g.gross, 0) - coalesce(v.vat, 0), coalesce(v.vat, 0), coalesce(v.vat, 0)
from supplier_notes n join pur_documents d on d.id = n.document_id
left join lateral (select (sum(l.debit + l.credit) * 100)::bigint as gross from journal_lines l
  join journal_entries e on e.id = l.entry_id where l.party_id = d.party_id and (e.id = d.entry_id or e.reference = 'note:' || d.number::text) and e.company_id = d.company_id) g on true
left join lateral (select (sum(l.debit + l.credit) * 100)::bigint as vat from journal_lines l
  join journal_entries e on e.id = l.entry_id
  join account_definitions ad on ad.account_id = l.account_id and ad.valid_to is null
  where (e.id = d.entry_id or e.reference = 'note:' || d.number::text) and e.company_id = d.company_id and ad.code = '11501') v on true
where n.source_document_id is not null and n.price_only and n.return_document_id is null;

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.pur_source_corrections enable row level security;
  alter table public.pur_source_corrections force row level security;
  create policy company_only on public.pur_source_corrections using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  create trigger pur_source_corrections_immutable before update or delete on public.pur_source_corrections for each row execute function public.forbid_evidence_change();
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.pur_source_corrections to %I', app_role);
    execute format('grant usage,select on sequence public.pur_source_corrections_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0041-payment-identity.sql
-- The identity of an external payment apart from the request key (fix ledger 2026-10-22 A04): the normalised bank or
-- card reference, plus a sub-reference when one transfer really carries several payments, on the account it reached.
-- One identity is recorded once whichever screen sends it (sales receipt, invoice collection); a retry of the same
-- payment returns its first receipt. Historic duplicates are kept as they are (no automatic offset or reversal).
alter table sal_payments add column payment_identity text;
alter table invoice_collections add column payment_identity text;
create index sal_payments_identity on sal_payments(company_id, payment_identity) where payment_identity is not null;
create index invoice_collections_identity on invoice_collections(company_id, payment_identity) where payment_identity is not null;

-- ---- 0042-after-invoice-net-lines.sql
-- An invoice for an earlier delivery bills what stayed with the customer (fix ledger 2026-10-22 A10): metres returned
-- from the delivery before that invoice are not on its line. Invoices issued before this fix kept the delivered quantity
-- on the line while their amounts already used the net; the line's quantity and metres are restated to the same net.
-- No amount, entry or delivery changes.
with back as (
  select il.id, max(d.metres) as delivered, max(d.contract_qty) as contract, sum(r.metres) as returned
  from sales_invoice_lines il
  join sal_documents inv on inv.id = il.document_id
  join sales_delivery_lines d on d.id = il.delivery_line_id
  join sales_return_lines r on r.delivery_line_id = d.id and r.invoice_line_id is null
  join sales_returns sr on sr.id = r.return_id and sr.created_at < inv.created_at
  where il.path = 'after' and il.metres = d.metres
  group by il.id
)
update sales_invoice_lines il
set metres = greatest(back.delivered - back.returned, 0),
    contract_qty = case when back.returned >= back.delivered then 0 else round(back.contract - back.contract * back.returned / back.delivered, 8) end
from back where back.id = il.id;

-- ---- 0043-ai-agent.sql
-- The in-app AI accountant (2026-10-23). The agent acts as the signed-in person through the same API routes the
-- screens use, so it never gets a permission of its own. These tables only hold who may open it, its chats, the
-- files people hand it, its runs, and the monthly credit allowance.

-- The owner always has the agent when the company switches it on; an employee needs the owner to allow it.
alter table memberships add column ai_access boolean not null default false;

-- Credits: a monthly allowance renewed at each period end (it does not roll over), plus purchased or granted
-- credits that stay until spent (companies.ai_credits_milli, unchanged). The allowance is spent first.
alter table companies add column ai_monthly_credits_milli bigint not null default 0 check (ai_monthly_credits_milli >= 0);
alter table companies add column ai_plan_credits_milli bigint not null default 0;
alter table companies add column ai_period_end timestamptz;

alter table ai_credit_ledger drop constraint ai_credit_ledger_kind_check;
alter table ai_credit_ledger add constraint ai_credit_ledger_kind_check check (kind in ('topup','usage','adjust','plan'));
alter table ai_credit_ledger add column bucket text check (bucket is null or bucket in ('plan','extra','mixed'));
alter table ai_credit_ledger add column run_id bigint;

-- Chats keep a provider-neutral message list (format 2). Format 1 rows are the earlier Anthropic-only panel.
alter table ai_conversations add column title text;
alter table ai_conversations add column format int not null default 1;
alter table ai_conversations add column created_at timestamptz not null default now();
create index ai_conversations_user on ai_conversations(company_id, user_id, updated_at desc);

-- The server-built confirmation card, kept with the pending write so a reload shows the same card.
alter table ai_pending add column card jsonb;
alter table ai_pending add column conversation_id text;

-- Files a person attaches to a chat. Only their owner reads them back.
create table ai_files (
  id              text primary key,
  company_id      int not null references companies(id),
  user_id         int not null references users(id),
  conversation_id text,
  name            text not null,
  mime            text not null,
  size            int not null check (size > 0),
  data            bytea not null,
  created_at      timestamptz not null default now()
);
create index ai_files_owner on ai_files(company_id, user_id, created_at desc);

-- One row per request to the agent: the credit reservation, what it cost, and every operation it called.
create table ai_runs (
  id              bigserial primary key,
  company_id      int not null references companies(id),
  user_id         int not null references users(id),
  conversation_id text,
  provider        text not null,
  model           text not null,
  status          text not null default 'running' check (status in ('running','done','failed')),
  reserved_milli  bigint not null default 0,
  charged_milli   bigint not null default 0,
  steps           int not null default 0,
  tools           jsonb not null default '[]',
  request         text,
  error           text,
  started_at      timestamptz not null default now(),
  ended_at        timestamptz
);
create index ai_runs_company on ai_runs(company_id, started_at desc);
create index ai_runs_open on ai_runs(company_id) where status = 'running';

do $$
declare t text; app_role text := current_setting('daftar.app_role', true);
begin
  foreach t in array array['ai_files','ai_runs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy company_only on public.%I using (company_id = public.ctx_company()) with check (company_id = public.ctx_company())', t);
  end loop;
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.ai_files to %I', app_role);
    execute format('grant select,insert,update on public.ai_runs to %I', app_role);
    execute format('grant usage,select on sequence public.ai_runs_id_seq to %I', app_role);
  end if;
end $$;
create policy platform_view on ai_runs using (current_setting('app.platform', true) = 'on') with check (current_setting('app.platform', true) = 'on');

-- ---- 0044-ai-knowledge.sql
-- The AI accountant's professional knowledge (2026-10-24). The platform admin keeps one reference library for every
-- company: tax and zakat regulations, standards, circulars and the platform's own guidance. Each source is stored
-- once with its readable text, and split into sections the agent searches, so it reads only the few sections a
-- question needs instead of whole documents. Platform-wide data: no company column and no row security.

create table ai_knowledge_docs (
  id             serial primary key,
  title          text not null check (length(title) between 1 and 300),
  category       text not null default 'عام',
  source         text,                 -- who issued it and what it is, e.g. هيئة الزكاة والضريبة والجمارك — اللائحة التنفيذية
  source_url     text,
  effective_date date,                 -- the version in force from; a newer source of the same subject wins
  summary        text,                 -- one or two lines the agent sees in its library index
  file_name      text,
  file_mime      text,
  file_size      int,
  file_data      bytea,                -- the original upload, kept for download and re-reading
  body           text not null default '',
  status         text not null default 'ready' check (status in ('ready','empty','processing','failed')),
  status_note    text,
  active         boolean not null default true,
  version        int not null default 1,
  created_by     int references users(id),
  updated_by     int references users(id),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table ai_knowledge_chunks (
  id       bigserial primary key,
  doc_id   int not null references ai_knowledge_docs(id) on delete cascade,
  ord      int not null,
  heading  text,                       -- the section path, e.g. الفصل الثالث › المادة 29
  page     int,
  body     text not null,
  search   tsvector not null,          -- built from normalised Arabic/English text; title and heading weigh more
  unique (doc_id, ord)
);
create index ai_knowledge_chunks_search on ai_knowledge_chunks using gin(search);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.ai_knowledge_docs, public.ai_knowledge_chunks to %I', app_role);
    execute format('grant usage,select on sequence public.ai_knowledge_docs_id_seq, public.ai_knowledge_chunks_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0045-ai-memory.sql
-- The AI accountant learns (2026-10-25). Three kinds of memory, each with its own reach:
--  * what it knows about one person (their ways of working, their words, their preferences): only in that person's chats;
--  * what it knows about the company (how this business does things): in the chats of everyone there with the assistant;
--  * lessons from the platform's expert accountants: in every chat on the platform. Only experts write them.
-- A chat also keeps a short summary, so the next chat starts from where the last ones ended.

-- An expert accountant on the platform's own team. The platform admin marks them; their corrections teach every company.
alter table users add column ai_expert boolean not null default false;

-- How hard the assistant thinks for this person: low (quick), medium, high (deepest, slowest, costliest). Null follows
-- the platform default. Each run records the level it used.
alter table users add column ai_effort text check (ai_effort in ('low','medium','high'));
alter table ai_runs add column effort text;

create table ai_memories (
  id              bigserial primary key,
  company_id      int not null references companies(id),
  user_id         int references users(id),          -- null: the whole company
  text            text not null check (length(text) between 3 and 400),
  conversation_id text,
  created_by      int references users(id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index ai_memories_owner on ai_memories(company_id, user_id, updated_at desc);

-- Feedback from the platform's expert accountants. Platform-wide, so no company row security. Nothing here trains the
-- assistant until the platform admin switches it on: an expert's feedback arrives as 'pending', with the question and
-- the answer it was about, and the admin reviews it, edits the wording, and turns it on (or off again).
create table ai_lessons (
  id              bigserial primary key,
  text            text not null default '' check (length(text) <= 1200),   -- the correction: what the assistant should do
  topic           text not null default 'عام',
  rating          text check (rating in ('good','bad')),                   -- the expert's verdict on the answer, when given on a reply
  question        text,                                                    -- what the person asked
  answer          text,                                                    -- what the assistant answered
  active          boolean not null default false,                          -- on = the assistant follows it in every company
  reviewed_by     int references users(id),
  reviewed_at     timestamptz,                                             -- null: still waiting for the platform admin
  created_by      int not null references users(id),
  company_id      int references companies(id),      -- where the expert was working when they gave it
  conversation_id text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  updated_by      int references users(id),
  check (not active or length(text) >= 10)
);
create index ai_lessons_active on ai_lessons(active, updated_at desc);

alter table ai_conversations add column summary text;
alter table ai_conversations add column summary_turns int not null default 0;

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.ai_memories enable row level security;
  alter table public.ai_memories force row level security;
  create policy company_only on public.ai_memories using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.ai_memories to %I', app_role);
    execute format('grant usage,select on sequence public.ai_memories_id_seq to %I', app_role);
    execute format('grant select,insert,update,delete on public.ai_lessons to %I', app_role);
    execute format('grant usage,select on sequence public.ai_lessons_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0046-ai-lessons-live.sql
-- Expert lessons apply as soon as the expert gives them (2026-10-31): the expert accountant is the platform's own
-- trainer, so there is no review step. A lesson is the expert's instruction in their own words, numbered steps
-- included, so it can be long. The platform admin can still edit a lesson or switch it off.
alter table ai_lessons drop constraint ai_lessons_text_check;
alter table ai_lessons add constraint ai_lessons_text_check check (length(text) <= 4000);
alter table ai_lessons alter column active set default true;
-- what the user says or does that this lesson is for ("عندما يقول المستخدم: عندي موديل جديد…")
alter table ai_lessons add column trigger text check (length(trigger) <= 400);

-- ---- 0047-ai-brain.sql
-- The assistant's instructions, open to the platform admin (2026-11-01). The defaults live in the code (ai/brain.ts);
-- a row here is the admin's edit of one of them, or a procedure the admin added (custom). Every change is kept.
create table ai_brain (
  key        text primary key,
  kind       text not null check (kind in ('rule','procedure')),
  title      text not null check (length(title) between 1 and 120),
  trigger    text check (length(trigger) <= 400),              -- for a procedure: what the user says that calls for it
  body       text not null check (length(body) between 10 and 12000),
  active     boolean not null default true,
  custom     boolean not null default false,
  position   int not null default 0,
  updated_by int references users(id),
  updated_at timestamptz not null default now()
);
create table ai_brain_history (
  id         bigserial primary key,
  key        text not null,
  title      text,
  trigger    text,
  body       text,
  active     boolean,
  note       text,
  changed_by int references users(id),
  changed_at timestamptz not null default now()
);
create index ai_brain_history_key on ai_brain_history(key, id desc);

-- The assistant gets to know a new company in its first chat with the owner. Companies already in use have nothing to
-- be asked, so they count as known.
alter table companies add column ai_onboarded_at timestamptz;
update companies set ai_onboarded_at = now() where is_demo or exists (select 1 from journal_entries j where j.company_id = companies.id);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.ai_brain to %I', app_role);
    execute format('grant select,insert on public.ai_brain_history to %I', app_role);
    execute format('grant usage,select on sequence public.ai_brain_history_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0048-einvoice-direct.sql
-- E-invoicing straight to the authority's Fatoora gateway (2026-11-03). A company's connection is its device (EGS):
-- the private key and production certificate (the key and secret encrypted with the platform key), the environment it
-- was onboarded in, and the device's own invoice chain — its counter and the hash of the last document it signed.
create table einvoice_connections (
  company_id   int primary key references companies(id),
  provider     text not null default 'zatca',
  environment  text not null check (environment in ('sandbox','simulation','production')),
  credentials  jsonb not null,
  seller       jsonb not null,
  summary      jsonb not null default '{}',
  chain_icv    int not null default 0,
  chain_hash   text,                          -- null: the first document uses the initial hash
  since        timestamptz not null default now(), -- documents issued from here on are sent by the sweep
  connected_by int not null references users(id),
  connected_at timestamptz not null default now()
);

-- Each tax document keeps what was signed (and the authority's stamped copy once cleared), its place in the device
-- chain, and the authority's last answer. The internal hash/icv columns stay as they were (the system's own record).
alter table sales_tax_documents
  add column provider       text,
  add column signed_xml     text,
  add column cleared_xml    text,
  add column chain_icv      int,
  add column chain_hash     text,
  add column chain_previous text,
  add column warnings       jsonb not null default '[]',
  add column errors         jsonb not null default '[]',
  add column submitted_at   timestamptz;
create index sales_tax_documents_waiting on sales_tax_documents(company_id, icv) where status in ('internal','unknown');

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.einvoice_connections enable row level security;
  alter table public.einvoice_connections force row level security;
  create policy company_only on public.einvoice_connections
    using (company_id = public.ctx_company() or current_setting('app.platform', true) = 'on')
    with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.einvoice_connections to %I', app_role);
  end if;
end $$;

-- ---- 0049-service-cost-treatment.sql
-- A service card says how its purchase cost is treated (2026-11-16): 'expense' — charged to the service's expense account
-- (the purchase-invoice 'ineligible' line), or 'inventory' — capitalised into the goods: on a shipment it is a shared
-- cost spread over the items by the shipment's approved allocation method (the 'shared' line). The invoice line still
-- decides; the card only sets the default. Existing services keep what they did: expense.
alter table items add column cost_treatment text check (cost_treatment is null or cost_treatment in ('expense','inventory'));
update items set cost_treatment = 'expense' where kind = 'service';
alter table items add constraint items_service_cost_treatment check (kind <> 'service' or cost_treatment is not null);

-- ---- 0050-service-asset-no-spread.sql
-- A third treatment for a service's purchase cost (2026-11-16): 'asset' — kept on an asset account of the service's own
-- (a prepayment, say) and not spread over any goods. The invoice line stays outside shipments (an 'ineligible' line)
-- and posts to that account instead of the expense account. 'inventory' remains the asset that is spread over the goods.
alter table items drop constraint if exists items_cost_treatment_check;
alter table items add constraint items_cost_treatment_check check (cost_treatment is null or cost_treatment in ('expense','inventory','asset'));
alter table items add column service_asset_account_id int references accounts(id);
alter table items add constraint items_service_asset_account check (cost_treatment is distinct from 'asset' or service_asset_account_id is not null);

-- ---- 0051-allocation-discard.sql
-- A draft or outdated allocation version can be put aside (2026-11-16): it leaves the shipment's lists and comparisons
-- but stays on record (the application never deletes allocation evidence). An approved version cannot be put aside.
alter table allocation_versions add column discarded_at timestamptz;
alter table allocation_versions add column discarded_by int references users(id);

-- ---- 0052-shipment-residue-expense.sql
-- Differences left by the distribution (2026-11-16): an item fully received or settled whose distributed cost is not all
-- taken out of the shipment clearing account. The user charges them to an expense, which clears the shipment.
alter table shipment_adjustments drop constraint if exists shipment_adjustments_kind_check;
alter table shipment_adjustments add constraint shipment_adjustments_kind_check check (kind in ('shortage','amend','residue'));
alter table shipment_adjustments drop constraint if exists shipment_adjustments_outcome_check;
alter table shipment_adjustments add constraint shipment_adjustments_outcome_check check (outcome in ('loss','claim','expense'));

-- ---- 0053-order-shipment-from-invoices.sql
-- An order billed on a shipment is linked to it (2026-11-16). Invoices posted before this left the order without the link,
-- so the order showed no shipment while linking it again was refused; the links are filled in from those invoices.
insert into purchase_order_shipments(company_id, order_id, shipment_id, order_revision, linked_by, linked_at)
select distinct on (l.order_id, d.shipment_id) d.company_id, l.order_id, d.shipment_id, o.revision, null::int, d.created_at
from pur_documents d
join purchasing_document_lines l on l.document_id = d.id
join purchase_orders o on o.id = l.order_id
where d.kind = 'invoice' and d.reversed_by is null and d.shipment_id is not null and l.order_id is not null
order by l.order_id, d.shipment_id, d.created_at
on conflict do nothing;

-- ---- 0054-sales-invoice-cancel.sql
-- Deleting a sales invoice from the list (2026-11-18): an invoice nothing has touched yet (no payment, note, return,
-- dispatch, and not sent to the authority) is cancelled by a reversing entry. The invoice document itself stays as
-- issued (sales documents are immutable evidence); the cancellation is its own record, and every screen reads the
-- invoice as «deleted» from it. Its tax record is marked cancelled so the e-invoice sweep never sends it.
alter table sales_tax_documents drop constraint if exists sales_tax_documents_status_check;
alter table sales_tax_documents add constraint sales_tax_documents_status_check
  check (status in ('internal','pending_clearance','cleared','reported','rejected','unknown','cancelled'));

create table sales_invoice_cancellations (
  id          serial primary key,
  company_id  int not null references companies(id),
  document_id int not null unique references sal_documents(id),
  reason      text not null,
  entry_id    int references journal_entries(id),
  returns     jsonb not null default '[]',
  created_by  int not null references users(id),
  created_at  timestamptz not null default now()
);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.sales_invoice_cancellations enable row level security;
  alter table public.sales_invoice_cancellations force row level security;
  create policy company_only on public.sales_invoice_cancellations
    using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.sales_invoice_cancellations to %I', app_role);
    execute format('grant usage,select on sequence public.sales_invoice_cancellations_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0055-stock-transfers.sql
-- Stock transfer documents (2026-11-19), the Qoyod flow: one document moves many items from one warehouse to another,
-- draft → sent (the metres wait on the road, place 0) → received. «إرسال واستلام» does both at once. Each step posts
-- through the existing per-item transfer engine; the document keeps what each step posted.
create table stock_transfers (
  id            serial primary key,
  company_id    int not null references companies(id),
  number        int not null,
  date          date not null,
  from_warehouse_id int not null references warehouses(id),
  to_warehouse_id   int not null references warehouses(id),
  status        text not null default 'draft' check (status in ('draft','sent','received','cancelled')),
  notes         text,
  lines         jsonb not null default '[]',
  sent_date     date,
  sent_by       int references users(id),
  sent_docs     jsonb not null default '[]',
  received_date date,
  received_by   int references users(id),
  received_docs jsonb not null default '[]',
  created_by    int not null references users(id),
  created_at    timestamptz not null default now(),
  unique (company_id, number),
  check (from_warehouse_id <> to_warehouse_id)
);
create index stock_transfers_company on stock_transfers(company_id, id desc);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.stock_transfers enable row level security;
  alter table public.stock_transfers force row level security;
  create policy company_only on public.stock_transfers using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.stock_transfers to %I', app_role);
    execute format('grant usage,select on sequence public.stock_transfers_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0056-stock-counts.sql
-- Stock count and disposal documents (2026-11-19). A count (جرد) records what was found on the shelf; posting compares it
-- with the system's metres at that moment and books the difference: a shortage to «عجز وفاقد وتلف مخزون» (52001), an
-- overage to «زيادات جرد المخزون», both at the item's average cost. A disposal (إتلاف) removes named metres to the same
-- loss account. draft → posted (or cancelled while draft). The document keeps what each line posted.
create table stock_counts (
  id            serial primary key,
  company_id    int not null references companies(id),
  kind          text not null check (kind in ('count','disposal')),
  number        int not null,
  date          date not null,
  warehouse_id  int not null references warehouses(id),
  status        text not null default 'draft' check (status in ('draft','posted','cancelled')),
  reason        text,
  notes         text,
  lines         jsonb not null default '[]',
  posted_lines  jsonb not null default '[]',
  posted_at     timestamptz,
  posted_by     int references users(id),
  created_by    int not null references users(id),
  created_at    timestamptz not null default now(),
  unique (company_id, kind, number)
);
create index stock_counts_company on stock_counts(company_id, id desc);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.stock_counts enable row level security;
  alter table public.stock_counts force row level security;
  create policy company_only on public.stock_counts using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update on public.stock_counts to %I', app_role);
    execute format('grant usage,select on sequence public.stock_counts_id_seq to %I', app_role);
  end if;
end $$;

-- ---- 0057-family-presentation.sql
-- New accounts reach the statements (2026-11-19). A posting account added from the chart screen (or opened by the system
-- on first use) had no statement line, so the income statement and the balance sheet left its balance out of every line
-- — a bank added under «الحسابات البنكية» never showed in «النقد وما في حكمه». From now on createAccount gives such an
-- account its family's line; this repairs the accounts already added:
--   1. a definition with no line takes the line most posting accounts under its nearest ancestor use (matching statement:
--      permanent → balance sheet 1–26, temporary → income statement 27–37). Template accounts are left as the template set them.
--   2. a posting account under the bank group with no cash-flow definition is defined as cash from its start, so receipts
--      and payments accept it and the cash-flow statement counts it.
-- A line was missing, not changed: no statement that omitted these accounts could have been approved (unmapped blocks approval).

with recursive targets as (
  select a.id, a.closing from accounts a
   where not a.is_group and a.deleted_at is null and a.template_origin is null and a.parent_id is not null and a.closing is not null
     and exists (select 1 from account_definitions d where d.account_id = a.id and d.presentation is null)),
up(target, id, depth) as (
  select t.id, a.parent_id, 0 from targets t join accounts a on a.id = t.id
  union all
  select up.target, a.parent_id, up.depth + 1 from up join accounts a on a.id = up.id where a.parent_id is not null and up.depth < 30),
roots as (select distinct id from up),
down(root, id) as (
  select id, id from roots
  union all
  select down.root, a.id from down join accounts a on a.parent_id = down.id and a.deleted_at is null),
cand as (
  select up.target, up.depth, d.presentation, count(*) as n
    from up join targets t on t.id = up.target
    join down on down.root = up.id
    join accounts b on b.id = down.id and not b.is_group and b.closing = t.closing and b.id <> t.id
    join lateral (select presentation from account_definitions x where x.account_id = b.id order by valid_from desc limit 1) d on d.presentation is not null
   where (case when d.presentation->>'type' = 'fixed' then (d.presentation->>'line')::int else (d.presentation->>'debit_line')::int end)
         between (case when t.closing = 'temporary' then 27 else 1 end) and (case when t.closing = 'temporary' then 37 else 26 end)
   group by up.target, up.depth, d.presentation),
best as (select distinct on (target) target, presentation from cand order by target, depth, n desc, presentation::text)
update account_definitions ad set presentation = best.presentation
  from best where ad.account_id = best.target and ad.presentation is null;

-- the cash-flow guard takes its actor from the transaction context: each insert runs as an active manager of that company
-- (a company with none, or no longer active, is skipped — its bank can still be defined from the cash-flow screen)
do $$
declare r record; mgr int;
begin
  for r in
    with recursive up(account_id, company_id, id, depth) as (
      select a.id, a.company_id, a.parent_id, 0 from accounts a
       where not a.is_group and a.deleted_at is null and a.template_origin is null and a.parent_id is not null
         and a.classification = 'asset' and a.closing = 'permanent'
         and not exists (select 1 from cash_flow_account_definitions f where f.account_id = a.id)
      union all
      select up.account_id, up.company_id, a.parent_id, up.depth + 1 from up join accounts a on a.id = up.id where a.parent_id is not null and up.depth < 30)
    select distinct up.account_id, up.company_id from up join companies co on co.id = up.company_id
     where up.id = (co.pack_accounts->>'bank_group')::int and up.id is distinct from (co.pack_accounts->>'cash_group')::int
  loop
    select m.user_id into mgr from memberships m join users u on u.id = m.user_id
     where m.company_id = r.company_id and m.role = 'manager' and m.status = 'active' and u.active order by m.id limit 1;
    continue when mgr is null;
    begin
      perform set_config('app.user_id', mgr::text, true);
      perform set_config('app.branch_scope', 'all', true);
      insert into cash_flow_account_definitions(company_id, account_id, valid_from, kind, rationale, created_by)
      select r.company_id, a.id, a.start_date, 'cash',
             'حساب بنكي «' || (select name from account_definitions x where x.account_id = a.id order by valid_from desc limit 1)
               || '» تحت مجموعة البنوك — عرّفه النظام نقدًا (إصلاح 2026-11-19)', mgr
        from accounts a where a.id = r.account_id;
    exception when others then
      raise notice 'bank % of company % left undefined: %', r.account_id, r.company_id, sqlerrm;
    end;
  end loop;
  perform set_config('app.user_id', '', true);
  perform set_config('app.branch_scope', '', true);
end $$;

-- ---- 0058-stock-dates.sql
-- Stock balances as of a date (retest 2026-11-19, «أرصدة المخزون»: an item whose first movement is on 19 Nov showed its
-- current 20 m / 240 on 18 Nov). Stock events carry no date of their own and stock places hold only today's metres, so
-- nothing could be read back to a date. Two append-only companions fix that:
--   stock_event_dates  the date each stock event belongs to (its document's date)
--   stock_place_log    every change of metres at a place (warehouse, or 0 = owned in transit), dated
-- The engine stamps both when it posts. History is filled here: an event takes the date of its linked document, else
-- the date of the journal lines written in the same transaction (every engine posting writes both together), else the
-- earliest date of its item. Older moves between warehouses that made no stock event cannot be dated and are not
-- logged: they move metres between places, never the item's total, quantity or value.

create table stock_event_dates (
  company_id int not null references companies(id),
  event_id int primary key references stock_events(id),
  date date not null
);

create table stock_place_log (
  id serial primary key,
  company_id int not null references companies(id),
  item_id int not null references items(id),
  warehouse_id int not null default 0,
  qty bigint not null,
  date date,
  event_id int references stock_events(id)
);
create index stock_place_log_item on stock_place_log(company_id, item_id, date);

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.stock_event_dates enable row level security;
  alter table public.stock_event_dates force row level security;
  create policy company_only on public.stock_event_dates using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  alter table public.stock_place_log enable row level security;
  alter table public.stock_place_log force row level security;
  create policy company_only on public.stock_place_log using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert on public.stock_event_dates to %I', app_role);
    -- update only fills the date of a move logged earlier in the same posting
    execute format('grant select,insert,update on public.stock_place_log to %I', app_role);
    execute format('grant usage,select on sequence public.stock_place_log_id_seq to %I', app_role);
  end if;
end $$;

-- history: the date of each existing event
insert into stock_event_dates(company_id, event_id, date)
with jx as (select company_id, xmin::text as xm, min(date) as date from journal_lines group by 1, 2)
select company_id, id, date from (
  select e.company_id, e.id, coalesce(
    (select min(d.date) from pur_document_links k join pur_documents d on d.id = k.document_id where k.event_id = e.id),
    (select min(d.date) from sales_issue_lines s join sal_documents d on d.id = s.document_id where s.event_id = e.id),
    (select min(r.date) from sales_return_lines s join sales_returns r on r.id = s.return_id where s.event_id = e.id),
    (select j.date from jx j where j.company_id = e.company_id and j.xm = e.xmin::text)) as date
  from stock_events e where exists (select 1 from companies k where k.id = e.company_id)) x
where date is not null;

-- an event nothing dates takes its item's earliest known date (it stays inside every reading, as before)
insert into stock_event_dates(company_id, event_id, date)
select e.company_id, e.id, coalesce(
  (select min(d.date) from stock_event_dates d join stock_events x on x.id = d.event_id where x.item_id = e.item_id),
  current_date)
from stock_events e where not exists (select 1 from stock_event_dates d where d.event_id = e.id)
  and exists (select 1 from companies k where k.id = e.company_id);

-- history: each event's metres at its place (receipts and customer returns add; issues, damage and supplier returns take)
insert into stock_place_log(company_id, item_id, warehouse_id, qty, date, event_id)
select e.company_id, e.item_id, e.warehouse_id,
  case when e.kind in ('receipt', 'customer_return') then e.qty else -e.qty end, d.date, e.id
from stock_events e join stock_event_dates d on d.event_id = e.id
order by e.id;

-- ---- 0059-invoice-templates.sql
-- Print templates (2026-12-03). The ZATCA invoice body is rendered by the system. A template is the
-- HTML around it: logo, header, footer and signature. {{document}} is the locked body and is required.

create table invoice_templates (
  id serial primary key,
  company_id int not null references companies(id),
  name text not null,
  html text not null,
  header_html text not null default '',
  footer_html text not null default '',
  logo text,
  signature text,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index invoice_templates_one_default on invoice_templates(company_id) where is_default;

do $$
declare app_role text := current_setting('daftar.app_role', true);
begin
  alter table public.invoice_templates enable row level security;
  alter table public.invoice_templates force row level security;
  create policy company_only on public.invoice_templates
    using (company_id = public.ctx_company()) with check (company_id = public.ctx_company());
  if coalesce(app_role, '') <> '' then
    execute format('grant select,insert,update,delete on public.invoice_templates to %I', app_role);
    execute format('grant usage,select on sequence public.invoice_templates_id_seq to %I', app_role);
  end if;
end $$;
