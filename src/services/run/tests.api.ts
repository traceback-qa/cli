import type { ApiClient } from '../../infrastructure/api/api.types.js';

export interface ListedTest {
  id: string;
  name: string;
  goal?: string;
  surface?: string;
  platform?: string;
  status?: string;
  environments?: Record<string, unknown>;
}

/** The API returns 20 tests unless asked for more, which hid older ones. */
export async function listTests(api: ApiClient, workspaceId: string): Promise<ListedTest[]> {
  const res = await api.get<ListedTest[]>(`/api/v1/workspaces/${workspaceId}/tests`, {
    params: { limit: 1000 },
  });
  return res.data ?? [];
}
