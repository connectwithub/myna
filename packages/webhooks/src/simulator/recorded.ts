import { isWebhookEventName } from '../events/names.js';
import type { RecordedWebhook } from './types.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const GRAPH_VERSION = /^v\d+\.\d+$/;

/**
 * The first reason `value` is not a {@link RecordedWebhook}, or `undefined` when
 * it is one. Only the format is checked: the `meta` block, and a body that is an
 * object with an `object` string and an `entry` array. Whether the body's items
 * match Meta's schemas is for the contract tests to say.
 *
 * The reason names the field, never its value.
 */
export function recordedWebhookProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return 'expected an object with meta and body';
  const { meta, body } = value;
  if (!isRecord(meta)) return 'meta: expected an object';
  if (typeof meta.recordedOn !== 'string' || !DAY.test(meta.recordedOn)) {
    return 'meta.recordedOn: expected a YYYY-MM-DD date';
  }
  if (
    meta.receivedAt !== undefined &&
    (typeof meta.receivedAt !== 'string' || Number.isNaN(Date.parse(meta.receivedAt)))
  ) {
    return 'meta.receivedAt: expected an ISO 8601 timestamp';
  }
  if (
    meta.graphVersion !== undefined &&
    (typeof meta.graphVersion !== 'string' || !GRAPH_VERSION.test(meta.graphVersion))
  ) {
    return 'meta.graphVersion: expected a version such as v25.0';
  }
  if (meta.events !== undefined) {
    if (!Array.isArray(meta.events)) return 'meta.events: expected an array of event names';
    const bad = meta.events.findIndex((name: unknown) => !isWebhookEventName(name));
    if (bad !== -1) return `meta.events[${bad}]: expected an event name`;
  }
  if (meta.nonAsciiEscaped !== undefined && typeof meta.nonAsciiEscaped !== 'boolean') {
    return 'meta.nonAsciiEscaped: expected a boolean';
  }
  if (!isRecord(body)) return 'body: expected the webhook payload object';
  if (typeof body.object !== 'string') return 'body.object: expected a string';
  if (!Array.isArray(body.entry)) return 'body.entry: expected an array';
  return undefined;
}

/**
 * `value` as a {@link RecordedWebhook}. Throws when the format check fails, with
 * a message that names `source` (usually the file) and the field at fault.
 */
export function parseRecordedWebhook(value: unknown, source: string): RecordedWebhook {
  const problem = recordedWebhookProblem(value);
  if (problem !== undefined) throw new Error(`${source} is not a recorded webhook: ${problem}`);
  return value as RecordedWebhook;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
