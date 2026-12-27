/**
 * Runs command — inspect past and in-progress test runs, view details, and re-run.
 */

import type { Command } from 'commander';
import chalk from 'chalk';
import type { getContext as GetContextFn } from '../../cli.js';
import type { CliContext } from '../../types/context.js';
import { createRequireAuthMiddleware } from '../../middleware/require-auth.js';
import {
  getRun,
  listRuns,
  outcome,
  runId as idOf,
  runName,
  runSeconds,
  runTrigger,
  runUrl,
  type TestRun,
} from '../../services/run/runs.api.js';

type ContextGetter = typeof GetContextFn;

export function registerRunsCommands(program: Command, getContext: ContextGetter): void {
  const runs = program
    .command('runs')
    .description('Inspect past test runs and execution history')
    .option('--json', 'Output runs as JSON')
    .argument('[runId]', 'Optional specific Run ID to inspect')
    .action(async function (this: Command, runId?: string, options?: { json?: boolean }) {
      const ctx = getContext(this);
      if (!ctx) return;

      const requireAuth = createRequireAuthMiddleware(ctx);
      await requireAuth();

      const config = await ctx.infra.config.loadGlobalConfig();
      const workspaceId = config.workspaceId;
      if (!workspaceId) {
        ctx.infra.ui.warn('No workspace selected. Run `traceback workspaces` first.');
        return;
      }

      if (runId) {
        await showRunDetail(ctx, workspaceId, runId, options?.json);
        return;
      }

      await listAndInspectRuns(ctx, workspaceId, options?.json);
    });

  runs
    .command('get <id>')
    .description('Get detailed execution report for a run')
    .option('--json', 'Output as JSON')
    .action(async function (this: Command, id: string, options?: { json?: boolean }) {
      const ctx = getContext(this);
      if (!ctx) return;

      const requireAuth = createRequireAuthMiddleware(ctx);
      await requireAuth();

      const config = await ctx.infra.config.loadGlobalConfig();
      const workspaceId = config.workspaceId;
      if (!workspaceId) {
        ctx.infra.ui.warn('No workspace selected. Run `traceback workspaces` first.');
        return;
      }

      await showRunDetail(ctx, workspaceId, id, options?.json);
    });
}

async function listAndInspectRuns(
  ctx: CliContext,
  workspaceId: string,
  isJson?: boolean,
): Promise<void> {
  const ui = ctx.infra.ui;
  const spinner = ui.spinner('Fetching test run history...');
  let runs: TestRun[] = [];

  try {
    runs = await listRuns(ctx.infra.api, workspaceId);
    spinner.stop();
  } catch (err: unknown) {
    spinner.fail('Failed to fetch runs');
    throw err;
  }

  if (isJson || ui.isJsonMode()) {
    ui.renderJson(runs);
    return;
  }

  if (!runs.length) {
    ui.info('No test runs found in this workspace.');
    ui.hint('Run your first test with `traceback tests`!');
    return;
  }

  const tableHeaders = ['Status', 'Test Name', 'Run ID', 'Env', 'Duration', 'Trigger'];
  const tableRows = runs.slice(0, 10).map((r) => {
    const id = idOf(r);
    const name = runName(r);
    const status = outcome(r);
    const statusBadge =
      status === 'PASSED'
        ? chalk.green('✔ PASSED')
        : status === 'FAILED'
          ? chalk.red('✖ FAILED')
          : chalk.cyan(`● ${status}`);
    const dur = runSeconds(r) ?? '—';
    const env = r.environment || 'production';
    const trigger = runTrigger(r);

    return [statusBadge, name, id.slice(0, 12) + '...', env, dur, trigger];
  });

  ui.table(tableHeaders, tableRows);

  if (process.stdin.isTTY && !ui.isSilent()) {
    const { select } = await import('@inquirer/prompts');
    const selectedRunId = await select({
      message: 'Select a run to inspect details',
      choices: [
        ...runs.slice(0, 10).map((r) => {
          const id = idOf(r);
          const name = runName(r);
          const status = outcome(r);
          const icon = status === 'PASSED' ? '✔' : status === 'FAILED' ? '✖' : '●';
          return {
            name: `${icon}  ${name}  (${id.slice(0, 10)}...)`,
            value: id,
          };
        }),
        { name: chalk.dim('← Back / Exit'), value: '__exit__' },
      ],
    });

    if (selectedRunId !== '__exit__') {
      await showRunDetail(ctx, workspaceId, selectedRunId, false);
    }
  }
}

async function showRunDetail(
  ctx: CliContext,
  workspaceId: string,
  runId: string,
  isJson?: boolean,
): Promise<void> {
  const ui = ctx.infra.ui;
  const spinner = ui.spinner(`Fetching details for run ${runId}...`);
  let run: TestRun;

  try {
    run = await getRun(ctx.infra.api, workspaceId, runId);
    spinner.stop();
  } catch (error) {
    spinner.fail(`Failed to fetch run ${runId}`);
    throw error;
  }

  if (isJson || ui.isJsonMode()) {
    ui.renderJson(run);
    return;
  }

  const status = outcome(run);
  const statusBadge =
    status === 'PASSED'
      ? ui.badge('PASSED', 'success')
      : status === 'FAILED'
        ? ui.badge('FAILED', 'error')
        : ui.badge(status, 'brand');

  const testTitle = runName(run);
  const duration = runSeconds(run) ?? 'N/A';
  const config = await ctx.infra.config.loadGlobalConfig();
  const reportUrl = runUrl(config.apiUrl, workspaceId, runId);

  ui.box(
    `${chalk.hex('#6366F1').bold('🧪 ' + testTitle)}\n\n` +
      `  ${chalk.dim('Run ID:')}      ${chalk.cyan(runId)}\n` +
      `  ${chalk.dim('Status:')}      ${statusBadge}\n` +
      `  ${chalk.dim('Environment:')} ${chalk.white(run.environment || 'production')}\n` +
      `  ${chalk.dim('Duration:')}    ${chalk.white(duration)}\n` +
      `  ${chalk.dim('Trigger:')}     ${chalk.white(runTrigger(run))}\n` +
      `  ${chalk.dim('Report Web:')}  ${chalk.white(reportUrl)}`,
    {
      title: 'Test Run Details',
      borderColor: status === 'PASSED' ? 'green' : status === 'FAILED' ? 'red' : 'yellow',
    },
  );

  if (run.error) {
    ui.errorCard(
      status === 'DID_NOT_RUN' ? 'Why there is no result' : 'Run Failure Reason',
      run.error,
      [
        `Inspect detailed step logs at ${reportUrl}`,
        'Run `traceback tests` to execute this test locally in your browser',
      ],
    );
  }
}
