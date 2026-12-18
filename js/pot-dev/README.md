# pot-dev

面向 [pot](https://github.com/chexiongsheng/pot) 游戏开发的独立 CLI 与 MCP 工具包，无需 clone pot 仓库即可配合预编译 Runner 完成游戏项目初始化、开发、调试、测试与网页构建。

## 安装

```bash
npm install -g pot-dev
# 或直接使用
npx pot-dev help
```

需要 Node.js >= 20。

## 常用命令

```bash
# 新建游戏项目（未传 --id / --name 时进入交互模式询问；按当前 pot-dev 版本自动下载对应 kits 与 Runner API .d.ts 并配置 TypeScript 类型声明）
pot-dev init my-game --id pot.my-game --name "My Game"
pot-dev kits update my-game              # 按当前 pot-dev 版本从 GitHub Releases 更新项目 .pot/kits
pot-dev types update my-game             # 按当前 pot-dev 版本从 GitHub Releases 更新项目 .pot/types（Runner API .d.ts）

pot-dev run [游戏目录|.potg|URL]         # 首次自动按版本下载 Runner 到公共缓存（~/.pot/runners/<版本>/），自动拉起 Dev Server 并运行游戏（run stop 关闭，run status 查看）
pot-dev dev --daemon                     # 单独在后台启动 Dev Server 并立即返回（默认 ws://127.0.0.1:7788/runner；dev stop 关闭，dev status 查看）
pot-dev open <游戏目录|.potg|URL>         # 让已连接的 Runner 打开游戏
pot-dev status                           # 查看 Runner 连接状态与最近一次热重载结果
pot-dev logs [--follow] [--level error]  # 查看 Runner 与 Dev Server 日志
pot-dev blocks [--dir 游戏目录] [--kit fps,realistic] [--name 名1,名2]  # 列出积木、预制件、界面标签与默认参数
pot-dev check <游戏目录>                  # 试打包 + 无画面求值 + 生成类型 + tsc 类型检查
pot-dev test [游戏目录] [脚本或关键字] [--verbose] [--update]  # 无画面运行 tests/*.json（支持单测过滤与终态诊断）
pot-dev web <游戏目录> [输出目录]          # 构建可静态托管的网页版本（不经 Unity）
pot-dev pack <游戏目录> [输出.potg]        # 打包为 .potg 游戏包
pot-dev release [游戏目录] [--platform win64|macos|android|webgl|ios] [--unity <路径>] [--out <目录>]
                                         # 多平台独立出包（自动按版本缓存同 tag pot 仓库到 ~/.pot/repos/<版本>/，准备依赖并调用 Unity 打包；release prepare|status|path）
pot-dev screenshot [out.png] [宽度]       # 截取 Runner 当前画面
pot-dev perf [秒=3]                      # 采集帧率与 JS tick 耗时概况
pot-dev profile [秒=3] [--focus 名字]     # 连接 Runner 的 V8 inspector 采 JS CPU profile
pot-dev mcp [--port 7788]                # 以 stdio MCP 方式暴露调试工具
```

完整命令清单请运行 `pot-dev help`，单项用法请运行 `pot-dev <子命令> --help`。
