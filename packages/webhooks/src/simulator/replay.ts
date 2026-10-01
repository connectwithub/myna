import type { RecordedWebhook } from './types.js';

/**
 * Read recorded webhooks from a `.json` file, or from every `.json` file below a
 * directory, sorted by path. A file that fails the format check throws, naming
 * the file.
 */
export function loadRecordedWebhooks(_path: string): Promise<RecordedWebhook[]> {
  throw new Error('not implemented');
}
