/**
 * Runs in the browser before any application code.
 *
 * Zod 4 probes `new Function("")` to decide whether it may JIT-compile schemas. Every public and
 * admin plane sends a CSP without `'unsafe-eval'`, so that probe is blocked and reported as a
 * `script-src` violation. Zod already falls back to the interpreter in that case; `jitless` skips
 * the probe so no violation is raised at all.
 */
import { config } from 'zod';

config({ jitless: true });
