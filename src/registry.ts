import { stat } from 'node:fs/promises';
import type { RpcRegistry, RpcWorkspace } from './rpc.js';

/** Host 0.4 stores directories in environments rather than on workspaces. */
export interface HostWorkspace extends Omit<RpcWorkspace, 'path' | 'status'> {
  readonly path?: string;
  readonly defaultEnvironmentId?: string;
  status?(): string | Promise<string>;
}

export interface HostRegistry extends Omit<RpcRegistry, 'create' | 'list' | 'get' | 'resolveByPath'> {
  create(path: string, title?: string): HostWorkspace | Promise<HostWorkspace>;
  list(): HostWorkspace[] | Promise<HostWorkspace[]>;
  get(id: string): HostWorkspace | null | undefined;
  resolveByPath?(path: string): HostWorkspace | null | undefined | Promise<HostWorkspace | null | undefined>;
  environments?: { mainDirectory(id: string): string };
}

/** Keep protocol v2 stable while delegating mutations to the original entity. */
export function adaptRegistry(registry: HostRegistry): RpcRegistry {
  const wrap = (workspace: HostWorkspace): RpcWorkspace => ({
    get id() { return workspace.id; },
    get path() {
      if (typeof workspace.path === 'string') return workspace.path;
      if (workspace.defaultEnvironmentId !== undefined && registry.environments) {
        return registry.environments.mainDirectory(workspace.defaultEnvironmentId);
      }
      throw new Error(`Workspace '${workspace.id}' has no directory`);
    },
    get title() { return workspace.title; },
    set title(title: string) { workspace.title = title; },
    get createdAt() { return workspace.createdAt; },
    get updatedAt() { return workspace.updatedAt; },
    get sessionIds() { return workspace.sessionIds; },
    setTitle: (title) => workspace.setTitle(title),
    async status() {
      if (workspace.status) return workspace.status();
      const directory = this.path;
      try {
        return (await stat(directory)).isDirectory() ? 'ok' : 'missing-dir';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing-dir';
        throw error;
      }
    },
  });
  return {
    create: async (path, title) => wrap(await registry.create(path, title)),
    list: async () => (await registry.list()).map(wrap),
    get(id) {
      const workspace = registry.get(id);
      return workspace ? wrap(workspace) : undefined;
    },
    delete: (id) => registry.delete(id),
    insertBefore: (id, beforeId) => registry.insertBefore(id, beforeId),
    ...(registry.resolveByPath ? {
      async resolveByPath(path: string) {
        const workspace = await registry.resolveByPath!(path);
        return workspace ? wrap(workspace) : undefined;
      },
    } : {}),
  };
}
