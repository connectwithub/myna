import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { MynaError } from '@mynakit/cloud-api';
import { parseRecordedWebhook } from './recorded.js';
import type { DeliveryResult, RecordedWebhook, ReplayOptions } from './types.js';

/** Defaults of {@link ReplayOptions}. */
const REPLAY_DEFAULTS = { timing: 'none', speed: 1, maxDelayMs: 5_000 } as const;

/** A recorded webhook and the file it was read from. */
export interface RecordedFile {
  /** The file's path, as given or joined to the directory given. */
  readonly file: string;
  /** Its content, format-checked. */
  readonly recording: RecordedWebhook;
}

/**
 * Read recorded webhooks from a `.json` file, or from every `.json` file below a
 * directory, sorted by path. A file that fails the format check throws, naming
 * the file.
 */
export async function loadRecordedWebhooks(path: string): Promise<RecordedWebhook[]> {
  return (await loadRecordedFiles(path)).map(({ recording }) => recording);
}

/**
 * {@link loadRecordedWebhooks} with the file each recording came from. Every
 * file is read and checked before this resolves, so nothing is delivered from
 * a set that holds a bad file.
 */
export async function loadRecordedFiles(path: string): Promise<RecordedFile[]> {
  let files: string[];
  try {
    files = (await stat(path)).isDirectory() ? await jsonFilesBelow(path) : [path];
  } catch (error) {
    throw new MynaError(`Cannot read recorded webhooks from ${path}`, {
      retryable: false,
      cause: error,
    });
  }
  const loaded: RecordedFile[] = [];
  for (const file of files) {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      throw new MynaError(`${file} is not a JSON file`, { retryable: false, cause: error });
    }
    loaded.push({ file, recording: parseRecordedWebhook(value, file) });
  }
  return loaded;
}

/** Every `.json` file below `directory`, sorted by its path relative to it. */
async function jsonFilesBelow(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((file) => ({ file, key: relative(directory, file).split(sep).join('/') }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ file }) => file);
}

/**
 * How long to wait before each recording is delivered, in milliseconds. With
 * `timing: 'recorded'`, the gap between two `receivedAt` times divided by
 * `speed` and capped at `maxDelayMs`; the first recording, a recording without
 * `receivedAt` and one that follows such a recording go at once. Throws on an
 * option out of range.
 */
export function replayDelays(
  recordings: ReadonlyArray<RecordedWebhook>,
  options: ReplayOptions,
): number[] {
  const timing = options.timing ?? REPLAY_DEFAULTS.timing;
  const speed = options.speed ?? REPLAY_DEFAULTS.speed;
  const maxDelayMs = options.maxDelayMs ?? REPLAY_DEFAULTS.maxDelayMs;
  if (timing !== 'none' && timing !== 'recorded') {
    throw new MynaError(`timing must be 'none' or 'recorded'`, { retryable: false });
  }
  if (!Number.isFinite(speed) || speed <= 0) {
    throw new MynaError('speed must be a positive number', { retryable: false });
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new MynaError('maxDelayMs must be a number of milliseconds, 0 or more', {
      retryable: false,
    });
  }
  return recordings.map((recording, index) => {
    if (timing === 'none' || index === 0) return 0;
    const previous = receivedAt(recordings[index - 1]);
    const current = receivedAt(recording);
    if (previous === undefined || current === undefined) return 0;
    return Math.min(Math.max(current - previous, 0) / speed, maxDelayMs);
  });
}

/**
 * Deliver `recordings` in order through `send`, after the waits
 * {@link replayDelays} gives. `send` re-signs each body; it is told whether the
 * original bytes had non-ASCII characters escaped, when the recording says.
 */
export async function replayRecordings(
  recordings: ReadonlyArray<RecordedWebhook>,
  options: ReplayOptions,
  send: (recording: RecordedWebhook) => Promise<DeliveryResult>,
): Promise<DeliveryResult[]> {
  const delays = replayDelays(recordings, options);
  const results: DeliveryResult[] = [];
  for (const [index, recording] of recordings.entries()) {
    await wait(delays[index] ?? 0);
    results.push(await send(recording));
  }
  return results;
}

/** Resolve after `ms` milliseconds, or at once for 0. */
export function wait(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function receivedAt(recording: RecordedWebhook | undefined): number | undefined {
  const value = recording?.meta.receivedAt;
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}
