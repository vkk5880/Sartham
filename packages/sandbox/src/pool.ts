import {
  createSandboxRuntime,
  type SandboxExecResult,
  type SandboxHostBridge,
  type SandboxRuntime,
} from './runtime';

export class SandboxQuiescingError extends Error {
  readonly status = 503;
  readonly retryable = true;
  readonly code = 'SANDBOX_QUIESCING';
  constructor(message = 'The sandbox pool is draining and accepts no new work.') {
    super(message);
    this.name = 'SandboxQuiescingError';
  }
}

export interface SandboxPoolOptions {
  minSize?: number;
  maxSize?: number;
  timeoutMs?: number;
  maxHeapBytes?: number;
  /** Host quiesce flag (`apps/cms/src/lib/lifecycle/quiesce.ts` `isQuiescing`). */
  isQuiescing?: () => boolean;
  /** Registers an active operation with the host drain tracker and returns its release callback. */
  onActiveEnter?: () => () => void;
  defaultBridge?: SandboxHostBridge;
}

export interface SandboxPoolStats {
  total: number;
  idle: number;
  active: number;
  waiting: number;
  draining: boolean;
  disposed: boolean;
}

export interface SandboxPool {
  run(code: string, input?: unknown, bridge?: SandboxHostBridge): Promise<SandboxExecResult>;
  warmUp(): Promise<void>;
  drain(): Promise<void>;
  stats(): SandboxPoolStats;
}

interface Waiter {
  resolve: (slot: SandboxRuntime) => void;
  reject: (err: Error) => void;
}

export function createSandboxPool(options: SandboxPoolOptions = {}): SandboxPool {
  const maxSize = Math.max(1, Math.floor(options.maxSize ?? 4));
  const minSize = Math.min(maxSize, Math.max(0, Math.floor(options.minSize ?? 1)));
  const newSlot = () => createSandboxRuntime({ timeoutMs: options.timeoutMs, maxHeapBytes: options.maxHeapBytes });

  const idle: SandboxRuntime[] = [];
  const waiting: Waiter[] = [];
  let total = 0;
  let active = 0;
  let draining = false;
  let disposed = false;
  let drainWaiters: Array<() => void> = [];

  const quiescing = () => draining || disposed || options.isQuiescing?.() === true;

  function claim(): Promise<SandboxRuntime> {
    if (quiescing()) return Promise.reject(new SandboxQuiescingError());
    const slot = idle.shift();
    if (slot) return Promise.resolve(slot);
    if (total < maxSize) {
      total += 1;
      return Promise.resolve(newSlot());
    }
    return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
  }

  function release(slot: SandboxRuntime, poisoned: boolean): void {
    let next = slot;
    if (poisoned || slot.isDisposed) {
      // A timed-out or OOM-trapped isolate is never reused.
      slot.dispose();
      next = newSlot();
    }
    const waiter = waiting.shift();
    if (waiter && !quiescing()) {
      waiter.resolve(next);
      return;
    }
    if (waiter) waiter.reject(new SandboxQuiescingError());
    idle.push(next);
  }

  function settleDrain(): void {
    if (active !== 0) return;
    const list = drainWaiters;
    drainWaiters = [];
    for (const done of list) done();
  }

  return {
    async run(code, input, bridge) {
      const slot = await claim();
      active += 1;
      const leave = options.onActiveEnter?.();
      let poisoned = false;
      try {
        const res = await slot.execute(code, input, bridge ?? options.defaultBridge);
        poisoned = res.timedOut || res.oom || res.code === 'MEMORY_LIMIT';
        return res;
      } catch (err) {
        poisoned = true;
        throw err;
      } finally {
        active -= 1;
        leave?.();
        release(slot, poisoned);
        settleDrain();
      }
    },

    async warmUp() {
      while (total < minSize) {
        total += 1;
        const slot = newSlot();
        await slot.warmUp();
        idle.push(slot);
      }
      await idle[0]?.warmUp();
    },

    async drain() {
      draining = true;
      for (const w of waiting.splice(0)) w.reject(new SandboxQuiescingError());
      if (active > 0) await new Promise<void>((resolve) => drainWaiters.push(resolve));
      for (const slot of idle.splice(0)) slot.dispose();
      total = 0;
      disposed = true;
    },

    stats() {
      return { total, idle: idle.length, active, waiting: waiting.length, draining, disposed };
    },
  };
}
