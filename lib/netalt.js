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
const { spawn } = require('child_process');
const os = require('os');
const net = require('./net');
const upnp = require('./upnp');

/* ---------------- FRP 内网穿透 ---------------- */

let frpProc = null;
let frpState = { running: false, serverAddr: '', serverPort: '', localPort: '', vhost: '', log: [] };

function frpDir() {
  const d = path.join(__dirname, '..', 'data', 'frp');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function frpBinary() {
  return path.join(frpDir(), 'frpc.exe');
}

/** 下载 FRP 客户端到 data/frp/frpc.exe */
async function ensureFrpBinary() {
  const bin = frpBinary();
  if (fs.existsSync(bin) && fs.statSync(bin).size > 1024 * 1024) return bin;

  // 从 GitHub Release 下载最新 frpc
  const urls = [
    'https://github.com/fatedier/frp/releases/download/v0.61.1/frpc_windows_amd64.exe',
    'https://ghp.ci/https://github.com/fatedier/frp/releases/download/v0.61.1/frpc_windows_amd64.exe',
    'https://mirror.ghproxy.com/https://github.com/fatedier/frp/releases/download/v0.61.1/frpc_windows_amd64.exe',
  ];
  for (const url of urls) {
    try {
      await net.download(url, bin, (done, total) => {}, {});
      if (fs.existsSync(bin) && fs.statSync(bin).size > 1024 * 1024) return bin;
    } catch (e) {
      // 尝试下一个镜像
    }
  }
  throw new Error('FRP 客户端下载失败（所有镜像均不可用），请手动下载 frpc.exe 到 data/frp/ 目录');
}

/** 生成 FRP 客户端配置文件 */
function writeFrpConfig(opt) {
  const serverAddr = String(opt.serverAddr || '').trim();
  const serverPort = Number(opt.serverPort) || 7000;
  const localPort = Number(opt.localPort) || 25565;
  const remotePort = Number(opt.remotePort) || 25565;
  const vhost = String(opt.vhost || '').trim();

  if (!serverAddr) throw new Error('请填写 FRP 服务端地址');

  const config = `# FCL 生成的 FRP 客户端配置
# 修改后重启 FRP 生效
serverAddr = ${serverAddr}
serverPort = ${serverPort}

[mc]
type = tcp
localIP = 127.0.0.1
localPort = ${localPort}
remotePort = ${remotePort}
${vhost ? 'useEncryption = true\nuseCompression = true' : ''}
`;
  const file = path.join(frpDir(), 'frpc.ini');
  fs.writeFileSync(file, config, 'utf8');
  return file;
}

/** 启动 FRP 客户端 */
async function startFrp(opt) {
  if (frpProc) throw new Error('FRP 已经在运行');
  const bin = await ensureFrpBinary();
  const configFile = writeFrpConfig(opt);
  frpState = {
    running: true,
    serverAddr: String(opt.serverAddr || '').trim(),
    serverPort: Number(opt.serverPort) || 7000,
    localPort: Number(opt.localPort) || 25565,
    remotePort: Number(opt.remotePort) || 25565,
    vhost: String(opt.vhost || '').trim(),
    log: [],
  };

  const p = spawn(bin, ['-c', configFile], {
    cwd: frpDir(),
    windowsHide: true,
    env: Object.assign({}, process.env),
  });
  frpProc = p;

  const push = (line) => {
    if (typeof line !== 'string') return;
    for (const l of line.split(/\r?\n/)) {
      if (!l.trim()) continue;
      frpState.log.push(l);
      if (frpState.log.length > 500) frpState.log.shift();
      opt.onLog && opt.onLog(l);
    }
  };
  p.stdout.setEncoding('utf8');
  p.stderr.setEncoding('utf8');
  p.stdout.on('data', push);
  p.stderr.on('data', push);
  p.on('exit', (code) => {
    frpProc = null;
    frpState.running = false;
    opt.onState && opt.onState({ running: false, code });
  });
  p.on('error', (e) => {
    frpProc = null;
    frpState.running = false;
    opt.onLog && opt.onLog('[错误] ' + (e.message || e));
    opt.onState && opt.onState({ running: false, error: String(e.message || e) });
  });

  return { running: true, serverAddr: frpState.serverAddr, remotePort: frpState.remotePort };
}

function stopFrp() {
  if (!frpProc) return false;
  try { frpProc.kill(); } catch (e) {}
  frpProc = null;
  frpState.running = false;
  return true;
}

function frpStatus() {
  return {
    running: !!frpProc,
    serverAddr: frpState.serverAddr || '',
    serverPort: frpState.serverPort || '',
    localPort: frpState.localPort || '',
    remotePort: frpState.remotePort || '',
    logTail: (frpState.log || []).slice(-60).join('\n'),
    binaryReady: fs.existsSync(frpBinary()) && fs.statSync(frpBinary()).size > 1024 * 1024,
  };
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
            const req = require('http').get(loc, { timeout: 5000 }, (res) => {
              let data = '';
              res.setEncoding('utf8');
              res.on('data', (c) => (data += c));
              res.on('end', () => resolve(data));
            });
            req.on('timeout', () => req.destroy());
            req.on('error', reject);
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
      desc: `外部端口填 ${p}，内部端口填 ${p}，协议选 TCP，内部 IP 填 ${localIp}，描述填 FCL-Minecraft，保存。`,
    });
  } else if (/asus|华硕/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「WAN」→「虚拟服务器」→「新增」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `服务端口填 ${p}，IP 地址填 ${localIp}，协议选 TCP，端口范围填 ${p}，保存。`,
    });
  } else if (/netgear|网件/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「Advanced」→「Port Forwarding / Port Triggering」→「Port Forwarding」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `Service Name 填 FCL，External Starting Port 填 ${p}，Internal Starting Port 填 ${p}，Internal IP 填 ${localIp}，Protocol 选 TCP，保存。`,
    });
  } else if (/huawei|华为/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「更多功能」→「安全设置」→「NAT 服务」→「添加规则」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `规则名称填 FCL-Minecraft，内部 IP 填 ${localIp}，外部端口填 ${p}，内部端口填 ${p}，协议选 TCP，保存。`,
    });
  } else if (/xiaomi|小米|redmi/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「常用设置」→「高级设置」→「IPv4 虚拟服务器」→「添加」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `名称填 FCL-Minecraft，端口填 ${p}，内网 IP 填 ${localIp}，保存。`,
    });
  } else if (/h3c|新华三/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「网络」→「NAT」→「虚拟服务器」→「添加」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口填 ${p}，内部端口填 ${p}，内部 IP 填 ${localIp}，协议选 TCP，保存。`,
    });
  } else if (/mercury|水星/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「转发规则」→「虚拟服务器」→「添加」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口填 ${p}，内部端口填 ${p}，内部 IP 填 ${localIp}，协议选 TCP，保存。`,
    });
  } else if (/tenda|腾达/.test(model)) {
    steps.push({
      title: '找到转发规则',
      desc: `进入「高级设置」→「虚拟服务器」→「添加」。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口填 ${p}，内部端口填 ${p}，内部 IP 填 ${localIp}，协议选 TCP，保存。`,
    });
  } else {
    steps.push({
      title: '找到转发规则',
      desc: `不同品牌路由器菜单名称不同，通常在「转发规则」「虚拟服务器」「NAT」「端口映射」等菜单下。`,
    });
    steps.push({
      title: '填写规则',
      desc: `外部端口（或 WAN 端口）填 ${p}，内部端口（或 LAN 端口）填 ${p}，协议选 TCP，内部 IP 填 ${localIp}，保存。`,
    });
  }

  // 通用收尾
  steps.push({
    title: '验证端口转发',
    desc: `转发规则添加后，用手机流量（断开WiFi）打开 Minecraft，在多人游戏里直接连接 ${wanIp}:${p}，能进就说明成功了。`,
  });
  steps.push({
    title: '防火墙放行',
    desc: `如果 Windows 防火墙拦截，在「防火墙放行端口」按钮点一下放行 TCP ${p}。`,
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
          `server-port=${p}\n` +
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
        desc: `云服务商控制台安全组/防火墙放行 TCP ${p}。\n` +
          `服务器系统防火墙：ufw allow ${p}/tcp`,
      },
      {
        title: '连接',
        desc: `朋友打开 Minecraft → 多人游戏 → 直接连接 → 输入 云服务器公网IP:${p}`,
      },
    ],
  };
}

module.exports = {
  frp: { start: startFrp, stop: stopFrp, status: frpStatus, ensureBinary: ensureFrpBinary },
  detect: detectRouter,
  guide: generateGuide,
  cloud: generateCloudGuide,
};
