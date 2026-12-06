/* 下载中心：对接 Modrinth 开放 API（开源项目，https://docs.modrinth.com）
 * 提供模组 / 材质包 / 光影的搜索与真实下载安装
 */

const path = require('path');
const fs = require('fs');
const { getJSON, download, ensureDir, hashFile } = require('./net');

const API = 'https://api.modrinth.com/v2';
/** getJSON(url, timeout, headers)：第二参必须是数字毫秒，传对象会让 Node 的 setTimeout 抛错 */
const JSON_TIMEOUT = 20000;
let APP_VERSION = '0.0.0';
try { APP_VERSION = require('../package.json').version; } catch (e) {}
const UA = { 'User-Agent': `FCL/${APP_VERSION} (FishCraftLauncher)` };

const TYPE_DIR = { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' };
const TYPE_LABEL = { mod: '模组', resourcepack: '材质包', shader: '光影' };

function log(level, msg) {
  try { console.log(`[${level}] ${msg}`); } catch (e) {}
}

/** 远端给的文件名一律只取 basename，并去掉 Windows 非法字符/保留的路径片段 */
function safeFileName(name) {
  const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  if (!base || base === '.' || base === '..') return '';
  return base;
}

/** 搜索；query 为空时按下载量返回热门 */
async function search(opt) {
  const facets = [];
  if (opt.type) facets.push(`project_type:${opt.type}`);
  if (opt.mc) facets.push(`versions:${opt.mc}`);
  if (opt.loader) facets.push(`categories:${opt.loader}`);

  const params = new URLSearchParams();
  params.set('query', opt.query || '');
  params.set('limit', String(opt.limit || 20));
  params.set('index', opt.query ? 'relevance' : 'downloads');
  if (facets.length) params.set('facets', JSON.stringify(facets.map((f) => [f])));

  const j = await getJSON(`${API}/search?${params}`, 20000, UA);
  return (j.hits || []).map((h) => ({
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

/** 列出项目可用版本（按 MC 版本 / 加载器过滤） */
async function versions(id, opt) {
  const p = new URLSearchParams();
  if (opt && opt.loader) p.set('loaders', JSON.stringify([opt.loader]));
  if (opt && opt.mc) p.set('game_versions', JSON.stringify([opt.mc]));
  const arr = await getJSON(`${API}/project/${encodeURIComponent(id)}/version?${p}`, JSON_TIMEOUT, UA);
  const list = (arr || []).filter((v) => v.files && v.files.length);
  return list.map((v) => {
    const f = v.files.find((x) => x.primary) || v.files[0];
    return {
      id: v.id,
      projectId: v.project_id || '',
      name: v.name || v.version_number,
      version: v.version_number,
      // Modrinth 的 version.files[] 用 url 字段；downloadUrl 仅作为兼容兜底
      url: f.url || f.downloadUrl || '',
      filename: f.filename,
      size: f.size,
      sha1: (f.hashes && f.hashes.sha1) || '',
      loaders: v.loaders || [],
      gameVersions: v.game_versions || [],
      type: v.version_type || 'release'
    };
  });
}

/** 下载安装到对应目录（mods / resourcepacks / shaderpacks） */
async function install(opt, onProgress) {
  const vs = await versions(opt.id, { mc: opt.mc, loader: opt.loader });
  if (!vs.length) throw new Error('没有与当前 MC 版本 / 加载器匹配的可用版本');

  const pick = vs.find((v) => v.type === 'release') || vs[0];
  if (!pick.url) throw new Error('该版本没有可用的下载地址');
  const dirName = TYPE_DIR[opt.type] || 'mods';
  const dir = path.join(opt.gameDir, dirName);
  await ensureDir(dir);
  const fileName = safeFileName(pick.filename);
  if (!fileName) throw new Error('下载地址返回了非法的文件名');
  const dest = path.join(dir, fileName);
  if (path.dirname(path.resolve(dest)) !== path.resolve(dir)) throw new Error('非法的安装路径');

  await download([pick.url], dest, (d, t) => onProgress && onProgress({
    phase: `下载${TYPE_LABEL[opt.type] || '文件'}`, name: fileName, done: d, total: t, current: 0, count: 1
  }), { timeout: 120000, sha1: pick.sha1 || undefined });

  return { file: fileName, dir: dirName, version: pick.version, size: pick.size };
}

/* ---------------- Modpack 安装（Modrinth 整合包） ----------------
 * Modrinth 没有 /modpack/... 端点（会 404）：项目信息与版本都走
 *   GET /v2/project/{idOrSlug}
 *   GET /v2/project/{idOrSlug}/version   → 数组
 */
async function installModpack(slug, gameDir, mc, loader, onProgress) {
  const key = encodeURIComponent(slug);
  const pack = await getJSON(`${API}/project/${key}`, JSON_TIMEOUT, UA);
  if (!pack) throw new Error('找不到整合包：' + slug);

  const rawVersions = await getJSON(`${API}/project/${key}/version`, JSON_TIMEOUT, UA);
  const list = (Array.isArray(rawVersions) ? rawVersions : []).filter((x) => x && x.files && x.files.length);
  const matched = mc ? list.filter((x) => (x.game_versions || []).includes(mc)) : list;
  const pool = matched.length ? matched : list;
  const v = pool.find((x) => x.version_type === 'release') || pool[0];
  if (!v) throw new Error('该整合包没有可用版本');

  const modDir = path.join(gameDir, 'mods');
  await ensureDir(modDir);

  // version.dependencies 每项只有 { dependency_type, file_name, project_id, version_id }；
  // 只安装 required 的依赖，optional / incompatible 一律跳过。
  const deps = (v.dependencies || []).filter((d) => d && d.dependency_type === 'required' && d.project_id);
  const total = deps.length;
  const failed = [];
  let done = 0;
  let installed = 0;

  for (const dep of deps) {
    const depId = dep.project_id;
    try {
      const vs = await versions(depId, { mc, loader });
      if (!vs.length) throw new Error('没有匹配当前 MC / 加载器的版本');
      const pick = vs.find((x) => x.type === 'release') || vs[0];
      if (!pick.url) throw new Error('该版本没有可用的下载地址');
      const fileName = safeFileName(pick.filename);
      if (!fileName) throw new Error('下载地址返回了非法的文件名');
      const dest = path.join(modDir, fileName);
      if (path.dirname(path.resolve(dest)) !== path.resolve(modDir)) throw new Error('非法的安装路径');
      await download([pick.url], dest, (d, t) => onProgress && onProgress({
        phase: `安装整合包模组 ${done + 1}/${total}`, name: fileName, done: d, total: t, current: done, count: total
      }), { timeout: 120000, sha1: pick.sha1 || undefined });
      installed++;
    } catch (e) {
      failed.push({ id: depId, name: dep.file_name || '', error: String((e && e.message) || e) });
      log('warn', `整合包依赖 ${depId} 安装失败：${(e && e.message) || e}`);
    }
    done++;
    onProgress && onProgress({ phase: `安装整合包模组 ${done}/${total}`, name: dep.file_name || depId, done, total, current: done, count: total });
  }

  return { name: pack.title || slug, version: v.version_number, installed, total, failed: failed.length, failures: failed };
}

/* ---------------- 模组更新检测 ---------------- */

/** "1.10.0" / "26.3+build.10" → 数字数组；无法解析返回 null（忽略 +build 与 -pre 后缀） */
function parseVersionParts(v) {
  const str = String(v || '').trim().replace(/^[vV]/, '');
  if (!str) return null;
  const core = str.split('+')[0].split('-')[0];
  const parts = core.split('.');
  const nums = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    nums.push(parseInt(p, 10));
  }
  return nums.length ? nums : null;
}

/** 简化 semver：逐位数字比较，缺失位补 0；无法解析视为相等 */
function compareVersions(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (!pa || !pb) return 0;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** carpet-26.3+build.10.jar → { slug: 'carpet', currentVersion: '26.3+build.10' } */
function parseModFile(file) {
  const base = String(file || '').replace(/\.(jar|zip)$/i, '');
  const parts = base.split('-');
  // 按 "-" 分段，第一个以数字开头的分段就是版本号起点（carpet-26.3+build.10 → carpet | 26.3+build.10）
  let idx = -1;
  for (let i = 1; i < parts.length; i++) {
    if (/^\d/.test(parts[i])) { idx = i; break; }
  }
  if (idx === -1) return null;
  const slug = parts.slice(0, idx).join('-').trim();
  if (!slug || slug.length < 2) return null;
  return { slug, currentVersion: parts.slice(idx).join('-') };
}

async function checkUpdates(gameDir, mc, loader) {
  const modDir = path.join(gameDir, 'mods');
  if (!fs.existsSync(modDir)) return [];
  const files = fs.readdirSync(modDir).filter((f) => /\.(jar|zip)$/i.test(f));
  if (!files.length) return [];

  const results = [];
  const failures = [];

  for (const file of files.slice(0, 50)) { // 最多检查 50 个
    const parsed = parseModFile(file);
    if (!parsed) {
      // 解析不出版本号：保留原文件名并跳过，不猜测 slug
      log('warn', `无法从文件名解析模组与版本，跳过：${file}`);
      continue;
    }
    try {
      const vs = await versions(parsed.slug, { mc, loader });
      const releases = vs.filter((v) => v.type === 'release');
      releases.sort((a, b) => compareVersions(b.version, a.version));
      const latest = releases[0];
      if (!latest || compareVersions(latest.version, parsed.currentVersion) <= 0) continue;

      results.push({
        file,
        slug: parsed.slug,
        projectId: latest.projectId || '',
        currentVersion: parsed.currentVersion,
        latestVersion: latest.version,
        downloadUrl: latest.url,
        sha1: latest.sha1 || '',
        filename: latest.filename
      });
    } catch (e) {
      // 单个模组查询失败不影响其他，但必须计数，不能假装“都是最新版”
      failures.push({ file, slug: parsed.slug, error: String((e && e.message) || e) });
      log('warn', `检查更新失败 ${file}：${(e && e.message) || e}`);
    }
  }

  // 一个更新都没查出来且有失败：向上抛错，features.js 会返回 { ok: false, error }
  if (!results.length && failures.length) {
    const err = new Error(`更新检测失败：${failures[0].error}（${failures.length} 个模组查询失败）`);
    err.failures = failures;
    throw err;
  }
  if (failures.length) {
    Object.defineProperty(results, 'failures', { value: failures, enumerable: false });
  }
  return results;
}

/* ---------------- 多源整合包导入（CurseForge / FTB） ---------------- */

/** 从 API 文件对象中取校验和（兼容 CurseForge 的 hashes.sha1 / FTB 的顶层 sha1） */
function findChecksum(fileObj) {
  if (!fileObj) return null;
  const hashes = fileObj.hashes || {};
  const pairs = [
    ['sha512', hashes.sha512 || fileObj.sha512],
    ['sha256', hashes.sha256 || fileObj.sha256],
    ['sha1', hashes.sha1 || fileObj.sha1]
  ];
  for (const [algo, val] of pairs) {
    if (typeof val === 'string' && /^[0-9a-f]+$/i.test(val) && val.length >= 8) {
      return { algo, expected: val.toLowerCase() };
    }
  }
  // 旧字段：按长度判断算法
  const c = fileObj.checksum;
  if (typeof c === 'string' && /^[0-9a-f]+$/i.test(c)) {
    if (c.length === 64) return { algo: 'sha256', expected: c.toLowerCase() };
    if (c.length === 40) return { algo: 'sha1', expected: c.toLowerCase() };
  }
  return null;
}

/* 若 API 返回了校验和则必须校验（fail-closed）；没有则警告放行 */
async function verifyChecksum(dest, fileObj, label) {
  const found = findChecksum(fileObj);
  if (!found) return false;
  const actual = await hashFile(dest, found.algo);
  if (actual.toLowerCase() !== found.expected) {
    throw new Error(`${label} 校验和不匹配（期望 ${found.expected}，实际 ${actual}）`);
  }
  return true;
}

/** CurseForge modpack by slug (project ID) */
async function installCurseForgeModpack(projectId, gameDir, mc, loader, onProgress) {
  try {
    const api = `https://api.curseforge.com/v1/mods/${encodeURIComponent(projectId)}/files?pageSize=1`;
    const cfKey = process.env.CF_API_KEY || 'None';
    const r = await getJSON(api, 15000, { 'x-api-key': cfKey });
    if (!r || !r.data || !r.data.length) throw new Error('CurseForge: 找不到此整合包');
    const file = r.data[0];
    if (!file.downloadUrl) throw new Error('CurseForge: 无下载链接');
    const fileName = safeFileName(file.fileName || `${projectId}.zip`);
    if (!fileName) throw new Error('CurseForge: 非法的文件名');
    // download(urls, destFile, onProgress, opt)：第二参是文件路径，第三参是进度回调
    const destFile = path.join(gameDir, 'mods', fileName);
    onProgress && onProgress({ phase: '下载整合包', name: fileName, done: 0, total: Number(file.fileLength) || 0 });
    const dest = await download([file.downloadUrl], destFile, (d, t) => onProgress && onProgress({
      phase: '下载整合包', name: fileName, done: d, total: t
    }), { timeout: 120000 });
    const ok = await verifyChecksum(dest, file, 'CurseForge');
    if (!ok) onProgress && onProgress({ phase: '校验', name: 'CurseForge 未提供校验和，跳过哈希校验' });
    return { ok: true, file: dest, source: 'curseforge', name: file.fileName || projectId };
  } catch (e) {
    throw new Error('CurseForge 导入失败：' + (e.message || e));
  }
}

/** FTB modpack by slug */
async function installFtbModpack(slug, gameDir, mc, loader, onProgress) {
  try {
    const api = `https://www.feed-the-beast.com/api/v2/pack/${encodeURIComponent(slug)}`;
    const r = await getJSON(api, 15000, UA);
    if (!r || r.code !== 200) throw new Error('FTB: 找不到此整合包');
    const pack = r.data;
    if (!pack || !pack.downloadUrl) throw new Error('FTB: 无下载链接');
    const fileName = safeFileName(pack.fileName || `${slug}.zip`);
    if (!fileName) throw new Error('FTB: 非法的文件名');
    const destFile = path.join(gameDir, 'mods', fileName);
    onProgress && onProgress({ phase: '下载整合包', name: pack.name || slug, done: 0, total: Number(pack.fileLength) || 0 });
    const dest = await download([pack.downloadUrl], destFile, (d, t) => onProgress && onProgress({
      phase: '下载整合包', name: pack.name || slug, done: d, total: t
    }), { timeout: 120000 });
    const ok = await verifyChecksum(dest, pack, 'FTB');
    if (!ok) onProgress && onProgress({ phase: '校验', name: 'FTB 未提供校验和，跳过哈希校验' });
    return { ok: true, file: dest, source: 'ftb', name: pack.name || slug };
  } catch (e) {
    throw new Error('FTB 导入失败：' + (e.message || e));
  }
}

/** Import modpack from any source (auto-detect) */
async function importModpack(source, id, gameDir, mc, loader, onProgress) {
  if (source === 'curseforge') return installCurseForgeModpack(id, gameDir, mc, loader, onProgress);
  if (source === 'ftb') return installFtbModpack(id, gameDir, mc, loader, onProgress);
  if (source === 'modrinth') return installModpack(id, gameDir, mc, loader, onProgress);
  throw new Error('不支持的整合包来源：' + source);
}

/** 搜索 Modrinth 整合包 */
async function searchModpacks(query, limit) {
  if (!query || !query.trim()) return [];
  try {
    const url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(query.trim())}&facets=[["categories:modpack"]]&limit=${limit || 25}`;
    const r = await getJSON(url, 15000);
    if (!r || !r.hits) return [];
    return r.hits.map(h => ({
      slug: h.slug,
      title: h.title,
      author: h.author,
      downloads: h.downloads,
      iconUrl: h.icon_url,
      projectId: h.project_id
    }));
  } catch (e) { return []; }
}

/** 搜索 CurseForge 整合包（需要 CF_API_KEY 环境变量） */
async function searchCurseForgeModpacks(query, limit) {
  const key = process.env.CF_API_KEY;
  if (!key || key === 'None') return [];
  try {
    const url = `https://api.curseforge.com/v1/mods/search?gameId=432&classId=6&searchFilter=${encodeURIComponent(query)}&pageSize=${limit || 25}`;
    const r = await getJSON(url, 15000, { 'x-api-key': key });
    if (!r || !r.data) return [];
    return r.data.map(m => ({
      slug: String(m.id),
      title: m.name,
      author: m.authors && m.authors[0] ? m.authors[0].name : '',
      downloads: m.downloadCount,
      iconUrl: m.logoUrl ? (m.logoUrl.includes('api.curseforge.com') ? m.logoUrl : `https://www.curseforge.com${m.logoUrl}`) : '',
      projectId: String(m.id)
    }));
  } catch (e) { return []; }
}

/* ---------------- 服务端 mods 同步（Feature 2） ---------------- */

/** 把客户端 mods 同步到服务端目录（只复制 .jar/.zip，不删除服务端已有） */
function syncModsToServer(clientGameDir, serverDir) {
  const src = path.join(clientGameDir, 'mods');
  const dst = path.join(serverDir, 'mods');
  if (!fs.existsSync(src)) return { ok: true, copied: 0, skipped: 0 };
  fs.mkdirSync(dst, { recursive: true });
  let copied = 0, skipped = 0;
  for (const f of fs.readdirSync(src)) {
    if (!/\.(jar|zip)$/i.test(f)) continue;
    const srcFile = path.join(src, f);
    const dstFile = path.join(dst, f);
    if (fs.existsSync(dstFile)) { skipped++; continue; }
    fs.copyFileSync(srcFile, dstFile);
    copied++;
  }
  return { ok: true, copied, skipped };
}

/* ---------------- 数据包 / 插件安装（Feature 4） ---------------- */

/** 搜索 Modrinth 数据包 */
async function searchDatapacks(query, limit) {
  if (!query || !query.trim()) return [];
  try {
    const url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(query.trim())}&facets=[["categories:datapack"]]&limit=${limit || 25}`;
    const r = await getJSON(url, 15000);
    if (!r || !r.hits) return [];
    return r.hits.map(h => ({
      slug: h.slug, title: h.title, author: h.author,
      downloads: h.downloads, iconUrl: h.icon_url, projectId: h.project_id
    }));
  } catch (e) { return []; }
}

/** 搜索 Modrinth 插件（Paper/Spigot） */
async function searchPlugins(query, limit) {
  if (!query || !query.trim()) return [];
  try {
    const url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(query.trim())}&facets=[["categories:plugin"]]&limit=${limit || 25}`;
    const r = await getJSON(url, 15000);
    if (!r || !r.hits) return [];
    return r.hits.map(h => ({
      slug: h.slug, title: h.title, author: h.author,
      downloads: h.downloads, iconUrl: h.icon_url, projectId: h.project_id
    }));
  } catch (e) { return []; }
}

/** 安装数据包到服务端目录 */
async function installDatapack(slug, serverDir, onProgress) {
  const vs = await versions(slug, {});
  const rel = vs.filter(v => v.type === 'release').sort((a, b) => compareVersions(b.version, a.version))[0];
  if (!rel) throw new Error('没有可用版本');
  const fileName = safeFileName(rel.filename || `${slug}.zip`);
  const dest = path.join(serverDir, 'datapacks', fileName);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await download([rel.url], dest, (d, t) => onProgress && onProgress({ phase: '下载数据包', name: fileName, done: d, total: t }), { timeout: 120000, sha1: rel.sha1 || undefined });
  return { ok: true, path: dest, version: rel.version };
}

/** 安装插件到服务端目录 */
async function installPlugin(slug, serverDir, onProgress) {
  const vs = await versions(slug, {});
  const rel = vs.filter(v => v.type === 'release').sort((a, b) => compareVersions(b.version, a.version))[0];
  if (!rel) throw new Error('没有可用版本');
  const fileName = safeFileName(rel.filename || `${slug}.jar`);
  const dest = path.join(serverDir, 'plugins', fileName);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await download([rel.url], dest, (d, t) => onProgress && onProgress({ phase: '下载插件', name: fileName, done: d, total: t }), { timeout: 120000, sha1: rel.sha1 || undefined });
  return { ok: true, path: dest, version: rel.version };
}

/** 安装服务端 mod 到服务端目录（GileaLauncher 模式：服务端 mods 独立搜索安装） */
async function installServerMod(slug, serverDir, onProgress) {
  const vs = await versions(slug, {});
  const rel = vs.filter(v => v.type === 'release').sort((a, b) => compareVersions(b.version, a.version))[0];
  if (!rel) throw new Error('没有可用版本');
  const fileName = safeFileName(rel.filename || `${slug}.jar`);
  const dest = path.join(serverDir, 'mods', fileName);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await download([rel.url], dest, (d, t) => onProgress && onProgress({ phase: '下载服务端模组', name: fileName, done: d, total: t }), { timeout: 120000, sha1: rel.sha1 || undefined });
  return { ok: true, path: dest, version: rel.version };
}

module.exports = {
  search,
  versions,
  install,
  installModpack,
  importModpack,
  checkUpdates,
  installCurseForgeModpack,
  installFtbModpack,
  searchModpacks,
  searchCurseForgeModpacks,
  syncModsToServer,
  searchDatapacks,
  searchPlugins,
  installDatapack,
  installPlugin,
  installServerMod,
  TYPE_DIR,
  TYPE_LABEL
};
