# 009 pot：Web 原生宿主 Worker 化与纯 TS WebGPU 后端设计

状态：已实施完成（M9.1–M9.5 全部落地并验收通过）
关联文档：`004-high-level-api-design.md`（第 20、25 节 Web 原生宿主）、`006-unity-vs-webview-perf.md`（第 6.12–6.16 节 Web 渲染优化与移动端上限）、`native/pot_gfx/README.md`

## 0. 背景、目标与约束

现有 Web 原生宿主（`pot-dev web`，代码位于 `js/runtime/src/web/`）直接以纯 TS 调用浏览器 WebGL2，具备**零运行时 WASM、几百 KB 秒开、常驻内存极低**的核心优势。但在更重度的 3D 场景与高刷设备上，当前架构存在两处结构性瓶颈：

1. **主线程单线程耦合**：`boot.ts` 将 DOM 事件、WebAudio、`Runtime.tick`（玩法逻辑 + 碰撞 + GC）、`WebRenderer.render`（WebGL2 提交）与 `WebUI.render` 全部跑在浏览器主线程。一旦某帧玩法逻辑较重或触发 JS GC，触控响应与画面提交会同时卡顿。
2. **WebGL2 API 天花板**：WebGL2 无 Compute Shader、无 `GPURenderBundle`、无大块只读 `StorageBuffer` 寻址。面对 `saltline` 港区 397 个分块及数百动态对象时，即便已做脏 uniform 去重与状态缓存（`006` 第 6.12 节），CPU 仍需逐对象发起绑定与绘制调用；同时 Web 端一直无法低成本补齐 SSAO 与 GPU 粒子。

本文采用**“零运行时 WASM”**的两阶段演进方案，在保住百 KB 级包体与秒开体验的同时拿到现代浏览器的多线程与大场景吞吐上限：

- **硬约束 1（零 WASM）**：运行时绝不引入任何跨端图形/着色器编译器 WASM（`pot-web.js` 未压缩体积增量控制在 `< 90 KB`，gzip 增量 `< 28 KB`）；GLSL ES 到 WGSL 的转换全部放在 `pot-dev web` 构建期离线完成。
- **硬约束 2（三文件静态产物不变）**：`pot-dev web` 输出目录仍保持 `index.html + pot-web.js + game.js` 三个纯静态文件，Worker 通过 `pot-web.js` 同源或 `Blob` 自举创建，无需额外部署 Worker 脚本或配置 `Cross-Origin-Isolated`（不依赖 `SharedArrayBuffer`）。
- **硬约束 3（双后端与双线程模式平滑回退）**：支持 `navigator.gpu` 的现代浏览器优先走 WebGPU，老设备与受限 WebView 自动落回现有 `gl.ts`（WebGL2）；支持 `OffscreenCanvas` 时走 Worker 渲染，不支持时自动落回主线程循环；两条路径对游戏代码完全透明，画面与玩法结果一致。

---

## 1. 总体架构与模块划分

```plantuml
@startuml
package "主线程 (boot.ts)" {
  [DOM 输入 / PointerLock]
  [WebAudio (AudioContext)]
  [localStorage 持久化桥]
  [Splash 加载层 / 帧率诊断条]
}
package "专用游戏 Worker (worker-runtime.ts)" {
  [Runtime (TSX DSL / 模拟步 / 状态)]
  [WebHost + WebScene + WebPhysics]
  [WebUI (OffscreenCanvas 2D)]
  [WebRenderBackend 接口]
  [WebGpuRenderer (wgpu.ts + wgpu-gfx.ts)]
  [WebRenderer (现有 gl.ts + gfx.ts)]
}
[DOM 输入 / PointerLock] --> [WebHost + WebScene + WebPhysics] : postMessage (输入事件流 / 视口尺寸)
[WebHost + WebScene + WebPhysics] --> [WebAudio (AudioContext)] : postMessage (每帧音频指令批 + 监听者位姿)
[WebHost + WebScene + WebPhysics] --> [localStorage 持久化桥] : postMessage (异步写缓存)
[WebRenderBackend 接口] --> [WebGpuRenderer (wgpu.ts + wgpu-gfx.ts)] : WebGPU 可用且着色器齐备
[WebRenderBackend 接口] --> [WebRenderer (现有 gl.ts + gfx.ts)] : WebGL2 回退路径
@enduml
```

