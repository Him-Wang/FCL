/* FCL · 替代联机方案
 *
 * 三种模式：
 *   frp    —— FRP 内网穿透（无需管理员，需要一台有公网 IP 的 VPS 跑 frps）
 *   guide  —— 路由器端口转发引导（自动检测路由器型号，给出图文步骤）
 *   cloud  —— 云服务器一键部署引导（生成 server.properties + 启动脚本）
 *
 * 设计原则：
 *   - 不依赖管理员权限（FRP 客户端以普通用户运行）
 *   - 不捆绑第三方二进制（FRP 客户端运行时下载到 data/frp/）
 *   - 失败时给出明确指引，不静默吞错
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const os = require('os');
const net = require('./net');
const upnp = require('./upnp');

/* ---------------- FRP 内网穿透 ---------------- */

/** 官方 Release 版本（与 fatedier/frp 的 tag 一致） */
const FRP_VERSION = '0.61.1';
const FRP_REPO = 'fatedier/frp';
/** frpc 真身是十几 MB 的静态二进制，小于 1MB 的一定是错误页或半截文件 */
const BIN_MIN_SIZE = 1024 * 1024;

let frpProc = null;
let frpState = { running: false, serverAddr: '', serverPort: '', localPort: '', log: [] };

/** 由 main / ipc 注入的可写数据目录。打包后 __dirname 在 asar 内，绝不能往那里写 */
let dataDirOverride = '';
let logger = null;
/** 并发去重：下载按钮连点两次不要下两份 */
let ensureTask = null;

function logInfo(msg) {
  if (typeof logger !== 'function') return;
  try {
    logger(msg);
  } catch (e) {}
}

/**
 * 解析可写数据目录，优先级：
 *   1. configure() / startFrp({ dataDir }) 显式注入的目录（推荐，main.js 里传 DATA_DIR）
 *   2. Electron 的 app.getPath('userData')——main.js 已把它 setPath 到 DATA_DIR
 *   3. 兜底 ~/.fcl
 * 任何情况下都不使用 __dirname/../data，避免打包成 asar 后写盘失败。
 */
function resolveDataDir(explicit) {
  if (explicit) return path.resolve(String(explicit));
  if (dataDirOverride) return dataDirOverride;
  try {
    const electron = require('electron');
    const app = electron && electron.app;
    if (app && typeof app.getPath === 'function') {
      const p = app.getPath('userData');
      if (p) return (dataDirOverride = path.resolve(p));
    }
  } catch (e) {}
  const home = os.homedir() || os.tmpdir();
  return (dataDirOverride = path.join(home, '.fcl'));
}

function frpDir(explicitDir) {
  const d = path.join(resolveDataDir(explicitDir), 'frp');
  try {
    fs.mkdirSync(d, { recursive: true });
  } catch (e) {
    throw new Error(`FRP 目录不可写：${d}（${(e && e.message) || e}）`);
  }
  return d;
}

function binaryName() {
  return process.platform === 'win32' ? 'frpc.exe' : 'frpc';
}

function frpBinary(explicitDir) {
  return path.join(frpDir(explicitDir), binaryName());
}

/** 判断已有文件是不是能跑的 frpc（Windows 看 MZ 头，其它平台只看大小） */
function isUsableBinary(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size < BIN_MIN_SIZE) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(2);
      fs.readSync(fd, head, 0, 2, 0);
      if (process.platform === 'win32') return head[0] === 0x4d && head[1] === 0x5a;
      return true;
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return false;
  }
}

function assetName() {
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';
  const archMap = { x64: 'amd64', arm64: 'arm64', ia32: '386', arm: 'arm' };
  const arch = archMap[process.arch];
  if (!arch) throw new Error('不支持的 CPU 架构：' + process.arch);
  return `frp_${FRP_VERSION}_${platform}_${arch}.zip`;
}

