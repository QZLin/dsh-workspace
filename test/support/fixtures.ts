import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEndpoint } from '../../src/endpoint.js';
import type { RpcRegistry, RpcWorkspace } from '../../src/rpc.js';
import { createWorkspaceIpcServer, type ServerHandle, type ServerOptions } from '../../src/server.js';

export const TEST_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const TEST_TIMEOUT = 15_000;
export const REQUEST_LIMIT = 64 * 1024;
export const RESPONSE_LIMIT = 8 * 1024 * 1024;

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// Timers are failure deadlines, never a readiness probe or a test synchronization sleep.
export async function deadline<T>(promise: Promise<T>, description: string, milliseconds = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${description}`)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface WorkspaceRecord extends RpcWorkspace {
  /** Present only to prove the server never serializes private registry fields. */
  readonly internalSecret: string;
  readonly id: string;
  path: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  readonly sessionIds: string[];
}

export function basic(workspace: WorkspaceRecord): { id: string; path: string; title: string } {
  return { id: workspace.id, path: workspace.path, title: workspace.title };
}

export interface SeedInput {
  id?: string;
  path?: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  sessionIds?: string[];
  status?: string;
}

export type Hooks = {
  create?: (rawPath: string, title: string | undefined, self: FakeRegistry) => Promise<RpcWorkspace> | RpcWorkspace;
  get?: (id: string, self: FakeRegistry) => RpcWorkspace | null | undefined;
  list?: (self: FakeRegistry) => RpcWorkspace[];
  delete?: (id: string, self: FakeRegistry) => boolean | Promise<boolean>;
  setTitle?: (id: string, title: string, workspace: WorkspaceRecord) => Promise<void> | void;
  status?: (id: string, workspace: WorkspaceRecord) => string | Promise<string>;
  insertBefore?: (id: string, beforeId: string | undefined, self: FakeRegistry) => string[] | Promise<string[]>;
  resolveByPath?: (rawPath: string, self: FakeRegistry) => RpcWorkspace | null | undefined | Promise<RpcWorkspace | null | undefined>;
};

/** An isolated structural double of the inspected public workspaceRegistry contract. */
export class FakeRegistry implements RpcRegistry {
  readonly records = new Map<string, WorkspaceRecord>();
  order: string[] = [];
  readonly calls: { method: string; args: unknown[] }[] = [];
  readonly aliases: Map<string, string>;
  readonly hooks: Hooks;
  sequence = 0;

  constructor({ workspaces = [], aliases = {}, hooks = {} }: { workspaces?: SeedInput[]; aliases?: Record<string, string>; hooks?: Hooks } = {}) {
    this.aliases = new Map(Object.entries(aliases));
    this.hooks = { ...hooks };
    for (const workspace of workspaces) this.seed(workspace);
  }

  seed(input: SeedInput = {}): WorkspaceRecord {
    const registry = this;
    let id = input.id;
    if (id === undefined) {
      do {
        id = `workspace-${++this.sequence}`;
      } while (this.records.has(id));
    }
    const workspace: WorkspaceRecord = {
      id,
      path: input.path ?? path.join(TEST_ROOT, id),
      title: input.title ?? id,
      createdAt: input.createdAt ?? '2026-01-02T03:04:05.000Z',
      updatedAt: input.updatedAt ?? '2026-02-03T04:05:06.000Z',
      sessionIds: [...(input.sessionIds ?? ['session-a', 'session-b'])],
      internalSecret: 'must-not-be-exposed',
      async setTitle(title: string) {
        registry.record('setTitle', [id, title]);
        if (Object.hasOwn(registry.hooks, 'setTitle')) {
          await registry.hooks.setTitle?.(id, title, workspace);
        }
        workspace.title = title;
        workspace.updatedAt = '2026-03-04T05:06:07.000Z';
      },
      async status() {
        registry.record('status', [id]);
        if (Object.hasOwn(registry.hooks, 'status')) {
          return await registry.hooks.status?.(id, workspace);
        }
        return input.status ?? 'ok';
      },
    };
    this.records.set(id, workspace);
    if (!this.order.includes(id)) this.order.push(id);
    return workspace;
  }

  record(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  callsFor(method: string): { method: string; args: unknown[] }[] {
    return this.calls.filter((call) => call.method === method);
  }

  async create(rawPath: string, title?: string): Promise<RpcWorkspace> {
    this.record('create', [rawPath, title]);
    if (!path.isAbsolute(rawPath)) throw new TypeError(`Workspace path is not fully qualified: '${rawPath}'`);
    if (Object.hasOwn(this.hooks, 'create')) return await this.hooks.create!(rawPath, title, this);
    const canonicalPath = this.aliases.get(rawPath) ?? rawPath;
    const existing = [...this.records.values()].find((entry) => entry.path === canonicalPath);
    if (existing) return existing;
    const workspace = this.seed({ path: canonicalPath, title: title ?? path.basename(rawPath) });
    this.order = [workspace.id, ...this.order.filter((id) => id !== workspace.id)];
    return workspace;
  }

  get(id: string): RpcWorkspace | null | undefined {
    this.record('get', [id]);
    if (Object.hasOwn(this.hooks, 'get')) return this.hooks.get?.(id, this);
    return this.records.get(id);
  }

  list(): RpcWorkspace[] {
    this.record('list', []);
    if (Object.hasOwn(this.hooks, 'list')) return this.hooks.list!(this);
    return this.order.map((id) => this.records.get(id)!);
  }

  async delete(id: string): Promise<boolean> {
    this.record('delete', [id]);
    if (Object.hasOwn(this.hooks, 'delete')) return await this.hooks.delete!(id, this);
    const deleted = this.records.delete(id);
    this.order = this.order.filter((entry) => entry !== id);
    return deleted;
  }

  async insertBefore(id: string, beforeId?: string): Promise<string[]> {
    this.record('insertBefore', [id, beforeId]);
    if (Object.hasOwn(this.hooks, 'insertBefore')) return await this.hooks.insertBefore!(id, beforeId, this);
    if (!this.records.has(id) || (beforeId !== undefined && !this.records.has(beforeId))) {
      const error = new Error('Unknown workspace');
      error.name = 'WorkspaceOrderInvalidError';
      throw error;
    }
    if (id === beforeId) return [...this.order];
    this.order = this.order.filter((entry) => entry !== id);
    const index = beforeId === undefined ? this.order.length : this.order.indexOf(beforeId);
    this.order.splice(index, 0, id);
    return [...this.order];
  }

  async resolveByPath(rawPath: string): Promise<RpcWorkspace | null | undefined> {
    this.record('resolveByPath', [rawPath]);
    if (Object.hasOwn(this.hooks, 'resolveByPath')) return await this.hooks.resolveByPath!(rawPath, this);
    const canonicalPath = this.aliases.get(rawPath) ?? rawPath;
    return [...this.records.values()].find((entry) => entry.path === canonicalPath);
  }
}

export interface RpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method: string;
  params?: unknown;
}

export function request(method: string, params: unknown = {}, id: unknown = 1): RpcRequest {
  return { jsonrpc: '2.0', id, method, params };
}

export function assertResult(response: any, id: unknown, result: unknown): void {
  assert.deepEqual(response, { jsonrpc: '2.0', id, result });
}

export function assertError(response: any, code: number, id?: unknown): void {
  assert.equal(response?.jsonrpc, '2.0');
  assert.equal(response?.error?.code, code);
  assert.equal(typeof response.error.message, 'string');
  assert.notEqual(response.error.message.length, 0);
  assert.equal(Object.hasOwn(response, 'result'), false);
  if (arguments.length >= 3) assert.deepEqual(response.id, id);
  assert.equal(Object.hasOwn(response, 'id'), true);
}

type Outcome = { kind: 'frame'; value: any; bytes: number } | { kind: 'closed'; error?: Error };

export class JsonPeer {
  readonly socket: net.Socket;
  frames: { kind: 'frame'; value: any; bytes: number }[] = [];
  waiters: Deferred<Outcome>[] = [];
  buffer: Buffer = Buffer.alloc(0);
  receivedBytes = 0;
  error: Error | undefined;
  isClosed = false;
  readonly closeSignal = deferred<Outcome>();

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('error', (error) => {
      this.error = error;
    });
    socket.on('data', (chunk) => {
      this.receivedBytes += chunk.length;
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        const newline = this.buffer.indexOf(0x0a);
        if (newline === -1) break;
        const bytes = this.buffer.subarray(0, newline);
        this.buffer = this.buffer.subarray(newline + 1);
        try {
          const text = bytes.toString('utf8').replace(/\r$/, '');
          const frame = { kind: 'frame' as const, value: JSON.parse(text), bytes: bytes.length };
          const waiter = this.waiters.shift();
          if (waiter) waiter.resolve(frame);
          else this.frames.push(frame);
        } catch (error) {
          this.error = new Error('Server emitted a non-JSON NDJSON frame', { cause: error });
          for (const waiter of this.waiters.splice(0)) waiter.reject(this.error);
          socket.destroy();
          return;
        }
      }
    });
    socket.on('close', () => {
      this.isClosed = true;
      const closed: Outcome = { kind: 'closed', error: this.error };
      this.closeSignal.resolve(closed);
      for (const waiter of this.waiters.splice(0)) waiter.resolve(closed);
    });
  }

  static async connect(endpoint: string): Promise<JsonPeer> {
    const socket = net.createConnection(endpoint);
    const peer = new JsonPeer(socket);
    try {
      await deadline(once(socket, 'connect'), 'connect to test IPC endpoint');
      return peer;
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  async write(bytes: Buffer | string): Promise<void> {
    await deadline(new Promise<void>((resolve, reject) => {
      this.socket.write(bytes, (error) => error ? reject(error) : resolve());
    }), 'write IPC request');
  }

  async send(value: unknown, delimiter = '\n'): Promise<void> {
    await this.write(Buffer.from(JSON.stringify(value) + delimiter));
  }

  async nextOutcome(): Promise<Outcome> {
    if (this.frames.length) return this.frames.shift()!;
    if (this.isClosed) return { kind: 'closed', error: this.error };
    const waiter = deferred<Outcome>();
    this.waiters.push(waiter);
    try {
      return await deadline(waiter.promise, 'receive IPC response or connection close');
    } finally {
      const index = this.waiters.indexOf(waiter);
      if (index !== -1) this.waiters.splice(index, 1);
    }
  }

  async next(): Promise<any> {
    const outcome = await this.nextOutcome();
    assert.equal(outcome.kind, 'frame', `Connection closed before response: ${(outcome as { error?: Error }).error?.message ?? ''}`);
    return (outcome as { value: unknown }).value;
  }

  async call(method: string, params: unknown = {}, id: unknown = 1): Promise<any> {
    await this.send(request(method, params, id));
    return this.next();
  }

  async closed(): Promise<Outcome> {
    return deadline(this.closeSignal.promise, 'IPC peer close');
  }

  async dispose(): Promise<void> {
    this.socket.destroy();
    await this.closed();
  }
}

export async function scratchDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(TEST_ROOT, '.ipc-test-'));
  // Every fixture creates and removes files strictly beneath the delegated test/** scope.
  assert.equal(path.dirname(path.resolve(directory)), TEST_ROOT);
  assert.match(path.basename(directory), /^\.ipc-test-/);
  return directory;
}

export async function removeScratchDirectory(directory: string): Promise<void> {
  // Verify the exact absolute target before recursive removal, including on failed tests.
  assert.equal(path.dirname(path.resolve(directory)), TEST_ROOT);
  assert.match(path.basename(directory), /^\.ipc-test-/);
  await fs.rm(directory, { recursive: true, force: true });
}

export function isolatedEndpoint(directory: string): string {
  return resolveEndpoint({
    platform: process.platform,
    env: {},
    dshHome: directory,
    endpoint: process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-workspace-test-${randomUUID()}`
      : path.join(directory, 'workspace.sock'),
  });
}