`js/runtime/src/web/` 目录下的文件职责规划如下：

| 文件 | 状态 | 职责 |
|---|---|---|
| `backend.ts` | 新增 | 定义统一的 `WebRenderBackend` 与 `WebGfxBackend` 接口，解耦 `boot.ts` / `host.ts` 与具体图形 API |
| `gl.ts` / `gfx.ts` | 微调 | 让现有 `WebRenderer` 与 `WebGfx` 实现 `WebRenderBackend` / `WebGfxBackend`；兼容 `HTMLCanvasElement` 与 `OffscreenCanvas` |
| `worker-protocol.ts` | 新增 | 定义主线程与 Worker 之间的全部消息联合类型与音频/存储批处理结构 |
| `worker-runtime.ts` | 新增 | Worker 侧入口：接管两块 `OffscreenCanvas`、组装 `WebHost`、驱动帧循环并回传诊断与音频批次 |
| `boot.ts` | 改造 | 检测 `OffscreenCanvas` 与后端参数，分派至 Worker 模式或本地同线程模式 |
| `wgpu.ts` | 新增 | 纯 TS WebGPU 场景渲染器（级联阴影、平面反射、HDR 前向通道、StorageBuffer 合批、`GPURenderBundle`） |
| `wgpu-gfx.ts` | 新增 | 纯 TS WebGPU 运行时着色器后端（消费构建期预编译 WGSL，支持 `program/bind/uniform/instances/bake/post`） |
| `wgpu-shaders.ts` | 新增 | 内置 WGSL 着色器模块（天空、球谐、雾、URP PBR、阴影采样、色调映射、可选 GTAO） |

### 1.1 渲染后端统一契约（`js/runtime/src/web/backend.ts`）

```ts
export interface WebGfxBackend {
  readonly backendName: 'webgl2' | 'webgpu'
  attach(scene: WebScene): void
  program(name: string, vs: string, fs: string): string
  destroyProgram(name: string): void
  bind(id: number, program: string, flags: number, queue: number, shadows: number): void
  uniform(id: number, name: string, n: number, x: number, y: number, z: number, w: number): void
  uniformArray(id: number, name: string, data: ArrayBuffer): void
  texture(id: number, name: string, tex: number): void
  instances(id: number, count: number, layout: string, data: ArrayBuffer): string
  bakeBegin(): number
  bake(bind: number, program: string, width: number, height: number, targets: string, blend: number): string
  post(json: string): string
  postEnable(pass: number, on: boolean): string
  inspect?(filterJson?: string): string
}

export interface WebRenderBackend {
  readonly kind: 'webgl2' | 'webgpu'
  readonly gfx: WebGfxBackend
  render(scene: WebScene, width: number, height: number, timeSec: number): void
  extraStats?(): Record<string, number | string | boolean>
  dispose(): void
}
```

---

## 2. 阶段一：`OffscreenCanvas` 单 Worker 隔离设计

### 2.1 为什么采用“单 Worker 全包揽”而非“模拟 Worker + 渲染主线程”

若只把 `Runtime` 放进 Worker 而把 `WebScene` / 渲染留在主线程，每帧都必须跨线程序列化场景增删、网格缓冲、贴图与 UI 指令，且 `raycast` / `uiMeasure` 等同步 API 会被迫异步化或引入 `SharedArrayBuffer` 锁（要求服务器配置 COOP/COEP 响应头，破坏 GitHub Pages 等纯静态托管即开即玩体验）。

把 **`Runtime + WebScene + WebPhysics + WebRenderBackend + WebUI` 全部放进同一个专用 Worker**，通过 `transferControlToOffscreen()` 将 `glCanvas`（3D）和 `uiCanvas`（2D 界面）一次性移交给 Worker：
- `Runtime` 调 `Engine` 的所有方法（含 `raycast`、`sphereCast`、`uiMeasure`、`canvasText`、`setTransformTargets`）在 Worker 内仍是**零拷贝同步函数调用**；
- 跨线程消息仅剩极轻量的输入事件与每帧一次的音频指令/状态回执（每帧 `< 200` 字节）；
- 不依赖 `SharedArrayBuffer`，任何普通静态文件服务器甚至本地 HTTP 服务均可直接运行。