/** 官方 SHA-256：GitHub API 的 asset.digest 优先，其次 release 附带的 checksums 文件 */
async function fetchAssetSha256(asset) {
  try {
    const rel = await net.getJSON(
      [`https://api.github.com/repos/${FRP_REPO}/releases/tags/v${FRP_VERSION}`],
      15000,
      { Accept: 'application/vnd.github+json' },
    );
    const item = ((rel && rel.assets) || []).find((a) => a && a.name === asset);
    const digest = item && item.digest;
    if (digest && /^sha256:[0-9a-f]{64}$/i.test(String(digest))) return String(digest).slice(7).toLowerCase();
  } catch (e) {
    logInfo('读取 GitHub Release 信息失败：' + ((e && e.message) || e));
  }

  try {
    const txt = await net.getText(
      [`https://github.com/${FRP_REPO}/releases/download/v${FRP_VERSION}/frp_sha256_checksums.txt`],
      15000,
    );
    for (const raw of String(txt).split(/\r?\n/)) {
      const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(raw.trim());
      if (m && m[2].trim() === asset) return m[1].toLowerCase();
    }
  } catch (e) {
    logInfo('读取官方校验文件失败：' + ((e && e.message) || e));
  }

  throw new Error(`无法获取 ${asset} 的官方 SHA-256 校验值，已拒绝下载（避免供应链篡改）`);
}

/** 跑一个子进程，非 0 退出即 reject */
function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      return reject(e);
    }
    let err = '';
    let settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      finish(reject, new Error(`${cmd} 超时（${Math.round((timeoutMs || 120000) / 1000)}s）`));
    }, timeoutMs || 120000);
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (d) => {
        if (err.length < 4000) err += String(d);
      });
    }
    if (typeof child.on === 'function') {
      child.on('error', (e) => finish(reject, e));
      child.on('exit', (code) => {
        if (code === 0) return finish(resolve);
        finish(reject, new Error(`${cmd} 退出码 ${code}${err ? '：' + err.trim().slice(0, 300) : ''}`));
      });
    }
  });
}

/** 解压 zip：Windows 10+ 自带 bsdtar 直接支持 zip；失败再用 PowerShell Expand-Archive */
async function extractZip(zip, dir) {
  const failures = [];
  try {
    await run('tar', ['-xf', zip, '-C', dir], 180000);
    return;
  } catch (e) {
    failures.push('tar：' + ((e && e.message) || e));
  }
  if (process.platform === 'win32') {
    const esc = (s) => String(s).replace(/'/g, "''");
    const ps = `Expand-Archive -LiteralPath '${esc(zip)}' -DestinationPath '${esc(dir)}' -Force`;
    try {
      await run(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        180000,
      );
      return;
    } catch (e) {
      failures.push('PowerShell：' + ((e && e.message) || e));
    }
  }
  throw new Error('解压 FRP 压缩包失败（' + failures.join('；') + '）');
}

/** 在解压目录里找 frpc（官方 zip 会套一层 frp_x.y.z_os_arch/） */
function findBinary(dir, name, depth) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return null;
  }
  for (const ent of entries) {
    if (ent.isFile() && ent.name.toLowerCase() === name.toLowerCase()) return path.join(dir, ent.name);
  }
  if (depth <= 0) return null;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const found = findBinary(path.join(dir, ent.name), name, depth - 1);
    if (found) return found;
  }
  return null;
}

function removeQuiet(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch (e) {}
}

/**
 * 把下载失败翻译成能照着做的提示。
 * 实测（Windows 11 + Defender）：frpc 会被判成 HackTool/病毒，zip 写入后读取直接返回
 * ERROR_VIRUS_INFECTED，Node 侧表现为 `UNKNOWN: unknown error, open '...part'`，
 * 用户看到这种报错完全不知道该怎么办，所以这里单独给出排除项 / 手动放置的办法。
 */
function downloadErrorHint(e, asset, dir) {
  const msg = String((e && e.message) || e);
  const blocked = /UNKNOWN|virus|病毒|垃圾软件|EPERM|EBUSY|EACCES|EIO/i.test(msg);
  const manual =
    `可手动下载 https://github.com/${FRP_REPO}/releases/download/v${FRP_VERSION}/${asset} ，` +
    `解压出 ${binaryName()} 放到：${dir}`;
  if (blocked) {
    return (
      `FRP 客户端下载被安全软件拦截（${asset}）：${msg.split('\n')[0]}\n` +
        `Windows Defender 常把 frpc 判为 HackTool（zip 刚写入就会被锁成不可读）。处理办法：\n` +
        `  1) 在「Windows 安全中心 → 病毒和威胁防护 → 排除项」里添加文件夹 ${dir}，然后重试；\n` +
        `  2) 或${manual.replace(/^可/, '')}`
    );
  }
  return `FRP 客户端下载失败（${asset}）：${msg.split('\n')[0]}\n${manual}`;
}

/**
 * 确保 frpc 可用：下载官方 zip（带 SHA-256 校验）→ 解压 → 取出 frpc.exe。
 * 只用官方 GitHub Release，不降级到任何镜像。
 */
