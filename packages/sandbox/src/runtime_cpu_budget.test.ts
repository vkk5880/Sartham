import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSandboxRuntime, SANDBOX_WALL_CAP_MS } from './runtime';

afterEach(() => vi.restoreAllMocks());

describe('CPU-time watchdog', () => {
  it('does not kill a hook when wall time passes but this thread used no CPU (busy or descheduled host)', async () => {
    // Thread CPU stays flat while the guest spins on wall time for 150 ms (3x the 50 ms budget).
    vi.spyOn(process, 'threadCpuUsage').mockReturnValue({ user: 0, system: 0 });
    const rt = createSandboxRuntime();
    const res = await rt.execute('const t = Date.now(); while (Date.now() - t < 150) {} ({ ok: true })');
    expect(res).toMatchObject({ ok: true, value: { ok: true } });
    rt.dispose();
  });

  it('still stops a starved isolate at the wall-clock cap', async () => {
    vi.spyOn(process, 'threadCpuUsage').mockReturnValue({ user: 0, system: 0 });
    const rt = createSandboxRuntime();
    const started = performance.now();
    const res = await rt.execute('while (true) {}');
    expect(res).toMatchObject({ ok: false, code: 'TIMEOUT', timedOut: true });
    expect(performance.now() - started).toBeGreaterThanOrEqual(SANDBOX_WALL_CAP_MS - 50);
    rt.dispose();
  });

  it('stops a runaway hook once it has used its CPU budget', async () => {
    const rt = createSandboxRuntime();
    const started = performance.now();
    const res = await rt.execute('while (true) {}');
    expect(res).toMatchObject({ ok: false, code: 'TIMEOUT', timedOut: true });
    expect(performance.now() - started).toBeLessThan(SANDBOX_WALL_CAP_MS);
    rt.dispose();
  });
});
