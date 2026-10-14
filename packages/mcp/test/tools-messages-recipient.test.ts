import { afterEach, describe, expect, it } from 'vitest';
import { findErrorNote } from '../src/knowledge/error-notes.js';
import { type AnyToolDefinition, callTool } from '../src/registry.js';
import { ToolFailure } from '../src/results.js';
import { toSendBase, toSendTarget } from '../src/tools/inputs.js';
import { sendTextTool, toSendReactionInput, toSendTextInput } from '../src/tools/messages.js';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets } from './support/secrets.js';

const TO = '15550001111';
const USER = 'US.abc123';
const OTHER_USER = 'GB.ENT.xyz789';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness !== undefined) expectNoSecrets(harness.logs.lines);
  await harness?.close();
  harness = undefined;
});

/** The `ToolFailure` a function throws. */
function failureOf(run: () => unknown): ToolFailure {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ToolFailure);
    return error as ToolFailure;
  }
  throw new Error('expected a ToolFailure');
}

describe('toSendTarget', () => {
  it('returns the one field the call named, as given', () => {
    expect(toSendTarget({ to: '+1 555' })).toEqual({ to: '+1 555' });
    expect(toSendTarget({ recipient: USER })).toEqual({ recipient: USER });
    expect(toSendTarget({ to: TO, recipient: undefined })).toEqual({ to: TO });
  });

  it.each([
    ['neither', {}, 'a phone number in to, or a business-scoped user id in recipient'],
    ['both', { to: TO, recipient: USER }, 'not both'],
  ])('throws a validation failure for %s, naming both fields', (_why, input, rule) => {
    const failure = failureOf(() => toSendTarget(input));
    expect(failure.kind).toBe('validation');
    expect(failure.message).toContain('exactly one of to and recipient');
    expect(failure.message).toContain(rule);
    expect(failure.issues).toEqual([{ path: ['to'], message: failure.message }]);
  });
});

describe('toSendBase', () => {
  it('returns the target as given, with the reply and callback data that were given', () => {
    expect(toSendBase({ to: TO })).toEqual({ to: TO });
    expect(toSendBase({ recipient: USER, replyTo: 'wamid.Q', callbackData: 'order-7' })).toEqual({
      recipient: USER,
      replyTo: 'wamid.Q',
      callbackData: 'order-7',
    });
    expect(toSendBase({ to: TO, replyTo: undefined, callbackData: undefined })).toEqual({ to: TO });
  });

  it('throws a validation failure on neither and on both', () => {
    for (const input of [{}, { callbackData: 'x' }, { to: TO, recipient: USER }]) {
      expect(failureOf(() => toSendBase(input)).kind).toBe('validation');
    }
  });

  it('feeds the mappers, which carry the target to the helper’s input', () => {
    expect(toSendTextInput({ recipient: USER, body: 'Hi' })).toEqual({
      recipient: USER,
      body: 'Hi',
    });
    expect(toSendTextInput({ to: TO, body: 'Hi', previewUrl: true })).toEqual({
      to: TO,
      body: 'Hi',
      previewUrl: true,
    });
    expect(toSendReactionInput({ recipient: USER, messageId: 'wamid.R', emoji: '👍' })).toEqual({
      recipient: USER,
      messageId: 'wamid.R',
      emoji: '👍',
    });
    expect(failureOf(() => toSendReactionInput({ messageId: 'w', emoji: '👍' })).kind).toBe(
      'validation',
    );
    expect(
      failureOf(() => toSendReactionInput({ to: TO, recipient: USER, messageId: 'w', emoji: '👍' }))
        .kind,
    ).toBe('validation');
  });
});

