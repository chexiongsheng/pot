# Runner、Unity 包与发布

## 包

| 包 | 内容 | 发布包含 |
|---|---|---|
| `com.pot.core` | PotRuntime（JS 环境、帧驱动、冷重启）、GameFS、PotScene、PotInput、PotBoot、`Resources/pot/core.cjs` | 是 |
| `com.pot.devtools` | PotDevClient（WebSocket 连接 Dev Server、命令转发、截图、虚拟输入）、`devtools.cjs`（含 sucrase 源码加载器、热重载） | 否 |
| `com.pot.runner-shell` | PotRunner（首页、状态条、F1 / 三指触摸面板）、GameSession（打开目录 / .potg / URL、文件监听、镜像同步、存档） | 否 |
| `com.pot.build` | 编辑器构建：导入游戏包、生成启动场景、BuildPlayer | 编辑器 |

依赖 Puerts 3.0.4 core + v8，放在 `third_party/puerts/`（`tools/install-puerts.ps1 -Source <含 core 和 v8 的目录>`）。

## Runner

- 获取预编译版（开发游戏推荐，无需 clone 仓库）：从 `https://github.com/chexiongsheng/pot/releases` 下载当前平台的最新版本压缩包并解压：
  - Windows（x64）：`PotRunner-<版本>-win64.zip` → `PotRunner.exe`
  - macOS（Universal）：`PotRunner-<版本>-macos.zip` → `PotRunner.app`（首次运行若被系统拦截，先执行 `xattr -dr com.apple.quarantine PotRunner.app`）
- 仓库内自建：`node js/devserver/cli.js runner --platform win64|macos|android|ios`（底层调 Unity `-batchmode -quit -projectPath runner -executeMethod RunnerBuild.BuildWin64` 等；不要加 `-nographics`）。
- 打开游戏：`PotRunner.exe <游戏目录|.potg|URL>`（macOS 为 `PotRunner.app/Contents/MacOS/PotRunner <同上>`）或 `-potOpen=<同上>`；无参数时显示首页（输入框 + 最近打开）。Dev Server 连上后也可 `pot-dev open <游戏目录>`。
- 来源：本地目录直接读并监听；`.potg` 解压到 `persistentDataPath/pot/installed/`，文件变化时重装；`http://…/files/<目录>/` 镜像到 `persistentDataPath/pot/mirror/` 并每秒轮询。存档在 `persistentDataPath/pot/saves/<id>.json`。
- Dev Server 地址：命令行 `-potServer=ws://ip:port/runner`（仅本次）> 面板中保存的地址 > `ws://127.0.0.1:7788/runner`。后台静默连接与重连，连不上不影响试玩。输入 `192.168.1.5` 会自动补全端口和路径。
- 手机连接时 Dev Server 所在电脑要放行端口，Android 需要允许明文 ws/http（Runner 已设置）。

## 发布构建

```powershell
Unity -batchmode -quit -projectPath <Unity 工程> -executeMethod Pot.Build.PotBuild.Build `
  -potGame=<游戏目录> -potOut=<输出路径，如 release\hello\Hello.exe> -potTarget=Win64
