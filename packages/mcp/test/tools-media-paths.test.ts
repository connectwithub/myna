import { mkdir, mkdtemp, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEDIA_TYPES } from '@mynakit/cloud-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

const reads = vi.hoisted(() => ({ paths: [] as string[] }));

// Records every file the tools read, so a test can show that a refused path was never opened.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: ((path: string, ...rest: unknown[]) => {
      reads.paths.push(String(path));
      return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readFile,
  };
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

let base: string;
let root: string;
let outside: string;
let harness: Harness | undefined;

beforeEach(async () => {
  reads.paths.length = 0;
  base = await mkdtemp(join(tmpdir(), 'myna-paths-'));
  root = join(base, 'root');
  outside = join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, 'secret.png'), PNG);
  await symlink(join(outside, 'secret.png'), join(root, 'link.png'));
  await symlink(outside, join(root, 'linkdir'));
  harness = await startHarness({
    live: true,
    fake: { accessToken: TOKEN_CANARY },
    server: { root },
  });
});

afterEach(async () => {
  if (harness !== undefined) expectNoSecrets(harness.logs.lines);
  await harness?.close();
  harness = undefined;
  await rm(base, { recursive: true, force: true });
});

const h = (): Harness => {
  if (harness === undefined) throw new Error('no harness');
  return harness;
};

describe('upload_media paths', () => {
  it.each([
    ['a relative path that climbs out', () => '../outside/secret.png'],
    ['an absolute path outside the root', () => join(outside, 'secret.png')],
    ['a symbolic link inside the root that leads outside', () => 'link.png'],
    ['a path through a symbolic link to a directory outside', () => 'linkdir/secret.png'],
    ['a path with a null byte', () => 'logo.png\0.txt'],
  ])('refuses %s: path_not_allowed, nothing read, no request', async (_why, path) => {
    const outcome = await h().call('upload_media', { mimeType: 'image/png', path: path() });
    expect(outcome.json).toMatchObject({ error: { kind: 'path_not_allowed', retryable: false } });
    expect(reads.paths.filter((read) => read.includes('secret.png'))).toEqual([]);
    expect(h().graph.requests).toEqual([]);
    expectNoSecrets(outcome.result);
  });

  it('does not repeat the real path of the root in what it refuses', async () => {
    const outcome = await h().call('upload_media', {
      mimeType: 'image/png',
      path: join(outside, 'secret.png'),
    });
    expect(JSON.stringify(outcome.result)).not.toContain(root);
  });

  it('reads a file inside the root, and only that file', async () => {
    await writeFile(join(root, 'ok.png'), PNG);
    const outcome = await h().call('upload_media', { mimeType: 'image/png', path: 'ok.png' });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(reads.paths.map((read) => read.replace(/^.*\//, ''))).toEqual(['ok.png']);
  });

  it('never reads a file over its cap', async () => {
    const path = join(root, 'huge.png');
    await writeFile(path, '');
    await truncate(path, MEDIA_TYPES.image.maxBytes + 1);
    const outcome = await h().call('upload_media', { mimeType: 'image/png', path: 'huge.png' });
    expect(outcome.json).toMatchObject({ error: { kind: 'file' } });
    expect(reads.paths).toEqual([]);
    expect(h().graph.requests).toEqual([]);
  });
});

describe('download_media saveTo', () => {
  async function uploaded(): Promise<string> {
    const up = await h().call('upload_media', {
      mimeType: 'application/pdf',
      dataBase64: Buffer.from('%PDF-1.4').toString('base64'),
    });
    return String(up.structured?.mediaId);
  }

  it.each([
    ['a relative path that climbs out', () => '../escaped.pdf'],
    ['an absolute path outside the root', () => join(outside, 'escaped.pdf')],
    [
      'a new file in a directory that is a symbolic link leading outside',
      () => 'linkdir/escaped.pdf',
    ],
    ['a path with a null byte', () => 'doc.pdf\0.txt'],
  ])('refuses %s: path_not_allowed, nothing written, no download', async (_why, saveTo) => {
    const mediaId = await uploaded();
    const before = h().graph.requests.length;
    const outcome = await h().call('download_media', { mediaId, saveTo: saveTo() });
    expect(outcome.json).toMatchObject({ error: { kind: 'path_not_allowed', retryable: false } });
    expect(h().graph.requests).toHaveLength(before);
    expect(await readdir(outside)).toEqual(['secret.png']);
    expect(await readdir(base)).toEqual(['outside', 'root']);
  });

  it('refuses a symbolic link as saveTo, even a dangling one', async () => {
    const mediaId = await uploaded();
    await symlink(join(outside, 'not-there.pdf'), join(root, 'dangling.pdf'));
    const outcome = await h().call('download_media', { mediaId, saveTo: 'dangling.pdf' });
    expect(outcome.json).toMatchObject({ error: { kind: 'file' } });
    expect(await readdir(outside)).toEqual(['secret.png']);
  });

  it('refuses a directory and a trailing slash as saveTo', async () => {
    const mediaId = await uploaded();
    await mkdir(join(root, 'dir'));
    for (const saveTo of ['dir', 'dir/', '.']) {
      const outcome = await h().call('download_media', { mediaId, saveTo });
      expect(outcome.json, saveTo).toMatchObject({ error: { kind: 'file' } });
    }
  });
});
