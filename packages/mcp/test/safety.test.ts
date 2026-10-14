import * as fs from 'node:fs/promises';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  normaliseAllowListEntry,
  normaliseAllowListUserId,
  parseAllowList,
  splitList,
} from '../src/safety/allow-list.js';
import {
  ConcurrencyGate,
  Deadline,
  DeadlineExceeded,
  SEND_WINDOW_MS,
  SendWindow,
} from '../src/safety/gates.js';
import { isLoopbackBindHost, isLoopbackUrl } from '../src/safety/loopback.js';
import {
  isInsideRoot,
  relativeToRoot,
  resolveExistingPath,
  resolveNewFilePath,
  resolveRoot,
} from '../src/safety/paths.js';
import { createRedactor, REDACTED } from '../src/safety/redact.js';
import { type Harness, startHarness } from './support/harness.js';
import { APP_SECRET_CANARY, expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

// Watch the calls that read file content, to prove that a refused path is never read.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), open: vi.fn(actual.open) };
});

describe('the allow list', () => {
  it('normalises an entry to digits', () => {
    expect(normaliseAllowListEntry('+1 (555) 000-1111')).toBe('15550001111');
    expect(normaliseAllowListEntry('15550001111')).toBe('15550001111');
    expect(normaliseAllowListEntry('123456')).toBe('123456');
    expect(normaliseAllowListEntry('12345678901234567890')).toBe('12345678901234567890');
  });

  it('rejects an entry that is not 6 to 20 digits', () => {
    for (const entry of [
      'abc',
      '12345',
      '123456789012345678901',
      '++15550001111',
      '1555.000',
      '',
    ]) {
      expect(normaliseAllowListEntry(entry), entry).toBeUndefined();
    }
  });

  it('splits a comma-separated value into trimmed items', () => {
    expect(splitList(' a, b ,,c ')).toEqual(['a', 'b', 'c']);
    expect(splitList(' , ')).toEqual([]);
  });

  it('folds duplicates and keeps the order', () => {
    const { allowList, issues } = parseAllowList(['15550002222', '+1 555 000 1111', '15550002222']);
    expect(issues).toEqual([]);
    expect(allowList?.phones).toEqual(['15550002222', '15550001111']);
    expect(allowList?.userIds).toEqual([]);
  });

  it('allows `to` with or without a leading +, and nothing looser', () => {
    const { allowList } = parseAllowList(['+1 (555) 000-1111']);
    expect(allowList?.allows({ to: '15550001111' })).toBe(true);
    expect(allowList?.allows({ to: '+15550001111' })).toBe(true);
    expect(allowList?.allows({ to: ' 15550001111 ' })).toBe(true);
    expect(allowList?.allows({ to: '15550002222' })).toBe(false);
    expect(allowList?.allows({ to: '1 555 000 1111' })).toBe(false);
    expect(allowList?.allows({ to: '5550001111' })).toBe(false);
  });

  it('reports each bad entry at its index, and an empty list at the list', () => {
    expect(parseAllowList(['abc', '15550001111', '1']).issues.map((issue) => issue.path)).toEqual([
      ['allowedRecipients', 0],
      ['allowedRecipients', 2],
    ]);
    expect(parseAllowList([]).issues.map((issue) => issue.path)).toEqual([['allowedRecipients']]);
    expect(parseAllowList([], ['list']).issues.map((issue) => issue.path)).toEqual([['list']]);
  });
});

