import { LIMITS } from '@mynakit/cloud-api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROMPT_NAMES } from '../src/index.js';
import { ERROR_NOTES } from '../src/knowledge/error-notes.js';
import { diagnoseText } from '../src/prompts/diagnose.js';
import { DRAFT_DEFAULT_LANGUAGE, draftTemplateText } from '../src/prompts/draft-template.js';
import { limitsContent } from '../src/resources/index.js';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets } from './support/secrets.js';

let harness: Harness;
beforeAll(async () => {
  harness = await startHarness();
});
afterAll(async () => {
  await harness.close();
});

/** Get a prompt, check it holds no secret, and return its messages. */
async function get(name: string, args: Record<string, string>) {
  const result = await harness.getPrompt(name, args);
  expectNoSecrets(result);
  return result;
}

/** The text of the first message. */
async function textOf(name: string, args: Record<string, string>): Promise<string> {
  const { messages } = await get(name, args);
  const [first] = messages;
  expect(first?.role).toBe('user');
  if (first?.content.type !== 'text') throw new Error('expected a text message first');
  return first.content.text;
}

/** The JSON-RPC error code a rejected call carries. */
async function errorCode(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => 'resolved',
    (error: unknown) => (error as { code?: unknown }).code,
  );
}

describe('the prompt list', () => {
  it('names both prompts with their arguments and which are required', async () => {
    const { prompts } = await harness.client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual([...PROMPT_NAMES]);
    const args = Object.fromEntries(
      prompts.map((prompt) => [
        prompt.name,
        (prompt.arguments ?? []).map((arg) => [arg.name, arg.required === true]),
      ]),
    );
    expect(args).toEqual({
      draft_template: [
        ['purpose', true],
        ['category', false],
        ['language', false],
        ['parameterFormat', false],
        ['buttons', false],
      ],
      diagnose_failed_send: [
        ['code', true],
        ['subcode', false],
        ['details', false],
        ['tool', false],
      ],
    });
    for (const prompt of prompts) {
      expect(prompt.title).toBeTruthy();
      expect(prompt.description).toBeTruthy();
    }
  });
});

describe('draft_template', () => {
  it('asks for a create_template input that follows every template rule', async () => {
    const text = await textOf('draft_template', { purpose: 'tell a customer their order shipped' });
    expect(text).toContain('tell a customer their order shipped');
    expect(text).toContain('create_template');
    expect(text).toContain(`"language": "${DRAFT_DEFAULT_LANGUAGE}"`);
    const rules = [
      'lowercase letters, digits and underscores',
      `at most ${LIMITS.templateName} characters`,
      'Never mix positional and named variables',
      'example value for every variable',
      'at the end of its URL',
      'The BUTTONS component comes last',
      'call list_templates',
      'edit_template rather than creating it again',
      'call create_template only after the user approves',
    ];
    for (const rule of rules) expect(text, rule).toContain(rule);
    expect(text).toContain('Choose the category');
    for (const category of ['MARKETING', 'UTILITY', 'AUTHENTICATION']) {
      expect(text).toContain(category);
    }
  });

  it('embeds the limits resource', async () => {
    const { messages } = await get('draft_template', { purpose: 'a receipt' });
    expect(messages).toHaveLength(2);
    const resource = messages[1];
    expect(resource?.role).toBe('user');
    expect(resource?.content).toMatchObject({
      type: 'resource',
      resource: { uri: 'myna://limits', mimeType: 'application/json' },
    });
    if (resource?.content.type !== 'resource' || !('text' in resource.content.resource)) {
      throw new Error('expected an embedded text resource');
    }
    expect(JSON.parse(resource.content.resource.text)).toEqual(limitsContent(harness.runtime.ctx));
  });

  it('follows the category, language, variable format and buttons asked for', async () => {
    const text = await textOf('draft_template', {
      purpose: 'a seasonal offer',
      category: 'marketing',
      language: 'pt_BR',
      parameterFormat: 'named',
      buttons: 'one link to the offer page',
    });
    expect(text).toContain('Category: MARKETING');
    expect(text).not.toContain('Choose the category');
    expect(text).toContain('"language": "pt_BR"');
    expect(text).toContain('"parameter_format": "NAMED"');
    expect(text).toContain('body_text_named_params');
    expect(text).toContain('Never mix named and positional variables');
    expect(text).toContain('Buttons wanted: one link to the offer page');
  });

  it('describes the fixed shape of an authentication template', () => {
    const text = draftTemplateText({ purpose: 'a login code', category: 'authentication' });
    expect(text).toContain('one-time passcodes only');
    expect(text).toContain('"parameter_format": "POSITIONAL"');
  });

  it('refuses an unknown category, or no purpose, with invalid params', async () => {
    expect(
      await errorCode(harness.getPrompt('draft_template', { purpose: 'x', category: 'promo' })),
    ).toBe(-32602);
    expect(await errorCode(harness.getPrompt('draft_template', {}))).toBe(-32602);
  });
});

