#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const out = { spec: null, controlSock: null, ports: [], reloadSock: null, readyTimeoutMs: 15000, drainTimeoutMs: 1800000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--spec') out.spec = argv[++i];
    else if (a === '--control-sock') out.controlSock = argv[++i];
    else if (a === '--ports') out.ports = argv[++i].split(',').map((x) => x.trim()).filter(Boolean);
    else if (a === '--reload') out.reloadSock = argv[++i];
    else if (a === '--ready-timeout-ms') out.readyTimeoutMs = parseInt(argv[++i], 10);
    else if (a === '--drain-timeout-ms') out.drainTimeoutMs = parseInt(argv[++i], 10);
  }
  return out;
}

function sendReloadCommand(sockPath, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(sockPath, () => {
      sock.write('RELOAD\n');
    });
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Reload timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buf.slice(0, nl).trim();
        sock.end();
        if (line === 'OK') resolve();
        else reject(new Error(line || 'Reload failed'));
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function bindPortTcp(host, port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen({ host, port, reusePort: true }, () => {
      srv.off('error', reject);
      const fd = srv._handle?.fd;
      if (typeof fd !== 'number' || fd < 0) {
        srv.close();
        reject(new Error(`Failed to obtain fd for ${host}:${port}`));
        return;
      }
      resolve({ server: srv, fd });
    });
  });
}

function readSpec(specPath) {
  const raw = fs.readFileSync(specPath, 'utf8');
  const data = JSON.parse(raw);
  if (!data.nodeBin || !data.script) {
    throw new Error(`Invalid proxy spec in ${specPath}: missing nodeBin or script`);
  }
  return data;
}

