/**
 * Regression: a Payload instance whose database adapter was destroyed (`payload.db.destroy()` sets `drizzle` to
 * undefined) must not make every schedule tick fail with "Cannot read properties of undefined (reading 'all')".
 * The Playwright e2e seed boots Payload outside Vitest (timer starts), then destroys the adapter.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { isBackupScheduleTimerActive, isPayloadDbConnected, startBackupScheduleTimer, stopBackupScheduleTimer } from '@/lib/backups/scheduleStore';

let h: PayloadHarness;
beforeAll(async () => {
  h = await bootPayload('cms-backup-tick-');
}, 120_000);
afterAll(async () => {
  stopBackupScheduleTimer();
  await h?.cleanup();
});

const tickFailures = (calls: unknown[][]) => calls.map((c) => String(c[0])).filter((m) => m.includes('backup_schedule_tick_failed'));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

it('ticks cleanly on a connected adapter', async () => {
  expect(isPayloadDbConnected(h.payload)).toBe(true);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    startBackupScheduleTimer(h.payload, { force: true, intervalMs: 50 });
    await wait(400);
    expect(tickFailures(errors.mock.calls)).toEqual([]);
  } finally {
    stopBackupScheduleTimer();
    errors.mockRestore();
  }
}, 30_000);

it('skips ticks instead of failing every tick once the adapter is destroyed', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    startBackupScheduleTimer(h.payload, { force: true, intervalMs: 50 });
    expect(isBackupScheduleTimerActive()).toBe(true);
    await h.payload.db.destroy();
    expect(h.payload.db.drizzle).toBeUndefined();
    await wait(400);
    expect(tickFailures(errors.mock.calls)).toEqual([]);
    // Kept alive so a dev HMR reconnect resumes scheduling; the timer is unref'd and never blocks exit.
    expect(isBackupScheduleTimerActive()).toBe(true);
    expect(isPayloadDbConnected(h.payload)).toBe(false);
  } finally {
    stopBackupScheduleTimer();
    errors.mockRestore();
  }
}, 30_000);
