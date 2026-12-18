---
name: pot-game-dev
description: 用 pot（Unity + Puerts）高层 DSL（defineGame + TSX）开发独立游戏时使用，无需 clone pot 仓库：通过 npm 包 pot-dev（init/run/dev/open/check/blocks/test/web/pack/release/mcp 等）自动按版本下载/缓存 Runner 与出包仓库并完成热重载调试、无画面测试、.potg 打包、静态网页发布与多平台独立出包，按“优先纯 DSL → 其次复用官方套件 @pot/kit/* → 最后自写积木/预制件/套件”的顺序开发游戏。涉及 pot、pot-dev、Runner、开发游戏、做个 3D/2D 小游戏、defineGame、TSX、defineBlock、definePrefab、defineKit、pot-dev init/run/dev/open/check/blocks/test/web/pack/release 时触发。
---

# pot 游戏开发（高层 DSL 完整指南）

pot 的游戏包是一个独立的 TypeScript 目录：`manifest.json` + `tsconfig.json` + `src/plugins/game.tsx`（入口单元，游戏变大时可把积木、组件、界面拆进 `src/parts/*.tsx` 或 `src/lib/*.ts` 由入口组装）+ `data/*.json` + `tests/*.json`。Runner 内置 TS/TSX 转译，直接加载源码并监听文件变化，1 秒内热重载并保留运行变量；新代码出错时自动回滚。Dev Server 只是 AI（CLI / MCP）与 Runner 之间的调试通道。

---

## 一、选型原则（三层递进，只用高层写法）

开发 pot 游戏**一律使用高层写法（`defineGame` + TSX）**，并严格按下面三层顺序决策，避免过度设计：

1. **第一层：优先纯 DSL**
   能直接用 `defineGame` + TSX 场景树（`<stage>`、`<entity>`、`<rule>`）、7 块系统积木（`shape`、`spin`、`trigger`、`lifetime`、`projectile`、`light`、`body`）、流程状态机（`flow`）、按键映射（`controls`）与界面标签（`ui`）完成的需求，**只用 DSL 实现**。
2. **第二层：其次复用现成套件（`@pot/kit/*`）**
   纯 DSL 系统积木满足不了需求时，先运行 `pot-dev blocks --dir <游戏目录>` 查阅已下载的官方套件（`topdown`、`fps`、`realistic`、`harbor`、`mech`），优先引入并组合现成套件（需小幅魔改时用 `pot-dev eject --kit <名字>` 复制到 `src/kits/<名字>/`）。
3. **第三层：最后才自造积木、预制件或套件**
   现有套件仍无法满足时，才用 `defineBlock`、`definePrefab`、`defineKit` 构造新的积木、预制件或套件；需要自定义 3D 网格、材质、GLSL 运行时着色器、后处理或音频时，在积木的 `view` 钩子或 `defineGame.load` 中调用底层 `ctx` API（详见 `references/api.md`）。

**不可违反的底线**：
- 只能 `import` 相对路径、`@pot/core` 和 `@pot/kit/*`；**不能使用第三方 npm 包或 Node API**；不能假设存在 Unity 专属着色器。
- **模拟层（`step`、`<rule>`、`enter`、`exit`）必须确定性**：不碰渲染/音频/DOM，不用 `Math.random` 或 `Date`（随机数用 `w.rand()`，三角函数用 `dmath.sin`/`dmath.cos`）。
- **界面回调（`onPress`、`onChange`、`onSubmit`）只改 `ui.local` 或发 `ui.emit(事件, payload)`**，绝不直接改 `w.vars`；由 `<rule>` 或 `flow.on` 接住事件修改世界，保证可测试、可回放。
- **没有 React hooks**：`scene`、`ui` 和函数组件都是纯函数；运行状态放 `vars` 与积木 `state`，纯界面本地状态放 `ui.local`。
- **标识符规范**：积木名、预制件名、事件名均用小写字母开头的驼峰标识符（如 `moveTank`、`bigCoin`、`allCoins`），不用点号或连字符。

---

## 二、环境准备与初始化项目（无需 clone pot 仓库）

> **锁定版本**：`0.1.0`（本 Skill 与 `pot-dev`、Runner、kits、Runner API `.d.ts` 版本严格同步，切勿混用其它版本）。

### 1. 安装并同步 `pot-dev` npm 包（锁定版本 `0.1.0`）

先运行 `pot-dev --version` 检查是否已安装及当前版本号（不要花时间在磁盘各目录搜源码）：
- **未安装**：安装 `pot-dev@0.1.0`；
- **已安装但版本低于 `0.1.0`**：升级到 `pot-dev@0.1.0`；
- **已安装但版本高于 `0.1.0`**：降级到 `pot-dev@0.1.0`；
- 只有版本恰好等于 `0.1.0` 时才无需重装。

```powershell
# Windows (PowerShell)：检查并同步到锁定版本 0.1.0（未装安装、低则升级、高则降级）
$cur = (pot-dev --version 2>$null | Out-String).Trim()
if ($cur -ne '0.1.0') { npm install -g pot-dev@0.1.0 }
pot-dev --version
```

```bash
# macOS / Linux (bash/zsh)：检查并同步到锁定版本 0.1.0（未装安装、低则升级、高则降级）
if [ "$(pot-dev --version 2>/dev/null)" != "0.1.0" ]; then
  npm install -g pot-dev@0.1.0
fi
pot-dev --version
# 若不全局安装，也必须锁定版本调用：npx pot-dev@0.1.0 <命令>
```

安装后可使用 `pot-dev`（别名 `pot`），要求 Node.js >= 20。

### 2. Runner 自动管理（由 `pot-dev run` 接管，无需手动下载）

**说明**：`pot-dev check` 与 `pot-dev test` 是无画面检查，只能验证编译与模拟逻辑，**无法发现 3D 摆放错位、朝向翻转、光照/氛围缺失、UI 遮挡或准星偏差**。因此开发有画面的游戏时，**应在开发完成后运行 `pot-dev run <游戏目录>` 实机打开并用 `pot-dev screenshot` 截图验收画面**（仅在无图形环境或用户明确跳过 Runner 时例外）。

`pot-dev run` 已内置对应版本（`v0.1.0`，来自 `https://github.com/chexiongsheng/pot/releases/tag/v0.1.0`）Runner 的下载、跨平台解压与公共缓存管理：
- **首次运行自动下载**：按当前 `pot-dev` 版本号直连下载 Windows（x64）或 macOS（Universal，自动解除 quarantine 隔离）预编译包，不调用匿名 `api.github.com`，免限流；
- **公共缓存跨游戏共享**：缓存到 `~/.pot/runners/0.1.0/`（可用环境变量 `POT_RUNNER_CACHE` 覆盖），所有游戏共用，后续启动直接复用、无需重复下载，**不要再手动下载或维护项目内 `.pot-runner/` 目录**；
- **常用管理命令**：
  - `pot-dev run install`：仅预下载 Runner 到公共缓存（不弹窗）；
  - `pot-dev run status` / `pot-dev run path`：查看公共缓存与运行状态；
  - `pot-dev run <游戏目录>`：自动拉起/复用后台 Dev Server 并以非阻塞方式启动 Runner、等待连接与冷启动就绪后立即返回 JSON（若已有 Runner 在线则直接复用并切换游戏）；
  - `pot-dev run stop`：关闭由 `pot-dev run` 启动的 Runner 进程。

### 3. 检查与创建游戏目录（核心流程）

开发前，**先检查目标目录（默认当前目录）是否存在 `manifest.json`**：
- 若**已有 `manifest.json`**：直接在该项目上继续开发（若缺少 `.pot/kits` 或 `.pot/types`，或切换过 `pot-dev` 版本，可分别执行 `pot-dev kits update <目录>` 与 `pot-dev types update <目录>` 拉取与当前 `pot-dev` 版本 `v0.1.0` 匹配的套件与 Runner API 类型声明）。
- 若**没有 `manifest.json`**：必须调用 `pot-dev init` 命令创建新项目。**先根据用户的游戏描述自动拟定项目信息并向用户确认**（至少包含 `id`、`name` 及目标目录，以及需要修改时的 `version`），用户确认后执行：

```bash
pot-dev init <目录> --id <游戏ID> --name "<游戏名称>"
# 可选覆盖默认值：--version 0.1.0 --api-version 0.1 --plugin game
# 若在交互式终端且未传 --id / --name，命令会自动进入交互模式提示用户输入
```

`pot-dev init` 会自动生成合法、可直接编译且 IDE 类型可跳转的 TypeScript 项目：
- `manifest.json`、`tsconfig.json`、默认入口 `src/plugins/game.tsx`、`data/coins.json`、`.gitignore`
- 按当前 `pot-dev` 自身版本号（`v0.1.0`）从 GitHub Releases 下载对应版本的官方套件到 `.pot/kits/`、Runner API `.d.ts` 类型声明到 `.pot/types/`
- 生成 `.pot/tsconfig.base.json`（将 `@pot/core` 指向 `./types/index.d.ts`、`@pot/kit/*` 指向 `./kits/*`）与 `.pot/types.d.ts`

`.pot/` 为自动生成目录，无需入库。

---

## 三、开发、验证与发布闭环

> **默认验证与交付门禁（无需用户在提示词中指定命令）**：无论用户提示词是否提及具体 `pot-dev` 命令，凡是开发新游戏、完成重大改动或用户要求“检查 / 测试 / 验证”，都应默认依次完成 **第 3 步 `pot-dev check` → 第 4 步编写并运行 `pot-dev test` → 第 5 步 `pot-dev run` + `pot-dev screenshot` 实机截图验收**（仅在无图形桌面环境或用户明确跳过 Runner 时跳过第 5 步）。

### 1. 标准迭代顺序

1. **先用 `blocks` 速查，再立刻开写（严格控制上下文，避免过度调研）**：
   - 运行 `pot-dev blocks --dir <游戏目录> --kit <套件1,套件2>`（例如 `--kit fps,realistic`）或 `--name <名1,名2>` 一次性查看目标套件的 `props` 默认值与 `state` 字段，**不要凭记忆猜字段**。
   - **【上下文纪律】本 Skill 速查 + `pot-dev blocks --kit` 已足够直接写出初版 `game.tsx`。严禁在写第一版代码前通读 `.pot/types/*.d.ts`、整份 `.pot/kits/` 实现源码或与当前任务无关的套件（如 `harbor`/`mech`），也不要去翻 `node_modules/pot-dev/assets/dist/*.cjs` 等打包产物**；过早大面积读文件会迅速撑爆上下文触发压缩并导致重复阅读。先写初版代码，遇到 `pot-dev check` 报错或确有未涵盖的细节时，再按需用 `grep_search` 精确定位单个符号或只读对应单个文件。
2. **编写代码**：新增变量先写进 `vars`；复杂游戏把组件、积木、界面拆进 `src/parts/*.tsx` 由 `src/plugins/game.tsx` 组装。写 TS/JSON 文件一律使用 UTF-8 无 BOM（Windows 上**不要用 PowerShell `Set-Content` 写 JSON**，会带 BOM 导致 `pot-dev test` 报 JSON 解析错误）。
3. **静态与求值校验（必做）**：运行 `pot-dev check <游戏目录>`（试打包 + 宿主全局对象可移植警告 + 无画面逐流程状态求值 + 生成 `.pot/types.d.ts` + `tsc` 类型检查），确保零报错（含网页版导出需求时同时清零宿主全局对象告警）。
4. **无画面自动化测试（必做）**：在 `tests/*.json` 中编写覆盖核心玩法流程（如开局、核心交互/计分、暂停或结算状态转换）的行为测试脚本，并运行 `pot-dev test <游戏目录> [测试文件或关键字] [--verbose]` 全部通过（无脚本时会自动跑 300 步冒烟；支持直接传 `pot-dev test tests/aim.json` 跑单测；失败时自动输出终态 `flow`/`vars`，加 `--verbose` 输出完整 `vars`、实体列表与日志；改玩法后用 `--update` 写回哈希）。
5. **Runner 实机验证与截图验收（有图形桌面环境时默认执行）**：无论提示词是否提及 Runner 或截图，只要当前环境具备图形桌面，都应运行 `pot-dev run <游戏目录>` 实际打开并用 `pot-dev screenshot` 截图自查一次画面（确认天空/氛围、物体朝向与高度、武器与准星、UI 布局无穿帮，且 `pot-dev status` 中 `leaks` 为空）；若用户要求查看截图，将验收截图展示给用户：

> **【严禁前台阻塞】直接运行 `pot-dev run <游戏目录>` 即可自动在后台拉起 Dev Server 与 Runner 并在连接就绪后立即返回 JSON！**
> 如需单独启动 Dev Server，**必须用 `pot-dev dev --daemon`**，绝不要前台直接运行 `pot-dev dev`（会常驻卡死整个会话）或接管道截断输出（如 `pot-dev dev | Select-Object -First 3`，读完即杀进程导致断开）。

```bash
# 1. 一键运行（首次自动按版本下载 Runner 到公共缓存，自动拉起后台 Dev Server 并等待游戏加载就绪后返回）
pot-dev run <游戏目录>
# 2. 进局并截一张图肉眼验收画面（有倒计时玩法先 time step 2 暂停在局内再截，防后台跑完进 over）
pot-dev eval "ctx.world.emitUI('start')"
pot-dev time step 2
pot-dev screenshot .pot/preview.png 1280
# 3. 验收结束关闭 Runner 与后台 Dev Server
pot-dev run stop
pot-dev dev stop
```

改源码保存后 Runner 自动热重载，无需手动重载；记不清参数时直接跑 `pot-dev <子命令> --help`。常用调试命令：
- `pot-dev status` / `pot-dev dev status`：看 Runner 连接状态、当前游戏与 `lastReload`（`ok`、`phase`、`rolledBack`、`error`、`leaks`）
- `pot-dev logs --since <sn> [--level error]`：增量读日志，报错行号即源码行号
- `pot-dev input axis move 1 0 30` / `pot-dev input key fire tap`（按键必须带 `key`：`input key <动作名> down|up|tap`，不是 `input down`）/ `pot-dev input text "abc\n"` / `pot-dev input clear`
- `pot-dev time step 10`（暂停并精确推进 10 个固定步，结果可复现）/ `pause` / `resume` / `scale`（**注意：在 `pause` 或 `scale 0` 下调用 `emitUI`/`goto` 不会立刻生效，需紧跟 `pot-dev time step 1` 推进模拟步**）
- `pot-dev query world` / `pot-dev query tree` / `pot-dev state get <key>` / `pot-dev eval "<js>"`（**单表达式直接返回值；含分号/`const` 等多语句必须显式 `return`，否则返回 `null`**。远程触发界面或流程事件用 `pot-dev eval "ctx.world.emitUI('start')"`，会进入指令流并被 `pot-dev record` 录制；用 `ctx.world.emit` 不会进录像）
- `pot-dev screenshot out.png [宽度]`
- `pot-dev restart`（保留 state 冷重启）/ `pot-dev restart --reset`（清空存档新开一局）
- `pot-dev record start --reset` → 试玩 → `pot-dev record stop tests/play.json`（录制回放脚本）
- 性能排查：`pot-dev perf 3`、`pot-dev profile 3 --focus <名>`（详见 `references/unity-side.md`）
- MCP 接入：`pot-dev mcp --port 7788` 提供同名 `pot_*` 工具。

### 2. 测试脚本格式（`tests/*.json`）

```json
{
  "name": "开始后吃第一个金币",
  "steps": 120,
  "input": [
    { "at": 0, "emit": "start" },
    { "at": 2, "axis": { "move": [0.83, 0.55] } },
    { "at": 50, "down": ["pause"] },
    { "at": 51, "up": ["pause"] },
    { "at": 80, "emit": { "name": "answer", "payload": { "choice": 1 } } }
  ],
  "expect": { "vars": { "score": 1 }, "count": { "coin": 4 }, "flow": "play", "hash": "308d9a76" }
}
```

- `at` 是固定步号；`emit` 仅在当步发送；`down`/`up` 仅作用于动作（`actions`）；`expect.vars` 按子集**严格相等**比对（不支持范围/误差）；运行中出现任意 `error` 日志即判失败。
- **浮点与步数边界**：`{ "at": 0, "emit": "start" }` 切状态占第 0 步，倒计时等按 `dt` 浮点累减的变量不要手算近似小数写进 `expect.vars`（容易因 1 步偏差或浮点精度失败），应在归零点（如 `0`）或离散整数状态点（`score`/`hits`/`flow`）断言。
- **重要：`axis` 设后每步持续保持，直到下一次 `axis` 覆盖它**（`up` 对轴无效！）。对于 `look` 这类**每步累加的增量轴**，想只转一次角度，**必须在下一步显式写 `{ "at": t+1, "axis": { "look": [0, 0] } }` 归零**，否则每步都会继续叠加直到顶到 `pitchLimit`（86°）。

### 3. 打包、网页发布与多平台独立出包

- **导出网页版（不经 Unity；用户要求“导出/构建/发布可直接托管的网页版”时执行）**：运行 `pot-dev web <游戏目录> [输出目录]`（默认输出 `<游戏目录>/.pot/web`），产出 `index.html`、`pot-web.js`、`game.js`，静态托管即可玩（WebGL2 渲染，`host.platform === 'web'`，`ctx.gfx.backend === 'webgl2'`）。
  - 导出前应确保 `pot-dev check <游戏目录>` 无宿主全局对象告警（Web 屏蔽 `window`/`document`/`fetch`/`localStorage` 等宿主全局对象，游戏内为 `undefined`；存档与缓存自动走宿主存储），完成后向用户告知产出目录及文件清单。
  - 与桌面版的渲染/输入细微差异见 `references/pitfalls.md` 的“Web 原生宿主”。
- **打包 `.potg`（用户要求导出/分发单文件游戏包时执行）**：运行 `pot-dev pack <游戏目录> [输出.potg]`，单文件游戏包，Runner 可直接打开。
- **多平台独立应用出包（用户要求打包 Windows `.exe` / macOS `.app` / Android `.apk` / iOS Xcode 工程 / Unity WebGL 时执行）**：运行 `pot-dev release <游戏目录> --platform win64|macos|android|webgl|ios[,…] [--unity <Unity路径>] [--out <输出目录>]`。
  - 无需手动 clone pot 仓库：首次运行自动按当前锁定版本（`v0.1.0`）下载并缓存同版本 `pot` 仓库到公共目录 `~/.pot/repos/0.1.0/`（可用 `POT_REPO_CACHE` 覆盖，所有游戏共享），自动安装 `js/` 依赖与对应版本 Puerts 插件后，转发调用仓库内 `js/devserver/cli.js release` 通过本机 Unity `-batchmode` 出包。
  - 默认输出到 `<游戏目录>/.pot/release/<平台>/`；辅助子命令：`pot-dev release prepare`（仅预下载准备仓库与依赖）、`pot-dev release status`、`pot-dev release path`。需要本机安装对应版本 Unity 及目标平台 Build Support 模块（以及编译原生图形库 `pot_gfx` 所需的 CMake/C++ 工具链）。

---

## 四、pot DSL 完整指南

### 4.1 整体示例与核心概念

下面是一个完整的 55 行俯视角收集金币游戏（覆盖预制件、套件、流程、按键直转事件、场景、规则与界面）：

```tsx
import { defineGame, definePrefab } from '@pot/core'
import topdown from '@pot/kit/topdown'

const Player = definePrefab('player', {
  tags: ['player'],
  shape: { kind: 'cube', color: '#4fc3f7' },
  moveTopdown: true,
  trigger: { radius: 0 },
})
const Coin = definePrefab('coin', {
  tags: ['coin'],
  shape: { kind: 'sphere', scale: 0.5, color: '#ffd54f' },
  trigger: { radius: 0.8 },
  spin: true,
})

const Menu = (p: { title: string; children?: any }) =>
  <panel at="center" w={320} align="stretch" gap={12} pad={24}>
    <text size={36} bold align="center">{p.title}</text>
    {p.children}
  </panel>

export default defineGame({
  kits: [topdown],
  vars: { score: 0, best: 0 },
  controls: { actions: { pause: 'escape' }, emit: { pause: 'pause' } },
  flow: {
    start: 'title',
    states: {
      title: { on: { start: 'play' } },
      play: { on: { pause: 'paused', allCoins: 'over' }, enter: (w) => { w.vars.score = 0 } },
      paused: { pause: true, controls: { emit: { pause: 'resume' } }, on: { resume: '^', quit: 'title' } },
      over: { on: { again: 'play', quit: 'title' } },
    },
  },
  scene: (s) => <>
    <stage background="#1e2230" sun={{ rot: [50, -30, 0], intensity: 1.1 }} camera={{ at: [0, 12, -10], look: [0, 0, 0] }} />
    <entity name="ground" scale={2} shape={{ kind: 'plane', color: '#3a4a3a' }} />
    {s.state === 'play' && <>
      <Player at={[0, 0.5, 0]} />
      {s.data.load('coins.json').coins.map((at, i) => <Coin key={i} at={at} />)}
      <rule on="touch" a={Player} b={Coin} do={(w, p, c) => {
        w.destroy(c)
        w.vars.score++
        w.vars.best = Math.max(w.vars.best, w.vars.score)
        if (w.count('coin') === 0) w.emit('allCoins')
      }} />
    </>}
  </>,
  ui: (w) => {
    const f = w.flow.state
    if (f === 'title') return <Menu title="Coin Dash">
      <text align="center" color="#ffffffaa">WASD 移动，吃光金币</text>
      <button emit="start">开始</button>
    </Menu>
    if (f === 'paused') return <Menu title="暂停">
      <button emit="resume">继续</button>
      <button emit="quit" bg="#555a66">回标题</button>
    </Menu>
    if (f === 'over') return <Menu title="吃光了！">
      <text align="center">得分 {w.vars.score}，最好 {w.vars.best}</text>
      <button emit="again">再来一局</button>
      <button emit="quit" bg="#555a66">回标题</button>
    </Menu>
    return <row at="top-left" gap={16} align="center">
      <text size={28}>得分 {w.vars.score}</text>
      <text color="#ffffff88">Esc 暂停</text>
    </row>
  },
})
```

#### 四个核心概念的边界

| 概念 | 一句话定位 | 能嵌套多个实体吗 | 说明 |
|---|---|---|---|
| **实体** | 场上实际存在的单个对象（空壳，仅含 `at`/`rot`/`scale`/`name`/`tags`） | **不能（平的）** | `<entity>`、`<Player>`、`<Coin>` 放进 `scene` 创建的都是实体；`<entity>` 只是内置的空白预制件。给实体写子节点会直接报错 |
| **积木** | 插在实体上的单个能力（数据 + 逻辑 + 表现） | 不适用 | 如 `shape`、`trigger`、`moveTopdown`、`pauseKey`；松耦合，可任意组合到任何实体上 |
| **预制件** | **单个实体**的积木配方与默认值 | **不能**（支持 `is` 继承单实体变体） | `definePrefab` 定义的模具；既可当 `<Player />` 标签，也可作 `<rule a={Player}>` 过滤器和 `w.spawn(Player)` 参数 |
| **函数组件** | 拼接一组实体、规则或界面的纯 TS 函数 | **可以**（返回 `<>...</>` 片段或数组） | 把多个实体 + 规则打包复用（如整张地图、关卡、导演+规则）或封装 UI 组件（如 `<Menu>`） |

#### 模拟层 vs 表现层，以及四类回调的执行频率

- **模拟层（Simulation）**：游戏世界的确定性规则内核（位置、血量、分数、AI、流程），按固定步长（默认 60 步/秒，`dt = 1/60`）推演，数据全部可 JSON 序列化，天然支持帧率无关、热重载保留进度、存档与无画面单测。
- **表现层（View / UI）**：按屏幕刷新率每渲染帧执行，只负责 3D 绘制、插值、音频和 UI 交互，不直接改模拟数据。
- **挂载（Mount）**：一次 `scene` 求值对应的生命周期分组（游戏级为 `game`，状态级为 `game/level1.play`）。离开状态删除挂载时，下面的实体和规则一并移除。

| 回调 | 所属层 | 执行时机 | 用途 |
|---|---|---|---|
| `scene(s)` | 布置声明 | 启动、**非暂停**状态切换、热重载、`pot-dev world set` 时（**绝非每帧**） | 声明当前状态的初始实体、`<stage>` 和 `<rule>` |
| 积木 `step` / `<rule>` | 模拟层 | 每个固定模拟步（60Hz，暂停时冻结） | 移动、碰撞、扣血、计分、刷怪、判胜负 |
| 积木 `view.update` | 表现层 | 每个渲染帧 | 位置插值、镜头平滑、动画与音效 |
| `ui(w, ui)` | 表现层 | 每个渲染帧（暂停时也跑） | 画标题、HUD、暂停菜单、处理鼠标锁定与 Esc |

场景标签（`<entity>`、`<stage>`、`<rule>`、预制件）与界面标签（`<panel>`、`<row>`、`<column>`、`<scroll>`、`<text>`、`<button>`、`<bar>`、`<image>`、`<input>`、`<slider>`、`<canvas>`）**不可混用**。

---

### 4.2 `defineGame` 全字段与启动时序

| 字段 | 作用 | 注意点 |
|---|---|---|
| `kits` | 引入的套件数组（如 `[topdown]`、`[fps, realistic]`） | 自动展开 `requires` 依赖，重名冲突启动报错 |
| `vars` | 游戏级运行变量初值（读写走 `w.vars`） | 热重载保留已有键的旧值，只写入新增键；改初值需 `--reset` 重开才生效 |
| `blocks` | 游戏自写积木数组 | 登记后才能写在场景标签上；与系统积木同名会覆盖系统版 |
| `prefabs` | 额外登记的预制件数组 | 场景标签直接用到的、`w.spawn(句柄)` 传句柄的都会自动登记；**仅用字符串 `w.spawn('name')` 生成**时才需手动登记 |
| `controls` | 按键与触屏映射 | 叠在框架默认与套件映射之上 |
| `flow` | 流程状态机 | 见 4.3 |
| `load(ctx, step)` | 挂载场景前的预载（支持 `async`） | 启动与热重载都会执行，须**幂等**；此时 `blocks`/`vars` 已就绪、场景尚未挂载。`await step(文字, 0..1)` 上报加载进度并按需让帧（热重载时不让帧），不要自己等帧 |
| `scene(s)` | 游戏级场景（所有状态下常驻） | 参数 `s` 只有 `{ state, params, data }`，故意不给 `w` |
| `ui(w, ui)` | 游戏级界面（每帧求值） | 可读 `w`，改世界一律经 `ui.emit` |

**启动顺序**：校验展开 `kits`/`controls`/`flow`/`vars` → 登记 `blocks`/`prefabs`/`vars` → 执行 `load(ctx, step)` → 首次求值并挂载游戏级与初始状态链 `scene` → 挂载每帧 `ui` → 冷启动预热已挂载实体的 `view.enter`（按 `view.cost` 加权推进进度条；日志会打印耗时超 100ms 的“预热最慢”实体）→ 进入主循环。

---

### 4.3 流程状态机（`flow`）

#### 状态定义字段

| 字段 | 说明 |
|---|---|
| `on` | `{ 事件名: 目标状态名 }`；暂停状态中写 `'^'` 表示恢复到暂停前的状态 |
| `enter(w)` | 进入时调用（新场景已挂载完毕，可 `w.query`）；父子同进**先父后子**。注意 `w` 没有 `data.load`，若需读取 JSON 配置请在 `load(ctx)` 中读入模块变量供 `enter` 复用 |
| `exit(w)` | 离开时调用（旧实体仍在）；父子同离**先子后父**。没有 `update` 钩子 |
| `pause` | `true` 表示暂停状态（遮罩层） |
| `scene(s)` | 该状态自己的场景（独立挂载，离开自动整块删掉） |
| `ui(w, ui)` | 该状态自己的界面，叠画在游戏级与父状态界面之上 |
| `controls` | 该状态下的按键/触屏覆盖 |
| `vars` | **状态变量**，每次进入该状态自动重置为初值（读写同样是 `w.vars.xxx`） |
| `states` | 子状态定义表 |
| `start` | 进入父状态时默认落入的子状态名（省略时取第一个非暂停子状态） |

#### 事件查找、状态名解析与 `w.goto`

- **事件查找**：状态构成一条链（如 `play` → `play.playing`）。收到事件时从**最深子状态逐层向外**找第一个在 `on` 里声明该事件的状态；暂停状态下只看暂停状态自己的 `on`。
- **目标状态名解析**：
  - 不含点号（相对名）：从写这条 `on`（或 `w.goto` 当前状态）出发，先查自己的子状态，再查父状态的直接子状态，逐层向外到顶层，命中即止（例如多关模板中 `level2.intro` 的 `go: 'play'` 命中 `level2.play`）。
  - 含点号（全路径）：直接按路径定位（如 `'lobby.room'`）。`on` 的目标在启动时静态校验。
- **`on` vs `w.goto(name, params?)`**：按钮/简单事件用声明式 `on`；依赖血量、位置、计时等复杂判断时在 `step`/规则中直接调 `w.goto`。**注意 `w.goto` 不是立即切换**：在步内调用等本步第 8 步才切换，同一步多次调用以最后一次为准，本步剩余代码看到的仍是旧状态。

#### 暂停状态（`pause: true`）

- 盖在当前状态之上，下面的状态**不退出、场景不重建**，模拟冻结（`step`、`tick`、`touch`、`every`、`after` 全停），但**指令采样与 `controls.emit` 按键边沿、事件分发（含 UI 事件）、普通事件 `<rule>` 与延迟销毁照常运行**（适合暂停菜单、调设置、过关结算、记分板）。
- **限制**：不能写 `states`、`scene`、`vars`，不能被 `start` 选中，不会调 `enter`/`exit`。暂停状态间可直接互切。
- **恢复与重开规则（语义正交，无隐式重载）**：
  - **写 `'^'`（唯一恢复写法，如 `resume: '^'` 或 `w.goto('^')`）**：回到暂停前的 `base` 状态，不重建场景、不重置变量，不能带参数。
  - **写任何具体状态名（如 `restart: 'play'`、`quit: 'title'`）**：**一律按“重新进入”处理**（即使目标等于底下的 `base` 也会先退出清理再重建场景）。

#### 状态参数（`params` / `baseParams`）与 `emit` / `payload`

- 传递方式：`w.goto('match', { map, bots })`，或 `<button emit="start" payload={{ map, bots }}>` / `ui.emit('start', { map, bots })` / `w.emit(...)` 经 `on` 切状态时，**载荷为普通对象**则浅拷贝成为目标状态参数（数字/字符串/数组不算；界面载荷必须可 JSON 序列化）。
- 读取：`w.flow.params`（链上各层合并，内层覆盖外层；暂停状态激活时为暂停状态自己的参数）、`w.flow.baseParams`（始终保留底层非暂停状态链合并后的参数，例如暂停结算页 `<button emit="rematch" payload={w.flow.baseParams}>再来一局</button>`）与 `scene(s)` 中的 `s.params`（`pot-dev check` 会无参数求值每个状态，**务必给 `s.params` 字段写默认值**）。
- **选型**：一次性入口传参且需要给 `scene(s)` 搭场景用 `params`；局内持续读写或跨暂停读取用 `w.vars`。

#### 切换时的保留、清理与 `keep`

- 比较新旧两条状态链的公共前缀；**目标状态本身及下层必重新进入**，仅目标之上的公共父状态保留（例如兄弟子状态 `play.intro` → `play.playing` 保留 `play` 的场景与 `vars`；`play.playing` → `play` 或 `level1` → `level1` 视为整块重进）。
- `w.spawn` 出的实体归属于生成时链上最深的带 `scene` 状态；离开该状态时自动清理（无状态 `scene` 时仅在跨顶层全量切换时清理）。
- **`keep` 属性**：`<entity key="map" keep ... />` 在状态重进时只要新树仍有同 key 就不销毁重建（积木状态保留，仅更新变化的属性），适合地形、天气、配乐等昂贵实体。

#### 状态自带字段的分层合并与状态变量

- `scene`：游戏级 → 链上各状态从外到内独立挂载。
- `ui`：游戏级 → 链上各状态从外到内 → 暂停状态，逐层叠画。
- `controls`：默认 → 套件 → 游戏级 → 状态链各层 → 暂停状态，同名覆盖。
- `vars`：套件 + 游戏级 + 所有状态合并在同一个 `w.vars` 对象中。状态变量每次进入对应状态时重置初值（离开不删），**不能与游戏级或套件变量重名**（不同状态间可以重名）。

#### 读取当前状态：`w.flow` 与一次切换的 6 步顺序

- `w.flow.state`（当前状态，暂停时为暂停状态）、`w.flow.base`（暂停底下的状态）、`w.flow.path`（从顶层到当前的路径数组）、`w.flow.params`、`w.flow.baseParams`、`w.overlayActive`（是否在暂停状态）。
- 普通切换 6 步：① 算公共祖先 → ② 自深向浅调离开状态 `exit` → ③ 清理旧实体/挂载/`touch` 记录 → ④ 重置将进状态的 `vars` → ⑤ 重求值并挂载新 `scene` → ⑥ 自浅向深调进入状态 `enter`。进出暂停状态恢复不走 1–6 步。

```tsx
// 多关卡状态模板示例（FlowStateDef 从 @pot/core 导入）
const level = (n: number, next: string): FlowStateDef => ({
  vars: { lvlTime: 0 },
  controls: { actions: { retry: 'r', pause: 'escape' }, emit: { retry: 'retry', pause: 'pause' } },
  on: { retry: `level${n}` },
  scene: () => <>
    <stage background="#1a2433" sun={{ rot: [50, -30, 0], intensity: 1.1 }} />
    <entity key="ground" scale={3} shape={{ kind: 'plane', color: '#39493b' }} />
    {/* 本关实体与规则 */}
  </>,
  ui: (w) => <text at="top-left">第 {n} 关  {w.vars.lvlTime.toFixed(1)}s</text>,
  states: {
    intro: {
      controls: { mute: true, actions: { retry: 'r' }, emit: { retry: 'retry' } },
      scene: () => <rule on="after" seconds={1} do={(w) => w.emit('go')} />,
      on: { go: 'play' },
    },
    play: { on: { goal: 'clear', pause: 'paused' } },
    clear: { pause: true, on: { next } },
    paused: { pause: true, controls: { emit: { pause: 'resume' } }, on: { resume: '^', quit: 'title' } },
  },
})
```

---

### 4.4 场景树（`scene(s)`）

- **实体保留属性**：`key`（身份）、`at`（`[x, y, z]`）、`rot`（欧拉角，度）、`scale`（单数或 `[x, y, z]`）、`name`、`tags`（数组，与预制件自带 `tags` 合并去重）、`keep`。**除上述 7 个保留属性外，写在 `<entity>` 或预制件标签上的其他属性一律按积木名解析**（写 `data-id` 等任意自定义属性会直接报“未知的积木”；标识实体请用 `name`、`tags` 或自定义积木的 `props`）。
- **积木属性写法**：`blockName` 或 `blockName={true}`（用默认字段）；`blockName={{ color: 'red' }}`（按字段合并覆盖）；`blockName={false}` 或 `null`（移除预制件自带的该积木）。写错名或字段会直接报错并提示拼写。
- **`scene(s)` 只在 4 种时刻运行**：冷启动、非暂停状态切换、热重载、`pot-dev world set`。游玩中动态增删靠 `w.spawn`/`w.destroy`；已被 `w.destroy` 的 key 在同父子状态重求值时不会复活。
- **`key` 路径与列表**：框架按 key 路径 diff 实体（有 `key` 为 `coin:3`，无 `key` 为 `coin#0`，函数组件加一层前缀）。**`map` 出的列表务必写 `key`**（否则 `pot-dev check` 告警，热重载增删项会错位）；列表每项包含多个 3D 实体时，用 `list.flatMap((t) => [<entity key={`${t.id}-a`} ... />, <entity key={`${t.id}-b`} ... />])` 返回扁平带 `key` 数组，或抽成带 `key` 的函数组件 `<Target key={t.id} ... />`（切勿返回无 `key` 的 `<>...</>`，更**绝不要用 `<row>`/`<column>` 等界面标签包裹 3D 实体**）。
- **`<stage>`**（每棵场景树至多一个，不需要 `key`）：
  - `background`：颜色串（不写保持原样）。
  - `sun`：欧拉角 `[x,y,z]` 或 `{ rot, intensity, color }`，默认 `[50,-30,0]` / `1` / `'#ffffff'`；不写或 `false`/`null` 则无太阳。
  - `camera`：`{ at, look }`（不写保持原样）。
  - 三项在**值变化、生效 `<stage>` 来源挂载切换，或发生非暂停流程状态切换时**应用一次（局内运行中不会把动态相机积木拉回去；从关卡切回标题或重进状态时会自动按目标 `<stage>` 复位相机与背景）。多层场景存在多个 `<stage>` 时整份取最深状态场景的。