async function ensureFrpBinary(opt) {
  opt = opt || {};
  const dir = frpDir(opt.dataDir);
  const bin = path.join(dir, binaryName());
  if (isUsableBinary(bin)) return bin;

  if (ensureTask) return ensureTask;

  ensureTask = (async () => {
    const asset = assetName();
    const url = `https://github.com/${FRP_REPO}/releases/download/v${FRP_VERSION}/${asset}`;
    const zip = path.join(dir, asset);

    logInfo(`下载 FRP 客户端 v${FRP_VERSION}（${asset}）…`);
    const expected = await fetchAssetSha256(asset);

    removeQuiet(zip);
    try {
      await net.download([url], zip, (done, total) => {
        if (typeof opt.onProgress === 'function') opt.onProgress(done, total);
      }, { sha256: expected, timeout: 120000 });
    } catch (e) {
      removeQuiet(zip);
      throw new Error(downloadErrorHint(e, asset, dir));
    }

    logInfo('校验通过，解压中…');
    await extractZip(zip, dir);

    const found = findBinary(dir, binaryName(), 3);
    if (!found) throw new Error(`压缩包里没找到 ${binaryName()}（解压目录：${dir}）`);
    removeQuiet(bin);
    try {
      fs.renameSync(found, bin);
    } catch (e) {
      fs.copyFileSync(found, bin);
      removeQuiet(found);
    }
    if (process.platform !== 'win32') {
      try { fs.chmodSync(bin, 0o755); } catch (e) {}
    }
    removeQuiet(zip);
    removeQuiet(zip + '.part');

    if (!isUsableBinary(bin)) throw new Error('解压出的 frpc 不可用（大小或文件头异常）');
    logInfo('FRP 客户端就绪：' + bin);
    return bin;
  })().finally(() => {
    ensureTask = null;
  });

  return ensureTask;
}

