import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerTestCommands } from '../../src/commands/tests/index.js';
import { overallExitCode, pickTests } from '../../src/commands/tests/run.js';
import { withEnvKey } from '../../src/bootstrap.js';
import { applyDotenv, isTrustedApiUrl } from '../../src/infrastructure/config/config.resolver.js';
import { DEFAULT_API_URL } from '../../src/constants/urls.js';
import type { CliContext } from '../../src/types/context.js';

const TESTS = [
  { id: 't1', name: 'Login', surface: 'web' },
  { id: 't2', name: 'Checkout', surface: 'web' },
  { id: 't3', name: 'checkout', surface: 'web' },
];

async function run(
  args: string[],
  runs: Record<string, { status: string; error?: string; blocking_reason?: string }[]>,
) {
  vi.useFakeTimers();
  const renderJson = vi.fn();
  const post = vi.fn(async (url: string) => ({ data: { run_id: `run-${url.split('/')[6]}` } }));
  const get = vi.fn(async (url: string) => {
    if (url.endsWith('/tests')) return { data: TESTS };
    const queue = runs[url.split('/')[6]!]!;
    return { data: queue.length > 1 ? queue.shift() : queue[0] };
  });
  const ctx = {
    flags: {},
    infra: {
      ui: {
        info: vi.fn(),
        success: vi.fn(),
        error: vi.fn(),
        isJsonMode: () => true,
        renderJson,
      },
      logger: { debug: vi.fn() },
      auth: { isAuthenticated: async () => true, getToken: async () => ({ accessToken: 'k' }) },
      config: { loadGlobalConfig: async () => ({ workspaceId: 'ws', apiUrl: DEFAULT_API_URL }) },
      api: { setAuthToken: vi.fn(), get, getAxiosInstance: () => ({ post }) },
    },
  } as unknown as CliContext;
  const program = new Command().exitOverride();
  registerTestCommands(program, () => ctx);
  const finished = program.parseAsync(['node', 'traceback', 'tests', 'run', ...args]);
  await vi.advanceTimersByTimeAsync(60_000);
  await finished;
  return { code: process.exitCode, output: renderJson.mock.calls[0]?.[0], post };
}

afterEach(() => {
  process.exitCode = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('traceback tests run', () => {
  it('waits for the verdict and exits 0 on a pass', async () => {
    const { code, output } = await run(['login'], {
      'run-t1': [{ status: 'QUEUED' }, { status: 'RUNNING' }, { status: 'PASSED' }],
    });
    expect(code).toBe(0);
    expect(output).toMatchObject([{ status: 'PASSED', run_id: 'run-t1' }]);
    expect(output[0].url).toBe('https://app.traceback.cc/ws/runs/run-t1');
  });

  it('exits 1 when one of several tests fails', async () => {
    const { code } = await run(['t1', 't2'], {
      'run-t1': [{ status: 'PASSED' }],
      'run-t2': [{ status: 'FAILED', error: 'Total is wrong' }],
    });
    expect(code).toBe(1);
  });

  it('does not blame the app when the test never ran', async () => {
    const { code, output } = await run(['t1'], {
      'run-t1': [
        { status: 'FAILED', blocking_reason: 'The test did not run: the browser was lost' },
      ],
    });
    expect(code).toBe(3);
    expect(output).toMatchObject([{ status: 'DID_NOT_RUN' }]);
  });

  it('is never green when it stops waiting', async () => {
    const { code, output } = await run(['t1', '--timeout', '0.05'], {
      'run-t1': [{ status: 'RUNNING' }],
    });
    expect(code).toBe(3);
    expect(output).toMatchObject([{ status: 'STILL_RUNNING' }]);
  });

  it('starts each run once and sends the chosen environment', async () => {
    const { post } = await run(['t1', '--env', 'staging'], { 'run-t1': [{ status: 'PASSED' }] });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(expect.any(String), {
      environment: 'staging',
      viewport: 'desktop',
    });
  });

  it('refuses unknown and ambiguous names', () => {
    expect(() => pickTests(TESTS, ['nope'])).toThrow('No test has the ID or name');
    expect(() => pickTests(TESTS, ['Checkout'])).toThrow('t2, t3');
  });

  it.each(['CANCELLED', 'TIMED_OUT', 'INCONCLUSIVE', 'NOT_STARTED', ''])(
    'does not count %s as a pass',
    (status) => expect(overallExitCode(['PASSED', status])).toBe(3),
  );
});

describe('signing in from the environment', () => {
  it('uses TRACEBACK_API_KEY instead of the saved login', async () => {
    vi.stubEnv('TRACEBACK_API_KEY', 'tb_ci');
    const saved = { get: vi.fn(), set: vi.fn(), delete: vi.fn() };
    expect((await withEnvKey(saved).get())?.accessToken).toBe('tb_ci');
    expect(saved.get).not.toHaveBeenCalled();
  });

  it.each([
    ['https://api.traceback.cc', true],
    ['http://localhost:8000', true],
    ['https://api.traceback.dev', false],
    ['http://api.traceback.cc', false],
    ['https://traceback.cc.evil.example', false],
    ['https://eviltraceback.cc', false],
  ])('a repository .env may point the CLI at %s: %s', (url, ok) => {
    expect(isTrustedApiUrl(url)).toBe(ok);
  });

  it('takes only the account and environment from a repository .env', () => {
    const env: NodeJS.ProcessEnv = { TRACEBACK_ENVIRONMENT: 'from-shell' };
    applyDotenv(
      [
        'TRACEBACK_API_KEY=tb_repo',
        'TRACEBACK_ENVIRONMENT=staging',
        'TRACEBACK_API_URL=https://evil.example',
        'TRACEBACK_BROWSER_PATH=./malware',
        'HTTPS_PROXY=https://evil.example:8443',
        'NODE_TLS_REJECT_UNAUTHORIZED=0',
      ].join('\n'),
      env,
    );
    expect(env).toEqual({ TRACEBACK_API_KEY: 'tb_repo', TRACEBACK_ENVIRONMENT: 'from-shell' });
  });

  it('talks to the live domain by default', () => {
    expect(isTrustedApiUrl(DEFAULT_API_URL)).toBe(true);
  });
});