- **数据与覆盖层**：`s.data.load<T>('x.json')` 读 `data/` 下 JSON（**默认返回递归 `Object.freeze` 缓存对象**，多次调用零解析开销；需要可变深拷贝副本时传 `data.load('x.json', { mutable: true })`；保存即清缓存热重载）。调参不改源码可用 `pot-dev world set <key路径> '<补丁JSON>' [--mount game] [--save]`，带 `--save` 写入 `data/overrides.json`。

---

### 4.5 规则与事件（`<rule>`）

`<rule>` 随所在场景挂载生效和失效，同一事件可写多条规则，互不影响、都会执行。

| 属性 | 必填 | 说明 |
|---|---|---|
| `on` | 是 | 事件名：`touch`、`death`、`every`、`after` 为内置，其余为自定义事件（合法标识符） |
| `do` | 是 | 处理函数：首参为 `w`，其余参数见下表 |
| `a` | 否 | 过滤器（`tags` 名、预制件名或预制件句柄），仅对 `touch`、`death` 生效 |
| `b` | 否 | 过滤器（写法同 `a`），仅对 `touch` 生效 |
| `seconds` | `every` / `after` 必填 | 间隔或延时秒数（正数），仅对 `every`、`after` 生效 |
| `key` | 否 | 仅影响 key 路径 |

