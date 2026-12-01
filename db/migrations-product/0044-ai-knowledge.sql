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