describe('the allow list on a send by recipient', () => {
  const send = (recipient: string) => harness?.call('send_text', { recipient, body: 'Hi' });

  it('refuses a user id that is not on the list with recipient_not_allowed, and makes no request', async () => {
    harness = await startHarness({
      live: true,
      server: { allowedRecipients: [USER, TO] },
    });
    const refused = await send(OTHER_USER);
    expect(refused?.json).toMatchObject({
      error: { kind: 'recipient_not_allowed', deliveryUnknown: false, retryable: false },
    });
    expect(refused?.summary).toContain('MYNA_MCP_ALLOWED_RECIPIENTS');
    expect(harness.graph.requests).toEqual([]);
    expect(harness.runtime.ctx.sendWindow.used).toBe(0);
  });

  it('accepts a listed user id, whole and with its case', async () => {
    harness = await startHarness({ live: true, server: { allowedRecipients: [USER] } });
    expect((await send(USER))?.isError).toBe(false);
    expect((await send('US.ABC123'))?.json).toMatchObject({
      error: { kind: 'recipient_not_allowed' },
    });
    expect((await send('US.abc12'))?.json).toMatchObject({
      error: { kind: 'recipient_not_allowed' },
    });
    expect(harness.graph.requests).toHaveLength(1);
    expect(harness.runtime.ctx.sendWindow.used).toBe(1);
  });

  it('keeps phones and user ids apart: a phone entry does not allow a user id, nor the reverse', async () => {
    harness = await startHarness({ live: true, server: { allowedRecipients: [TO] } });
    expect((await send(USER))?.json).toMatchObject({ error: { kind: 'recipient_not_allowed' } });
    expect((await harness.call('send_text', { to: TO, body: 'Hi' })).isError).toBe(false);
    await harness.close();

    harness = await startHarness({ live: true, server: { allowedRecipients: [USER] } });
    const byPhone = await harness.call('send_text', { to: TO, body: 'Hi' });
    expect(byPhone.json).toMatchObject({ error: { kind: 'recipient_not_allowed' } });
    expect(harness.graph.requests).toEqual([]);
  });

  it('applies to every send tool, send_reaction included', async () => {
    harness = await startHarness({ live: true, server: { allowedRecipients: [USER] } });
    const outcome = await harness.call('send_reaction', {
      recipient: OTHER_USER,
      messageId: 'wamid.R',
      emoji: '👍',
    });
    expect(outcome.json).toMatchObject({ error: { kind: 'recipient_not_allowed' } });
    expect(harness.graph.requests).toEqual([]);
  });
});

describe('the exactly-one rule when a call skips the schema', () => {
  const call = (input: unknown) => {
    if (harness === undefined) throw new Error('no harness');
    return callTool(
      harness.runtime.ctx,
      sendTextTool as AnyToolDefinition,
      input,
      new AbortController().signal,
    );
  };
  const errorOf = (result: Awaited<ReturnType<typeof call>>) =>
    (JSON.parse((result.content[1] as { text: string }).text) as { error: Record<string, unknown> })
      .error;

  it.each([
    ['neither', { body: 'Hi' }],
    ['both', { to: TO, recipient: USER, body: 'Hi' }],
  ])(
    'refuses %s with a validation failure, before the allow list, the window and any request',
    async (_why, input) => {
      harness = await startHarness({ live: true, server: { allowedRecipients: [USER, TO] } });
      const result = await call(input);
      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error).toMatchObject({ kind: 'validation', deliveryUnknown: false, retryable: false });
      expect(String(error.message)).toContain('exactly one of to and recipient');
      expect(harness.graph.requests).toEqual([]);
      expect(harness.runtime.ctx.sendWindow.used).toBe(0);
    },
  );

  it('refuses a recipient that is not a string, and still answers an unlisted one', async () => {
    harness = await startHarness({ live: true, server: { allowedRecipients: [USER] } });
    expect(errorOf(await call({ recipient: 7, body: 'Hi' }))).toMatchObject({ kind: 'validation' });
    expect(errorOf(await call({ recipient: OTHER_USER, body: 'Hi' }))).toMatchObject({
      kind: 'recipient_not_allowed',
    });
    expect((await call({ recipient: USER, body: 'Hi' })).isError).not.toBe(true);
    expect(harness.graph.requests).toHaveLength(1);
  });

  it('checks the same rule with no allow list set', async () => {
    harness = await startHarness({ live: true });
    expect(errorOf(await call({ body: 'Hi' }))).toMatchObject({ kind: 'validation' });
    expect(harness.graph.requests).toEqual([]);
  });
});

