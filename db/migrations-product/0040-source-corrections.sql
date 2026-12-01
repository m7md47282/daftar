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
