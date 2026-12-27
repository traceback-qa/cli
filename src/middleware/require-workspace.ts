import type { CliContext } from '../types/context.js';
import { ConfigurationError } from '../errors/user.error.js';
import { createRequireAuthMiddleware } from './require-auth.js';

/** Signs in and returns the workspace commands act on; ends with a non-zero exit code if either is missing. */
export async function requireWorkspace(ctx: CliContext): Promise<string> {
  await createRequireAuthMiddleware(ctx)();
  const { workspaceId } = await ctx.infra.config.loadGlobalConfig();
  if (!workspaceId) {
    throw new ConfigurationError(
      'No workspace selected. Run `traceback workspaces`, or set TRACEBACK_WORKSPACE_ID.',
    );
  }
  return workspaceId;
}
