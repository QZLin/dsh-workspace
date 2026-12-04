import { findWorkspaceByPath, pathApi, requireAbsolutePath } from './paths.js';

export const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024;
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Bumped whenever the accepted parameters or results change shape. */
export const PROTOCOL_VERSION = 2;

export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  requestId?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export class FrameTooLargeError extends Error {
  constructor(limit: number) {
    super(`JSON-RPC frame exceeds ${limit} bytes`);
    this.name = 'FrameTooLargeError';
  }
}

/** Incremental byte framing: no quadratic concatenation or partial UTF-8 decode. */
export class LineFramer {
  readonly limit: number;
  parts: Buffer[] = [];
  length = 0;

  constructor(limit: number = DEFAULT_MAX_REQUEST_BYTES) {
    this.limit = limit;
  }

  push(chunk: Buffer, onLine: (line: Buffer) => boolean | void): void {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(offset, end);
      const total = this.length + part.length;
      const lastByte = part.length ? part.at(-1) : this.parts.at(-1)?.at(-1);
      // LF and one optional terminal CR are delimiters, not payload bytes.
      if (total > this.limit && !(total === this.limit + 1 && lastByte === 13)) {
        throw new FrameTooLargeError(this.limit);
      }
      if (part.length) {
        this.parts.push(part);
        this.length += part.length;
      }
      if (newline < 0) return;
      let line = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts, this.length);
      this.parts = [];
      this.length = 0;
      if (line.at(-1) === 13) line = line.subarray(0, -1);
      if (onLine(line) === false) return;
      offset = newline + 1;
    }
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value: unknown): boolean => value === null || typeof value === 'string'
  || (typeof value === 'number' && Number.isFinite(value));

export interface ParsedRequest {
  jsonrpc: '2.0';
  id: unknown;
  method: string;
  params?: unknown;
  /** Distinguishes an absent params member from an explicit null. */
  hasParams: boolean;
  notification: boolean;
}

export function parseRequest(line: Buffer): ParsedRequest {
  let request: unknown;
  try {
    request = JSON.parse(decoder.decode(line));
  } catch {
    throw new RpcError(-32700, 'Parse error: expected a UTF-8 JSON object');
  }
  const envelope = isObject(request) ? request : undefined;
  const hasId = envelope !== undefined && Object.hasOwn(envelope, 'id');
  const id = hasId && validId(envelope!.id) ? envelope!.id : null;
  if (!envelope || envelope.jsonrpc !== '2.0' || typeof envelope.method !== 'string'
    || (hasId && !validId(envelope.id))) {
    const error = new RpcError(-32600, 'Invalid Request: JSON-RPC 2.0 object required (no batches)');
    error.requestId = id;
    throw error;
  }
  return {
    jsonrpc: '2.0', id: hasId ? envelope.id : null, method: envelope.method,
    params: envelope.params, hasParams: Object.hasOwn(envelope, 'params'), notification: !hasId,
  };
}