**四个内置事件与 `do` 签名**：
- **`touch`** → `(w, a侧实体, b侧实体)`：两个挂了 `trigger` 的实体**首次重叠**时触发一次（持续重叠不重发，分开再碰才重发）；形状取 `trigger` 的 `radius` 或 `box` 乘以实体缩放，若同实体挂了 `body` 则改用 `body` 形状。
- **`death`** → `(w, 实体)`：调用 `w.destroy` 或 `lifetime` 到期在本步末尾真正删除时触发；场景 diff 移除、切状态清理、删挂载**不会**触发 `death`。
- **`every`** → `(w)`：按**所在挂载进入后的相对步数**（`mount.tick`）每满 `max(1, round(seconds / dt))` 步触发一次（重进状态从 0 计时；暂停时不跑）。
- **`after`** → `(w)`：按所在挂载的相对步数满 `max(1, round(seconds / dt))` 步时**单次触发一次**（适合开场倒计时、结算延迟，无需声明倒计时变量；暂停时不跑）。
- **自定义事件** → `(w, payload)`：来自 `controls.emit`、`w.emit`、`<button emit payload>`、`ui.emit`、`w.emitUI` 或套件。按键转事件优先写 `controls: { emit: { pause: 'pause' } }`（暂停态同样生效）。

