# 006 发 App 时让 Unity 宿主比 WKWebView 更有性能优势

状态：讨论结论 + 第 1 项已施工并实测（Windows）。后续在 Mac 上验证 iOS 时从这份文档接手。

相关文档：004 第 6.4 节（每步执行顺序）、第 7 节（多实现与跨语言约束）、第 15.10 节（World 的表现）、第 20 节（Web 原生宿主）、第 22 节（Unity gfx 宿主性能，含 saltline 测量机位）。

## 1. 问题

同一份游戏（DSL + 套件 + TS）既能用 Unity 宿主发布（Puerts + V8，IL2CPP），也能用 Web 原生宿主发布（WebGL2 + `js/dist/web.js`）。发 App 时，Web 原生宿主可以套一个轻量壳（iOS 用 WKWebView，Android 用 WebView）。

要回答的问题：**怎样调整框架，使得发 App 时 Unity 宿主在性能上明显优于“Web 原生宿主 + WKWebView”**。约束：

- 两个宿主表现一致：同样的 DSL 和套件，玩法结果一致，画面观感一致。
- 项目未发布，框架、API、DSL 都可以大改。
- World 继续由 TS 持有。存档、热重载保状态、录制回放、`pot test`、Node 权威服务器、帧同步哈希都依赖这一点，所以 C# 只能做加速器，不能拥有一部分 World。

被否定的方向（记下理由，免得重复讨论）：

- MonoBehaviour 式的 C# 原生积木（挂到 GameObject，由原生驱动 tick，积木之间用事件耦合）：会把 World 的所有权拆到两种语言，存档、回放、哈希、Web 等价性都要重做，不成立。原生积木保留现在的“TS 驱动、C# 批量加速”形式，而且粒度必须大，`MoveTopdown.cs` 这种计算量放 C# 不划算（打包、跨桥、解包的固定成本比计算本身还贵）。
- Rust/C++ 可移植核心（同时编出 Unity 插件和 wasm）：解决的是两宿主一致和全平台加速，两边一起变快，对“Unity 比 WebView 更快”没有帮助，甚至缩小差距。只在后面作为补短板手段。

## 2. 结论

一帧的耗时分四层：

| 层 | Unity（iOS） | WKWebView（iOS） |
|---|---|---|
| JS 逻辑 | Puerts V8 无 JIT（jitless），约慢 3 到 5 倍 | JavaScriptCore 有 JIT |
| 跨语言桥 | 要付（空调用约 0.015µs，贵的是逐步打包和搬运数据） | 没有 |
| 引擎侧（剔除、合批、动画、粒子、提交） | 原生 C++，Jobs、Burst、独立渲染线程 | 全在 JS 主线程 |
| GPU | 相当 | 相当 |

Android 上两边的 JS 都有 JIT，差别主要在引擎侧。

所以 Unity 要赢只有一条路：**每帧在 JS 里做的工作尽量少，并且不随实体、粒子、动画数量增长；持续性的逐帧工作交给宿主**。同样的工作在 Web 上还是 JS 做，成本不变；在 Unity 上变成原生代码、多线程或 GPU。

当前实现正好反过来：`js/runtime/src/world/view.ts` 的 `_sync` 每个渲染帧在 JS 里遍历全部实体，做位置插值、欧拉角转四元数、球面插值、填 10 个 float，然后 Unity 的 `PotScene.SetTransforms` 在主线程逐个写 Transform。这正是 iOS 上 Unity 最吃亏的形态。

## 3. 五项调整

1. **插值交给宿主，只提交变化**（本文第 4 节，已施工）：JS 只在位姿变化时提交两步的位姿，渲染帧之间的插值由宿主做。不动的实体 JS 成本接近零；屏幕 120Hz、模拟 60Hz 时 JS 的变换工作量至少减半。
2. **声明式表现驱动**：表现层不进 World，不需要存档、同步、回放，所以“挂上去由原生 tick”在表现层成立。DSL 增加 `spin`、`bob`、`tween`、`follow`、骨骼动画、程序动画等声明，要求是“时间和参数的纯函数”，两个宿主算出的姿态一致。Unity 用 C# 组件或 Job，Web 用 JS。
3. **粒子和特效下沉**：`js/runtime/src/effects/particles.ts` 现在逐粒子在 JS 里算。DSL 只描述发射参数，Unity 用 ParticleSystem 或 VFX Graph，Web 用 JS 或 WebGL2 transform feedback。只要求观感一致。
4. **渲染提示进 DSL**：`static`、`instanced`、`lod` 等。Unity 对应静态合批、GPU Resident Drawer、遮挡剔除、LOD Group；Web 能做多少做多少。
5. **JS 移到子线程**（收益最大、改动最大）：引擎调用全部改成命令缓冲，同步读回（射线、屏幕坐标、拾取）改为基于上一帧快照或延迟一帧。Puerts 的 JsEnv 放到工作线程跑模拟，主线程只消费命令并渲染。JS 卡顿或 GC 不再让渲染掉帧，WKWebView 做不到。前提是实测 Puerts 能在子线程创建和运行 JsEnv。

这些调整只动表现层，模拟层不变，World 哈希、存档、回放、联机都不受影响；表现层用截图对比守住观感一致。

调整后的预期：

| 场景 | Unity 对比 WKWebView |
|---|---|
| 轻量游戏（几十个物体） | 看不出差别，WebView 包体小得多 |
| 大量动态物体、特效、动画 | Unity 明显领先，JS 成本不随数量增长 |
| 帧稳定性、120Hz、发热 | Unity 领先（需要第 5 项） |
| 玩法逻辑重（逐帧大量 TS 计算） | iOS 上仍是 WKWebView 快，改不了；只能靠 DSL 压低逐帧 TS 量，或把重计算做成原生服务 |

建议顺序：先第 1 项并在 iOS 真机上量；差距明显再做第 2、3 项；第 5 项最后做，先实测 Puerts 子线程能力。

## 4. 第 1 项：宿主插值 + 只提交变化

### 4.1 现状

- 每个模拟步开始时，World 把每个实体的 `pos`、`rot` 快照进 `w.prev`（`world.ts` 的 `_step`）。暂停状态清空 `prev`（插值的上一步等于当前）。
- 每个渲染帧 `view.frame()` 末尾 `_sync()`：对全部实体按 `clock.fixedAlpha` 插值位置、球面插值旋转、缩放乘以对象创建时的缩放，写进复用的 `Float32Array`，调一次 `scene.setTransforms`。
- 一帧只调用一次 `setTransforms`（`world-view.test.js`、`scene-batch.test.js` 守着）。

### 4.2 新协议

Host 引擎增加两个可选方法（`js/runtime/src/host.ts`）：

```ts
/** 登记插值目标：data 每个对象 20 个 Float32，前 10 个是本步位姿（位置、四元数、缩放），后 10 个是上一步位姿（缩放不插值）。
 *  step 为 true 表示新的模拟步：登记前，表里没出现在本次名单里的对象改为静止（上一步位姿 := 本步位姿）。 */
setTransformTargets?(ids: ArrayBuffer, data: ArrayBuffer, count: number, step: boolean): number
/** 按 alpha 写入全部插值目标的世界位姿；写完后上一步等于本步的对象移出表。返回表里剩余的对象数 */
interpolate?(alpha: number): number
```

语义要点：

