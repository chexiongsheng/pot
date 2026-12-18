# 写这个游戏之前

本游戏使用 pot 高层 DSL（`defineGame` + TSX）。完整指南与速查见 Skill `pot-game-dev`（`SKILL.md`）。

## 选型顺序与核心规矩

1. **优先纯 DSL**：用 `defineGame`、系统积木（`shape`/`spin`/`trigger`/`lifetime`/`projectile`/`light`/`body`）、`<stage>`、`<rule>`、`flow` 和界面标签能实现的，直接用 DSL 完成。
2. **其次用现成套件**：DSL 不够时先跑 `pot-dev blocks --dir .` 查看官方套件（`topdown`、`fps`、`realistic`、`harbor`、`mech`），按需 `import x from '@pot/kit/<名字>'` 并写进 `defineGame({ kits: [x] })`。
3. **最后才自定义扩展**：现成套件仍满足不了时，再用 `defineBlock`、`definePrefab`、`defineKit` 构造新积木、预制件或套件（定制渲染/着色器/音频写在积木的 `view` 钩子或 `load` 里）。
4. **属性是初值，不是受控值**：`scene(s)` 只在启动、非暂停状态切换、热重载或打补丁时执行，不是每帧运行；逐帧模拟逻辑写在积木的 `step` 里。
5. **没有 React hooks**：`scene`、`ui` 和函数组件是纯函数；运行状态只放 `vars` 和积木 `state`，纯界面本地状态放 `ui.local`。界面回调只改 `ui.local` 或调 `ui.emit`，不直接改 `w.vars`。
6. **标识符规范**：积木名、预制件名、事件名用驼峰标识符，不用点号和连字符。

## 常用命令（`pot-dev`）

```bash
pot-dev blocks --dir . [关键字]    # 查系统、套件与游戏自写的积木、预制件、界面标签
pot-dev check .                   # 自动维护 .pot/tsconfig.base.json 与 .pot/types.d.ts，做求值与 tsc 检查
pot-dev test . [--update]         # 跑 tests/*.json，--update 写回 World 哈希
pot-dev run .                     # 自动下载/复用同版本 Runner 与后台 Dev Server 并运行游戏
pot-dev dev --daemon              # 单独在后台启动 Dev Server（dev stop 关闭，严禁前台阻塞）
pot-dev web .                     # 构建静态网页版（不经 Unity）
pot-dev pack .                    # 打包为 .potg
pot-dev release . --platform win64 # 多平台独立出包（自动缓存同版本 pot 仓库并调用本机 Unity 打包）
```

`.pot/` 是自动生成的目录（含 `.pot/kits/`、`.pot/tsconfig.base.json`、`.pot/types.d.ts`），无需入库。新增变量先写进 `vars` 再跑 `pot-dev check .`。
