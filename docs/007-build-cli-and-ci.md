# 007 仓库构建、CLI 命令、插件与 CI 发布汇总

本文面向框架维护者、需要本地手动构建 Runner / 原生插件 / 发布包的开发者，以及排查 CI 流水线时查阅。

若只是使用 pot 开发游戏，无需 clone 本仓库，直接安装 `pot-dev` npm 包并从 [GitHub Releases](https://github.com/chexiongsheng/pot/releases) 下载 `pot-game-dev` Skill 与对应平台的 Runner 即可（见根目录 `README.md`）。

---

## 1. 仓库目录结构

| 目录 | 内容 |
|---|---|
| `packages/` | Unity 包：`com.pot.core`、`com.pot.devtools`、`com.pot.runner-shell`、`com.pot.build` |
| `runner/` | Runner Unity 工程 |
| `player/` | 通用发布壳工程（core + build + Puerts + URP），无需按游戏新建 Unity 工程 |
| `js/` | `@pot/core` 运行时、`devtools`、Web 原生宿主、仓库构建 CLI（`js/devserver/`）、单元测试 |
| `js/pot-dev/` | 独立发布的 `pot-dev` npm 包源码（游戏开发 CLI、Dev Server、MCP Server、打包与检查） |
| `kits/` | 官方玩法与风格套件（`topdown`、`fps`、`realistic`、`harbor`、`mech`） |
| `native/pot_gfx/` | 运行时着色器原生插件 C++ 源码（D3D11 / Metal / GLES3 / WebGL2） |
| `games/` | 内置示例游戏（`hello`、`hello-tsx`、`quiz-tsx`、`levels-tsx`、`lobby-tsx`、`saltline` 等） |
| `skills/pot-game-dev/` | AI 游戏开发 Skill（随 Release 打包为 `pot-game-dev-<版本>-skill.zip`） |
| `tools/` | 辅助脚本（`install-puerts.ps1`、`build-pages.js` 等） |

---

## 2. 本地环境与插件构建

基础环境：Node 22（发布 npm 包的 workflow 使用 Node 24）、Unity（本地 `2022.3`；CI 使用 `6000.6.8f1`）、Puerts `3.0.5`（`Core` + `V8` + `Webgl`）。

### 2.1 安装 Puerts 插件

`third_party/puerts/` 不入库。从 [Puerts Releases](https://github.com/Tencent/puerts/releases) 下载 `Unity_v3.0.5` 的三个包并解压到同一目录（包含 `core/`、`v8/`、`webgl/`）：

- `PuerTS_Core_3.0.5.tar.gz`
- `PuerTS_V8_3.0.5.tar.gz`
- `PuerTS_Webgl_3.0.5.tar.gz`

> 注意：`player/` 工程的 `manifest.json` 引用了 `com.tencent.puerts.webgl`，即便只构建 Win64 或 macOS 包，本地也必须安装 `webgl/`，否则 Unity 解析包时会失败。

执行安装脚本（会自动复制包到 `third_party/puerts/` 并为 `webgl/Cli/Javascripts~` 安装依赖）：

```powershell
powershell -File tools/install-puerts.ps1 -Source <含 core/v8/webgl 的目录>
```

### 2.2 构建 JS 运行时并跑测试

```powershell
cd js
npm install
node scripts/build.js
npm test
# 等价于：node --expose-gc --test "test/*.test.js"
cd ..
```

`node scripts/build.js` 会构建并输出：

- `packages/com.pot.core/Runtime/Resources/pot/core.cjs` 与 `js/dist/core.cjs`
- `packages/com.pot.devtools/Runtime/Resources/pot/devtools.cjs` 与 `js/dist/devtools.cjs`
- `js/dist/web.js`（Web 原生宿主运行时）
- `packages/com.pot.core/Runtime/Resources/pot/kits.json`（内置套件打包给 Runner 使用）

### 2.3 构建原生图形插件 `pot_gfx`

`pot_gfx` 为 Runner 和发布包提供运行时 GLSL ES 3.10 编译与渲染能力，编译产物不入库（`.meta` 入库）。CMake 通过 `FetchContent` 自动拉取 `glslang`（`15.0.0`）与 `SPIRV-Cross`（`vulkan-sdk-1.4.304.0`），无需手动 clone 到 `third_party/`。

执行 `runner` 或 `release` 构建前会自动按需检查对应平台产物，缺了才编译；修改过 `native/pot_gfx/src/` 后需带 `--force` 强制重建：

```powershell
node js/devserver/cli.js native --platform win64 --force --unity <Unity.exe>
node js/devserver/cli.js native --platform webgl --force
node js/devserver/cli.js native --platform macos --force --unity /Applications/Unity/Hub/Editor/<版本>/Unity.app
node js/devserver/cli.js native --platform android --force --unity <Unity.exe>
node js/devserver/cli.js native --platform ios --force --unity /Applications/Unity/Hub/Editor/<版本>/Unity.app
```

各平台产物与工具链要求：

| 平台 | 产物路径（位于 `packages/com.pot.core/` 下） | 图形后端 | 构建方式与依赖 |
|---|---|---|---|
| `win64` | `Plugins/Windows/x86_64/pot_gfx.dll` | D3D11 | Windows 上 CMake + Visual Studio C++（x64） |
| `macos` | `Plugins/macOS/pot_gfx.bundle` | Metal | macOS 上 CMake + Xcode clang，arm64+x86_64 通用包，必须能找到 Unity 自带 `IUnityGraphicsMetal.h`（通过 `--unity`） |
| `webgl` | `Plugins/WebGL/pot_gfx/*.cpp\|*.h` | GLES3 / WebGL2 | 由 `node native/pot_gfx/sync-webgl.js` 同步源码，Unity 构建 WebGL 时由 Emscripten 编译 |
| `android` | `Plugins/Android/arm64-v8a/libpot_gfx.so` | GLES3 | CMake + Unity 自带 Android NDK + Ninja 精简构建（不含 glslang 编译器） |
| `ios` | `Plugins/iOS/libpot_gfx.a` | Metal | macOS 上 CMake（`CMAKE_SYSTEM_NAME=iOS`，最低 iOS 13.0）+ Xcode iPhoneOS SDK + `libtool` 合并静态库 |

细节约定（着色器缓存、绕序、离线调试工具 `pot_shaderc` 等）见 `native/pot_gfx/README.md`。

### 2.4 内置中文字体（可选）

WebGL 无法读取系统字体，发布包需要内置中文字体子集。可通过环境变量 `POT_FONT` 指定字体路径（CI 中自动下载 `NotoSansSC-Regular.otf`），或在游戏 `manifest.json` 的 `release.font` 中指定。

---

## 3. CLI 命令汇总

CLI 拆分为两部分：面向游戏开发的独立 npm 包 `pot-dev`，以及仅在仓库内使用的构建发布入口 `js/devserver/cli.js`。

### 3.1 游戏开发 CLI：`pot-dev`（别名 `pot`）

安装方式：`npm install -g pot-dev`（仓库内调试可直接运行 `node js/pot-dev/cli.js ...`）。

| 命令 | 说明 |
|---|---|
| `pot-dev init [目录] [--id <id>] [--name <名>] [--version 0.1.0] [--api-version 0.1] [--plugin game] [--force] [--skip-kits] [--skip-types]` | 新建独立 pot 游戏项目（别名 `new`/`create`；缺必填项时交互询问），生成 `manifest.json`、`tsconfig.json`、默认 `src/plugins/game.tsx` 与 `data/coins.json`，按当前 `pot-dev` 自身版本号从 GitHub Releases 下载对应版本的 kits 到 `.pot/kits/`、Runner API `.d.ts` 到 `.pot/types/`，并生成 `.pot/tsconfig.base.json` 与 `.pot/types.d.ts` |
| `pot-dev kits update [游戏目录] [--kits-url <URL>]` | 按当前 `pot-dev` 版本号从 GitHub Releases 重新下载/更新对应版本的官方 kits 到 `.pot/kits/` 并刷新 `.pot/tsconfig.base.json` |
| `pot-dev types update [游戏目录] [--types-url <URL>]` | 按当前 `pot-dev` 版本号从 GitHub Releases 重新下载/更新对应版本的 Runner API `.d.ts` 到 `.pot/types/` 并刷新 `.pot/tsconfig.base.json` |
| `pot-dev run [游戏目录\|.potg\|URL] [--port 7788] [--reset] [--no-dev] [--js-debug 9229] [--wait]` / `run install\|status\|stop\|path` | 按当前 `pot-dev` 版本号自动下载并缓存对应平台 Runner 到公共目录 `~/.pot/runners/<版本>/`（跨游戏共享，可用 `POT_RUNNER_CACHE` 覆盖）；默认自动拉起/复用后台 Dev Server 并运行游戏、等待连接就绪后立即返回 JSON |
| `pot-dev dev [--daemon \| start \| stop \| status] [--port 7788] [--root 目录]` | 启动/管理 Dev Server（AI ↔ Runner 通道；加 `--daemon` 或 `dev start` 后台启动并立即返回，`dev stop` 停止；`/files/` 提供 `--root` 下的文件给手机 Runner） |
| `pot-dev open <游戏目录\|.potg\|URL> [--reset]` | 让已连接的 Runner 打开/切换游戏（`--reset` 清空存档） |
| `pot-dev restart [--reset]` | 冷重启当前游戏（默认保留 state；`--reset` 清空 state 和存档） |
| `pot-dev check <游戏目录>` | 自动维护 `.pot/tsconfig.base.json`，执行试打包、可移植全局对象检查、`defineGame` 无画面求值、生成 `.pot/types.d.ts` 与 `tsc` 类型检查 |
| `pot-dev types <游戏目录>` | 仅生成 `.pot/tsconfig.base.json` 与 `.pot/types.d.ts` |
| `pot-dev test [游戏目录] [测试文件或关键字] [--filter <过滤>] [--verbose] [--update]` | 在无画面宿主上运行 `tests/*.json` 输入脚本（没有脚本时跑冒烟）；支持单测过滤、`--verbose` 输出终态 `vars`/实体/日志、`--update` 写回 World 哈希 |
| `pot-dev record start [--reset]` / `record stop <文件.json> [--name 名字]` | 在 Runner 中录制操作并保存为 `pot-dev test` 脚本 |
| `pot-dev blocks [关键字] [--kit 套件1,套件2] [--name 名1,名2] [--dir 游戏目录] [--json]` | 列出系统级、套件与游戏自写的积木、预制件、界面标签、内置节点；`--kit` / `--name` 可批量查看 `props` 默认值与 `state`（不依赖 Runner） |
| `pot-dev eject --kit <名字> [游戏目录]` | 把官方套件源码与资源复制进游戏 `src/kits/<名字>/` 并改写 import |
| `pot-dev build <游戏目录> <输出目录>` | 发布构建（`manifest.json` + `bundle.cjs` + `data/`） |
| `pot-dev pack <游戏目录> [输出.potg]` | 打包为单文件 `.potg`，Runner 可直接打开安装试玩 |
| `pot-dev web <游戏目录> [输出目录]` | 构建 Web 原生静态站点（`index.html`、`pot-web.js`、`game.js`，缺省 `<游戏目录>/.pot/web`），不经 Unity |
| `pot-dev release [游戏目录] [--platform win64\|macos\|android\|webgl\|ios[,…]] [--unity <路径>] [--out <目录>] [--repo <目录>]` / `release prepare\|status\|path` | 多平台独立出包：自动按当前 `pot-dev` 版本号下载并缓存同 tag（`v<版本>`）的 `pot` 仓库到 `~/.pot/repos/<版本>/`，准备 `js/` 依赖与 Puerts 后转发调用该仓库的 `js/devserver/cli.js release` 通过本机 Unity `-batchmode` 打包（缺省输出到 `<游戏目录>/.pot/release/<平台>/`） |
| `pot-dev mcp [--port 7788]` | 以 stdio MCP Server 暴露全部调试工具（`pot_status`、`pot_open`、`pot_check`、`pot_logs`、`pot_state`、`pot_input`、`pot_screenshot`、`pot_perf`、`pot_profile` 等） |
| `pot-dev status` | 查看 Runner 连接状态、当前游戏与 `lastReload` 结果 |
| `pot-dev logs [--follow] [--since <sn>] [--level error]` | 读取或跟踪 Runner 日志 |
| `pot-dev reload <单元...>` | 手动热重载指定单元 |
| `pot-dev eval <代码>` | 在 Runner JS 环境中执行调试表达式 |
| `pot-dev state [keys\|get\|set\|reset] [key] [json]` | 查看或修改持久化 state |
| `pot-dev query [info\|objects\|data\|cache\|modules\|world\|tree] [参数]` | 查询场景对象、World、实体树、数据与模块状态 |
| `pot-dev world set <key路径> <补丁JSON> [--mount game] [--save]` / `clear` / `list` | 运行期修改实体属性；`--save` 写入 `data/overrides.json` |
| `pot-dev block verify <积木> [--test tests/x.json] [--steps 600] [--tolerance 1e-9]` | 对比官方积木的 TS 与原生 C# 实现并输出精度与耗时 |
| `pot-dev plugins` / `pot-dev leaks` | 查看已挂载单元与场景对象/定时器泄漏计数 |
| `pot-dev time [get\|pause\|resume\|step\|scale] [n]` | 控制系统时钟（`step n` 暂停并推进 `n` 个固定步） |
| `pot-dev input axis\|key\|text\|clear ...` | 向 Runner 注入轴、按键或文本输入（`text` 支持 `\n`、`\b`） |
| `pot-dev screenshot [输出.png] [宽度]` | 截取 Runner 画面 |
| `pot-dev perf [秒=3] [--json]` | 采集帧率、帧间隔、JS tick 与 UI 提交耗时及宿主快照 |
| `pot-dev profile [秒=3] [--focus ...] [--top 25] [--out profile.cpuprofile] [--inspect 9229] [--host IP] [--json]` | 连接 Runner 的 V8 Inspector 采集 JS CPU Profile（Runner 需以 `-potJsDebug=9229` 启动） |

手机联调：在手机 Runner 面板（F1 / 三指触摸）里填写电脑的 `IP:7788`，之后 `pot-dev open <游戏目录>` 会让手机从 `http://<电脑IP>:7788/files/<目录>/` 镜像游戏并每秒轮询同步；也可以在 Runner 首页直接输入该 URL。

### 3.2 仓库构建与发布 CLI：`node js/devserver/cli.js`

仅在 pot 仓库内使用，负责 Unity 工程暂存、Runner 编译、原生插件构建与多平台出包：

| 命令 | 说明 |
|---|---|
| `node js/devserver/cli.js build <游戏目录> <输出目录>` | 发布构建（复用 `pot-dev` builder） |
| `node js/devserver/cli.js pack <游戏目录> [输出.potg]` | 打包 `.potg`（复用 `pot-dev` builder） |
| `node js/devserver/cli.js web <游戏目录> [输出目录]` | 构建静态网页（复用 `pot-dev` web） |
| `node js/devserver/cli.js stage <游戏目录> <暂存目录>` | 只生成暂存目录（`game/` + `release.json` + 图标），供 Unity 菜单 `pot/Build Game` 使用 |
| `node js/devserver/cli.js release <游戏目录> [--platform win64\|android\|webgl\|macos\|ios[,…]] [--unity <路径>] [--out <目录>]` | 自动编译 TS、检查原生库、暂存并调用 Unity `-batchmode` 用 `player/` 工程打包；`ios` 产出 Xcode 工程 |
| `node js/devserver/cli.js runner [--platform win64\|android\|macos\|ios[,…]] [--unity <路径>] [--out <目录>]` | 用 `runner/` 工程构建 Runner，默认输出 `release/runner/<平台>/PotRunner.exe\|.apk\|.app`（`ios` 为 Xcode 工程） |
| `node js/devserver/cli.js native [--platform win64\|webgl\|android\|macos\|ios[,…]] [--force] [--unity <路径>]` | 检查或构建原生插件 `pot_gfx` |

---

## 4. 手动构建 Runner、游戏与 Pages

### 4.1 构建与试玩 Runner

不要给 Unity 传入 `-nographics`，否则内置着色器不会编译（运行画面会变洋红）。

```powershell
# 推荐：通过 CLI 自动检查 pot_gfx 并调用 Unity 构建
node js/devserver/cli.js runner --platform win64 --unity "D:\...\Unity.exe"

# 或直接调用 Unity Editor
Unity -batchmode -quit -projectPath runner -executeMethod RunnerBuild.BuildWin64
```

试玩（无需 Dev Server，改 `src/**/*.ts|tsx`、`data/*.json` 自动热重载；不带参数启动则显示首页）：

```powershell
release/runner/win64/PotRunner.exe games/hello
# 若用 RunnerBuild.BuildWin64 直接构建，产物在 runner/Builds/Win64/PotRunner.exe
```

### 4.2 手动发布游戏 App

自动编译 TS、读取 `manifest.json` 配置并调用 Unity 批处理（无需打开编辑器），产物默认输出在 `release/<游戏名>/<平台>/`：

```powershell
node js/devserver/cli.js release games/saltline --platform win64
node js/devserver/cli.js release games/saltline --platform win64,android,webgl
# 可选指定 Unity 与输出目录：--unity "D:\...\Unity.exe" --out D:\build\saltline
```

`manifest.json` 发布字段、包名与图标规范、平台限制见 [003 自动发布打包](003-release.md)。

### 4.3 手动构建静态 Pages 站点

`tools/build-pages.js` 会把 `games/` 下全部游戏汇总为静态站点（`<游戏>/` 为 Web 原生宿主版本，`<游戏>_unity/` 为 Unity WebGL 版本）：

```powershell
# 只构建 Web 原生版本（不需要 Unity）
node tools/build-pages.js --out site --skip-unity

# 同时构建 Web 原生 + Unity WebGL
node tools/build-pages.js --out site --unity "D:\...\Unity.exe"
```

---

## 5. CI 与自动发布流程

### 5.1 `build & publish`（`.github/workflows/ci.yml`）

- **触发方式**：
  - `push` 到 `master`（命中 `games/**`、`packages/**`、`player/**`、`runner/**`、`native/**`、`js/**`、`tools/build-pages.js`、`tools/install-puerts.ps1`、`tools/puerts-patches/**`、`.github/workflows/ci.yml`）。
  - `workflow_dispatch` 手动触发，支持三个输入：
    - `release`：布尔开关（默认 `false`）。勾选后执行完整构建，并直接采用 `js/pot-dev/package.json` 的 `version` 发布 GitHub Release `v<version>`（与 `pot-dev` npm 包、Skill、Runner、kits、Runner API `.d.ts` 严格版本锁定）。
    - `games`：逗号分隔的游戏目录名，只作用于桌面端（Win64 / macOS）；留空则跳过游戏桌面版，只构建 Runner。GitHub Pages 不受此项影响，始终发布全部游戏。
    - `target`：`default` / `web` / `all`。判定顺序：勾选了 `release` → `all`；手动选了 `web`/`all` → 按选择；否则读仓库变量 `POT_CI_TARGET`；未设置时默认 `web`。
- **并发与授权**：Unity Personal 授权同一时间只能激活一台机器，因此 `all` 走全局串行组 `unity-license`，`web` 走独立组 `pages-web`。
- **各 Job 职责**：
  1. `plan`：计算构建目标 `web` 或 `all`；勾选 `release` 时读取 `js/pot-dev/package.json` 的 `version`，立即校验版本号格式与 Release 查重并输出 `release` 与 `version`。
  2. `pages-web`（`target == web`，`ubuntu-latest`）：`js/` 下 `npm ci` + `node scripts/build.js` → `node tools/build-pages.js --out site --skip-unity` → 上传并部署 GitHub Pages（带重试，规避 Pages 产物最终一致性）。
  3. `build`（`target == all`，`windows-2022`）：下载并安装 Puerts `3.0.5`（`Core`/`V8`/`Webgl`）→ 下载 `NotoSansSC-Regular.otf` 写入 `POT_FONT` → 构建 JS 运行时 → 同步 WebGL `pot_gfx` 源码 → 安装 Unity `6000.6.8f1`（`windows-il2cpp`、`webgl`）并激活授权 → 安装微软官方 VC++ 2010 运行时（补齐 Unity `OpenRL.dll` 所需的 `MSVCP100.dll`）→ `--force` 编译 `pot_gfx.dll` → 构建 Win64 Runner 与指定游戏 → 构建 Pages（Web 原生 + Unity WebGL）→ 打包 `PotRunner[-<版本>]-win64.zip` 等上传 artifact。
  4. `build-macos`（仅勾选 `release` 且 `build` 成功后运行，`macos-latest`）：待 Windows job 归还 Unity 授权后执行；同样安装 Puerts 与字体、构建 JS 运行时、安装 Unity（`mac-il2cpp`）并激活授权 → `--force` 编译 Metal 版 `pot_gfx.bundle` → 构建 macOS Universal Runner 与指定游戏 → 使用 `ditto -c -k --sequesterRsrc --keepParent` 打包 `PotRunner-<版本>-macos.zip`（保留 `.app` 内符号链接与权限）上传 artifact。
  5. `release`（仅勾选 `release` 且 `build`、`build-macos` 均成功后运行，`ubuntu-latest`）：签出仓库 → 下载全部 `pot-*` artifact 到 `dist/` → 运行 `node js/scripts/stamp-skill.js --version "$VERSION"` 将 `skills/pot-game-dev/SKILL.md` 中的版本占位符（`0.1.0`）替换为当前版本号并打包为 `dist/pot-game-dev-<版本>-skill.zip` → 将 `kits/` 打包为 `dist/pot-kits-<版本>.zip` → 运行 `node js/scripts/build-types.js --out types` 生成并打包 `dist/pot-types-<版本>.zip` → 调用 `gh release create "v<版本>" dist/*.zip` 发布 GitHub Release。
  6. `deploy`：将 `build` 产出的 Pages 产物部署到 GitHub Pages（带重试）。
- **仓库配置要求**：
  - Secrets：`UNITY_USERNAME`、`UNITY_PASSWORD`。
  - Settings → Pages → Source 选择 `GitHub Actions`。

### 5.2 `pot-dev` npm 自动发布（`.github/workflows/npm_publish.yml`）

- **触发方式**：
  - GitHub Release 发布时（`release: [published]`）。
  - `workflow_dispatch` 手动触发。
  - `push` 到 `master` 且改动了 `js/pot-dev/**`、`js/runtime/**`、`js/devtools/**`、`kits/**` 或本 workflow 文件。
- **发布条件**：
  - `push` 触发时使用 `EndBug/version-check@v3` 检测 `js/pot-dev/package.json` 的 `version` 是否递增；
  - `release` 或 `workflow_dispatch` 触发时，通过 `npm view "pot-dev@<version>" version` 确认该版本尚未在 npmjs 发布。
- **构建与认证**：
  - 使用 Node 24 与 npm Trusted Publishing（`id-token: write`，在 npmjs 包设置中绑定本仓库与 `npm_publish.yml`，无需长期 `NPM_TOKEN`）。
  - 先在 `js/` 执行 `npm ci` 与 `node scripts/build.js`，再在 `js/pot-dev/` 执行 `npm ci`、`npm run build`（运行 `scripts/prepare.js` 将 `dist/` 与兜底 `kits/` 复制到 `assets/`；`.d.ts` 不再打进 npm 包，改为随 Runner 在 GitHub Release 发布）并执行 `npm publish`。
