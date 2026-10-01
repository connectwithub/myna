import type { WebhookEventName } from '@mynakit/webhooks';
import type { BuildInput } from '@mynakit/webhooks/simulator';
import { describe, expectTypeOf, it } from 'vitest';
import type { BUILD_INPUT_FIELDS, SimulatedEventInput } from '../src/tools/simulator.js';

// Checked by `pnpm typecheck`: the flat input of simulate_event and
// simulate_build must reach every field of every builder, with values the
// builder takes, so no option of the simulator is silently missing.

/** The fields the tool lists for each event. */
type Listed = { [N in WebhookEventName]: (typeof BUILD_INPUT_FIELDS)[N][number] };

/** Builder fields the tool does not list, for any event. */
type Missing = {
  [N in WebhookEventName]: Exclude<keyof BuildInput[N], Listed[N]>;
}[WebhookEventName];

/**
 * The events whose listed fields, as the schema parses them, do not fit the
 * builder's input. `message` is left out: it is a string for the error events
 * and an object for `message.edit`, which the tool checks per event.
 */
type Misfits = {
  [N in WebhookEventName]: Omit<Pick<SimulatedEventInput, Listed[N]>, 'message'> extends Omit<
    BuildInput[N],
    'message'
  >
    ? never
    : N;
}[WebhookEventName];

describe('the simulator’s build input', () => {
  it('lists every field of every builder', () => {
    expectTypeOf<Missing>().toEqualTypeOf<never>();
    type WithoutBody = Exclude<
      keyof BuildInput['message.text'],
      Exclude<Listed['message.text'], 'body'>
    >;
    // @ts-expect-error a table without message.text's body misses a field
    expectTypeOf<WithoutBody>().toEqualTypeOf<never>();
  });

  it('parses each field into a value its builder takes', () => {
    expectTypeOf<Misfits>().toEqualTypeOf<never>();
  });
});