### 2.2 四个主线程依赖项的同步化拆解

`WebHost` 运行在 Worker 内时，原本触碰浏览器主线程 API 的四处调用按以下方式无损解耦：

1. **文字测量与栅格化（`uiMeasure`、`canvasText`、`textTexture`）**：
   Worker 内直接创建 `new OffscreenCanvas(32, 32).getContext('2d', { willReadFrequently: true })` 注入给 `WebUI` 与 `WebText`。浏览器标准保证 `OffscreenCanvasRenderingContext2D.measureText` 与 `getImageData` 与主线程同步可用，无需跨线程。
2. **持久缓存读写（`cacheRead` / `cacheWrite`）**：
   主线程启动 Worker 时，遍历 `localStorage` 中所有以 `pot:<gameId>:` 开头的键值，随 `init` 消息一次性注入 Worker 内存 `Map<string, string>`。Worker 内 `cacheRead` 直接同步读该内存表；`cacheWrite` 同步更新内存表并异步 `postMessage({ type: 'storage-set', key, value })` 由主线程写回 `localStorage`。
3. **指针锁与屏幕焦点（`cursor`、`cursorLocked`、`screen`、`focused`）**：
   Worker 内维护镜像状态 `{ cssW, cssH, dpr, focused, pointerLocked, wantLock }`：
   - 主线程监听 `resize`、`blur`、`visibilitychange`、`pointerlockchange` 立即推送 `state` 消息更新镜像；
   - 游戏调用 `cursor(true)` 时，若 `wantLock` 由假变真，Worker 发送 `{ type: 'pointer-lock', want: true }`，主线程立即尝试 `glCanvas.requestPointerLock()`（若浏览器要求用户手势导致失败，主线程置 `retryLock = true`，在下次 `mousedown` 时自动补锁，保持与现版 `boot.ts` 第 116–128 行完全一致的行为）。
4. **音频代理（`WorkerAudioProxy`）**：
   `AudioContext` 只在主线程存在。Worker 内用 `WorkerAudioProxy` 实现与 `WebAudio` 相同的接口：
   - `audioHas(name)`、`audioLoop` 返回递增整数句柄等逻辑在 Worker 本地同步维护；
   - `clip`、`play`、`loop`、`setLoop`、`stop`、`setVolume`、`pause` 追加进本帧待发队列 `audioOps[]`，连同帧末相机监听者位姿 `listener: [px,py,pz, fx,fy,fz, ux,uy,uz]` 在每帧结束时合并为一条 `{ type: 'frame-done', audioOps, listener, diag }` 消息发给主线程的真实 `WebAudio` 执行。

### 2.3 Worker 自举与消息协议（`worker-protocol.ts`）

为保持 `pot-dev web` 三文件结构不变，`js/scripts/build.js` 构建 `web.js` 时同时包含主线程 `boot` 与 Worker 入口 `bootWorker`（在 Worker 全局下检测到 `self.__POT_WORKER__ === true` 时挂载 `onmessage`）。主线程创建 Worker 时：
- 若当前页面非 `file:` 且知道 `pot-web.js` URL，优先用 `Blob(['self.__POT_WORKER__=true;importScripts(', JSON.stringify(potWebAbsUrl), ');'])` 启动，复用浏览器脚本缓存；
- 打包时也可将 `__potFiles` 与 `__potBundle`（以及阶段二的 `__potShaders`）通过 `init` 消息一次性传给 Worker，主线程传完后释放自身的 `files` 引用以节省一半字符串内存。

核心消息协议定义：

