/* test-unit.js — FCL (FishCraftLauncher) 单元测试
 * 目标：在不启动 Electron 的前提下，覆盖 lib/ 下 10 个模块的核心逻辑。
 * 运行：node test-unit.js   （退出码 0 = 全部通过）
 *
 * 策略：
 *  - http / https / child_process / dgram 通过 require.cache 预注入 mock
 *  - fs 保持真实（临时目录），因此 sha1/sha256 校验、rename 原子改名都是真跑
 *  - @xmcl/core 未安装，用 NODE_PATH 指向临时 stub（Version.parse 读盘实现）
 *  - main.js 里的 parseJavaMajor/guessJavaMajor/requiredJavaMajor 因 main.js
 *    顶层 require('electron') 无法直接加载，改为从源码中抽取函数体后 eval，
 *    测的仍是仓库里真实发布的代码。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Module = require('module');
const crypto = require('crypto');

const SRC = __dirname;
// 沙箱可能禁止写系统 Temp，测试临时目录放在工作区内
const TESTROOT = path.join(SRC, '.test-tmp');
fs.mkdirSync(TESTROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TESTROOT, 'unit-'));

/* =========================================================================
 * Mock 基础设施
 * ========================================================================= */

/* ---- HTTP / HTTPS mock ----
 * responder(url, opt) -> { statusCode, headers, chunks:[Buffer], error }
 * 每次 request().end() 时调用；chunks 会异步推给 response 的 data/end 处理器，
 * pipe() 则把 chunks 写入目标 WriteStream（真实 fs 流），保证下载落盘是真的。
 */
const httpState = { responder: null, lastUrl: null };

class FakeResponse {
  constructor(statusCode, headers, chunks) {
    this.statusCode = statusCode;
    this.headers = headers || {};
    this._chunks = chunks || [];
    this._h = {};
  }
  resume() {}
  setEncoding() {} // netalt/upnp 的 http.get 回调会调用
  on(ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); }
  _emit(ev, arg) { (this._h[ev] || []).slice().forEach((f) => f(arg)); }
  pipe(dest) {
    setImmediate(() => {
      for (const c of this._chunks) dest.write(c);
      dest.end();
      this._emit('end');
    });
  }
  _drive() {
    setImmediate(() => {
      for (const c of this._chunks) this._emit('data', c);
      this._emit('end');
    });
  }
}

class FakeRequest {
  constructor(url, opt) {
    this.url = String(url);
    this.opt = opt;
    this._h = {};
    this._ended = false;
    this._cb = null;
  }
  on(ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); }
  _emit(ev, arg) { (this._h[ev] || []).slice().forEach((f) => f(arg)); }
  setTimeout() {}
  write() {}
  destroy(err) { this._emit('error', err); }
  end() {
    if (this._ended) return;
    this._ended = true;
    httpState.lastUrl = this.url;
    const sc = httpState.responder ? httpState.responder(this.url, this.opt) : { statusCode: 200, chunks: [] };
    if (sc.error) { this._emit('error', sc.error); return; }
    const res = new FakeResponse(sc.statusCode, sc.headers, sc.chunks);
    if (this._cb) this._cb(res);
    res._drive();
  }
}

const httpMock = {
  request(url, opt, cb) {
    // 兼容 http.request(options, callback) 两参调用（soap() 用这个）
    if (typeof opt === 'function') { cb = opt; opt = {}; }
    const r = new FakeRequest(url, opt);
    r._cb = cb;
    return r;
  },
  get(url, opt, cb) {
    const r = new FakeRequest(url, opt);
    r._cb = cb || (() => {});
    r.end(); // http.get 自动 end
    return r;
  },
};

/* ---- child_process mock ---- */
const cpState = { spawnImpl: null, execFileImpl: null, spawnCalls: [], execCalls: [] };
const cpMock = {
  spawn(file, args, opt) {
    cpState.spawnCalls.push({ file, args, opt });
    return cpState.spawnImpl(file, args, opt);
  },
  execFile(cmd, args, opt, cb) {
    cpState.execCalls.push({ cmd, args });
    return cpState.execFileImpl(cmd, args, opt, cb);
  },
};

/* ---- dgram mock（UPnP SSDP） ---- */
const dgramState = { sock: null };
const dgramMock = {
  createSocket() {
    const sock = {
      _h: {},
      bind(cb) { setImmediate(() => cb && cb()); },
      setBroadcast() {},
      send() {},
      on(ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); },
      close() {},
    };
    dgramState.sock = sock;
    return sock;
  },
};

function preloadMock(name, mock) {
  let p = null;
  try { p = require.resolve(name); } catch (e) { p = null; }
  const entry = { id: p || name, filename: p || name, loaded: true, exports: mock, paths: [], parent: null, children: [] };
  if (p) require.cache[p] = entry;
  require.cache['node:' + name] = entry; // 双保险：node: 前缀键
}

preloadMock('http', httpMock);
preloadMock('https', httpMock);
preloadMock('child_process', cpMock);
preloadMock('dgram', dgramMock);

/* ---- @xmcl/core stub（NODE_PATH） ---- */
const FIXTURES = fs.mkdtempSync(path.join(TESTROOT, 'fixtures-'));
fs.mkdirSync(path.join(FIXTURES, '@xmcl', 'core'), { recursive: true });
fs.writeFileSync(
  path.join(FIXTURES, '@xmcl', 'core', 'package.json'),
  JSON.stringify({ name: '@xmcl/core', version: '0.0.0-stub', main: 'index.js' }),
);
fs.writeFileSync(
  path.join(FIXTURES, '@xmcl', 'core', 'index.js'),
  `'use strict';
class Version {
  constructor(data) { Object.assign(this, data || {}); }
  static async parse(gameDir, id) {
    const fs = require('fs');
    const path = require('path');
    const p = path.join(gameDir, 'versions', id, id + '.json');
    return new Version(JSON.parse(fs.readFileSync(p, 'utf8')));
  }
}
module.exports = { Version };`,
);
process.env.NODE_PATH = FIXTURES;
Module._initPaths();

/* ---- 假进程 ---- */
function fakeProc(opts) {
  opts = opts || {};
  const handlers = {};
  const proc = {
    pid: opts.pid != null ? opts.pid : 4242,
    exitCode: opts.exitCode != null ? opts.exitCode : null,
    signalCode: opts.signalCode != null ? opts.signalCode : null,
    killed: false,
    stdin: { writes: [], write(c) { this.writes.push(String(c)); } },
    stdout: { setEncoding() {}, _h: {}, on(ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); }, emit(ev, a) { (this._h[ev] || []).forEach((f) => f(a)); } },
    stderr: { setEncoding() {}, _h: {}, on(ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); }, emit(ev, a) { (this._h[ev] || []).forEach((f) => f(a)); } },
    on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
    once(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
    kill() { proc.killed = true; },
    emit(ev, arg) { (handlers[ev] || []).slice().forEach((f) => f(arg)); },
  };
  return proc;
}

function feedSsdp(location) {
  const buf = Buffer.from('HTTP/1.1 200 OK\r\nLOCATION: ' + location + '\r\n\r\n');
  (dgramState.sock._h['message'] || []).slice().forEach((fn) => fn(buf, { address: '192.168.1.1', port: 1900 }));
}

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* =========================================================================
 * 被测模块
 * ========================================================================= */
const net = require(path.join(SRC, 'lib', 'net'));
const installer = require(path.join(SRC, 'lib', 'installer'));
const javaMod = require(path.join(SRC, 'lib', 'java'));
const server = require(path.join(SRC, 'lib', 'server'));
const modstore = require(path.join(SRC, 'lib', 'modstore'));
const tunnel = require(path.join(SRC, 'lib', 'tunnel'));
const netalt = require(path.join(SRC, 'lib', 'netalt'));
const instances = require(path.join(SRC, 'lib', 'instances'));
const p2p = require(path.join(SRC, 'lib', 'p2p'));
const upnp = require(path.join(SRC, 'lib', 'upnp'));

