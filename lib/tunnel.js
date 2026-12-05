/* FCL · 免端口转发隧道（serveo.net / localhost.run SSH 隧道）
 * 无需管理员权限、无需路由器配置，通过 SSH 反向隧道把本地端口暴露到公网。
 * 适合临时联机：房主启动隧道 → 拿到公网 URL → 发给朋友 → 朋友直接用 MC 客户端连。
 */
const { spawn } = require('child_process');

let proc = null;
let currentUrl = '';
let stateCb = null;
let logCb = null;

function getStatus() {
  return { running: !!proc, url: currentUrl };
}

function parseUrl(line) {
  // serveo.net: "Forwarding HTTP traffic from [port] to [url]"
  // localhost.run: "url: https://abc.localhost.run"
  const m = line.match(/https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i);
  if (m) return m[0];
  const m2 = line.match(/https?:\/\/\S+/i);
  if (m2) return m2[0];
  return null;
}

function startTunnel(port, onLog, onState) {
  stopTunnel();
  logCb = onLog || (() => {});
  stateCb = onState || (() => {});

  const host = process.env.FCL_TUNNEL_HOST || 'serveo.net';
  const args = ['-o', 'StrictHostKeyChecking=no', '-o', 'ServerAliveInterval=60', '-R', `80:localhost:${port}`, host];

  logCb(`启动 SSH 隧道 → ${host}（端口 ${port}）`);
  try {
    proc = spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    logCb('SSH 不可用：' + e.message);
    return { ok: false, error: 'SSH 不可用' };
  }

  let urlFound = false;
  const timeout = setTimeout(() => {
    if (!urlFound) {
      logCb('隧道超时（15s），尝试备用服务 localhost.run…');
      stopTunnel();
      // Retry with localhost.run
      const args2 = ['-o', 'StrictHostKeyChecking=no', '-o', 'ServerAliveInterval=60', '-R', `80:localhost:${port}`, 'localhost.run'];
      try {
        proc = spawn('ssh', args2, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e2) {
        logCb('SSH 不可用：' + e2.message);
        return { ok: false, error: 'SSH 不可用' };
      }
      proc.stdout.on('data', (d) => {
        const line = d.toString().trim();
        if (line) logCb(line);
        const u = parseUrl(line);
        if (u && !urlFound) {
          urlFound = true;
          currentUrl = u;
          logCb('隧道已建立：' + u);
          stateCb({ running: true, url: u });
        }
      });
      proc.stderr.on('data', (d) => {
        const line = d.toString().trim();
        if (line) logCb(line);
      });
      proc.on('exit', (code) => {
        logCb('隧道进程退出（代码 ' + code + '）');
        proc = null;
        currentUrl = '';
        stateCb({ running: false });
      });
    }
  }, 15000);

  proc.stdout.on('data', (d) => {
    const line = d.toString().trim();
    if (line) logCb(line);
    const u = parseUrl(line);
    if (u && !urlFound) {
      urlFound = true;
      clearTimeout(timeout);
      currentUrl = u;
      logCb('隧道已建立：' + u);
      stateCb({ running: true, url: u });
    }
  });

  proc.stderr.on('data', (d) => {
    const line = d.toString().trim();
    if (line) logCb(line);
  });

  proc.on('exit', (code) => {
    clearTimeout(timeout);
    logCb('隧道进程退出（代码 ' + code + '）');
    proc = null;
    currentUrl = '';
    stateCb({ running: false });
  });

  // Return immediately with pending status
  return { ok: true, pending: true };
}

function stopTunnel() {
  if (proc) {
    try { proc.kill(); } catch (e) {}
    proc = null;
  }
  currentUrl = '';
  stateCb && stateCb({ running: false });
}

module.exports = { startTunnel, stopTunnel, getStatus };