```ts
export type MainToWorkerMsg =
  | {
      type: 'init'
      canvas3d: OffscreenCanvas
      canvasUi: OffscreenCanvas
      files: Record<string, string>
      bundleSource: string // globalThis.__potBundle 函数源码或模块表
      shaders?: Record<string, PrecompiledWgslEntry>
      storageSnapshot: Record<string, string>
      viewport: { cssW: number; cssH: number; dpr: number; maxRatio: number; focused: boolean }
      search: string
      userAgent: string
      maxTouchPoints: number
      mobileCaps?: boolean
    }
  | { type: 'viewport'; cssW: number; cssH: number; dpr: number; focused: boolean; pointerLocked: boolean }
  | { type: 'input'; events: CompactInputEvent[] }
  | { type: 'stats-req'; reqId: number }
  | { type: 'stop' }

export type WorkerToMainMsg =
  | { type: 'loading'; progress: number; text: string }
  | { type: 'ready'; backend: 'webgpu' | 'webgl2' }
  | { type: 'boot-error'; message: string }
  | { type: 'pointer-lock'; want: boolean }
  | { type: 'storage-set'; key: string; value: string }
  | { type: 'frame'; audioOps: AudioOp[]; listener?: number[]; fps: number; diagText?: string }
  | { type: 'stats-res'; reqId: number; json: string }
```

**降级条件**：当 URL 带 `?potWebWorker=0`、或运行在不支持 `OffscreenCanvas`（或不支持在 `OffscreenCanvas` 上获取 `webgl2` / `webgpu` 上下文）的旧版 WebView 时，`boot()` 自动回退到主线程直接驱动同一套 `createGameLoop()`，共享 100% 的渲染与宿主代码。

---

## 3. 阶段二：构建期 GLSL ES → WGSL 预转译管线

### 3.1 为什么必须在构建期离线转译

WebGPU 的 `createShaderModule` 只接受 WGSL。而 pot 游戏与官方套件（`realistic`、`mech`、`harbor` 等）中存在大量使用 `ctx.gfx.shader` / `ctx.gfx.material` 编写的 GLSL ES 着色器（含 `#include <pot/lit>` 與 Three.js `ShaderChunk` 拼接）。若在浏览器内实时转译，必须随网页下发 `glslang + naga/tint` 两个编译器 WASM（合计超过 4 MB），直接违背零 WASM 约束。

放在 `pot-dev web` 构建阶段离线预转译，网页产物只需携带转译好的纯文本 WGSL 字符串与 JSON 绑定布局，运行时开销与体积几乎为零。

### 3.2 变体收集与离线转译流程（`js/pot-dev/src/wgsl-cook.js`）

在 `js/pot-dev/src/web.js` 的 `buildWeb(gameDir, outDir)` 中，打包 `bundle.cjs` 之后增加一步 `compileWebShaders(gameDir, stageDir)`：

1. **全流程无画面预热收集（100% 精确捕获宏展开后的源码）**：
   复用 `headless.js` 的 `loadGame(gameDir)` 启动游戏并调用 `visitFlowStates(runtime, 2)`；此时在 `HeadlessEngine.gfxProgram(name, vs, fs)` 上挂收集钩子。由于 `js/runtime/src/gfx.ts` 已经完成了 `#include <pot/*>`、套件着色器读取、`dialect: 'three'` 前缀注入、宏 `defines` 拼接及 `toGles300` 展开，钩子拿到的 `(name, vs, fs)` 就是**最终送入图形后端的完整 GLSL ES 3.00/310 源码**。
2. **静态补充扫描**：
   同时扫描 `stageDir/data/**/*.frag|*.vert` 中未被首帧挂载触发的独立着色器对，按标准 `<pot/standard.vert>` 与 `<pot/fullscreen.vert>` 展开补充。
3. **散装 Uniform 收拢与采样器拆分（对齐 `native/pot_gfx/src/compiler.cpp`）**：
   WebGL2 的 GLSL 允许顶层散装 `uniform float uTime; uniform vec4 uTint;`，而 SPIR-V / WGSL 要求非不透明 uniform 必须位于 Uniform Block 内，且纹理与采样器分离。离线预处理脚本按与 `pot_gfx` C++ 编译器完全相同的规则重写 GLSL：
   - 提取所有顶层非 `sampler*` 的 `uniform` 声明，按 `std140` 对齐规则排入 `@group(1) @binding(0)` 的 `layout(std140, set = 1, binding = 0) uniform PotUniforms { ... };`，记录每个字段的 `offset`、`size`、`columns`、`arraySize`；
   - 将每个 `uniform sampler2D uTex;`（或 `samplerCube` / `sampler2DShadow`）重写为成对的 `layout(set = 1, binding = 2*k + 1) uniform texture2D uTex_tex;` 与 `layout(set = 1, binding = 2*k + 2) uniform sampler uTex_smp;`，将源码内的 `texture(uTex, uv)` 替换为 `texture(sampler2D(uTex_tex, uTex_smp), uv)`（`texelFetch` 替换为 `texelFetch(uTex_tex, coord, lod)`）。
