/*
 * FCL (FishCraftLauncher) performance benchmark
 * Run: node bench.js   (from the fcl-src directory)
 *
 * Measures:
 *   1. Startup time  - require() cost of main modules (main.js, lib/*.js)
 *   2. Memory footprint - heap usage after loading all modules
 *   3. String ops    - esc(), safeFileName(), SAFE_TOKEN regex, parseJavaMajor()
 *   4. File I/O      - config.json / instances.json read & write
 *   5. JSON parsing  - ~1MB API response (Modrinth search payload shape)
 *   6. Hash          - SHA-256 on 1MB / 10MB / 50MB buffers
 *   7. Regex         - SAFE_TOKEN / safeFileName patterns, 1000 iterations
 *   8. Sort/search   - modstore search mapping on 1000 items
 *
 * Results -> console + bench-results.json
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const crypto = require('crypto');
const {performance} = require('perf_hooks');

const SRC = __dirname;
const RESULT_PATH = path.join(SRC, 'bench-results.json');
// System temp is blocked by the sandbox; use a scratch dir inside the workspace.
const TMP = fs.mkdtempSync(path.join(SRC, '.bench-tmp-'));

/* ---------------- helpers ---------------- */

function ns() {
  return process.hrtime.bigint();
}
function msFromNs(diffNs) {
  return Number(diffNs) / 1e6;
}
// Run fn `iters` times, return {iters, totalMs, nsPerOp, opsPerSec}
function bench(name, fn, iters) {
  // warmup
  for (let i = 0; i < Math.min(3, iters); i++) fn(i);
  const t0 = ns();
  for (let i = 0; i < iters; i++) fn(i);
  const t1 = ns();
  const totalMs = msFromNs(t1 - t0);
  return {
    name,
    iters,
    totalMs: +totalMs.toFixed(3),
    nsPerOp: +(Number(t1 - t0) / iters).toFixed(1),
    opsPerSec: iters > 0 ? +(iters / (totalMs / 1000)).toFixed(0) : 0,
  };
}
function line(title) {
  console.log('\n=== ' + title + ' ===');
}
function fmtMB(bytes) {
  return (bytes / 1048576).toFixed(2) + ' MB';
}
function mem() {
  const m = process.memoryUsage();
  return {
    rssMB: +(m.rss / 1048576).toFixed(1),
    heapUsedMB: +(m.heapUsed / 1048576).toFixed(1),
    heapTotalMB: +(m.heapTotal / 1048576).toFixed(1),
    externalMB: +(m.external / 1048576).toFixed(1),
    arrayBuffersMB: +(m.arrayBuffers / 1048576).toFixed(1),
  };
}

/* ---------------- exact replicas of production code ---------------- */

// js/app.js:87  (renderer esc)
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// lib/modstore.js:22  (safeFileName)
function safeFileName(name) {
  const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  if (!base || base === '.' || base === '..') return '';
  return base;
}

// lib/server.js:114  (SAFE_TOKEN)
const SAFE_TOKEN = /^[A-Za-z0-9._-]+$/;

// main.js:929  (parseJavaMajor — the "parseJavaVersion" of this codebase)
function parseJavaMajor(version) {
  const s = String(version || '').trim();
  if (!s) return 0;
  const modern = /^(\d+)\./.exec(s);
  if (modern) return Number(modern[1]);
  const legacy = /^1\.(\d+)/.exec(s);
  if (legacy) return Number(legacy[1]);
  return 0;
}

// lib/modstore.js:29 search() — only the pure data-processing part (network fetch excluded)
function searchHits(hits) {
  return (hits || []).map((h) => ({
    id: h.project_id || h.slug,
    slug: h.slug,
    title: h.title,
    desc: h.description,
    icon: h.icon_url,
    downloads: h.downloads,
    type: h.project_type,
    versions: h.versions || [],
    categories: h.categories || [],
    author: h.author
  }));
}

/* ---------------- 1. Startup time ---------------- */

line('1. Startup time (require cost of main modules)');

// installer.js requires '@xmcl/core' which is an empty stub in this checkout,
// so provide a load stub to measure module-load cost (not runtime behavior).
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@xmcl/core') {
    return { Version: function Version() {}, download: function () {} };
  }
  return origLoad.apply(this, arguments);
};

const libFiles = fs.readdirSync(path.join(SRC, 'lib'))
  .filter((f) => f.endsWith('.js'))
  .map((f) => path.join('lib', f));
libFiles.push(path.join('lib', 'ipc', 'features.js'));
libFiles.sort();