describe('diagnose_failed_send', () => {
  it('explains 131047: recipient, not retryable, the 24-hour window', async () => {
    const text = await textOf('diagnose_failed_send', { code: '131047', tool: 'send_text' });
    expect(text).toContain('Meta error 131047');
    expect(text).toContain('(send_text)');
    expect(text).toContain('Category: recipient');
    expect(text).toContain('Retryable: no');
    expect(text).toContain('Myna’s table knows code 131047');
    expect(text).toContain('24 hours');
    expect(text).toContain('send_template');
    expect(text).toContain('delivery_unknown is never resent automatically');
  });

  it('says when a code is not in Myna’s table, and calls it permanent', async () => {
    const text = await textOf('diagnose_failed_send', { code: '999999' });
    expect(text).toContain('Category: permanent');
    expect(text).toContain('Code 999999 is not in Myna’s table');
    expect(text).toContain('Retryable: no');
    expect(text).toContain('Myna has no note on this code');
    expect(text).toContain('doctor');
  });

  it('says a retryable code may succeed later', async () => {
    const text = await textOf('diagnose_failed_send', { code: '130429' });
    expect(text).toContain('Category: rate_limit');
    expect(text).toContain('Retryable: yes');
  });

  it('uses the subcode’s note and repeats Meta’s details', async () => {
    const text = await textOf('diagnose_failed_send', {
      code: '100',
      subcode: '33',
      details: 'Unsupported post request.',
    });
    expect(text).toContain('Meta error 100/33');
    expect(text).toContain('Meta’s details: Unsupported post request.');
    expect(text).toContain(ERROR_NOTES.get('100/33')?.hint ?? 'missing');
    expect(text).not.toContain(ERROR_NOTES.get('100')?.hint ?? 'missing');
  });

  it('names the next tool calls for each category', () => {
    expect(diagnoseText({ code: '190' })).toContain('- doctor:');
    expect(diagnoseText({ code: '132001' })).toContain('- list_templates:');
    expect(diagnoseText({ code: '132000' })).toContain('- get_template:');
    expect(diagnoseText({ code: '131048' })).toContain('- get_phone_number:');
  });

  it('contains the hint of every code it has a note for', async () => {
    for (const [key, note] of ERROR_NOTES) {
      const [code = '', subcode] = key.split('/');
      const text = await textOf('diagnose_failed_send', {
        code,
        ...(subcode === undefined ? {} : { subcode }),
      });
      expect(text, key).toContain(note.hint);
      expect(text, key).toContain(note.title);
    }
  });

  it('refuses a code that is not digits with invalid params', async () => {
    expect(await errorCode(harness.getPrompt('diagnose_failed_send', { code: '13a' }))).toBe(
      -32602,
    );
    expect(
      await errorCode(harness.getPrompt('diagnose_failed_send', { code: '100', subcode: 'x' })),
    ).toBe(-32602);
  });
});