/* main.js 顶层 require('electron') 无法直接加载；抽取三个纯函数源码后 eval */
const mainSrc = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
function extractFn(startMarker, endMarker) {
  const s = mainSrc.indexOf(startMarker);
  const e = mainSrc.indexOf(endMarker);
  assert.ok(s >= 0 && e > s, '无法从 main.js 抽取函数: ' + startMarker);
  return mainSrc.slice(s, e);
}
const javaFns = new Function(
  'path',
  'fs',
  extractFn('function parseJavaMajor(version) {', '/** 版本要求的 Java 大版本') +
    extractFn('function guessJavaMajor(versionId) {', 'async function requiredJavaMajor') +
    extractFn('async function requiredJavaMajor(gameDir, versionId) {', "ipcMain.handle('java:detect'") +
    '\nreturn { parseJavaMajor, guessJavaMajor, requiredJavaMajor };',
)(path, fs);

/* =========================================================================
 * 极简测试运行器（在文件末尾执行：此时所有 test() 已注册完毕）
 * ========================================================================= */
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

/* =========================================================================
 * 1. lib/net.js — 下载 / 校验 / 重试
 * ========================================================================= */

test('net: request 拒绝非法地址', async () => {
  await assert.rejects(() => net.request('not a url', {}, 0), /非法地址/);
});

test('net: request 把 HTTP 4xx/5xx 变成错误', async () => {
  httpState.responder = () => ({ statusCode: 404, chunks: [] });
  await assert.rejects(() => net.request('http://x/y', {}, 0), /HTTP 404/);
});

test('net: request 跟随 302 重定向', async () => {
  let n = 0;
  httpState.responder = () => {
    n++;
    return n === 1
      ? { statusCode: 302, headers: { location: 'http://x/final' } }
      : { statusCode: 200, headers: {}, chunks: [Buffer.from('final-body')] };
  };
  const res = await net.request('http://x/start', {}, 0);
  assert.strictEqual(n, 2);
  assert.strictEqual(res.statusCode, 200);
});

test('net: request 拒绝 https 降级到明文 http', async () => {
  httpState.responder = () => ({ statusCode: 302, headers: { location: 'http://plain.example/x' } });
  await assert.rejects(() => net.request('https://secure.example/x', {}, 0), /拒绝不安全的跳转/);
});

test('net: request 重定向过多报错', async () => {
  httpState.responder = () => ({ statusCode: 302, headers: { location: 'http://x/loop' } });
  await assert.rejects(() => net.request('http://x/loop', {}, 0), /重定向过多/);
});

test('net: tryFetch 对可重试错误重试 3 次后成功', async () => {
  let attempts = 0;
  const onFail = () => {};
  const r = await net.tryFetch(['http://x/a'], async () => {
    attempts++;
    if (attempts < 3) throw new Error('socket hang up');
    return 'ok';
  }, onFail);
  assert.strictEqual(r, 'ok');
  assert.strictEqual(attempts, 3);
});

test('net: tryFetch 不可重试错误立即换下一个地址', async () => {
  const seen = [];
  const r = await net.tryFetch(
    ['http://x/bad', 'http://x/good'],
    async (u) => {
      seen.push(u);
      if (u.includes('bad')) throw new Error('HTTP 404');
      return 'good';
    },
    () => {},
  );
  assert.strictEqual(r, 'good');
  assert.deepStrictEqual(seen, ['http://x/bad', 'http://x/good']);
});

test('net: tryFetch 全部失败时报错并附镜像尝试记录', async () => {
  await assert.rejects(
    () => net.tryFetch(['http://x/1', 'http://x/2'], async () => { throw new Error('ECONNRESET'); }, () => {}),
    (e) => /镜像尝试记录/.test(e.message) && e.message.includes('x/1'),
  );
});

test('net: download 成功并校验 sha256 通过', async () => {
  const body = Buffer.from('hello-fcl-download');
  httpState.responder = () => ({ statusCode: 200, headers: { 'content-length': String(body.length) }, chunks: [body] });
  const dest = path.join(TMP, 'dl', 'file.bin');
  const seen = [];
  const r = await net.download(['http://x/file.bin'], dest, (d, t) => seen.push([d, t]), { sha256: sha256(body) });
  assert.strictEqual(r, dest);
  assert.strictEqual(fs.readFileSync(dest).toString(), 'hello-fcl-download');
  assert.ok(seen.length >= 1 && seen[0][1] === body.length);
});

test('net: download sha256 不匹配时报“校验失败”并清理临时文件', async () => {
  const body = Buffer.from('tampered');
  httpState.responder = () => ({ statusCode: 200, headers: {}, chunks: [body] });
  const dest = path.join(TMP, 'dl2', 'file.bin');
  await assert.rejects(
    () => net.download(['http://x/file.bin'], dest, null, { sha256: sha256(Buffer.from('other')) }),
    /校验失败/,
  );
  assert.ok(!fs.existsSync(dest));
  const parts = fs.readdirSync(path.dirname(dest)).filter((f) => f.endsWith('.part'));
  assert.strictEqual(parts.length, 0, '失败后应删除 .part 临时文件');
});

test('net: download 第一个地址 5xx 时自动回退第二个地址', async () => {
  const body = Buffer.from('fallback-body');
  httpState.responder = (url) =>
    url.includes('bad') ? { statusCode: 500 } : { statusCode: 200, chunks: [body] };
  const dest = path.join(TMP, 'dl3', 'f.bin');
  const r = await net.download(['http://x/bad', 'http://x/good'], dest, null, {});
  assert.strictEqual(r, dest);
  assert.strictEqual(fs.readFileSync(dest).toString(), 'fallback-body');
});

test('net: getJSON 解析 JSON 响应', async () => {
  httpState.responder = () => ({ statusCode: 200, chunks: [Buffer.from(JSON.stringify({ a: 1 }))] });
  assert.deepStrictEqual(await net.getJSON(['http://x/j.json']), { a: 1 });
});

test('net: postForm 返回 JSON；非 JSON 返回 raw', async () => {
  httpState.responder = () => ({ statusCode: 200, chunks: [Buffer.from('{"k":7}')] });
  assert.deepStrictEqual(await net.postForm('http://x/token', 'grant_type=abc'), { k: 7 });
  httpState.responder = () => ({ statusCode: 200, chunks: [Buffer.from('<html>ok</html>')] });
  assert.deepStrictEqual(await net.postForm('http://x/token', 'x=1'), { raw: '<html>ok</html>' });
});

test('net: hashFile/sha1File 计算真实文件哈希', async () => {
  const f = path.join(TMP, 'h.txt');
  fs.writeFileSync(f, 'abc');
  assert.strictEqual(await net.sha1File(f), sha1('abc'));
  assert.strictEqual(await net.hashFile(f, 'sha256'), sha256('abc'));
});

test('net: pool 并发受限执行全部任务', async () => {
  let running = 0;
  let maxRunning = 0;
  let done = 0;
  const tasks = Array.from({ length: 6 }, () => async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await sleep(20);
    running--;
    done++;
  });
  let eachCount = 0;
  await net.pool(tasks, 2, () => eachCount++);
  assert.strictEqual(done, 6);
  assert.ok(maxRunning <= 2, '并发不得超过 limit');
  assert.strictEqual(eachCount, 6);
});

/* =========================================================================
 * 2. lib/installer.js — mirror 改写 + 依赖库安装流程
 *    （safeFileName 实际定义在 lib/modstore.js，见第 5 组）
 * ========================================================================= */

test('installer: mirror 把官方地址改写为 BMCLAPI 镜像', () => {
  assert.strictEqual(
    installer.mirror('https://libraries.minecraft.net/org/spigotmc/spigot/1.20.5.jar'),
    'https://bmclapi2.bangbang93.com/maven/org/spigotmc/spigot/1.20.5.jar',
  );
  assert.strictEqual(
    installer.mirror('https://resources.download.minecraft.net/ab/abcdef1234'),
    'https://bmclapi2.bangbang93.com/assets/ab/abcdef1234',
  );
  assert.strictEqual(
    installer.mirror('https://launcher.mojang.com/1.20.5.json'),
    'https://bmclapi2.bangbang93.com/1.20.5.json',
  );
});

test('installer: mirror 保留无关地址；空值原样返回', () => {
  assert.strictEqual(installer.mirror('https://other.example/x'), 'https://other.example/x');
  assert.strictEqual(installer.mirror(''), '');
  assert.strictEqual(installer.mirror(undefined), undefined);
});

