import { describe, expect, it } from 'vitest';
import { isToolset, TOOL_NAMES, TOOLSET_NAMES, TOOLSETS, toolsetOf } from '../src/names.js';

describe('toolsets', () => {
  it('lists the toolset names in the order of TOOLSETS', () => {
    expect(TOOLSET_NAMES).toEqual(['messages', 'media', 'templates', 'account', 'simulator']);
  });

  it('recognises toolset names and nothing else', () => {
    for (const name of TOOLSET_NAMES) expect(isToolset(name)).toBe(true);
    expect(isToolset('doctor')).toBe(false);
    expect(isToolset('toString')).toBe(false);
    expect(isToolset('Messages')).toBe(false);
  });

  it('finds the toolset of every tool, and none for doctor', () => {
    expect(toolsetOf('doctor')).toBeUndefined();
    for (const name of TOOL_NAMES.slice(1)) {
      const toolset = toolsetOf(name);
      expect(toolset, name).toBeDefined();
      expect(TOOLSETS[toolset ?? 'messages'] as ReadonlyArray<string>).toContain(name);
    }
    expect(toolsetOf('mark_read')).toBe('messages');
    expect(toolsetOf('simulate_loop')).toBe('simulator');
  });
});
