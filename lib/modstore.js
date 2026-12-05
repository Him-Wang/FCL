/* 下载中心：对接 Modrinth 开放 API（开源项目，https://docs.modrinth.com）
 * 提供模组 / 材质包 / 光影的搜索与真实下载安装
 */

const path = require('path');
const fs = require('fs');
const { getJSON, download, ensureDir } = require('./net');

const API = 'https://api.modrinth.com/v2';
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
  const arr = await getJSON(`${API}/project/${encodeURIComponent(id)}/version?${p}`, 20000, UA);
  const list = (arr || []).filter((v) => v.files && v.files.length);
  return list.map((v) => {
    const f = v.files.find((x) => x.primary) || v.files[0];
    return {
      id: v.id,
      name: v.name || v.version_number,
      version: v.version_number,
      url: f.url,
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

/* ---------------- Modpack 安装（Modrinth 整合包） ---------------- */
async function installModpack(slug, gameDir, mc, loader, onProgress) {
  const pack = await getJSON(`${API}/modpack/${encodeURIComponent(slug)}`, 20000, UA);
  if (!pack) throw new Error('找不到整合包：' + slug);

  const packVersions = await getJSON(`${API}/modpack/${encodeURIComponent(slug)}/version`, 20000, UA);
  const v = (packVersions || []).find((x) => x.version_type === 'release' && (!mc || (x.game_versions || []).includes(mc))) || (packVersions || [])[0];
  if (!v || !v.files || !v.files.length) throw new Error('该整合包没有可用版本');

  const modDir = path.join(gameDir, 'mods');
  await ensureDir(modDir);

  // 解析依赖：clientSide=required 表示客户端模组
  const clientMods = (v.dependencies || []).filter((d) => d.extra && d.extra.clientSide === 'required');
  const total = clientMods.length;
  let done = 0;

  for (const dep of clientMods) {
    const depSlug = dep.project_id || dep.slug;
    if (!depSlug) continue;
    try {
      const vs = await versions(depSlug, { mc, loader });
      if (!vs.length) { done++; continue; }
      const pick = vs.find((x) => x.type === 'release') || vs[0];
      const fileName = safeFileName(pick.filename);
      if (!fileName) { done++; continue; }
      const dest = path.join(modDir, fileName);
      if (path.dirname(path.resolve(dest)) !== path.resolve(modDir)) { done++; continue; }
      await download([pick.url], dest, (d, t) => onProgress && onProgress({
        phase: `安装整合包模组 ${done + 1}/${total}`, name: fileName, done: d, total: t, current: done, count: total
      }), { timeout: 120000, sha1: pick.sha1 || undefined });
    } catch (e) {
      log(`warn`, `整合包依赖 ${depSlug} 安装失败：${e.message || e}`);
    }
    done++;
    onProgress && onProgress({ phase: `安装整合包模组 ${done}/${total}`, name: depSlug, done, total, current: done, count: total });
  }

  return { name: pack.title, version: v.version_number, installed: done, total };
}

/* ---------------- 模组更新检测 ---------------- */
async function checkUpdates(gameDir, mc, loader) {
  const modDir = path.join(gameDir, 'mods');
  if (!fs.existsSync(modDir)) return [];
  const files = fs.readdirSync(modDir).filter((f) => /\.(jar|zip)$/i.test(f));
  if (!files.length) return [];

  const results = [];
  for (const file of files.slice(0, 50)) { // 最多检查 50 个
    const filePath = path.join(modDir, file);
    try {
      // 从文件名提取 slug（去掉版本号后缀）
      const slug = file.replace(/\.jar$/i, '').replace(/\.zip$/i, '').replace(/[-_].*$/, '');
      if (!slug || slug.length < 2) continue;

      const vs = await versions(slug, { mc, loader });
      if (!vs.length) continue;

      // 找比当前文件更新的 release 版本
      const newer = vs.filter((v) => v.type === 'release' && v.version > slug.match(/-(\d[\d.]*)$/)?.[1] || '0');
      if (!newer.length) continue;

      results.push({
        file,
        slug,
        currentVersion: slug.match(/-(\d[\d.]*)$/)?.[1] || '?',
        latestVersion: newer[0].version,
        downloadUrl: newer[0].url,
        sha1: newer[0].sha1 || '',
        filename: newer[0].filename
      });
    } catch (e) {
      // 单个模组查询失败不影响其他
    }
  }
  return results;
}

module.exports = { search, versions, install, installModpack, checkUpdates, TYPE_DIR, TYPE_LABEL };
