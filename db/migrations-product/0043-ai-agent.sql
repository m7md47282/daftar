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