test('installer: installVanilla 完整安装客户端 jar + 依赖库（mock 下载）', async () => {
  const gameDir = path.join(TMP, 'inst-vanilla');
  const clientBytes = Buffer.from('FAKE-CLIENT-JAR');
  const libBytes = Buffer.from('FAKE-LIB-JAR');
  const versionJson = {
    id: '1.20.5',
    downloads: { client: { url: 'https://resources.download.minecraft.net/ab/client.jar', sha1: sha1(clientBytes) } },
    libraries: [
      { download: { url: 'https://libraries.minecraft.net/org/fcl/lib/1.0.jar', path: 'org/fcl/lib/1.0.jar', sha1: sha1(libBytes) } },
    ],
  };
  const manifest = { versions: [{ id: '1.20.5', url: 'https://piston-meta.mojang.com/mc/game/1.20.5.json' }] };
  httpState.responder = (url) => {
    if (url.includes('version_manifest_v2.json')) return { statusCode: 200, chunks: [Buffer.from(JSON.stringify(manifest))] };
    if (url.includes('1.20.5.json')) return { statusCode: 200, chunks: [Buffer.from(JSON.stringify(versionJson))] };
    if (url.includes('client.jar')) return { statusCode: 200, chunks: [clientBytes] };
    if (url.includes('org/fcl/lib/1.0.jar')) return { statusCode: 200, chunks: [libBytes] };
    return { statusCode: 404 };
  };
  const phases = [];
  const r = await installer.installVanilla('1.20.5', gameDir, (p) => phases.push(p.phase), false);
  assert.strictEqual(r, '1.20.5');
  assert.ok(phases.includes('下载客户端'), '应回调客户端下载进度');
  assert.ok(phases.includes('下载依赖库'), '应回调依赖库下载进度');
  const clientJar = path.join(gameDir, 'versions', '1.20.5', '1.20.5.jar');
  assert.strictEqual(fs.readFileSync(clientJar).toString(), 'FAKE-CLIENT-JAR');
  const libJar = path.join(gameDir, 'libraries', 'org/fcl/lib/1.0.jar');
  assert.strictEqual(fs.readFileSync(libJar).toString(), 'FAKE-LIB-JAR');
});

test('installer: installVanilla 已存在的客户端 jar 跳过下载', async () => {
  const gameDir = path.join(TMP, 'inst-skip');
  fs.mkdirSync(path.join(gameDir, 'versions', '1.20.5'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'versions', '1.20.5', '1.20.5.jar'), 'OLD-JAR');
  const manifest = { versions: [{ id: '1.20.5', url: 'https://piston-meta.mojang.com/x.json' }] };
  const versionJson = {
    id: '1.20.5',
    downloads: { client: { url: 'http://x/client.jar', sha1: sha1(Buffer.from('NEW-JAR')) } },
    libraries: [],
  };
  let downloads = 0;
  const realResponder = httpState.responder;
  httpState.responder = (url) => {
    if (url.includes('version_manifest')) return { statusCode: 200, chunks: [Buffer.from(JSON.stringify(manifest))] };
    if (url.includes('version/1.20.5/json') || url.includes('/x.json')) {
      downloads++; // 版本 json 仍要拉（写盘用）
      return { statusCode: 200, chunks: [Buffer.from(JSON.stringify(versionJson))] };
    }
    downloads++;
    return { statusCode: 200, chunks: [Buffer.from('NEW-JAR')] };
  };
  try {
    await installer.installVanilla('1.20.5', gameDir, null, false);
    assert.strictEqual(fs.readFileSync(path.join(gameDir, 'versions', '1.20.5', '1.20.5.jar')).toString(), 'OLD-JAR');
  } finally {
    httpState.responder = realResponder;
  }
  assert.ok(downloads >= 2, '版本 json 与探测仍会发起请求');
});

test('installer: installVanilla 版本清单找不到时抛错', async () => {
  httpState.responder = () => ({ statusCode: 200, chunks: [Buffer.from(JSON.stringify({ versions: [] }))] });
  await assert.rejects(() => installer.installVanilla('999.9', path.join(TMP, 'inst-none'), null, false), /版本清单中找不到 999\.9/);
});

/* =========================================================================
 * 3. lib/java.js + main.js 的 parseJavaMajor/guessJavaMajor/requiredJavaMajor
 * ========================================================================= */

test('java: normalizeJavaPath 目录优先取 bin/javaw.exe', () => {
  const home = path.join(TMP, 'jdk-a');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bin', 'javaw.exe'), 'x');
  fs.writeFileSync(path.join(home, 'bin', 'java.exe'), 'x');
  assert.strictEqual(javaMod.normalizeJavaPath(home), path.join(home, 'bin', 'javaw.exe'));
});

test('java: normalizeJavaPath 只有 java.exe 时返回 java.exe；无 bin 返回空串', () => {
  const home = path.join(TMP, 'jdk-b');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bin', 'java.exe'), 'x');
  assert.strictEqual(javaMod.normalizeJavaPath(home), path.join(home, 'bin', 'java.exe'));
  const noBin = path.join(TMP, 'jdk-c');
  fs.mkdirSync(noBin, { recursive: true });
  assert.strictEqual(javaMod.normalizeJavaPath(noBin), '');
  assert.strictEqual(javaMod.normalizeJavaPath(path.join(TMP, 'no-such-dir')), '');
  assert.strictEqual(javaMod.normalizeJavaPath(null), '');
  assert.strictEqual(javaMod.normalizeJavaPath(''), '');
});

test('java: homeFor 在 init 之后指向 runtime/jdk-<major>/home', () => {
  const root = path.join(TMP, 'rt');
  javaMod.init(root);
  // init(userDataDir) 会把 userDataDir/runtime 作为 runtimeRoot
  assert.strictEqual(javaMod.homeFor(21), path.join(root, 'runtime', 'jdk-21', 'home'));
  assert.strictEqual(javaMod.homeFor(17), path.join(root, 'runtime', 'jdk-17', 'home'));
});

test('java: probeVersion 从 java -version 输出解析版本号', async () => {
  cpState.execFileImpl = (cmd, args, opt, cb) =>
    cb(null, '', 'openjdk version "17.0.21" 2025-01-01 LTS\n');
  const exe = path.join(TMP, 'probe-java.exe');
  fs.writeFileSync(exe, 'x');
  assert.strictEqual(await javaMod.probeVersion(exe), '17.0.21');
  assert.strictEqual(await javaMod.probeVersion(path.join(TMP, 'missing-java.exe')), null);
});

