import { notImplemented } from '../internal/not-implemented.js';
import type { MemoryTokenBucketOptions, TakeResult, TokenBucket, TokenRequest } from '../types.js';

/**
 * A {@link TokenBucket} in process memory, exact under an injected clock. For
 * tests and single-process use; several processes each pacing alone would send
 * several times the number's throughput.
 */
export class MemoryTokenBucket implements TokenBucket {
  constructor(options: MemoryTokenBucketOptions = {}) {
    void options;
  }

  async take(request: TokenRequest): Promise<TakeResult> {
    void request;
    return notImplemented('MemoryTokenBucket.take');
  }

  async block(key: string, durationMs: number): Promise<void> {
    void [key, durationMs];
    return notImplemented('MemoryTokenBucket.block');
  }
}