/** Every accepted parameter is a string; shape errors are always -32602. */
function paramsFor(request: ParsedRequest, allowed: readonly string[]): Record<string, string> {
  const params = request.hasParams ? request.params : {};
  if (!isObject(params)) throw new RpcError(-32602, 'Invalid params: expected an object');
  const permitted = new Set(allowed);
  for (const key of Object.keys(params)) {
    if (!permitted.has(key)) throw new RpcError(-32602, `Invalid params: unexpected property '${key}'`);
  }
  const result: Record<string, string> = {};
  for (const key of allowed) {
    const value = params[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new RpcError(-32602, `Invalid params: '${key}' must be a string`);
    result[key] = value;
  }
  return result;
}

function required(params: Record<string, string>, name: string): string {
  const value = params[name];
  if (value === undefined) throw new RpcError(-32602, `Invalid params: '${name}' is required`);
  return value;
}

/**
 * A workspace path arrives already absolute: only the caller knows its own
 * working directory, and the Host process has a different one. Never silently
 * join it here, because that would register or match an unrelated directory.
 */
function absolutePath(value: string, name: string, platform: NodeJS.Platform): string {
  if (value === '') throw new RpcError(-32602, `Invalid params: '${name}' must not be blank`);
  if (!pathApi(platform).isAbsolute(value)) {
    throw new RpcError(-32602, `Invalid params: '${name}' must be an absolute path; resolve it against your own working directory before sending`);
  }
  return requireAbsolutePath(value, platform);
}

export interface Target {
  readonly path?: string;
  readonly id?: string;
}

/** Exactly one of `path` (default) or `id` selects a workspace. */
function targetFor(params: Record<string, string>, platform: NodeJS.Platform): Target {
  const hasPath = params.path !== undefined;
  const hasId = params.id !== undefined;
  if (hasPath === hasId) {
    throw new RpcError(-32602, "Invalid params: supply exactly one of 'path' or 'id'");
  }
  if (hasId) {
    if (params.id === '') throw new RpcError(-32602, "Invalid params: 'id' must not be blank");
    return { id: params.id };
  }
  return { path: absolutePath(required(params, 'path'), 'path', platform) };
}

export interface RpcWorkspace {
  readonly id: string;
  readonly path: string;
  title: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly sessionIds?: string[];
  setTitle(title: string): void | Promise<void>;
  status(): string | Promise<string>;
}

export interface RpcRegistry {
  create(path: string, title?: string): RpcWorkspace | Promise<RpcWorkspace>;
  list(): RpcWorkspace[] | Promise<RpcWorkspace[]>;
  get(id: string): RpcWorkspace | null | undefined;
  delete(id: string): boolean | Promise<boolean>;
  insertBefore(id: string, beforeId?: string): string[] | Promise<string[]>;
  resolveByPath?(path: string): RpcWorkspace | null | undefined | Promise<RpcWorkspace | null | undefined>;
}

export interface WorkspaceProjection {
  id: string;
  path: string;
  title: string;
}

export function workspaceProjection(workspace: RpcWorkspace): WorkspaceProjection {
  return { id: workspace.id, path: workspace.path, title: workspace.title };
}

function unknownTarget(target: Target): RpcError {
  return target.id !== undefined
    ? new RpcError(-32004, `Unknown workspace '${target.id}'`, { id: target.id })
    : new RpcError(-32004, `No workspace owns path '${target.path}'`, { path: target.path });
}

export interface OperationContext {
  profile?: string | null;
  platform?: NodeJS.Platform;
}

/**
 * Validate wire shapes only and prepare an operation on the injected registry.
 * Path selection is resolved here, but directory identity still belongs to the
 * registry: nothing below creates, stats, or rewrites a business directory.
 */
export function prepareOperation(
  registry: RpcRegistry,
  request: ParsedRequest,
  { profile = null, platform = process.platform }: OperationContext = {},
): () => unknown | Promise<unknown> {
  const lookup = (target: Target): Promise<RpcWorkspace | undefined> => target.id !== undefined
    ? Promise.resolve(registry.get(target.id) ?? undefined)
    // Imported lazily at call time through the module graph; the scan tolerates
    // separator, case, trailing and symlink spelling differences in stored paths.
    : findWorkspace(registry, target.path!, platform);

  switch (request.method) {
    case 'workspace.add': {
      const params = paramsFor(request, ['path', 'title']);
      const path = absolutePath(required(params, 'path'), 'path', platform);
      return async () => {
        // A path that already belongs to a workspace must reuse that identity even
        // when it is spelled differently; otherwise create() could accept a second
        // record for the same directory.
        const existing = await findWorkspace(registry, path, platform);
        if (existing) return workspaceProjection(existing);
        return workspaceProjection(await registry.create(path, params.title));
      };
    }
    case 'workspace.list': {
      paramsFor(request, []);
      return async () => (await registry.list()).map(workspaceProjection);
    }
    case 'workspace.get': {
      const target = targetFor(paramsFor(request, ['path', 'id']), platform);
      return async () => {
        const workspace = await lookup(target);
        if (!workspace) throw unknownTarget(target);
        return {
          ...workspaceProjection(workspace),
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
          sessionIds: [...(workspace.sessionIds ?? [])],
        };
      };
    }
    case 'workspace.rename': {
      const params = paramsFor(request, ['path', 'id', 'title']);
      const target = targetFor(params, platform);
      const title = required(params, 'title');
      return async () => {
        const workspace = await lookup(target);
        if (!workspace) throw unknownTarget(target);
        if (workspace.title !== title) await workspace.setTitle(title);
        return workspaceProjection(workspace);
      };
    }
    case 'workspace.remove': {
      const target = targetFor(paramsFor(request, ['path', 'id']), platform);
      return async () => {
        const workspace = await lookup(target);
        // Removing an id that was never registered stays an idempotent no-op;
        // a path that owns nothing is reported as such instead of failing.
        if (!workspace) return { id: null, deleted: false };
        return { id: workspace.id, deleted: await registry.delete(workspace.id) };
      };
    }
    case 'workspace.move': {
      const params = paramsFor(request, ['path', 'id', 'beforePath', 'beforeId']);
      const target = targetFor(params, platform);
      const anchor = anchorFor(params, platform);
      return async () => {
        const workspace = await lookup(target);
        if (!workspace) throw unknownTarget(target);
        let beforeId: string | undefined;
        if (anchor) {
          const before = await lookup(anchor);
          if (!before) throw unknownTarget(anchor);
          beforeId = before.id;
        }
        return { order: [...await registry.insertBefore(workspace.id, beforeId)] };
      };
    }
    case 'workspace.resolve': {
      const params = paramsFor(request, ['path']);
      const path = absolutePath(required(params, 'path'), 'path', platform);
      return async () => {
        const workspace = await findWorkspace(registry, path, platform);
        return workspace ? workspaceProjection(workspace) : null;
      };
    }
    case 'workspace.status': {
      const target = targetFor(paramsFor(request, ['path', 'id']), platform);
      return async () => {
        const workspace = await lookup(target);
        if (!workspace) throw unknownTarget(target);
        return { id: workspace.id, status: await workspace.status() };
      };
    }
    case 'workspace.ping': {
      paramsFor(request, []);
      return () => ({ service: 'dsh-workspace', protocolVersion: PROTOCOL_VERSION, profile });
    }
    default:
      throw new RpcError(-32601, `Method not found: '${request.method}'`);
  }
}

function anchorFor(params: Record<string, string>, platform: NodeJS.Platform): Target | undefined {
  const hasPath = params.beforePath !== undefined;
  const hasId = params.beforeId !== undefined;
  if (hasPath && hasId) {
    throw new RpcError(-32602, "Invalid params: supply at most one of 'beforePath' or 'beforeId'");
  }
  if (hasId) {
    if (params.beforeId === '') throw new RpcError(-32602, "Invalid params: 'beforeId' must not be blank");
    return { id: params.beforeId };
  }
  if (hasPath) return { path: absolutePath(required(params, 'beforePath'), 'beforePath', platform) };
  return undefined;
}

const findWorkspace = (registry: RpcRegistry, path: string, platform: NodeJS.Platform): Promise<RpcWorkspace | undefined> =>
  findWorkspaceByPath(registry, path, platform);

export function errorProjection(error: unknown): { code: number; message: string; data?: unknown } {
  if (error instanceof RpcError) {
    return {
      code: error.code,
      message: error.message.slice(0, 4096),
      ...(error.data !== undefined ? { data: error.data } : {}),
    };
  }
  const value = error as { name?: unknown; code?: unknown; message?: unknown } | null | undefined;
  // Domain failures remain errors, never fabricated successful workspaces.
  // No stack trace or private registry object is transmitted.
  const data: { name: string; code?: string } = { name: typeof value?.name === 'string' ? value.name.slice(0, 128) : 'Error' };
  if (typeof value?.code === 'string') data.code = value.code.slice(0, 128);
  return {
    code: value?.name === 'WorkspaceOrderInvalidError' ? -32004 : -32001,
    message: (typeof value?.message === 'string' ? value.message : 'Workspace operation failed').slice(0, 4096),
    data,
  };
}

export function encodeResponse(id: unknown, result: unknown, error?: unknown, limit: number = DEFAULT_MAX_RESPONSE_BYTES): Buffer | null {
  let response: Record<string, unknown> = error === undefined
    ? { jsonrpc: '2.0', id, result }
    : { jsonrpc: '2.0', id, error: errorProjection(error) };
  let line: Buffer;
  try {
    line = Buffer.from(`${JSON.stringify(response)}\n`, 'utf8');
  } catch {
    response = { jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error: result is not JSON serializable' } };
    line = Buffer.from(`${JSON.stringify(response)}\n`, 'utf8');
  }
  if (line.length - 1 > limit) {
    line = Buffer.from(`${JSON.stringify({
      jsonrpc: '2.0', id, error: { code: -32005, message: `Response exceeds ${limit} bytes` },
    })}\n`, 'utf8');
  }
  return line.length - 1 <= limit ? line : null;
}