- 宿主维护一张“插值目标表”（对象 id → 本步位姿、上一步位姿），按登记顺序写入（世界空间）。
- 每个渲染帧 JS 最多调用一次 `setTransformTargets`，然后调用一次 `interpolate(alpha)`。表空且本帧没有登记时两者都不调。
- `interpolate` 写入 `pos = lerp(prev, cur, alpha)`、`rot = slerp(prevQ, curQ, alpha)`（取短弧，cos ≥ 0.9995 时线性后归一，与 `slerpQuaternion` 同式）、`scale = cur`。对象已销毁时跳过并移出表。
- 对象的位姿被写成“上一步 = 本步”后就是静止的，写完即移出表，之后不再有任何开销。

JS 侧（`view.ts`）：

- 每个对象记住上次登记的实体位姿（pos、rot、实体缩放）和上一步位姿。每帧只做数值比较（每实体 9 到 15 个数），不算四元数、不填缓冲。
- 需要登记的对象：新建的对象；实体的 pos、rot、scale 与上次登记不同；`prev` 与上次登记不同（例如停下来的那一步，`prev` 追上了 `pos`）。
- 新的模拟步（World 的步序号变了）时 `step = true`，宿主把没登记的旧目标收敛到本步位姿。这样“上一步在动、这一步停了”的实体不需要 JS 再提交一次。
- 宿主不实现这两个方法时（Node 测试宿主、headless、旧 Runner），走原来的 `_sync`，行为完全不变。

### 4.3 实现分工

| 位置 | 改动 |
|---|---|
| `js/runtime/src/host.ts` | `Engine.setTransformTargets?`、`Engine.interpolate?` |
| `js/runtime/src/scene.ts` | `scene.canInterpolate`、`scene.setTransformTargets(ids, data, { count, step })`、`scene.interpolate(alpha)` |
| `js/runtime/src/world/world.ts` | 步序号（每次 `_step` 加一，暂停状态也加），给表现层判断“新的一步” |
| `js/runtime/src/world/view.ts` | `_sync` 分成两条路径：宿主插值（变化检测 + 登记）和原路径（回退） |
| `js/runtime/src/web/scene.ts`、`web/host.ts` | Web 宿主实现同样的表（JS 循环，但只遍历在动的对象） |
| `js/runtime/src/unity.ts` | 映射到 `PotScene.SetTransformTargets`、`PotScene.Interpolate` |
| `packages/com.pot.core/Runtime/PotScene.cs` | C# 插值表；IL2CPP 编成原生代码的紧凑循环，缓存 `Transform[]`，写入用 `SetPositionAndRotation` 与 `localScale` |

Burst：工程目前没有 `com.unity.burst` 包。第一版不引入新包，C# 循环由 IL2CPP 编成原生代码（已经比 iOS 上 jitless V8 快一个数量级）。

Job 也不用，原因有两个：所有表现对象都挂在 `PotWorld` 同一个根下面，`IJobParallelForTransform` 按层级根分配批次，一棵树干不了并行；工程也没有 Burst 包，无 Burst 的 Transform 访问不会快多少。所以 C# 端是一次紧凑循环，配 `Transform[]` 缓存（每个槽一个），省掉每帧的字典查表和 `.transform` 取值。真需要并行时再谈，属于纯 C# 侧优化，不影响协议。

C# 表与 JS 表的差异：C# 用 `float`、`Mathf`，JS 用 `double`、`Math`。插值公式逐行对齐（短弧、cos < 0.9995 走球面、最后归一化），误差在 1e-6 量级，且只影响表现层。

行为差异（有意为之，记入文档）：原路径每帧用实体位姿覆盖积木表现对象的变换，所以 `view.update` 里直接改这些对象的变换会被立刻冲掉；新路径下对象静止时宿主不再写它，`view.update` 改的值会保留到实体下次变化。表现对象应只由实体驱动，子节点不受影响。

### 4.4 一致性

- 插值是表现层，不进 World，不影响哈希、存档、回放。
- 两条路径的插值公式相同；Unity 用 float 计算，原路径在 JS 里用 double 计算后写 float，差异在 1e-6 量级，测试按近似比较。
- Web 宿主实现同一张表，Unity 与 Web 的表现语义一致。

## 5. 测量方法

### 5.1 Windows 本机（Unity Runner + saltline）

固定状态沿用 004 第 22.3 节：saltline，玩家 `pos = [-2, 0, 19.5]`、`yaw = 90`，窗口 960×540，画质 q2，打开暂停菜单，Runner 窗口激活。

```powershell
# 1. Dev Server（js 目录）
node devserver/cli.js dev ../games/saltline   # 默认 ws://127.0.0.1:7788/runner
# 2. Runner 打开游戏
release\runner\win64\PotRunner.exe games\saltline -screen-width 960 -screen-height 540 -screen-fullscreen 0
# 3. 固定机位后
node devserver/cli.js perf 3
```

改运行时后：`js` 下 `npm test`（会重新打包 `core.cjs`）→ 关 PotRunner → `node devserver/cli.js runner --platform win64`（等价于 `Unity -batchmode -quit -projectPath runner -executeMethod RunnerBuild.BuildWin64`）→ 同一状态复测。

注意：暂停菜单下模拟不走，实体都不动，第 1 项在这个状态下主要省掉的是“每帧全量插值与提交”；还要在游戏运行中（不暂停、站立不动和移动两种）各量一次。

saltline 的 World 实体都不带 `view`（`w.view.objectCount` 为 0），所以它量不出表现同步的开销。要看这一项，用压测脚本往运行中的游戏里加带 `view` 的实体：

```powershell
node js/scripts/view-stress.js 2000 0.25   # 2000 个，25% 每步移动；比例 0 / 1 是全静止 / 全运动
node js/devserver/cli.js perf 3
node js/scripts/view-stress.js 0           # 清掉
```

脚本注入一个 `benchBox` 积木（`view.enter` 建一个 0.25 大小的立方体，`step` 里按 `move` 改 y 与 yaw），再按网格 `w.spawn`。游戏须处于 World 正在步进的状态（不是标题页或暂停菜单）。

整帧 `perf` 的 tick 在 3.8fps 节流下抖动很大，比较两条路径时用进程内计时更可靠：

```powershell
node js/scripts/view-timing.js 20 both   # 先测回退路径再测宿主插值路径，输出 frame / sync 平均毫秒
```

它临时包住 `view.frame` 与 `view._sync` 计时，并在两次采样之间切换 `view._hostInterp`，测完还原。

### 5.2 Mac 上验证 iOS（待做）

目的：在同一台 iPhone 上对比三种组合的每帧 JS 耗时和帧率：

- A：Unity 宿主，第 1 项之前（`git` 回到本文提交时的版本）。
- B：Unity 宿主，第 1 项之后。
- C：Web 原生宿主 + WKWebView 壳。

准备：

