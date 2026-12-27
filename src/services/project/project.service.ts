import type { ProjectService, ProjectServiceDeps } from './project.types.js';
import { createProjectEndpoints } from '../../infrastructure/api/endpoints/project.endpoints.js';

export function createProjectService(deps: ProjectServiceDeps): ProjectService {
  return createProjectEndpoints(deps.api);
}
