import { pathToFileURL } from 'node:url';
import { resetBootstrapToken } from '../src/lib/setup/bootstrapToken';
import { SetupAlreadyInstalledError } from '../src/lib/setup/lockfile';

/**
 * `pnpm --filter cms setup:reset-token`. Rotates the one-time bootstrap token while the
 * system is uninstalled. Prints the new token and returns exit code 0, or returns 1 when
 * the system is already installed or the rotation fails.
 */
export async function runResetSetupTokenCli(): Promise<number> {
  try {
    const token = await resetBootstrapToken();
    if (process.env.SETUP_BOOTSTRAP_TOKEN?.trim()) {
      process.stdout.write(
        'Note: SETUP_BOOTSTRAP_TOKEN is set and overrides .setup-token. Unset it to use the new token.\n',
      );
    }
    process.stdout.write(`New setup bootstrap token: ${token}\n`);
    return 0;
  } catch (error) {
    if (error instanceof SetupAlreadyInstalledError) {
      process.stderr.write('Setup is already installed. The bootstrap token cannot be reset.\n');
    } else {
      process.stderr.write(
        `Could not reset the bootstrap token: ${error instanceof Error ? error.message : 'unknown error'}\n`,
      );
    }
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runResetSetupTokenCli().then((code) => {
    process.exit(code);
  });
}