- Unity iOS 构建：`pot release` 的平台列表还没有 iOS，但 `PotBuild` 已支持 `-potTarget=iOS`：`Unity -batchmode -quit -projectPath player -executeMethod Pot.Build.PotBuild.Build -potGame=<pot stage 的暂存目录或游戏目录> -potOut=<输出目录> -potTarget=iOS`，生成 Xcode 工程后在 Xcode 里签名、装机。Mac 上的 Runner 可用 `pot runner --platform macos` 先验证 Mac 本机。Puerts 3.0.5 的 v8 插件在 `third_party/puerts/v8/Plugins/iOS` 下有 iOS 的库（已存在，构建时会链进 Xcode 工程），iOS 上 V8 只能 jitless 运行。
- WKWebView 壳：仓库里还没有。Web 原生宿主页面用 `pot web games/saltline <输出目录>` 生成（index.html + pot-web.js + game.js）。最小壳是一个 Swift 工程，`WKWebView` 加载这个目录（本地文件或本机 HTTP），开启 `allowsInlineMediaPlayback`，帧率用 `CADisplayLink` 对照。
- 测量口径：Unity 用 `pot perf 3`（手机上 Runner 连 Dev Server，见 `skills/pot-game-dev/references/unity-side.md`）；Web 宿主用同样的 `perfReport` 字段（frameMs、tickMs、uiMs、fps），没有接 Dev Server 时在页面里打印。
- 场景：saltline 固定机位（同 5.1），外加一个压力场景：几百到上千个移动实体（第 1 项的收益随动态实体数增长，saltline 的 World 实体不多）。
- 关注点：B 相对 A 的 tickMs 下降；B 与 C 的 tickMs、fps、帧时间 p95；120Hz 设备（ProMotion）上的表现；发热后的稳定帧率。

### 5.3 Mac 上用 jitless 模拟 iOS 的 JS 成本

真机装机慢，先在 Mac 的 Runner 上关掉 V8 的 JIT，让 JS 成本接近 iOS：

```bash
node js/devserver/cli.js runner --platform macos            # 改了 js 运行时要重建：core.cjs 打在 Resources 里，pot restart 不会换
"release/runner/macos/PotRunner.app/Contents/MacOS/pot Runner" -screen-width 960 -screen-height 540 -screen-fullscreen 0 \
  -potJsDebug=9229 -potV8Flags=--jitless -logFile /tmp/potrunner-jitless.log
node js/devserver/cli.js open games/saltline
node js/devserver/cli.js eval "ctx.world.emitUI('slStart')"  # 进对局（play.playing）
node js/devserver/cli.js perf 4
node js/devserver/cli.js profile 4 --focus createTraceable    # 看追踪代理开销归到谁
```

- `-potV8Flags`（或环境变量 `POT_V8_FLAGS`）在第一个 ScriptEnv 创建前调用 `BackendV8.SetFlags`；生效与否用 `pot eval "typeof WebAssembly"` 判断（jitless 下是 `undefined`）。
- Mac 上 `PapiV8.bundle` 依赖 `@rpath/libPuertsCore.dylib`，`SetFlags` 之前要先让 PuertsCore 加载（`PotRuntime.ApplyV8Flags` 里已处理）。
- 屏幕开了垂直同步，Puerts 里改 `QualitySettings.vSyncCount` 不生效，帧率会被量化（120Hz 屏上是 60 / 40 / 30），看 JS tick 比看 fps 可靠。
- `pot profile` 在 jitless 下自身开销很大（每帧 JS 被放大到 20ms 以上），只看占比，不看绝对值。

## 6. 实测记录

格式：JS tick 均值 / p50 / p95（毫秒），采样 3 秒。本机 fps 恒为 3.8（环境在节流，`帧间隔 p50 ≈ 261ms`，与游戏无关），所以只比较 tick ms。

### 6.1 Windows，改前基线

环境：`PotRunner.exe`（Unity 2022.3.62f1c1，IL2CPP，V8）、960×540、画质 Ultra、窗口激活、Dev Server 已连接。提交 `01a4ffe`（第 1 项之前）。

saltline（本游戏 World 里的实体都不带 `view`，`w.view.objectCount` 为 0）：

| 状态 | 第 1 次 | 第 2 次 | 第 3 次 |
|---|---|---|---|
| 暂停菜单 | 4.25 / 4.20 / 4.64 | | |
| play.playing（运行中） | 10.27 / 10.13 / 11.12 | | |

表现同步压测（`node js/scripts/view-stress.js 2000 <运动比例>`，2000 个带 `view` 的立方体，全部走 `setTransforms`）：

| 运动比例 | 第 1 次 | 第 2 次 | 第 3 次 |
|---|---|---|---|
| 25% | 16.56 / 16.64 / 17.93 | | |
| 0%（全静止） | 16.96 / 16.52 / 21.5 | | |
| 100%（全运动） | 19.38 / 19.63 / 20.53 | | |

### 6.2 Windows，改后

同样的环境、同样的状态。draws 107~113（改前）与 123（改后），画质档位都是 Ultra，属同一量级。

saltline play.playing：10.32 / 9.84 / 14.26、10.72 / 10.9 / 12.01、10.21 / 10.18 / 11.15。

压测 2000 个：

| 运动比例 | 第 1 次 | 第 2 次 | 第 3 次 |
|---|---|---|---|
| 25% | 20.63 / 20.16 / 25.03 | 20.36 / 20.62 / 21.72 | 20.74 / 20.59 / 24.03 |
| 0% | 20.33 / 19.98 / 26.21 | 20.07 / 20.2 / 22.34 | 20.07 / 20 / 22.58 |
| 100% | 22.17 / 21.71 / 27.72 | 21.54 / 21.87 / 23.19 | 21.97 / 21.86 / 25.88 |

结论：跨进程、跨构建的整帧 tick 对比不可用。改后连"全静止"都从 16.9 涨到 20.1，而这条路径下 JS 一帧根本不提交变换，说明差异来自环境（3.8fps 节流下每次采样的帧数只有 12 帧，p50 抖动 ±20%）和这次重新构建，而不是本次改动。

可比的只有同一进程内的 A/B：把 `view._hostInterp` 强行设成 false / true 各测一次（绕过懒判断，其余完全相同），并在进程内给 `view.frame` 与 `view._sync` 套计时（`node js/scripts/view-timing.js 20 both`，每项 23 帧）：

| 运动比例 | 回退路径 frame / sync | 宿主路径 frame / sync | sync 降幅 |
|---|---|---|---|
| 0%（全静止） | 5.52 / 0.87 | 4.65 / 0.30 | −65% |
| 25% | 4.61 / 0.91 | 4.13 / 0.44 | −52% |
| 100% | 5.13 / 0.96 | 4.96 / 0.91 | −5% |

即：第 1 项的作用范围正好是设计预期的那部分——不动或只动一部分的实体不再产生每帧变换工作，全动时几乎没有收益（所有目标每帧都要登记，只是把插值从 JS 挪到 C#，两边都是线性循环）。

绝对收益很小（2000 个对象、2000 次桥调用才 0.6ms），原因是本机 Windows 上 V8 有 JIT，每次桥调用和每行 JS 都很便宜。iOS 上 V8 是 jitless，这段 JS 的成本会放大一个量级，C# 侧不受影响，所以在 iOS 上的相对收益应该更明显——这是 5.2 要在真机上验证的核心假设。

另外两点要记住：

- saltline 本身量不出这第 1 项的收益（`objectCount` 为 0，World 实体全部不带 `view`），saltline 的 10ms 是玩法逻辑与射击、AI、雨、渲染提交，跟变换同步无关。要量这项必须用压测场景，或换成表现对象多的游戏。
- 压测场景里 `view.frame` 的其余部分（enter 检查、`view.update`、`rev` 查询）约 4ms，那部分没在这次改动范围内，是下一步（第 2、3 项，或减少每帧对 World 的遍历）的目标。