4. **调用离线编译器产出 WGSL**：
   工具链优先级：
   - 优先使用 `pot-dev` 开发依赖中的跨平台纯 JS/WASM 离线编译包（仅运行在开发者 Node 进程中，绝不打入网页产物），或仓库本地已构建的 `pot_shaderc --wgsl`（基于 SPIRV-Cross / Tint / Naga 将 SPIR-V 转为 WGSL）；
   - 以 `(vs, fs)` 规范化文本的 FNV-1a 64 位哈希 `shaderKey` 为键，在 `<gameDir>/.pot/shader-cache/` 缓存转译结果，未改动着色器时二次构建 `0 ms` 命中；
   - 将本游戏用到的条目写入 `game.js`：
     ```js
     globalThis.__potShaders = {
       "a83f19c204b1e772": {
         vs: "/* WGSL vertex */ ...",
         fs: "/* WGSL fragment */ ...",
         ubSize: 384,
         uniforms: { "pot_ObjectToWorld": [0, 16, 4], "uDeep": [256, 4, 1] },
         samplers: [["uNoise", 1, 2, "2d"]],
         inputs: { "5": ["aPhase", 1, false] }
       }
     };
     ```

---

## 4. 纯 TS WebGPU 渲染后端详细规格（`wgpu.ts` + `wgpu-gfx.ts`）

### 4.1 坐标、NDC 深度、Y 翻转与正面绕序（核心防坑约定）

WebGPU 与 WebGL2 在底层裁剪空间上有三处关键差异，必须在 `wgpu.ts` 入口一次定死，避免重演单面网格消失或阴影漏光（见 `006` 第 6.11 节与 `native/pot_gfx/README.md`）：

| 维度 | WebGL2 (`gl.ts`) | WebGPU (`wgpu.ts`) | 处理准则 |
|---|---|---|---|
| NDC Z 范围 | `[-1, +1]` | `[0, 1]` | 投影矩阵改用 `[0, 1]` 公式；**主相机与平面反射开启 Reversed-Z**（`near -> 1, far -> 0`，深度缓冲格式 `depth32float`，清除值 `0.0`，比较函数 `greater-equal`），远景深度精度提升数个数量级 |
| NDC Y 与纹理 V 轴 | NDC `+Y` 向上，FBO 纹理 `(0,0)` 在左下 | NDC `+Y` 向上，纹理 `(0,0)` 在左上 | 投影矩阵不翻转 Y，则直接渲染到纹理时图像正向匹配左上 `(0,0)`；全屏后处理 Quad 的 `vUv` 令左上角为 `(0,0)`、右下角为 `(1,1)`；与 `pot_gfx` 的 `pot_ScreenParams` / 平面反射采样坐标逐像素对齐 |
| 正面绕序 | 左手系顺时针正面，设 `gl.frontFace(GL_CW)` | 正常相机下设 `frontFace: 'cw'`，背面剔除 `cullMode: 'back'` | 平面反射镜像相机翻转了手性，管线切换为 `frontFace: 'ccw'`；`wgpu-gfx` 向着色器传入与 D3D11/Metal 一致的 `F_REVERSED_Z` 帧标志；**主光阴影 Pass 强制 `cullMode: 'none'` 双面写深度** |

### 4.2 三层 BindGroup 与全场单次上传 Storage Buffer

为彻底消除 WebGL2 逐物体调用 `uniformMatrix4fv` 的 CPU 开销，内置渲染器固定采用 3 个 BindGroup：

