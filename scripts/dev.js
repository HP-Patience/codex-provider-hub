const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const host = '127.0.0.1';
const serviceId = 'codex-provider-hub';
const defaultBackendPort = 8787;
const defaultUiPort = 5173;
const identityPath = '/__providerhub_identity';
const children = new Set();
let shuttingDown = false;

function parsePort(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

function normalizeProjectPath(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameProjectIdentity(identity, ownerPid) {
  if (!identity || identity.service !== serviceId) return false;
  if (normalizeProjectPath(identity.projectRoot) !== normalizeProjectPath(root)) return false;
  if (ownerPid && Number(identity.pid) !== Number(ownerPid)) return false;
  return true;
}

function isPortAvailable(port, targetHost = host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host: targetHost }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function findFreePort(startPort, excludedPorts = new Set(), attempts = 100) {
  for (let port = startPort; port < startPort + attempts && port <= 65535; port += 1) {
    if (excludedPorts.has(port)) continue;
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`从 ${startPort} 开始找不到可用端口`);
}

function findListenerPid(port) {
  try {
    if (process.platform === 'win32') {
      const output = execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      for (const line of output.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts[0] === 'TCP' && parts[1]?.endsWith(`:${port}`) && parts[3] === 'LISTENING') {
          return Number(parts[4]);
        }
      }
      return null;
    }

    const output = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
    }).trim();
    return output ? Number(output.split(/\s+/)[0]) : null;
  } catch {
    return null;
  }
}

function getProcessInfo(pid) {
  try {
    if (process.platform === 'win32') {
      const command = [
        `$process = Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}"`,
        'if ($process) { $process | Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json -Compress }',
      ].join('; ');
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
      return output ? JSON.parse(output) : null;
    }

    const output = execFileSync('ps', ['-o', 'pid=,ppid=,comm=,command=', '-p', String(pid)], {
      encoding: 'utf8',
    }).trim();
    if (!output) return null;
    const match = output.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return match ? {
      ProcessId: Number(match[1]),
      ParentProcessId: Number(match[2]),
      Name: match[3],
      CommandLine: match[4],
    } : null;
  } catch {
    return null;
  }
}

function getProcessChain(pid) {
  const chain = [];
  const seen = new Set();
  let current = Number(pid);
  while (current > 0 && !seen.has(current) && chain.length < 12) {
    seen.add(current);
    const info = getProcessInfo(current);
    if (!info) break;
    chain.push(info);
    current = Number(info.ParentProcessId);
  }
  return chain;
}

function findProjectLauncher(pids) {
  const chain = pids.flatMap((pid) => getProcessChain(pid));
  return chain.find((info) => /scripts[\\/]dev\.js/i.test(String(info.CommandLine || '')))?.ProcessId || null;
}

function terminateProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Process already exited.
  }
}

async function waitForPortsReleased(ports, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const available = await Promise.all(ports.map((port) => isPortAvailable(port)));
    if (available.every(Boolean)) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function fetchJson(url, timeoutMs = 1200) {
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function inspectPort(port, kind) {
  const ownerPid = findListenerPid(port);
  if (!ownerPid) return { port, kind, occupied: false, sameProject: false, pid: null };

  const url = kind === 'backend'
    ? `http://${host}:${port}/health`
    : `http://${host}:${port}${identityPath}`;
  const identity = await fetchJson(url);
  return {
    port,
    kind,
    occupied: true,
    pid: ownerPid,
    sameProject: isSameProjectIdentity(identity, ownerPid),
    identity,
  };
}

async function resolvePorts(options = {}) {
  const backendBase = parsePort(options.backendPort ?? process.env.PORT, defaultBackendPort);
  const uiBase = parsePort(options.uiPort ?? process.env.VITE_DEV_PORT, defaultUiPort);
  const [backend, ui] = await Promise.all([
    inspectPort(backendBase, 'backend'),
    inspectPort(uiBase, 'ui'),
  ]);
  const occupied = [backend, ui].filter((entry) => entry.occupied);
  const restartOwnInstance = occupied.length > 0 && occupied.every((entry) => entry.sameProject);
  const notices = [];

  if (restartOwnInstance) {
    notices.push('检测到本项目服务正在运行，正在安全重启...');
    const pids = [...new Set(occupied.map((entry) => entry.pid))];
    const launcherPid = findProjectLauncher(pids);
    if (launcherPid) {
      terminateProcessTree(launcherPid);
    } else {
      for (const pid of pids) terminateProcessTree(pid);
    }

    const released = await waitForPortsReleased([backendBase, uiBase]);
    if (!released) {
      notices.push('旧实例未能及时释放端口，将自动改用空闲端口。');
    }
  } else {
    for (const entry of occupied) {
      const owner = entry.sameProject ? '本项目另一个实例' : '其他项目';
      notices.push(`${entry.port} 正被${owner}占用，将不会结束该进程，自动改用空闲端口。`);
    }
  }

  let backendPort = backendBase;
  if (!(await isPortAvailable(backendPort))) {
    backendPort = await findFreePort(backendBase + 1);
  }

  let uiPort = uiBase;
  if (uiPort === backendPort || !(await isPortAvailable(uiPort))) {
    uiPort = await findFreePort(uiBase + 1, new Set([backendPort]));
  }

  return {
    backendPort,
    uiPort,
    restarted: restartOwnInstance,
    notices,
  };
}

function start(command, args, label, env) {
  const child = spawn(command, args, {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  children.add(child);
  child.on('error', (error) => {
    console.error(`${label} failed: ${error.message}`);
    shutdown(1);
  });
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

async function main() {
  const ports = await resolvePorts();
  for (const notice of ports.notices) console.log(notice);

  const backendEnv = {
    ...process.env,
    HOST: host,
    PORT: String(ports.backendPort),
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL || `http://${host}:${ports.backendPort}/v1`,
  };
  const viteEnv = {
    ...process.env,
    VITE_DEV_PORT: String(ports.uiPort),
    VITE_BACKEND_URL: `http://${host}:${ports.backendPort}`,
  };

  const backend = start(process.execPath, ['server.js'], 'backend', backendEnv);
  const vite = start(
    process.execPath,
    [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')],
    'vite',
    viteEnv,
  );

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('exit', () => {
    for (const child of children) {
      if (!child.killed) child.kill('SIGTERM');
    }
  });

  console.log('Provider Hub dev:');
  console.log(`  UI:      http://${host}:${ports.uiPort}`);
  console.log(`  Gateway: http://${host}:${ports.backendPort}/v1`);
  if (ports.backendPort !== defaultBackendPort) {
    console.log(`  注意: Codex 配置仍指向 ${defaultBackendPort}；需要时请在 UI 中重新写入 Codex 配置。`);
  }

  void backend;
  void vite;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Provider Hub 启动失败: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  defaultBackendPort,
  defaultUiPort,
  findFreePort,
  findListenerPid,
  findProjectLauncher,
  inspectPort,
  isPortAvailable,
  isSameProjectIdentity,
  normalizeProjectPath,
  resolvePorts,
  root,
};