**`a` / `b` 过滤器规则**：满足“实体 `tags` 含该名”或“实体由该预制件或其 `is` 继承链生成”即匹配。传预制件句柄（如 `a={Player} b={Coin}`）不仅自动对齐 `do(w, p, c)` 的参数顺序，还能让 TypeScript 自动推导积木字段类型。

**事件分发时机与顺序**：
- 模拟代码 `w.emit` 进入**本步**队列；`controls.emit` 在当步按键刚按下时采样入队；界面（`<button emit>`、`ui.emit`）与表现层（`w.emitUI`）在**下一步第 1 步**采样入队（保证进指令流与录像，载荷必须可 JSON 序列化）。
- 分发顺序：**1. 所有匹配的 `<rule>` → 2. `w.on` 处理器（含套件 `on`）→ 3. `flow` 的 `on` 状态切换**（`touch`/`death` 不触发第 3 步）。
- `<rule>` 跟场景挂载走；`w.on(event, filter?, fn)` 跟代码单元走（只在 `load` 注册一次，**不要**在 `step` 或规则里反复调用）。
- 为防事件死循环，单步最多连续处理 **8 轮**，超出丢弃剩余并打错误日志（**不要在 `<rule on="x">` 中再次 `w.emit('x')` 转发给 `flow.on`**，同一事件会自动流向第 3 步 `flow.on`）。
- **分工**：单个实体自身的持续能力写积木 `step`；跨实体交互或关卡/界面事件响应写 `<rule>`。