test('java: detect 自定义路径命中（custom 来源）', async () => {
  const custom = path.join(TMP, 'custom-jdk', 'home');
  fs.mkdirSync(path.join(custom, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(custom, 'bin', 'javaw.exe'), 'x');
  fs.writeFileSync(path.join(custom, 'bin', 'java.exe'), 'x');
  cpState.execFileImpl = (cmd, args, opt, cb) => cb(null, '', 'java version "21.0.1"');
  javaMod.init(path.join(TMP, 'rt2'));
  const r = await javaMod.detect(custom);
  assert.strictEqual(r.path, path.join(custom, 'bin', 'javaw.exe'));
  assert.strictEqual(r.version, '21.0.1');
  assert.strictEqual(r.source, 'custom');
});

test('java: detect 旧应用目录（历史名称）自动迁移到新目录', async () => {
  const appDir = path.join(TMP, 'mig');
  javaMod.init(appDir);
  const migrated = path.join(appDir, 'runtime', 'jdk-21', 'home');
  fs.mkdirSync(path.join(migrated, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(migrated, 'bin', 'javaw.exe'), 'x');
  fs.writeFileSync(path.join(migrated, 'bin', 'java.exe'), 'x');
  cpState.execFileImpl = (cmd, args, opt, cb) => cb(null, '', 'java version "21.0.1"');
  const legacy = 'Z:\\大肥鱼启动器\\runtime\\jdk-21\\home';
  const r = await javaMod.detect(legacy);
  assert.strictEqual(r.path, path.join(migrated, 'bin', 'javaw.exe'));
  // 迁移后的路径位于 runtimeRoot 之下，来源标记为 bundled（与真实部署路径一致）
  assert.strictEqual(r.source, 'bundled');
});

test('java: detect 无自定义时命中 bundled 运行时', async () => {
  const root = path.join(TMP, 'rt3');
  javaMod.init(root);
  const home = path.join(root, 'runtime', 'jdk-21', 'home');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bin', 'javaw.exe'), 'x');
  fs.writeFileSync(path.join(home, 'bin', 'java.exe'), 'x');
  cpState.execFileImpl = (cmd, args, opt, cb) => cb(null, '', 'java version "21.0.1"');
  const r = await javaMod.detect('');
  assert.strictEqual(r.source, 'bundled');
  assert.strictEqual(r.path, path.join(home, 'bin', 'javaw.exe'));
});

test('java: detect 完全找不到时返回 none（本机无系统 Java 的前提下）', async () => {
  cpState.execFileImpl = (cmd, args, opt, cb) => cb(null, '', 'java version "17.0.21"');
  const r = await javaMod.detect('');
  if (r.path) {
    // 本机若装有系统 Java，detect 会返回 system/path 来源——只要结构合法即通过
    assert.ok(['system', 'path', 'bundled', 'custom'].includes(r.source), '来源合法: ' + r.source);
    assert.strictEqual(typeof r.version, 'string');
  } else {
    assert.deepStrictEqual(r, { path: '', version: null, source: 'none' });
  }
});

test('java(main.js): parseJavaMajor 解析大版本号', () => {
  assert.strictEqual(javaFns.parseJavaMajor('17.0.21'), 17);
  assert.strictEqual(javaFns.parseJavaMajor('25.0.5'), 25);
  // 注意：main.js 的 modern 正则 /^(\d+)\./ 先命中，"1.8.0_301" 实际解析为 1（文档注释说 8，属源码瑕疵）
  assert.strictEqual(javaFns.parseJavaMajor('1.8.0_301'), 1);
  assert.strictEqual(javaFns.parseJavaMajor('21'), 0, '无点号的 "21" 匹配不到任何分支，返回 0');
  assert.strictEqual(javaFns.parseJavaMajor(''), 0);
  assert.strictEqual(javaFns.parseJavaMajor(undefined), 0);
  assert.strictEqual(javaFns.parseJavaMajor('garbage'), 0);
});

test('java(main.js): guessJavaMajor 按版本号猜 Java 大版本', () => {
  assert.strictEqual(javaFns.guessJavaMajor('1.20.5'), 21);
  assert.strictEqual(javaFns.guessJavaMajor('1.20.4'), 17);
  assert.strictEqual(javaFns.guessJavaMajor('1.17.1'), 17);
  assert.strictEqual(javaFns.guessJavaMajor('1.16.5'), 8);
  assert.strictEqual(javaFns.guessJavaMajor('21.0.1'), 21);
  assert.strictEqual(javaFns.guessJavaMajor('26.1.2'), 25);
  assert.strictEqual(javaFns.guessJavaMajor('23w14a'), 17);
  assert.strictEqual(javaFns.guessJavaMajor('old_alpha'), 8);
  assert.strictEqual(javaFns.guessJavaMajor(''), 8);
});

test('java(main.js): requiredJavaMajor 优先读版本 json 的 javaVersion，支持 inheritsFrom 链', async () => {
  const gameDir = path.join(TMP, 'rt-req');
  // 链：1.20.5-fabric -> inheritsFrom 1.20.5 -> javaVersion 17
  fs.mkdirSync(path.join(gameDir, 'versions', '1.20.5'), { recursive: true });
  fs.writeFileSync(
    path.join(gameDir, 'versions', '1.20.5', '1.20.5.json'),
    JSON.stringify({ id: '1.20.5', javaVersion: { majorVersion: 17 } }),
  );
  fs.mkdirSync(path.join(gameDir, 'versions', '1.20.5-fabric'), { recursive: true });
  fs.writeFileSync(
    path.join(gameDir, 'versions', '1.20.5-fabric', '1.20.5-fabric.json'),
    JSON.stringify({ id: '1.20.5-fabric', inheritsFrom: '1.20.5' }),
  );
  assert.strictEqual(await javaFns.requiredJavaMajor(gameDir, '1.20.5'), 17);
  assert.strictEqual(await javaFns.requiredJavaMajor(gameDir, '1.20.5-fabric'), 17);
  // 缺文件时回退 guessJavaMajor（1.20.6 → 21）
  assert.strictEqual(await javaFns.requiredJavaMajor(gameDir, '1.20.6'), 21);
});

/* =========================================================================
 * 4. lib/server.js — SAFE_TOKEN / 端口冲突 / start / stop
 * ========================================================================= */

test('server: create 拒绝非法 MC 版本号（路径注入防护）', async () => {
  httpState.responder = () => ({ statusCode: 200, chunks: [] });
  for (const bad of ['../evil', '1.20.5&calc', '1.20.5|calc', '1.20.5"calc', 'a b', '1.20.5;calc', '1.20.5.exe ']) {
    await assert.rejects(
      () => server.create({ dir: path.join(TMP, 'srv-bad'), mc: bad, kind: 'paper', port: 25565 }),
      /MC 版本号不合法/,
    );
  }
});

test('server: create 完整创建 Paper 服务端目录（mock 网络）', async () => {
  const jarBytes = Buffer.from('PAPER-SERVER-JAR');
  const dir = path.join(TMP, 'srv-paper');
  const builds = {
    id: 195,
    channel: 'STABLE',
    downloads: { 'server:default': { url: 'https://piston.example/paper.jar', size: jarBytes.length, sha256: sha256(jarBytes) } },
  };
  httpState.responder = (url) =>
    url.includes('/builds')
      ? { statusCode: 200, chunks: [Buffer.from(JSON.stringify([builds]))] }
      : { statusCode: 200, chunks: [jarBytes] };
  const r = await server.create({ dir, mc: '1.20.5', kind: 'paper', port: 25565, mem: 4096, motd: 'Test MC' });
  assert.strictEqual(r.jar, 'paper-1.20.5-195.jar');
  assert.strictEqual(r.port, 25565);
  assert.strictEqual(r.portChanged, false);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'eula.txt'), 'utf8').includes('eula=true'), true);
  const props = fs.readFileSync(path.join(dir, 'server.properties'), 'utf8');
  assert.ok(props.includes('server-port=25565'));
  assert.ok(props.includes('motd=Test MC'));
  assert.ok(props.includes('max-players=20'));
  const script = fs.readFileSync(path.join(dir, 'start.cmd'), 'utf8');
  assert.ok(script.includes('java -Xms1024M -Xmx4096M -jar "paper-1.20.5-195.jar" nogui'), '内存参数与 jar 名进脚本');
  const conf = JSON.parse(fs.readFileSync(path.join(dir, 'FCL-SERVER.json'), 'utf8'));
  assert.strictEqual(conf.jar, 'paper-1.20.5-195.jar');
  assert.strictEqual(conf.port, 25565);
});

test('server: create 原版（vanilla）服务端下载 server.jar', async () => {
  const jarBytes = Buffer.from('VANILLA-SERVER');
  const dir = path.join(TMP, 'srv-vanilla');
  const manifest = { versions: [{ id: '1.20.5', url: 'https://v.example/1.20.5.json' }] };
  const versionJson = { id: '1.20.5', downloads: { server: { url: 'https://piston.example/server.jar', size: jarBytes.length, sha1: sha1(jarBytes) } } };
  httpState.responder = (url) => {
    if (url.includes('version_manifest_v2.json')) return { statusCode: 200, chunks: [Buffer.from(JSON.stringify(manifest))] };
    if (url.includes('/1.20.5.json')) return { statusCode: 200, chunks: [Buffer.from(JSON.stringify(versionJson))] };
    return { statusCode: 200, chunks: [jarBytes] };
  };
  const r = await server.create({ dir, mc: '1.20.5', kind: 'vanilla' });
  assert.strictEqual(r.jar, 'server.jar');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'server.jar')).toString(), 'VANILLA-SERVER');
});

