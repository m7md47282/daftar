import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PoolClient } from 'pg';
import { adminPool } from './pools.ts';
import { env } from '../env.ts';

export const migrationsDirectory = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));
// The trader product pack (fabric, purchasing, sales, cargo, operation matrix) continues the numbering after the
// audited core, in its own directory and its own history (daftar_meta.product_migrations), so the core's versioned
// contract — its files, its schema_migrations rows and its result fields — is unchanged as the product grows.
export const productMigrationsDirectory = fileURLToPath(new URL('../../../db/migrations-product/', import.meta.url));
export const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const ident = (s: string) => '"' + s.replaceAll('"', '""') + '"';

// Semantic catalogue identity excludes data, owners and ACLs; those have separate checks.
// Definitions, policies, extensions and function bodies are included. It is deliberately
// conservative: an unknown schema must never be silently adopted as this baseline.
export async function schemaIdentity(db: Pick<PoolClient, 'query'>) {
  const { rows: [r] } = await db.query(`select jsonb_build_object(
    'relations', (select coalesce(jsonb_agg(x order by x::text),'[]') from (
      select jsonb_build_object('name',c.relname,'kind',c.relkind,'rls',c.relrowsecurity,
        'force_rls',c.relforcerowsecurity,'persistence',c.relpersistence) x
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relname<>'schema_migrations' and c.relname not like 'schema_migrations_%'
    ) t),
    'columns', (select coalesce(jsonb_agg(x order by x::text),'[]') from (
      select jsonb_build_object('table',c.relname,'number',a.attnum,'name',a.attname,
        'type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull,'identity',a.attidentity,
        'generated',a.attgenerated,'default',pg_get_expr(d.adbin,d.adrelid)) x
      from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace
      left join pg_attrdef d on d.adrelid=c.oid and d.adnum=a.attnum
      where n.nspname='public' and a.attnum>0 and not a.attisdropped
        and c.relkind in ('r','p','v','m','f') and c.relname<>'schema_migrations'
    ) t),
    'constraints', (select coalesce(jsonb_agg(x order by x::text),'[]') from (
      select jsonb_build_object('table',c.relname,'name',p.conname,'definition',pg_get_constraintdef(p.oid,true),
        'validated',p.convalidated,'deferrable',p.condeferrable,'deferred',p.condeferred) x
      from pg_constraint p join pg_class c on c.oid=p.conrelid join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relname<>'schema_migrations'
    ) t),
    'indexes', (select coalesce(jsonb_agg(x order by x::text),'[]') from (
      select jsonb_build_object('table',c.relname,'definition',pg_get_indexdef(i.indexrelid),
        'valid',i.indisvalid,'ready',i.indisready) x
      from pg_index i join pg_class c on c.oid=i.indrelid join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relname<>'schema_migrations'
    ) t),
    'triggers', (select coalesce(jsonb_agg(x order by x::text),'[]') from (
      select jsonb_build_object('table',c.relname,'definition',pg_get_triggerdef(t.oid,true),'enabled',t.tgenabled) x
      from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and not t.tgisinternal and c.relname<>'schema_migrations'
    ) t),
    'functions', (select coalesce(jsonb_agg(x order by x::text),'[]') from (
      select jsonb_build_object('definition',pg_get_functiondef(p.oid)) x
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prokind='f'
    ) t),
    'policies', (select coalesce(jsonb_agg(x order by x::text),'[]') from (
      select jsonb_build_object('table',tablename,'name',policyname,'roles',roles,'permissive',permissive,
        'command',cmd,'using',qual,'check',with_check) x from pg_policies where schemaname='public'
    ) t),
    'sequences', (select coalesce(jsonb_agg(x order by x::text),'[]') from (
      select jsonb_build_object('name',c.relname,'type',format_type(s.seqtypid,null),'start',s.seqstart,
        'increment',s.seqincrement,'min',s.seqmin,'max',s.seqmax,'cache',s.seqcache,'cycle',s.seqcycle) x
      from pg_sequence s join pg_class c on c.oid=s.seqrelid join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public'
    ) t),
    'extensions',(select coalesce(jsonb_agg(jsonb_build_object('name',extname,'version',extversion) order by extname),'[]')
      from pg_extension where extname<>'plpgsql')
  )::text as identity`);
  return { sha256: digest(r.identity), catalogue: JSON.parse(r.identity) };
}