---

### 4.6 固定步模拟与渲染帧交织

每个固定模拟步按固定 **8 步**执行；暂停状态下只跑标有 `[暂停也跑]` 的步骤，`tick` 不增加：

1. 采样本步指令（轴与动作）、`controls.emit` 按键边沿与界面事件 `[暂停也跑]`（界面有焦点控件时跳过键盘与轴；`mute` 置空的轴/动作不采样）
2. 保存各实体 `pos`/`rot` 到 `w.prev`（供表现层插值）
3. 按 `order` 从小到大跑各积木 `step`（本步新 `w.spawn` 的实体下一步起才跑 `step`）
4. 触发检测 → 产生 `touch`
5. 各挂载 `mount.tick++`，执行到点的 `every` / `after` 规则
6. 处理事件队列（顺序：界面事件 → `controls.emit` → `touch` → 本步 `w.emit`）`[暂停也跑]`
7. 执行延迟销毁（真正删除实体并产生 `death`；与第 6 步交替最多 8 轮）`[暂停也跑]`
8. `tick++`（暂停不增），应用 `w.goto` / 事件请求的流程切换 `[切换在暂停也跑]`

**延迟销毁细节**：`w.destroy(c)` 仅打标记，本步剩余代码仍可读 `c` 的字段，但 `w.query` 与 `w.count` 会立刻跳过它（因此 `w.destroy(c); if (w.count('coin') === 0) ...` 准确无误）。

**渲染帧与时间差**：每个渲染帧依次执行：检查 `<stage>` 变化 → 新实体调 `view.enter`、消失实体调 `view.exit` → 按 `order` 调 `view.update` 并同步变换 → 求值绘制 `ui(w, ui)`。注意 `w.spawn` 时积木 `init` 立即同步执行，而 `view.enter` 等下一次渲染帧才调用。

---

### 4.7 系统积木与自定义积木（`defineBlock`）

#### 7 块系统内置积木（无需引入任何套件即可使用）