describe('the allow list with business-scoped user ids', () => {
  it('normalises a user id by trimming it and keeping it whole', () => {
    expect(normaliseAllowListUserId(' US.abc123 ')).toBe('US.abc123');
    expect(normaliseAllowListUserId('GB.ENT.xyz789')).toBe('GB.ENT.xyz789');
    expect(normaliseAllowListUserId(`IN.${'a'.repeat(128)}`)).toBe(`IN.${'a'.repeat(128)}`);
  });

  it.each([
    ['a lowercase country code', 'us.abc123'],
    ['no period', 'USabc123'],
    ['nothing after the period', 'US.'],
    ['a character outside letters and digits', 'US.abc-123'],
    ['more than 128 characters', `US.${'a'.repeat(129)}`],
    ['a phone number', '15550001111'],
    ['an empty entry', ''],
  ])('refuses %s as a user id', (_why, entry) => {
    expect(normaliseAllowListUserId(entry), entry).toBeUndefined();
  });

  it('parses phone and user-id entries together, trimmed, folded and in order', () => {
    const { allowList, issues } = parseAllowList([
      ' US.abc123 ',
      '+1 (555) 000-1111',
      'GB.ENT.xyz789',
      'US.abc123',
      '15550001111',
    ]);
    expect(issues).toEqual([]);
    expect(allowList?.phones).toEqual(['15550001111']);
    expect(allowList?.userIds).toEqual(['US.abc123', 'GB.ENT.xyz789']);
  });

  it('points at a lowercase user id by index, and never repeats an entry', () => {
    const { allowList, issues } = parseAllowList([
      'US.abc123',
      'us.secretvalue',
      '15550001111',
      'no.good',
    ]);
    expect(allowList).toBeUndefined();
    expect(issues.map((issue) => issue.path)).toEqual([
      ['allowedRecipients', 1],
      ['allowedRecipients', 3],
    ]);
    for (const issue of issues) {
      expect(issue.message).not.toContain('secretvalue');
      expect(issue.message).not.toContain('no.good');
    }
  });

  it('allows `recipient` against user ids, whole and case-sensitive, and `to` against phones', () => {
    const { allowList } = parseAllowList(['US.abc123', 'GB.ENT.xyz789', '+1 (555) 000-1111']);
    expect(allowList?.allows({ recipient: 'US.abc123' })).toBe(true);
    expect(allowList?.allows({ recipient: ' US.abc123 ' })).toBe(true);
    expect(allowList?.allows({ recipient: 'GB.ENT.xyz789' })).toBe(true);
    expect(allowList?.allows({ recipient: 'US.ABC123' })).toBe(false);
    expect(allowList?.allows({ recipient: 'US.abc12' })).toBe(false);
    expect(allowList?.allows({ recipient: 'GB.xyz789' })).toBe(false);
    expect(allowList?.allows({ to: '15550001111' })).toBe(true);
  });

  it('keeps the two lists apart: a phone is not a user id, and a user id is not a phone', () => {
    const phones = parseAllowList(['15550001111']).allowList;
    expect(phones?.allows({ recipient: '15550001111' })).toBe(false);
    const userIds = parseAllowList(['US.abc123']).allowList;
    expect(userIds?.allows({ to: 'US.abc123' })).toBe(false);
    expect(userIds?.allows({ to: '15550001111' })).toBe(false);
  });

  it('never allows a target that names neither or both', () => {
    const { allowList } = parseAllowList(['US.abc123', '15550001111']);
    expect(allowList?.allows({} as never)).toBe(false);
    expect(allowList?.allows({ to: '15550001111', recipient: 'US.abc123' } as never)).toBe(false);
  });

  it('is frozen, with frozen lists', () => {
    const { allowList } = parseAllowList(['US.abc123', '15550001111']);
    expect(Object.isFrozen(allowList)).toBe(true);
    expect(Object.isFrozen(allowList?.phones)).toBe(true);
    expect(Object.isFrozen(allowList?.userIds)).toBe(true);
  });
});

