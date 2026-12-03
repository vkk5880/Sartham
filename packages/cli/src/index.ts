import { parseBuildCliArgs, runBuildCommand } from './commands/build';

const USAGE = `Usage: mycms <command> [options]

Commands:
  build   Validate, scan and bundle a theme or plugin
          --entry <dir> --out <dir> --watch --publish-check
          --verify-import-map --sign-key <key> --minify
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
        const mod = (await import('./commands/migrate-server' as string).catch(() => null)) as {
          runMigrateServerCommand?: (args: readonly string[]) => Promise<number>;
        } | null;
        if (!mod?.runMigrateServerCommand) {
          process.stderr.write('mycms: migrate-server is not available in this release\n');
          return 2;
        }
        return await mod.runMigrateServerCommand(rest);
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