```

流程：`pot build` 产出 manifest.json + bundle.cjs + data → 复制到 `Assets/PotGame/Resources/pot-game` → 生成只含 PotBoot 的场景 → 生成 Puerts 必需文件 → BuildPlayer。也可在编辑器菜单 `pot/Build Game...` 执行。

## C# 侧的坑

- 原生积木（`packages/com.pot.core/Runtime/Native/`）：类加 `[Preserve, PotBlock("名字", Kit = "套件")]` 并实现 `IPotNativeBlock`；`Layout` 照抄 `pot blocks --name` 的 `layout`。逐句照 TS 翻译，运算顺序不能改（`a * b * c` 不写成 `a * (b * c)`），超越函数用 `PotMath`（与 V8、`dmath` 逐位一致），`Math.Max/Min` 用 `PotMath.Max/Min`（JS 的正负零语义）。改完用 `pot block verify` 验（verify 不看 `w.native`，缺省 `off` 时也会对比两种实现）。运行时缺省不用 C# 实现，要用时设 `w.native = 'auto'`。
- IL2CPP 会裁掉没被引用的引擎 API：从 JS 调 `UnityEngine.Time.realtimeSinceStartupAsDouble` 得到 null。JS 要用的 C# 方法放在我们自己的 `[Preserve]` 类里（如 `PotNative.Now()`）。

### 构建报 Puerts_il2cpp.cpp not found
- 原因：Puerts 的构建前检查要求 `Assets/Gen/Plugins/puerts_il2cpp/Puerts_il2cpp.cpp` 存在，Mono 后端也一样。
- 做法：构建前调用 `Pot.Build.PotBuild.EnsurePuertsGenerated()`（已由构建脚本保证）。

### 包里的 link.xml 不生效
- 原因：Unity 只读取 Assets 下的 link.xml。
- 做法：构建时复制到 `Assets/PotGame/link.xml`（已由构建脚本保证）。JS 通过反射访问的 C# 类型都要在 link.xml 中保留或标 `[Preserve]`。

### 在后台线程调用 Unity API 报错
- 原因：WebSocket 收发在线程池，`Application.platform` 等只能在主线程调用。
- 做法：线程间只传字符串，命令统一在主线程 Update 中处理。

### JS 回调 C# 时的日志死循环
- 原因：JS 日志写 Debug.Log，devtools 又订阅 Unity 日志转发给 Dev Server。
- 做法：`PotHost.InJsLog` 标记，转发时跳过 JS 自己产生的日志（已由框架保证）。

### -nographics 下截图失败
- 现象：screenshot 返回“当前没有图形设备”。属于预期行为，需要截图时不要带 `-nographics`。

## 渲染（URP）

- Runner 使用 URP + Linear + HDR。`PotRender.cs` 负责天空、雾、湿润与积水、平面反射、SSAO、画质；雨丝、粒子迸发、调色与 bloom 等内置后处理由运行时用 gfx 实现（`js/runtime/src/effects/`）。Unity 不再有雨丝和粒子的实现，gfx 不可用时它们不画；只有后处理在 gfx 不可用时退回 URP Volume。`PotLit.shader`、`PotUnlit.shader` 在 core 的 `Resources/pot/` 下。
- 每个对象的参数（贴图、tiling、湿润、自发光等）走 MaterialPropertyBlock，材质只按 mode 共享一份，避免几千个材质实例。
- SSAO 等 URP 内部类型（`ScreenSpaceAmbientOcclusion` 的设置类）是 internal，只能反射设置；升级 URP 版本后要先验证。
- 天空的环境反射探针按脚本刷新（`cullingMask = 0` 只拍天空），改天空参数后自动重拍。
- 新增后处理参数：在 `js/runtime/src/effects/post.ts` 的 `PostConfig`、`applyPost`、对应 uniform 与着色器里加 → JS `PostOptions` 加类型，颜色字段在 `post()` 里经 `rgb()` 转换；只有要回退到 URP 时才同步 `PostCfg`。

## 性能排查

先量再改，改完在同一状态下复测。CLI 与 MCP 同名：`pot-dev perf` / `pot_perf`、`pot-dev profile` / `pot_profile`。

1. 固定测量状态：同一场景、同一位置和朝向（用 `pot-dev eval` 设玩家的 pos、yaw 后暂停游戏），激活 Runner 窗口。暂停只停游戏时钟，宿主帧照常跑，两个命令都按宿主帧统计。
2. `pot-dev perf 3`：帧间隔、JS tick（其中 UI 提交单列）、tick 之外的时间，各给均值、p50、p95、最大值；附宿主快照（分辨率、画质、帧率上限、vSync、GPU 与图形 API、窗口焦点、PotGfx 帧统计、inspector 端口）和判读提示。
3. 按提示分流：
   - 帧率已到上限（targetFrameRate 60 或 vSync）：fps 不再能反映优化，比较 `tickMs`。
   - JS tick 占帧时间一半以上：用 `pot-dev profile` 找 JS 热点。
   - JS 占比低：开销在 C# 和渲染，用 Unity Editor 的 Profiler 看 `PotGfx.*` 等采样；gfx 行的 draw 数和取原生指针次数是线索。
4. `pot-dev profile 3 [--focus <函数名或源文件>] [--top 25] [--out x.cpuprofile]`：
   - 需要 Runner 以 `-potJsDebug=9229`（或环境变量 `POT_JS_DEBUG=9229`）启动，端口只在启动时生效。`pot-dev status` 的 `runner.jsDebugPort` 和 `runner.address` 是缺省连接目标，连不上时用 `--inspect <端口>`、`--host <IP>` 指定。同一时间只能有一个调试器连 inspector，先关掉 Chrome DevTools。
   - `(program)` 是 JS 之外的时间（C#、渲染、等待），不算 JS 热点。`ms/帧` 按同期 perf 的帧数折算。
   - “自身耗时”找最贵的叶子；“包含耗时”看哪条调用路径贵；“库内耗时”把 cordis、vendor、Puerts 胶水的耗时归到最近的项目函数，用来找是谁触发了库开销；`--focus` 给出匹配函数的直接调用方和三层调用链。
   - `core.cjs:行` 后面括号里是 esbuild 分段对应的源文件；游戏代码直接显示 `xxx.ts:行`。
   - 生成的 `.cpuprofile` 可拖进 Chrome DevTools 的 Performance 面板看火焰图。
5. 改运行时代码后：`js` 下 `npm test`（会重新打包 core.cjs）→ 关掉 PotRunner 重建 Runner → 回到同一状态复测，对比 `tickMs` 和目标函数的 `ms/帧`。只改游戏代码时热重载即可，不用重建。