### 6.3 iOS 真机与 Mac jitless（saltline）

iPhone 实测（第 1 项之后）：Web 原生约 16fps，Unity 宿主约 12fps。第 1 项对 saltline 没有作用（见 6.2），差距来自另外两处。

Mac jitless 复现（M4 Pro，960×540，画质 Ultra，vSync 1）：

| 状态 | fps | JS tick | tick 之外 |
|---|---|---|---|
| JIT，对局中 | 60（锁帧） | 2.5–3.5ms | 13–14ms |
| jitless，对局中，改前 | 39.8 | 8.4ms | 16.7ms |
| jitless，对局中，改后 | 40.1（锁帧） | 7.3ms | 17.6ms（含等 vSync） |
| jitless，暂停，画质低 / 高 / 极高 | 60 / 55.5 / 46 | 5.2ms | 11.5 / 12.7 / 16.3ms |

jitless 让 JS 放大约 3 倍。改前的 profile 里，自身耗时前几名都是 cordis 的追踪代理（`__name`、`createTraceable`、`getTraceable`、`createShadow`、`extend` 等），归到业务调用方后是 HUD 的 `drawCrosshair`、`ui.line`、`ui.rect`、`ui.hex`、`ui.flush` 与 `runtime.tick`：经 `ctx.ui` 拿到的是代理，每调用一次方法都要 `ctx.extend` 一个 shadow 再包一层 Proxy，方法里 `this.hex` 也一样。JIT 下这点开销看不出来，jitless 下占 JS 的四分之一以上。

改动一：追踪代理解包（`js/runtime/src/proxy.ts` 的 `raw`，`@pot/core` 导出）。`defineGame` 的 ui 回调拿到的 `gui.draw`、`gui.input` 和 `render` 用的 ui、input 改成原服务；`runtime.tick` 里 loading、input、clock、ui 也用原服务。这些方法不看调用方 ctx（不注册需要随单元回收的东西），解包安全；`world.on`、`mount` 等仍走代理。改后 `--focus createTraceable` 的调用方从每帧约 5ms（profile 口径）降到约 0.6ms，剩下的是 `ageOf state.ts` 等游戏代码直接经 ctx 访问服务。实际 JS tick 降约 1.1ms（13%）。

改动二：移动端像素比上限（`PotRender.MaxPixelRatio`，默认 2，命令行 `-potMaxPixelRatio=` 可改，0 表示不限）。网页宿主的 `maxPixelRatio` 默认 2，iPhone（3x）上按 2x 渲染；Unity 宿主之前按原生分辨率渲染，像素数是网页的 2.25 倍，saltline 的极高画质（MSAA 4 + SMAA + AO + 8000 雨滴）在 GPU 上对分辨率很敏感（上表暂停时画质低与极高差 5ms）。改后 URP `renderScale` = 画质档位的 renderScale × min(1, 2 / 设备像素比)，设备像素比用 `Screen.dpi / 163`（iOS）或 `/ 160`（Android）估算。只对移动平台生效，Mac 上量不出，需真机验证。

对剩余几项的判断（针对 saltline）：

- 第 2 项（声明式表现驱动）、第 3 项（粒子特效下沉）：saltline 的 World 实体不带 view，粒子量也不大，JS 里的 `view.frame` / `_enter` 合计约 2ms（profile 口径），收益有限。
- 第 4 项（渲染提示）：对 GPU 侧有帮助，但比不上分辨率对齐。
- 第 5 项（JS 移到子线程）：JS 与渲染并行，帧时间从"JS + 渲染"变成"取两者较大"，jitless 下这是让 Unity 宿主拉开差距的唯一结构性手段，改动最大。
- 剩下的 JS 大头是 UI 求值与绘制（hud 每帧重建、`ui.text` / `rect` 的字符串拼接）和 world `_step`，这是下一步可以继续压的地方。

待真机验证：改动一 + 改动二后 iPhone 上的 fps；若仍落后，再看 GPU 帧时间（Xcode GPU 报告），决定是否先做第 5 项。

### 6.4 移动端画质上限与可观测性

上一节的像素比上限与这次的三项画质调整都挂在同一个开关 `MobileCaps` 下：缺省取 `Application.isMobilePlatform`，`-potMobileCaps=1` / `=0` 可在 Mac 上强制打开或关闭，便于对照组测量。

| 项 | 桌面 / Web | 移动端 | 覆盖命令行 |
|---|---|---|---|
| SSAO | 按画质档位 | 关 | `-potMobileSsao=1` |
| 平面反射缩放 | 档位值（0.35 / 0.5 / 0.75） | 夹到 0.25，0 表示不开 | `-potMobilePlanar=` |
| 阴影级联 | 4 | 2 | `-potMobileCascades=` |
| MSAA | 档位值（高档 4） | 1（只留 SMAA） | `-potMobileMsaa=` |

压级联除了夹住游戏下发的 `cascades`，启动时还会把 URP 资源里的默认值（`m_ShadowCascadeCount: 4`）一起压到上限，否则游戏不下发 cascades 的关卡仍是 4 级。平面反射的缩放夹在 `EffectivePlanarScale` 一处，`Configure` 的开关判断与倒影贴图尺寸都用它，因此移动端上报 `scale: 0` 时整条反射路径会关掉，连接口都不再建。

是否真的生效不必只看画面：`PotRender.RenderStats()` 返回当前渲染配置的 JSON（`mobileCaps`、`ssao`、`renderScale`、`shadowCascades`、`msaa`、`planarScale`、`planarRT`），已接进 `pot perf` 的宿主快照 `render` 字段，在运行中的会话里也可以直接 `pot eval "CS.Pot.PotRender.RenderStats()"` 读到。

Mac 上强制移动端开关后实测（960×540 视口，saltline 默认档）：

- 级联：`-potMobileCaps=1` 时 `shadowCascades` 为 2，`=0` 时为 4。
- 平面反射：手动 `Configure('reflection','{"height":0,"scale":0.5}')` 打开后，移动端 `planarScale` 0.25、`planarRT` 240×135，桌面 0.5、480×270。saltline 默认档 `reflection` 为 0，正常游玩时平面反射不开。

三项都只压移动端，桌面与 Web 的画质路径没有变化，帧率对比仍需 iOS 真机（第 5.2 节的方法）。

### 6.5 移动端 MSAA 上限

saltline 高画质档（默认档 2）同时开了 `smaa` 与 `msaa: 4`。MSAA 4x 让颜色与深度附件的带宽和存储翻四倍，iOS 上片段通道本就接近满载（Instruments 72.9%），而边缘锯齿已经有 SMAA 兜底，收益远小于开销。移动端因此把 `msaaSampleCount` 夹到 1：`Quality()` 夹住游戏下发的 `msaa`，`ResetGlobals` 夹住 URP 资源的默认值。

Mac 上实测：`-potMobileCaps=1` 时 `RenderStats().msaa` 为 1，桌面为 4，`-potMobileCaps=1 -potMobileMsaa=4` 时恢复为 4，便于真机对照。

### 6.6 移动端后处理链去掉 scene 全屏拷贝