export async function runSupervisor({ specPath, controlSock, ports = [], readyTimeoutMs = 15000, drainTimeoutMs = 1800000 }) {
  const inheritedFds = [];
  const listenFdsCount = parseInt(process.env.LISTEN_FDS || '0', 10);
  if (listenFdsCount > 0) {
    for (let i = 0; i < listenFdsCount; i++) {
      inheritedFds.push(3 + i);
    }
  } else if (ports.length === 0) {
    throw new Error('No LISTEN_FDS from systemd and no --ports provided');
  }

  // Child stdio indices: 0=stdin, 1=stdout, 2=stderr, 3=ipc, 4..=inheritedFds
  const childFdList = inheritedFds.map((_, idx) => String(4 + idx)).join(',');

  let activeWorker = null;
  const drainingWorkers = new Set();
  let shuttingDown = false;
  let reloadQueue = Promise.resolve();

  function spawnWorker(spec) {
    return new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        ...(spec.env || {}),
        ...(childFdList ? { PROXY_LISTEN_FDS: childFdList } : {}),
      };
      delete env.LISTEN_FDS;
      delete env.LISTEN_PID;
      delete env.LISTEN_FDNAMES;

      const child = spawn(spec.nodeBin, [spec.script], {
        env,
        stdio: ['inherit', 'inherit', 'inherit', 'ipc', ...inheritedFds],
      });

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Worker startup timed out after ${readyTimeoutMs}ms`));
      }, readyTimeoutMs);

      child.on('message', (msg) => {
        if (!settled && msg && msg.type === 'ready') {
          settled = true;
          clearTimeout(timer);
          resolve(child);
        }
      });

      child.once('exit', (code, signal) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Worker exited before ready (code=${code}, signal=${signal})`));
          return;
        }
        if (child === activeWorker && !shuttingDown) {
          console.error(`[proxy-supervisor] Active worker PID ${child.pid} crashed (code=${code}, signal=${signal}); restarting...`);
          activeWorker = null;
          setTimeout(() => {
            if (shuttingDown || activeWorker) return;
            reloadWorker().catch((err) => {
              console.error(`[proxy-supervisor] Restart failed: ${err.message}`);
            });
          }, 300).unref();
        }
        drainingWorkers.delete(child);
      });

      child.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  function drainWorker(worker) {
    if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
    drainingWorkers.add(worker);
    try {
      worker.send({ type: 'drain' });
    } catch {
      try { worker.kill('SIGTERM'); } catch {}
    }
    const forceTimer = setTimeout(() => {
      if (worker.exitCode === null && worker.signalCode === null) {
        console.warn(`[proxy-supervisor] Draining worker PID ${worker.pid} exceeded ${drainTimeoutMs}ms; sending SIGKILL`);
        try { worker.kill('SIGKILL'); } catch {}
      }
    }, drainTimeoutMs);
    forceTimer.unref();
    worker.once('exit', () => {
      clearTimeout(forceTimer);
      drainingWorkers.delete(worker);
    });
  }

  function reloadWorker() {
    const job = reloadQueue.then(async () => {
      const spec = readSpec(specPath);
      const next = await spawnWorker(spec);
      const prev = activeWorker;
      activeWorker = next;
      if (prev) {
        drainWorker(prev);
      }
      console.log(`[proxy-supervisor] Active worker switched to PID ${next.pid} (${path.basename(spec.script)})`);
    });
    reloadQueue = job.catch(() => {});
    return job;
  }

  const initialSpec = readSpec(specPath);
  activeWorker = await spawnWorker(initialSpec);
  console.log(`[proxy-supervisor] Started worker PID ${activeWorker.pid} with ${inheritedFds.length} listening fd(s)`);

  let controlServer = null;
  if (controlSock) {
    try { fs.mkdirSync(path.dirname(controlSock), { recursive: true }); } catch {}
    try { fs.unlinkSync(controlSock); } catch {}
    controlServer = net.createServer((sock) => {
      let buf = '';
      sock.on('data', async (chunk) => {
        buf += chunk.toString('utf8');
        if (!buf.includes('\n')) return;
        const cmd = buf.trim();
        if (cmd === 'RELOAD') {
          try {
            await reloadWorker();
            sock.write('OK\n');
          } catch (err) {
            sock.write(`ERR ${err.message}\n`);
          } finally {
            sock.end();
          }
        } else if (cmd === 'STATUS') {
          sock.end(JSON.stringify({
            activePid: activeWorker?.pid || null,
            drainingPids: [...drainingWorkers].map((w) => w.pid),
            fds: inheritedFds.length,
          }) + '\n');
        } else {
          sock.end('ERR unknown command\n');
        }
      });
    });
    await new Promise((resolve, reject) => {
      controlServer.once('error', reject);
      controlServer.listen(controlSock, () => {
        controlServer.off('error', reject);
        try { fs.chmodSync(controlSock, 0o600); } catch {}
        resolve();
      });
    });
  }

  const onReloadSig = () => {
    reloadWorker().catch((err) => {
      console.error(`[proxy-supervisor] Signal reload failed: ${err.message}`);
    });
  };
  process.on('SIGHUP', onReloadSig);
  process.on('SIGUSR1', onReloadSig);

  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[proxy-supervisor] ${sig} received: draining workers...`);
    if (controlServer) {
      try { controlServer.close(); } catch {}
      try { fs.unlinkSync(controlSock); } catch {}
    }
    const all = new Set([...drainingWorkers]);
    if (activeWorker) all.add(activeWorker);
    for (const w of all) drainWorker(w);
    const waitAll = Promise.all([...all].map((w) => new Promise((r) => {
      if (w.exitCode !== null || w.signalCode !== null) return r();
      w.once('exit', r);
    })));
    await Promise.race([waitAll, new Promise((r) => setTimeout(r, 15000))]);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return {
    reloadWorker,
    shutdown,
    getControlSock: () => controlSock,
  };
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.reloadSock) {
    try {
      await sendReloadCommand(args.reloadSock);
      process.exit(0);
    } catch (err) {
      console.error(`[proxy-supervisor] Reload failed: ${err.message}`);
      process.exit(1);
    }
  }
  if (!args.spec) {
    console.error('Usage: zero-downtime-proxy-supervisor.mjs --spec <path> [--control-sock <path>] [--ports <host:port,...>] | --reload <sock>');
    process.exit(2);
  }
  await runSupervisor({
    specPath: args.spec,
    controlSock: args.controlSock,
    ports: args.ports,
    readyTimeoutMs: args.readyTimeoutMs,
    drainTimeoutMs: args.drainTimeoutMs,
  });
}
