/* FCL IPC Handler Integration Tests
 * Mocks ipcMain, fs, child_process, and lib modules to validate
 * all ipcMain.handle channels in features.js without Electron.
 */
const assert = require('assert');
const path = require('path');

// ---- Mock infrastructure ----
const handlers = {};
const mockIpcMain = { handle: (channel, fn) => { handlers[channel] = fn; } };
const sent = [];
const mockSend = (channel, data) => { sent.push({ channel, data }); };
const logs = [];
const mockLog = (level, msg) => { logs.push({ level, msg }); };
const mockShell = { showItemInFolder: () => {}, openExternal: () => {}, openPath: () => {} };
const mockApp = { getVersion: () => '1.4.13', quit: () => {}, getName: () => 'FCL' };
const mockFindJava = async () => ({ path: 'C:\\jdk\\bin\\javaw.exe', version: '25' });
const mockGameDir = 'C:\\Users\\test\\.minecraft';
const mockRoot = 'C:\\Users\\wbhh\\Downloads\\FCL-Patched';
const mockLogDir = path.join(mockRoot, 'logs');
const mockDataDir = path.join(mockRoot, 'data');

const mockServerLib = {
  info: (dir) => ({ port: 25565, motd: 'Test', running: false }),
  isRunning: () => false,
  create: async (opts) => ({ jar: 'test.jar', ok: true }),
  start: async (opts) => ({ pid: 1234, heap: '512M' }),
  stop: async () => true,
  command: (line) => true,
};
const mockP2p = {
  status: () => ({ running: false }),
  start: (opts) => ({ room: 'test-room', role: 'host', virtualIp: '10.144.144.1', ok: true }),
  stop: () => true,
};
const mockDeps = {
  check: (opts) => ({ mods: [], missing: [], ok: true }),
  slugsFor: (missing) => missing.map(m => m.slug),
};
const mockDiag = { diagnose: (opts) => ({ summary: { errors: 0, warns: 0 }, modCount: 0, shaderCount: 0, ok: true }) };
const mockShaderCheck = { scan: (gameDir) => ({ gl: { version: '4.6' }, packs: [], ok: true }) };
const mockCrashLib = { exportZip: async (opts) => {} };
const mockUpdater = {
  check: async () => ({ latest: '1.4.13', hasUpdate: false }),
  download: async (url, dir, onProgress) => ({ path: path.join(dir, 'test.exe') }),
};
const mockModstore = {
  install: async (opts) => ({ file: 'test.jar', version: '1.0', ok: true }),
  checkUpdates: async () => [],
  installModpack: async (slug, gameDir, mc, loader, onProgress) => ({ name: slug, installed: 0, total: 0, ok: true }),
  installCurseForgeModpack: async (id, gameDir, mc, loader, onProgress) => ({ ok: true, name: 'CF-' + id }),
  installFtbModpack: async (slug, gameDir, mc, loader, onProgress) => ({ ok: true, name: 'FTB-' + slug }),
  importModpack: async (source, id, gameDir, mc, loader, onProgress) => ({ ok: true, name: id }),
};
const mockNetalt = {
  detect: async () => ({ routerModel: 'TP-Link', wanIp: '1.2.3.4', ok: true }),
  guide: (router, port) => ({ routerModel: router.routerModel, wanIp: router.wanIp, port, steps: ['Step 1'] }),
  cloud: (opts) => ({ mc: opts.mc, steps: ['Deploy server'] }),
  frp: {
    status: () => ({ running: false }),
    start: (opts) => ({ ok: true, serverAddr: opts.serverAddr, remotePort: opts.remotePort }),
    stop: () => true,
    ensureBinary: async () => true,
  },
};
const mockNet = { getText: async (urls, timeout) => JSON.stringify({ ip: '1.2.3.4' }) };
const mockTunnel = {
  startTunnel: (port, onLog, onState) => ({ ok: true, url: 'https://abc.serveo.net' }),
  stopTunnel: () => true,
  getStatus: () => ({ running: false }),
};
const mockOs = require('os');
const mockFs = {
  existsSync: () => false,
  readdirSync: () => [],
  statSync: () => ({ isDirectory: () => true, isFile: () => true }),
  mkdirSync: () => {},
  writeFileSync: () => {},
  readFileSync: () => '',
  cpSync: () => {},
  rmSync: () => {},
};