const startup = { modules: [], totalMs: 0 };
for (const rel of libFiles) {
  const t0 = ns();
  let ok = true, err = '';
  try {
    require(path.join(SRC, rel));
  } catch (e) {
    ok = false;
    err = e.code || e.message;
  }
  const dt = msFromNs(ns() - t0);
  startup.totalMs += dt;
  startup.modules.push({ module: rel, ms: +dt.toFixed(3), loaded: ok, error: err || null });
}
startup.totalMs = +startup.totalMs.toFixed(3);
startup.moduleCount = startup.modules.length;
startup.loadedCount = startup.modules.filter((m) => m.loaded).length;

// main.js: Electron main process entry — cannot require() in plain Node
// (top-level require('electron')). Measure its V8 parse+compile cost instead,
// which is the CPU side of "loading" the main module.
const mainPath = path.join(SRC, 'main.js');
const mainSrc = fs.readFileSync(mainPath, 'utf8');
const t0 = ns();
vm.compileFunction(mainSrc, [], { filename: 'main.js' });
const mainCompileMs = +msFromNs(ns() - t0).toFixed(3);
startup.mainJs = {
  path: 'main.js',
  bytes: mainSrc.length,
  compileMs: mainCompileMs,
  note: 'compile-only: main.js requires electron at top level, cannot be require()d in plain Node',
};

console.log(`lib modules: ${startup.loadedCount}/${startup.moduleCount} loaded, total require time ${startup.totalMs} ms`);
for (const m of startup.modules) {
  console.log(`  ${m.loaded ? 'OK ' : 'ERR'} ${m.module.padEnd(24)} ${m.ms.toFixed(3)} ms${m.error ? '  (' + m.error + ')' : ''}`);
}
console.log(`main.js compile-only: ${mainCompileMs} ms (${fmtMB(Buffer.byteLength(mainSrc))})`);

/* ---------------- 2. Memory footprint ---------------- */

line('2. Memory footprint after loading all modules');
const memAfterStartup = mem();
if (typeof global.gc === 'function') global.gc();
const memAfterGc = mem();
console.log(JSON.stringify(memAfterStartup));
console.log(JSON.stringify(memAfterGc));

/* ---------------- 3. String operations ---------------- */

line('3. String operations');

const escInput = '<script>alert("x" + \'&\' + 1)</script> & "quoted" <b>bold</b> ' + 'a'.repeat(200);
const escRes = bench('esc() on HTML-ish string', () => esc(escInput), 100000);

const names = [
  'OptiFine_1.20.4_HD_U_I7.jar', 'Some Mod v1.2.3 (2024).zip', 'weird///name?.jar',
  'C:\\path\\to\\file.jar', '../../etc/passwd', '  spaced  out  .zip', '',
  'con<|>:?*"name', 'fabric-1.20.1-0.15.11.jar', 'a'.repeat(180),
];
let ni = 0;
const sfRes = bench('safeFileName() on 10 filename shapes', () => safeFileName(names[ni++ % names.length]), 100000);

const tokens = ['1.20.4', 'paper-1.21.4-112.jar', 'a'.repeat(120), '26.1.2', '1.8.0_301'];
const badTokens = ['', 'a b', 'x/y', 'a"b', 'a;b', 'a<b', 'a|b', 'a&b', 'a*b', 'a?b'];
let ti = 0;
const stRes = bench('SAFE_TOKEN.test() on valid tokens', () => SAFE_TOKEN.test(tokens[ti++ % tokens.length]), 100000);
const stBad = bench('SAFE_TOKEN.test() on invalid tokens', () => SAFE_TOKEN.test(badTokens[ti++ % badTokens.length]), 100000);

const versions = ['17.0.21', '25.0.5', '1.8.0_301', '21.0.3', '26.1.2', '1.20.4', '11.0.2', '9', 'java', '', '1.7.10'];
let vi = 0;
const pjRes = bench('parseJavaMajor() on 11 version strings', () => parseJavaMajor(versions[vi++ % versions.length]), 100000);

const stringOps = { esc: escRes, safeFileName: sfRes, safeTokenValid: stRes, safeTokenInvalid: stBad, parseJavaMajor: pjRes };
for (const r of Object.values(stringOps)) {
  console.log(`  ${r.name.padEnd(38)} ${r.totalMs.toFixed(2)} ms / ${r.iters} iters = ${r.nsPerOp} ns/op (${r.opsPerSec.toLocaleString()} ops/s)`);
}

/* ---------------- 4. File I/O ---------------- */

line('4. File I/O (config.json / instances.json)');

const cfgDir = path.join(TMP, 'FCL');
fs.mkdirSync(cfgDir, { recursive: true });
const cfgPath = path.join(cfgDir, 'config.json');
const instPath = path.join(cfgDir, 'instances.json');

