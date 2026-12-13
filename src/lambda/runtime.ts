import { Logger } from '@aws-lambda-powertools/logger';
import { RuntimeConfig } from '../core/config';

export const logger = new Logger({ serviceName: 'sp-autopilot' });

/** Parses the non-secret runtime configuration the CDK stack serialized into `CONFIG`. */
export function loadConfig(): RuntimeConfig {
  const raw = process.env.CONFIG;
  if (!raw) throw new Error('CONFIG environment variable is not set.');
  return JSON.parse(raw) as RuntimeConfig;
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
