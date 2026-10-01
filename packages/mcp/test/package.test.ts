import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PACKAGE_VERSION } from '../src/version.js';

const packageDir = new URL('..', import.meta.url).pathname;
const repoRoot = join(packageDir, '..', '..');
const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
  name: string;
  version: string;
  type: string;
  sideEffects: boolean;
  engines: Record<string, string>;
  exports: Record<string, unknown>;
  bin: Record<string, string>;
  files: string[];
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

const built = existsSync(join(packageDir, 'dist', 'cli.js'));
const requireBuild = process.env.MYNA_REQUIRE_BUILD === '1';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : [path];
  });
}

describe('the package manifest', () => {
  it('publishes one ESM entry point and the myna-mcp command', () => {
    expect(manifest).toMatchObject({
      name: '@mynakit/mcp',
      type: 'module',
      sideEffects: false,
      engines: { node: '>=22' },
      bin: { 'myna-mcp': './dist/cli.js' },
      files: ['dist'],
    });
    expect(Object.keys(manifest.exports)).toEqual(['.']);
  });

  it('depends on the two Myna packages, the SDK server packages and zod, and nothing else', () => {
    expect(Object.keys(manifest.dependencies).sort()).toEqual([
      '@modelcontextprotocol/node',
      '@modelcontextprotocol/server',
      '@mynakit/cloud-api',
      '@mynakit/webhooks',
      'zod',
    ]);
    expect(manifest.dependencies['@mynakit/cloud-api']).toBe('workspace:^');
    expect(manifest.dependencies['@mynakit/webhooks']).toBe('workspace:^');
    expect(Object.keys(manifest.devDependencies)).toEqual(['@modelcontextprotocol/client']);
  });

  it('reports the version in package.json', () => {
    expect(PACKAGE_VERSION).toBe(manifest.version);
  });
});

describe('the SDK seam', () => {
  it('imports the MCP SDK in one source file only', () => {
    const importers = sourceFiles(join(packageDir, 'src'))
      .filter((file) => /from '@modelcontextprotocol\//.test(readFileSync(file, 'utf8')))
      .map((file) => relative(packageDir, file));
    expect(importers).toEqual(['src/sdk.ts']);
  });

  it('shares one zod with cloud-api and the SDK in the lockfile', () => {
    const lockfile = readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
    const zodVersions = new Set([...lockfile.matchAll(/^ {2}zod@([\d.]+):$/gm)].map((m) => m[1]));
    expect([...zodVersions]).toEqual(['4.6.5']);
    for (const name of ['server', 'node', 'client', 'core']) {
      expect(lockfile).toMatch(new RegExp(`^ {2}'@modelcontextprotocol/${name}@2\\.`, 'm'));
    }
    expect(lockfile).not.toMatch(/^ {2}'@modelcontextprotocol\/sdk@/m);
  });
});

describe.skipIf(!built && !requireBuild)('the build', () => {
  it('writes the library, its declarations and an executable CLI', () => {
    for (const file of ['index.js', 'index.d.ts', 'cli.js']) {
      expect(existsSync(join(packageDir, 'dist', file)), file).toBe(true);
    }
    const cli = readFileSync(join(packageDir, 'dist', 'cli.js'), 'utf8');
    expect(cli.split('\n')[0]).toBe('#!/usr/bin/env node');
  });

  it('declares its dependencies by package name, never by a path into another package', () => {
    const declarations = sourceFiles(join(packageDir, 'dist'))
      .filter((file) => file.endsWith('.d.ts'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    expect(declarations).toMatch(/from '@mynakit\/cloud-api'/);
    expect(declarations).toMatch(/from '@mynakit\/webhooks\/simulator'/);
    expect(declarations).toMatch(/from '@modelcontextprotocol\/server'/);
    expect(declarations).not.toMatch(/from '\.\.\/\.\.\/(cloud-api|webhooks)/);
  });
});
