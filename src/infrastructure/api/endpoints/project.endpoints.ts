import type { ApiClient } from '../api.types.js';

export interface Project {
  id: string;
  name: string;
  description?: string | null;
}

export function createProjectEndpoints(client: ApiClient) {
  const base = (workspaceId: string): string => `/api/v1/workspaces/${workspaceId}/projects`;
  return {
    list: (workspaceId: string) => client.get<Project[]>(base(workspaceId)).then((r) => r.data),

    get: (workspaceId: string, id: string) =>
      client.get<Project>(`${base(workspaceId)}/${encodeURIComponent(id)}`).then((r) => r.data),

    delete: (workspaceId: string, id: string) =>
      client.delete<void>(`${base(workspaceId)}/${encodeURIComponent(id)}`).then(() => undefined),
  };
}