type Finding = { code: string; count: number; examples: unknown[] };
export async function legacyPreflight(db: Pick<PoolClient, 'query'>): Promise<Finding[]> {
  const findings: Finding[] = [];
  const probe = async (code: string, sql: string) => {
    const { rows } = await db.query(sql);
    if (rows.length) findings.push({ code, count: rows.length, examples: rows.slice(0, 25) });
  };
  await probe('chart_cycle', `with recursive walk as (
    select id as origin,id,parent_id,array[id] path,false cycle from accounts
    union all select w.origin,a.id,a.parent_id,w.path||a.id,a.id=any(w.path)
      from walk w join accounts a on a.id=w.parent_id where not w.cycle
  ) select distinct origin from walk where cycle`);
  await probe('chart_parent_classification', `select a.id,a.company_id,a.parent_id from accounts a
    join accounts p on p.id=a.parent_id where a.company_id<>p.company_id or a.classification<>p.classification or not p.is_group`);
  await probe('chart_leaf_closing_or_validity', `select id,company_id,classification,closing,start_date,stop_date from accounts
    where (not is_group and closing is distinct from case when classification in ('revenue','expense') then 'temporary' else 'permanent' end)
      or stop_date<start_date`);
  await probe('opening_more_than_one', `select company_id,count(*)::int entries from journal_entries
    where purpose='opening' group by company_id having count(*)>1`);
  await probe('journal_head_missing_or_unbalanced', `select e.id,e.company_id,count(l.id)::int lines,
    coalesce(sum(l.debit),0)::text debit,coalesce(sum(l.credit),0)::text credit from journal_entries e
    left join journal_lines l on l.entry_id=e.id group by e.id,e.company_id
    having count(l.id)<2 or coalesce(sum(l.debit),0)<>coalesce(sum(l.credit),0)`);
  await probe('journal_head_line_disagreement', `select l.id,l.entry_id from journal_lines l
    join journal_entries e on e.id=l.entry_id where l.company_id<>e.company_id or l.date<>e.date
      or l.purpose<>e.purpose or l.batch_id is distinct from e.batch_id`);
  await probe('journal_outside_fiscal_year', `select e.id,e.year_id from journal_entries e
    join fiscal_years y on y.id=e.year_id where e.company_id<>y.company_id or e.date not between y.start_date and y.end_date`);
  await probe('linked_reversal_not_full_mirror', `select r.id,r.reverses_entry_id from journal_entries r
    join journal_entries o on o.id=r.reverses_entry_id where o.company_id<>r.company_id or o.purpose='closing'
      or r.purpose is distinct from case when o.purpose='adjustment' then 'adjustment' else 'normal' end
      or r.branch_id is distinct from o.branch_id or r.equity_class is distinct from o.equity_class
      or exists (
        (select account_id,debit,credit,party_id,cost_center_id,branch_id from journal_lines where entry_id=o.id
         except all select account_id,credit,debit,party_id,cost_center_id,branch_id from journal_lines where entry_id=r.id)
        union all
        (select account_id,credit,debit,party_id,cost_center_id,branch_id from journal_lines where entry_id=r.id
         except all select account_id,debit,credit,party_id,cost_center_id,branch_id from journal_lines where entry_id=o.id))`);
  await probe('approved_snapshot_blocking_content', `select id,report_type,company_id from report_snapshots
    where status='approved' and (content->'balanced'='false'::jsonb
      or jsonb_array_length(case when jsonb_typeof(content->'issues')='array' then content->'issues' else '[]'::jsonb end)>0)`);
  await probe('final_year_missing_close_evidence', `select y.id,y.company_id from fiscal_years y
    left join closing_runs r on r.id=y.last_closing_run_id where y.status='final' and
      (r.id is null or r.company_id<>y.company_id or r.year_id<>y.id or r.mode<>'final'
        or exists(select 1 from periods p where p.year_id=y.id and p.status<>'locked')
        or (select count(*) from report_snapshots s where s.company_id=y.company_id and s.year_id=y.id
              and s.closing_run_id=r.id and s.report_type in ('trial_balance','income_statement','balance_sheet','equity_changes'))<5
        or (r.kind='transfer' and not exists(select 1 from journal_entries e where e.id=r.entry_id
              and e.company_id=y.company_id and e.year_id=y.id and e.closing_run_id=r.id
              and e.origin='closing' and e.purpose='closing' and e.date=y.end_date))
        or (r.kind='verify' and r.entry_id is not null))`);
  // Existing scalar FK references whose endpoints carry company_id are checked
  // before adding composite ownership constraints. No guessed remapping is made.
  const { rows: refs } = await db.query(`select c.relname source_table,a.attname source_column,d.relname target_table,b.attname target_column
    from pg_constraint f join pg_class c on c.oid=f.conrelid join pg_namespace n on n.oid=c.relnamespace
      join pg_class d on d.oid=f.confrelid join pg_attribute a on a.attrelid=c.oid and a.attnum=f.conkey[1]
      join pg_attribute b on b.attrelid=d.oid and b.attnum=f.confkey[1]
    where f.contype='f' and array_length(f.conkey,1)=1 and n.nspname='public'
      and exists(select 1 from pg_attribute x where x.attrelid=c.oid and x.attname='company_id' and not x.attisdropped)
      and exists(select 1 from pg_attribute x where x.attrelid=d.oid and x.attname='company_id' and not x.attisdropped)
    order by c.relname,a.attname`);
  for (const f of refs) await probe(`foreign_company:${f.source_table}.${f.source_column}`,
    `select s.${ident(f.source_column)} as reference_id,s.company_id as source_company,t.company_id as target_company
       from ${ident(f.source_table)} s join ${ident(f.target_table)} t on t.${ident(f.target_column)}=s.${ident(f.source_column)}
       where s.company_id<>t.company_id`);
  const known = new Set(refs.map(f => `${f.source_table}.${f.source_column}`));
  const foundation = readFileSync(join(migrationsDirectory,'0001-core-foundation.sql'),'utf8');
  for (const m of foundation.matchAll(/\('([a-z_]+)'\s*,\s*'([a-z_]+)'\s*,\s*'([a-z_]+)'\)/g)) {
    const [, source, column, target] = m;
    if (known.has(`${source}.${column}`)) continue;
    known.add(`${source}.${column}`);
    await probe(`foreign_company:${source}.${column}`,
      `select s.${ident(column)} as reference_id,s.company_id as source_company,t.company_id as target_company
        from ${ident(source)} s left join ${ident(target)} t on t.id=s.${ident(column)}
        where s.${ident(column)} is not null and (t.id is null or s.company_id<>t.company_id)`);
  }
  await probe('foreign_company:companies.result_account_id', `select c.id,c.result_account_id from companies c
    left join accounts a on a.id=c.result_account_id where c.result_account_id is not null and (a.id is null or a.company_id<>c.id)`);
  // These two legacy branch links lacked scalar FKs altogether.
  for (const table of ['memberships','invitations']) await probe(`foreign_company:${table}.branch_id`,
    `select s.id,s.company_id,s.branch_id from ${ident(table)} s left join branches b on b.id=s.branch_id
      where s.branch_id is not null and (b.id is null or b.company_id<>s.company_id)`);
  await probe('draft_invalid_line_container', `select id,company_id from drafts where jsonb_typeof(lines) is distinct from 'array'
    or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(lines)='array' then lines else '[]'::jsonb end) l
      where jsonb_typeof(l) is distinct from 'object')`);
  await probe('draft_foreign_or_missing_dimensions', `select distinct d.id,d.company_id from drafts d
    cross join lateral jsonb_array_elements(case when jsonb_typeof(d.lines)='array' then d.lines else '[]'::jsonb end) l
    where exists (select 1 from (values ('account_id','accounts'),('branch_id','branches'),
      ('party_id','parties'),('cost_center_id','cost_centers')) v(k,t)
      where l->>v.k is not null and (l->>v.k !~ '^[1-9][0-9]*$'
        or not case v.t
          when 'accounts' then exists(select 1 from accounts x where x.company_id=d.company_id and x.id::text=l->>v.k)
          when 'branches' then exists(select 1 from branches x where x.company_id=d.company_id and x.id::text=l->>v.k)
          when 'parties' then exists(select 1 from parties x where x.company_id=d.company_id and x.id::text=l->>v.k)
          else exists(select 1 from cost_centers x where x.company_id=d.company_id and x.id::text=l->>v.k) end))`);
  await probe('snapshot_foreign_scope', `select s.id,s.company_id from report_snapshots s where
    (s.params->>'branch_id' is not null and not exists(select 1 from branches b where b.company_id=s.company_id and b.id::text=s.params->>'branch_id'))
    or (s.params->>'account_id' is not null and not exists(select 1 from accounts a where a.company_id=s.company_id and a.id::text=s.params->>'account_id'))`);
  return findings;
}