- **`@group(0)` 帧与通道级资源（每个 Pass 只绑定 1 次）**：
  - `binding 0`：`FrameUniforms`（`256 + 64*4 + 16*32 = 1024` 字节对齐 UBO）：含 `view`、`proj`、`viewProj`、`invViewProj`、`planarVP`、各阴影级联矩阵 `cascadeVP[4]`、级联分割距离、`cameraPos`、`time`、雾效四参数、球谐环境光 `sh[9]`、主光方向与颜色、全局附加光数量与参数表；
  - `binding 1`：主光级联阴影数组纹理 `texture_depth_2d_array`（1~4 层） + `binding 2`：`sampler_comparison`（硬件 PCF `less-equal` 或正交线性深度 `[0,1]`）；
  - `binding 3/4`：天空实时反射 Cubemap + `sampler`；
  - `binding 5/6`：平面反射贴图（未启用时绑 1×1 黑贴图）+ `sampler`；
  - `binding 7`：场景只读深度副本贴图（供软粒子、水体深度吸收读取）。
- **`@group(1)` 材质级资源（按材质排序，同材质连续绘制不切换）**：
  - 内置材质：`MaterialUniforms`（64 字节：`tilingOffset`、`normalScale`、`occlusion`、`wet`、`planar`、`cutoff`、`uvMode`）+ `_MainTex`、`_BumpMap`、`_MaskMap` 及其采样器（缺省绑内置 1×1 白/平坦法线/默认遮罩贴图）；
  - `wgpu-gfx` 自定义着色器：绑定 `PotUniforms` 动态偏移 UBO（对齐 256 字节步长，把同一 Program 下多个对象的不同 Uniform 拼进一块大 UBO 用 dynamic offset 切换）+ 反射声明的采样器贴图对。
- **`@group(2)` 全场对象与骨骼大缓冲（整帧仅绑定 1 次、仅 `writeBuffer` 1 次）**：
  - `binding 0`：`var<storage, read> potObjects: array<ObjectInstance>`，每个可见绘制项占 32 个 `f32`（128 字节）：
    - `[0..15]`：`modelMatrix: mat4x4<f32>`
    - `[16..27]`：`normalMatrix: mat3x4<f32>`（3 列 padded `vec4`）
    - `[28..31]`：`baseColor: vec4<f32>`（线性 RGBA）
    - 额外金属度、光滑度、自发光 RGB 压入紧凑字段或扩展为 48 个 `f32`（192 字节）。
  - `binding 1`：`var<storage, read> potBones: array<mat4x4<f32>>`（所有蒙皮实体的骨骼世界×逆绑定矩阵紧凑拼接，对象记录起始 `boneBase` 下标）。
  - **绘制索引技巧**：发出 `pass.drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, objectSlotIndex)`，顶点着色器直接通过 `@builtin(instance_index)`（非多实例普通物体 `instanceCount = 1`，收到的 `instance_index` 就是 `objectSlotIndex`！）零额外顶点属性直接读取 `potObjects[instanceIndex]`。

### 4.3 `GPURenderBundle` 静态地图块零开销重放

针对 `saltline` 港区这类包含数百个静态分块网格的场景：
1. `WebScene` 中的对象若连续 3 帧未发生位姿修改且未绑定 `dynamic` 刚体，自动归入静态槽池（固定在 `potObjects` 缓冲的前半段 `[0 .. staticCap)`，只在对象变化时局部 `writeBuffer` 更新对应 192 字节槽位）。
2. 将所有静态不透明对象按 `(pipelineKey, materialGroupKey, meshId)` 排序后，用 `device.createRenderBundleEncoder` 预录制为 `staticOpaqueBundle`（若开启平面反射，另录一份 `staticPlanarBundle`）。
3. 只要静态集合的拓扑版本号 `staticSceneVersion`（对象增删、显隐切换、材质属性/贴图变更、画质 MSAA 变更时递增）不变，后续每一帧主前向 Pass 只需执行一行 `pass.executeBundles([staticOpaqueBundle])`，紧接着再绘制少量动态实体（角色、子弹、特效）。397 个静态块的每帧 JS 遍历、剔除与命令编码耗时直接降至 **接近 0 ms**（视锥剔除在静态块少于 1000 时直接交给 GPU 硬件裁剪往往比每帧重录更快；超过阈值时可配合 Compute Indirect Draw）。

### 4.4 单帧完整渲染管线顺序