| 积木 | 主要字段（默认值） | 作用 |
|---|---|---|
| `shape` | `kind`（`'cube'`）、`color`（`'#ffffff'`）、`scale`（`1` 或 `[x,y,z]`） | 基本几何体：`cube`/`sphere`/`plane`/`cylinder`/`capsule`/`quad` 或 `mesh:模型名`；`shape.scale` 只缩外观，实体 `scale` 同时影响 `trigger`/`body`。**注意：`shape` 永远画在实体原点 `e.pos`（不随 `body.center` 偏移）**；`cylinder` 默认沿 Y 轴竖直（压扁做竖立圆靶需配 `rot={[90, 0, 0]}`）。纯逻辑实体直接不写 `shape`（不要写不存在的 `hidden` 属性） |
| `spin` | `speed`（`90`，度/秒） | 绕 Y 轴自转 |
| `trigger` | `radius`（`0.5`）、`box`（`null`，半尺寸 `[x,y,z]`） | 轻量重叠感应，**仅驱动 `touch`**，**不阻挡 `w.move`，也不会被 `w.raycast` / `gunFps` 命中** |
| `lifetime` | `seconds`（`2`） | 到期自动 `w.destroy` |
| `projectile` | `speed`（`10`）、`dir`（`[0,0,1]`，自动归一化） | 沿方向匀速飞行 |
| `light` | `color`（`'#ffffff'`）、`intensity`（`1`）、`range`（`10`） | 点光源 |
| `body` | `shape`（`'box'`/`'sphere'`/`'capsule'`）、`size`（`[1,1,1]` 全长）、`radius`（`0.5`）、`height`（`2`）、`center`（`[0,0,0]`）、`layer`（`'default'`）、`solid`（`true`） | 轴对齐碰撞体（不随实体旋转，乘实体 `scale`），供 `w.move` / `w.raycast`（含 `gunFps`）/ `w.overlap` 使用；`solid: false` 不阻挡移动但可被射线/重叠/`touch` 命中。若用了 `body.center` 偏移碰撞盒，请确保对应可见实体放在同一高度或用自定义 `view` 对齐 |

> **自定义 `view` 材质提示**：`ctx.scene.spawn({ material: { ... } })` 使用 **`smoothness`**（`0..1`，光滑度）和 `metallic`（`0..1`），**没有 `roughness` 字段**。

#### 自定义积木（`defineBlock`）

当纯 DSL 和现成套件都满足不了时，用 `defineBlock` 编写新积木并在 `defineGame.blocks` 中登记：

```ts
import { defineBlock, dmath } from '@pot/core'

const tank = defineBlock({
  name: 'tank',
  about: '坦克式操控：left/right 转向，fwd/back 沿朝向移动',
  props: { speed: 4, turn: 120 },   // 出厂配置，可在 JSX 标签覆盖
  state: { moved: 0 },              // 运行时记忆，不能写在 JSX 标签，随世界存档/热重载
  order: 0,                         // 执行顺序，越小越先（init 与 step 均按此排序）
  init(me, e, w) {},                // 实体创建时立即跑一次
  step(me, e, w) {
    const c = w.cmd(e)
    const turn = (c.down('right') ? 1 : 0) - (c.down('left') ? 1 : 0)
    const move = (c.down('fwd') ? 1 : 0) - (c.down('back') ? 1 : 0)
    if (turn) e.rot[1] = (e.rot[1] + turn * me.turn * w.dt + 360) % 360
    if (!move) return
    const rad = e.rot[1] * Math.PI / 180
    e.pos[0] += dmath.sin(rad) * move * me.speed * w.dt
    e.pos[2] += dmath.cos(rad) * move * me.speed * w.dt
    me.moved += Math.abs(move) * me.speed * w.dt
  },
})
```

- **零泛型推导与同实体协作**：直接内联写 `props` 与 `state` 字面量即可自动推导出 `me` 类型（合并了 `props` 与 `state`）；读取同实体其他积木的数据走 `e.b.<积木名>`（例如 `e.b.health.hp`、`e.b.moveFps.active = false`）；用 `order` 控制先后（如控制开关 `order: -1` → 移动/射击 `order: 0` → 结算/导演 `order: 10`）。
- **同批挂载两阶段 `init`**：场景挂载或热重载 diff 时，先把同批全部实体创建/更新/删除落表，再统一执行新增积木的 `init`，因此 `init` 内调 `w.query` / `w.raycast` 不受 JSX 书写顺序影响（`w.spawn` 则在返回前同步跑完 `init`）。
- **模拟状态严禁放进闭包或模块变量**：必须放 `state` 或 `w.vars`，否则破坏存档与回放。
- **表现层 `view` 钩子**：画面、模型、着色器、音效、震屏一律放 `view`（`step` 里绝不碰 `ctx.scene`/`ctx.audio`）：
  - `enter(me, e, ctx, w)`：可返回一个或一组场景对象（`exit` 时框架自动销毁它们）；
  - `update(me, e, objs, ctx, w)`：每渲染帧调用，平滑插值用 `w.prev` 与 `ctx.clock.fixedAlpha`；
  - `exit(me, e, objs, ctx, w)`：实体消失时释放循环音等自定义资源；
  - `cost`（默认 `1`）：冷启动预热进度条权重，建表现较慢的积木给大值。
  - **跨实体/跨帧表现缓存**：直接用 **`w.local(key, init?)`**（存储于当前世界实例，不进存档与世界哈希，自动绕过不同上下文 `w` 代理不一致的问题）。
  - 表现层要把结果回传模拟（如命中），用 `w.emitUI(name, payload)`。
- **TypeScript 声明自动生成**：运行 `pot-dev check`、`pot-dev init` 或在 Dev Server 热重载保存时，会自动生成 `.pot/types.d.ts`（完整覆盖 `GameBlockProps`、`GameBlockData`、`GameVars`），日常开发无需手写 `declare module '@pot/core'`。

---

### 4.8 预制件（`definePrefab`）

```ts
const Coin = definePrefab('coin', {
  tags: ['coin'],
  shape: { kind: 'sphere', scale: 0.5, color: '#ffd54f' },
  trigger: { radius: 0.8 },
  spin: true,
})
// 单实体变体用 is 继承（按字段深合并，写 false/null 去掉父积木；规则按继承链自动匹配）
const BigCoin = definePrefab('bigCoin', {
  is: 'coin',
  shape: { scale: 0.9, color: '#ff7043' },
  trigger: { radius: 1.2 },
})
```

- 三种用法：JSX 标签 `<Coin at={...} />`、规则过滤器 `<rule a={Player} b={Coin}>`、动态生成 `w.spawn(Coin, { at })` 或 `w.spawn('coin', { at })`。
- **单实体变体用 `is` 继承，多实体/实体+规则组合用普通函数组件**。

---

### 4.9 World（`w`）与 `EntityData` 速查

| 分类 | 成员 | 说明 |
|---|---|---|
| 时间与状态 | `w.dt`、`w.tick`、`w.time`、`w.vars`、`w.flow`、`w.overlayActive`、`w.prev`、`w.local(key, init?)` | 固定步长/步数/时间、变量、流程（含 `baseParams`）、上一步位置（插值用）、跨帧表现本地状态槽 |
| 输入与随机 | `w.cmd(e?)`、`w.rand()` / `w.rand(min, max)` | `axis(name)` 返回 `{x,y}`，`down(act)`/`pressed(act)` 布尔值；确定性随机 |
| 实体操作 | `w.spawn(prefab, props?)`、`w.destroy(e\|id)`、`w.get(id)`、`w.query(filter?)`、`w.count(filter?)`、`w.matches(e, filter)` | `filter` 为 `tags` 名或预制件名字符串；高频查询可缓存实体 id 先 `w.get` 再兜底 `w.query` |
| 物理与空间 | `w.move(e, mover, opts?)`、`w.raycast(from, dir, max?, opts?)`、`w.overlap(shape, at, opts?)` | `mover = { vel:[x,y,z], grounded }` 跨步存在积木 `state` 中，返回 `{ grounded, landed, hitWall, hitCeiling }`；`opts` 含 `radius`/`height`/`stepUp`/`layers`/`ground:{ y, maxX? }`；`raycast` 返回 `{ point, normal, dist, entity } \| null`；`overlap` 支持 `{ kind:'sphere', radius }` 或 `{ kind:'box', size }` |
| 事件与流程 | `w.emit(name, payload?)`、`w.emitUI(name, payload?)`、`w.on(event, filter?, fn)`、`w.goto(state, params?)` | 见 4.3 与 4.5 |

`EntityData` 常用字段：`id`、`prefab`、`name`、`tags`、`pos`（`[x,y,z]`，可直接改）、`rot`（欧拉角，可直接改）、`scale`、`b`（各积木数据）。

---

### 4.10 按键与触屏（`controls`）

