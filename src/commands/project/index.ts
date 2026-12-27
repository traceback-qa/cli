import type { Command } from 'commander';
import type { getContext as GetContextFn } from '../../cli.js';
import { requireWorkspace } from '../../middleware/require-workspace.js';
import { UserError } from '../../errors/user.error.js';

type ContextGetter = typeof GetContextFn;

export function registerProjectCommands(program: Command, getContext: ContextGetter): void {
  const project = program.command('project').description('Manage projects');

  project
    .command('list')
    .description('List projects')
    .option('--json', 'Output as JSON')
    .action(async function (this: Command, options) {
      const ctx = getContext(this);
      if (!ctx) return;

      const workspaceId = await requireWorkspace(ctx);

      const spinner = ctx.infra.ui.spinner('Fetching projects...');
      try {
        const projects = await ctx.services.project.list(workspaceId);
        spinner.stop();

        if (ctx.flags.json || options['json']) {
          ctx.infra.ui.renderJson(projects);
          return;
        }

        if (projects.length === 0) {
          ctx.infra.ui.info('No projects found.');
          ctx.infra.ui.hint('Create one in the dashboard.');
          return;
        }

        ctx.infra.ui.table(
          ['Name', 'ID'],
          projects.map((p) => [p.name, p.id]),
        );
      } catch (error) {
        spinner.fail('Failed to fetch projects');
        throw error;
      }
    });

  project
    .command('get')
    .description('Get project details')
    .argument('<id>', 'Project ID')
    .option('--json', 'Output as JSON')
    .action(async function (this: Command, id, options) {
      const ctx = getContext(this);
      if (!ctx) return;

      const workspaceId = await requireWorkspace(ctx);

      const spinner = ctx.infra.ui.spinner('Fetching project...');
      try {
        const project = await ctx.services.project.get(workspaceId, id);
        spinner.stop();
        if (ctx.flags.json || options['json']) {
          ctx.infra.ui.renderJson(project);
        } else {
          ctx.infra.ui.success(`Project: ${project.name}`);
        }
      } catch (error) {
        spinner.fail('Failed to fetch project');
        throw error;
      }
    });

  project
    .command('delete')
    .description('Delete a project')
    .argument('<id>', 'Project ID')
    .option('--force', 'Skip confirmation')
    .action(async function (this: Command, id, options) {
      const ctx = getContext(this);
      if (!ctx) return;

      const workspaceId = await requireWorkspace(ctx);

      if (!options['force']) {
        if (!process.stdin.isTTY || ctx.flags.ci || ctx.flags.json) {
          throw new UserError('Deleting a project needs --force when nobody can confirm it.');
        }
        const { confirm } = await import('@inquirer/prompts');
        const sure = await confirm({
          message: `Permanently delete project ${id}?`,
          default: false,
        });
        if (!sure) return;
      }
      const spinner = ctx.infra.ui.spinner('Deleting project...');
      try {
        await ctx.services.project.delete(workspaceId, id);
        spinner.succeed('Project deleted');
      } catch (error) {
        spinner.fail('Failed to delete project');
        throw error;
      }
    });
}