// realistic config.json (shape used by main.js resolveRoot/patchCfg + instances.js)
const instancesArr = Array.from({ length: 5 }, (_, i) => ({
  id: 'inst_' + (1700000000000 + i * 12345).toString(36) + 'x' + i,
  name: '实例 ' + (i + 1),
  gameDir: 'D:\\FCL\\game' + (i + 1),
  mcVersion: i % 2 ? '1.20.4' : '1.21.4',
  loader: i % 3 === 0 ? 'fabric' : 'forge',
  createdAt: new Date(Date.now() - i * 86400000).toISOString(),
}));
const configObj = {
  root: cfgDir,
  closeBehavior: 'ask',
  closeAsked: false,
  closeAskEach: true,
  minimizeToTray: false,
  transparent: false,
  javaPath: '',
  instances: instancesArr,
};
const cfgText = JSON.stringify(configObj, null, 2);
fs.writeFileSync(cfgPath, cfgText, 'utf8');

// instances.json — standalone list (same shape as config.instances)
const instText = JSON.stringify(instancesArr, null, 2);
fs.writeFileSync(instPath, instText, 'utf8');

// read+parse, as resolveRoot()/patchCfg() do (sync)
const io = {};
io.configRead = bench('readFileSync+JSON.parse config.json', () => {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  return cfg.root;
}, 300);
io.configWrite = bench('patchCfg-style write config.json', () => {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  Object.assign(cfg, { lastTouched: Date.now() });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
}, 300);
io.instRead = bench('readFileSync+JSON.parse instances.json', () => {
  return JSON.parse(fs.readFileSync(instPath, 'utf8'));
}, 300);
io.instWrite = bench('writeFileSync instances.json', () => {
  fs.writeFileSync(instPath, JSON.stringify(instancesArr, null, 2), 'utf8');
}, 300);

for (const r of Object.values(io)) {
  console.log(`  ${r.name.padEnd(42)} ${r.totalMs.toFixed(2)} ms / ${r.iters} = ${r.nsPerOp.toLocaleString()} ns/op`);
}

/* ---------------- 5. JSON parsing ---------------- */

line('5. JSON parsing (~1MB API response, Modrinth search shape)');

function makeApiResponse(nHits) {
  const hits = Array.from({ length: nHits }, (_, i) => ({
    project_id: 'moc' + i,
    slug: 'mod-' + i + '-' + 'x'.repeat(20),
    author: 'Author #' + i,
    title: 'Modular Thing #' + i + ' — a demonstration mod for benchmarking purposes',
    description: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. '.repeat(3),
    categories: ['fabric', 'optimization'],
    project_type: 'mod',
    versions: ['1.20.4', '1.21.4'],
    downloads: 100000 - i * 37,
    icon_url: 'https://cdn.example.com/icons/' + i + '.png',
    staff_pick: i % 17 === 0,
    license: { id: 'mit', name: 'MIT License' },
  }));
  return JSON.stringify({ hits, offset: 0, total_hits: 80000 });
}
const apiResp = makeApiResponse(1350); // ~1MB
const apiMB = Buffer.byteLength(apiResp) / 1048576;

const jp = {};
jp.parse1MB = bench(`JSON.parse 1MB response (${apiMB.toFixed(2)} MB, ${apiResp.length} chars)`, () => JSON.parse(apiResp), 50);
const parsedOnce = JSON.parse(apiResp);
jp.stringify1MB = bench('JSON.stringify round-trip (1MB)', () => JSON.stringify(parsedOnce), 50);
jp.parseSmall = bench('JSON.parse small config (~1KB)', () => JSON.parse(cfgText), 1000);

for (const r of Object.values(jp)) {
  const mbPerSec = r.name.includes('1MB') ? ((apiMB * r.iters) / (r.totalMs / 1000)).toFixed(0) : null;
  console.log(`  ${r.name.padEnd(50)} ${r.totalMs.toFixed(2)} ms / ${r.iters} = ${r.nsPerOp.toLocaleString()} ns/op` + (mbPerSec ? ` (${mbPerSec} MB/s)` : ''));
}

/* ---------------- 6. Hash computation ---------------- */

line('6. Hash computation (SHA-256, same API as lib/net.js hashFile)');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
const hash = {};
for (const size of [1, 10, 50]) {
  const buf = crypto.randomBytes(size * 1024 * 1024);
  const iters = size >= 10 ? 5 : 20;
  const r = bench(`SHA-256 ${size}MB buffer`, () => sha256(buf), iters);
  hash[size + 'MB'] = { ...r, mbPerSec: +((size * r.iters) / (r.totalMs / 1000)).toFixed(0) };
  const entry = hash[size + 'MB'];
  console.log(`  ${entry.name.padEnd(30)} ${entry.totalMs.toFixed(2)} ms / ${entry.iters} = ${(entry.totalMs / entry.iters / size).toFixed(1)} ms per MB (${entry.mbPerSec} MB/s)`);
}

