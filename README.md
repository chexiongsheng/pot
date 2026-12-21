# pot

面向 AI 的 Unity 游戏开发框架，基于 Puerts。

名字取自普洱（Puerts 名字的来源）的茶壶：Runner 是壶，游戏包是茶。用 JS/TS 代码和 JSON 配置写成的游戏包，由 Runner 直接加载源码（内置 TS/TSX 转译）、监听变化并热重载；AI 通过 `pot-dev`（CLI / MCP）与 Runner 交互，查看日志、截图、注入输入与运行自动化测试，形成完整的开发闭环。开发游戏无需 clone 本仓库。

## 使用方法

### 1. 安装 `pot-game-dev` Skill

将下面的 Prompt 发给你的 AI Agent（如 Claude Code、Cursor、Codex、With 等）：

```text
请前往 https://github.com/chexiongsheng/pot/releases 查找最新版本的 Release（不要匿名请求 api.github.com 以免触发限流，可通过 https://github.com/chexiongsheng/pot/releases/latest 的重定向解析最新 tag；Windows 下优先用 curl.exe 与系统自带 tar -xf 下载解压），下载其中的 pot-game-dev-*-skill.zip（pot-game-dev skill 压缩包），解压并安装到你当前环境的 skills 目录中；安装完成后告诉我已安装的 skill 路径和版本。
```

### 2. 开发游戏（Prompt 示例）

安装完 `pot-game-dev` Skill 后，直接向 Agent 描述你想做的 pot 游戏即可（Skill 会自动指引 Agent 安装/同步对应版本的 `pot-dev`，并通过 `pot-dev run` 自动下载并缓存同版本 Runner 到公共目录）：

```text
请用 pot 游戏开发框架，在当前目录新建一个名为 coin-dash 的俯视角 3D 收集金币小游戏：包含标题界面、进行中、暂停、结算流程，玩家用方向键/WASD 移动收集场景中的金币并记录最高分；开发完成后做好检查和测试，并实测截图给我看。
```

```text
请用 pot 游戏开发框架开发一个第一人称 3D 写实打靶训练小游戏，使用 fps 和 realistic 套件，包含倒计时计分、换弹与命中反馈；开发完成后做好验证，并顺便导出一个可直接托管的网页版。
```

## 文档

- [001 Game Runner 总体设计](docs/001-game-runner-design.md)
- [002 热重载设计（基于 cordis）](docs/002-hot-reload-design.md)
- [003 自动发布打包](docs/003-release.md)
- [004 高层游戏编写方式（积木）设计](docs/004-high-level-api-design.md)
- [005 高层 DSL 指南](docs/005-dsl-guide.md)
- [006 Unity 宿主与 WebView 性能对比与优化](docs/006-unity-vs-webview-perf.md)
- [007 仓库构建、CLI 命令、插件与 CI 发布汇总](docs/007-build-cli-and-ci.md)
- [008 语义化建模套件、脚本化资产预构建与诊断增强设计](docs/008-authoring-and-diagnostics.md)
- [009 Web 原生宿主 Worker 化与纯 TS WebGPU 后端设计](docs/009-web-worker-and-webgpu.md)
- [pot-game-dev Skill](skills/pot-game-dev/SKILL.md)

## 状态

Win64 / macOS Runner 与发布构建、Web 原生宿主（`pot-dev web`）、Unity WebGL 与 Android APK 构建已跑通；运行时着色器（`ctx.gfx`）支持 D3D11、Metal 与 WebGL2（GLES3）。实现情况见 001 第 16 节、002 第 16 节。
