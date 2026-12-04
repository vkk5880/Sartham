/**
 * Test-only helper: starts the built standalone CMS (`.next/standalone/apps/cms/server.js`) on a seeded, installed
 * SQLite data dir, for specs that otherwise expect an externally started `next start` server.
 *
 * Call `startStandaloneServer` from `beforeAll` and `server.stop()` from `afterAll`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { markInstalled } from './installed';
import { LOCAL_HOST, pickFreePort } from './localPort';

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms');
const READY_TIMEOUT_MS = 120_000;

export interface StandaloneServer {
  baseURL: string;
  dataDir: string;
  stop(): Promise<void>;
}

export interface StandaloneServerOptions {
  portMin: number;
  portMax: number;
  payloadSecret: string;
  dataDirPrefix: string;
}

async function seed(dataDir: string, payloadSecret: string): Promise<void> {
  const keys = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'NODE_ENV', 'CMS_MODE'] as const;
  const env = process.env as Record<string, string | undefined>;
  const saved = Object.fromEntries(keys.map((k) => [k, env[k]]));
  Object.assign(env, { CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET: payloadSecret });
  try {
    const { runMigrations } = await import('../../src/db/migrations');
    await runMigrations({ driver: 'sqlite' });
    await markInstalled();
    env.NODE_ENV = 'production';
    const { getPayload } = await import('payload');
    const { default: config } = await import('../../src/payload.config');
    const payload = await getPayload({ config });
    try {
      await payload.create({
        collection: 'pages',
        data: { title: 'Home', slug: 'home', _status: 'published' } as never,
        overrideAccess: true,
      });
    } finally {
      await (payload.db as { destroy?: () => Promise<void> }).destroy?.();
    }
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
  }
}

export async function startStandaloneServer(options: StandaloneServerOptions): Promise<StandaloneServer> {
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js');
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Build the standalone bundle first.`);
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), options.dataDirPrefix)));
  const log: string[] = [];
  let child: ChildProcess | null = null;
  const stop = async (): Promise<void> => {
    const c = child;
    if (c && c.exitCode === null && c.signalCode === null) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => c.kill('SIGKILL'), 5_000);
        c.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
        c.kill('SIGTERM');
      });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  try {
    await seed(dataDir, options.payloadSecret);
    const port = await pickFreePort(options.portMin, options.portMax);
    const baseURL = `http://${LOCAL_HOST}:${port}`;
    child = spawn(process.execPath, [serverJs], {
      cwd: STANDALONE_CMS_DIR,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        NEXT_PUBLIC_SERVER_URL: baseURL,
        HOSTNAME: 'localhost', // a loopback IP literal turns Next proxy rewrites into external proxies
        CMS_MODE: 'visual',
        CMS_DATA_DIR: dataDir,
        DB_DRIVER: 'sqlite',
        PAYLOAD_SECRET: options.payloadSecret,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => log.push(String(d)));
    child.stderr?.on('data', (d) => log.push(String(d)));
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`Server exited early:\n${log.join('').slice(-2000)}`);
      if (Date.now() > deadline) throw new Error(`Server not ready:\n${log.join('').slice(-2000)}`);
      try {
        const res = await fetch(`${baseURL}/api/health`, { redirect: 'manual' });
        if (res.status < 500) break;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return { baseURL, dataDir, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