每帧 `WebGpuRenderer.render(scene, width, height, clock)` 创建一个主 `GPUCommandEncoder`，严格按以下 Pass 顺序录制并在末尾单次 `device.queue.submit([encoder.finish()])`：

1. **阴影级联 Pass（1~4 个层）**：目标为 `shadowArrayTex` 的第 `c` 层，使用与 `gl.ts` 完全相同的 `computeShadows` 包围球稳定级联矩阵与 `boundsVisible` 剔除，双面只写深度。
2. **天空反射探针更新（按需）**：`sky` 参数变化时将程序天空画入 64×64 Cubemap 的 6 个面并生成各级 mip，供金属物体环境反射采样。
3. **平面反射 Pass（可选，受 `MobileCaps.planarEvery` 节流）**：镜像相机 + 斜裁剪平面投影渲染到缩放后的离屏 HDR 纹理，必要时生成 mip 链。
4. **离屏 HDR 不透明 Pass**：目标为 `hdrColorTex`（`rgba16float`，若 `effectiveQuality.msaa > 1` 则画到多重采样附件并 `resolveTarget` 到单采样 `hdrColorTex`）与 `mainDepthTex`（`depth32float`，Reversed-Z）：
   - 先画程序天空盒（深度写关，深度比较 `greater-equal` 在 `z = 0` 远平面）；
   - 执行静态 `GPURenderBundle` + 动态内置不透明对象；
   - 执行 `wgpu-gfx` 不透明队列（`queue = 0`）。
5. **可选屏幕空间 AO（Compute Pass，仅桌面或显式开启时）**：当 `scene.render.post.ao > 0` 且非 `mobileCaps` 时，对半分辨率 `mainDepthTex` 跑轻量 GTAO + 双边滤波写入 `aoTex`，供后续合成或环境光调制使用（补齐 WebGL2 缺失的 AO）。
6. **深度拷贝与透明前向 Pass**：若本帧透明队列含 `F_SCENE_DEPTH` 标志，调 `encoder.copyTextureToTexture` 复制一份深度快照；随后开启深度只读测试，按相机距离由远到近依次绘制内置半透明材质（`lit-fade` / `unlit-fade` / `additive`）与 `wgpu-gfx` 透明队列（`queue = 1`）。
7. **后处理链与最终上屏 Pass**：若 `wgpu-gfx` 配置了 `gfxPost` 后处理链（如 `realistic` 套件的泛光、曝光自适应、色调映射、SMAA），依次执行各全屏 Pass，最后一棒直接画入 `canvasContext.getCurrentTexture()`（`bgra8unorm` 或 `rgba8unorm`，代码内做与 `post.ts` 相同的线性 → sRGB 转换）；若未配置后处理链，运行内置 Blit 着色器完成线性 → sRGB 上屏。

---

## 5. 后端选择、容错降级与可观测性

1. **URL 与启动参数控制**：
   - `?potWebBackend=auto`（默认）：检测 `navigator.gpu` → `requestAdapter()` → `requestDevice()`，并且当游戏存在自定义 `gfx` 着色器时检查 `globalThis.__potShaders` 已生成；全部满足则选用 `WebGpuRenderer`，任一条件不满足（或 `requestAdapter` 超时 `> 1500 ms`）立即无缝创建 `WebRenderer`（WebGL2）。
   - `?potWebBackend=webgl2` / `?potWebBackend=webgpu`：开发与自动化测试强制指定后端，便于同屏两个 iframe 并排做像素一致性回归对比。
   - `?potWebWorker=0` / `?potWebWorker=1`：强制开关 `OffscreenCanvas` Worker 模式。
2. **设备丢失恢复与移动端保护**：
   - 监听 `device.lost`：非主动销毁（`reason !== 'destroyed'`）时自动触发一次设备重建，依靠 `WebScene.meshes`（CPU 仍持有原始顶点数组）与 `WebScene.textures`（CPU 持有 RGBA 像素；`gfxBake` 纯 GPU 贴图触发重烘焙或提示刷新）恢复全部 GPU 缓冲与管线。
   - 完全复用 `render.ts` 现有的 `MobileCaps`（移动端默认限 30 帧、阴影级联上限 2、MSAA 1、平面反射 0.25 隔帧）与 `RenderGovernor` 动态降载策略。
