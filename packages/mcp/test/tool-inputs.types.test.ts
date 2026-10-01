import type { SendTextInput } from '@mynakit/cloud-api';
import { describe, expectTypeOf, it } from 'vitest';
import type { toSendTextInput } from '../src/tools/messages.js';

/** Every key of every member of a union, unlike `keyof`, which keeps only the shared ones. */
type AllKeys<T> = T extends unknown ? keyof T : never;

// Checked by `pnpm typecheck`: a mapper must produce the helper's input, and
// reach every key of it, so no option of the helper is silently missing.

describe('send tool mappers', () => {
  it('map send_text to every field of SendTextInput', () => {
    type Mapped = ReturnType<typeof toSendTextInput>;
    expectTypeOf<Mapped>().toExtend<SendTextInput>();
    expectTypeOf<AllKeys<Mapped>>().toEqualTypeOf<keyof SendTextInput>();
    // @ts-expect-error a mapper that drops previewUrl does not reach every key
    expectTypeOf<AllKeys<Omit<Mapped, 'previewUrl'>>>().toEqualTypeOf<keyof SendTextInput>();
  });
});
