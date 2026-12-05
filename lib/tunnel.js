/* FCL · 免端口转发隧道（serveo.net / localhost.run SSH 隧道）
 * 无需管理员权限、无需路由器配置，通过 SSH 反向隧道把本地端口暴露到公网。
 * 适合临时联机：房主启动隧道 → 拿到公网 URL → 发给朋友 → 朋友直接用 MC 客户端连。
 *
 * 关键点（都是踩过的坑）：
 *   - serveo / localhost.run 把 "Forwarding https://xxx" 打在 stderr，stdout+stderr 都要解析
 *   - Windows 没装 ssh 时 spawn 会 emit('error')，不注册会让主进程直接崩
 *   - 切换服务/超时会 kill 旧进程，旧进程的 exit 晚到不能清掉新会话的状态（用进程身份 + 会话号判断）
 */
const { spawn } = require('child_process');

/** 只认这三家免费隧道服务的域名；公网 URL 一定带随机子域（abc.serveo.net 是 3 段） */
const TUNNEL_DOMAIN = /(?:^|\.)(?:serveo\.net|lhr\.life|localhost\.run)$/i;
const TUNNEL_URL_RE = /(?<![\/\w.@-])(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:serveo\.net|lhr\.life|localhost\.run))(?![\w.-])(?::\d{2,5})?(\/[^\s"'<>]*)?/gi;

const CONNECT_TIMEOUT = 15000;

let proc = null;
let currentUrl = '';
let stateCb = null;
let logCb = null;
/** 每次 startTunnel / stopTunnel 自增；异步回调靠它判断自己是否已过期 */
let session = 0;
let timeoutTimer = null;

function getStatus() {
  return { running: !!proc, url: currentUrl };
}

function clampPort(port) {
  const p = parseInt(port, 10);
  if (!Number.isFinite(p)) return 25565;
  return Math.max(1, Math.min(65535, p));
}

function emitState(s) {
  if (typeof stateCb !== 'function') return;
  try {
    stateCb(s);
  } catch (e) {
    try {
      logCb && logCb('状态回调异常：' + ((e && e.message) || e));
    } catch (_) {}
  }
}

function writeLog(msg) {
  if (typeof logCb !== 'function') return;
  try {
    logCb(msg);
  } catch (e) {}
}

/** 清理连接超时计时器（成功 / 退出 / 停止时都要清，避免定时器挂在事件循环里） */
function clearTimer() {
  if (timeoutTimer) {
    try {
      clearTimeout(timeoutTimer);
    } catch (e) {}
    timeoutTimer = null;
  }
}

function killChild(child) {
  if (!child) return;
  try {
    child.kill();
  } catch (e) {}
}

/**
 * 从一行 ssh 输出里提取公网 URL。
 * 只接受 Forwarding 行 / 带子域的 serveo.net、lhr.life、localhost.run 域名，
 * 裸域名（横幅里的 https://serveo.net）不算，避免把官网链接当成隧道地址。
 */
function parseUrl(line) {
  if (!line) return null;
  const text = String(line);
  TUNNEL_URL_RE.lastIndex = 0;
  let m;
  while ((m = TUNNEL_URL_RE.exec(text))) {
    const host = String(m[1] || '').toLowerCase();
    if (host.split('.').length < 3) continue; // 裸域名（serveo.net / localhost.run）跳过
    if (!TUNNEL_DOMAIN.test(host)) continue;
    let tail = m[2] || '';
    tail = tail.replace(/[.,;:!?)\]}'"]+$/, '');
    return 'https://' + host + tail;
  }
  return null;
}

/** 依次尝试的服务列表：环境变量优先，然后内置备用 */
function tunnelHosts() {
  const primary = String(process.env.FCL_TUNNEL_HOST || '').trim() || 'serveo.net';
  const list = [primary];
  for (const h of ['localhost.run', 'serveo.net']) {
    if (!list.some((x) => x.toLowerCase() === h)) list.push(h);
  }
  return list;
}

/**
 * 启动一个 ssh 进程并挂接日志/URL 解析。
 * @returns {ChildProcess|null} spawn 失败返回 null
 */
function spawnTunnel(host, port, sess, hooks) {
  hooks = hooks || {};
  const args = [
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ServerAliveInterval=60',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=yes',
    '-R', `80:localhost:${port}`,
    host,
  ];

  let child;
  try {
    child = spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    writeLog('SSH 启动失败：' + ((e && e.message) || e));
    return null;
  }
  if (!child) return null;

  proc = child;
  let urlFound = false;

  const feed = (chunk) => {
    const text = String(chunk == null ? '' : chunk);
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      writeLog(line);
      if (urlFound || currentUrl) continue;
      const u = parseUrl(line);
      if (!u) continue;
      // 旧进程晚到的输出：不能改新会话的状态
      if (proc !== child || session !== sess) return;
      urlFound = true;
      currentUrl = u;
      clearTimer();
      writeLog('隧道已建立：' + u);
      emitState({ running: true, url: u });
    }
  };

  // serveo / localhost.run 的 Forwarding 行都可能出现在任一管道
  if (child.stdout && typeof child.stdout.on === 'function') {
    child.stdout.on('data', feed);
    if (typeof child.stdout.on === 'function') child.stdout.on('error', () => {});
  }
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', feed);
    if (typeof child.stderr.on === 'function') child.stderr.on('error', () => {});
  }

  /** 进程错误：Windows 没有 ssh 时就是 ENOENT，必须在这里接住，否则主进程崩溃 */
  const onError = (e) => {
    const msg = (e && e.message) || String(e || '未知错误');
    writeLog('SSH 进程错误：' + msg);
    if (proc !== child) return; // 已被新会话替换
    proc = null;
    currentUrl = '';
    clearTimer();
    if (session !== sess) return;
    if (!urlFound && typeof hooks.onGone === 'function') {
      hooks.onGone(msg);
      return;
    }
    emitState({ running: false, error: msg });
  };

  const onExit = (code) => {
    // 身份判断：旧进程的 exit 晚到时直接忽略，不能把新进程的状态清掉
    if (proc !== child) return;
    proc = null;
    currentUrl = '';
    clearTimer();
    writeLog('SSH 进程退出（代码 ' + (code == null ? '未知' : code) + '）');
    if (session !== sess) return;
    if (!urlFound) {
      if (typeof hooks.onGone === 'function') hooks.onGone('进程退出（代码 ' + (code == null ? '未知' : code) + '）');
      return;
    }
    emitState({ running: false, code: code == null ? -1 : code });
  };

  if (typeof child.on === 'function') {
    child.on('error', onError);
    child.on('exit', onExit);
  }

  return child;
}