`PotGfx` 后处理链原先每帧先 `cmd.Blit(color, postScene)` 把相机颜色整张拷进一张 RGBA16F 临时图，供各 pass 以 `scene` 读取，再把结果写回相机颜色。saltline 的后处理链（受伤红晕、去色、雨、闪电等）读 `scene` 并写 `screen`，因此这次拷贝每帧都发生；移动端 MSAA 关掉后颜色附件不再需要 resolve，这张拷贝就成了能直接省掉的整屏读写。

移动端（`MobileCaps`）且相机颜色满足非 MSAA、尺寸与视口一致、二维贴图时，`CopyScene` 按以下顺序选路径，结果写进 `PotGfx.PostSceneCopy` 并在 `RenderStats().postScene` 上报：

- `none`：没有启用的 pass 读 `scene`，什么都不做。
- `direct`：没有 pass 写 `screen`，`scene` 直接读相机颜色，不拷贝。
- `swap`：有 pass 写 `screen` 时，调用 URP 内部的 `ScriptableRenderer.SwapColorBuffer`（反射）交换颜色双缓冲。原来的 A 作为 `scene` 只读，写 `screen` 的 pass 直接画到 B，之后 URP 的后处理与 `FinalBlitPass` 会跟随 `cameraColorTargetHandle` 取 B。写 `screen` 的 pass 带混合时先把 A 拷到 B 打底；写 `screen` 的 pass 被关掉或没画成时，链尾补一次拷贝兜底，保证 B 内容完整。
- `blit`：其余情况（桌面、Web、MSAA、Unity 6 RenderGraph 路径）保持原来的拷贝。

没有采用 `CopyTexture`：Metal 上它会开一个 blit 编码器，而原生插件随后在同一 command buffer 上建 render 编码器，触发 `A command encoder is already encoding to this command buffer` 断言。改成同格式 `Blit` 也没有收益，因为相机颜色本身就是 RGBA16F（`m_HDRColorBufferPrecision: 1`）。

Mac 上实测：`-potMobileCaps=1` 时 `postScene` 为 `swap`，标题与对局画面（受伤红晕、去色）正常，日志无断言与异常；桌面为 `blit`，画面不变。帧率收益仍需 iOS 真机测量。

### 6.7 打包（Pack）提速

`PotGfx.Pack` 每帧把可见对象逐个打成 draw 流交给原生插件，iOS 上占主线程约三分之一。两处改动，输出字节与改前一致，因此不分平台：

- `WriteBlock`：浮点统一变量原先逐个 float 经临时数组 `Buffer.BlockCopy` 4 字节。std140 里一列内的分量是连续的，现在按列整段拷贝；列与数组元素都紧密排列时（vec4 数组、mat4 等）整个成员一次拷完。整数成员仍逐个写。
- 网格内置属性（位置、法线、UV0、颜色、切线）的偏移与格式：每个属性要 4、5 次原生调用，每个 draw 都要查两轮。现在按网格缓存，与原生指针缓存同寿命（一次渲染上下文），帧内不会变化。

`PotGfx.FrameStats()`（`pot perf` 宿主快照的 `gfx` 字段）末尾新增一项：每帧打包耗时的微秒数（指数平均）。

Mac 上实测（`-potMobileCaps=1`，标题画面约 118 个 draw，同一计时代码 A/B 两次构建）：改前约 3800 µs/帧，改后约 2600 µs/帧，降低约 30%。画面无变化。剩下的开销主要在逐 draw 的 `GetComponent`、按名字查统一变量的字符串字典与逐对象挑光源，留待后续。

### 6.8 移动端平面反射降刷新

6.4 节说 saltline 默认档 `reflection` 为 0，这次复查发现不准确：对局中 `RenderStats().planarRendered` 持续增长，说明平面反射实际是开着的（地面积水、湿地倒影都走这条路）。镜像相机每帧都要把场景再画一遍，移动端即使贴图已经夹到 0.25 缩放，这一遍的 draw 与打包开销也不随分辨率下降，是值得砍的一块。

改动只在 `MobileCaps` 下生效：

- 降刷新：镜像相机每 N 帧画一次（默认 N=2），其余帧把 `planarCam.enabled` 关掉，沿用上一张倒影贴图。`-potMobilePlanarEvery=` 可改（1 到 8，1 表示每帧画）。重新配置反射或重建贴图后，下一帧一定会画。
- 按倒影那一帧的投影采样：跳过的帧里主相机已经移动，再用屏幕 UV 去采旧贴图，倒影会贴着屏幕滑动。现在 `UpdatePlanar` 画倒影时把镜像相机的 VP（非 GPU 投影，uv = ndc.xy*0.5+0.5）写进全局 `_PotPlanarVP`，`PotLit` 在 `_PotPlanarLag` 为 1 时用世界坐标乘这个矩阵求 UV。`PotGfx` 路径本来就按 `pot_PlanarVP` 投影，跳过的帧镜像相机不动，矩阵自然对应贴图里那一帧。效果是倒影始终贴着地面，只是内容晚一帧。
- 倒影里不画阴影：倒影贴图只有主画面 1/16 的像素，阴影几乎看不出，但要再走一遍阴影采样。

桌面与 Web 的 `PlanarEvery` 为 1，`_PotPlanarLag` 为 0，`PotLit` 仍走原来的屏幕 UV，画面不变。

`RenderStats()` 末尾新增 `planarEvery`、`planarRendered`、`planarSkipped` 三项，用来确认降刷新是否生效。

Mac 上实测（saltline，手动开启 `reflection` 缩放 0.5）：

- 桌面：`planarEvery` 1，`planarSkipped` 0，`planarRT` 480×270。
- `-potMobileCaps=1`：`planarEvery` 2，`planarRendered` 与 `planarSkipped` 各约一半（1156 / 1154），`planarRT` 240×135；`-potMobilePlanarEvery=8` 时为 205 / 1423。日志无断言与异常。
- 投影核对（`-potMobilePlanarEvery=1`，地面上取 4 个点）：屏幕 UV `(1-x, y)` 与 `_PotPlanarVP` 求出的 UV 在 x 上一致，y 上相差约 0.004（例如 0.319,0.229 对 0.319,0.226），说明新的映射可以直接替换屏幕 UV。

帧率收益仍需 iOS 真机测量。

补充（iOS 真机反馈"画面不断闪"后修复）：gfx 物体的主光阴影图原先取 `Shader.GetGlobalTexture("_MainLightShadowmapTexture")`。URP 用命令缓冲设置这个全局纹理，打包时 CPU 侧读到的是上一个提交的相机的值。移动端倒影不画阴影，镜像相机设的是 URP 的 1×1 空阴影图，于是画倒影的帧里主画面 gfx 物体整片没有阴影，跳过倒影的帧又读到上一帧主相机的真阴影图，隔帧交替就成了闪烁。每帧都画倒影（`-potMobilePlanarEvery=1`）时不闪，但会稳定地丢掉阴影。桌面倒影画阴影，且两台相机共用同一张阴影图 RTHandle，所以桌面看不出来。现在改为与 `_CameraDepthTexture` 相同的做法：反射读取当前 `UniversalRenderer` 的 `MainLightShadowCasterPass.m_MainLightShadowmapTexture`。

Mac 上用 `-potMobileCaps=1` 进对局连拍 16 张统计平均亮度：修复前在 73 和 64 两档之间跳（亮档就是丢阴影的帧）；修复后移动端隔帧、移动端每帧、桌面三种配置都稳定（波动小于 0.3），画面阴影正常。之前在 Mac 上只截单张图，看不出隔帧闪烁，这类改动以后要连拍对比。

