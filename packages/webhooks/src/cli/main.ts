import { run } from './run.js';

try {
  process.exitCode = await run(process.argv.slice(2), {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
  });
} catch (error) {
  process.stderr.write(
    `myna-webhooks: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
