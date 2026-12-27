import { APP_URL } from '../../constants/urls.js';
import { EXIT_NO_VERDICT, EXIT_SUCCESS, EXIT_TEST_FAILED } from '../../constants/exit-codes.js';
import type { ApiClient } from '../../infrastructure/api/api.types.js';

export interface RunStep {
  title?: string;
  description?: string;
  action?: string;
  status?: string;
  error?: string;
  result?: { outcome?: string; detail?: string };
}

/** A run as the API returns it: `/sessions` lists them, `/sessions/{id}/overview` adds the steps. */
export interface TestRun {
  id?: string;
  run_id?: string;
  test_name?: string;
  name?: string;
  goal?: string;
  status: string;
  environment?: string;
  created_at?: string;
  duration_ms?: number;
  trigger_type?: string | { type?: string };
  summary?: string;
  /** Why it failed: `error` in the list, `blocking_reason` in the overview. */
  error?: string;
  blocking_reason?: string;
  steps?: RunStep[];
}

const ACTIVE = new Set(['PENDING', 'QUEUED', 'INITIALIZING', 'RUNNING', 'WAITING']);

export const runId = (run: TestRun): string => run.run_id ?? run.id ?? '';
export const runName = (run: TestRun): string =>
  run.test_name || run.name || run.goal?.slice(0, 40) || 'Test run';
export const runSeconds = (run: TestRun): string | null =>
  run.duration_ms ? `${(run.duration_ms / 1000).toFixed(1)}s` : null;
export const runTrigger = (run: TestRun): string =>
  (typeof run.trigger_type === 'string' ? run.trigger_type : run.trigger_type?.type) || '—';
export const isFinished = (run: TestRun): boolean =>
  !ACTIVE.has((run.status || 'PENDING').toUpperCase());

/**
 * What to show and act on. The API stores a run that never judged the app (our outage, no browser)
 * as FAILED with this opening; it says nothing about the app, so it is not a failed test.
 */
export function outcome(run: TestRun): string {
  const status = (run.status || 'UNKNOWN').toUpperCase();
  return status === 'FAILED' && run.error?.startsWith('The test did not run')
    ? 'DID_NOT_RUN'
    : status;
}

/** Only a pass is 0. A run that ended without a verdict is never reported as a pass. */
export function exitCodeFor(status: string): number {
  if (status.toUpperCase() === 'PASSED') return EXIT_SUCCESS;
  if (status.toUpperCase() === 'FAILED') return EXIT_TEST_FAILED;
  return EXIT_NO_VERDICT;
}

export async function listRuns(api: ApiClient, workspaceId: string, limit = 20) {
  const res = await api.get<{ items?: TestRun[] }>(`/api/v1/workspaces/${workspaceId}/sessions`, {
    params: { limit },
  });
  return res.data.items ?? [];
}

export async function getRun(api: ApiClient, workspaceId: string, id: string): Promise<TestRun> {
  const res = await api.get<TestRun>(
    `/api/v1/workspaces/${workspaceId}/sessions/${encodeURIComponent(id)}/overview`,
  );
  return { ...res.data, error: res.data.error || res.data.blocking_reason };
}

export function runUrl(
  apiUrl: string | undefined,
  workspaceId: string | undefined,
  id: string,
): string {
  const local = apiUrl?.includes('localhost') || apiUrl?.includes('127.0.0.1');
  const base = process.env.TRACEBACK_APP_URL ?? (local ? 'http://localhost:3000' : APP_URL);
  return `${base.replace(/\/$/, '')}/${workspaceId ? `${workspaceId}/` : ''}runs/${id}`;
}
