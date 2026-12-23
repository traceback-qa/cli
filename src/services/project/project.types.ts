import type { Logger } from '../../infrastructure/logger/logger.types.js';
import type { ApiClient } from '../../infrastructure/api/api.types.js';
import type { Project } from '../../infrastructure/api/endpoints/project.endpoints.js';

export interface ProjectService {
  list: (workspaceId: string) => Promise<Project[]>;
  get: (workspaceId: string, id: string) => Promise<Project>;
  delete: (workspaceId: string, id: string) => Promise<void>;
}

export interface ProjectServiceDeps {
  api: ApiClient;
  logger: Logger;
}