export class MigrationBlocked extends Error {
  readonly code = 'MIGRATION_BLOCKED';
  readonly report: { reason: string; [key: string]: unknown };
  constructor(report: { reason: string; [key: string]: unknown }) {
    super('Database migration blocked: ' + report.reason);
    this.report = report;
  }
}

export async function assertApplicationRole(db: Pick<PoolClient, 'query'>) {
  const { rows: [r] } = await db.query(`select rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolreplication
    from pg_roles where rolname=$1`, [env.pgAppUser]);
  if (!r || r.rolsuper || r.rolbypassrls || r.rolcreaterole || r.rolcreatedb || r.rolreplication)
    throw new MigrationBlocked({ reason: 'application_role_is_missing_or_privileged', role: env.pgAppUser });
  const { rows: [owner] } = await db.query(`select exists(
    select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and pg_has_role($1,c.relowner,'MEMBER')
    union all select 1 from pg_namespace n where n.nspname='public' and pg_has_role($1,n.nspowner,'MEMBER')
    union all select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and pg_has_role($1,p.proowner,'MEMBER')
    union all select 1 from pg_database d where d.datname=current_database() and pg_has_role($1,d.datdba,'MEMBER')
    union all select 1 from pg_roles p where (p.rolsuper or p.rolbypassrls or p.rolcreaterole)
      and pg_has_role($1,p.oid,'MEMBER')) as owns_or_inherits`, [env.pgAppUser]);
  if (owner.owns_or_inherits) throw new MigrationBlocked({ reason: 'application_role_owns_or_inherits_privileged_objects' });
}

