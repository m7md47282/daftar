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
