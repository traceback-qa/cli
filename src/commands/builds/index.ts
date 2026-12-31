/**
 * Builds command — upload a mobile build, from a terminal or from CI.
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Command } from 'commander';
import type { getContext as GetContextFn } from '../../cli.js';

type ContextGetter = typeof GetContextFn;

interface UploadOptions {
  app?: string;
  branch?: string;
  commit?: string;
  workspace?: string;
}

/** What GitHub Actions says is being built. On a pull request, the branch's own commit. */
async function fromGitHub(): Promise<{ branch: string; commit?: string }> {
  let event: {
    pull_request?: { head?: { sha?: string } };
    repository?: { default_branch?: string };
  } = {};
  if (process.env.GITHUB_EVENT_PATH) {
    event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8')) as typeof event;
  }
  const name = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME;
  return {
    // The default branch counts as main, which is what tests follow.
    branch: !name || name === event.repository?.default_branch ? 'main' : name,
    commit: event.pull_request?.head?.sha ?? process.env.GITHUB_SHA,
  };
}

export function registerBuildsCommands(program: Command, getContext: ContextGetter): void {
  const builds = program.command('builds').description('Upload mobile app builds');

  builds
    .command('upload <file>')
    .description('Upload an APK, AAB, IPA or simulator ZIP')
    .option('--app <id>', 'Application to add it to (otherwise read from the build)')
    .option('--branch <name>', 'Branch it was built from (read from GitHub Actions, else main)')
    .option('--commit <sha>', 'Full commit it was built from, for pull request runs')
    .option('--workspace <id>', 'Workspace (defaults to TRACEBACK_WORKSPACE_ID, then your own)')
    .action(async function (this: Command, file: string, options: UploadOptions) {
      const ctx = getContext(this);
      if (!ctx) return;

      // CI has no browser to sign in with, so an API key in the environment comes first.
      const token = process.env.TRACEBACK_API_KEY ? null : await ctx.infra.auth.getToken();
      const key = process.env.TRACEBACK_API_KEY ?? token?.accessToken;
      if (!key) {
        throw new Error('Set TRACEBACK_API_KEY, or run `traceback login` first.');
      }

      const config = await ctx.infra.config.loadGlobalConfig();
      const workspaceId =
        options.workspace ?? process.env.TRACEBACK_WORKSPACE_ID ?? config.workspaceId;
      if (!workspaceId) {
        throw new Error('Pass --workspace, or set TRACEBACK_WORKSPACE_ID.');
      }
      const apiUrl = process.env.TRACEBACK_API_URL ?? config.apiUrl;

      const form = new FormData();
      form.append('file', new Blob([await readFile(file)]), basename(file));
      const github = await fromGitHub();
      const commit = options.commit ?? github.commit;
      form.append('branch', options.branch ?? github.branch);
      if (commit) form.append('commit', commit);
      if (options.app) form.append('application_id', options.app);

      const spinner = ctx.infra.ui.spinner(`Uploading ${basename(file)}...`);
      const response = await fetch(`${apiUrl}/api/v1/workspaces/${workspaceId}/mobile-builds`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      });
      const body = (await response.json().catch(() => ({}))) as {
        name?: string;
        tests_moved?: number;
        runs_started?: number;
        detail?: unknown;
        data?: { name?: string; tests_moved?: number; runs_started?: number };
      };
      if (!response.ok) {
        spinner.fail('Upload failed');
        throw new Error(
          typeof body.detail === 'string' ? body.detail : `Server answered ${response.status}`,
        );
      }
      spinner.stop();
      const result = body.data ?? body;
      ctx.infra.ui.success(
        `Uploaded ${result.name ?? basename(file)}. Tests moved to it: ${result.tests_moved ?? 0}. ` +
          `Pull request runs started: ${result.runs_started ?? 0}`,
      );
    });
}
