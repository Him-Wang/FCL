const { contextBridge, ipcRenderer } = require('electron');

/** 注册监听并返回取消函数（直接返回 ipcRenderer 会导致调用方 off() 报错） */
function sub(channel, cb) {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('launcher', {
  minimize: () => ipcRenderer.send('win:minimize'),
  setOpacity: (v) => ipcRenderer.send('win:setOpacity', v),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close'),
  onWinState: (cb) => sub('win:state', cb),

  env: (opt) => ipcRenderer.invoke('sys:env', opt),
  appRoot: () => ipcRenderer.invoke('app:root'),
  setAppRoot: (req) => ipcRenderer.invoke('app:set-root', req),
  restart: () => ipcRenderer.invoke('app:restart'),
  restartWith: (exePath) => ipcRenderer.invoke('app:restart-with', exePath),
  setTray: (v) => ipcRenderer.invoke('app:set-tray', v),
  setCloseAsk: (v) => ipcRenderer.invoke('app:set-close-ask', v),
  setCloseBehavior: (v) => ipcRenderer.invoke('app:set-close-behavior', v),

  onStall: (fn) => sub('mc:stall', fn),

  // 崩溃诊断
  onCrash: (fn) => sub('mc:crash', fn),
  crashExport: (req) => ipcRenderer.invoke('crash:export', req),
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),

  // 自动更新
  checkUpdate: () => ipcRenderer.invoke('app:check-update'),
  downloadUpdate: (req) => ipcRenderer.invoke('app:download-update', req),
  onUpdateProgress: (fn) => sub('update:progress', fn),

  relaunchAdmin: () => ipcRenderer.invoke('app:relaunch-admin'),

  perfOptimize: (req) => ipcRenderer.invoke('perf:optimize', req),

  shaderScan: (req) => ipcRenderer.invoke('shader:scan', req),

  // 环境自检
  diagRun: (req) => ipcRenderer.invoke('diag:run', req),

  // 依赖自检
  depsCheck: (req) => ipcRenderer.invoke('deps:check', req),
  depsFix: (req) => ipcRenderer.invoke('deps:fix', req),
  onDepsProgress: (fn) => sub('deps:progress', fn),

  // P2P 联机
  p2pStatus: () => ipcRenderer.invoke('p2p:status'),
  p2pStart: (req) => ipcRenderer.invoke('p2p:start', req),
  p2pStop: () => ipcRenderer.invoke('p2p:stop'),
  onP2pLog: (fn) => sub('p2p:log', fn),
  onP2pState: (fn) => sub('p2p:state', fn),

  // 替代联机方案
  netaltRouterDetect: () => ipcRenderer.invoke('netalt:router-detect'),
  netaltGuide: (req) => ipcRenderer.invoke('netalt:guide', req),
  netaltCloudGuide: (req) => ipcRenderer.invoke('netalt:cloud-guide', req),
  frpStatus: () => ipcRenderer.invoke('netalt:frp-status'),
  frpStart: (req) => ipcRenderer.invoke('netalt:frp-start', req),
  frpStop: () => ipcRenderer.invoke('netalt:frp-stop'),
  frpDownload: () => ipcRenderer.invoke('netalt:frp-download'),
  onFrpLog: (fn) => sub('netalt:frp-log', fn),
  onFrpState: (fn) => sub('netalt:frp-state', fn),

  // 联机
  netInfo: () => ipcRenderer.invoke('net:info'),
  netFirewall: (port) => ipcRenderer.invoke('net:firewall', port),
  netUpnp: (req) => ipcRenderer.invoke('net:upnp', req),

  // 一键开服
  serverInfo: (dir) => ipcRenderer.invoke('server:info', dir),
  serverCreate: (req) => ipcRenderer.invoke('server:create', req),
  serverStart: (req) => ipcRenderer.invoke('server:start', req),
  serverStop: () => ipcRenderer.invoke('server:stop'),
  serverCmd: (line) => ipcRenderer.invoke('server:cmd', line),
  onServerLog: (fn) => sub('server:log', fn),
  onServerState: (fn) => sub('server:state', fn),
  onServerProgress: (fn) => sub('server:progress', fn),

  // 多实例管理
  instanceList: () => ipcRenderer.invoke('instance:list'),
  instanceCreate: (req) => ipcRenderer.invoke('instance:create', req),
  instanceSwitch: (id) => ipcRenderer.invoke('instance:switch', id),
  instanceDelete: (id) => ipcRenderer.invoke('instance:delete', id),
  instanceRename: (req) => ipcRenderer.invoke('instance:rename', req),
  instanceShare: (id) => ipcRenderer.invoke('instance:share', id),
  instanceImport: (code) => ipcRenderer.invoke('instance:import', code),

  // 内置服务器管理
  serverList: () => ipcRenderer.invoke('server:list'),
  serverConsole: (dir) => ipcRenderer.invoke('server:console', dir),
  serverEditConfig: (req) => ipcRenderer.invoke('server:edit-config', req),
  serverSyncMods: (req) => ipcRenderer.invoke('server:sync-mods', req),
  onTrayHint: (cb) => sub('tray:hint', cb),
  onAlreadyRunning: (cb) => sub('app:already-running', cb),
  onAskClose: (cb) => sub('app:ask-close', cb),
  onCloseTimeout: (cb) => sub('app:close-timeout', cb),
  closeChoice: (opt) => ipcRenderer.send('app:close-choice', opt),
  cancelClose: () => ipcRenderer.send('app:close-cancel'),
  migrateMinecraft: () => ipcRenderer.invoke('game:migrate'),
  legacyMinecraft: () => ipcRenderer.invoke('game:legacy'),
  pickBackground: () => ipcRenderer.invoke('bg:pick'),
  saveBackground: (req) => ipcRenderer.invoke('bg:save', req),
  manifest: () => ipcRenderer.invoke('mc:manifest'),
  install: (req) => ipcRenderer.invoke('mc:install', req),
  loaders: (req) => ipcRenderer.invoke('mc:loaders', req),
  verify: (req) => ipcRenderer.invoke('mc:verify', req),
  lastCrash: (req) => ipcRenderer.invoke('log:last-crash', req),
  launch: (req) => ipcRenderer.invoke('mc:launch', req),
  kill: () => ipcRenderer.invoke('mc:kill'),

  // 下载队列（最多同时 3 个）
  queueAdd: (req) => ipcRenderer.invoke('queue:add', req),
  queueList: () => ipcRenderer.invoke('queue:list'),
  queueRemove: (id) => ipcRenderer.invoke('queue:remove', id),
  queueClear: () => ipcRenderer.invoke('queue:clear'),
  onQueue: (cb) => sub('queue:update', cb),

  // Java 一键部署
  javaDetect: (opt) => ipcRenderer.invoke('java:detect', opt),
  javaRequire: (req) => ipcRenderer.invoke('java:require', req),
  javaInstall: (req) => ipcRenderer.invoke('java:install', req),
  onJavaProgress: (cb) => sub('java:progress', cb),
  offJavaProgress: () => ipcRenderer.removeAllListeners('java:progress'),

  // 启动前文件校验
  onVerifyProgress: (cb) => sub('mc:verify-progress', cb),
  offVerifyProgress: () => ipcRenderer.removeAllListeners('mc:verify-progress'),

  storeSearch: (req) => ipcRenderer.invoke('store:search', req),
  storeInstall: (req) => ipcRenderer.invoke('store:install', req),
  storeCheckUpdates: (req) => ipcRenderer.invoke('modstore:check-updates', req),
  storeInstallModpack: (req) => ipcRenderer.invoke('modstore:install-modpack', req),
  onModpackProgress: (fn) => sub('modpack:progress', fn),
  cnmodSearch: (req) => ipcRenderer.invoke('cnmod:search', req),

  deleteVersion: (req) => ipcRenderer.invoke('mc:delete-version', req),

  packToggle: (req) => ipcRenderer.invoke('pack:toggle', req),
  packDelete: (req) => ipcRenderer.invoke('pack:delete', req),

  msStart: (clientId) => ipcRenderer.invoke('ms:start', clientId),
  msPoll: (req) => ipcRenderer.invoke('ms:poll', req),
  msLogin: () => ipcRenderer.invoke('ms:login'),
  msBrowserLogin: () => ipcRenderer.invoke('ms:browser-login'),
  msCompleteUrl: (url) => ipcRenderer.invoke('ms:complete-url', url),
  msRefresh: (req) => ipcRenderer.invoke('ms:refresh', req),

  modToggle: (req) => ipcRenderer.invoke('mc:mod-toggle', req),
  modDelete: (req) => ipcRenderer.invoke('mc:mod-delete', req),

  pickFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  pickContent: (req) => ipcRenderer.invoke('dialog:pickContent', req),
  importContent: (req) => ipcRenderer.invoke('content:import', req),

  pickSkin: () => ipcRenderer.invoke('skin:pick'),
  uploadSkin: (req) => ipcRenderer.invoke('skin:upload', req),
  localSkinStatus: (req) => ipcRenderer.invoke('localskin:status', req),
  enableLocalSkin: (req) => ipcRenderer.invoke('localskin:enable', req),

  skinsList: () => ipcRenderer.invoke('skins:list'),
  skinsAdd: (req) => ipcRenderer.invoke('skins:add', req),
  skinsDelete: (req) => ipcRenderer.invoke('skins:delete', req),
  skinsApply: (req) => ipcRenderer.invoke('skins:apply', req),

  // 免端口转发隧道（serveo / localhost.run）
  tunnelStart: (req) => ipcRenderer.invoke('tunnel:start', req),
  tunnelStop: () => ipcRenderer.invoke('tunnel:stop'),
  tunnelStatus: () => ipcRenderer.invoke('tunnel:status'),
  onTunnelLog: (cb) => sub('tunnel:log', cb),
  onTunnelState: (cb) => sub('tunnel:state', cb),

  // 服务器浏览器
  serverBrowserList: () => ipcRenderer.invoke('serverbrowser:list'),

  // 世界 / 截图 / 数据包 / 插件 / 皮肤库
  worldList: (req) => ipcRenderer.invoke('world:list', req),
  worldOpen: (req) => ipcRenderer.invoke('world:open', req),
  worldDelete: (req) => ipcRenderer.invoke('world:delete', req),
  screenshotList: (req) => ipcRenderer.invoke('screenshot:list', req),
  screenshotOpen: (req) => ipcRenderer.invoke('screenshot:open', req),
  datapackList: (req) => ipcRenderer.invoke('datapack:list', req),
  datapackDelete: (req) => ipcRenderer.invoke('datapack:delete', req),
  pluginList: (req) => ipcRenderer.invoke('plugin:list', req),
  pluginDelete: (req) => ipcRenderer.invoke('plugin:delete', req),
  skinList: (req) => ipcRenderer.invoke('skin:list', req),
  skinDelete: (req) => ipcRenderer.invoke('skin:delete', req),

  open: (p) => ipcRenderer.invoke('shell:open', p),

  storeSearchModpacks: (query, limit) => ipcRenderer.invoke('modstore:search-modpacks', query, limit),
  storeSearchDatapacks: (query, limit) => ipcRenderer.invoke('modstore:search-datapacks', query, limit),
  storeSearchPlugins: (query, limit) => ipcRenderer.invoke('modstore:search-plugins', query, limit),
  storeInstallDatapack: (req) => ipcRenderer.invoke('modstore:install-datapack', req),
  storeInstallPlugin: (req) => ipcRenderer.invoke('modstore:install-plugin', req),
  storeSearchServerMods: (query, limit) => ipcRenderer.invoke('modstore:search-server-mods', query, limit),
  storeInstallServerMod: (req) => ipcRenderer.invoke('modstore:install-server-mod', req),

  offProgress: () => ipcRenderer.removeAllListeners('mc:install-progress'),
  onInstallProgress: (cb) => sub('mc:install-progress', cb),
  onLog: (cb) => sub('mc:log', cb),
  onGameExit: (cb) => sub('mc:game-exit', cb),
  onGameReady: (cb) => sub('mc:game-ready', cb)
});
