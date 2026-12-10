const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const children = new Set();
let shuttingDown = false;

function start(command, args, label) {
  const child = spawn(command, args, {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
  });
  children.add(child);
  child.on('exit', (code, signal) => {
    children.delete(child);
    if (shuttingDown) return;
    if (code && code !== 0) {
      console.error(`${label} exited with code ${code}`);
      shutdown(code);
    } else if (signal) {
      shutdown(0);
    }
  });
  return child;
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  setTimeout(() => process.exit(exitCode), 500).unref();
}

const backend = start(process.execPath, ['server.js'], 'backend');
const vite = start(
  process.execPath,
  [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')],
  'vite',
);

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('exit', () => {
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
});

console.log('Provider Hub dev:');
console.log('  UI:      http://127.0.0.1:5173');
console.log('  Gateway: http://127.0.0.1:8787/v1');

void backend;
void vite;