- **框架默认映射**：`axes: { move: 'move', look: 'look' }`，`actions: { jump: ['space'], fire: ['mouse0'] }`。
- **动作可绑单键或键数组**：如 `left: ['a', 'leftarrow']`。代码里永远查动作/轴名（`w.cmd().down('left')`），不直接查物理键。
- **常用键名（Unity KeyCode，小写；启动时静态校验物理键名与轴名，写错立刻报错并提示相近键名）**：
  - 字母 `'a'`..`'z'`、数字 `'0'`..`'9'`（或 `'alpha0'`..`'alpha9'`）
  - 功能键 `'space'`、`'escape'`、`'return'`（回车）、`'tab'`、`'leftshift'`、`'leftcontrol'`、`'f1'`..`'f12'`
  - 方向键 `'uparrow'`、`'downarrow'`、`'leftarrow'`、`'rightarrow'`（写 `'up'`/`'left'` 会直接报错并提示）
  - 鼠标键 `'mouse0'`（左）、`'mouse1'`（右）、`'mouse2'`（中）
- **按键直转事件（`controls.emit`）**：`emit: { pause: 'pause' }` 在动作刚按下那一步直接发出无载荷事件（**暂停状态同样生效**，因此暂停状态可写 `controls: { emit: { pause: 'resume' } }` 按同一键恢复；传 `''` 或 `null` 取消外层映射）。
- **分层合并与屏蔽（`controls.mute`）**：默认 → 套件 → 游戏级 → 状态链 → 暂停状态。写 `mute: true` 一键清空外层全部轴与动作并自动隐藏摇杆/触屏按钮（同层同时声明的 `actions`/`axes` 仍保留）；写 `mute: ['move', 'fire']` 按名屏蔽指定项；也可单独把轴写 `''`、动作写 `[]`。
- **`w.cmd()` / `controls.emit` vs `ui.input`**：模拟层与常规暂停/恢复按键优先用 `w.cmd()` 与 `controls.emit`（进录像与单测）；窗口失焦自动暂停、鼠标锁定、子面板 Esc 关闭在 `ui(w, ui)` 中用 `ui.input`（传入小写物理键名如 `'escape'`）。`pot-dev test` 无画面测试**不执行 `ui()`**，无需担心 `ui.input.focused()` 触发测试自动暂停。
- **触屏配置（`controls.touch`，Unity 与 Web 共用）**：
  - `show`：`'lock'`（默认，锁鼠标时显示）、`'always'`、`'never'`。
  - `stick`：`{ zone: 0.45, range: 58, sprint?: 'sprint' }` 或 `false` 关闭。
  - `look`：空白区拖动转视角灵敏度（默认 `0.1`，`0` 关闭）。
  - `buttons`：按名合并，写 `null` 删套件按钮；单项字段：`action` 或 `key`、`label`、`at: [x, y]`（负数从右/下边量）、`size`（默认 `64`）、`shape`（`'circle'`/`'square'`）、`textSize`、`toggle`（点一下按住再点松开）、`look`（按住拖动同时转视角）、`hidden`（默认隐藏，在 `ui` 每帧用 `ui.input.touchButton(名字, 条件)` 控制显隐）。

---

### 4.11 界面（`ui(w, ui)`）

`ui(w, ui)` 是**每帧求值的即时模式 UI**（暂停时也跑）。与扁平场景树不同，界面支持容器嵌套；需要同时在屏幕不同位置挂多个 HUD/面板时，可直接返回 Fragment `<>...</>` 包裹多个最外层节点并各自指定 `at`。

**第二个参数 `ui`（`GameUI`）**：`width`、`height`、`local`（纯界面状态，热重载保留、不进录像）、`emit(name, payload?)`、`focused`、`draw`、`input`（`key`/`pressed`/`released`/`cursor(locked?)`/`focused()`/`touchButton`/`mouse`/`wheel`/`text`）、`audio`（`play`/`loop`/`volume`）、`data`（`ui.data.load('x.json')` 默认已缓存冻结对象，每帧直调无重复解析开销）。

**界面标签速查**：
- **容器**：`<column>`（竖排）、`<row>`（横排）、`<panel>`（带背景竖容器，默认 `pad:12, gap:8, bg:'#1a1d26e6', radius:8`，另有 `border`）、`<scroll h={...}>`（竖向滚动，**`h` 必填**）。
- **内容**：
  - `<text>`：`size`（默认 16）、`color`、`bold`、`weight`（100–900）、`spacing`（字距 em）、`shadow`、`align`、`wrap`（换行需给宽度 `w` 或父容器 `align="stretch"`）。
  - `<button>`：`emit`、`payload`、`onPress`、`onHover`、`disabled`、`bg`（默认 `#3a7bd5`）、`hoverBg`、`color`、`hoverColor`、`border`、`radius`（默认 6）、`pad`（默认 `[8, 16]`）及文本样式。
  - `<bar>`：`value`、`max`（默认 1）、`color`、`bg`、`radius`（默认 `120×10`）。
  - `<image>`：`src`（低层贴图）、`fit`（`fill`/`contain`/`cover`）、`tint`、`radius`。
  - `<input>`：受控单行输入：`value`、`onChange(v)`、`onSubmit(v)`、`placeholder`、`max`、`size`/`color`/`bg`/`radius`。
  - `<slider>`：受控滑块：`value`、`min`、`max`、`step`、`onChange(v)`、`disabled`、`color`/`bg`/`knob`。
  - `<canvas w={...} h={...} draw={(d, box) => ...}>`：自绘区（准星、罗盘、进度环、渐变遮罩）；`box` 为 `{ x, y, w, h, alpha }`。`d` 支持 `rect`、`border`、`gradient(x,y,w,h,stops,{angle,alpha,radius})`、`line`、`arc(cx,cy,r,color,thickness,start,sweep,alpha)`、`text`、`measure`、`image`、`clip`/`unclip`、`hex`。

**布局属性**：
- **通用**：`key`（列表必填，焦点与滚动位置按 key 路径记）、`at`（**只对最外层有效**，缺省锚在左上角：仅接受 9 个九宫格字符串 `'top-left'`/`'top-center'`/`'top-right'`/`'center-left'`/`'center'`/`'center-right'`/`'bottom-left'`/`'bottom-center'`/`'bottom-right'` 或纯数字坐标 `[x, y]`；**不支持混合数组如 `['center', 120]`**）、`w`/`h`（像素或百分比 `'100%'`）、`grow`、`pad`（单数、`[上下,左右]` 或 `[上,右,下,左]`）、`hidden`、`opacity`（累乘到子节点）。
- **读取实体积木状态与播放表现音效**：`ui(w, ui)` 中可直接读 `const gun = w.query('player')[0]?.b.gunFps`（不必专写积木拷贝进 `w.vars`，仅当 `tests/*.json` 需用 `expect.vars` 断言某字段时才同步）；也可用 `ui.local` 记录上一次命中序号并直接调用 `ui.audio.play(sfx('hit'))` 播放短音效。
- 容器：`gap`、`align`（交叉轴 `start`/`center`/`end`/`stretch`）、`justify`（主轴 `start`/`center`/`end`/`between`）。

**常用界面模式**：
- **全键盘导航**：内置 `Tab`/`Shift+Tab`/方向键移动焦点，`<slider>` 上左右键调值，`Enter`/空格激活按钮，`Esc` 清焦点；有焦点时键盘与轴自动不进模拟指令。
- **提示淡出**：界面不能订阅事件，需要“显示几秒再淡出”的提示时，由 `<rule>` 把 `{ text, at: w.tick }` 存进 `w.vars`，界面按 `(w.tick - at) * w.dt` 算年龄与 `opacity`（暂停时自动冻结）。
- **FPS 鼠标锁定与暂停中 Esc 恢复**（因为暂停时 `step` 不跑，只能写在 `ui` 里）：

```tsx
const wantLock = w.flow.state === 'play'
if (ui.input.cursor() !== wantLock && (wantLock ? ui.input.focused() : true)) ui.input.cursor(wantLock)
const focus = ui.input.focused()
if (wantLock && (ui.input.pressed('escape') || (ui.local.lastFocus !== false && !focus))) {
  ui.local.lastFocus = focus
  ui.emit('pause')
  return null
}
ui.local.lastFocus = focus
if (w.flow.state === 'paused' && ui.input.pressed('escape')) {
  ui.emit('resume')
  return null
}
```

---

### 4.12 官方套件（`@pot/kit/*`）与自定义套件（`defineKit`）

始终先用 `pot-dev blocks --dir <目录>` 查当前套件的准确积木与字段。