describe('the send result', () => {
  it('echoes to and the WhatsApp id for a send by phone, in live mode', async () => {
    harness = await startHarness({ live: true });
    const outcome = await harness.call('send_text', { to: `+${TO}`, body: 'Hi' });
    expect(outcome.structured).toMatchObject({
      mode: 'live',
      accepted: true,
      to: `+${TO}`,
      waId: TO,
    });
    expect(outcome.structured).not.toHaveProperty('recipient');
    expect(outcome.structured).not.toHaveProperty('userId');
  });

  it('echoes recipient and the user id Meta reported, and no phone fields, for a send by user id', async () => {
    harness = await startHarness({ live: true });
    const outcome = await harness.call('send_text', { recipient: USER, body: 'Hi' });
    expect(outcome.structured).toMatchObject({
      mode: 'live',
      accepted: true,
      recipient: USER,
      userId: USER,
    });
    expect(outcome.structured).not.toHaveProperty('to');
    expect(outcome.structured).not.toHaveProperty('waId');
    expect(outcome.json).toEqual(outcome.structured);
  });

  it('gives a dry-run send_text by recipient a userId and no waId', async () => {
    harness = await startHarness();
    const outcome = await harness.call('send_text', { recipient: OTHER_USER, body: 'Hi' });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toMatchObject({
      mode: 'dry_run',
      recipient: OTHER_USER,
      userId: OTHER_USER,
    });
    expect(outcome.structured).not.toHaveProperty('waId');
    expect(outcome.summary.startsWith('[dry run] ')).toBe(true);
  });
});

describe('an authentication template sent by recipient in the dry run', () => {
  it('is refused with Meta’s 131062, its note and nothing sent', async () => {
    harness = await startHarness();
    const outcome = await harness.call('send_template', {
      recipient: USER,
      name: 'login_code',
      language: 'en_US',
      body: ['123456'],
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.json).toMatchObject({
      error: {
        kind: 'meta',
        code: 131062,
        category: 'recipient',
        retryable: false,
        deliveryUnknown: false,
        tool: 'send_template',
        mode: 'dry_run',
      },
    });
    const note = findErrorNote(131062);
    expect(note).toBeDefined();
    expect((outcome.json as { error: { hint?: string } }).error.hint).toBe(note?.hint);
    expect(outcome.summary).toContain('Nothing was sent.');
    expect(harness.graph.accepted).toEqual([]);
  });

  it('is accepted by phone', async () => {
    harness = await startHarness();
    const outcome = await harness.call('send_template', {
      to: TO,
      name: 'login_code',
      language: 'en_US',
      body: ['123456'],
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(harness.graph.accepted).toHaveLength(1);
  });

  it('leaves the other seeded templates open to a send by recipient', async () => {
    harness = await startHarness();
    for (const name of ['hello_world', 'seasonal_offer']) {
      const outcome = await harness.call('send_template', {
        recipient: USER,
        name,
        language: 'en_US',
        ...(name === 'seasonal_offer' ? { body: { first_name: 'Asha' } } : {}),
      });
      expect(outcome.isError, `${name}: ${outcome.summary}`).toBe(false);
    }
  });
});

describe('the words the model reads', () => {
  it('state the rule and the authentication-template limit in send_template’s description', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    const description = tools.find((tool) => tool.name === 'send_template')?.description ?? '';
    expect(description).toContain('exactly one');
    expect(description).toContain('recipient');
    expect(description).toContain('131062');
    expect(description).toContain('authentication');
  });
});
