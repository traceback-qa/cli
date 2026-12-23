import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import type { GlobalConfig, ProjectConfig, ConfigSource, ResolvedConfig } from './config.types.js';
import { GlobalConfigSchema } from './config.schema.js';
import { DEFAULT_API_URL } from '../../constants/urls.js';
import { getEnvFlag, getEnvBoolFlag } from '../../platform/process.js';

// A `.env` belongs to whatever repository you are standing in, so it may only choose the account and
// environment. Anything else could take your saved key or run a program: an API address elsewhere, a
// proxy, TLS checks off, a browser path.
const FROM_DOTENV = ['API_KEY', 'WORKSPACE_ID', 'ENVIRONMENT', 'TELEMETRY_OFF', 'API_URL'];

export function applyDotenv(contents: string, env: NodeJS.ProcessEnv = process.env): void {
  const values = parse(contents);
  for (const name of FROM_DOTENV.map((n) => `TRACEBACK_${n}`)) {
    const value = values[name];
    if (value === undefined || env[name] !== undefined) continue;
    if (name === 'TRACEBACK_API_URL' && !isTrustedApiUrl(value)) continue;
    env[name] = value;
  }
}

try {
  applyDotenv(readFileSync('.env', 'utf8'));
} catch {
  // no .env here
}

export function isTrustedApiUrl(url: string | undefined): boolean {
  try {
    const { protocol, hostname } = new URL(url ?? '');
    if (['localhost', '127.0.0.1', '[::1]'].includes(hostname)) return true;
    return protocol === 'https:' && hostname.endsWith('.traceback.cc');
  } catch {
    return false;
  }
}

const DEFAULTS: GlobalConfig = {
  apiUrl: DEFAULT_API_URL,
  defaultEnvironment: 'production',
  telemetryEnabled: true,
  updateCheckEnabled: true,
};

export function createEnvSource(): ConfigSource {
  return {
    name: 'environment',
    priority: 90,
    load: async () => {
      const config: Partial<GlobalConfig> = {};
      const apiUrl = getEnvFlag('API_URL');
      if (apiUrl) config.apiUrl = apiUrl;
      const env = getEnvFlag('ENVIRONMENT');
      if (env) config.defaultEnvironment = env;
      const workspaceId = getEnvFlag('WORKSPACE_ID');
      if (workspaceId) config.workspaceId = workspaceId;
      const telemetryOff = getEnvBoolFlag('TELEMETRY_OFF');
      if (telemetryOff !== undefined) config.telemetryEnabled = !telemetryOff;
      return config;
    },
  };
}

export function createDefaultsSource(): ConfigSource {
  return {
    name: 'defaults',
    priority: 0,
    load: async () => DEFAULTS,
  };
}

export function createFileSource(configPath: string): ConfigSource {
  return {
    name: 'global-config',
    priority: 50,
    load: async () => {
      const { loadGlobalConfigFromFile } = await import('./config.loader.js');
      return loadGlobalConfigFromFile(configPath) ?? {};
    },
  };
}

export async function resolveConfig(
  sources: ConfigSource[],
  projectConfig?: ProjectConfig | null,
): Promise<ResolvedConfig> {
  const sorted = [...sources].sort((a, b) => a.priority - b.priority);

  let merged: Record<string, unknown> = {};
  for (const source of sorted) {
    const data = await source.load();
    merged = { ...merged, ...data };
  }

  const parsed = GlobalConfigSchema.parse(merged);

  return {
    ...parsed,
    project: projectConfig ?? undefined,
  };
}
