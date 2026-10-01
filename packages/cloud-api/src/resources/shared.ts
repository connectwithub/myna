import type { z } from 'zod';
import { ValidationError } from '../errors/errors.js';

/**
 * Parse input with a schema, or throw `ValidationError` carrying Zod's issue
 * paths. Used before every request, so invalid input never reaches the network.
 */
export function parseOrThrow<S extends z.ZodType>(
  schema: S,
  value: unknown,
  message: string,
): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError(
      message,
      result.error.issues.map((i) => ({ path: i.path, message: i.message })),
    );
  }
  return result.data;
}