/**
 * 启动隧道（先 serveo，15s 内没拿到 URL 或进程没起来就换 localhost.run）。
 * URL 是异步通过 onState 回调返回的，所以这里返回 pending。
 */
function startTunnel(port, onLog, onState) {
  // 静默停掉上一个会话：不能在换回调之前给渲染层发 running:false
  stopTunnel({ silent: true });
  logCb = typeof onLog === 'function' ? onLog : () => {};
  stateCb = typeof onState === 'function' ? onState : () => {};

  const sess = session; // 静默 stop 已自增，这就是本次会话号
  const tunnelPort = clampPort(port);
  const hosts = tunnelHosts();
  let index = 0;
  let started = false;
  let gaveUp = false;

  function giveUp(reason) {
    if (sess !== session || gaveUp) return;
    gaveUp = true;
    proc = null;
    currentUrl = '';
    clearTimer();
    writeLog('隧道启动失败：' + reason);
    emitState({ running: false, error: reason });
  }

  function next(reason) {
    if (sess !== session || gaveUp) return;
    index += 1;
    if (index >= hosts.length) {
      giveUp(reason || '所有隧道服务均不可用');
      return;
    }
    attempt();
  }

  function attempt() {
    if (sess !== session || gaveUp) return;
    const host = hosts[index];
    writeLog(`启动 SSH 隧道 → ${host}（端口 ${tunnelPort}）`);

    let child = null;
    try {
      child = spawnTunnel(host, tunnelPort, sess, {
        onGone: (why) => {
          if (sess !== session || gaveUp) return;
          writeLog(`${host} 未建立隧道（${why}），尝试备用服务…`);
          next(host + '：' + why);
        },
      });
    } catch (e) {
      writeLog('SSH 启动异常：' + ((e && e.message) || e));
    }

    if (!child) {
      next('SSH 不可用');
      return;
    }

    started = true;
    clearTimer();
    const timer = setTimeout(() => {
      if (sess !== session || gaveUp) return;
      if (proc !== child) return;
      // 超时：先断开与本进程的关联再 kill，旧 exit 就不会影响接下来要起的新进程
      proc = null;
      currentUrl = '';
      clearTimer();
      killChild(child);
      writeLog(`${host} 超时（${Math.round(CONNECT_TIMEOUT / 1000)} 秒），尝试备用隧道服务…`);
      next(host + ' 超时');
    }, CONNECT_TIMEOUT);
    if (sess === session && !gaveUp) timeoutTimer = timer;
  }

  attempt();

  if (!started) {
    // 所有服务都连 spawn 都没成功（典型：Windows 没有 ssh）
    proc = null;
    currentUrl = '';
    clearTimer();
    return { ok: false, error: 'SSH 不可用（未找到 ssh 命令）' };
  }
  return { ok: true, pending: true };
}

/**
 * 停止隧道。
 * @param {{silent?: boolean}} [opts] silent 内部切换时不向渲染层发 running:false
 * @returns {{ok: true}} 统一返回结构，调用方可直接判 r.ok
 */
function stopTunnel(opts) {
  opts = opts || {};
  // 会话号自增：所有旧进程的 data/exit/error 都因身份不匹配被忽略
  session += 1;
  clearTimer();
  const old = proc;
  proc = null;
  currentUrl = '';
  killChild(old);
  if (!opts.silent) emitState({ running: false });
  return { ok: true };
}

module.exports = { startTunnel, stopTunnel, getStatus, parseUrl };