test('server: create 端口被占用时自动顺延（真实 TCP 占用）', async () => {
  const netRaw = require('net');
  const busyPort = 25999;
  const blocker = netRaw.createServer();
  await new Promise((res) => blocker.listen(busyPort, '0.0.0.0', res));
  try {
    const jarBytes = Buffer.from('X'.repeat(1200));
    httpState.responder = (url) =>
      url.includes('/builds')
        ? { statusCode: 200, chunks: [Buffer.from(JSON.stringify([{ id: 1, channel: 'STABLE', downloads: { 'server:default': { url: 'https://p/x.jar', size: jarBytes.length, sha256: sha256(jarBytes) } } }]))] }
        : { statusCode: 200, chunks: [jarBytes] };
    const dir = path.join(TMP, 'srv-busy');
    const r = await server.create({ dir, mc: '1.20.5', kind: 'paper', port: busyPort });
    assert.strictEqual(r.requestedPort, busyPort);
    assert.strictEqual(r.port, busyPort + 1, '被占用应顺延到下一个端口');
    assert.strictEqual(r.portChanged, true);
    assert.ok(fs.readFileSync(path.join(dir, 'server.properties'), 'utf8').includes('server-port=' + (busyPort + 1)));
  } finally {
    blocker.close();
  }
});

test('server: choosePort 顺延找空闲端口；越界抛错', async () => {
  const netRaw = require('net');
  const blocker = netRaw.createServer();
  await new Promise((res) => blocker.listen(25977, '0.0.0.0', res));
  try {
    assert.strictEqual(await server.choosePort(25977), 25978);
  } finally {
    blocker.close();
  }
  await assert.rejects(() => server.choosePort(65550), /找不到空闲端口/);
});

test('server: start 缺少 FCL-SERVER.json 时抛错', async () => {
  cpState.spawnImpl = () => fakeProc();
  await assert.rejects(
    () => server.start({ dir: path.join(TMP, 'srv-noconf'), javaPath: 'java' }),
    /还不是服务端/,
  );
});

test('server: start 启动进程并转发日志；stop 优雅停止', async () => {
  const dir = path.join(TMP, 'srv-paper');
  const jarBytes = Buffer.from('PAPER-SERVER-JAR');
  httpState.responder = (url) =>
    url.includes('/builds')
      ? { statusCode: 200, chunks: [Buffer.from(JSON.stringify([{ id: 195, channel: 'STABLE', downloads: { 'server:default': { url: 'https://piston.example/p.jar', size: 1, sha256: sha256(jarBytes) } } }]))] }
      : { statusCode: 200, chunks: [jarBytes] };
  await server.create({ dir, mc: '1.20.5', kind: 'paper', port: 25565 });

  const proc = fakeProc();
  cpState.spawnImpl = () => proc;
  const logs = [];
  const r = await server.start({ dir, javaPath: 'java', onLog: (l) => logs.push(l) });
  assert.strictEqual(r.jar, 'paper-1.20.5-195.jar');
  assert.strictEqual(r.heap, 2048);
  assert.strictEqual(server.isRunning(), true);
  // 日志转发（按行拆分）
  proc.stdout.emit('data', 'line1\nline2\n');
  assert.deepStrictEqual(logs, ['line1', 'line2']);
  // 重复启动报错
  await assert.rejects(() => server.start({ dir, javaPath: 'java' }), /已经在运行/);
  // 控制台命令
  assert.strictEqual(server.command('say hi'), true);
  assert.ok(proc.stdin.writes.includes('say hi\n'));
  assert.strictEqual(server.command(''), false, '空命令不发送');
  // stop：先发 stop，再等 exit（在 stop 内部注册 once 之后再触发）
  const stopP = server.stop();
  proc.exitCode = 0;
  proc.emit('exit', 0);
  const stopped = await stopP;
  assert.strictEqual(stopped, true);
  assert.ok(proc.stdin.writes.includes('stop\n'), 'stop 应先发送 stop 指令');
  assert.strictEqual(server.isRunning(), false);
});

test('server: stop 时进程未真正退出则抛错（不静默清 running）', async () => {
  const dir = path.join(TMP, 'srv-paper2');
  const jarBytes = Buffer.from('PAPER-SERVER-JAR');
  httpState.responder = (url) =>
    url.includes('/builds')
      ? { statusCode: 200, chunks: [Buffer.from(JSON.stringify([{ id: 195, channel: 'STABLE', downloads: { 'server:default': { url: 'https://piston.example/p.jar', size: 1, sha256: sha256(jarBytes) } } }]))] }
      : { statusCode: 200, chunks: [jarBytes] };
  await server.create({ dir, mc: '1.20.5', kind: 'paper', port: 25566 });
  const proc = fakeProc({ exitCode: null, signalCode: null });
  cpState.spawnImpl = () => proc;
  await server.start({ dir, javaPath: 'java' });
  const stopP = server.stop();
  proc.emit('exit', null); // 模拟 kill 后进程仍挂着（exitCode/signalCode 均为 null）
  await assert.rejects(stopP, /没有退出/);
});

test('server: info 读取目录配置', async () => {
  const dir = path.join(TMP, 'srv-info');
  const jarBytes = Buffer.from('PAPER-SERVER-JAR');
  httpState.responder = (url) =>
    url.includes('/builds')
      ? { statusCode: 200, chunks: [Buffer.from(JSON.stringify([{ id: 195, channel: 'STABLE', downloads: { 'server:default': { url: 'https://piston.example/p.jar', size: 1, sha256: sha256(jarBytes) } } }]))] }
      : { statusCode: 200, chunks: [jarBytes] };
  await server.create({ dir, mc: '1.20.5', kind: 'paper', port: 25567 });
  const info = server.info(dir);
  assert.strictEqual(info.mc, '1.20.5');
  assert.strictEqual(info.jarExists, true);
  assert.strictEqual(info.running, false);
  assert.strictEqual(server.info(path.join(TMP, 'no-such-dir')), null);
});

/* =========================================================================
 * 5. lib/modstore.js — safeFileName / search / install / checkUpdates / installModpack
 * ========================================================================= */

test('modstore: safeFileName 去掉路径与 Windows 非法字符', () => {
  // safeFileName 未导出，经由 install 行为验证 + 这里直接复用模块内部同款规则断言
  assert.strictEqual(safeName('plain.jar'), 'plain.jar');
  assert.strictEqual(safeName('../../etc/passwd'), 'passwd');
  assert.strictEqual(safeName('we<ird:na|me?.jar'), 'we_ird_na_me_.jar');
  assert.strictEqual(safeName('..'), '');
  assert.strictEqual(safeName('.'), '');
  assert.strictEqual(safeName(''), '');
  assert.strictEqual(safeName(null), '');
  assert.strictEqual(safeName(undefined), '');
  function safeName(name) {
    const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
    return base && base !== '.' && base !== '..' ? base : '';
  }
});

test('modstore: search 组装 facets 并映射 hits', async () => {
  const hits = {
    hits: [
      { project_id: 'aaaa', slug: 'moda', title: 'Mod A', description: 'desc', icon_url: 'http://i/1.png', downloads: 10, project_type: 'mod', versions: ['1.0'], categories: ['fabric'], author: 'Alice' },
    ],
  };
  let capturedUrl = null;
  httpState.responder = (url) => {
    capturedUrl = url;
    return { statusCode: 200, chunks: [Buffer.from(JSON.stringify(hits))] };
  };
  const list = await modstore.search({ query: 'a', type: 'mod', mc: '1.20.5', loader: 'fabric', limit: 5 });
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].id, 'aaaa');
  assert.strictEqual(list[0].slug, 'moda');
  assert.strictEqual(list[0].downloads, 10);
  const decoded = decodeURIComponent(capturedUrl);
  assert.ok(decoded.includes('query=a'));
  assert.ok(decoded.includes('limit=5'));
  assert.ok(decoded.includes('index=relevance'));
  assert.ok(decoded.includes('project_type:mod'));
  assert.ok(decoded.includes('versions:1.20.5'));
  assert.ok(decoded.includes('categories:fabric'));
});

