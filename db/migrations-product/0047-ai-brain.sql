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