describe('the redactor', () => {
  const redactor = createRedactor([TOKEN_CANARY, APP_SECRET_CANARY, undefined, '']);

  it('replaces a secret inside a longer string', () => {
    expect(redactor.text(`Bearer ${TOKEN_CANARY} and ${APP_SECRET_CANARY}.`)).toBe(
      `Bearer ${REDACTED} and ${REDACTED}.`,
    );
  });

  it('replaces secrets in nested structured content, keys included, without changing the input', () => {
    const input = {
      mode: 'live',
      nested: [{ note: `token=${TOKEN_CANARY}` }, 3, null, true],
      [APP_SECRET_CANARY]: 'key',
    };
    const copy = redactor.value(input);
    expect(copy).toEqual({
      mode: 'live',
      nested: [{ note: `token=${REDACTED}` }, 3, null, true],
      [REDACTED]: 'key',
    });
    expect(input.nested[0]).toEqual({ note: `token=${TOKEN_CANARY}` });
    expectNoSecrets(copy);
  });

  it('replaces a secret in an error message', () => {
    const error = new Error(`Request failed for ${TOKEN_CANARY}`);
    expect(redactor.text(error.message)).toBe(`Request failed for ${REDACTED}`);
  });

  it('catches the JSON-escaped and URL-encoded forms of a secret', () => {
    const quoted = createRedactor(['se"cr/et value']);
    expect(quoted.text(JSON.stringify({ secret: 'se"cr/et value' }))).toBe(
      `{"secret":"${REDACTED}"}`,
    );
    expect(quoted.text(`?q=${encodeURIComponent('se"cr/et value')}`)).toBe(`?q=${REDACTED}`);
  });

  it('copes with cycles and leaves other objects alone', () => {
    const cyclic: Record<string, unknown> = { text: TOKEN_CANARY };
    cyclic.self = cyclic;
    const copy = redactor.value(cyclic) as Record<string, unknown>;
    expect(copy.text).toBe(REDACTED);
    expect(copy.self).toBe(copy);
    const date = new Date(0);
    expect(redactor.value({ date }).date).toBe(date);
  });

  it('does nothing without secrets', () => {
    const none = createRedactor([undefined]);
    const value = { a: 'b' };
    expect(none.value(value)).toBe(value);
    expect(none.text('plain')).toBe('plain');
  });
});

describe('loopback checks', () => {
  it('accepts http and https URLs on this machine only', () => {
    for (const url of [
      'http://localhost:3000/webhook',
      'https://LOCALHOST/x',
      'http://127.0.0.1:8080',
      'http://127.12.0.3/hook',
      'http://[::1]:9000/hook',
    ]) {
      expect(isLoopbackUrl(url), url).toBe(true);
    }
    for (const url of [
      'http://example.com/hook',
      'http://128.0.0.1/',
      'http://127.0.0.1.example.com/',
      'http://0.0.0.0:3000',
      'ftp://localhost/x',
      'not a url',
      'http://127.0.0.256/',
    ]) {
      expect(isLoopbackUrl(url), url).toBe(false);
    }
  });

  it('accepts the three loopback bind hosts only', () => {
    expect(['127.0.0.1', '::1', 'localhost'].every(isLoopbackBindHost)).toBe(true);
    expect(['0.0.0.0', '127.0.0.2', '', '::'].some(isLoopbackBindHost)).toBe(false);
  });
});