### 6.9 地图静态网格按空间分块合并

原版 `By()`（port.ts）按材质、cast、recv、layers 把关卡静态物体合并成 71 个网格，每个都覆盖整张地图（约 68×60m，见下表最大的几个）。Unity 的视锥剔除和阴影级联剔除都以 Renderer 包围盒为单位，整图大小的网格永远可见，主相机每帧都要处理约 78 万三角形、191 万顶点。

`By()` 新增可选参数 `cell`：大于 0 时，分组键再加上物体世界包围盒中心所在的 `cell×cell` 米格子（x、z）。缺省为 0，原版行为不变。`createLevel` 从 `ctx.params.mergeCell` 读取，harbor 的 `origMap()` 传 20。

格子大小用离线脚本选定：用 saltline 数据启动 harbor，记录每个静态网格的三角形；在地图内取 5×5 个采样点、8 个朝向，按第一人称水平 FOV 约 117°（垂直 74°，横屏约 2.16 宽高比）估算视锥内需要画的三角形：

| 格子 | 块数 | 视锥内三角形 | 平均可见块 |
|---|---|---|---|
| 不分（原版） | 71 | 98% | 52 |
| 10m | 791 | 45% | 342 |
| 15m | 542 | 49% | 246 |
| 20m | 431 | 53% | 203 |
| 30m | 251 | 64% | 132 |

上表按三角形中心拆块，是近似值。按物体中心改完后实测：20m 格子得到 397 块，三角形总数不变（778464），顶点从 191 万降到 158 万（原来部分分组里同时有索引和无索引几何体，整组被展开成无索引；分块后多数组不再混合）。视锥内三角形平均约 48%，平均可见块约 174 个。20m 之后再缩小格子，三角形降得很少，draw 数却明显增加，因此选 20m。所有块用同一批材质，SRP Batcher 下多出来的 draw 主要是 CPU 侧的剔除和提交成本。

阴影收益有限：阴影距离 100m 大于整张地图，移动端 2 级级联中近级联在 117° 水平 FOV 下也覆盖大半张地图，所以分块主要省的是主相机（以及平面倒影相机）的顶点处理。

物理：solid 的地图块从几十个 MeshCollider 变成 358 个较小的，宽相位更容易排除，碰撞结果不变。

验证：`kit-harbor` 测试通过；全量 JS 测试的 5 个失败（hmr 泄漏检测、native 产物、release 别名）在改动前就存在。Mac Runner 进对局连拍 16 张，平均亮度和 4×4 分块亮度与 6.8 节修复后的基线逐块一致（68.3～68.5），日志无异常。帧率收益仍需 iOS 真机测量。

### 6.10 原生指针缓存跨帧（地图分块后打包变慢的修复）

6.9 之后 Mac 上出现"有时 30～40 帧、有时 120 帧"，与 49a15b5（6.9 之前）稳定 60 帧以上相反。定位时发现 `FrameStats()` 为 `402 个 draw，取原生指针 870 次，缓存命中 3435 次，打包 10042 微秒`：每帧打包 10ms，其中约 435 次是重取网格的顶点/索引缓冲指针，而每次取都要与渲染线程同步。

原因是缓存寿命只有一次渲染上下文：`BeginContext` 里 `ClearPtrCache()` 把网格指针和布局一起清掉。分块前地图只有 71 个网格且多为角色、道具共享的小网格，重复取的开销不明显；分块后变成 397 个独立网格，每帧重取的数量翻了几倍，渲染线程越忙（画质越高、倒影在画）同步等待越长，于是帧率在 30～40 和 120 之间抖。

改动：网格的顶点/索引缓冲指针和内置属性布局跨帧保留，只在网格内容或缓冲真正变化时失效——`PotScene.Mesh`（重建或 `Clear()`）、`MeshAttribute`（改自定义顶点属性）、`MeshSkin`（补蒙皮数据），以及首次 `UploadMeshData`（`PotGfx.Bind` 里那处，上传会让指针失效）。为此新增 `PotGfx.ForgetMesh(Mesh)`，并由 `PotScene` 在这三处调用。已销毁网格按 600 次 `ClearPtrCache` 周期清理一次，避免字典只增不减。贴图和 GraphicsBuffer 的缓存仍按一次渲染清理：RenderTexture 会在两个相机之间被 URP 重新分配（如阴影图），跨帧缓存不安全。

Mac 实测（saltline，存档位置，Ultra 画质，1258×574）：`FrameStats()` 从 `402,870,3435,10042` 变为 `402,100,4205,4177`，每帧打包 10.0ms 降到 4.2ms；`pot perf` 连续四次均为 60 帧（帧间隔均值 16.67，p95 17.1），tick 之外 15.16ms，JS tick 1.5ms。热重载后仍为 60 帧、取指针 100 次，说明重建路径的失效能生效。日志无断言与异常。

窗口在后台时 macOS 会节流，`pot perf` 会直接超时，测量前需把 Runner 切到前台。

### 6.11 阴影深度材质双面写深度（集装箱漏光条纹）

现象：iOS 真机（移动端画质）上集装箱前的地面出现明暗相间的亮条纹，看起来像阳光穿过了集装箱；铁架一类封闭物体的影子正常。

复现与排除：Mac 上用 `-potMobileCaps=1` 多机位复现不到同样条纹。排查中排除了阴影偏移过大（调整管线阴影偏移、光源偏移无效）和级联精度不足（2 级与 4 级一致）。一度怀疑是 6.8 的隔帧倒影（倒影里不画阴影），但真机上 `-potMobilePlanarScale=0` 与 `-potMobileCaps=0` 都无变化，条纹依旧，与倒影无关。

根因：`PotGfx.DepthMaterial` 生成的阴影/深度材质副本沿用了基础材质的剔除模式（`Cull [_Cull]`，默认剔除背面）。项目里集装箱壁、雨棚有相当一部分是单面或开放壳，镜像或翻面后某个视角下只剩背面，在阴影 pass 里被背面剔除丢掉，该处不写深度，地面就从本该有影子的地方漏出阳光。铁架是封闭实体，任何视角都有正面可见，所以影子正常。

改动只有一行：`DepthMaterial` 在关闭前向 pass 之后，若材质有 `_Cull` 就设为 0（不剔除）。深度 pass 只写深度，两面都写才水密。代价是这类 gfx 物体的阴影三角形数翻倍，只影响阴影 pass，不影响主相机的前向绘制。

排查过程中的一个坑：先前测 `_Cull` 时改的是基础材质，但 gfx 物体在阴影 pass 里用的是 `DepthMaterial` 生成的副本，所以那轮实验根本没测到阴影材质，结论作废，真正的修复点也在副本上。

验证：iOS 真机对比，条纹明显改善（用户反馈"比之前好一些"）。若个别位置仍有漏光，那多半是该部件网格本身有开口而不是剔除问题。

### 6.12 Web 渲染器适配分块

现象：6.9 之后 Web 宿主变慢。iOS Safari 从 20 帧以上掉到 10 帧出头，跑久了不到 10 帧；Mac 浏览器从 60 降到 40。97acbf4 曾按宿主止血（Web 用 `mergeCell: 0`），但 TS 要区分宿主，而且仍偶发掉到 6 帧。现在撤掉宿主判断，两个宿主都用 20m 分块，改为让 Web 渲染器适应块数增多。

