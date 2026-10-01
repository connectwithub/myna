import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { ToolFailure } from '../results.js';

/** A path checked against the root: where it is, and how to show it. */
export interface RootedPath {
  /** The absolute path, with symbolic links resolved. */
  readonly absolute: string;
  /** The path relative to the root, with `/` separators, for results. */
  readonly relative: string;
}

/** True when `path` is `root` or inside it. Both must be absolute and normalised. */
export function isInsideRoot(root: string, path: string): boolean {
  if (path === root) return true;
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** `path` relative to `root`, with `/` separators. */
export function relativeToRoot(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

/**
 * Resolve an existing file or directory under `root` (itself a real path). A
 * relative `input` is relative to the root. The path must stay inside the root
 * both as written and once symbolic links are resolved; nothing is read before
 * both checks pass.
 *
 * @throws {ToolFailure} `path_not_allowed` for a path that leads out of the root,
 * and `file` when nothing exists at the path.
 */
export async function resolveExistingPath(root: string, input: string): Promise<RootedPath> {
  const candidate = lexicallyInside(root, input);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (error) {
    throw new ToolFailure('file', `Nothing exists at ${relativeToRoot(root, candidate)}.`, {
      cause: error,
    });
  }
  if (!isInsideRoot(root, real)) throw outside(input);
  return { absolute: real, relative: relativeToRoot(root, real) };
}

/**
 * Resolve a file to create under `root` (itself a real path). Its directory
 * must exist inside the root, since no directory is ever created, and the file
 * itself must not exist yet, since nothing is ever overwritten. The caller still
 * creates the file exclusively, which closes the gap between this check and the write.
 *
 * @throws {ToolFailure} `path_not_allowed` for a path that leads out of the root,
 * and `file` for a missing directory or an existing file.
 */
export async function resolveNewFilePath(root: string, input: string): Promise<RootedPath> {
  const candidate = lexicallyInside(root, input);
  if (candidate === root || input.endsWith('/') || input.endsWith(sep)) {
    throw new ToolFailure('file', 'The path must name a file, not a directory.');
  }
  let directory: string;
  try {
    directory = await realpath(dirname(candidate));
  } catch (error) {
    throw new ToolFailure(
      'file',
      `The directory ${relativeToRoot(root, dirname(candidate)) || '.'} does not exist; no directory is created.`,
      { cause: error },
    );
  }
  if (!isInsideRoot(root, directory)) throw outside(input);
  const target = resolve(directory, basename(candidate));
  const shown = relativeToRoot(root, target);
  if (await exists(target)) {
    throw new ToolFailure('file', `${shown} already exists; nothing is overwritten.`);
  }
  return { absolute: target, relative: shown };
}

/**
 * The root as a real absolute path, checked to be a directory.
 *
 * @throws {Error} when it does not exist or is not a directory.
 */
export async function resolveRoot(root: string): Promise<string> {
  const real = await realpath(resolve(root));
  const info = await lstat(real);
  if (!info.isDirectory()) throw new Error('The root is not a directory.');
  return real;
}

function lexicallyInside(root: string, input: string): string {
  if (typeof input !== 'string' || input === '' || input.includes('\0')) {
    throw new ToolFailure('path_not_allowed', 'The path is empty or not a valid path.');
  }
  const candidate = isAbsolute(input) ? resolve(input) : resolve(root, input);
  if (!isInsideRoot(root, candidate)) throw outside(input);
  return candidate;
}

function outside(input: string): ToolFailure {
  return new ToolFailure(
    'path_not_allowed',
    `The path ${JSON.stringify(input)} leads outside the root directory.`,
    { hint: 'Use a path inside MYNA_MCP_ROOT, or start the server with another --root.' },
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}