3. **诊断条与 `renderStats()` 扩展**：
   - `?potDiag=1` 左下角诊断条前缀增加后端与线程标记，例如 `[wgpu·W] 30fps 帧33.2 ...` 或 `[gl2·M] 30fps ...`；
   - `__potApp.renderStats()`（Worker 模式下返回最近一帧同步过来的缓存快照，另提供异步 `await __potApp.fetchStats()`）新增字段：`backend: "webgpu" | "webgl2"`、`worker: boolean`、`bundleHits: number`、`dynamicDraws: number`、`uboUploadBytes: number`。

---

## 6. 实施里程碑与测试计划

遵循先小例子（`hello-tsx`、`shaders`）跑通、最后在 `saltline` 港区全场景对比验收的原则，拆分为五个独立可提交里程碑：

| 里程碑 | 内容 | 关键文件 | 验证与回归要求 |
|---|---|---|---|
| **M9.1 抽离渲染后端接口** | 定义 `WebRenderBackend` / `WebGfxBackend`；让 `gl.ts` 与 `gfx.ts` 实现该接口并兼容 `OffscreenCanvas`（去掉内部任何残留的 `HTMLCanvasElement` 类型强假设） | `web/backend.ts`、`web/gl.ts`、`web/gfx.ts`、`web/boot.ts` | 存量 `web-*.test.js` 全绿；`hello-tsx` 与 `saltline` WebGL2 画面零变化 |
| **M9.2 `OffscreenCanvas` 单 Worker 化** | 实现 `worker-protocol.ts`、`worker-runtime.ts`、`WorkerAudioProxy`、存储快照与 `Blob` Worker 自举；支持 `?potWebWorker=0/1` 切换与旧环境自动回退 | `web/worker-protocol.ts`、`web/worker-runtime.ts`、`web/boot.ts`、`js/scripts/build.js` | 新增 `js/test/web-worker.test.js`（Node 模拟双端消息通道测试输入、音频队列、存储读写与指针锁状态机）；浏览器实测 `hello-tsx`、`quiz-tsx`、`saltline` 交互、触屏与音效正常 |
| **M9.3 纯 TS WebGPU 核心场景渲染** | 实现 `wgpu.ts` 与 `wgpu-shaders.ts`：覆盖 Reversed-Z 相机、程序天空、球谐环境光、`PotLit`/`PotUnlit`、蒙皮、级联阴影、平面反射与 StorageBuffer 合批 | `web/wgpu.ts`、`web/wgpu-shaders.ts` | 新增 `js/test/web-wgpu-pack.test.js`（Node 侧单测矩阵/光照/对象缓冲打包与 Reversed-Z 投影公式）；`hello-tsx`、`levels-tsx` 在 `?potWebBackend=webgpu` 与 `webgl2` 下同屏像素亮度均值偏差 `< 1.5/255` |
| **M9.4 构建期 WGSL 预转译与 `WebGpuGfx`** | 在 `pot-dev` 实现 `wgsl-cook.js`（收集展开后的 GLSL、收拢 UBO、拆分采样器、输出 `__potShaders`）；实现 `wgpu-gfx.ts`（自定义顶点/实例属性、`gfxBake` MRT、`gfxPost` 后处理链） | `js/pot-dev/src/wgsl-cook.js`、`js/pot-dev/src/web.js`、`web/wgpu-gfx.ts` | 新增 `js/test/wgsl-cook.test.js`（覆盖 `games/shaders` 与 `kits/realistic` 全部着色器转译无报错且反射偏移准确）；`games/shaders` 在 WebGPU 下全特性跑通 |
| **M9.5 `GPURenderBundle` 静态加速与 `saltline` 验收** | 在 `wgpu.ts` 加入静态槽池与 `GPURenderBundle` 缓存及失效机制；选做桌面端半分辨率 GTAO；全量压测 `saltline` | `web/wgpu.ts`、`web/scene.ts` | `saltline` 港区 397 分块在 WebGPU + Worker 下稳定 60fps（桌面）/ 30fps（移动），渲染 CPU 提交耗时较 WebGL2 下降 50% 以上，无阴影漏光、无绕序翻面与显存泄漏 |
