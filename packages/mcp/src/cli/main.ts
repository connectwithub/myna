import { SECRET_VARIABLES } from '../config.js';
import { createRedactor } from '../safety/redact.js';
import { run } from './run.js';

try {
  process.exitCode = await run(process.argv.slice(2), {
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    signals: process,
  });
} catch (error) {
  const redactor = createRedactor(SECRET_VARIABLES.map((name) => process.env[name]));
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`myna-mcp: ${redactor.text(message)}\n`);
  process.exitCode = 1;
}
