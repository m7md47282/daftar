-- A customer receivable in a foreign currency (spec 2026-10-20 K39): the receivable keeps its original currency amount
-- and the rate it was recognised at; remaining_base stays its SAR book value. A receipt settles an amount of the
-- original currency, releases its share of the book value, and the SAR actually received differs by exchange gain or loss.
alter table sal_open add column currency text not null default 'SAR' check (currency ~ '^[A-Z]{3}$');
alter table sal_open add column remaining_original bigint;
alter table sal_open add column rate bigint not null default 1000000 check (rate > 0);
