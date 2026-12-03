import { runServerMigration, type MigrateServerOptions, type MigrateServerResult } from '../lib/migrationOrchestrator';

function takeValue(argv: readonly string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
  return value;
}

function csv(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseMigrateServerCliArgs(argv: readonly string[]): MigrateServerOptions {
  const opts: Partial<MigrateServerOptions> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--source':
        opts.source = takeValue(argv, i++, arg);
        break;
      case '--target':
        opts.target = takeValue(argv, i++, arg);
        break;
      case '--secret':
        opts.secret = takeValue(argv, i++, arg);
        break;
      case '--key':
        opts.keyPath = takeValue(argv, i++, arg);
        break;
      case '--db-driver': {
        const v = takeValue(argv, i++, arg);
        if (v !== 'sqlite' && v !== 'postgres') throw new Error('--db-driver must be sqlite or postgres');
        opts.dbDriver = v;
        break;
      }
      case '--data-dir':
        opts.dataDir = takeValue(argv, i++, arg);
        break;
      case '--target-data-dir':
        opts.targetDataDir = takeValue(argv, i++, arg);
        break;
      case '--source-internal-url':
        opts.sourceInternalUrl = takeValue(argv, i++, arg);
        break;
      case '--target-internal-url':
        opts.targetInternalUrl = takeValue(argv, i++, arg);
        break;
      case '--source-workers':
        opts.sourceWorkerUrls = csv(takeValue(argv, i++, arg));
        break;
      case '--target-workers':
        opts.targetWorkerUrls = csv(takeValue(argv, i++, arg));
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      default:
        throw new Error(`Unknown option ${String(arg)}`);
    }
  }
  if (!opts.source) throw new Error('--source is required');
  if (!opts.target) throw new Error('--target is required');
  // The secret falls back to the environment so it need not appear in the process list.
  const secret = opts.secret ?? process.env.INTERNAL_HMAC_SECRET;
  if (!secret) throw new Error('--secret or INTERNAL_HMAC_SECRET is required');
  return { ...opts, source: opts.source, target: opts.target, secret };
}

function report(result: MigrateServerResult): void {
  const lines = [
    `mycms migrate-server: ${result.status}`,
    `  parityVerified: ${result.parityVerified}`,
    `  writePauseMs: ${Math.round(result.writePauseMs)}`,
    `  lostRows: ${result.lostRows}`,
    `  missingFiles: ${result.missingFiles}`,
    `  rolledBackBarrier: ${result.rolledBackBarrier}`,
  ];
  if (result.error) lines.push(`  error: ${result.error}`);
  if (result.guidance) lines.push(`  guidance: ${result.guidance}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

/** Accepts raw argv (from the router) or a prepared options object (programmatic use). */
export async function runMigrateServerCommand(
  input: MigrateServerOptions | readonly string[],
): Promise<number | MigrateServerResult> {
  if (Array.isArray(input)) {
    const result = await runServerMigration(parseMigrateServerCliArgs(input as readonly string[]));
    report(result);
    return result.status === 'aborted' ? 1 : 0;
  }
  return runServerMigration(input as MigrateServerOptions);
}
