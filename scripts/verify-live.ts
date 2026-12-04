import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { resolveEndpoint } from '../src/endpoint.js';
import { findPackageRoot } from './root.js';

const root = findPackageRoot();
const binary = resolve(process.argv[2] ?? join(root, 'dist', process.platform === 'win32' ? 'dsh-workspace.exe' : 'dsh-workspace'));
const scratchRoot = join(root, '.tmp');

interface Workspace {
  id: string;
  path: string;
  title: string;
}

interface Detail extends Workspace {
  createdAt: string;
  updatedAt: string;
  sessionIds: string[];
}

interface Report {
  profile: string | null;
  endpoint: string | null;
  checks: string[];
  restored: boolean;
  testWorkspaceId?: string;
  completedAt?: string;
}

interface Execution {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  forced: boolean;
}

const report: Report = { profile: null, endpoint: null, checks: [], restored: false };
let baseline: Workspace[] = [];
let fixture: string | undefined;
let fixtureRealpath: string | undefined;
let ownedId: string | undefined;
let removed = false;
let uncertainMutation = false;

async function cli(command: string[], { expectedExit = 0, mutation = false }: { expectedExit?: number; mutation?: boolean } = {}): Promise<any> {
  const args = ['--json', '--timeout', '5000', ...command];
  const execution = await new Promise<Execution>((resolveExecution, reject) => {
    const child = spawn(binary, args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let forced = false;
    const timeout = setTimeout(() => {
      forced = true;
      child.kill();
    }, 8000);
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr!.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      resolveExecution({ stdout, stderr, code, signal, forced });
    });
  }).catch((error) => {
    if (mutation) uncertainMutation = true;
    throw error;
  });
  if (mutation && (execution.forced || execution.signal || [3, 4, 5].includes(execution.code ?? 0))) {
    uncertainMutation = true;
  }
  assert.equal(execution.code, expectedExit, `CLI ${command[0]} exited ${execution.code}: ${execution.stderr}`);
  if (expectedExit !== 0) {
    assert.equal(execution.stdout, '', 'Errors must not be written to stdout');
    assert.ok(execution.stderr.trim(), 'Errors must explain failure on stderr');
    return execution;
  }
  try {
    return JSON.parse(execution.stdout);
  } catch (error) {
    if (mutation) uncertainMutation = true;
    throw new Error(`CLI ${command[0]} returned malformed JSON; do not replay the request`, { cause: error });
  }
}

function check(name: string): void {
  report.checks.push(name);
  console.log(`OK ${name}`);
}

async function verifyRestored(): Promise<void> {
  const restored = await cli(['list']);
  assert.deepEqual(restored, baseline, 'Existing workspace records/order must be restored exactly');
  report.restored = true;
}

async function removeFixtureDirectory(): Promise<void> {
  if (!fixture || !removed || uncertainMutation) return;
  // Verify both the lexical target and the unchanged physical directory before
  // deleting test-only files. Never delete a computed or redirected user path.
  const absoluteTarget = resolve(fixture);
  assert.ok(absoluteTarget.startsWith(`${resolve(scratchRoot)}${sep}`));
  assert.equal(absoluteTarget, fixture);
  assert.equal(await realpath(absoluteTarget), fixtureRealpath);
  assert.ok((await stat(absoluteTarget)).isDirectory());
  console.log(`Remove verified test-only directory: ${absoluteTarget}`);
  await rm(absoluteTarget, { recursive: true, force: false });
}