/* ---------------- 7. Regex performance ---------------- */

line('7. Regex performance (1000 iterations)');

const rg = {};
rg.safeToken = bench('SAFE_TOKEN.test() x1000 (mixed valid/invalid)', () => {
  SAFE_TOKEN.test(tokens[0]); SAFE_TOKEN.test(badTokens[0]);
  SAFE_TOKEN.test(tokens[1]); SAFE_TOKEN.test(badTokens[1]);
  SAFE_TOKEN.test(tokens[2]); SAFE_TOKEN.test(badTokens[2]);
  SAFE_TOKEN.test(tokens[3]); SAFE_TOKEN.test(badTokens[3]);
  SAFE_TOKEN.test(tokens[4]); SAFE_TOKEN.test(badTokens[4]);
}, 1000); // 1000 iterations of the 10-test block = 10000 tests
rg.safeFileName = bench('safeFileName() x1000 (10 shapes)', () => {
  safeFileName(names[0]); safeFileName(names[1]); safeFileName(names[2]); safeFileName(names[3]);
  safeFileName(names[4]); safeFileName(names[5]); safeFileName(names[6]); safeFileName(names[7]);
  safeFileName(names[8]); safeFileName(names[9]);
}, 1000); // 1000 iterations of the 10-name block = 10000 calls
rg.esc = bench('esc() x1000 (HTML-ish string)', () => {
  esc(escInput); esc(escInput); esc(escInput); esc(escInput); esc(escInput);
  esc(escInput); esc(escInput); esc(escInput); esc(escInput); esc(escInput);
}, 1000); // 10000 calls

for (const r of Object.values(rg)) {
  console.log(`  ${r.name.padEnd(46)} ${r.totalMs.toFixed(3)} ms / ${r.iters} blocks = ${r.nsPerOp} ns per block`);
}

/* ---------------- 8. Sort / search (modstore) ---------------- */

line('8. Sort/search (modstore, 1000 items)');

const rawHits = Array.from({ length: 1000 }, (_, i) => ({
  project_id: 'moc' + i,
  slug: 'mod-' + i + '-' + 'x'.repeat(20),
  author: 'Author #' + (i % 97),
  title: 'Modular Thing #' + i + ' — a demonstration mod for benchmarking purposes',
  description: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit '.repeat(4),
  categories: ['fabric', 'optimization'],
  project_type: 'mod',
  versions: ['1.20.4', '1.21.4'],
  downloads: 100000 - (i % 500) * 37,
  icon_url: 'https://cdn.example.com/icons/' + i + '.png',
}));
const mods = searchHits(rawHits); // exactly what search() returns after the fetch

const md = {};
md.map1000 = bench('searchHits() mapping of 1000 hits', () => searchHits(mods), 200);
md.sortByDownloads = bench('sort 1000 by downloads (desc)', () => {
  const a = mods.slice();
  a.sort((x, y) => y.downloads - x.downloads);
  return a;
}, 100);
md.filterQuery = bench('filter 1000 by query substring', () => {
  return mods.filter((m) => m.title.includes('Modular Thing #1'));
}, 1000);
md.latest = bench('latest 20 of sorted 1000', () => {
  const a = mods.slice().sort((x, y) => y.downloads - x.downloads);
  return a.slice(0, 20);
}, 100);

for (const r of Object.values(md)) {
  console.log(`  ${r.name.padEnd(42)} ${r.totalMs.toFixed(3)} ms / ${r.iters} = ${r.nsPerOp} ns/op`);
}

/* ---------------- results file ---------------- */

const memFinal = mem();
const results = {
  meta: {
    tool: 'fcl-bench',
    node: process.version,
    platform: process.platform + ' ' + process.arch,
    cwd: process.cwd(),
    srcDir: SRC,
    tempDir: TMP,
    date: new Date().toISOString(),
    cpu: (() => { try { return os.cpus()[0].model; } catch (e) { return 'unknown'; } })(),
  },
  startup,
  memory: { afterStartup: memAfterStartup, afterGc: memAfterGc, final: memFinal },
  stringOps,
  fileIo: io,
  jsonParse: { responseMB: +apiMB.toFixed(2), ...jp },
  hash,
  regex: rg,
  modstore: md,
};
fs.writeFileSync(RESULT_PATH, JSON.stringify(results, null, 2), 'utf8');

line('Done');
console.log(`Results written to ${RESULT_PATH}`);
console.log('Temp files in ' + TMP + ' (cleaned below)');
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