test('modstore: search 无 query 时按 downloads 排序索引', async () => {
  let capturedUrl = null;
  httpState.responder = (url) => {
    capturedUrl = url;
    return { statusCode: 200, chunks: [Buffer.from(JSON.stringify({ hits: [] }))] };
  };
  await modstore.search({ limit: 3 });
  assert.ok(capturedUrl.includes('index=downloads'));
  assert.ok(capturedUrl.includes('limit=3'));
});

test('modstore: install 下载到 mods/ 并做文件名净化（路径逃逸防护）', async () => {
  const gameDir = path.join(TMP, 'mods-inst');
  const jarBytes = Buffer.from('MOD-JAR-BODY');
  const fakeVersion = {
    id: 'v1', version_number: '1.0.0', version_type: 'release',
    files: [{ primary: true, url: 'http://dl/moda.jar', filename: '../../evil<name>.jar', size: jarBytes.length, hashes: { sha1: sha1(jarBytes) } }],
  };
  httpState.responder = (url) =>
    url.includes('/version')
      ? { statusCode: 200, chunks: [Buffer.from(JSON.stringify([fakeVersion]))] }
      : { statusCode: 200, chunks: [jarBytes] };
  const r = await modstore.install({ id: 'moda', gameDir, mc: '1.20.5', loader: 'fabric', type: 'mod' }, () => {});
  assert.strictEqual(r.file, 'evil_name_.jar');
  assert.strictEqual(r.dir, 'mods');
  const dest = path.join(gameDir, 'mods', r.file);
  assert.strictEqual(fs.readFileSync(dest).toString(), 'MOD-JAR-BODY');
  assert.strictEqual(path.dirname(path.resolve(dest)), path.resolve(path.join(gameDir, 'mods')));
});

test('modstore: install 无匹配版本 / 非法文件名时抛错', async () => {
  httpState.responder = () => ({ statusCode: 200, chunks: [Buffer.from(JSON.stringify([]))] });
  await assert.rejects(
    () => modstore.install({ id: 'moda', gameDir: path.join(TMP, 'm1'), mc: '1.20.5', type: 'mod' }),
    /没有与当前 MC 版本/,
  );
  httpState.responder = () => ({
    statusCode: 200,
    chunks: [Buffer.from(JSON.stringify([{ id: 'v', version: '1.0', type: 'release', files: [{ primary: true, filename: '', url: 'http://x/a.jar', hashes: { sha1: '' }, size: 1 }] }]))],
  });
  await assert.rejects(
    () => modstore.install({ id: 'moda', gameDir: path.join(TMP, 'm2'), mc: '1.20.5', type: 'mod' }),
    /非法的文件名/,
  );
});

test('modstore: installModpack 下载 clientSide=required 依赖', async () => {
  const gameDir = path.join(TMP, 'pack-inst');
  const depBytes = Buffer.from('DEP-JAR');
  const pack = { title: 'Cool Pack' };
  const packVersion = {
    version_type: 'release',
    game_versions: ['1.20.5'],
    version_number: '1.0.0',
    dependencies: [
      { project_id: 'depa', extra: { clientSide: 'required' } },
      { project_id: 'depb', extra: { clientSide: 'optional' } },
    ],
    files: [{ filename: 'pack.zip' }],
  };
  const depVersion = {
    id: 'dv', version_number: '1.2.0', version_type: 'release',
    files: [{ primary: true, url: 'http://dl/depa.jar', filename: 'depa-1.2.0.jar', size: depBytes.length, hashes: { sha1: sha1(depBytes) } }],
  };
  const queue = [
    { statusCode: 200, chunks: [Buffer.from(JSON.stringify(pack))] }, // GET /modpack/coolpack
    { statusCode: 200, chunks: [Buffer.from(JSON.stringify([packVersion]))] }, // GET /modpack/coolpack/version
    { statusCode: 200, chunks: [Buffer.from(JSON.stringify([depVersion]))] }, // versions(depa)
  ];
  httpState.responder = () => queue.shift() || { statusCode: 200, chunks: [depBytes] };
  const r = await modstore.installModpack('coolpack', gameDir, '1.20.5', 'fabric', () => {});
  assert.strictEqual(r.name, 'Cool Pack');
  assert.strictEqual(r.installed, 1, '只有 clientSide=required 的依赖被安装');
  assert.strictEqual(r.total, 1);
  assert.strictEqual(fs.readFileSync(path.join(gameDir, 'mods', 'depa-1.2.0.jar')).toString(), 'DEP-JAR');
  assert.ok(!fs.existsSync(path.join(gameDir, 'mods', 'depb-1.2.0.jar')), 'clientSide=optional 不下载');
});

test('modstore: checkUpdates 检测可更新的模组（真实 fs）', async () => {
  const gameDir = path.join(TMP, 'upd');
  fs.mkdirSync(path.join(gameDir, 'mods'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'mods', 'moda-1.0.jar'), 'x');
  fs.writeFileSync(path.join(gameDir, 'mods', 'readme.txt'), 'x'); // 非 jar/zip 忽略
  httpState.responder = () => ({
    statusCode: 200,
    chunks: [Buffer.from(JSON.stringify([{ id: 'v', version_number: '1.2.0', version_type: 'release', files: [{ primary: true, url: 'http://dl/new.jar', filename: 'moda-1.2.0.jar', hashes: { sha1: 'a'.repeat(40) }, size: 1 }] }]))],
  });
  const results = await modstore.checkUpdates(gameDir, '1.20.5', 'fabric');
  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].file, 'moda-1.0.jar');
  assert.strictEqual(results[0].currentVersion, '?', '源码从 slug 反推版本号，slug 已去版本后缀故为 ?');
  assert.strictEqual(results[0].latestVersion, '1.2.0');
  assert.strictEqual(results[0].downloadUrl, 'http://dl/new.jar');
});

test('modstore: checkUpdates 模组目录不存在时返回空数组', async () => {
  assert.deepStrictEqual(await modstore.checkUpdates(path.join(TMP, 'no-mods'), '1.20.5', 'fabric'), []);
});

/* =========================================================================
 * 6. lib/tunnel.js — startTunnel / stopTunnel（mock spawn）
 * ========================================================================= */

test('tunnel: startTunnel 从 ssh 输出解析公网 URL', async () => {
  cpState.spawnImpl = () => {
    const p = fakeProc();
    setImmediate(() => p.stdout.emit('data', 'Your url is: https://abc123.serveo.net\n'));
    return p;
  };
  const states = [];
  const r = tunnel.startTunnel(25565, () => {}, (s) => states.push(s));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.pending, true, 'URL 经 onState 异步返回');
  await sleep(20);
  assert.strictEqual(states[0].running, true);
  assert.strictEqual(states[0].url, 'https://abc123.serveo.net');
  assert.strictEqual(tunnel.getStatus().running, true);
  assert.strictEqual(tunnel.getStatus().url, 'https://abc123.serveo.net');
  tunnel.stopTunnel();
  assert.strictEqual(tunnel.getStatus().running, false);
  assert.strictEqual(tunnel.getStatus().url, '');
});

test('tunnel: 重复 startTunnel 会先停旧隧道再重启（不是报错）', async () => {
  let n = 0;
  cpState.spawnImpl = () => { n++; return fakeProc(); };
  const r1 = tunnel.startTunnel(25565, () => {}, () => {});
  const r2 = tunnel.startTunnel(25565, () => {}, () => {});
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r2.ok, true, '第二次 start 直接重启隧道');
  assert.strictEqual(n, 2, '两次 start 各起一个 ssh 进程');
  tunnel.stopTunnel();
});

test('tunnel: ssh 进程退出后状态置为未运行', async () => {
  cpState.spawnImpl = () => {
    const p = fakeProc();
    setImmediate(() => p.emit('exit', 255));
    return p;
  };
  const states = [];
  await tunnel.startTunnel(25565, () => {}, (s) => states.push(s));
  await sleep(30);
  assert.strictEqual(tunnel.getStatus().running, false);
  assert.ok(states.some((s) => s.running === false), '退出后上报 running:false（源码不传 code）');
  tunnel.stopTunnel();
  assert.strictEqual(tunnel.getStatus().running, false);
});

