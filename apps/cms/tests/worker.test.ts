import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calculateRecommendedWorkers,
  getRecommendedWorkers,
  getWorkerInfo,
} from '@/lib/worker';

const KEYS = ['PORT', 'WORKER_INDEX', 'WORKER_TOTAL', 'CMS_WORKERS', 'WEB_CONCURRENCY'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

// Small deterministic PRNG so generated cases are reproducible without extra dependencies.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('getWorkerInfo', () => {
  it('returns defaults when env is unset', () => {
    expect(getWorkerInfo()).toEqual({
      port: 3000,
      workerIndex: 0,
      workerTotal: 1,
      isPrimaryWriter: true,
    });
  });

  it('treats empty env values as unset', () => {
    process.env.PORT = '';
    process.env.WORKER_INDEX = '';
    process.env.WORKER_TOTAL = '';
    expect(getWorkerInfo().port).toBe(3000);
  });

  it('parses a multi-worker env and flags non-primary writers', () => {
    process.env.PORT = '3012';
    process.env.WORKER_INDEX = '2';
    process.env.WORKER_TOTAL = '4';
    expect(getWorkerInfo()).toEqual({
      port: 3012,
      workerIndex: 2,
      workerTotal: 4,
      isPrimaryWriter: false,
    });
    process.env.WORKER_INDEX = '0';
    expect(getWorkerInfo().isPrimaryWriter).toBe(true);
  });

  it.each(['0', '65536', '-1', 'abc', '3000abc', '3000.5'])('rejects PORT=%s', (value) => {
    process.env.PORT = value;
    expect(() => getWorkerInfo()).toThrow(/PORT/);
  });

  it.each(['0', '-2', 'NaN'])('rejects WORKER_TOTAL=%s', (value) => {
    process.env.WORKER_TOTAL = value;
    expect(() => getWorkerInfo()).toThrow(/WORKER_TOTAL/);
  });

  it.each(['-1', '4', 'NaN', '1.5'])('rejects WORKER_INDEX=%s with total 4', (value) => {
    process.env.WORKER_TOTAL = '4';
    process.env.WORKER_INDEX = value;
    expect(() => getWorkerInfo()).toThrow(/WORKER_INDEX/);
  });

  it('property: valid generated env round-trips, invalid indexes throw', () => {
    const next = rng(42);
    for (let i = 0; i < 200; i += 1) {
      const port = 1 + Math.floor(next() * 65535);
      const total = 1 + Math.floor(next() * 64);
      const index = Math.floor(next() * total);
      process.env.PORT = String(port);
      process.env.WORKER_TOTAL = String(total);
      process.env.WORKER_INDEX = String(index);
      expect(getWorkerInfo()).toEqual({
        port,
        workerIndex: index,
        workerTotal: total,
        isPrimaryWriter: index === 0,
      });
      process.env.WORKER_INDEX = String(total + Math.floor(next() * 10));
      expect(() => getWorkerInfo()).toThrow();
    }
  });
});

describe('calculateRecommendedWorkers', () => {
  it('follows max(1, min(cpu, floor(max(0, ram - 256) / 250)))', () => {
    expect(calculateRecommendedWorkers(2048, 8)).toBe(7);
    expect(calculateRecommendedWorkers(2048, 4)).toBe(4);
    expect(calculateRecommendedWorkers(300, 8)).toBe(1);
    expect(calculateRecommendedWorkers(100, 8)).toBe(1);
  });

  it.each([
    [Number.NaN, 4],
    [1024, Number.NaN],
    [Number.POSITIVE_INFINITY, 4],
    [1024, 0],
    [0, 4],
    [-5, 4],
    [1024, -1],
  ])('returns 1 for invalid input (%s, %s)', (ram, cpu) => {
    expect(calculateRecommendedWorkers(ram, cpu)).toBe(1);
  });

  it('property: result stays within [1, max(1, cpu)] and matches the formula', () => {
    const next = rng(7);
    for (let i = 0; i < 300; i += 1) {
      const ram = Math.floor(next() * 65536);
      const cpu = 1 + Math.floor(next() * 64);
      const result = calculateRecommendedWorkers(ram, cpu);
      expect(result).toBeGreaterThanOrEqual(1);
      expect(result).toBeLessThanOrEqual(cpu);
      expect(result).toBe(Math.max(1, Math.min(cpu, Math.floor(Math.max(0, ram - 256) / 250))));
    }
  });
});

describe('getRecommendedWorkers', () => {
  it('prefers CMS_WORKERS over WEB_CONCURRENCY', () => {
    process.env.CMS_WORKERS = '3';
    process.env.WEB_CONCURRENCY = '5';
    expect(getRecommendedWorkers()).toBe(3);
  });

  it('falls back to WEB_CONCURRENCY when CMS_WORKERS is blank', () => {
    process.env.CMS_WORKERS = '  ';
    process.env.WEB_CONCURRENCY = '5';
    expect(getRecommendedWorkers()).toBe(5);
  });

  it('clamps non-positive overrides to 1', () => {
    process.env.CMS_WORKERS = '0';
    expect(getRecommendedWorkers()).toBe(1);
    process.env.CMS_WORKERS = '-4';
    expect(getRecommendedWorkers()).toBe(1);
  });

  it('rejects non-integer overrides', () => {
    process.env.CMS_WORKERS = 'many';
    expect(() => getRecommendedWorkers()).toThrow(/CMS_WORKERS/);
  });

  it.each(['auto', 'AUTO', ''])('sizes from host resources when CMS_WORKERS=%j', (value) => {
    process.env.CMS_WORKERS = value;
    vi.spyOn(os, 'totalmem').mockReturnValue(2048 * 1024 * 1024);
    vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
    expect(getRecommendedWorkers()).toBe(calculateRecommendedWorkers(2048, 4));
  });
});
