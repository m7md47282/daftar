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
