import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureDataDirs,
  getCmsDataDir,
  getDbPath,
  getTelemetryDir,
  getUploadsDir,
} from '@/lib/paths';

const WORKSPACE_ROOT = path.resolve(__dirname, '../../..');
const savedEnv = {
  CMS_DATA_DIR: process.env.CMS_DATA_DIR,
  NODE_ENV: process.env.NODE_ENV,
};
const savedCwd = process.cwd();
const tempDirs: string[] = [];

function setEnv(name: 'CMS_DATA_DIR' | 'NODE_ENV', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else (process.env as Record<string, string>)[name] = value;
}

beforeEach(() => {
  setEnv('CMS_DATA_DIR', undefined);
  setEnv('NODE_ENV', 'test');
});

afterEach(() => {
  process.chdir(savedCwd);
  setEnv('CMS_DATA_DIR', savedEnv.CMS_DATA_DIR);
  setEnv('NODE_ENV', savedEnv.NODE_ENV);
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-paths-'));
  tempDirs.push(dir);
  return dir;
}

describe('getCmsDataDir', () => {
  it.each(['./data', 'relative/cms'])('throws for relative CMS_DATA_DIR %s', (rel) => {
    process.env.CMS_DATA_DIR = rel;
    expect(() => getCmsDataDir()).toThrow(/absolute/i);
  });

  it.each(['development', 'test'])('resolves <workspaceRoot>/data in %s', (env) => {
    setEnv('NODE_ENV', env);
    expect(getCmsDataDir()).toBe(path.join(WORKSPACE_ROOT, 'data'));
  });

  it('returns the same dir from repo root and /apps/cms', () => {
    process.chdir(WORKSPACE_ROOT);
    const fromRoot = getCmsDataDir();
    process.chdir(path.join(WORKSPACE_ROOT, 'apps', 'cms'));
    expect(getCmsDataDir()).toBe(fromRoot);
  });

  it('treats blank CMS_DATA_DIR as unset', () => {
    process.env.CMS_DATA_DIR = '   ';
    expect(getCmsDataDir()).toBe(path.join(WORKSPACE_ROOT, 'data'));
  });

  it('returns /var/cms/shared in production when unset', () => {
    setEnv('NODE_ENV', 'production');
    expect(getCmsDataDir()).toBe('/var/cms/shared');
  });

  it('throws when no pnpm-workspace.yaml is found', () => {
    const dir = makeTempDir();
    process.chdir(dir);
    expect(() => getCmsDataDir()).toThrow(/pnpm-workspace\.yaml/);
  });

  it('absolute override updates all four getters', () => {
    const base = path.join(makeTempDir(), 'custom');
    process.env.CMS_DATA_DIR = base;
    expect(getCmsDataDir()).toBe(base);
    expect(getDbPath()).toBe(path.join(base, 'cms.db'));
    expect(getUploadsDir()).toBe(path.join(base, 'uploads'));
    expect(getTelemetryDir()).toBe(path.join(base, 'telemetry'));
  });
});

describe('side effects', () => {
  it('getters create no directory', () => {
    const base = path.join(makeTempDir(), 'missing');
    process.env.CMS_DATA_DIR = base;
    getCmsDataDir();
    getDbPath();
    getUploadsDir();
    getTelemetryDir();
    expect(fs.existsSync(base)).toBe(false);
  });

  it('ensureDataDirs creates base, uploads and telemetry', () => {
    const base = path.join(makeTempDir(), 'a', 'b');
    process.env.CMS_DATA_DIR = base;
    ensureDataDirs();
    expect(fs.statSync(base).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(base, 'uploads')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(base, 'telemetry')).isDirectory()).toBe(true);
  });
});