原因：块数从 71 涨到 397。Web 的阴影 pass 不做剔除，每级级联都把全部投射体画一遍，draw 数随块数线性增长。gfx 路径（地图块走 std 着色器）每个物体都全量上传 uniform、重设 GL 状态、重绑全部采样器，还逐物体分配矩阵、光源数组和列表条目。iOS Safari 上单次 WebGL 调用开销高，GC 也会制造尖峰。

改动（`js/runtime/src/web`）：

- 阴影逐级联剔除（gl.ts）：render 开头只取一次 `renderables()`，同时算好各物体的世界包围盒，阴影、倒影和主相机共用；GpuMesh 上传时记录局部包围盒。每级级联用 `boundsVisible(vp, min, max, 0x2f)` 剔除，近平面不参与判断，因为 VS 会把近平面之前的投射体压平；包围盒按该级的阴影偏移量外扩。蒙皮物体和带 `F_NO_FRUSTUM_CULL` 的 gfx 物体不剔除。
- 精简的投射体绘制（gl.ts `drawCaster`）：只设 ShadowCaster 程序实际用到的模型矩阵、法线矩阵和蒙皮开关；只有 cutoff > 0 时才设 `uColor.a`、`uVColor`、`uTiling` 并绑主贴图。剔除面、正面绕序和 `uSkinned` 都按上次的值缓存。
- 普通物体的视锥剔除（gl.ts `drawWorld`）：非 gfx 物体按当前相机做视锥剔除，原来只有 gfx 物体会剔除。`modeInfo` 改为返回常量对象。
- gfx uniform 去重（gfx.ts）：GL 会按程序保留 uniform 的值，所以每个 uniform 记下上次上传的值，相同就跳过。全地图块共用一个程序，帧内量和材质量基本都能省掉，每个物体只剩模型相关的几个矩阵。
- gfx 状态缓存（gfx.ts）：`applyState` 的 flags 相同就跳过；`draw()` 期间按纹理单元缓存已绑定的贴图；`restore()` 和每轮绘制开始时清空缓存，因为 gl.ts 可能在两次调用之间改过状态。
- gfx 去分配（gfx.ts）：`vec`、`objectBuiltins`、`objectLights`、`frameBuiltins` 直接写进内置量缓冲；附加光挑选改用插入式的 `pickLightsInto`，结果与原来的排序加截断一致，同分时保持原顺序；`collect` 不再复制 binds，条目放进对象池复用，已销毁的绑定在循环结束后统一释放；`drawDepth` 不再调用 filter。

验证：web-gfx、web-render、web-shadow、web-scene、web-post、web-mesh、web-host、kit-harbor 共 57 项测试通过。`pickLightsInto` 与原实现在 3000 组随机数据上逐项一致。全量 JS 测试 462 项中有 3 项失败（native 产物、pot_gfx WebGL 插件同步、release 别名），改动前同样失败。帧率收益仍需 iOS Safari 和 Mac 浏览器实测。

### 6.13 Web 宿主的移动端画质上限

现象：iOS Safari 上 Web 原生进对局约 30 帧，随后迅速掉到 8 帧左右；Mac 浏览器正常。App 在 6.4、6.5、6.8 节按 `MobileCaps` 压过移动端画质之后 iOS 能稳定 30 帧，而 Web 宿主此前不区分平台，各档画质在手机上与桌面完全相同（高档 4 级级联、MSAA 4、0.5 缩放的每帧倒影且倒影里画阴影）。

改动（`js/runtime/src/web`）：照 App 的思路加同一组上限，挂在 `WebRenderConfig.caps` 下。画质档位照常下发、`quality` 保持原值，宿主在使用时再夹一道（`effectiveQuality()`、`planarScale`、`planarShadows`、`planarEvery`）。

| 项 | 桌面 | 移动端 | URL 参数 |
|---|---|---|---|
| SSAO | 无（Web 本来没有） | 无 | |
| 像素比 | 上限 2（boot 的 `maxPixelRatio`） | 同左 | |
| 阴影级联 | 档位值 | 夹到 2 | `potMobileCascades=` |
| MSAA | 档位值（高档 4） | 1（只留游戏链里的 SMAA） | `potMobileMsaa=` |
| 平面反射缩放 | 档位值 | 夹到 0.25，0 表示不开 | `potMobilePlanar=` |
| 平面反射刷新 | 每帧 | 每 2 帧，倒影里不画阴影 | `potMobilePlanarEvery=` |

- 开关：`boot()` 按 UA 判断（iPhone、iPad、Android、移动版浏览器，以及有多点触控的“Macintosh”即 iPadOS），`boot({ mobileCaps })` 或 URL 参数 `potMobileCaps=0/1` 可覆盖，与 Runner 的命令行同名，便于在 Mac 浏览器上验证移动端行为。
- 倒影降刷新：跳过的帧不画镜像相机，沿用上一张倒影；`planarVP` 只在画倒影时更新。内置材质在 `uPlanarLag` 为 1 时按 `uPlanarVP` 投影采样（与 PotLit 的 `_PotPlanarLag` 同式），gfx 材质本来就按 `pot_PlanarVP` 投影。重新配置 reflection 或倒影贴图重建后下一帧一定会画。
- 可观测性：浏览器控制台 `__potApp.renderStats()` 返回与 `PotRender.RenderStats()` 同名字段（`mobileCaps`、`shadowCascades`、`msaa`、`planarScale`、`planarEvery`、`planarRendered`、`planarSkipped`）。

Mac 浏览器实测（saltline 标题画面，同页两个 iframe）：`potMobileCaps=1` 时 `shadowCascades` 2、`msaa` 1、`planarScale` 0.25、`planarEvery` 2，`planarRendered` 与 `planarSkipped` 各一半（504 / 503）；`potMobileCaps=0` 时为 4、4、0.5、1，画面与改前一致。web 全部测试与 kit-harbor 共 106 项通过。iOS Safari 帧率仍需真机测量；若“先 30 帧再持续下掉”依旧，更像是发热降频或内存/GC 增长，需要用 Safari Web Inspector 的 Timelines 看帧时间是 GPU 还是 JS 在涨。

### 6.14 Web 宿主「进去一会儿掉到 8 帧」的处理（待真机验证）

现象：iOS Safari 初次进入 30 到 40 帧，玩一会儿降到 8 帧左右，刷新页面立即恢复；Mac 同样时长没有明显降幅。刷新即恢复说明不是发热，而是随时间累积的开销（JS 堆与 GC、显存与带宽压力）。本节做三件事：

- 去掉每帧分配：`gl.ts` 的灯光 uniform 缓冲、透明队列（改为复用数组 + 索引排序）、逐物体颜色换算，`gfx.ts` 的 `frameLights(scene, out)`，`scene.lights(out)` / `scene.renderables(out)` 都改成复用，稳态渲染每帧不再 new 数组和 `Float32Array`。
- 移动端再收一档：倒影贴图不再生成 mipmap（每次画倒影都要全链 `generateMipmap`），阴影图上限 1024，像素比上限 1.5（Retina 3x 屏原先按 2 倍渲染）。
- 运行时降载 `RenderGovernor`：帧时间加权平均，低于 26 帧持续 1.5 秒升一级，高于 34 帧持续 4.5 秒降一级。1 级关倒影；2 级级联与阴影图减半；3 级阴影距离乘 0.7、渲染缩放乘 0.75。每次只动一级。

