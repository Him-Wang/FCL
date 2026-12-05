/* FCL · 多实例管理（纯数据模块，config I/O 由 features.js 处理）
 * 支持多个独立游戏目录（实例），每个实例有自己的 mods/saves/config。
 * 实例列表存储在 config.json 的 "instances" 数组中。
 */

/**
 * 创建新实例数据
 */
function makeInstance(name, gameDir, mcVersion, loader) {
  if (!name || !gameDir) return null;
  return {
    id: 'inst_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: String(name).trim(),
    gameDir: gameDir,
    mcVersion: mcVersion || '',
    loader: loader || '',
    createdAt: new Date().toISOString(),
  };
}

/**
 * 统计实例的模组数和存档数
 */
function stats(gameDir) {
  let modCount = 0, saveCount = 0;
  try {
    const modsDir = require('path').join(gameDir, 'mods');
    if (require('fs').existsSync(modsDir)) {
      modCount = require('fs').readdirSync(modsDir).filter(f => f.endsWith('.jar') || f.endsWith('.zip')).length;
    }
  } catch (e) {}
  try {
    const savesDir = require('path').join(gameDir, 'saves');
    if (require('fs').existsSync(savesDir)) {
      saveCount = require('fs').readdirSync(savesDir).filter(f => require('fs').statSync(require('path').join(savesDir, f)).isDirectory()).length;
    }
  } catch (e) {}
  return { modCount, saveCount };
}

/**
 * 生成分享码（base64 编码的 JSON）
 */
function encodeShare(instance) {
  const data = {
    v: 1,
    name: instance.name,
    gameDir: instance.gameDir,
    mcVersion: instance.mcVersion,
    loader: instance.loader,
  };
  return Buffer.from(JSON.stringify(data)).toString('base64');
}

/**
 * 解码分享码
 */
function decodeShare(code) {
  try {
    const data = JSON.parse(Buffer.from(code, 'base64').toString('utf8'));
    if (!data || data.v !== 1 || !data.name || !data.gameDir) return null;
    return data;
  } catch (e) {
    return null;
  }
}

module.exports = { makeInstance, stats, encodeShare, decodeShare };
