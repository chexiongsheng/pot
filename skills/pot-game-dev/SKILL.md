---
name: pot-game-dev
description: 用 pot（Unity + Puerts + cordis）开发游戏时使用，无需 clone pot 仓库：通过 npm 包 pot-dev 与从 GitHub Releases 下载的 Runner 交互，编写独立游戏包（manifest.json、src/plugins/*.tsx|ts、src/lib 或 src/parts 共享代码、data/*.json），借助 Runner 热重载与 pot-dev CLI/MCP 打开游戏、查日志、截图、注入输入、读写 state、运行无画面测试、类型检查、网页发布（pot-dev web）与 .potg 打包。也用于高层写法：defineGame + TSX 场景树、积木（defineBlock）、预制件（definePrefab）、套件（@pot/kit/*）、规则、流程与界面标签。涉及 pot、pot-dev、Runner、开发游戏、做个 3D/2D 小游戏、defineGame、TSX、ctx.scene/ctx.state、pot-dev dev/open/check/blocks/test/web/pack 时触发。
---

# pot 游戏开发

pot 的游戏包是一个独立目录：`manifest.json` + `src/plugins/*.tsx|ts`（每个文件一个热重载单元）+ `src/lib/**` 或 `src/parts/**`（共享代码）+ `data/*.json`。Runner 直接读取源码（内置 TS/TSX 转译，报错行号就是源码行号），自己监听文件变化，在 1 秒内热替换受影响的单元并保留 state；新代码出错会自动回滚到旧版本。Dev Server 只是 AI（CLI / MCP）与 Runner 之间的通道，不参与加载游戏。

## 环境准备（无需 clone pot 仓库）

开始开发前，先确认本机已准备好 `pot-dev` 工具与当前平台的最新版 Runner：

### 1. 安装 `pot-dev` npm 包

```bash
npm install -g pot-dev
# 或不全局安装，直接用：npx pot-dev <命令>
```

安装后即可使用 `pot-dev`（同时提供简短别名 `pot`）。`pot-dev` 内置 Dev Server、MCP Server、类型检查与 `.pot/tsconfig.base.json` 生成、无画面测试、积木查询、套件类型与资源，以及 `.potg` 和静态网页（`pot-dev web`）打包，开发游戏无需 clone pot 仓库。

### 2. 下载当前平台对应的最新版本 Runner

从 pot 仓库 Releases 页面获取最新版 Runner：

- Releases 页面：`https://github.com/chexiongsheng/pot/releases`
- 最新版本 API：`https://api.github.com/repos/chexiongsheng/pot/releases/latest`

先检查本地是否已有 Runner 以及是否为最新版本；如未下载或版本过期，按当前操作系统下载对应压缩包并解压到工作目录外或固定目录（如 `~/.pot/runner/` 或 `./.pot-runner/`）：

- **Windows（x64）**：下载 `PotRunner-<版本>-win64.zip`，解压后主程序为 `PotRunner.exe`。
- **macOS（Universal）**：下载 `PotRunner-<版本>-macos.zip`，解压后为 `PotRunner.app`（可执行文件位于 `PotRunner.app/Contents/MacOS/PotRunner`；若首次运行被系统隔离拦截，先执行 `xattr -dr com.apple.quarantine PotRunner.app`）。

下载示例（有 `gh` CLI 时可直接执行，否则用 `curl` / PowerShell `Invoke-WebRequest` 从上述 API 查 `browser_download_url` 后下载）：

```bash
# Windows (PowerShell / bash with gh)
gh release download --repo chexiongsheng/pot --pattern "PotRunner-*-win64.zip" -D .pot-runner
# macOS
gh release download --repo chexiongsheng/pot --pattern "PotRunner-*-macos.zip" -D .pot-runner
```

### 3. 创建游戏目录

在任意工作目录下新建游戏目录，照 `templates/game/`（高层写法，推荐）或 `templates/game-lowlevel/`（低层写法）建立 `manifest.json`、`tsconfig.json`、`src/plugins/`、`data/`、`tests/`。

独立游戏的 `tsconfig.json` 只需：

```json
{
  "extends": "./.pot/tsconfig.base.json",
  "include": ["src", ".pot/*.d.ts"]
}
```

首次运行 `pot-dev check <游戏目录>` 或 `pot-dev types <游戏目录>` 时，会自动生成 `.pot/tsconfig.base.json`（把 `@pot/core` 与 `@pot/kit/*` 映射到 `pot-dev` 内置路径）以及 `.pot/types.d.ts`。`.pot/` 目录无需入库。

## 高层写法（新游戏优先用）

新游戏写成一个 `src/plugins/game.tsx`，默认导出 `defineGame({ kits, vars, controls, blocks, flow, load, scene, ui })`：场景是 TSX 树，逐帧逻辑写在积木里，界面是界面标签树，流程管标题、进行中、暂停、结算。玩法与风格按需引入套件（`@pot/kit/topdown` 俯视角、`@pot/kit/fps` 第一人称与枪械、`@pot/kit/realistic` 写实环境、材质与第一人称枪模、`@pot/kit/harbor` 港口地图、`@pot/kit/mech` 机甲敌人），耗时的预载写在 `load` 里。模板见 `templates/game/`，细节见 `references/world.md`。游戏变大时把组件、积木、界面拆进 `src/parts/*.tsx`，只导出定义，由 `game.tsx` 组装。一个游戏有多个场景、多套界面或键位（关卡、大厅、对局）时，写成带 `scene`/`ui`/`controls`/子状态的流程状态，见 `references/world.md` 的“状态自带场景”。

五条规矩：

1. 属性是初值，不是受控值。`<Player at={[0, 0.5, 0]} />` 不会每帧把玩家拉回原点。
2. 世界不走“每帧渲染再对比”。逐帧逻辑写在积木的 `step` 里，`scene` 不读运行状态，只按 `s.state`（流程状态）决定放什么。
3. 没有 `useState`、`useEffect` 之类的 hooks。`scene`、`ui` 和函数组件是纯函数；运行状态只放 `vars` 和积木状态，界面本地状态放 `ui.local`。
4. 能换成 C# 实现的只有 `defineBlock` 定义的积木，大写的函数组件永远是 TS。
5. 积木名、预制件名、事件名用驼峰标识符，不用点号和连字符。

界面回调的规矩：`onPress`、`onChange`、`onSubmit` 只改 `ui.local` 或调 `ui.emit(事件, payload)`，不直接改 `w.vars`。要改 World 就发事件，由 `<rule on="事件">` 或 `flow` 的 `on` 接住；这样界面操作能被 `pot-dev test` 和录制回放。按钮写 `emit` 即可，不必写 `onPress`。

查询与验证顺序：

1. `pot-dev blocks --dir <游戏目录> [关键字]`：先查系统和游戏已有的积木、预制件、界面标签与可用套件，不要凭记忆猜字段。
2. 写代码。新变量先写进 `vars`。
3. `pot-dev check <游戏目录>`：生成 `.pot/tsconfig.base.json` 和 `.pot/types.d.ts` + 无画面求值（逐个流程状态都会求值）+ tsc 类型检查。
4. `pot-dev test <游戏目录>`：跑 `tests/*.json` 输入脚本（`--update` 写回哈希）。改玩法时同步更新脚本。
5. Runner 实测：`pot-dev open <游戏目录>`、`pot-dev query world`、`pot-dev input text <文字>`、`pot-dev screenshot`。官方积木的 C# 实现与 TS 是否一致、哪个快：`pot-dev block verify <积木> --test tests/x.json`。

下面“必须遵守的规则”是低层写法（`export function apply(ctx)`）的规矩；高层写法由 `defineGame` 代办了其中大部分（持久数据就是 `vars` 和积木状态），第 10、11 条仍然适用。

## 必须遵守的规则（低层写法）

1. 持久数据只放 `ctx.state.define(key, { version, init, migrate })` 返回的活对象里，直接修改它。闭包和模块顶层只放能随时重建的东西。
2. state 只放可序列化数据（JSON 值 + TypedArray）。不放 Entity、函数、类实例、Promise；场景对象存位置等描述，重建时据此恢复。init 必须返回对象或数组，标量包一层 `{ value: 0 }`。
3. 所有副作用通过 ctx 注册：`ctx.on('update', ...)`、`ctx.timeout`/`ctx.interval`、`ctx.scene.spawn`、`ctx.effect`。不要用全局 `setTimeout`/`setInterval`，不要往 `globalThis` 挂东西。
4. 模块顶层不能有副作用，只写 import、导出、常量和纯函数。
5. 导出格式固定：`export const name = '<与文件名相同>'` + `export function apply(ctx, config) {}`。name 与文件名不一致会报错。
6. 单元之间不 import 值，只 `import type`。子单元用 `ctx.use('enemy', config)` 挂载；跨单元读数据用 `ctx.state.get('player')`。多个单元要共用的函数、常量放 `src/lib/`，用相对路径 import；改了它会热重载所有用到它的单元。
7. 结构变化时把 state 的 `version` 加 1 并写 `migrate`，否则会被重新初始化（有 warning 日志）。
8. 场景是 state 的投影：apply 里根据 state 重建场景，update 里把变化写回 state。
9. 不要持有入口 fiber、旧 ctx 或模块对象的长期引用（会导致旧版本无法回收，`leaks` 会报出来）。
10. 数据驱动的数值放 `data/*.json`，用 `ctx.data.load('x.json')` 读取；改数据会自动重载读取过它的单元。
11. 只能 import 相对路径、`@pot/core` 和 `@pot/kit/*`。不能用第三方 npm 包、Node API；外观只能通过 Game API 或 GLSL 着色器表达，游戏不能新增 Unity 着色器或 C#。

## 开发闭环

```bash
# 1. 启动 Dev Server（后台运行，默认端口 7788，不需要游戏路径）
pot-dev dev

# 2. 启动已下载的 Runner（自动连上 ws://127.0.0.1:7788/runner）
#    Windows: .pot-runner/PotRunner.exe
#    macOS:   .pot-runner/PotRunner.app/Contents/MacOS/PotRunner

# 3. 确认连接后，让 Runner 打开游戏目录（绝对路径或相对 Dev Server 的 --root）
pot-dev status
pot-dev open <游戏目录>
```

人也可以不开 Dev Server，直接把游戏目录传给 Runner（如 `PotRunner.exe <游戏目录>`）试玩，改源码同样自动热重载。

改完文件后不需要手动触发重载，按下面顺序确认结果：

1. `pot-dev check <游戏目录>`：试打包 + 无画面求值 + tsc 类型检查，Runner 运行前发现类型错误和缺失的单元。
2. `pot-dev status`：看 `game`（当前游戏和状态）与 `lastReload`（ok、phase、rolledBack、error、paths、mounted、leaks）。
3. `pot-dev logs --since <sn>`：增量读日志，报错栈第一行是 `src/...ts:行:列`。
4. 需要时验证行为：`pot-dev input axis move 1 0 30`、`pot-dev time step 10`（暂停并推进 10 个固定步，每步 `fixedStep` 秒、与 Runner 帧率无关，推进完才返回，结果可复现）、`pot-dev state get player`、`pot-dev query objects player`、`pot-dev eval "<js>"`、`pot-dev screenshot out.png`。
5. 需要“新开一局”时 `pot-dev restart --reset`；只想冷重启保留 state 用 `pot-dev restart`。切换游戏用 `pot-dev open <游戏目录>`。
6. 卡顿、帧率低：先 `pot-dev perf 3` 看 JS tick 占比，JS 占比高再 `pot-dev profile 3 --focus <函数或文件>`（Runner 需以 `-potJsDebug=9229` 启动），流程见 `references/unity-side.md` 的“性能排查”。

启动时就失败的单元（如语法错误）修好后保存即可自动挂载，不需要重启。

MCP 方式：`pot-dev mcp --port 7788` 提供同名工具（`pot_status`、`pot_open`、`pot_check`、`pot_logs`、`pot_state`、`pot_input`、`pot_screenshot`、`pot_perf`、`pot_profile` 等）。

## 打包与网页发布（不经 Unity）

- **打包 `.potg`**：`pot-dev pack <游戏目录> [输出.potg]`，把游戏打包为单文件 `.potg`，任何人用 Runner 即可打开试玩。
- **网页发布**：`pot-dev web <游戏目录> [输出目录]` 先做发布构建，再产出静态站点（`index.html`、`pot-web.js`、`game.js`，缺省在 `<游戏目录>/.pot/web`），任何静态服务器托管即可在浏览器里玩。渲染由 WebGL2 自己实现，`host.platform` 为 `'web'`，`ctx.gfx.backend` 为 `'webgl2'`。只跑发布包，不热重载，开发期仍用 Runner。
  - 游戏代码里 `window`、`document`、`fetch`、`localStorage` 等宿主全局对象一律为 `undefined`（屏蔽层），`pot-dev check` 会对自由引用报警告；缓存与 state 存档由宿主走 `localStorage`。
  - Web 宿主没实现的 `Engine` 方法第一次调用时告警一次并返回中性值，不会崩；看浏览器控制台的“Web 宿主不支持 X”。
  - 原生积木（C#）在网页上不可用，自动回退到 TS 实现。
  - 与 Unity 版的已知差异见 `references/pitfalls.md` 的“Web 原生宿主”。

## 详细参考（按需读取）

- `references/world.md`：高层写法：defineGame、积木与预制件、套件、写实环境、加载进度、规则、World、流程、界面标签、原生积木（C#）与 verify、测试脚本格式。
- `references/api.md`：低层 Game API（scene、state、data、cache、input、timer、clock）的语义。
- `references/hot-reload.md`：热重载流程、失败结果怎么读、冷重启与泄漏检查。
- `references/pitfalls.md`：坑点库。遇到新坑按“现象、原因、做法、来源”追加。
- `references/unity-side.md`：Runner 获取与运行、Unity 包、发布构建、C# 侧注意事项与性能排查（pot-dev perf、pot-dev profile）。
- `templates/game/`：新游戏模板（高层写法，含 `tests/smoke.json` 和 `AGENTS.md`）。
- `templates/game-lowlevel/`、`templates/plugin.ts`：低层写法的游戏包与单元模板。
