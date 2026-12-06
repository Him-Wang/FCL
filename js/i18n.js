/* FCL i18n — 中英文切换 */
const I18N = {
  zh: {
    'nav.home': '首页', 'nav.game': '游戏', 'nav.server': '开服·联机', 'nav.mods': '模组', 'nav.skins': '皮肤', 'nav.settings': '设置',
    'app.title': 'FCL · FishCraftLauncher', 'app.subtitle': 'PCL 风格 Minecraft 启动器',
    'btn.start': '启动', 'btn.stop': '停止', 'btn.search': '搜索', 'btn.install': '安装', 'btn.refresh': '刷新',
    'btn.save': '保存', 'btn.cancel': '取消', 'btn.delete': '删除', 'btn.rename': '重命名', 'btn.share': '分享',
    'btn.create': '创建', 'btn.import': '导入', 'btn.export': '导出', 'btn.copy': '复制', 'btn.open': '打开',
    'btn.update': '更新', 'btn.check': '检查', 'btn.download': '下载', 'btn.launch': '启动游戏',
    'page.home': '首页', 'page.game': '游戏', 'page.server': '开服 · 联机', 'page.mods': '模组管理',
    'page.skins': '皮肤', 'page.settings': '设置',
    'server.create': '创建服务端', 'server.start': '启动服务端', 'server.stop': '停止服务端',
    'server.console': '控制台', 'server.editConfig': '编辑配置',
    'p2p.start': '启动 P2P', 'p2p.stop': '停止 P2P', 'p2p.room': '房间号', 'p2p.secret': '房间密码',
    'p2p.peer': '对端地址', 'p2p.copyAddr': '复制本机地址',
    'modpack.search': '搜索整合包', 'modpack.install': '安装', 'modpack.browser': '整合包浏览器',
    'mod.update': '检查更新', 'mod.updateAll': '全部更新', 'mod.install': '安装模组',
    'skin.pick': '选择皮肤', 'skin.upload': '上传皮肤', 'skin.apply': '应用皮肤',
    'lang.switch': 'English', 'lang.zh': '中文',
    'about.version': '版本', 'about.electron': 'Electron 桌面版', 'about.style': 'PCL 风格界面',
  },
  en: {
    'nav.home': 'Home', 'nav.game': 'Game', 'nav.server': 'Server', 'nav.mods': 'Mods', 'nav.skins': 'Skins', 'nav.settings': 'Settings',
    'app.title': 'FCL · FishCraftLauncher', 'app.subtitle': 'PCL-style Minecraft Launcher',
    'btn.start': 'Start', 'btn.stop': 'Stop', 'btn.search': 'Search', 'btn.install': 'Install', 'btn.refresh': 'Refresh',
    'btn.save': 'Save', 'btn.cancel': 'Cancel', 'btn.delete': 'Delete', 'btn.rename': 'Rename', 'btn.share': 'Share',
    'btn.create': 'Create', 'btn.import': 'Import', 'btn.export': 'Export', 'btn.copy': 'Copy', 'btn.open': 'Open',
    'btn.update': 'Update', 'btn.check': 'Check', 'btn.download': 'Download', 'btn.launch': 'Launch Game',
    'page.home': 'Home', 'page.game': 'Game', 'page.server': 'Server', 'page.mods': 'Mods',
    'page.skins': 'Skins', 'page.settings': 'Settings',
    'server.create': 'Create Server', 'server.start': 'Start Server', 'server.stop': 'Stop Server',
    'server.console': 'Console', 'server.editConfig': 'Edit Config',
    'p2p.start': 'Start P2P', 'p2p.stop': 'Stop P2P', 'p2p.room': 'Room', 'p2p.secret': 'Room Password',
    'p2p.peer': 'Peer Address', 'p2p.copyAddr': 'Copy My Address',
    'modpack.search': 'Search Modpacks', 'modpack.install': 'Install', 'modpack.browser': 'Modpack Browser',
    'mod.update': 'Check Updates', 'mod.updateAll': 'Update All', 'mod.install': 'Install Mod',
    'skin.pick': 'Pick Skin', 'skin.upload': 'Upload Skin', 'skin.apply': 'Apply Skin',
    'lang.switch': '中文', 'lang.zh': 'English',
    'about.version': 'Version', 'about.electron': 'Electron Desktop', 'about.style': 'PCL-style UI',
  }
};

let _lang = 'zh';
function t(key) {
  const dict = I18N[_lang] || I18N.zh;
  return dict[key] || key;
}
function setLang(lang) {
  _lang = (lang === 'en') ? 'en' : 'zh';
  try { localStorage.setItem('fcl-lang', _lang); } catch (e) {}
  return _lang;
}
function getLang() { return _lang; }
function initLang() {
  try {
    const saved = localStorage.getItem('fcl-lang');
    if (saved === 'en' || saved === 'zh') _lang = saved;
  } catch (e) {}
  return _lang;
}

window.I18N = { t, setLang, getLang, initLang, I18N };