// Create mock instances module
const mockInstances = {
  makeInstance: (name, gameDir, mcVersion, loader) => {
    if (!name || !gameDir) return null;
    return { id: 'inst-' + Date.now(), name, gameDir, mcVersion, loader, created: Date.now() };
  },
  stats: (gameDir) => ({ diskUsage: '0 MB', mods: 0, worlds: 0 }),
  encodeShare: (inst) => Buffer.from(JSON.stringify({ name: inst.name, gameDir: inst.gameDir, mcVersion: inst.mcVersion, loader: inst.loader })).toString('base64'),
  decodeShare: (code) => { try { return JSON.parse(Buffer.from(code, 'base64').toString()); } catch (e) { return null; } },
};

// safeFileName mock
const safeFileName = (s) => {
  const v = String(s || '').trim();
  if (!v) return '';
  return v.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 200);
};

// Mock tunnel module - inject into require cache before features.js loads it
const mockTunnelModule = {
  startTunnel: (port, onLog, onState) => { if (onState) onState({ running: true, url: 'https://abc.serveo.net' }); return { ok: true, url: 'https://abc.serveo.net' }; },
  stopTunnel: () => true,
  getStatus: () => ({ running: false }),
};
const tunnelPath = require.resolve('./lib/tunnel');
require.cache[tunnelPath] = { id: tunnelPath, filename: tunnelPath, loaded: true, exports: mockTunnelModule };

// Register the features module
const features = require('./lib/ipc/features');
features({
  ipcMain: mockIpcMain,
  send: mockSend,
  log: mockLog,
  shell: mockShell,
  app: mockApp,
  quit: () => {},
  GAME_DIR: mockGameDir,
  ROOT: mockRoot,
  LOG_DIR: mockLogDir,
  DATA_DIR: mockDataDir,
  UI_CFG: { lastServerMc: '26.3', lastVersion: '26.3', instances: [] },
  patchCfg: () => {},
  findJava: mockFindJava,
  serverLib: mockServerLib,
  p2p: mockP2p,
  deps: mockDeps,
  diag: mockDiag,
  shaderCheck: mockShaderCheck,
  crashLib: mockCrashLib,
  updater: mockUpdater,
  modstore: mockModstore,
  netalt: mockNetalt,
  net: mockNet,
  os: mockOs,
  path: path,
  fs: mockFs,
  safeFileName: safeFileName,
  instances: mockInstances,
});

// ---- Test runner ----
let passed = 0, failed = 0;
const results = [];
async function test(name, fn) {
  try { await fn(); passed++; results.push(`✅ ${name}`); }
  catch (e) { failed++; results.push(`❌ ${name}: ${e.message}`); }
}