| URL 参数 | 作用 | 缺省（移动端） |
|---|---|---|
| `potMobileShadowRes=` | 阴影图边长上限，0 不限 | 1024 |
| `potMobilePixelRatio=` | 像素比上限，0 不限 | 1.5 |
| `potDegrade=` | 运行时降载最多几级，0 关闭 | 3 |

`__potApp.renderStats()` 增加 `shadowResolution`、`degrade`（当前级别）、`degradeCount`（累计降级次数）。对照测试建议：`potDegrade=0` 看去掉分配与新上限本身是否已止住下滑；若仍下滑，再开降载看能否稳在 30 帧，同时用 Safari Web Inspector 的 Timelines 区分 JS 与 GPU。

### 6.15 Web 宿主「降到 16 帧后稳定，切后台再切回又回升」的处理（待真机验证）

现象：6.14 之后 iOS Safari 从 30+ 帧逐渐降到 16 到 17 帧并稳定；不刷新、只把浏览器切到后台一会儿再切回，能回到 30+ 帧，随后又慢慢降。16 帧是 rAF 的 1/4 档（约 60 毫秒一帧），说明每帧成本越过了 33 毫秒预算后被锁在下一档；切后台期间页面不跑帧，Safari 回收内存、音频线程空转，回来时成本暂时下降。目标是不靠切后台也维持在 30 帧档。本节处理三条正反馈或累积源：

- 固定步自锁：`clock._runFixed` 在 60 毫秒帧里要补 3 到 4 个 1/60 秒的固定步，每步的逻辑与物理成本叠在同一帧上，帧更长又要补更多步。改为每帧固定步的时间预算为本帧 dt 的一半（第一步总是跑，之后按平滑的单步耗时 `clock.fixedCost` 判断是否还有余量，估计值不低于半个步长），超出的时间计入 `fixedDropped`。代价是极低帧率下游戏时间变慢，但帧率不会继续往下沉。
- 音频节点堆积：一次性声音播完只从 `oneshots` 移除，`gain`、`panner` 仍连着 master 留在音频图里；Safari 的音频线程每个渲染量子都要遍历这些节点，枪声越多越卡，切后台时音频上下文挂起所以“恢复”。改为 `onended` 时断开 source、gain、panner。`AudioParam` 值没变时不再写（监听者每帧 9 个参数，Safari 每次写都要和音频线程同步）。
- 剩余每帧分配：`drawWorld` 复用 `GfxPass`（主 pass 与倒影 pass 各一份，`gfx.lastPass` 只持有主 pass）、相机位置、天空三个方向、阴影淡出参数与背景色；`gfx.uniform` / `uniformArray` 按名复用 `Float32Array`；`boot` 的监听者位置与朝向、`audio.place` 的声源位置原地写；世界矩阵缓存加全局版本快路径（场景没有任何变换变化时 O(1) 返回，不走祖先链）。

验证建议：真机玩到原先掉帧的时长，看是否稳定在 30 帧档；`__potApp.runtime.clock.fixedDropped` 持续增长说明逻辑本身超预算，需要在 Timelines 里看是哪个 fixed-update 处理器重。

### 6.16 Web 宿主平台期按发热处理：限帧 30、第 4 级降载、诊断条（待真机验证）

依据：6.15 的 CPU 侧改动（零分配、音频节点断开、固定步预算）把切后台回来的峰值从 26 到 30 帧抬到约 40 帧，但平台期仍是 16 到 17 帧；6.14 的 GPU 侧改动（倒影 mipmap、阴影图与像素比上限）才把平台期从 8 帧抬到 16 帧。平台期只对 GPU 负载敏感，且切后台不到一分钟就能恢复，符合 SoC 发热降频、停帧冷却后回升的规律。对策是少发热、降频后还能保住 30 帧档：

- 移动端限帧：`MobileCaps.fps` 缺省 30，`boot` 的 rAF 回调里距上一帧不足 `1000/fps - 4` 毫秒就直接跳过。iOS 在 60Hz 或 120Hz 屏上原先会尽量跑满，峰值 40 帧时 GPU 全速发热，之后降频跌档；限到 30 帧可以把这部分余量留作散热。
- 降载第 4 级：关实时阴影（`shadowDistance = 0`，阴影图释放）、渲染缩放乘 0.6。`potDegrade` 缺省改为 4。
- 升级退避：`RenderGovernor` 的“够快”阈值在限帧时取 `fps - 1.5`（否则限 30 帧永远达不到 34 帧，无法升回）。升级后 20 秒内又降级，下次升级所需的稳定时长翻倍，最多 16 倍，避免在两级之间来回抖动、反复加热。
- 诊断条：`?potDiag=1` 时左下角每 0.5 秒刷新一行，例如 `17fps 帧58.8 JS12.1(逻辑4.0 渲染7.1 界面0.9 峰20) 步/帧3.2 丢1.20s 降3 物512 图40 声6`。

| 字段 | 含义 |
|---|---|
| `帧` | 平均帧间隔（毫秒） |
| `JS` | 每帧 JS 总耗时，括号内为逻辑（tick）、渲染提交（render）、界面与其余，`峰` 为窗口内最大值 |
| `步/帧` | 每帧实际跑的固定步数 |
| `丢` | 固定步预算累计丢弃的游戏时间 |
| `降` | 当前降载级别 |
| `物` / `图` / `声` | 场景对象数、纹理数、活动声音数 |

判读：`帧` 远大于 `JS` 说明瓶颈在 GPU 或发热降频；两者接近说明卡在 JS；`物`、`图`、`声` 持续上涨说明有对象堆积。

| URL 参数 | 作用 | 缺省（移动端） |
|---|---|---|
| `potMobileFps=` | 帧率上限，0 不限 | 30 |
| `potDegrade=` | 运行时降载最多几级（0 到 4），0 关闭 | 4 |
| `potDiag=1` | 显示诊断条 | 关 |

#### 6.16 补充：画质回到与 App 一致

真机反馈：限帧加降载后能稳在 30 帧左右，但画面明显变差。要求与 App 同等画质，因此把 App 没有的降画质手段全部撤掉，只保留与 App 一致的上限：

- 撤掉降载第 4 级（关实时阴影、渲染缩放 0.6），`potDegrade` 范围回到 0 到 3。
- 运行时降载缺省关闭（`degradeFloor = 0`），App 没有这一机制；需要对照时用 `potDegrade=1..3` 打开。
- 移动端阴影图不再另设 1024 上限（`potMobileShadowRes` 缺省 0），像素比上限回到 2（与 App 的 `MaxPixelRatio` 一致）。
- 倒影贴图恢复 mipmap（App 的 planarRT 是 `useMipMap + autoGenerateMips`）。
- 保留：限 30 帧（Unity iOS 缺省 `targetFrameRate` 也是 30，不影响画质）、6.13 的移动端上限（级联 2、MSAA 1、倒影 0.25 隔帧且不画阴影）、6.14 到 6.15 的 CPU 侧零分配与音频、固定步修复、诊断条。

上文 6.14 与 6.16 表格中 `potMobileShadowRes`、`potMobilePixelRatio`、`potDegrade` 的缺省值以本段为准（0、2、0）。
