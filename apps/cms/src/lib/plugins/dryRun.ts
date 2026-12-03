import { createSandboxRuntime, type SandboxPool } from '@cms/sandbox';
import { readContainedFileBytes, readContainedPluginManifest, resolveContainedPluginFile } from './paths';

const WASM_SERVER_GLOBAL = '__cmsPlugin';

export interface JsonPatchOp {
  op: 'add' | 'remove' | 'replace';
  path: string;
  value?: unknown;
}

export interface ExecutePluginDryRunInput {
  pluginId: string;
  hookName: string;
  sourceRecord: Record<string, unknown>;
  runtimeCode?: string;
  pluginsDir?: string;
  timeoutMs?: number;
  pool?: SandboxPool;
}

export interface PluginDryRunResult {
  before: Record<string, unknown>;
  after: unknown;
  jsonPatch: JsonPatchOp[];
  cpuMs: number;
  heapBytes: number;
  timedOut: boolean;
  error?: string;
}

const escapePointer = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** RFC 6902 patch from `before` to `after`. Arrays of different length are replaced whole. */
export function computeJsonPatch(before: unknown, after: unknown, basePath = ''): JsonPatchOp[] {
  if (Object.is(before, after)) return [];
  if (isPlainObject(before) && isPlainObject(after)) {
    const ops: JsonPatchOp[] = [];
    for (const key of Object.keys(before)) {
      const p = `${basePath}/${escapePointer(key)}`;
      if (!(key in after)) ops.push({ op: 'remove', path: p });
      else ops.push(...computeJsonPatch(before[key], after[key], p));
    }
    for (const key of Object.keys(after)) {
      if (!(key in before)) ops.push({ op: 'add', path: `${basePath}/${escapePointer(key)}`, value: structuredClone(after[key]) });
    }
    return ops;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((item, i) => computeJsonPatch(item, after[i], `${basePath}/${i}`));
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  return [{ op: 'replace', path: basePath, value: structuredClone(after) }];
}

function invocation(code: string): string {
  return `${code}
;(() => {
  const m = globalThis.${WASM_SERVER_GLOBAL} || {};
  const h = (m.hooks && m.hooks[input.hookName]) || m[input.hookName];
  if (typeof h !== 'function') throw new Error('Hook not found: ' + input.hookName);
  return h(input.data);
})()`;
}

/**
 * Runs one hook against a deep copy of `sourceRecord` inside a fresh QuickJS isolate. The isolate
 * gets no host bridge, so it cannot reach the database: a dry run makes zero writes by construction.
 */
export async function executePluginDryRun(input: ExecutePluginDryRunInput): Promise<PluginDryRunResult> {
  const before = structuredClone(input.sourceRecord);
  const data = structuredClone(input.sourceRecord);
  const empty = (error: string): PluginDryRunResult => ({ before, after: before, jsonPatch: [], cpuMs: 0, heapBytes: 0, timedOut: false, error });

  let code = input.runtimeCode;
  if (code === undefined) {
    try {
      const { manifest } = readContainedPluginManifest(input.pluginId, input.pluginsDir);
      if (manifest.runtime !== 'wasm' || !manifest.entrypoints.server) {
        return empty('Dry runs need a wasm plugin with a server entrypoint.');
      }
      code = readContainedFileBytes(resolveContainedPluginFile(input.pluginId, manifest.entrypoints.server, input.pluginsDir)).toString('utf8');
    } catch (err) {
      return empty((err as Error).message);
    }
  }

  const script = invocation(code);
  const sandboxInput = { hookName: input.hookName, data };
  let res;
  if (input.pool) {
    res = await input.pool.run(script, sandboxInput);
  } else {
    const rt = createSandboxRuntime({ timeoutMs: input.timeoutMs });
    try {
      res = await rt.execute(script, sandboxInput);
    } finally {
      rt.dispose();
    }
  }

  if (!res.ok) {
    return {
      before,
      after: before,
      jsonPatch: [],
      cpuMs: res.cpuMs,
      heapBytes: res.heapBytes,
      timedOut: res.timedOut,
      error: res.error ?? res.code ?? 'Dry run failed.',
    };
  }
  return {
    before,
    after: res.value,
    jsonPatch: computeJsonPatch(before, res.value),
    cpuMs: res.cpuMs,
    heapBytes: res.heapBytes,
    timedOut: false,
  };
}
