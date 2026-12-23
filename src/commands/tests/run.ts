/** `traceback tests run`: start tests, wait for the verdicts and exit with them. No prompts, for CI. */

import type { Command } from 'commander';
import type { getContext as GetContextFn } from '../../cli.js';
import type { CliContext } from '../../types/context.js';
import { UserError } from '../../errors/user.error.js';
import { requireWorkspace } from '../../middleware/require-workspace.js';
import {
  exitCodeFor,
  getRun,
  isFinished,
  outcome,
  runSeconds,
  runUrl,
  type TestRun,
} from '../../services/run/runs.api.js';
import { EXIT_NO_VERDICT, EXIT_SUCCESS, EXIT_TEST_FAILED } from '../../constants/exit-codes.js';
import { listTests, type ListedTest } from '../../services/run/tests.api.js';

const POLL_MS = 3000;

interface RunOptions {
  env?: string;
  wait: boolean;
  timeout: string;
}

export function pickTests(tests: ListedTest[], wanted: string[]): ListedTest[] {
  return wanted.map((want) => {
    const byId = tests.find((t) => t.id === want);
    if (byId) return byId;
    const named = tests.filter((t) => t.name.toLowerCase() === want.toLowerCase());
    if (named.length > 1) {
      throw new UserError(
        `${named.length} tests are called "${want}". Use an ID: ${named.map((t) => t.id).join(', ')}`,
      );
    }
    if (!named[0]) throw new UserError(`No test has the ID or name "${want}".`);
    return named[0];
  });
}

/** The worst result decides: a failure, then a missing verdict, then a pass. */
export function overallExitCode(statuses: string[]): number {
  const codes = statuses.map(exitCodeFor);
  if (codes.includes(EXIT_TEST_FAILED)) return EXIT_TEST_FAILED;
  return codes.every((code) => code === EXIT_SUCCESS) ? EXIT_SUCCESS : EXIT_NO_VERDICT;
}

async function waitForRun(
  ctx: CliContext,
  workspaceId: string,
  id: string,
  deadline: number,
): Promise<TestRun> {
  for (;;) {
    const run = await getRun(ctx.infra.api, workspaceId, id);
    if (isFinished(run) || Date.now() >= deadline) return run;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export function registerRunTestsCommand(tests: Command, getContext: typeof GetContextFn): void {
  tests
    .command('run <tests...>')
    .description('Run web tests in the cloud by ID or name and exit with the result (for CI)')
    .option('-e, --env <name>', "Environment to run against (default: the test's own)")
    .option('--no-wait', 'Start the runs and exit without waiting for a verdict')
    .option('--timeout <minutes>', 'Stop waiting after this long', '20')
    .addHelpText(
      'after',
      '\nExit codes:\n  0  every test passed\n  1  a test failed\n  3  a run ended or timed out without a verdict\n  4  not signed in\n' +
        '\nIn CI, set TRACEBACK_API_KEY and TRACEBACK_WORKSPACE_ID instead of running `traceback login`.',
    )
    .action(async function (this: Command, wanted: string[], options: RunOptions) {
      const ctx = getContext(this);
      if (!ctx) return;
      const minutes = Number(options.timeout);
      if (!(minutes > 0)) throw new UserError('--timeout must be a number of minutes above 0.');

      const { api, ui, config } = ctx.infra;
      const workspaceId = await requireWorkspace(ctx);
      const { apiUrl } = await config.loadGlobalConfig();
      const chosen = pickTests(await listTests(api, workspaceId), wanted);
      const mobile = chosen.find((t) => t.surface === 'mobile');
      if (mobile) {
        throw new UserError(`"${mobile.name}" is a mobile test. Use \`traceback mobile verify\`.`);
      }

      const started: Array<{ id: string; test: ListedTest }> = [];
      const results: Array<Record<string, unknown> & { status: string }> = [];
      for (const test of chosen) {
        try {
          // One attempt: sending it again after a timeout could start, and charge for, two runs.
          const { data } = await api
            .getAxiosInstance()
            .post<{ run_id: string }>(`/api/v1/workspaces/${workspaceId}/tests/${test.id}/run`, {
              environment: options.env ?? null,
              viewport: 'desktop',
            });
          started.push({ id: data.run_id, test });
          ui.info(`Started "${test.name}": ${runUrl(apiUrl, workspaceId, data.run_id)}`);
        } catch (error) {
          if (signedOut(error)) throw error;
          results.push({ test: test.name, status: 'NOT_STARTED', error: reason(error) });
          ui.error(`Could not start "${test.name}": ${reason(error)}`);
        }
      }

      const deadline = Date.now() + minutes * 60_000;
      await Promise.all(
        started.map(async ({ id, test }) => {
          const url = runUrl(apiUrl, workspaceId, id);
          if (!options.wait) {
            results.push({ test: test.name, run_id: id, status: 'STARTED', url });
            return;
          }
          let run: TestRun;
          try {
            run = await waitForRun(ctx, workspaceId, id, deadline);
          } catch (error) {
            if (signedOut(error)) throw error;
            results.push({
              test: test.name,
              run_id: id,
              status: 'UNKNOWN',
              url,
              error: reason(error),
            });
            ui.error(`Lost track of "${test.name}": ${reason(error)}\n  ${url}`);
            return;
          }
          const status = isFinished(run) ? outcome(run) : 'STILL_RUNNING';
          const why = run.error || run.summary || '';
          results.push({
            test: test.name,
            run_id: id,
            status,
            duration_ms: run.duration_ms,
            summary: run.summary,
            error: run.error || undefined,
            url,
          });
          const line = `${status}  ${test.name}  ${runSeconds(run) ?? ''}`;
          if (status === 'PASSED') ui.success(line);
          else ui.error(`${line}\n  ${why}\n  ${url}`);
        }),
      );

      if (ui.isJsonMode()) ui.renderJson(results);
      const notStarted = results.some((r) => r.status === 'NOT_STARTED');
      process.exitCode = options.wait
        ? overallExitCode(results.map((r) => r.status))
        : notStarted
          ? EXIT_NO_VERDICT
          : EXIT_SUCCESS;
    });
}

function signedOut(error: unknown): boolean {
  return (error as { response?: { status?: number } })?.response?.status === 401;
}

function reason(error: unknown): string {
  const detail = (error as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
  if (typeof detail === 'string') return detail;
  if (detail) return JSON.stringify(detail);
  return error instanceof Error ? error.message : String(error);
}
