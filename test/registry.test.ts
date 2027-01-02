import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adaptRegistry, type HostWorkspace } from '../src/registry.js';
import { prepareOperation } from '../src/rpc.js';

test('environment-backed Host workspaces retain the protocol v2 directory and mutations', async () => {
  let directory = tmpdir();
  const workspace: HostWorkspace = {
    id: 'workspace', defaultEnvironmentId: 'environment', title: 'Project',
    createdAt: 'created', updatedAt: 'updated', sessionIds: ['session'],
    setTitle(title) { this.title = title; },
  };
  const registry = adaptRegistry({
    create: () => workspace, list: () => [workspace], get: () => workspace,
    delete: () => true, insertBefore: () => ['workspace'],
    environments: { mainDirectory(id) {
      assert.equal(id, 'environment');
      return directory;
    } },
  });
  const add = prepareOperation(registry, {
    jsonrpc: '2.0', id: 1, method: 'workspace.add', params: { path: directory },
    hasParams: true, notification: false,
  });
  assert.deepEqual(await add(), { id: 'workspace', path: directory, title: 'Project' });
  const adapted = registry.get('workspace')!;
  await adapted.setTitle('Renamed');
  assert.equal(workspace.title, 'Renamed');
  assert.deepEqual(adapted.sessionIds, ['session']);
  assert.equal(await adapted.status(), 'ok');
  directory = join(tmpdir(), `dsh-missing-${process.pid}-${Date.now()}`);
  assert.equal(adapted.path, directory);
  assert.equal(await adapted.status(), 'missing-dir');
  assert.equal((await registry.list())[0].path, directory);
});

test('legacy workspace paths and status methods remain supported', async () => {
  const workspace: HostWorkspace = {
    id: 'legacy', path: tmpdir(), title: 'Legacy',
    setTitle(title) { this.title = title; },
    status: () => 'missing-dir',
  };
  const registry = adaptRegistry({
    create: () => workspace, list: () => [workspace], get: () => workspace,
    resolveByPath: () => workspace, delete: () => true, insertBefore: () => [],
  });
  assert.equal((await registry.create(tmpdir())).path, tmpdir());
  assert.equal((await registry.resolveByPath!(tmpdir()))!.path, tmpdir());
  assert.equal(await registry.get('legacy')!.status(), 'missing-dir');
});