describe('paths under the root', () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'myna-mcp-paths-')));
    root = join(base, 'root');
    outside = join(base, 'outside');
    await mkdir(join(root, 'out'), { recursive: true });
    await mkdir(outside);
    await writeFile(join(root, 'image.png'), 'png');
    await writeFile(join(outside, 'outside.png'), 'secret');
    await writeFile(join(root, 'out', 'existing.pdf'), 'pdf');
    await symlink(join(outside, 'outside.png'), join(root, 'link.png'));
    await symlink(outside, join(root, 'linked-dir'));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('resolves a relative or absolute path inside the root', async () => {
    expect(await resolveExistingPath(root, 'image.png')).toEqual({
      absolute: join(root, 'image.png'),
      relative: 'image.png',
    });
    expect((await resolveExistingPath(root, join(root, 'out'))).relative).toBe('out');
  });

  it.each([
    ['a .. escape', '../outside/outside.png'],
    ['an absolute path outside', '/etc/passwd'],
    ['a symbolic link that leads out', 'link.png'],
    ['a linked directory that leads out', 'linked-dir/outside.png'],
  ])('refuses %s with path_not_allowed, before reading anything', async (_label, input) => {
    vi.mocked(fs.readFile).mockClear();
    vi.mocked(fs.open).mockClear();
    await expect(resolveExistingPath(root, input)).rejects.toMatchObject({
      kind: 'path_not_allowed',
    });
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(fs.open).not.toHaveBeenCalled();
  });

  it('refuses an empty path or one with a NUL byte', async () => {
    await expect(resolveExistingPath(root, '')).rejects.toMatchObject({ kind: 'path_not_allowed' });
    await expect(resolveExistingPath(root, 'a\0b')).rejects.toMatchObject({
      kind: 'path_not_allowed',
    });
  });

  it('reports a missing file as a file error', async () => {
    await expect(resolveExistingPath(root, 'missing.png')).rejects.toMatchObject({ kind: 'file' });
  });

  it('resolves a new file in an existing directory inside the root', async () => {
    expect(await resolveNewFilePath(root, 'out/doc.pdf')).toEqual({
      absolute: join(root, 'out', 'doc.pdf'),
      relative: 'out/doc.pdf',
    });
  });

  it('never overwrites, never creates directories, and never leaves the root', async () => {
    await expect(resolveNewFilePath(root, 'out/existing.pdf')).rejects.toMatchObject({
      kind: 'file',
    });
    await expect(resolveNewFilePath(root, 'link.png')).rejects.toMatchObject({ kind: 'file' });
    await expect(resolveNewFilePath(root, 'missing/doc.pdf')).rejects.toMatchObject({
      kind: 'file',
    });
    await expect(resolveNewFilePath(root, 'out/')).rejects.toMatchObject({ kind: 'file' });
    await expect(resolveNewFilePath(root, '.')).rejects.toMatchObject({ kind: 'file' });
    await expect(resolveNewFilePath(root, '../outside/new.pdf')).rejects.toMatchObject({
      kind: 'path_not_allowed',
    });
    await expect(resolveNewFilePath(root, 'linked-dir/new.pdf')).rejects.toMatchObject({
      kind: 'path_not_allowed',
    });
  });

  it('resolves the root itself to a real directory', async () => {
    expect(await resolveRoot(join(root, 'out', '..'))).toBe(root);
    await expect(resolveRoot(join(root, 'image.png'))).rejects.toThrow('not a directory');
    await expect(resolveRoot(join(base, 'missing'))).rejects.toThrow();
  });

  it('compares and shows paths relative to the root', () => {
    expect(isInsideRoot('/a/b', '/a/b')).toBe(true);
    expect(isInsideRoot('/a/b', '/a/b/c')).toBe(true);
    expect(isInsideRoot('/a/b', '/a/bc')).toBe(false);
    expect(isInsideRoot('/', '/x')).toBe(true);
    expect(relativeToRoot('/a', '/a/b/c.txt')).toBe('b/c.txt');
  });
});