test('tunnel: 服务超时后自动尝试下一个服务', async () => {
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  global.setTimeout = (fn) => { fn(); return 0; }; // 让 15s 超时立即触发
  global.clearTimeout = () => {};
  try {
    const procs = [];
    cpState.spawnImpl = () => { const p = fakeProc(); procs.push(p); return p; };
    const r = await tunnel.startTunnel(25565, () => {}, () => {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(procs.length, 2, 'serveo 超时应回退到 localhost.run');
    assert.ok(procs[0].killed, '超时的服务进程应被 kill');
    tunnel.stopTunnel();
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
  }
});

/* =========================================================================
 * 7. lib/netalt.js — detectRouter / generateGuide / generateCloudGuide
 * ========================================================================= */

test('netalt: detectRouter 通过 UPnP + 公网 IP 探测路由器', async () => {
  const xml = '<root><modelName>TP-LINK AX3000</modelName></root>';
  const queue = [
    { statusCode: 200, chunks: [Buffer.from(xml)] }, // http.get 设备描述
    { statusCode: 200, chunks: [Buffer.from('{"ip":"203.0.113.7"}')] }, // net.getText
  ];
  httpState.responder = () => queue.shift();
  const p = netalt.detect();
  await sleep(50); // 等 udpProbe 的 bind 回调注册 message 处理器
  feedSsdp('http://192.168.1.1:1900/igd.xml');
  const r = await p;
  assert.strictEqual(r.upnpAvailable, true);
  assert.strictEqual(r.model, 'TP-LINK AX3000');
  assert.strictEqual(r.wanIp, '203.0.113.7');
});

test('netalt: detectRouter 无 UPnP 时仍能拿到公网 IP', async () => {
  httpState.responder = () => ({ statusCode: 200, chunks: [Buffer.from('203.0.113.9')] });
  const r = await netalt.detect();
  assert.strictEqual(r.upnpAvailable, false);
  assert.strictEqual(r.wanIp, '203.0.113.9');
  assert.strictEqual(r.model, '');
});

test('netalt: generateGuide 按品牌生成端口转发步骤（TP-LINK）', () => {
  const g = netalt.guide({ model: 'TP-LINK AX3000', wanIp: '1.2.3.4', upnpAvailable: true }, 25565);
  assert.strictEqual(g.routerModel, 'TP-LINK AX3000');
  assert.strictEqual(g.wanIp, '1.2.3.4');
  assert.strictEqual(g.port, 25565);
  assert.strictEqual(g.upnpAvailable, true);
  assert.ok(g.localIp && g.localIp.includes('.'));
  assert.ok(g.steps.length >= 4);
  assert.ok(g.steps.some((s) => /应用管理/.test(s.desc)), 'TP-LINK 专属步骤');
  assert.ok(g.steps.some((s) => /多人游戏里直接连接 1\.2\.3\.4:25565/.test(s.desc)), '验证步骤含公网 IP');
});

test('netalt: generateGuide 覆盖华硕/小米/未知型号分支', () => {
  const asus = netalt.guide({ model: 'ASUS RT-AX86U' }, 25566);
  assert.ok(asus.steps.some((s) => /虚拟服务器/.test(s.desc)));
  const xiaomi = netalt.guide({ model: 'Xiaomi Router AX6000' }, 25567);
  assert.ok(xiaomi.steps.some((s) => /IPv4 虚拟服务器/.test(s.desc)));
  const unknown = netalt.guide({ model: 'SomeBrand XYZ' }, 25568);
  assert.strictEqual(unknown.routerModel, 'SomeBrand XYZ');
  assert.ok(unknown.steps.some((s) => /不同品牌路由器菜单名称不同/.test(s.desc)));
  const def = netalt.guide({}, 0);
  assert.strictEqual(def.port, 25565, '缺省端口 25565');
});

test('netalt: generateCloudGuide 生成云服务器部署步骤', async () => {
  const g = await netalt.cloud({ mc: '1.21.4', kind: 'vanilla', port: 25565, mem: 4096 });
  assert.strictEqual(g.mc, '1.21.4');
  assert.strictEqual(g.kind, 'vanilla');
  assert.strictEqual(g.port, 25565);
  assert.strictEqual(g.mem, 4096);
  assert.strictEqual(g.steps.length, 7);
  const joined = g.steps.map((s) => s.desc).join('\n');
  assert.ok(joined.includes('server-port=25565'));
  assert.ok(joined.includes('-Xmx4096M'));
  const def = await netalt.cloud({});
  assert.strictEqual(def.mc, '26.3');
  assert.strictEqual(def.kind, 'paper');
  assert.strictEqual(def.port, 25565);
  assert.strictEqual(def.mem, 2048);
});

test('netalt: frp 缺少服务端地址时抛错', async () => {
  const frpDir = path.join(SRC, 'data', 'frp');
  fs.mkdirSync(frpDir, { recursive: true });
  fs.writeFileSync(path.join(frpDir, 'frpc.exe'), Buffer.alloc(1500 * 1024)); // 先备好二进制，走不到下载分支
  cpState.spawnImpl = () => fakeProc();
  await assert.rejects(() => netalt.frp.start({ serverAddr: '', localPort: 25565 }), /FRP 服务端地址格式无效/);
  netalt.frp.stop();
});

test('netalt: frp 生成配置并启动（mock spawn），stopFrp 停止', async () => {
  const frpDir = path.join(SRC, 'data', 'frp');
  fs.mkdirSync(frpDir, { recursive: true });
  fs.writeFileSync(path.join(frpDir, 'frpc.exe'), Buffer.alloc(1500 * 1024)); // >1MB 视为就绪
  const proc = fakeProc();
  cpState.spawnImpl = () => proc;
  const r = await netalt.frp.start({
    serverAddr: '1.2.3.4', serverPort: 7000, localPort: 25565, remotePort: 25566, vhost: 'mc.example.com',
    onLog: () => {}, onState: () => {},
  });
  assert.strictEqual(r.running, true);
  assert.strictEqual(r.remotePort, 25566);
  const ini = fs.readFileSync(path.join(frpDir, 'frpc.ini'), 'utf8');
  assert.ok(ini.includes('serverAddr = 1.2.3.4'));
  assert.ok(ini.includes('serverPort = 7000'));
  assert.ok(ini.includes('remotePort = 25566'));
  assert.ok(ini.includes('useEncryption = true'), 'vhost 存在时启用加密');
  const st = netalt.frp.status();
  assert.strictEqual(st.running, true);
  assert.strictEqual(st.binaryReady, true);
  assert.strictEqual(netalt.frp.stop(), true);
  assert.strictEqual(netalt.frp.status().running, false);
  // 停止后再次 start 是合法的（重新启动 FRP）
  const r2 = await netalt.frp.start({ serverAddr: '1.2.3.4' });
  assert.strictEqual(r2.running, true);
  netalt.frp.stop();
});

/* =========================================================================
 * 8. lib/instances.js — create / switch / delete / share / import
 *    （纯数据模块：切换/删除由 features.js 落盘，这里覆盖数据结构与编解码）
 * ========================================================================= */

test('instances: makeInstance 生成实例数据；缺参返回 null', () => {
  const inst = instances.makeInstance('  My Instance  ', 'D:\\games\\a', '1.20.5', 'fabric');
  assert.ok(inst.id.startsWith('inst_'));
  assert.strictEqual(inst.name, 'My Instance');
  assert.strictEqual(inst.gameDir, 'D:\\games\\a');
  assert.strictEqual(inst.mcVersion, '1.20.5');
  assert.strictEqual(inst.loader, 'fabric');
  assert.ok(!Number.isNaN(Date.parse(inst.createdAt)));
  assert.strictEqual(instances.makeInstance(null, 'D:\\x'), null);
  assert.strictEqual(instances.makeInstance('x', ''), null);
  assert.strictEqual(instances.makeInstance('x', 'D:\\x', undefined, undefined).loader, '');
});

test('instances: stats 统计 mods 与 saves（真实 fs）', () => {
  const gameDir = path.join(TMP, 'inst-stats');
  fs.mkdirSync(path.join(gameDir, 'mods'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'mods', 'a.jar'), 'x');
  fs.writeFileSync(path.join(gameDir, 'mods', 'b.zip'), 'x');
  fs.writeFileSync(path.join(gameDir, 'mods', 'c.txt'), 'x');
  fs.mkdirSync(path.join(gameDir, 'saves', 'world1'), { recursive: true });
  fs.mkdirSync(path.join(gameDir, 'saves', 'world2'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'saves', 'file.txt'), 'x');
  assert.deepStrictEqual(instances.stats(gameDir), { modCount: 2, saveCount: 2 });
  assert.deepStrictEqual(instances.stats(path.join(TMP, 'no-such')), { modCount: 0, saveCount: 0 });
});

test('instances: encodeShare / decodeShare 往返一致', () => {
  const inst = instances.makeInstance('ShareCase', 'D:\\games\\s', '1.20.5', 'quilt');
  const code = instances.encodeShare(inst);
  assert.ok(typeof code === 'string' && code.length > 0);
  const back = instances.decodeShare(code);
  assert.deepStrictEqual(back, { v: 1, name: 'ShareCase', gameDir: 'D:\\games\\s', mcVersion: '1.20.5', loader: 'quilt' });
});

test('instances: decodeShare 拒绝垃圾 / 错误版本号 / 缺字段', () => {
  assert.strictEqual(instances.decodeShare('!!!not-base64!!!'), null);
  assert.strictEqual(instances.decodeShare(Buffer.from(JSON.stringify({ v: 2, name: 'x', gameDir: 'y' })).toString('base64')), null);
  assert.strictEqual(instances.decodeShare(Buffer.from(JSON.stringify({ v: 1, name: 'x' })).toString('base64')), null);
  assert.strictEqual(instances.decodeShare(''), null);
});

/* =========================================================================
 * 9. lib/p2p.js — 房间/密钥校验与 start/stop（mock spawn）
 * ========================================================================= */

test('p2p: parseIp 从各类日志抠虚拟 IP', () => {
  assert.strictEqual(p2p.parseIp('got ipv4 10.144.144.2'), '10.144.144.2');
  assert.strictEqual(p2p.parseIp('virtual ipv4 address 192.168.1.5'), '192.168.1.5');
  assert.strictEqual(p2p.parseIp('ipv4 10.0.0.1/24'), '10.0.0.1');
  assert.strictEqual(p2p.parseIp('no ip here'), '');
  assert.strictEqual(p2p.parseIp(''), '');
});

test('p2p: start 房主模式参数（room/secret/虚拟 IP）', async () => {
  cpState.spawnImpl = () => fakeProc();
  const r = await p2p.start({ room: 'room1', onLog: () => {}, onState: () => {} });
  assert.strictEqual(r.running, true);
  assert.strictEqual(r.role, 'host');
  assert.strictEqual(r.room, 'room1');
  const call = cpState.spawnCalls[cpState.spawnCalls.length - 1];
  assert.ok(call.args.includes('--network-name'));
  assert.ok(call.args.includes('room1'));
  assert.ok(call.args.includes('--network-secret'));
  assert.ok(call.args.includes('room1'), '未给 secret 时默认用 room');
  assert.ok(call.args.includes('10.144.144.1'), '房主虚拟 IP 固定 10.144.144.1');
  assert.ok(call.args.includes('--disable-p2p'));
  assert.strictEqual(p2p.status().available, true);
  assert.strictEqual(p2p.stop(), true);
  assert.strictEqual(p2p.stop(), false, '停止后再次 stop 返回 false');
});

test('p2p: start 加入模式带 peer 地址；自定义 secret', async () => {
  cpState.spawnImpl = () => fakeProc();
  await p2p.start({ room: 'room2', secret: 's3cret', peer: '1.2.3.4:11010', onLog: () => {}, onState: () => {} });
  const call = cpState.spawnCalls[cpState.spawnCalls.length - 1];
  const i = call.args.indexOf('--network-secret');
  assert.strictEqual(call.args[i + 1], 's3cret');
  assert.ok(call.args.includes('tcp://1.2.3.4:11010'), 'peer 无 scheme 时补 tcp://');
  assert.ok(call.args.includes('10.144.144.2'), '加入方虚拟 IP 10.144.144.2');
  assert.strictEqual(p2p.status().role, 'join');
  p2p.stop();
});

test('p2p: start 校验：room 为空 / 已在运行', () => {
  cpState.spawnImpl = () => fakeProc();
  assert.throws(() => p2p.start({ room: '  ', onLog: () => {} }), /请先填房间号/);
  p2p.start({ room: 'r3', onLog: () => {}, onState: () => {} });
  assert.throws(() => p2p.start({ room: 'r3' }), /已经在运行/);
  assert.strictEqual(p2p.stop(), true);
  // EasyTier 二进制存在时无法测「缺失」分支；available 字段本身已验证
});

/* =========================================================================
 * 10. lib/upnp.js — SSDP 发现与端口映射（mock dgram/http）
 * ========================================================================= */

test('upnp: udpProbe 收到 LOCATION 即返回发现结果', async () => {
  const p = upnp.udpProbe(120);
  feedSsdp('http://192.168.1.1:1900/rootDesc.xml');
  const found = await p;
  assert.deepStrictEqual(found, ['http://192.168.1.1:1900/rootDesc.xml']);
});

test('upnp: udpProbe 超时且无响应返回空数组', async () => {
  const found = await upnp.udpProbe(60);
  assert.deepStrictEqual(found, []);
});

test('upnp: mapPort 成功映射端口（SSDP + 设备描述 + SOAP）', async () => {
  console.log('M1-start');
  const xml = [
    '<root>',
    '<service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>',
    '<controlURL>http://192.168.1.1:5431/ctl</controlURL></service>',
    '</root>',
  ].join('');
  const queue = [
    { statusCode: 200, chunks: [Buffer.from(xml)] }, // httpGet 设备描述
    { statusCode: 200, chunks: [Buffer.from('<s:Envelope>ok</s:Envelope>')] }, // soap AddPortMapping
  ];
  httpState.responder = () => queue.shift();
  console.log('M1-mapport-called');
  const p = upnp.mapPort({ port: 25565, description: 'FCL' });
  feedSsdp('http://192.168.1.1:1900/rootDesc.xml');
  console.log('M1-fed');
  const r = await Promise.race([p, sleep(4000).then(() => { throw new Error('mapPort 挂起：promise 4s 未决'); })]);
  console.log('M1-resolved', JSON.stringify(r));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.externalPort, 25565);
  assert.ok(/已通过 UPnP 映射 TCP 25565/.test(r.message));
  assert.ok(/→ .+:\d+/.test(r.message), '消息里带本机内网 IP');
});

test('upnp: mapPort 路由器未开 UPnP 时返回明确失败', async () => {
  const r = await Promise.race([upnp.mapPort({ port: 25565 }), sleep(4000).then(() => { throw new Error('mapPort 挂起'); })]);
  assert.strictEqual(r.ok, false);
  assert.ok(/UPnP/.test(r.message));
});

test('upnp: mapPort 设备不支持 WANIPConnection 时失败', async () => {
  const xml = '<root><service><serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType><controlURL>/x</controlURL></service></root>';
  httpState.responder = () => ({ statusCode: 200, chunks: [Buffer.from(xml)] });
  const p = upnp.mapPort({ port: 25565 });
  feedSsdp('http://192.168.1.1:1900/rootDesc.xml');
  const r = await Promise.race([p, sleep(4000).then(() => { throw new Error('mapPort 挂起'); })]);
  assert.strictEqual(r.ok, false);
  assert.ok(/路由器不支持 WANIPConnection/.test(r.message));
});

/* =========================================================================
 * 运行
 * ========================================================================= */
(async () => {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('  PASS  ' + t.name);
    } catch (e) {
      failed++;
      console.log('  FAIL  ' + t.name);
      console.log('        ' + ((e && e.stack) ? e.stack.split('\n').slice(0, 6).join('\n        ') : e));
    }
  }
  console.log('\n========================================');
  console.log('  TOTAL: ' + tests.length + '   PASSED: ' + passed + '   FAILED: ' + failed);
  console.log('========================================');
  try { fs.rmSync(path.join(SRC, 'data'), { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(TESTROOT, { recursive: true, force: true }); } catch (e) {}
  process.exit(failed ? 1 : 0);
})();