async function run() {
  // ---- Server IPC ----
  await test('server:info returns dir+info+running', async () => {
    const r = await handlers['server:info'](null);
    assert(r.dir, 'should have dir');
    assert(r.info, 'should have info');
    assert(r.running === false, 'should not be running');
  });
  await test('server:create creates server', async () => {
    const r = await handlers['server:create'](null, { mc: '26.3', kind: 'paper' });
    assert(r.ok === true, 'should be ok');
    assert(r.jar, 'should have jar');
  });
  await test('server:start starts server', async () => {
    const r = await handlers['server:start'](null, { mc: '26.3' });
    assert(r.ok === true, 'should be ok');
    assert(r.pid, 'should have pid');
  });
  await test('server:stop stops server', async () => {
    const r = await handlers['server:stop'](null);
    assert(r.ok === true, 'should be ok');
  });
  await test('server:cmd sends command', async () => {
    const r = await handlers['server:cmd'](null, 'list');
    assert(r.ok === true, 'should be ok');
  });

  // ---- Net IPC ----
  await test('net:info returns lan+publicIp', async () => {
    const r = await handlers['net:info'](null);
    assert(Array.isArray(r.lan), 'should have lan array');
    assert(typeof r.publicIp === 'string', 'should have publicIp string');
  });
  await test('net:firewall validates port', async () => {
    const r = await handlers['net:firewall'](null, 25565);
    assert(typeof r.ok === 'boolean', 'should have ok boolean');
  });
  await test('net:upnp returns ok or error', async () => {
    const r = await handlers['net:upnp'](null, { port: 25565 });
    assert(typeof r.ok === 'boolean', 'should have ok boolean');
  });

  // ---- Netalt IPC ----
  await test('netalt:router-detect returns router info', async () => {
    const r = await handlers['netalt:router-detect'](null);
    assert(r.routerModel, 'should have routerModel');
  });
  await test('netalt:guide returns guide steps', async () => {
    const r = await handlers['netalt:guide'](null, { port: 25565 });
    assert(r.steps, 'should have steps');
    assert(Array.isArray(r.steps), 'steps should be array');
  });
  await test('netalt:cloud-guide returns cloud guide', async () => {
    const r = await handlers['netalt:cloud-guide'](null, { mc: '26.3' });
    assert(r.steps, 'should have steps');
  });
  await test('netalt:frp-status returns status', async () => {
    const r = await handlers['netalt:frp-status'](null);
    assert(typeof r.running === 'boolean', 'should have running');
  });
  await test('netalt:frp-start starts FRP', async () => {
    const r = await handlers['netalt:frp-start'](null, { serverAddr: '1.2.3.4', serverPort: 7000 });
    assert(r.ok === true, 'should be ok');
  });
  await test('netalt:frp-stop stops FRP', async () => {
    const r = await handlers['netalt:frp-stop'](null);
    assert(r.ok === true, 'should be ok');
  });
  await test('netalt:frp-download downloads FRP binary', async () => {
    const r = await handlers['netalt:frp-download'](null);
    assert(r.ok === true, 'should be ok');
  });

  // ---- Crash IPC ----
  await test('crash:export exports crash report', async () => {
    const r = await handlers['crash:export'](null, { gameDir: mockGameDir, info: { reason: 'test' } });
    assert(r.ok === true, 'should be ok');
  });

  // ---- Update IPC ----
  await test('app:check-update checks for update', async () => {
    const r = await handlers['app:check-update'](null);
    assert(r.current === '1.4.13', 'should have current version');
    assert(typeof r.hasUpdate === 'boolean', 'should have hasUpdate');
  });
  await test('app:download-update downloads update', async () => {
    const r = await handlers['app:download-update'](null, { url: 'https://example.com/test.exe' });
    assert(r.ok === true, 'should be ok');
  });

  // ---- Shell IPC ----
  await test('shell:reveal reveals file', async () => {
    const r = await handlers['shell:reveal'](null, 'C:\\test\\file.txt');
    assert(r === true, 'should return true');
  });

  // ---- P2P IPC ----
  await test('p2p:start starts P2P', async () => {
    const r = await handlers['p2p:start'](null, { room: 'test', secret: 'abc', peer: '' });
    assert(r.ok === true, 'should be ok');
    assert(r.room, 'should have room');
  });
  await test('p2p:stop stops P2P', async () => {
    const r = await handlers['p2p:stop'](null);
    assert(r.ok === true, 'should be ok');
  });
  await test('p2p:status returns status', async () => {
    const r = await handlers['p2p:status'](null);
    assert(typeof r.running === 'boolean', 'should have running');
  });

  // ---- Deps IPC ----
  await test('deps:check checks dependencies', async () => {
    const r = await handlers['deps:check'](null, { gameDir: mockGameDir });
    assert(Array.isArray(r.mods), 'should have mods array');
    assert(Array.isArray(r.missing), 'should have missing array');
  });
  await test('deps:fix fixes missing deps', async () => {
    const r = await handlers['deps:fix'](null, { gameDir: mockGameDir, mc: '26.3', loader: 'fabric' });
    assert(typeof r.ok === 'boolean', 'should have ok');
  });

  // ---- Diag IPC ----
  await test('diag:run runs diagnosis', async () => {
    const r = await handlers['diag:run'](null, { gameDir: mockGameDir });
    assert(r.summary, 'should have summary');
    assert(typeof r.summary.errors === 'number', 'should have errors count');
  });

  // ---- Shader IPC ----
  await test('shader:scan scans shaders', async () => {
    const r = await handlers['shader:scan'](null, { gameDir: mockGameDir });
    assert(r.gl, 'should have gl info');
    assert(Array.isArray(r.packs), 'should have packs array');
  });

  // ---- Modstore IPC ----
  await test('modstore:check-updates checks updates', async () => {
    const r = await handlers['modstore:check-updates'](null, { gameDir: mockGameDir, mc: '26.3' });
    assert(Array.isArray(r.updates), 'should have updates array');
  });
  await test('modstore:install-modpack installs modpack', async () => {
    const r = await handlers['modstore:install-modpack'](null, { slug: 'test-pack', gameDir: mockGameDir, mc: '26.3' });
    assert(r.ok === true, 'should be ok');
  });

  // ---- Instance IPC ----
  await test('instance:list lists instances', async () => {
    const r = await handlers['instance:list'](null);
    assert(Array.isArray(r), 'should return array');
  });
  await test('instance:create creates instance', async () => {
    const r = await handlers['instance:create'](null, { name: 'Test', gameDir: 'C:\\test', mcVersion: '26.3', loader: 'fabric' });
    assert(r.ok === true, 'should be ok');
    assert(r.instance, 'should have instance');
  });
  await test('instance:switch switches instance', async () => {
    const created = await handlers['instance:create'](null, { name: 'SwitchTest', gameDir: 'C:\\test2', mcVersion: '26.3', loader: 'fabric' });
    const r = await handlers['instance:switch'](null, created.instance.id);
    assert(r.ok === true, 'should be ok');
  });
  await test('instance:delete deletes instance', async () => {
    const created = await handlers['instance:create'](null, { name: 'DeleteTest', gameDir: 'C:\\test3', mcVersion: '26.3', loader: 'fabric' });
    const r = await handlers['instance:delete'](null, created.instance.id);
    assert(r.ok === true, 'should be ok');
  });
  await test('instance:rename renames instance', async () => {
    const created = await handlers['instance:create'](null, { name: 'RenameTest', gameDir: 'C:\\test4', mcVersion: '26.3', loader: 'fabric' });
    const r = await handlers['instance:rename'](null, { id: created.instance.id, name: 'NewName' });
    assert(r.ok === true, 'should be ok');
  });
  await test('instance:share generates share code', async () => {
    const created = await handlers['instance:create'](null, { name: 'ShareTest', gameDir: 'C:\\test5', mcVersion: '26.3', loader: 'fabric' });
    const r = await handlers['instance:share'](null, created.instance.id);
    assert(r.ok === true, 'should be ok');
    assert(r.code, 'should have code');
  });
  await test('instance:import imports from share code', async () => {
    const created = await handlers['instance:create'](null, { name: 'ImportTest', gameDir: 'C:\\test6', mcVersion: '26.3', loader: 'fabric' });
    const shared = await handlers['instance:share'](null, created.instance.id);
    const r = await handlers['instance:import'](null, shared.code);
    assert(r.ok === true, 'should be ok');
  });

  // ---- Server management IPC ----
  await test('server:list lists servers', async () => {
    const r = await handlers['server:list'](null);
    assert(Array.isArray(r.servers), 'should have servers array');
  });
  await test('server:console reads console', async () => {
    const r = await handlers['server:console'](null, 'C:\\test\\server');
    assert(r.ok === true, 'should be ok');
  });
  await test('server:edit-config edits config', async () => {
    const r = await handlers['server:edit-config'](null, { dir: 'C:\\test\\server', props: { 'level-name': 'test' } });
    assert(typeof r.ok === 'boolean', 'should return ok boolean');
  });

  // ---- Tunnel IPC ----
  await test('tunnel:start starts tunnel', async () => {
    const r = await handlers['tunnel:start'](null, { port: 25565 });
    assert(r.ok === true, 'should be ok');
    assert(r.url, 'should have url');
  });
  await test('tunnel:stop stops tunnel', async () => {
    const r = await handlers['tunnel:stop'](null);
    assert(r.ok === true, 'should be ok');
  });
  await test('tunnel:status returns status', async () => {
    const r = await handlers['tunnel:status'](null);
    assert(typeof r.running === 'boolean', 'should have running');
  });

  // ---- Server browser IPC ----
  await test('serverbrowser:list lists servers', async () => {
    const r = await handlers['serverbrowser:list'](null);
    assert(Array.isArray(r.servers), 'should have servers array');
  });

  // ---- World management IPC ----
  await test('world:list lists worlds', async () => {
    const r = await handlers['world:list'](null, { gameDir: mockGameDir });
    assert(Array.isArray(r.worlds), 'should have worlds array');
  });
  await test('world:open backs up world', async () => {
    const r = await handlers['world:open'](null, { gameDir: mockGameDir, name: 'test-world' });
    assert(r.ok === true, 'should be ok');
  });
  await test('world:delete deletes world', async () => {
    const r = await handlers['world:delete'](null, { gameDir: mockGameDir, name: 'test-world' });
    assert(r.ok === true, 'should be ok');
  });

  // ---- Screenshot IPC ----
  await test('screenshot:list lists screenshots', async () => {
    const r = await handlers['screenshot:list'](null, { gameDir: mockGameDir });
    assert(Array.isArray(r.screenshots), 'should have screenshots array');
  });
  await test('screenshot:open opens screenshot', async () => {
    const r = await handlers['screenshot:open'](null, { gameDir: mockGameDir, name: 'test.png' });
    assert(r.ok === true, 'should be ok');
  });

  // ---- Skin IPC ----
  await test('skin:list lists skins', async () => {
    const r = await handlers['skin:list'](null, { dir: mockDataDir });
    assert(Array.isArray(r.skins), 'should have skins array');
  });
  await test('skin:delete deletes skin', async () => {
    const r = await handlers['skin:delete'](null, { dir: mockDataDir, name: 'test.png' });
    assert(r.ok === true, 'should be ok');
  });

  // ---- Datapack IPC ----
  await test('datapack:list lists datapacks', async () => {
    const r = await handlers['datapack:list'](null, { gameDir: mockGameDir });
    assert(Array.isArray(r.datapacks), 'should have datapacks array');
  });
  await test('datapack:delete deletes datapack', async () => {
    const r = await handlers['datapack:delete'](null, { gameDir: mockGameDir, name: 'test' });
    assert(r.ok === true, 'should be ok');
  });

  // ---- Plugin IPC ----
  await test('plugin:list lists plugins', async () => {
    const r = await handlers['plugin:list'](null, { gameDir: mockGameDir });
    assert(Array.isArray(r.plugins), 'should have plugins array');
  });
  await test('plugin:delete deletes plugin', async () => {
    const r = await handlers['plugin:delete'](null, { gameDir: mockGameDir, name: 'test.jar' });
    assert(r.ok === true, 'should be ok');
  });

  // ---- Error handling ----
  await test('server:create handles gracefully with defaults', async () => {
    const r = await handlers['server:create'](null, { kind: 'paper' });
    assert(r.ok === true, 'should handle gracefully');
  });
  await test('world:delete rejects invalid name', async () => {
    const r = await handlers['world:delete'](null, { gameDir: mockGameDir, name: '' });
    assert(r.ok === false, 'should reject empty name');
  });
  await test('instance:create rejects empty name', async () => {
    const r = await handlers['instance:create'](null, { name: '', gameDir: 'C:\\test' });
    assert(r.ok === false, 'should reject empty name');
  });
  await test('modstore:install-modpack rejects empty slug', async () => {
    const r = await handlers['modstore:install-modpack'](null, { slug: '', gameDir: mockGameDir });
    assert(r.ok === false, 'should reject empty slug');
  });

  // ---- Print results ----
  console.log('\n=== FCL IPC Integration Test Results ===\n');
  results.forEach(r => console.log(r));
  console.log(`\nTotal: ${passed + failed}, Passed: ${passed}, Failed: ${failed}\n`);
  if (failed > 0) process.exit(1);
}

run().catch(e => { console.error('Fatal:', e); process.exit(1); });
