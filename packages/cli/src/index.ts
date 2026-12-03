import { parseBuildCliArgs, runBuildCommand } from './commands/build';
import { runMigrateServerCommand } from './commands/migrate-server';

const USAGE = `Usage: mycms <command> [options]

Commands:
  build   Validate, scan and bundle a theme or plugin
          --entry <dir> --out <dir> --watch --publish-check
          --verify-import-map --sign-key <key> --minify
  migrate-server  Zero-loss 3-phase move of a SQLite (Mode B) install
          --source <[user@]host> --target <[user@]host> [--secret <s>] [--key <path>]
          [--db-driver sqlite] [--dry-run]
`;

export async function runCli(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'build': {
        const options = parseBuildCliArgs(rest);
        const result = await runBuildCommand(options);
        process.stdout.write(
          `mycms: built ${result.kind} ${result.slug} -> ${result.outDir} (${result.artifacts.length} artifacts, ${Math.round(result.durationMs)} ms)\n`,
        );
        return 0;
      }
      case 'migrate-server': {
        const code = await runMigrateServerCommand(rest);
        return typeof code === 'number' ? code : code.status === 'aborted' ? 1 : 0;
      }
      case undefined:
      case '--help':
      case '-h':
        process.stdout.write(USAGE);
        return command === undefined ? 1 : 0;
      default:
        process.stderr.write(`mycms: unknown command ${command}\n${USAGE}`);
        return 1;
    }
  } catch (err) {
    process.stderr.write(`mycms: ${(err as Error).message}\n`);
    return 1;
  }
}