try {
  assert.ok((await stat(binary)).isFile(), 'Build the native CLI before live verification');
  report.endpoint = await cli(['endpoint']);
  assert.equal(report.endpoint, resolveEndpoint(), 'Go/Node endpoint discovery must match');
  const ping = await cli(['ping']);
  assert.equal(ping.service, 'dsh-workspace');
  assert.equal(ping.protocolVersion, 2);
  report.profile = ping.profile;
  check('native CLI connects to the installed current-profile plugin');
  baseline = await cli(['list']);
  assert.ok(Array.isArray(baseline));
  await mkdir(scratchRoot, { recursive: true });
  fixture = await mkdtemp(join(scratchRoot, 'ipc-live-'));
  fixtureRealpath = await realpath(fixture);
  const title = 'IPC 实机验证 原始标题';
  const added = await cli(['add', fixture, '--title', title], { mutation: true });
  assert.equal(typeof added.id, 'string');
  assert.ok(!baseline.some((workspace) => workspace.id === added.id), 'Test may not own an existing workspace');
  ownedId = added.id;
  report.testWorkspaceId = ownedId;
  assert.deepEqual(added, { id: ownedId, path: fixtureRealpath, title });
  check('add registers via workspaceRegistry and returns its canonical result');

  // Every spelling of the same directory must select the same workspace.
  for (const spelling of [`${fixture}${sep}.`, `${fixture}${sep}missing${sep}..`, `${fixture}${sep}`]) {
    assert.deepEqual(await cli(['add', spelling, '--title', '不会覆盖'], { mutation: true }), added, `add ${spelling}`);
    assert.deepEqual(await cli(['resolve', spelling]), added, `resolve ${spelling}`);
    assert.deepEqual(await cli(['get', spelling]), {
      ...added, createdAt: (await cli(['get', spelling])).createdAt,
      updatedAt: (await cli(['get', spelling])).updatedAt, sessionIds: [],
    }, `get ${spelling}`);
  }
  check('repeated add, resolve and get accept every spelling of one directory');

  // A relative path is resolved against the CLI's own working directory, which
  // here is the repository root; a workspace elsewhere must not be selected by
  // ".". This also proves the resolution is not the Host's cwd.
  await cli(['get', '.'], { expectedExit: 1 });
  const detail = await cli(['get', '--id', ownedId!]);
  assert.equal(detail.path, fixtureRealpath);
  assert.equal(typeof detail.createdAt, 'string');
  assert.equal(typeof detail.updatedAt, 'string');
  assert.deepEqual(detail.sessionIds, []);
  assert.deepEqual(await cli(['status', ownedId!]), { id: ownedId, status: 'ok' });
  assert.deepEqual(await cli(['status', fixture]), { id: ownedId, status: 'ok' });
  check('get/status accept a path or --id and use the same live registry');

  const renamed = await cli(['rename', fixture, 'IPC 验证新标题'], { mutation: true });
  assert.equal(renamed.title, 'IPC 验证新标题');
  const beforeNoop = await cli(['get', ownedId!]);
  await cli(['rename', '--id', ownedId!, 'IPC 验证新标题'], { mutation: true });
  assert.equal((await cli(['get', ownedId!])).updatedAt, beforeNoop.updatedAt);
  check('rename works by path or id and identical rename is a no-op');
  if (baseline.length) {
    const order = await cli(['move', fixture, '--before', baseline[0]!.path], { mutation: true });
    assert.equal(order.order[0], ownedId);
    const byId = await cli(['move', '--id', ownedId!, '--before-id', baseline[0]!.id], { mutation: true });
    assert.equal(byId.order[0], ownedId);
  }
  const appended = await cli(['move', fixture], { mutation: true });
  assert.equal(appended.order.at(-1), ownedId);
  assert.deepEqual(appended.order.filter((id: string) => id !== ownedId), baseline.map((workspace) => workspace.id));
  check('move changes only the test workspace position');

  // Errors must stay errors: a relative path is resolved by the CLI, so a
  // missing directory reaches the registry and is rejected there.
  await cli(['add', 'relative/业务路径'], { expectedExit: 1 });
  const regularFile = join(fixture, 'not-a-directory.txt');
  await writeFile(regularFile, 'test-only file\n', 'utf8');
  await cli(['add', regularFile], { expectedExit: 1 });
  await cli(['get', `unknown-${randomUUID()}`], { expectedExit: 1 });
  await cli(['get', join(fixture, 'unregistered')], { expectedExit: 1 });
  check('missing directories/files/unknown targets fail remotely with exit 1');

  assert.deepEqual(await cli(['remove', fixture], { mutation: true }), { id: ownedId, deleted: true });
  removed = true;
  assert.deepEqual(await cli(['remove', fixture], { mutation: true }), { id: null, deleted: false });
  assert.deepEqual(await cli(['remove', '--id', ownedId!], { mutation: true }), { id: null, deleted: false });
  assert.equal(await cli(['resolve', fixture]), null);
  assert.equal(await (stat(regularFile)).then((value) => value.isFile()), true);
  check('remove is idempotent by path and id and retains files/directory');
  await verifyRestored();
  check('original workspace records and order restored exactly');
  await removeFixtureDirectory();
  report.completedAt = new Date().toISOString();
  await mkdir(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'dist', 'live-verification.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error((error as Error).stack ?? String(error));
  // A known successful test registration may be cleaned up once, but uncertain
  // writes are never reconnected/replayed, not even to hide a failed test.
  if (ownedId && !removed && !uncertainMutation) {
    try {
      await cli(['remove', '--id', ownedId], { mutation: true });
      removed = true;
      await verifyRestored();
      await removeFixtureDirectory();
    } catch (cleanupError) {
      console.error(`Test cleanup failed; inspect workspace ${ownedId}: ${(cleanupError as Error).message}`);
    }
  }
  if (uncertainMutation) {
    console.error(`No mutation retried. Inspect test workspace id=${ownedId ?? 'unknown'}, path=${fixture ?? 'not created'} with list/resolve before any manual cleanup.`);
  }
  process.exitCode = 1;
}