describe('the send window', () => {
  it('allows the limit in a sliding minute, then says when the next send fits', () => {
    let now = 1_000_000;
    const window = new SendWindow(3, () => now);
    expect([window.take(), window.take()]).toEqual([{ ok: true }, { ok: true }]);
    now += 10_000;
    expect(window.take()).toEqual({ ok: true });
    expect(window.used).toBe(3);
    now += 5_000;
    expect(window.take()).toEqual({ ok: false, retryAfterMs: SEND_WINDOW_MS - 15_000 });
    now = 1_000_000 + SEND_WINDOW_MS;
    expect(window.take()).toEqual({ ok: true });
    expect(window.used).toBe(2);
  });

  it('reads Date.now() by default, so fake timers move it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const window = new SendWindow(1);
      expect(window.take().ok).toBe(true);
      expect(window.take().ok).toBe(false);
      vi.setSystemTime(Date.now() + SEND_WINDOW_MS);
      expect(window.take().ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the concurrency gate', () => {
  it('admits up to the limit and queues the rest in order', async () => {
    const gate = new ConcurrencyGate(2);
    const first = await gate.acquire();
    const second = await gate.acquire();
    const order: string[] = [];
    const third = gate.acquire().then((release) => {
      order.push('third');
      return release;
    });
    const fourth = gate.acquire().then((release) => {
      order.push('fourth');
      return release;
    });
    expect([gate.active, gate.waiting]).toEqual([2, 2]);
    first();
    first();
    (await third)();
    second();
    (await fourth)();
    expect(order).toEqual(['third', 'fourth']);
    expect([gate.active, gate.waiting]).toEqual([0, 0]);
  });

  it('stops waiting when the signal aborts, and refuses an aborted signal at once', async () => {
    const gate = new ConcurrencyGate(1);
    const held = await gate.acquire();
    const controller = new AbortController();
    const waiting = gate.acquire(controller.signal);
    controller.abort(new Error('gave up'));
    await expect(waiting).rejects.toThrow('gave up');
    expect(gate.waiting).toBe(0);
    await expect(gate.acquire(controller.signal)).rejects.toThrow('gave up');
    held();
    expect(gate.active).toBe(0);
  });
});

describe('the deadline', () => {
  it('lets work that finishes in time through', async () => {
    const deadline = new Deadline(1_000);
    await expect(deadline.race(Promise.resolve('done'))).resolves.toBe('done');
    deadline.cancel();
    expect(deadline.expired).toBe(false);
  });

  it('rejects with DeadlineExceeded and aborts its signal when the time is up', async () => {
    const deadline = new Deadline(10);
    await expect(deadline.race(new Promise(() => {}))).rejects.toBeInstanceOf(DeadlineExceeded);
    expect(deadline.expired).toBe(true);
    expect(deadline.signal.reason).toBeInstanceOf(DeadlineExceeded);
    expect(deadline.timeoutMs).toBe(10);
  });

  it('never fires once cancelled', async () => {
    const deadline = new Deadline(5);
    deadline.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deadline.expired).toBe(false);
  });
});

describe('local limits through the tools', () => {
  let harness: Harness | undefined;
  const close = async () => {
    await harness?.close();
    harness = undefined;
  };

  it('refuses the send past the window, with no request, until the window moves', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const h = await startHarness({
        live: true,
        server: { maxSendsPerMinute: 3, allowedRecipients: ['15550001111'] },
      });
      harness = h;
      const send = (to = '15550001111') => h.call('send_text', { to, body: 'Hi' });
      const refused = await send('15550009999');
      expect(refused.json).toMatchObject({ error: { kind: 'recipient_not_allowed' } });
      for (let i = 0; i < 3; i += 1) expect((await send()).isError).toBe(false);
      const requests = h.graph.requests.length;
      const limited = await send();
      expect(limited.isError).toBe(true);
      const error = (
        limited.json as { error: { kind: string; retryAfterMs: number; retryable: boolean } }
      ).error;
      expect(error.kind).toBe('local_rate_limit');
      expect(error.retryable).toBe(true);
      expect(error.retryAfterMs).toBeGreaterThan(0);
      expect(error.retryAfterMs).toBeLessThanOrEqual(60_000);
      expect(h.graph.requests.length).toBe(requests);
      vi.setSystemTime(Date.now() + SEND_WINDOW_MS);
      expect((await send()).isError).toBe(false);
    } finally {
      vi.useRealTimers();
      await close();
    }
  });

  it('keeps Graph calls in flight at or under maxConcurrentCalls', async () => {
    let inFlight = 0;
    let peak = 0;
    let open: () => void = () => {};
    const gateOpen = new Promise<void>((resolve) => {
      open = resolve;
    });
    const holding: typeof fetch = async (input, init) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        await gateOpen;
        return await fetch(input, init);
      } finally {
        inFlight -= 1;
      }
    };
    try {
      harness = await startHarness({
        live: true,
        server: { maxConcurrentCalls: 2, fetch: holding },
      });
      const calls = Array.from({ length: 5 }, (_, i) =>
        harness?.call('send_text', { to: `1555000100${i}`, body: 'Hi' }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(inFlight).toBe(2);
      expect(harness.runtime.ctx.gate.waiting).toBe(3);
      open();
      const results = await Promise.all(calls);
      expect(results.every((result) => result?.isError === false)).toBe(true);
      expect(peak).toBe(2);
      expect(harness.graph.accepted).toHaveLength(5);
    } finally {
      open();
      await close();
    }
  });
});