export interface TestFixture {
  directory: string;
  endpoint: string;
  registry: FakeRegistry;
  handle: ServerHandle;
  connect(): Promise<JsonPeer>;
}

export async function fixture(t: { after(fn: () => Promise<void>): void }, options: Omit<ServerOptions, 'registry' | 'endpoint'> & { registry?: FakeRegistry } = {}): Promise<TestFixture> {
  const directory = await scratchDirectory();
  const endpoint = isolatedEndpoint(directory);
  const registry = options.registry ?? new FakeRegistry();
  const peers = new Set<JsonPeer>();
  let handle: ServerHandle | undefined;
  t.after(async () => {
    try {
      await Promise.all([...peers].map((peer) => peer.dispose()));
      if (handle) await deadline(handle.dispose(), 'dispose IPC server');
    } finally {
      await removeScratchDirectory(directory);
    }
  });
  handle = await createWorkspaceIpcServer({ ...options, registry, endpoint });
  assert.equal(handle.endpoint, endpoint);
  assert.equal(typeof handle.dispose, 'function');
  assert.equal(handle.server.listening, true);
  return {
    directory,
    endpoint,
    registry,
    handle,
    async connect() {
      const peer = await JsonPeer.connect(endpoint);
      peers.add(peer);
      return peer;
    },
  };
}

export async function listen(server: net.Server, endpoint: string): Promise<void> {
  await deadline(new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(endpoint, () => {
      server.off('error', onError);
      resolve();
    });
  }), 'bind raw local test server');
}

export async function closeServer(server: net.Server): Promise<void> {
  if (!server.listening) return;
  await deadline(new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }), 'close raw test server');
}
