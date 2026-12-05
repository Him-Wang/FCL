## v1.4.16 — 修复 1.4.15 打不开的问题

1.4.15 的 app.asar 头部写错，Electron 解析失败后显示默认的 "To run a local app..." 界面。本版用 1.4.8 原版 asar 为底座、按正确 pickle 格式重建，并通过官方 asar 工具校验（list / extractFile 均正常）。

### 两个版本，按需选择
- **FCL-1.4.16-x64.exe**（绿色便携版）：单个 exe，双击即用，数据目录在 exe 旁边的 `FCL\`
- **FCL-Setup-1.4.16.exe**（安装版）：安装到当前用户目录，带开始菜单/桌面快捷方式和卸载器，卸载时保留游戏数据

### 同时修复
- 补全 16 个缺失的 IPC 通道（隧道/服务器浏览/世界/截图/数据包/插件/皮肤库）
- 隧道解析 serveo 打在 stderr 的转发地址；ssh 不可用时不再崩主进程
- FRP 改用官方 zip + SHA-256 校验 + TOML 配置
- Modrinth 整合包安装改用 /v2/project 正确端点，失败不再假报成功
- 修掉实例模块 mock、`..` 路径穿越、服务器列表永远为空、退出时 ssh/frpc/easytier 残留等问题
- 退出时清理隧道/FRP/P2P 子进程

安装包与便携版均未签名，SmartScreen 提示时选择"仍要运行"。SHA-256 见资产说明。