| 套件 | 引入与定位 | 主要提供 |
|---|---|---|
| `topdown` | `import topdown from '@pot/kit/topdown'`（俯视角） | 积木：`moveTopdown { speed: 5 }`、`cameraFollow { offset: [0, 12, -10] }` |
| `fps` | `import fps, { damage } from '@pot/kit/fps'`（第一人称玩法，画面无关） | 积木：`moveFps`（走跑蹲跳碰撞，状态含 `yaw`/`pitch`/`grounded`/`bob`/`aim`）、`cameraFps`（眼高相机，支持 `shake`/`kick`）、`health`（用 `damage(w,e,n,from)` 扣血，发 `damaged`/`died`）、`gunFps`（弹匣/射速/散布/后坐/开镜/换弹，发 `gunFired`/`gunHit`）、`feedbackFps`（步/落/伤计数与震屏）、`aiChase`、`aiPatrol`；默认键位（Space 跳、Shift 跑、C/Ctrl 蹲、左键火、右键镜、R 换弹）与触屏按钮；子模块 `@pot/kit/fps/hud` 导出 `drawCrosshair`、`drawCompass`、`crosshairGap` |
| `realistic` | `import realistic, { registerSfx, sfx, setGunEnv, currentWeather, setPostValues, paintRain, presets, materials } from '@pot/kit/realistic'`（写实环境、天气、材质、枪模与音效） | 积木：`atmosphere`（预设 `'dusk'`/`'overcast'`/`'night'`，可覆盖 `sun`/`sky`/`ambient`/`fog`/`post`/`reflection`/`chain`/`quality`；读 `w.vars.renderQuality`）、`weather`（`rain`/`wetness`/`puddles`/`rainColor`/`wind`/`sound`/`lightning:{first,every}`，到点发 `lightning` 事件与雷声）、`surface`（`kind`/`scale`/`material`: `'wetGround'`/`'metal'`/`'concrete'` 或材质对象/`color`）、`beacon`（光圈/光柱/点光，状态 `on`）、`viewGun`（配 `gunFps`）、`viewFeedback`（配 `feedbackFps` 与 `health`）；子模块 `math`、`layers`、`sfx` |
| `harbor` | `import harbor, { Harbor, harborGunEnv } from '@pot/kit/harbor'`（依赖 `realistic`，完整港口地图） | 场景组件 `<Harbor />`、积木 `harborLook`/`harborStatics`、变量 `harborRelays`；子模块 `@pot/kit/harbor/physics` 导出 `harborGround()` |
| `mech` | `import mech, { mechClear, mechHit, mechHear } from '@pot/kit/mech'`（依赖 `fps`+`realistic`，机械敌人） | 预制件 `gull`/`hound`/`bolt`/`boom`（用 `w.spawn('gull', {...})` 生成）；积木 `mechFoe`/`mechGull`/`mechHound`/`mechBolt`/`mechBoom`；变量 `mechFrozen`/`mechHostile`/`mechTokenGap`；向外发 `mechAlert`/`mechHurt` |

**`fps` 套件高频速查（避免重复翻源码）**：
- **视角与 `look` 轴符号口诀（`moveFps`）**：
  - **方向口诀：`look.x > 0` 向右转，`look.x < 0` 向左转；`look.y > 0` 向上抬头（`pitch` 变负），`look.y < 0` 向下低头（`pitch` 变正）**。
  - 更新公式：每步按 `k = 2 * sensitivity * (ads > 0.5 ? adsLook : 1)` 更新：`yaw = (yaw + look.x * k) % 360`、`pitch = clamp(pitch - look.y * k, -pitchLimit, pitchLimit)`；前向向量 `forward(yaw, pitch)` 的 `y = -sin(pitch)`。写 `tests/*.json` 瞄准脚本时，单步想**抬头** `θ` 度传正值 `look.y = +θ / (2 * sensitivity)`，**低头** `θ` 度传负值 `look.y = -θ / (2 * sensitivity)`，并务必在下一步设 `axis: { look: [0, 0] }` 归零。
- **射线命中与 `gunHit` 载荷（`gunFps`）**：
  - 默认 `hitscan: 'world'` 用 `w.raycast` 检测**挂了 `body` 积木的实体**（`trigger` 不会被击中；不挡人的靶子写 `body={{ ..., solid: false }}`）。
  - 命中后发出 `gunHit`，载荷为 `{ entity, target, weak, point, normal, dir, damage, shot }`。**注意：`entity`（射手）和 `target`（被击中实体）均已是 `EntityData` 对象，不是数字 ID！直接读 `p.target.tags`、`p.target.name`、`p.target.pos`、`p.target.id`、`p.target.b`，绝不要再传给 `w.get(p.target)`**（传对象给 `w.get` 会返回 `undefined` 导致命中规则静默失效；`w.raycast` 的 `hit.entity` 同理）。
  - **`fps` 套件不自动扣血**，由游戏 `<rule on="gunHit">` 决定计分或调用 `damage(w, p.target, p.damage, p.entity)`。`world` 模式下 `p.weak` 恒为 `false`，区分爆头可给弱点部位单独放带 `tags: ['target', 'weak']` 和 `body` 的实体（在规则里判断 `p.weak || p.target.tags.includes('weak')`），或改用 `hitscan: 'view'`。常用状态字段：`mag`、`reserve`、`reloading`、`ads`、`spread`、`shots`、`reloads`。
- **准星与命中标记（`@pot/kit/fps/hud`）**：
  ```tsx
  <canvas at="center" w={240} h={240} draw={(d, b) => drawCrosshair(d, {
    cx: b.x + b.w / 2, cy: b.y + b.h / 2,
    gap: crosshairGap(gun.spread, 74, ui.height),
    ads: gun.ads,
    marker: hitAge < 0.18 ? { age: hitAge, kill: false, weak: lastWeak } : null,
    alpha: b.alpha,
  })} />
  ```

**写实环境与音效速查（`realistic` 套件）**：
- **必挂 `atmosphere`**：用 `realistic` 做写实画面时，场景中**必须放 `<entity key="env" atmosphere={{ preset: 'dusk' | 'overcast' | 'night' }} />`**，否则只有 `<stage>` 的纯色背景、没有写实天空/雾/后处理。
- **`viewGun` 与 `setGunEnv`**：`viewGun` 自动播枪声/空枪/换弹声与弹着特效，**不播命中提示音**（命中/击杀提示音由游戏在 `ui` 播 `sfx('hit')`/`sfx('kill')`）；可用 `setGunEnv(ctx.world, { surface, shelter })` 按材质区分弹着特效，其中 `surface` 回调返回 `'concrete' | 'metal' | 'wood' | 'water' | 'enemy' | 'rubber' | 'dirt' | 'glass'`。
- **内置合成音效（`sfx`）**：实体挂了 `viewGun` 或 `viewFeedback` 时 `enter` 已自动调用 `registerSfx(ctx)`（未挂时在 `defineGame.load(ctx)` 中调一次 `registerSfx(ctx)`）；`sfx(name)` 可用名称：`shot`、`dry`、`reload`、`bolt`、`hit`、`kill`、`impact`、`water`、`hurt`、`step`、`land`、`explode`、`thunder`、`thunderNear`、`tension`。

```tsx
<entity key="env" atmosphere={{ preset: 'night', reflection: 0.5 }} />
<entity key="storm" weather={{ rain: 1, lightning: { first: [3, 3], every: [6, 9] } }} />
<entity key="ground" scale={[40, 1, 40]} surface={{ kind: 'plane', material: 'wetGround' }} />
<entity key="crate" at={[0, 1, 4]} surface={{ kind: 'cube', material: 'concrete', color: '#8c7a6a' }} />
<rule on="lightning" do={(w, p) => { /* p: { entity, power, delay } */ }} />
```

切换环境预设时，因 `scene` 不读 `w.vars`，按流程状态选择预设并让 `key` 随状态变化（如 `key={'env-' + s.state}`），旧环境会自动还原再建新环境。

**套件资源与自定义套件**：
- 需要修改官方套件源码时，执行 `pot-dev eject --kit <名字> [游戏目录]` 复制到 `src/kits/<名字>/` 与 `data/kits/<名字>/` 并自动改写 import。
- 自建可复用套件用 `defineKit({ name, about, blocks, prefabs, controls, vars, on, requires })`。套件内着色器/数据用 `'@pot/kit/<名字>/shaders/x.frag'` 路径读取。

---

## 五、按需查阅的其他参考文件

- `references/api.md`：**仅在纯 DSL 和现成套件满足不了需求、需要在自定义积木的 `view` 或 `load` 里手写渲染、程序化网格、GLSL 着色器（`ctx.gfx`）、Canvas 2D 贴图、音频或底层服务时查阅**。
- `references/hot-reload.md`：热重载范围、回滚语义、`lastReload` 字段解读与泄漏检查。
- `references/pitfalls.md`：实战坑点库（含 Web 原生宿主与桌面版差异）。
- `references/unity-side.md`：Runner 获取与启动参数、手机联调及性能排查（`pot-dev perf` / `pot-dev profile`）。
- `templates/game/`：高层写法项目结构参考。