// REVOKE on the login itself is insufficient if PUBLIC or an inherited role
// still grants the operation. Check effective privileges, without silently
// changing legacy role memberships or credentials to make an upgrade succeed.
export async function assertApplicationPrivileges(db: Pick<PoolClient, 'query'>, database: string, hardened: boolean) {
  const findings: unknown[] = [];
  const { rows: identities } = await db.query(`select rolname from pg_roles where rolname=$1 or pg_has_role($1,oid,'SET') order by rolname`, [env.pgAppUser]);
  const fixed = ['journal_entries','journal_lines','report_snapshots','audit_log','access_log','period_events','platform_audit'];
  // New immutable metadata obeys the same effective-privilege boundary. Earlier
  // target versions do not contain these relations and remain supported.
  const { rows: metadata } = await db.query(`select tablename from pg_tables where schemaname='public'
    and tablename in ('cash_flow_policies','cash_flow_account_definitions','cash_flow_entry_classifications','fabric_documents','pur_documents','stock_events','stock_cost_adjustments') order by tablename`);
  fixed.push(...metadata.map(r => r.tablename));
  for (const { rolname: identity } of identities) {
    // A NOINHERIT membership can still permit SET ROLE. Every identity the login
    // can reach must obey the same boundary, not merely its inherited privileges.
    for (const table of hardened ? [...fixed,'schema_migrations'] : ['schema_migrations']) {
      const denied = table==='schema_migrations' ? ['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER'] : ['UPDATE','DELETE','TRUNCATE','TRIGGER'];
      for (const operation of denied) {
        const { rows: [r] } = await db.query('select has_table_privilege($1,$2,$3) as allowed', [identity,'public.'+table,operation]);
        if (r.allowed) findings.push({ identity, table, operation });
      }
    }
    const { rows: [ddl] } = await db.query(`select has_schema_privilege($1,'public','CREATE') as schema_create,
      has_database_privilege($1,$2,'CREATE') as database_create`, [identity,database]);
    if (ddl.schema_create || ddl.database_create) findings.push({ identity,...ddl });
  }
  if (findings.length) throw new MigrationBlocked({ reason: 'effective_application_privileges_are_unsafe', findings });
}

type Options = { adoptBaseline?: boolean; targetVersion?: number; directory?: string; productDirectory?: string; lockTimeoutMs?: number };

