import { classifyMetaError, META_ERROR_CODES } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import {
  CATEGORY_GUIDANCE,
  ERROR_NOTES,
  type ErrorNote,
  findErrorNote,
  hintForMetaError,
} from '../src/knowledge/error-notes.js';

describe('category guidance', () => {
  it('covers the six categories, with the classifier’s retry advice', () => {
    const categories = [...new Set(META_ERROR_CODES.map((entry) => entry.category))].sort();
    expect(Object.keys(CATEGORY_GUIDANCE).sort()).toEqual(categories);
    for (const entry of META_ERROR_CODES) {
      if (entry.code === 131048 || entry.code === 133016) continue;
      expect(CATEGORY_GUIDANCE[entry.category].retryable, String(entry.code)).toBe(
        classifyMetaError({ code: entry.code }).retryable,
      );
    }
    for (const [category, guidance] of Object.entries(CATEGORY_GUIDANCE)) {
      expect(guidance.category).toBe(category);
      expect(guidance.meaning).not.toBe('');
      expect(guidance.whatToDo).not.toBe('');
    }
  });
});

describe('finding a note', () => {
  const notes = ERROR_NOTES as Map<string, ErrorNote>;
  const withNotes = (entries: Array<[string, ErrorNote]>, run: () => void) => {
    const saved = new Map(notes);
    for (const [key, note] of entries) notes.set(key, note);
    try {
      run();
    } finally {
      notes.clear();
      for (const [key, note] of saved) notes.set(key, note);
    }
  };
  const note = (hint: string): ErrorNote => ({ title: 't', meaning: 'm', hint });

  it('prefers the code with its subcode, then the code alone', () => {
    withNotes(
      [
        ['100', note('generic')],
        ['100/33', note('specific')],
      ],
      () => {
        expect(findErrorNote(100, 33)?.hint).toBe('specific');
        expect(findErrorNote(100, 2)?.hint).toBe('generic');
        expect(findErrorNote(100)?.hint).toBe('generic');
        expect(findErrorNote(999)).toBeUndefined();
      },
    );
  });

  it('falls back to the category’s advice when there is no note', () => {
    withNotes([['131047', note('Send a template.')]], () => {
      expect(hintForMetaError(131047, undefined, 'recipient')).toBe('Send a template.');
      expect(hintForMetaError(999999, undefined, 'permanent')).toBe(
        CATEGORY_GUIDANCE.permanent.whatToDo,
      );
    });
  });
});
