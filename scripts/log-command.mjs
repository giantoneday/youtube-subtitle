import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [command, ...args] = process.argv.slice(2);
const commands = {
  dev: ['node_modules/wrangler/bin/wrangler.js', 'dev'],
  deploy: ['node_modules/wrangler/bin/wrangler.js', 'deploy'],
  tail: ['node_modules/wrangler/bin/wrangler.js', 'tail', '--format', 'pretty'],
  live: ['--experimental-strip-types', 'test/live-captions.mjs'],
};
if (!Object.hasOwn(commands, command)) throw new Error(`Unknown log command: ${command}`);

const root = fileURLToPath(new URL('..', import.meta.url));
const logDirectory = join(root, 'log');
mkdirSync(logDirectory, { recursive: true });
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const logPrefix = join(logDirectory, `${command}-${timestamp}-${process.pid}`);
const capture = command === 'tail' || command === 'live';
const output = capture ? createWriteStream(`${logPrefix}.log`, { flags: 'ax' }) : undefined;
const env = command === 'live' ? process.env : {
  ...process.env,
  WRANGLER_LOG_PATH: `${logPrefix}-wrangler.log`,
};

const child = spawn(process.execPath, [...commands[command], ...args], {
  cwd: root,
  env,
  stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
});

if (output) {
  output.on('error', error => {
    console.error(error.message);
    process.exitCode = 1;
    child.kill();
  });
  for (const [source, terminal] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    source.on('data', chunk => terminal.write(chunk));
    source.pipe(output, { end: false });
  }
}
child.on('error', error => {
  console.error(error.message);
  output?.end();
  process.exitCode = 1;
});
child.on('close', (code, signal) => {
  output?.end();
  process.exitCode ||= code ?? (signal === 'SIGINT' ? 130 : 1);
});