function tomlString(v) {
  return '"' + String(v).replace(/[\u0000-\u001f]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function checkPort(name, value, fallback) {
  const n = value == null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} 端口无效（需为 1-65535 的整数）`);
  return n;
}

/**
 * 生成 FRP 客户端配置（frp v0.52+ 只认 TOML，旧的 frpc.ini 不再读取）。
 * 注：opt.vhost 仅为兼容旧调用方保留，TCP 代理不需要 vhost（vhost_http_port 只属于 HTTP 代理），
 *     这里不再把它写进配置，也不再拿它当「开加密/压缩」的开关。
 */
function writeFrpConfig(opt, targetDir) {
  opt = opt || {};
  const serverAddr = String(opt.serverAddr || '').trim();
  if (!serverAddr || !/^[a-z0-9.-]+$/i.test(serverAddr)) throw new Error('FRP 服务端地址格式无效');

  const serverPort = checkPort('serverPort', opt.serverPort, 7000);
  const localPort = checkPort('localPort', opt.localPort, 25565);
  const remotePort = checkPort('remotePort', opt.remotePort, 25565);
  const token = String(opt.token || (opt.auth && opt.auth.token) || '').trim();

  const lines = [
    '# FCL 生成的 FRP 客户端配置（TOML）',
    '# frp v0.52 起只支持 TOML，旧版 frpc.ini 已不再读取。',
    '# 修改后重启 FRP 生效。',
    `serverAddr = ${tomlString(serverAddr)}`,
    `serverPort = ${serverPort}`,
  ];
  if (token) {
    lines.push(`auth.token = ${tomlString(token)}`);
  } else {
    lines.push('# 服务端启用了 token 鉴权时，取消下一行注释并填写', '# auth.token = "你的 token"');
  }
  lines.push(
    '',
    'log.level = "info"',
    '',
    '[[proxies]]',
    'name = "fcl-mc"',
    'type = "tcp"',
    'localIP = "127.0.0.1"',
    `localPort = ${localPort}`,
    `remotePort = ${remotePort}`,
  );

  const dir = targetDir || frpDir(opt.dataDir);
  const file = path.join(dir, 'frpc.toml');
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch (e) {} // 里面有 token，别给别的用户读
  }
  // 清掉旧 INI：新版 frpc 不读它，留着只会让人以为旧配置还在生效
  removeQuiet(path.join(dir, 'frpc.ini'));
  return file;
}

/** 启动 FRP 客户端 */
async function startFrp(opt) {
  opt = opt || {};
  if (frpProc) throw new Error('FRP 已经在运行');
  if (typeof opt.onLog === 'function') logger = opt.onLog;

  // 参数先校验再下载，地址写错不该先下几十 MB
  const serverAddr = String(opt.serverAddr || '').trim();
  if (!serverAddr || !/^[a-z0-9.-]+$/i.test(serverAddr)) throw new Error('FRP 服务端地址格式无效');
  const serverPort = checkPort('serverPort', opt.serverPort, 7000);
  const localPort = checkPort('localPort', opt.localPort, 25565);
  const remotePort = checkPort('remotePort', opt.remotePort, 25565);

  const bin = await ensureFrpBinary({ dataDir: opt.dataDir, onProgress: opt.onProgress });
  const configFile = writeFrpConfig(opt);

  frpState = { running: true, serverAddr, serverPort, localPort, remotePort, log: [] };

  let p;
  try {
    p = spawn(bin, ['-c', configFile], {
      cwd: frpDir(opt.dataDir),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env),
    });
  } catch (e) {
    frpState.running = false;
    throw new Error('FRP 启动失败：' + ((e && e.message) || e));
  }
  frpProc = p;

  const push = (line) => {
    if (typeof line !== 'string') return;
    for (const l of line.split(/\r?\n/)) {
      if (!l.trim()) continue;
      frpState.log.push(l);
      if (frpState.log.length > 500) frpState.log.shift();
      if (typeof opt.onLog === 'function') opt.onLog(l);
    }
  };
  if (p.stdout && typeof p.stdout.setEncoding === 'function') p.stdout.setEncoding('utf8');
  if (p.stderr && typeof p.stderr.setEncoding === 'function') p.stderr.setEncoding('utf8');
  if (p.stdout && typeof p.stdout.on === 'function') p.stdout.on('data', push);
  if (p.stderr && typeof p.stderr.on === 'function') p.stderr.on('data', push);

  /** 进程结束：只有「当前这个进程」才允许清状态，避免旧进程晚到的 exit 踩到新进程 */
  const onGone = (st) => {
    if (frpProc !== p) return;
    frpProc = null;
    frpState.running = false;
    if (typeof opt.onState === 'function') opt.onState(st);
  };
  if (typeof p.on === 'function') {
    p.on('exit', (code) => {
      push(`frpc 已退出（代码 ${code == null ? '未知' : code}）`);
      onGone({ running: false, code: code == null ? -1 : code });
    });
    p.on('error', (e) => {
      const msg = String((e && e.message) || e);
      push('[错误] ' + msg);
      onGone({ running: false, error: msg });
    });
  }

  return { running: true, serverAddr: frpState.serverAddr, serverPort: frpState.serverPort, remotePort: frpState.remotePort };
}

/** 停止 FRP：先断开身份再 kill，旧进程随后的 exit 不会再改状态 */
function stopFrp() {
  if (!frpProc) return false;
  const p = frpProc;
  frpProc = null;
  frpState.running = false;
  try {
    if (p.exitCode == null) p.kill();
  } catch (e) {}
  return true;
}

// 进程退出兜底：主进程被关掉时尽量别留下孤儿 frpc
try {
  process.once('exit', () => {
    if (!frpProc) return;
    try { frpProc.kill(); } catch (e) {}
    frpProc = null;
  });
} catch (e) {}

function frpStatus() {
  let dir = '';
  let ready = false;
  try {
    dir = frpDir();
    ready = isUsableBinary(path.join(dir, binaryName()));
  } catch (e) {
    // 数据目录不可写时别让状态查询本身炸掉
  }
  return {
    running: !!frpProc,
    serverAddr: frpState.serverAddr || '',
    serverPort: frpState.serverPort || '',
    localPort: frpState.localPort || '',
    remotePort: frpState.remotePort || '',
    dir,
    logTail: (frpState.log || []).slice(-60).join('\n'),
    binaryReady: ready,
  };
}

/**
 * 注入运行上下文（推荐由 main.js 在 app ready 后调用一次）：
 *   netalt.configure({ dataDir: DATA_DIR, onLog })
 * 不调用也能用：会自动取 Electron 的 userData（main.js 已 setPath 到 DATA_DIR）。
 */
function configure(ctx) {
  ctx = ctx || {};
  const d = ctx.dataDir || ctx.DATA_DIR;
  if (d) dataDirOverride = path.resolve(String(d));
  if (typeof ctx.onLog === 'function') logger = ctx.onLog;
  return { dataDir: resolveDataDir() };
}

/* ---------------- 路由器检测 + 端口转发引导 ---------------- */

/** 通过 UPnP 获取路由器型号和 WAN IP */
async function detectRouter() {
  const result = { model: '', wanIp: '', upnpAvailable: false };

  // 1. 尝试 UPnP 发现
  try {
    const locations = await upnp.udpProbe(3000);
    if (locations.length > 0) {
      result.upnpAvailable = true;
      // 获取设备描述
      for (const loc of locations.slice(0, 2)) {
        try {
          const xml = await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn, v) => {
              if (settled) return;
              settled = true;
              fn(v);
            };
            const req = http.get(loc, { timeout: 5000 }, (res) => {
              let data = '';
              res.setEncoding('utf8');
              res.on('data', (c) => (data += c));
              res.on('end', () => finish(resolve, data));
              res.on('error', (e) => finish(reject, e));
            });
            // 只 destroy 不会让 Promise 落定，必须显式 reject（否则路由器探测永远挂着）
            req.on('timeout', () => {
              const err = new Error('读取路由器描述超时');
              try { req.destroy(err); } catch (e) {}
              finish(reject, err);
            });
            req.on('error', (e) => finish(reject, e));
          });
          const model = /<modelName>([^<]+)<\/modelName>/i.exec(xml);
          const desc = /<deviceDescription>([^<]+)<\/deviceDescription>/i.exec(xml) || /<friendlyName>([^<]+)<\/friendlyName>/i.exec(xml);
          if (model) result.model = model[1].trim();
          else if (desc) result.model = desc[1].trim();
          break;
        } catch (e) {}
      }
    }
  } catch (e) {}

  // 2. 获取公网 IP
  try {
    const txt = await net.getText(['https://api.ipify.org?format=json', 'https://ipv4.icanhazip.com'], 6000);
    const ip = (String(txt).match(/(\d{1,3}(?:\.\d{1,3}){3})/) || [])[1];
    if (ip) result.wanIp = ip;
  } catch (e) {}

  return result;
}

/** 根据路由器型号生成端口转发图文引导 */
function generateGuide(routerInfo, port) {
  const model = (routerInfo.model || '').toLowerCase();
  const wanIp = routerInfo.wanIp || '你的公网 IP';
  const p = Number(port) || 25565;
  const localIp = (() => {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const a of ifs[name] || []) {
        if (a.family === 'IPv4' && !a.internal) return a.address;
      }
    }
    return '192.168.1.100';
  })();

  let steps = [];

  // 通用步骤
  steps.push({
    title: '登录路由器管理页面',
    desc: `打开浏览器，访问路由器管理地址（常见：192.168.1.1、192.168.0.1、192.168.31.1、192.168.50.1），输入管理员密码登录。`,
  });

  // 按品牌定制
  if (/tp-?link|tp_link|tplink/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「应用管理」→「转发规则」→「添加转发规则」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口填 ${port}，内部端口填 ${port}，协议选 TCP，内部 IP 填 ${localIp}，描述填 FCL-Minecraft，保存。`,
    });
  } else if (/asus|华硕/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「WAN」→「虚拟服务器」→「新增」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `服务端口填 ${port}，IP 地址填 ${localIp}，协议选 TCP，端口范围填 ${port}，保存。`,
    });
  } else if (/netgear|网件/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「Advanced」→「Port Forwarding / Port Triggering」→「Port Forwarding」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `Service Name 填 FCL，External Starting Port 填 ${port}，Internal Starting Port 填 ${port}，Internal IP 填 ${localIp}，Protocol 选 TCP，保存。`,
    });
  } else if (/huawei|华为/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「更多功能」→「安全设置」→「NAT 服务」→「添加规则」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `规则名称填 FCL-Minecraft，内部 IP 填 ${localIp}，外部端口填 ${port}，内部端口填 ${port}，协议选 TCP，保存。`,
    });
  } else if (/xiaomi|小米|redmi/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「常用设置」→「高级设置」→「IPv4 虚拟服务器」→「添加」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `名称填 FCL-Minecraft，端口填 ${port}，内网 IP 填 ${localIp}，保存。`,
    });
  } else if (/h3c|新华三/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「网络」→「NAT」→「虚拟服务器」→「添加」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口填 ${port}，内部端口填 ${port}，内部 IP 填 ${localIp}，协议选 TCP，保存。`,
    });
  } else if (/mercury|水星/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「转发规则」→「虚拟服务器」→「添加」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口填 ${port}，内部端口填 ${port}，内部 IP 填 ${localIp}，协议选 TCP，保存。`,
    });
  } else if (/tenda|腾达/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「高级设置」→「虚拟服务器」→「添加」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口填 ${port}，内部端口填 ${port}，内部 IP 填 ${localIp}，协议选 TCP，保存。`,
    });
  } else {
    steps.push({
      title: '找到转发规则',
      desc: `不同品牌路由器菜单名称不同，通常在「转发规则」「虚拟服务器」「NAT」「端口映射」等菜单下。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口（或 WAN 端口）填 ${port}，内部端口（或 LAN 端口）填 ${port}，协议选 TCP，内部 IP 填 ${localIp}，保存。`,
    });
  }

  // 通用收尾
  steps.push({
    title: '验证端口转发',
    desc: `转发规则添加后，用手机流量（断开WiFi）打开 Minecraft，在多人游戏里直接连接 ${wanIp}:${port}，能进就说明成功了。`,
  });
  steps.push({
    title: '防火墙放行',
    desc: `如果 Windows 防火墙拦截，在「防火墙放行端口」按钮点一下放行 TCP ${port}。`,
  });

  return {
    routerModel: routerInfo.model || '未知型号',
    wanIp,
    localIp,
    port: p,
    upnpAvailable: routerInfo.upnpAvailable,
    steps,
  };
}

/* ---------------- 云服务器一键部署引导 ---------------- */

function generateCloudGuide(opt) {
  const mc = String(opt.mc || '26.3');
  const kind = String(opt.kind || 'paper');
  const port = Number(opt.port || 25565);
  const mem = Number(opt.mem || 2048);

  return {
    mc,
    kind,
    port,
    mem,
    steps: [
      {
        title: '选择云服务器',
        desc: `推荐用以下任一服务商（都有免费试用或低价套餐）：\n` +
          `• Oracle Cloud ARM 永久免费（4核24G）— 适合长期开服\n` +
          `• 腾讯云轻量 2核2G ¥35/月 — 适合轻度游玩\n` +
          `• 阿里云 ECS 2核2G 按量付费 — 适合临时开服\n` +
          `• Racknerd / BandwagonHost 便宜 VPS — 适合预算有限`,
      },
      {
        title: '安装 Java',
        desc: `SSH 登录云服务器后执行：\n` +
          `apt update && apt install -y openjdk-21-jre-headless   # Debian/Ubuntu\n` +
          `或 yum install -y java-21-openjdk-headless              # CentOS`,
      },
      {
        title: '下载服务端',
        desc: `Paper 版：${mc} 需要 Paper 1.21+ ，到 https://fill.papermc.io/v3/projects/paper/versions/${mc}/builds 下载最新 STABLE 构建。\n` +
          `原版：到 https://www.minecraft.net/en-us/download/server 下载 ${mc} 服务端 jar。`,
      },
      {
        title: '配置 server.properties',
        desc: `创建 server.properties，写入：\n` +
          `server-port=${port}\n` +
          `online-mode=false\n` +
          `max-players=20\n` +
          `motd=FCL Cloud Server\n` +
          `spawn-protection=0\n` +
          `level-name=world`,
      },
      {
        title: '创建启动脚本',
        desc: `start.sh：\n` +
          `#!/bin/bash\n` +
          `java -Xms${Math.min(1024, mem)}M -Xmx${mem}M -jar paper-${mc}-*.jar nogui\n` +
          `chmod +x start.sh && ./start.sh`,
      },
      {
        title: '放行端口',
        desc: `云服务商控制台安全组/防火墙放行 TCP ${port}。\n` +
          `服务器系统防火墙：ufw allow ${port}/tcp`,
      },
      {
        title: '连接',
        desc: `朋友打开 Minecraft → 多人游戏 → 直接连接 → 输入 云服务器公网IP:${port}`,
      },
    ],
  };
}

module.exports = {
  configure,
  dataDir: resolveDataDir,
  frp: {
    start: startFrp,
    stop: stopFrp,
    status: frpStatus,
    ensureBinary: ensureFrpBinary,
    // 解压相关的小工具，导出只为可单测（zip 解压是这条链路上最容易坏的一环）
    extract: extractZip,
    findBinary,
  },
  detect: detectRouter,
  guide: generateGuide,
  cloud: generateCloudGuide,
};
