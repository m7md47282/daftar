-- Physical roll tracking follows every exit (spec 2026-10-21 D01): a sale, issue, write-off or supplier return takes
-- its metres from named rolls; a customer return puts them back; a transfer moves them. Each roll move names the stock
-- event it belongs to. A reconciliation of rolls already out of step is its own event with a reason and a manager.
alter table roll_moves add column event_id int references stock_events(id);
alter table roll_events drop constraint roll_events_kind_check;
alter table roll_events add constraint roll_events_kind_check check (kind in ('hold','release','split','move','reconcile'));
