import { resolveEndpoint } from './src/endpoint.js';
import { createWorkspaceIpcServer, type Logger } from './src/server.js';
import { adaptRegistry, type HostRegistry } from './src/registry.js';

export const name = 'dsh-workspace-ipc';
export const inject = ['workspaceRegistry'];

export interface PluginConfig {
  dshHome?: string;
  endpoint?: string;
}

/** The slice of the Host context this plugin depends on. */
export interface PluginContext {
  workspaceRegistry: HostRegistry;
  logger: Logger;
  effect(start: () => Promise<() => Promise<void>>, label?: string): Promise<unknown>;
}

/** Runs inside the already-active Host profile; never starts another DSH. */
export async function apply(ctx: PluginContext, config: PluginConfig = {}): Promise<void> {
  await ctx.effect(async () => {
    const endpoint = resolveEndpoint({ dshHome: config.dshHome, endpoint: config.endpoint });
    const ipc = await createWorkspaceIpcServer({
      registry: adaptRegistry(ctx.workspaceRegistry),
      endpoint,
      logger: ctx.logger,
    });
    // Return the cleanup before logging, so a logging failure cannot leak the
    // listener. The effect awaits startup and owns every pipe/socket connection.
    try {
      ctx.logger.info?.(`Workspace IPC listening on ${endpoint}`);
    } catch { /* optional diagnostic */ }
    return () => ipc.dispose();
  }, 'dsh-workspace-ipc local listener');
}
