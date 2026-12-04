import { realpath } from 'node:fs/promises';
import { posix, win32, type PlatformPath } from 'node:path';

/** The minimal shape needed to compare a workspace path. */
export interface PathIndexedWorkspace {
  readonly id: string;
  readonly path: string;
}

/** A registry that can be searched by path. `resolveByPath` is advisory. */
export interface PathLookupSource<W extends PathIndexedWorkspace> {
  list(): Iterable<W> | Promise<Iterable<W>>;
  resolveByPath?(path: string): W | null | undefined | Promise<W | null | undefined>;
}

export function pathApi(platform: NodeJS.Platform = process.platform): PlatformPath {
  return platform === 'win32' ? win32 : posix;
}

/**
 * Workspace paths must be absolute before they reach the registry. The CLI
 * resolves them against its own working directory, so a missing leading
 * separator here means the caller skipped that step; the process cwd of the
 * Host is not the caller's cwd and must never be assumed.
 */
export function requireAbsolutePath(raw: string, platform: NodeJS.Platform = process.platform): string {
  const api = pathApi(platform);
  if (!api.isAbsolute(raw)) {
    throw new TypeError(`Workspace path must be absolute; resolve it against your own working directory: '${raw}'`);
  }
  // resolve() only cleans separators, dot segments and trailing separators.
  // It never resolves symlinks or changes letter case, so the registry still
  // owns identity (realpath) and the caller's spelling stays recognizable.
  return api.resolve(raw);
}

function withoutTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 1 && (value[end - 1] === '/' || value[end - 1] === '\\')) end -= 1;
  return value.slice(0, end);
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

/**
 * A comparison key, not a path. Two spellings of one directory must produce
 * the same key; distinct directories must never collide.
 */
export function pathKey(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') {
    // POSIX is case-sensitive and backslash is an ordinary filename byte, so
    // only a trailing separator can be dropped.
    return withoutTrailingSeparators(value);
  }
  let normalized = value.replaceAll('/', '\\');
  // Windows APIs may return extended-length or UNC-prefixed spellings for the
  // same directory that Node's own realpath output does not use.
  if (normalized.startsWith('\\\\?\\UNC\\')) normalized = `\\\\${normalized.slice(8)}`;
  else if (normalized.startsWith('\\\\?\\')) normalized = normalized.slice(4);
  // Windows paths are case-insensitive; fold ASCII only, matching the endpoint
  // identity rules instead of applying Unicode case mapping to file names.
  return asciiLower(withoutTrailingSeparators(normalized));
}

/**
 * The physical spelling of a path, when it exists. A missing or unreadable
 * directory is not an error: a workspace may legitimately point at a directory
 * that has since been deleted, and `status`/`remove` must still find it.
 *
 * `fs/promises.realpath` is the native implementation, which also expands
 * Windows 8.3 short names; the JavaScript fallback does not.
 */
async function realPathOrUndefined(value: string): Promise<string | undefined> {
  try {
    return await realpath(value);
  } catch {
    return undefined;
  }
}

/** Every spelling of one path that a registry may have persisted. */
export async function pathKeys(raw: string, platform: NodeJS.Platform = process.platform): Promise<Set<string>> {
  const resolved = requireAbsolutePath(raw, platform);
  const keys = new Set([pathKey(resolved, platform)]);
  const physical = await realPathOrUndefined(resolved);
  if (physical !== undefined) keys.add(pathKey(physical, platform));
  return keys;
}

async function storedKeys(workspace: PathIndexedWorkspace, platform: NodeJS.Platform): Promise<Set<string>> {
  const stored = workspace.path;
  if (typeof stored !== 'string' || !pathApi(platform).isAbsolute(stored)) return new Set();
  const keys = new Set([pathKey(stored, platform)]);
  const physical = await realPathOrUndefined(stored);
  if (physical !== undefined) keys.add(pathKey(physical, platform));
  return keys;
}

function intersects(left: Set<string>, right: Set<string>): boolean {
  for (const key of left) if (right.has(key)) return true;
  return false;
}

/** Failures that only mean "this spelling does not resolve to a directory". */
const UNRESOLVABLE = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG', 'EINVAL']);

function isUnresolvable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && UNRESOLVABLE.has(code);
}

/**
 * Find the workspace that owns a path, tolerating the way the same directory
 * can be spelled: relative dot segments, trailing separators, mixed separators,
 * a symlinked route, ASCII case on Windows, Windows short names, or the
 * extended-length prefix.
 *
 * The scan is authoritative because it never needs the directory to exist. The
 * registry's own `resolveByPath()` is tried first as a cheaper, canonicalized
 * shortcut, but its failures are advisory: the real registry rejects during
 * `realpath` when the directory is gone, and reporting that would make
 * `status <path>` unable to report `missing-dir` and `remove <path>` unable to
 * unregister a workspace whose directory was deleted. Failures that are not
 * about resolving the path itself are still raised, so storage faults never
 * masquerade as "no workspace owns this path".
 */
export async function findWorkspaceByPath<W extends PathIndexedWorkspace>(
  registry: PathLookupSource<W>,
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<W | undefined> {
  const resolved = requireAbsolutePath(rawPath, platform);
  const physical = await realPathOrUndefined(resolved);
  const attempts = physical !== undefined && physical !== resolved ? [resolved, physical] : [resolved];

  let registryError: unknown;
  if (typeof registry.resolveByPath === 'function') {
    for (const attempt of attempts) {
      let found: W | null | undefined;
      try {
        found = await registry.resolveByPath(attempt);
      } catch (error) {
        registryError ??= error;
        continue;
      }
      if (found) return found;
    }
  }

  const wanted = new Set(attempts.map((attempt) => pathKey(attempt, platform)));
  for (const workspace of await registry.list()) {
    if (intersects(wanted, await storedKeys(workspace, platform))) return workspace;
  }
  // Nothing matched lexically either. A resolution failure is expected here (the
  // directory may be gone); anything else is a real registry fault.
  if (registryError !== undefined && !isUnresolvable(registryError)) throw registryError;
  return undefined;
}
