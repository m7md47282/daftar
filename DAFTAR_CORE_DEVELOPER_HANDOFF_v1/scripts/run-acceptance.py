#!/usr/bin/env python3
"""Portable acceptance runner: create only a new local isolated cluster and stop only it.

No existing database, volume, credentials, network or source is reset. Dependencies
must already be installed from the delivered lockfile and postgres:16-alpine must
already exist locally; this runner deliberately does not pull images.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import time

HARNESS = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--source', default=os.environ.get('DAFTAR_SOURCE_ROOT', str(HARNESS / 'code')))
parser.add_argument('--output', default=os.environ.get('DAFTAR_EVIDENCE_ROOT', str(HARNESS / 'evidence')))
mode = parser.add_mutually_exclusive_group()
mode.add_argument('--original', action='store_true', help='run preserved original tests with isolated fixture configuration')
mode.add_argument('--script', metavar='NAME.ts', help='run one declared script from the package scripts directory')
parser.add_argument('suites', nargs='*', help='optional existing tests/*.test.ts basenames')
args = parser.parse_args()
ROOT = Path(args.source).resolve()
OUT = Path(args.output).resolve()
if not (ROOT / 'server/src/db/bootstrap.ts').is_file():
    parser.error('The declared source must contain the delivered Daftar server tree')
if ROOT == OUT or ROOT in OUT.parents and OUT.name not in {'evidence', 'acceptance-evidence'}:
    parser.error('Use a separate evidence directory, never a source directory')
if args.suites and (args.original or args.script):
    parser.error('Named suites cannot be combined with --original or --script')

def declared(directory, name, suffix):
    path = directory / name
    if Path(name).name != name or not name.endswith(suffix) or not path.is_file() or path.resolve().parent != directory.resolve():
        parser.error('Only existing declared files within the chosen package directory are allowed')
    return path.resolve()

if args.script:
    suite_paths = [declared(HARNESS / 'scripts', args.script, '.ts')]
    command = ['node', str(suite_paths[0])]
elif args.original:
    original_dir = HARNESS / 'tests-original'
    if not original_dir.is_dir():
        original_dir = ROOT / 'server/test'
    suite_paths = sorted(original_dir.glob('*.test.ts'))
    command = ['node', '--test', '--test-concurrency=1', '--test-reporter=tap'] + [str(p) for p in suite_paths]
else:
    directory = HARNESS / 'tests'
    suite_paths = [declared(directory, s, '.test.ts') for s in args.suites] if args.suites else sorted(directory.glob('*.test.ts'))
    command = ['node', '--test', '--test-concurrency=1', '--test-reporter=tap'] + [str(p) for p in suite_paths]
if not suite_paths:
    parser.error('No declared test or script found')
for path in suite_paths:
    if path.is_symlink():
        parser.error('Acceptance entry points must be local files, not symbolic links')

run_id = secrets.token_hex(4)
runtime = OUT / 'runtime' / run_id
socket = runtime / 'pg-socket'
socket.mkdir(parents=True, exist_ok=False)
socket.chmod(0o777)
logs_dir = OUT / 'logs'
logs_dir.mkdir(parents=True, exist_ok=True)
docker = ['docker', '--host=unix:///var/run/docker.sock']
container = 'daftar-core-handoff-' + run_id
env = os.environ.copy()
for key in ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']:
    env.pop(key, None)
private = [secrets.token_urlsafe(32), secrets.token_urlsafe(32), secrets.token_hex(32), secrets.token_urlsafe(20)]
env.update(POSTGRES_PASSWORD=private[0], PG_HOST=str(socket), PG_PORT='5432',
           PG_ADMIN_USER='postgres', PG_ADMIN_PASSWORD=private[0],
           PG_APP_USER='audit_handoff_app', PG_APP_PASSWORD=private[1], MASTER_KEY=private[2],
           PG_DATABASE='audit_handoff_fallback_' + run_id,
           AUDIT_ISOLATED_CLUSTER='daftar-core-developer-handoff-v1', AUDIT_RUN_ID=run_id,
           AUDIT_FIXTURE_PASSWORD=private[3], AUDIT_CONTAINER_NAME=container,
           DAFTAR_SOURCE_ROOT=str(ROOT), DAFTAR_EVIDENCE_ROOT=str(OUT),
           STORAGE_DIR=str(runtime / 'fallback-storage'))

def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def git(*parts):
    top = subprocess.run(['git', '-C', str(ROOT), 'rev-parse', '--show-toplevel'], text=True, capture_output=True)
    if top.returncode or Path(top.stdout.strip()).resolve() != ROOT:
        return None
    result = subprocess.run(['git', '-C', str(ROOT), *parts], text=True, capture_output=True)
    return result.stdout.strip() if result.returncode == 0 else None

def source_identity():
    # Never read .env, secret stores, ignored dependencies, uploads or databases.
    skip_dirs = {'.git', 'node_modules', 'dist', '.angular', '.cache', 'storage', 'runtime', 'evidence', '__pycache__'}
    def allowed(path):
        rel = path.relative_to(ROOT)
        return not any(p in skip_dirs for p in rel.parts) and not any(p.startswith('.env') for p in rel.parts) and path.is_file() and not path.is_symlink()
    names = git('ls-files', '--cached', '--others', '--exclude-standard', '-z')
    paths = [ROOT / name for name in names.split('\0') if name] if names is not None else list(ROOT.rglob('*'))
    return {str(p.relative_to(ROOT)): digest(p) for p in sorted(paths) if allowed(p)}

product_sha256 = source_identity()
metadata = {
    'run_id': run_id, 'started_utc': now(), 'command': command, 'cwd': str(HARNESS),
    'source_root': str(ROOT), 'evidence_root': str(OUT),
    'commit': git('rev-parse', 'HEAD'), 'git_tree': git('rev-parse', 'HEAD^{tree}'),
    'git_branch': git('branch', '--show-current'), 'git_status': git('status', '--porcelain=v1', '--untracked-files=all'),
    'identity_kind': 'git plus current source hashes' if git('rev-parse', '--is-inside-work-tree') == 'true' else 'delivered source snapshot hashes without Git',
    'container': container, 'image': 'postgres:16-alpine',
    'isolation': {'network': 'none', 'published_ports': [], 'postgres_listen_addresses': '',
                  'pgdata': 'new tmpfs', 'host': str(socket), 'app_role': 'audit_handoff_app',
                  'existing_resources_modified': False},
    'test_source_sha256': {p.name: digest(p) for p in suite_paths},
    'runner_sha256': digest(Path(__file__).resolve()),
    'helper_sha256': digest(HARNESS / 'tests/audit-helpers.ts') if (HARNESS / 'tests/audit-helpers.ts').is_file() else None,
    'original_tests_reexecuted': args.original,
    'execution_mode': 'declared_script' if args.script else ('original_tests' if args.original else 'independent_tests'),
    'product_source_sha256': product_sha256,
    'oracle_manifest_sha256': {p.name: digest(p) for p in sorted((HARNESS / 'tests').glob('*-cases.json'))},
}
if (HARNESS / 'MANIFEST_SHA256.json').is_file():
    metadata['delivery_manifest_sha256'] = digest(HARNESS / 'MANIFEST_SHA256.json')

def clean(value):
    for secret in private:
        value = value.replace(secret, '[REDACTED]')
    return re.sub(r'(postgres(?:ql)?://)[^@\s]+@', r'\1[REDACTED]@', value)

def run(parts, **kwargs):
    return subprocess.run(parts, env=env, text=True, capture_output=True, **kwargs)

created = False
execution_exit = 2
snapshot = logs_dir / ('sources-run-' + run_id)
snapshot.mkdir(exist_ok=False)
for source in suite_paths:
    shutil.copyfile(source, snapshot / source.name)
for source in (HARNESS / 'tests').glob('*-cases.json'):
    shutil.copyfile(source, snapshot / source.name)
if not args.original and (HARNESS / 'tests/audit-helpers.ts').is_file():
    shutil.copyfile(HARNESS / 'tests/audit-helpers.ts', snapshot / 'audit-helpers.ts')

preflight = """import pg from './server/node_modules/pg/lib/index.js';
const p=new pg.Pool({host:process.env.PG_HOST,port:Number(process.env.PG_PORT),user:process.env.PG_ADMIN_USER,password:process.env.PG_ADMIN_PASSWORD,database:'postgres'});
const {rows}=await p.query(`select version() as version,current_setting('listen_addresses') as listen_addresses,inet_server_addr()::text as server_address,(select count(*)::int from pg_database where datname not in ('postgres','template0','template1')) as user_databases`);
console.log(JSON.stringify(rows[0]));await p.end();"""
try:
    started = run(docker + ['run', '-d', '--pull=never', '--name', container,
        '--label', 'daftar.audit=developer-handoff-v1', '--network=none', '-e', 'POSTGRES_PASSWORD',
        '-e', 'POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256',
        '--mount', 'type=bind,src=' + str(socket) + ',dst=/var/run/postgresql',
        '--tmpfs', '/var/lib/postgresql/data:rw,nosuid,size=1024m',
        'postgres:16-alpine', '-c', 'listen_addresses='], timeout=30)
    if started.returncode:
        raise RuntimeError(clean(started.stderr))
    created = True
    metadata['container_id'] = started.stdout.strip()
    print('Created new isolated network-disabled test cluster: ' + container, flush=True)
    for _ in range(30):
        # The official image briefly starts a temporary initdb server before
        # stopping it and exec'ing the final postgres as PID 1. Its socket can
        # answer pg_isready and disappear before the host preflight connects.
        # Require the final process as well; do not weaken the DB preflight.
        final_process = run(docker + ['exec', container, 'cat', '/proc/1/comm'], timeout=5)
        ready = run(docker + ['exec', container, 'pg_isready', '-h', '/var/run/postgresql', '-U', 'postgres'], timeout=5)
        if final_process.returncode == 0 and final_process.stdout.strip() == 'postgres' and ready.returncode == 0:
            metadata['readiness'] = {'pid1': 'postgres', 'pg_isready': 'accepting connections',
                'temporary_initdb_server_excluded': True}
            break
        time.sleep(1)
    else:
        raise RuntimeError('Isolated PostgreSQL readiness failed')
    checked = run(['node', '--input-type=module', '-e', preflight], cwd=ROOT, timeout=15)
    if checked.returncode:
        raise RuntimeError(clean(checked.stderr))
    metadata['preflight'] = json.loads(checked.stdout)
    if metadata['preflight']['listen_addresses'] != '' or metadata['preflight']['user_databases'] != 0:
        raise RuntimeError('Unexpected new-cluster isolation state')
    for path in suite_paths:
        syntax = run(['node', '--check', str(path)], timeout=15)
        if syntax.returncode:
            raise RuntimeError('Declared entry syntax failed: ' + path.name + ': ' + clean(syntax.stderr))
    print('Preflight verified. Running ' + str(len(suite_paths)) + ' declared entry points.', flush=True)
    try:
        result = run(command, cwd=HARNESS, timeout=1200)
        stdout, stderr, returncode = result.stdout, result.stderr, result.returncode
    except subprocess.TimeoutExpired as error:
        stdout = error.stdout.decode() if isinstance(error.stdout, bytes) else (error.stdout or '')
        stderr = error.stderr.decode() if isinstance(error.stderr, bytes) else (error.stderr or '')
        returncode = None
        metadata['execution_timeout_seconds'] = 1200
    log = clean(stdout + ('\nSTDERR:\n' + stderr if stderr else ''))
    (logs_dir / f'audit-{run_id}.tap.log').write_text(log)
    (logs_dir / f'node-stderr-{run_id}.log').write_text(clean(stderr))
    metadata['test_returncode'] = returncode
    execution_exit = 0 if returncode == 0 else 1
    metadata['summary'] = {key: int(match.group(1)) for key in ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']
        if (match := re.search(r'^# ' + key + r' (\d+)\s*$', log, re.M))}
    postflight = run(['node', '--input-type=module', '-e', preflight], cwd=ROOT, timeout=15)
    metadata['postflight'] = json.loads(postflight.stdout) if not postflight.returncode else {'error': clean(postflight.stderr)}
    print(json.dumps({'run_id': run_id, 'returncode': returncode, 'summary': metadata['summary'], 'log': str(logs_dir / f'audit-{run_id}.tap.log')}, ensure_ascii=False), flush=True)
except Exception as error:
    metadata['harness_error'] = clean(str(error))
    print('Acceptance runner error: ' + metadata['harness_error'], flush=True)
finally:
    if created:
        logs = run(docker + ['logs', container], timeout=15)
        (logs_dir / f'postgres-{run_id}.log').write_text(clean(logs.stdout + logs.stderr))
        stopped = run(docker + ['stop', '--time', '10', container], timeout=20)
        metadata['container_stopped'] = stopped.returncode == 0
        if stopped.returncode:
            metadata['stop_error'] = clean(stopped.stderr)
    final_sha256 = source_identity()
    metadata['product_source_changed_during_run'] = sorted(name for name in set(product_sha256) | set(final_sha256) if product_sha256.get(name) != final_sha256.get(name))
    if metadata['product_source_changed_during_run']:
        metadata['acceptance_invalidated_by_source_change'] = True
        execution_exit = 1
    # Expected hashes were recorded before the runtime started; compare them,
    # including the helper, runner and independent oracle manifests.
    expected_harness = {path: metadata['test_source_sha256'][path.name] for path in suite_paths}
    expected_harness[Path(__file__).resolve()] = metadata['runner_sha256']
    helper = HARNESS / 'tests/audit-helpers.ts'
    if metadata['helper_sha256'] is not None:
        expected_harness[helper] = metadata['helper_sha256']
    for name, expected in metadata['oracle_manifest_sha256'].items():
        expected_harness[HARNESS / 'tests' / name] = expected
    metadata['test_or_harness_changed_during_run'] = [str(path.relative_to(HARNESS)) if path.is_relative_to(HARNESS) else str(path)
        for path, expected in expected_harness.items() if not path.is_file() or digest(path) != expected]
    if metadata['test_or_harness_changed_during_run']:
        metadata['acceptance_invalidated_by_harness_change'] = True
        execution_exit = 1
    metadata['node_version'] = subprocess.check_output(['node', '--version'], text=True).strip()
    metadata['finished_utc'] = now()
    (logs_dir / f'run-{run_id}.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + '\n')
    print('Saved redacted evidence and stopped only this newly created container.', flush=True)
raise SystemExit(execution_exit)
