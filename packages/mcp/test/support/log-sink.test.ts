import { describe, expect, it } from 'vitest';
import { createLogSink } from './log-sink.js';

describe('the log sink', () => {
  it('collects lines in order, finds them, and forgets them', () => {
    const sink = createLogSink();
    const { write } = sink;
    write('myna-mcp info: tool doctor ok 3ms');
    write('myna-mcp warn: no allow list');
    expect(sink.lines).toHaveLength(2);
    expect(sink.matching('warn:')).toEqual(['myna-mcp warn: no allow list']);
    expect(sink.matching(/tool \w+ ok/)).toEqual(['myna-mcp info: tool doctor ok 3ms']);
    sink.clear();
    expect(sink.lines).toEqual([]);
  });
});