function readMigrations(directory: string) {
  return readdirSync(directory).filter(f => /^\d{4}-[a-z0-9-]+\.sql$/.test(f)).sort().map(file => {
    const sql = readFileSync(join(directory,file),'utf8');
    return { version: Number(file.slice(0,4)), name: file, sha256: digest(sql), sql };
  });
}
export async function migrateDatabase(database = env.dbName, options: Options = {}) {
  if (env.pgAppUser === env.pgAdminUser) throw new MigrationBlocked({ reason: 'migrator_and_application_identity_must_differ' });
  const directory = options.directory ?? migrationsDirectory;
  const migrations = readMigrations(directory);
  const product = readMigrations(options.productDirectory ?? productMigrationsDirectory);
  if (!migrations.length || migrations[0].version !== 0 || migrations.some((m,i) => m.version!==i))
    throw new MigrationBlocked({ reason: 'migration_versions_must_start_at_zero_and_be_contiguous' });
  const coreLast = migrations.at(-1)!.version;
  if (product.some((m,i) => m.version!==coreLast+1+i))
    throw new MigrationBlocked({ reason: 'product_migration_versions_must_follow_the_core_and_be_contiguous' });
  const target = options.targetVersion ?? migrations.at(-1)!.version;
  if (!Number.isInteger(target) || target<0 || target>migrations.at(-1)!.version)
    throw new MigrationBlocked({ reason: 'unknown_target_version' });
  const p = adminPool(database), db = await p.connect();
  try {
    await db.query('begin');
    await db.query("select set_config('lock_timeout',$1,true),set_config('search_path','public,pg_catalog',true)", [String(options.lockTimeoutMs ?? 10000)]);
    await db.query('select pg_advisory_xact_lock(17498,1)');
    await assertApplicationRole(db);
    await db.query("select set_config('daftar.app_role',$1,true)", [env.pgAppUser]);
    const { rows: [state] } = await db.query(`select to_regclass('public.schema_migrations') is not null as versioned,
      (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='public' and c.relkind in ('r','p')) as tables`);
    const applied: number[] = [];
    let adopted = false;
    // Lock the populated catalogue before inspecting data and enabling constraints.
    if (state.tables) {
      const { rows: tables } = await db.query(`select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='public' and c.relkind in ('r','p') order by c.relname`);
      await db.query('lock table ' + tables.map(t => ident(t.relname)).join(',') + ' in access exclusive mode');
    }
    if (!state.versioned && state.tables) {
      if (!options.adoptBaseline) throw new MigrationBlocked({ reason: 'existing_unversioned_database_requires_explicit_baseline_adoption' });
      const expected = JSON.parse(readFileSync(join(directory,'0000-baseline.catalog.json'),'utf8'));
      if (expected.baseline_sql_sha256 !== migrations[0].sha256)
        throw new MigrationBlocked({ reason: 'baseline_catalogue_sql_identity_mismatch' });
      const actual = await schemaIdentity(db);
      if (actual.sha256 !== expected.catalogue_sha256)
        throw new MigrationBlocked({ reason: 'existing_schema_does_not_match_known_baseline', expected: expected.catalogue_sha256, actual: actual.sha256 });
      const findings = await legacyPreflight(db);
      if (findings.length) throw new MigrationBlocked({ reason: 'legacy_data_requires_explicit_review', findings });
      adopted = true;
    }
    await db.query(`create table if not exists public.schema_migrations(
      version int primary key,name text not null,sha256 text not null check(length(sha256)=64),
      catalogue_sha256 text not null check(length(catalogue_sha256)=64),
      baseline_adopted boolean not null default false,applied_at timestamptz not null default clock_timestamp(),
      applied_by text not null default current_user)`);
    await db.query(`create schema if not exists daftar_meta;
      create table if not exists daftar_meta.product_migrations(
        version int primary key,name text not null,sha256 text not null check(length(sha256)=64),
        catalogue_sha256 text not null check(length(catalogue_sha256)=64),
        applied_at timestamptz not null default clock_timestamp(),applied_by text not null default current_user);
      revoke all on schema daftar_meta from public,${ident(env.pgAppUser)};
      revoke all on all tables in schema daftar_meta from public,${ident(env.pgAppUser)}`);
    // Databases migrated before the split recorded product versions in schema_migrations. Move each row,
    // unchanged, to the product history once its name and checksum match the product file.
    const { rows: moved } = await db.query('select version,name,sha256,catalogue_sha256,applied_at,applied_by from schema_migrations where version>$1 order by version', [coreLast]);
    for (const r of moved) {
      const expected = product.find(m => m.version===r.version);
      if (!expected || expected.name!==r.name || expected.sha256!==r.sha256)
        throw new MigrationBlocked({ reason: 'applied_migration_checksum_mismatch', version: r.version });
      await db.query(`insert into daftar_meta.product_migrations(version,name,sha256,catalogue_sha256,applied_at,applied_by)
        values($1,$2,$3,$4,$5,$6) on conflict (version) do nothing`, [r.version,r.name,r.sha256,r.catalogue_sha256,r.applied_at,r.applied_by]);
    }
    if (moved.length) await db.query('delete from schema_migrations where version>$1', [coreLast]);
    const { rows: productRecorded } = await db.query('select version,name,sha256,catalogue_sha256 from daftar_meta.product_migrations order by version');
    for (const [i,r] of productRecorded.entries()) {
      const expected = product[i];
      if (r.version!==coreLast+1+i) throw new MigrationBlocked({ reason: 'recorded_product_version_gap' });
      if (!expected || r.name!==expected.name || r.sha256!==expected.sha256)
        throw new MigrationBlocked({ reason: 'applied_migration_checksum_mismatch', version: r.version });
    }
    const { rows: recorded } = await db.query('select version,name,sha256,catalogue_sha256 from schema_migrations order by version');
    if (recorded.some((r,i) => r.version!==i)) throw new MigrationBlocked({ reason: 'recorded_version_gap' });
    for (const r of recorded) {
      const expected = migrations[r.version];
      if (!expected || r.name!==expected.name || r.sha256!==expected.sha256)
        throw new MigrationBlocked({ reason: 'applied_migration_checksum_mismatch', version: r.version });
      if (r.version>target) throw new MigrationBlocked({ reason: 'down_migration_is_not_supported_restore_verified_backup' });
    }
    if (productRecorded.length && (recorded.at(-1)?.version ?? -1)!==coreLast)
      throw new MigrationBlocked({ reason: 'product_migrations_recorded_without_the_final_core' });
    if (recorded.length) {
      // the last recorded step, core or product, describes the catalogue the database must still have
      const expectedCatalogue = (productRecorded.at(-1) ?? recorded.at(-1)).catalogue_sha256;
      const actual = await schemaIdentity(db);
      if (actual.sha256!==expectedCatalogue)
        throw new MigrationBlocked({ reason: 'versioned_schema_catalogue_drift', expected: expectedCatalogue, actual: actual.sha256 });
    }
    if (adopted) await db.query('insert into schema_migrations(version,name,sha256,catalogue_sha256,baseline_adopted) values(0,$1,$2,$3,true)',
      [migrations[0].name,migrations[0].sha256,(await schemaIdentity(db)).sha256]);
    const last = adopted ? 0 : (recorded.at(-1)?.version ?? -1);
    // Every populated forward upgrade receives the same conservative data
    // preflight; a prior schema version never licenses invented corrections.
    if (last>=0 && target>last && !adopted) {
      const findings = await legacyPreflight(db);
      if (findings.length) throw new MigrationBlocked({ reason: 'legacy_data_requires_explicit_review', findings });
    }
    for (const m of migrations.filter(m => m.version>last && m.version<=target)) {
      await db.query(m.sql);
      if (m.version===0) await db.query(`grant usage on schema public to ${ident(env.pgAppUser)};
        grant select,insert,update,delete on all tables in schema public to ${ident(env.pgAppUser)};
        grant usage,select on all sequences in schema public to ${ident(env.pgAppUser)}`);
      await db.query('insert into schema_migrations(version,name,sha256,catalogue_sha256) values($1,$2,$3,$4)',
        [m.version,m.name,m.sha256,(await schemaIdentity(db)).sha256]);
      applied.push(m.version);
    }
    // The product pack follows only a fully migrated core; a partial core target never runs it.
    const productApplied: number[] = [];
    if (target===coreLast) {
      for (const m of product.slice(productRecorded.length)) {
        await db.query(m.sql);
        await db.query('insert into daftar_meta.product_migrations(version,name,sha256,catalogue_sha256) values($1,$2,$3,$4)',
          [m.version,m.name,m.sha256,(await schemaIdentity(db)).sha256]);
        productApplied.push(m.version);
      }
    }
    await db.query(`revoke all on public.schema_migrations from public,${ident(env.pgAppUser)};
      grant select on public.schema_migrations to ${ident(env.pgAppUser)};
      revoke create on schema public from public,${ident(env.pgAppUser)};
      revoke create on database ${ident(database)} from public,${ident(env.pgAppUser)}`);
    await assertApplicationPrivileges(db,database,target>=1);
    await db.query('commit');
    const productVersion = target===coreLast ? (product.at(-1)?.version ?? null) : (productRecorded.at(-1)?.version ?? null);
    return { database, target_version: target, applied, product_version: productVersion, product_applied: productApplied,
      baseline_adopted: adopted, migrations: migrations.filter(m=>m.version<=target).map(({sql,...m})=>m) };
  } catch (e) {
    await db.query('rollback').catch(()=>{});
    throw e;
  } finally { db.release(); await p.end(); }
}
