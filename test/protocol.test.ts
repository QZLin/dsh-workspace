import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import {
  FakeRegistry, TEST_ROOT, TEST_TIMEOUT, assertError, assertResult, basic,
  deferred, fixture, request,
} from './support/fixtures.js';

const options = { timeout: TEST_TIMEOUT };
const ping = (profile: string | null = null) => ({ service: 'dsh-workspace', protocolVersion: 2, profile });
const project = (name: string) => path.join(TEST_ROOT, name);

test('Workspaces are addressed by path by default and by id on request', options, async (t) => {
  const canonical = project('canonical-project');
  const alias = project('alias-project');
  const registry = new FakeRegistry({ aliases: { [alias]: canonical } });
  const fx = await fixture(t, { registry, profile: 'isolated-test-profile' });
  const peer = await fx.connect();

  assertResult(await peer.call('workspace.ping', {}, 'ping'), 'ping', ping('isolated-test-profile'));
  assertResult(await peer.call('workspace.list', {}, 'empty'), 'empty', []);

  const added = await peer.call('workspace.add', { path: alias, title: 'First title' }, 'add');
  const first = registry.records.get(added.result.id)!;
  assertResult(added, 'add', basic(first));
  assert.equal(first.path, canonical);
  assert.deepEqual(registry.callsFor('create')[0].args, [alias, 'First title']);

  // Repeated add by a different spelling of the same directory reuses the record
  // instead of creating a second one, and never retitles it.
  assertResult(await peer.call('workspace.add', { path: canonical, title: 'Do not retitle' }, 'again'), 'again', basic(first));
  assert.equal(first.title, 'First title');
  assert.equal(registry.records.size, 1);
  assert.equal(registry.callsFor('setTitle').length, 0);

  assertResult(await peer.call('workspace.get', { path: alias }, 'get-by-path'), 'get-by-path', {
    ...basic(first), createdAt: first.createdAt, updatedAt: first.updatedAt,
    sessionIds: [...first.sessionIds],
  });
  assertResult(await peer.call('workspace.get', { id: first.id }, 'get-by-id'), 'get-by-id', {
    ...basic(first), createdAt: first.createdAt, updatedAt: first.updatedAt,
    sessionIds: [...first.sessionIds],
  });
  assertResult(await peer.call('workspace.list', {}, 'list'), 'list', [basic(first)]);
  assertResult(await peer.call('workspace.resolve', { path: alias }, 'resolve'), 'resolve', basic(first));
  assertResult(await peer.call('workspace.resolve', { path: project('unowned') }, 'unowned'), 'unowned', null);
  assertResult(await peer.call('workspace.status', { path: alias }, 'status-ok'), 'status-ok', { id: first.id, status: 'ok' });

  assertResult(await peer.call('workspace.rename', { id: first.id, title: 'First title' }, 'same-title'), 'same-title', basic(first));
  assert.equal(registry.callsFor('setTitle').length, 0, 'identical rename must not write');
  assertResult(await peer.call('workspace.rename', { path: alias, title: 'Renamed 😀' }, 'rename'), 'rename', basic(first));
  assert.equal(first.title, 'Renamed 😀');
  assert.deepEqual(registry.callsFor('setTitle').map((call) => call.args), [[first.id, 'Renamed 😀']]);

  const secondResponse = await peer.call('workspace.add', { path: project('second') }, 'second');
  const second = registry.records.get(secondResponse.result.id)!;
  assertResult(secondResponse, 'second', basic(second));
  assert.deepEqual(registry.callsFor('create').at(-1)!.args, [project('second'), undefined]);
  assertResult(await peer.call('workspace.move', { path: project('second'), beforePath: alias }, 'move'), 'move', {
    order: [second.id, first.id],
  });
  assertResult(await peer.call('workspace.move', { id: second.id, beforeId: second.id }, 'self'), 'self', {
    order: [second.id, first.id],
  });
  assertResult(await peer.call('workspace.move', { id: first.id }, 'append'), 'append', {
    order: [second.id, first.id],
  });

  assertResult(await peer.call('workspace.remove', { path: alias }, 'remove-by-path'), 'remove-by-path', { id: first.id, deleted: true });
  assertResult(await peer.call('workspace.remove', { path: alias }, 'remove-again'), 'remove-again', { id: null, deleted: false });
  assertResult(await peer.call('workspace.remove', { id: 'never-registered' }, 'unknown-remove'), 'unknown-remove', {
    id: null, deleted: false,
  });
  assertResult(await peer.call('workspace.list', {}, 'remaining'), 'remaining', [basic(second)]);
});

