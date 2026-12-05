/* Mock instances module for testing */
module.exports = {
  makeInstance: function(name, gameDir, mcVersion, loader) {
    if (!name || !gameDir) return null;
    return { id: 'inst-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), name: name, gameDir: gameDir, mcVersion: mcVersion || '26.3', loader: loader || 'fabric', created: Date.now() };
  },
  stats: function(gameDir) {
    return { diskUsage: '0 MB', mods: 0, worlds: 0 };
  },
  encodeShare: function(inst) {
    return Buffer.from(JSON.stringify({ name: inst.name, gameDir: inst.gameDir, mcVersion: inst.mcVersion, loader: inst.loader })).toString('base64');
  },
  decodeShare: function(code) {
    try { return JSON.parse(Buffer.from(code, 'base64').toString()); } catch (e) { return null; }
  },
};
