import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOOLSETS } from '../src/names.js';
import { type Harness, startHarness } from './support/harness.js';

// These checks cover the message, media, template and account tools together.

const OWN_SOURCES = ['inputs', 'messages', 'media', 'templates', 'account'].map((name) =>
  join(import.meta.dirname, '..', 'src', 'tools', `${name}.ts`),
);

const OWN_TOOLS = [
  ...TOOLSETS.messages,
  ...TOOLSETS.media,
  ...TOOLSETS.templates,
  ...TOOLSETS.account,
] as ReadonlyArray<string>;

describe('the tool sources', () => {
  it('hold no numeric cap: every .max( and .length( reads LIMITS, MEDIA_TYPES or a named bound', async () => {
    for (const file of OWN_SOURCES) {
      const text = await readFile(file, 'utf8');
      const offenders = text.split('\n').filter((line) => /\.(max|length)\(\s*-?\d/.test(line));
      expect(offenders, file).toEqual([]);
    }
  });

  it('carry no trace of how the package was planned or built', async () => {
    for (const file of OWN_SOURCES) {
      const text = await readFile(file, 'utf8');
      expect(text, file).not.toMatch(/\bAT-\d|\bspec \d|\bwave \d|\bstream [a-d]\b/i);
    }
  });
});

interface JsonSchema {
  readonly description?: string;
  readonly properties?: Record<string, JsonSchema>;
  readonly items?: JsonSchema;
  readonly oneOf?: ReadonlyArray<JsonSchema>;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
  readonly additionalProperties?: boolean | JsonSchema;
}

/** Fields that carry Meta’s wire format as cloud-api models it: described as a whole, not inside. */
const WIRE_FORMAT_INPUTS = new Set(['components', 'contacts']);
const WIRE_FORMAT_OUTPUTS = new Set(['components', 'phoneNumber', 'profile', 'template']);

function undescribed(
  schema: JsonSchema,
  path: string,
  wireFormat: ReadonlySet<string>,
  found: string[] = [],
): string[] {
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const here = `${path}.${name}`;
    if (typeof property.description !== 'string' || property.description.trim() === '') {
      found.push(here);
    }
    if (!wireFormat.has(name)) undescribed(property, here, wireFormat, found);
  }
  if (schema.items !== undefined) undescribed(schema.items, `${path}[]`, wireFormat, found);
  for (const member of [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]) {
    undescribed(member, path, wireFormat, found);
  }
  return found;
}

describe('the published tools', () => {
  let harness: Harness;
  let tools: Awaited<ReturnType<Harness['client']['listTools']>>['tools'];

  beforeAll(async () => {
    harness = await startHarness();
    tools = (await harness.client.listTools()).tools.filter((tool) =>
      OWN_TOOLS.includes(tool.name),
    );
  });
  afterAll(async () => {
    await harness.close();
  });

  it('are the 25 tools of the four toolsets', () => {
    expect(tools.map((tool) => tool.name)).toEqual(OWN_TOOLS);
    expect(OWN_TOOLS).toHaveLength(25);
  });

  it('describe every input field to the agent', () => {
    for (const tool of tools) {
      const schema = tool.inputSchema as JsonSchema;
      expect(undescribed(schema, tool.name, WIRE_FORMAT_INPUTS), tool.name).toEqual([]);
    }
  });

  it('describe every output field to the agent', () => {
    for (const tool of tools) {
      const schema = tool.outputSchema as JsonSchema | undefined;
      expect(schema, tool.name).toBeDefined();
      expect(undescribed(schema ?? {}, tool.name, WIRE_FORMAT_OUTPUTS), tool.name).toEqual([]);
    }
  });

  it('have a title and a description of some substance', () => {
    for (const tool of tools) {
      expect(tool.title?.length, tool.name).toBeGreaterThan(0);
      expect(tool.description?.length, tool.name).toBeGreaterThan(40);
      expect(tool.inputSchema.type).toBe('object');
    }
  });

  it('take a recipient, in to or in recipient, on exactly the thirteen send tools', () => {
    const properties = (tool: (typeof tools)[number]) =>
      Object.keys(tool.inputSchema.properties ?? {});
    const withTarget = tools
      .filter((tool) => properties(tool).includes('to') && properties(tool).includes('recipient'))
      .map((tool) => tool.name);
    expect(withTarget).toEqual(TOOLSETS.messages.filter((name) => name !== 'mark_read'));
    expect(withTarget).toHaveLength(13);
    const withOne = tools.filter(
      (tool) => properties(tool).includes('to') !== properties(tool).includes('recipient'),
    );
    expect(withOne).toEqual([]);
  });

  it('leave both recipient fields optional in the JSON Schema, and say exactly one is needed', () => {
    for (const name of TOOLSETS.messages.filter((tool) => tool !== 'mark_read')) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema as JsonSchema & {
        required?: string[];
      };
      expect(schema.required ?? [], name).not.toContain('to');
      expect(schema.required ?? [], name).not.toContain('recipient');
      expect(schema.properties?.to?.description, name).toContain('exactly one of to and recipient');
      expect(schema.properties?.recipient?.description, name).toContain(
        'exactly one of to and recipient',
      );
      expect(schema.properties?.recipient?.description, name).toContain('131062');
    }
  });

  it('declare no additional properties on the tools that take no input', () => {
    for (const name of ['get_phone_number', 'get_business_profile']) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema;
      expect(schema?.additionalProperties, name).toBe(false);
      expect(schema?.properties ?? {}, name).toEqual({});
    }
  });
});
