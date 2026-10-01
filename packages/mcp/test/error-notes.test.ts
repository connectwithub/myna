import { classifyMetaError, META_ERROR_CODES } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import {
  CATEGORY_GUIDANCE,
  ERROR_NOTES,
  findErrorNote,
  hintForMetaError,
} from '../src/knowledge/error-notes.js';
import { TOOL_NAMES } from '../src/names.js';

/** The codes the notes must cover at least. */
const REQUIRED = [
  '0',
  '3',
  '4',
  '10',
  '100',
  '100/33',
  '190',
  '368',
  '80007',
  '130429',
  '131000',
  '131005',
  '131008',
  '131026',
  '131030',
  '131031',
  '131042',
  '131047',
  '131048',
  '131049',
  '131050',
  '131051',
  '131052',
  '131053',
  '131056',
  '132000',
  '132001',
  '132005',
  '132007',
  '132012',
  '132015',
  '132016',
  '133010',
];

describe('the error notes', () => {
  it('cover every code of the table, and the codes Myna documents', () => {
    for (const { code } of META_ERROR_CODES) {
      expect(ERROR_NOTES.has(String(code)), String(code)).toBe(true);
    }
    for (const key of REQUIRED) expect(ERROR_NOTES.has(key), key).toBe(true);
  });

  it('are keyed by a code of the table, with an optional subcode', () => {
    const known = new Set(META_ERROR_CODES.map(({ code }) => code));
    for (const key of ERROR_NOTES.keys()) {
      expect(key).toMatch(/^\d+(\/\d+)?$/);
      expect(known.has(Number(key.split('/')[0])), key).toBe(true);
    }
  });

  it('each have a title, a meaning and a hint, all short and distinct', () => {
    const hints = new Set<string>();
    for (const [key, note] of ERROR_NOTES) {
      expect(note.title.length, key).toBeGreaterThan(0);
      expect(note.title.length, key).toBeLessThanOrEqual(60);
      expect(note.meaning.length, key).toBeGreaterThan(0);
      expect(note.hint.length, key).toBeGreaterThan(0);
      expect(note.hint.length, key).toBeLessThanOrEqual(220);
      expect(note.title.endsWith('.'), key).toBe(false);
      expect(note.meaning.endsWith('.'), key).toBe(true);
      expect(note.hint.endsWith('.'), key).toBe(true);
      hints.add(note.hint);
    }
    expect(hints.size).toBe(ERROR_NOTES.size);
  });

  it('name only tools the server has', () => {
    const tools = new Set<string>(TOOL_NAMES);
    const toolLike =
      /\b(?:doctor|(?:send|get|list|create|edit|delete|upload|download|mark|simulate)_[a-z_]+)\b/g;
    for (const [key, note] of ERROR_NOTES) {
      for (const name of `${note.meaning} ${note.hint}`.match(toolLike) ?? []) {
        expect(tools.has(name), `${key}: ${name}`).toBe(true);
      }
    }
  });

  it('say what Meta’s most common development errors call for', () => {
    expect(findErrorNote(131030)?.hint).toContain('allow list');
    expect(findErrorNote(190)?.hint).toContain('invalid or expired');
    expect(findErrorNote(100, 33)?.hint).toContain('WHATSAPP_PHONE_NUMBER_ID');
    expect(findErrorNote(131047)?.hint).toContain('send_template');
    expect(findErrorNote(132001)?.hint).toContain('list_templates');
    expect(findErrorNote(100)?.hint).toContain('edit_template');
  });
});

describe('hintForMetaError', () => {
  it('gives the note of a known code', () => {
    const { category } = classifyMetaError({ code: 131030 });
    expect(hintForMetaError(131030, undefined, category)).toBe(ERROR_NOTES.get('131030')?.hint);
  });

  it('prefers the note of the code and subcode, and falls back to the code’s', () => {
    expect(hintForMetaError(100, 33, 'permanent')).toBe(ERROR_NOTES.get('100/33')?.hint);
    expect(hintForMetaError(100, 2_388_023, 'permanent')).toBe(ERROR_NOTES.get('100')?.hint);
  });

  it('gives the category’s guidance for a code without a note', () => {
    const { category } = classifyMetaError({ code: 999_999 });
    expect(category).toBe('permanent');
    expect(hintForMetaError(999_999, undefined, category)).toBe(
      CATEGORY_GUIDANCE.permanent.whatToDo,
    );
    expect(hintForMetaError(999_999, undefined, 'rate_limit')).toBe(
      CATEGORY_GUIDANCE.rate_limit.whatToDo,
    );
  });
});