test('Path lookup tolerates every spelling of one directory', options, async (t) => {
  const directory = await fs.mkdtemp(path.join(TEST_ROOT, '.ipc-spell-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const physical = await fs.realpath(directory);
  const link = path.join(TEST_ROOT, '.ipc-spell-link');
  await fs.rm(link, { force: true });
  await fs.symlink(physical, link, 'dir');
  t.after(() => fs.rm(link, { force: true }));

  const registry = new FakeRegistry();
  const fx = await fixture(t, { registry });
  const peer = await fx.connect();

  const added = await peer.call('workspace.add', { path: physical, title: 'Spelled' }, 'add');
  const id = added.result.id;
  const spellings = [
    physical,
    `${physical}${path.sep}`,
    `${physical}${path.sep}.`,
    `${physical}${path.sep}missing${path.sep}..`,
    physical.replaceAll(path.sep, path.sep === '/' ? '//' : '\\\\'),
    link,
    `${link}${path.sep}`,
  ];
  if (process.platform === 'win32') spellings.push(physical.toUpperCase(), `\\\\?\\${physical}`);
  for (const spelling of spellings) {
    assertResult(await peer.call('workspace.resolve', { path: spelling }, `resolve:${spelling}`), `resolve:${spelling}`, basic(registry.records.get(id)!));
    assertResult(await peer.call('workspace.get', { path: spelling }, `get:${spelling}`), `get:${spelling}`, {
      ...basic(registry.records.get(id)!),
      createdAt: registry.records.get(id)!.createdAt,
      updatedAt: registry.records.get(id)!.updatedAt,
      sessionIds: [...registry.records.get(id)!.sessionIds],
    });
  }
  // A different directory that shares a prefix must never match.
  assertResult(await peer.call('workspace.resolve', { path: `${physical}-sibling` }, 'sibling'), 'sibling', null);
  // Adding through the symlink must reuse the same identity.
  assertResult(await peer.call('workspace.add', { path: link, title: 'Ignored' }, 'add-link'), 'add-link', basic(registry.records.get(id)!));
  assert.equal(registry.records.size, 1);
  assert.equal(registry.callsFor('create').length, 1);
});

test('Windows 8.3 short names select the same workspace as the long spelling', { ...options, skip: process.platform === 'win32' ? false : 'Windows short names' }, async (t) => {
  const longName = 'a very long directory name for short-name resolution';
  const directory = path.join(TEST_ROOT, longName);
  await fs.mkdir(directory, { recursive: true });
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  // cmd's own quoting mangles a path passed inline, so ask a tiny batch file,
  // which also keeps the probe free of shell interpolation of the path.
  const probe = path.join(TEST_ROOT, '.ipc-shortname.bat');
  await fs.writeFile(probe, '@echo off\r\nfor %%I in ("%~1") do @echo %%~sI\r\n');
  t.after(() => fs.rm(probe, { force: true }));
  const shortName = execFileSync('cmd.exe', ['/c', probe, directory], { encoding: 'utf8' }).trim();
  if (!shortName || shortName === directory || !shortName.includes('~')) {
    t.skip('8.3 short names are disabled on this volume');
    return;
  }
  const registry = new FakeRegistry();
  const peer = await (await fixture(t, { registry })).connect();
  const added = await peer.call('workspace.add', { path: directory, title: 'Long' }, 'add-long');
  assertResult(await peer.call('workspace.resolve', { path: shortName }, 'resolve-short'), 'resolve-short', basic(registry.records.get(added.result.id)!));
  assertResult(await peer.call('workspace.get', { path: shortName }, 'get-short'), 'get-short', {
    ...basic(registry.records.get(added.result.id)!),
    createdAt: registry.records.get(added.result.id)!.createdAt,
    updatedAt: registry.records.get(added.result.id)!.updatedAt,
    sessionIds: [...registry.records.get(added.result.id)!.sessionIds],
  });
  assertResult(await peer.call('workspace.add', { path: shortName, title: 'Ignored' }, 'add-short'), 'add-short', basic(registry.records.get(added.result.id)!));
  assert.equal(registry.records.size, 1);
});

test('Relative paths are rejected: only the caller knows its own working directory', options, async (t) => {
  const registry = new FakeRegistry();
  const peer = await (await fixture(t, { registry })).connect();
  for (const rawPath of ['.', './relative', '../parent', 'dir/../x', '~', '~/project']) {
    assertError(await peer.call('workspace.add', { path: rawPath }, `add:${rawPath}`), -32602, `add:${rawPath}`);
    assertError(await peer.call('workspace.resolve', { path: rawPath }, `resolve:${rawPath}`), -32602, `resolve:${rawPath}`);
    assertError(await peer.call('workspace.get', { path: rawPath }, `get:${rawPath}`), -32602, `get:${rawPath}`);
  }
  assertError(await peer.call('workspace.add', { path: '' }, 'blank'), -32602, 'blank');
  assert.equal(registry.calls.length, 0, 'nothing invalid may reach the registry');
});

test('Absolute paths are cleaned lexically but life, case and identity stay with the registry', options, async (t) => {
  const registry = new FakeRegistry({ hooks: {
    create(path_: string) { throw new Error(`deliberate domain rejection of ${path_}`); },
  } });
  const peer = await (await fixture(t, { registry })).connect();
  // The server cleans dot segments and duplicate separators, then forwards the
  // result; it must not stat the directory or expand a leading tilde.
  assertError(await peer.call('workspace.add', { path: path.join(TEST_ROOT, 'a', '..', 'b') }, 'cleaned'), -32001, 'cleaned');
  assert.deepEqual(registry.callsFor('create').at(-1)!.args, [project('b'), undefined]);
  assertError(await peer.call('workspace.add', { path: '~' }, 'tilde'), -32602, 'tilde');
  assert.equal(registry.callsFor('create').length, 1);
});

test('Workspace status reflects missing-dir without fabricated successful data', options, async (t) => {
  const registry = new FakeRegistry({ workspaces: [{ id: 'missing', status: 'missing-dir' }] });
  const peer = await (await fixture(t, { registry })).connect();
  assertResult(await peer.call('workspace.status', { id: 'missing' }, 0), 0, { id: 'missing', status: 'missing-dir' });
});

test('A workspace whose directory was deleted is still reachable by path', options, async (t) => {
  // The real registry resolves by realpath, which rejects once the directory is
  // gone; status must still report missing-dir and remove must still unregister.
  const directory = await fs.mkdtemp(path.join(TEST_ROOT, '.ipc-deleted-'));
  const physical = await fs.realpath(directory);
  const registry = new FakeRegistry({ hooks: {
    resolveByPath() { throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${physical}'`), { code: 'ENOENT' }); },
  } });
  const peer = await (await fixture(t, { registry })).connect();
  const added = await peer.call('workspace.add', { path: physical, title: 'Gone' }, 'add');
  await fs.rm(directory, { recursive: true, force: true });
  registry.hooks.status = () => 'missing-dir';
  assertResult(await peer.call('workspace.status', { path: physical }, 'status'), 'status', { id: added.result.id, status: 'missing-dir' });
  assertResult(await peer.call('workspace.remove', { path: physical }, 'remove'), 'remove', { id: added.result.id, deleted: true });
  assert.equal(registry.records.size, 0);
});

test('String, finite numeric, fractional and null response IDs preserve exact values', options, async (t) => {
  const peer = await (await fixture(t, { profile: null })).connect();
  for (const id of [0, -7, 1.25, null, '', 'unicode-雪😀', 'constructor']) {
    assertResult(await peer.call('workspace.ping', {}, id), id, ping());
  }
});

test('Fragmented UTF-8 requests, CRLF, and multiple frames work on an actual local transport', options, async (t) => {
  const fx = await fixture(t, { profile: null });
  const peer = await fx.connect();
  const rawPath = project('雪😀project');
  const title = 'café 中文 🌟 title';
  const frame = Buffer.from(JSON.stringify(request('workspace.add', { path: rawPath, title }, 'fragmented')));
  const emojiOffset = frame.indexOf(Buffer.from('😀'));
  assert.notEqual(emojiOffset, -1);
  const split = emojiOffset + 1;

  // A completed preceding ping acknowledges the write containing the partial UTF-8 frame.
  await peer.write(Buffer.concat([
    Buffer.from(JSON.stringify(request('workspace.ping', {}, 'before')) + '\r\n'),
    frame.subarray(0, split),
  ]));
  assertResult(await peer.next(), 'before', ping());
  await peer.write(frame.subarray(split, split + 1));
  await peer.write(frame.subarray(split + 1, split + 2));
  await peer.write(Buffer.concat([
    frame.subarray(split + 2), Buffer.from('\r\n'),
    Buffer.from(JSON.stringify(request('workspace.list', {}, 'after')) + '\n'),
    Buffer.from(JSON.stringify(request('workspace.ping', {}, 'last')) + '\r\n'),
  ]));
  const added = await peer.next();
  const workspace = registryWorkspace(fx.registry, rawPath);
  assertResult(added, 'fragmented', { id: workspace.id, path: rawPath, title });
  assertResult(await peer.next(), 'after', [basic(workspace)]);
  assertResult(await peer.next(), 'last', ping());
  assert.deepEqual(fx.registry.callsFor('create')[0].args, [rawPath, title]);
});

function registryWorkspace(registry: FakeRegistry, rawPath: string) {
  const workspace = [...registry.records.values()].find((entry) => entry.path === rawPath);
  assert.ok(workspace, 'registry received the add operation');
  return workspace!;
}

test('Malformed JSON, invalid UTF-8, nonobjects and batches return errors without poisoning the peer', options, async (t) => {
  const fx = await fixture(t, { profile: null });
  const peer = await fx.connect();
  for (const line of ['{', '{"jsonrpc":', '', '   ', '{"trailing":true,}']) {
    await peer.write(Buffer.from(line + '\n'));
    assertError(await peer.next(), -32700, null);
  }
  await peer.write(Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a]));
  assertError(await peer.next(), -32700, null);
  for (const value of [null, false, 42, 'not an object', [], [request('workspace.ping', {}, 'batch')]]) {
    await peer.send(value);
    assertError(await peer.next(), -32600, null);
  }
  assert.equal(fx.registry.calls.length, 0, 'invalid input must not reach the registry');
  assertResult(await peer.call('workspace.ping', {}, 'recovered'), 'recovered', ping());
});

test('Invalid JSON-RPC envelope and ID types are rejected with a detectable valid ID or null', options, async (t) => {
  const fx = await fixture(t, { profile: null });
  const peer = await fx.connect();
  const invalidEnvelopes = [
    { id: 'missing-version', method: 'workspace.ping', params: {} },
    { jsonrpc: '1.0', id: 'old-version', method: 'workspace.ping', params: {} },
    { jsonrpc: 2, id: 'numeric-version', method: 'workspace.ping', params: {} },
    { jsonrpc: '2.0', id: 'missing-method', params: {} },
    { jsonrpc: '2.0', id: 'numeric-method', method: 1, params: {} },
    { jsonrpc: '2.0', id: 'null-method', method: null, params: {} },
  ];
  for (const value of invalidEnvelopes) {
    await peer.send(value);
    assertError(await peer.next(), -32600, (value as { id?: unknown }).id);
  }
  for (const id of [true, false, {}, [], ['id']]) {
    await peer.send(request('workspace.ping', {}, id));
    assertError(await peer.next(), -32600, null);
  }
  await peer.write(Buffer.from('{"jsonrpc":"2.0","id":1e999,"method":"workspace.ping","params":{}}\n'));
  assertError(await peer.next(), -32600, null);
  await peer.send({ jsonrpc: '2.0', params: {} });
  assertError(await peer.next(), -32600, null);
  assert.equal(fx.registry.calls.length, 0);
});

test('Unknown and prototype-like method names produce method-not-found without service access', options, async (t) => {
  const fx = await fixture(t);
  const peer = await fx.connect();
  for (const method of ['workspace.unknown', 'workspace.archiveSession', 'list', '__proto__', 'constructor', 'toString']) {
    assertError(await peer.call(method, {}, `unknown:${method}`), -32601, `unknown:${method}`);
  }
  assert.equal(fx.registry.calls.length, 0);
});

test('Every workspace method rejects missing, extra and incorrectly typed params before business calls', options, async (t) => {
  const fx = await fixture(t);
  const peer = await fx.connect();
  const cases: [string, unknown][] = [
    ['workspace.add', {}], ['workspace.add', { path: 1 }],
    ['workspace.add', { path: '/p', title: null }], ['workspace.add', { path: '/p', extra: true }],
    ['workspace.list', { extra: true }],
    ['workspace.get', {}], ['workspace.get', { id: 1 }], ['workspace.get', { id: 'w', extra: true }],
    ['workspace.get', { path: '/p', id: 'w' }], ['workspace.get', { path: '/p', extra: true }],
    ['workspace.rename', { id: 'w' }], ['workspace.rename', { title: 't' }],
    ['workspace.rename', { id: 'w', title: false }], ['workspace.rename', { id: 'w', title: 't', extra: true }],
    ['workspace.rename', { path: '/p', id: 'w', title: 't' }], ['workspace.rename', { path: '/p' }],
    ['workspace.remove', {}], ['workspace.remove', { id: [] }], ['workspace.remove', { id: 'w', path: '/p' }],
    ['workspace.move', {}], ['workspace.move', { id: 'w', beforeId: null }],
    ['workspace.move', { id: 'w', beforeId: 1 }], ['workspace.move', { id: 'w', extra: true }],
    ['workspace.move', { path: '/p', beforeId: 'w', beforePath: '/q' }], ['workspace.move', { path: '/p', beforePath: 1 }],
    ['workspace.resolve', {}], ['workspace.resolve', { path: {} }], ['workspace.resolve', { path: '/p', id: 'w' }],
    ['workspace.status', {}], ['workspace.status', { id: null }], ['workspace.status', { id: 'w', extra: true }],
    ['workspace.status', { path: '/p', id: 'w' }],
    ['workspace.ping', { extra: true }],
  ];
  for (const [index, [method, params]] of cases.entries()) {
    assertError(await peer.call(method, params, `params-${index}`), -32602, `params-${index}`);
  }
  for (const params of [null, [], 'params', false, 0]) {
    assertError(await peer.call('workspace.ping', params, `type-${JSON.stringify(params)}`), -32602, `type-${JSON.stringify(params)}`);
  }
  assert.equal(fx.registry.calls.length, 0);
});

test('Empty blank ids are rejected without touching the registry', options, async (t) => {
  const registry = new FakeRegistry({ workspaces: [{ id: '' }] });
  const peer = await (await fixture(t, { registry })).connect();
  for (const [method, params] of [
    ['workspace.get', { id: '' }], ['workspace.remove', { id: '' }],
    ['workspace.status', { id: '' }], ['workspace.rename', { id: '', title: 't' }],
    ['workspace.move', { id: '', beforeId: '' }],
  ] as [string, unknown][]) {
    assertError(await peer.call(method, params, method), -32602, method);
  }
  assert.equal(registry.calls.length, 0);
});

test('Absent params mean an empty object, not absent required workspace fields', options, async (t) => {
  const fx = await fixture(t, { profile: null });
  const peer = await fx.connect();
  await peer.send({ jsonrpc: '2.0', id: 'ping', method: 'workspace.ping' });
  assertResult(await peer.next(), 'ping', ping());
  await peer.send({ jsonrpc: '2.0', id: 'list', method: 'workspace.list' });
  assertResult(await peer.next(), 'list', []);
  await peer.send({ jsonrpc: '2.0', id: 'add', method: 'workspace.add' });
  assertError(await peer.next(), -32602, 'add');
});

test('Unknown workspace ids and paths return -32004 with the searched target', options, async (t) => {
  const registry = new FakeRegistry({ workspaces: [{ id: 'known' }] });
  const peer = await (await fixture(t, { registry })).connect();
  const unknownPath = project('not-registered');
  for (const [method, params] of [
    ['workspace.get', { id: 'unknown' }],
    ['workspace.rename', { id: 'unknown', title: 'New' }],
    ['workspace.status', { id: 'unknown' }],
    ['workspace.move', { id: 'unknown' }],
    ['workspace.move', { id: 'known', beforeId: 'unknown' }],
    ['workspace.get', { path: unknownPath }],
    ['workspace.status', { path: unknownPath }],
    ['workspace.move', { path: unknownPath }],
    ['workspace.move', { id: 'known', beforePath: unknownPath }],
  ] as [string, unknown][]) {
    const response = await peer.call(method, params, method);
    assertError(response, -32004, method);
    const target = (params as { path?: string }).path;
    if (target !== undefined) assert.equal(response.error.data.path, target);
  }
  assert.equal(registry.callsFor('setTitle').length, 0);
  assert.equal(registry.callsFor('status').length, 0);
});

test('A registry storage fault during path resolution is reported, not mistaken for an unowned path', options, async (t) => {
  const registry = new FakeRegistry({ hooks: {
    resolveByPath() { throw Object.assign(new Error('storage is unreadable'), { code: 'EIO' }); },
  } });
  const peer = await (await fixture(t, { registry })).connect();
  assertError(await peer.call('workspace.resolve', { path: project('anything') }, 'resolve'), -32001, 'resolve');
  assertError(await peer.call('workspace.get', { path: project('anything') }, 'get'), -32001, 'get');
  // add must not create a second record when the existing set cannot be read.
  assertError(await peer.call('workspace.add', { path: project('anything') }, 'add'), -32001, 'add');
  assert.deepEqual(registry.callsFor('create'), []);
});

test('All registry domain failures map to -32001 without exposing internal state or stacks', options, async (t) => {
  const registry = new FakeRegistry({ workspaces: [{ id: 'known' }] });
  const fx = await fixture(t, { registry, profile: null });
  const peer = await fx.connect();
  const failure = Object.assign(new Error('Deliberate domain failure'), { code: 'EACCES', privateSecret: 'hidden' });
  const cases: [keyof typeof registry.hooks, string, unknown][] = [
    ['create', 'workspace.add', { path: project('project') }],
    ['list', 'workspace.list', {}],
    ['get', 'workspace.get', { id: 'known' }],
    ['setTitle', 'workspace.rename', { id: 'known', title: 'Changed' }],
    ['delete', 'workspace.remove', { path: project('known') }],
    ['insertBefore', 'workspace.move', { id: 'known' }],

    ['status', 'workspace.status', { id: 'known' }],
  ];
  for (const [hook, method, params] of cases) {
    registry.hooks[hook] = () => { throw failure; };
    const response = await peer.call(method, params, `failure:${hook}`);
    assertError(response, -32001, `failure:${hook}`);
    const encoded = JSON.stringify(response);
    assert.equal(encoded.includes('privateSecret'), false);
    assert.equal(encoded.includes('internalSecret'), false);
    assert.equal(encoded.includes('hidden'), false);
    assert.equal(encoded.includes('at TestContext'), false);
    delete registry.hooks[hook];
  }
  assertResult(await peer.call('workspace.ping', {}, 'alive'), 'alive', ping());
});

test('Valid notifications execute once and never produce success, method, params or domain error responses', options, async (t) => {
  const registry = new FakeRegistry();
  const fx = await fixture(t, { registry, profile: null });
  const peer = await fx.connect();
  const rawPath = project('notification-project');
  await peer.send({ jsonrpc: '2.0', method: 'workspace.add', params: { path: rawPath, title: 'Notified' } });
  await peer.send({ jsonrpc: '2.0', method: 'workspace.unknown', params: {} });
  await peer.send({ jsonrpc: '2.0', method: 'workspace.add', params: {} });
  await peer.send({ jsonrpc: '2.0', method: 'workspace.get', params: { id: 'unknown' } });
  registry.hooks.delete = () => { throw new Error('Notification domain failure'); };
  await peer.send({ jsonrpc: '2.0', method: 'workspace.remove', params: { path: rawPath } });
  assertResult(await peer.call('workspace.ping', {}, 'notification-barrier'), 'notification-barrier', ping());
  assert.equal(registry.callsFor('delete').length, 1);
  assert.equal(registry.callsFor('create').length, 1);
  assert.equal(registry.records.size, 1);
  assert.equal(peer.frames.length, 0);
  assertResult(await peer.call('workspace.list', {}, 'second-barrier'), 'second-barrier', [basic(registryWorkspace(registry, rawPath))]);
});

test('Accepted mutations are not replayed when their peer disconnects before completion', options, async (t) => {
  const entered = deferred<void>();
  const complete = deferred<void>();
  t.after(() => complete.resolve());
  const registry = new FakeRegistry({ hooks: {
    async create(rawPath, title, self) {
      entered.resolve();
      await complete.promise;
      return self.seed({ id: 'committed-once', path: rawPath, title });
    },
  } });
  const fx = await fixture(t, { registry, profile: null });
  const peer = await fx.connect();
  const rawPath = project('disconnect-project');
  await peer.send(request('workspace.add', { path: rawPath, title: 'Committed' }, 'lost-response'));
  await entered.promise;
  await peer.dispose();
  complete.resolve();
  const fresh = await fx.connect();
  assertResult(await fresh.call('workspace.list', {}, 'fresh-read'), 'fresh-read', [
    { id: 'committed-once', path: rawPath, title: 'Committed' },
  ]);
  assert.equal(registry.callsFor('create').length, 1);
  assertResult(await fresh.call('workspace.ping', {}, 'no-replay'), 'no-replay', ping());
  assert.equal(registry.callsFor('create').length, 1);
});
