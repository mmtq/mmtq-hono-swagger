import * as path from 'path';
import * as fs from 'fs';
import createJiti from 'jiti';
import { ConfigSchema } from './schema';
import type { Config } from './schema';

export const CONFIG_FILE_NAMES = [
  'openapi.config.ts',
  'openapi.config.mts',
  'openapi.config.cts',
  'openapi.config.js',
  'openapi.config.mjs',
  'openapi.config.cjs',
  'openapi.config.json'
];

export interface LoadedConfig extends Config {
  /** Directory of the config file: include/exclude/outputDir/tsconfig are resolved relative to it. */
  rootDir: string;
  /** Absolute path of the loaded config file (undefined for inline configs). */
  configPath?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Loads and validates the generator config.
 * @param cwd directory to search in (default: process.cwd())
 * @param configPath explicit config file (relative to cwd)
 */
export async function loadConfig(cwd: string = process.cwd(), configPath?: string): Promise<LoadedConfig> {
  const file = configPath
    ? path.resolve(cwd, configPath)
    : CONFIG_FILE_NAMES.map(name => path.join(cwd, name)).find(candidate => fs.existsSync(candidate));

  if (!file) {
    throw new ConfigError(`Could not find a config file (${CONFIG_FILE_NAMES.join(', ')}) in ${cwd}. Create one or pass --config <path>.`);
  }
  if (!fs.existsSync(file)) {
    throw new ConfigError(`Config file not found: ${file}`);
  }

  let raw: unknown;
  try {
    if (file.endsWith('.json')) {
      raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } else {
      // Not `interopDefault`: it replaces a package by its default export, so `import { z } from 'zod'` gets undefined
      const jiti = createJiti(file, { interopDefault: false, cache: false, requireCache: false, esmResolve: true });
      const mod: any = jiti(file);
      raw = mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod;
    }
    if (typeof raw === 'function') raw = await (raw as () => unknown)();
    raw = await raw;
  } catch (e: any) {
    throw new ConfigError(`Failed to load ${path.relative(cwd, file) || file}: ${e?.message ?? e}`);
  }

  return resolveConfig(raw, path.dirname(file), file);
}

/** Validates a config object (e.g. passed programmatically) and attaches its root directory. */
export function resolveConfig(raw: unknown, rootDir: string, configPath?: string): LoadedConfig {
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`).join('\n');
    throw new ConfigError(`Invalid config${configPath ? ` in ${configPath}` : ''}:\n${issues}`);
  }
  return { ...parsed.data, rootDir: path.resolve(rootDir), configPath };
}
