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
