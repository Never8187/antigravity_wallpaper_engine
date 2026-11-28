# Wallpaper Engine for Antigravity

将本机 Steam Wallpaper Engine 动态壁纸与 iOS 风格液态玻璃主题引入 Google Antigravity，采用 **Sidecar 辅助栏控制台 + 主界面 CDP 无侵入双模架构**，**对 Agent 零 Token 开销**，并与 `obsidian-prism` 等既有扩展零修改共存。

## 核心特性

- **全壁纸类型原生兼容**：
  - **WebWallGL 实时场景 (`scene`)**：实时硬件加速粒子 / Puppet 骨骼 / SceneScript / 鼠标视差交互 / 音频频谱律动；
  - **严格沙箱网页壁纸 (`web`)**：`sandbox="allow-scripts"` 安全隔离 + WE 用户属性桥接 + 焦点防护围栏；
  - **视频壁纸 (`video`) & `ffmpeg` 帧率上限转码**：按需转码缓存与流式断点续传 (`Range`)；
  - **图片 & 多图幻灯片 (`image`)**：支持自定义上传（JPG / PNG / WebP / MP4）与 **Bing 每日一图 / URL 导入**。
- **5 级平滑降级链**：WebWallGL 实时渲染 / 沙箱网页 -> 内嵌动画 MP4 -> GPU 首帧缓存 / 自定义画面 -> 预览图 -> 纯色主题兜底，杜绝切屏黑屏闪烁。
- **混合双模与 `obsidian-prism` 零改动共存**：
  - 官方 Sidecar Web UI（挂载在 Antigravity 辅助栏 `AUX_PANE` 与侧边栏 `SIDEBAR`），负责壁纸库筛选、属性配置与预设管理；
  - 主界面 CDP 注入运行时负责在聊天窗口底层渲染全尺寸壁纸，并接管纯聊天背景与可独立开关的 iOS 液态玻璃主题；
  - 完整保留 `obsidian-prism` 的 512K 上下文瓶、Effort 滑块、思维链翻译、大纲导览、代码折叠与像素小人等全部功能，且一字不改其目录内文件。
- **智能节电与 Browser-Hole 自动避让**：窗口最小化/隐藏、失去焦点，或打开 Antigravity 内置浏览器打洞 (`data-has-browser-hole`) 时自动休眠并退让；关闭插件即 100% 还原原貌，无任何 DOM/样式残留。
- **零 Agent Token 开销**：无 `mcp_config.json`、无 `skills/`、无 `rules/`、无 `hooks.json`，不消耗系统提示词上下文。

## 安装与部署

### 环境要求

- Google Antigravity（Windows 主力适配；若需主界面实时透传动态壁纸，请保持 Antigravity 开启标准调试端口 `%APPDATA%\Antigravity\DevToolsActivePort`）
- Node.js `>= 22.0.0`
- 本机安装 Steam Wallpaper Engine（自动通过 Windows 注册表与 `libraryfolders.vdf` 发现工作坊与自带项目）
- 可选：`ffmpeg`（添加到 `PATH` 后可解锁视频 FPS 上限转码和视频上传首帧抽帧）

### 一键部署到本机 Antigravity

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-to-antigravity.ps1
```

卸载清理：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-to-antigravity.ps1 -Uninstall
```

### 运行测试与校验

```powershell
npm.cmd test
agy plugin validate --strict .
```

## 目录结构

- `plugin.json` / `package.json`：零 Token Antigravity 插件清单与依赖 (`webwallgl`)
- `sidecars/daemon/main.mjs`：Sidecar HTTP 与 CDP 守护进程入口
- `sidecars/daemon/core/`：`paths.mjs`、`web-server-shim.mjs`、`host-bridge.mjs`
- `sidecars/daemon/cdp/`：`injector.mjs`（CDP 窗口附着、安全本地 RPC 与无残留销毁）
- `sidecars/daemon/client/`：`we-glass.css.js`（液态玻璃样式）、`we-runtime.js`（主界面渲染运行时）
- `sidecars/daemon/ui/`：`picker.html` / `picker.js`（官方 AUX_PANE / SIDEBAR 壁纸库控制台）
- `sidecars/daemon/vendor/dsh-we/`：精简裁剪的上游 MIT 开源后端引擎（含 `webwallgl` 驱动、Media Bridge、扫描与媒体服务）
- `tests/`：核心服务路由安全、上传生命周期、CDP 发现及玻璃样式/运行时的自动化测试

## 开源致谢

本项目基于并移植自 MIT 开源项目 [elysia395/dsh-wallpaper-engine](https://github.com/elysia395/dsh-wallpaper-engine) 及其 WebGL 渲染引擎 [`webwallgl`](https://www.npmjs.com/package/webwallgl)。详见 [LICENSE](./LICENSE) 与 [NOTICE.md](./NOTICE.md)。
