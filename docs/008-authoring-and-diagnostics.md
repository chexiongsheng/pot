# 008 pot：语义化建模套件、脚本化资产预构建与诊断增强设计

状态：设计定稿，待按第 6 节里程碑分步实施
关联文档：`001-game-runner-design.md`、`004-high-level-api-design.md`、`006-unity-vs-webview-perf.md`、`007-build-cli-and-ci.md`

## 0. 摘要与设计边界

当前 pot 已跑通“TSX 高层 DSL + 套件复用 + Runner 热重载 + CLI/MCP 闭环 + Web 原生导出”的完整链路，但在 AI 自主构建复杂 3D 游戏时仍有五处高频摩擦点：

1. **自写 3D 资产全靠手算矩阵拼图元**：套件之外需要新机甲、载具、武器或建筑时，AI 只能用 `cube` / `cylinder` / `sphere` 硬算局部坐标拼凑（如 `kits/mech/hound.ts`），耗费大量 token 且极易产生悬空、错位或穿模。
2. **纯运行时生成受制于冷启动预算**：`warm()` 预算在百毫秒级，无法在启动时做高段数圆角、复杂网格布尔、UV 展开或 AO/法线贴图烘焙；而改存 `.glb` / `.png` 又会丧失“资产即 TS 代码、Git 可 diff、AI 可直接改参”的优势。
3. **单视角截图掩盖空间缺陷**：`pot-dev screenshot` 仅截取游戏主相机透视图，正面看正常的场景在侧面可能浮空半米或静态碰撞体互相穿插。
4. **校验报错缺少结构化处方**：`pot-dev check` 返回纯文本字符串，AI 遇到框架特有的坐标、键名、组件嵌套或碰撞偏移问题时需多轮试错。
5. **自定义着色器缺少帧内自省**：`ctx.gfx` 着色器出现黑屏、过曝、采样失效或半透明遮挡错误时，AI 无法直接读取当前激活的 Pass、RT 尺寸、Uniform 实时值与贴图槽状态。

本文在不改动 World 纯数据内核、不引入重型 CAD 内核、尽量保持 Runner 二进制长期稳定的前提下，给出上述五项能力的落地规格：

| 模块 | 位置 | 是否需重建 Runner | 核心产出 |
|---|---|---|---|
| 1. 语义化建模套件 | `kits/model/`（`@pot/kit/model`） | 否 | 半边可编辑网格、`sel.*` 语义选择器、硬表面算子、标准机械件 `recipes`、刚性关节 `rig` |
| 2. 脚本化资产预构建 | `js/pot-dev/src/cook.js` + `js/runtime/src/scene.ts` | 否 | `src/assets/*.cook.ts` 离线生成 `data/.cooked/*.json`，跨 Unity/Web/Node 免改宿主秒级加载 |
| 3. 正交四视图与空间自检 | `PotOrthoCapture.cs` + `world/spatial-check.ts` | 正交截图需；空间自检不需 | `pot-dev screenshot --ortho` 四象限正交拼图；`pot-dev check` 内置地面穿插/悬空/碰撞重叠检查 |
| 4. 结构化诊断与 `hint` | `js/runtime/src/world/diagnostics.ts` + `builder.js` | 否 | 统一 `PotDiagnostic`（`code` + `expected` + `hint`），兼容既有 `errors: string[]` |
| 5. `ctx.gfx` 单帧诊断 | `PotGfx.cs` + `web/gfx.ts` + `devtools` | Unity 端需（Web 端不需） | `pot-dev gfx inspect` / `pot_gfx_inspect`，输出激活程序、绘制队列、Uniform、贴图槽与耗时 |

---

## 1. 语义化网格建模套件（`@pot/kit/model`）

### 1.1 坐标系与底层数据模型

`kits/realistic/geo.ts` 因历史移植沿用了右手系（`-Z` 向前，`toMesh` 时翻转 Z 与绕序）。新建的 `kits/model/` **直接采用 pot 与 Unity 原生左手系**：

- **坐标与单位**：`+X` 向右、`+Y` 向上、`+Z` 向前；长度单位为米（`m`），角度单位为度（`deg`），正面绕序为顺时针（与 `PotScene.Mesh` 及 `web/mesh.ts` 一致）。
- **网格拓扑结构（`EditMesh`，位于 `kits/model/mesh.ts`）**：采用纯 TS 实现的流形多边形（n-gon）半边网格，作者态坐标用 `Float64Array` 保证连续倒角/切割的数值稳定性，导出时转为 `Float32Array`：
  - `vertices`：`Float64Array`（`xyz`），按紧凑槽位存放。
  - `faces`：`Face[]`，每面保存顶点环 `verts: number[]`、材质槽 `slot: number`、线性颜色 `color: [number, number, number, number]`、磨损系数 `wear: number`、创建来源 `{ label: string; role: string } | null`，以及标签集合 `tags: Set<string>`。
  - `edgeFlags`：以无向边键 `min(u,v) * stride + max(u,v)` 记录手工标记的 `EDGE_SHARP`（硬边）与 `EDGE_SEAM`（UV 缝）。
- **会话与确定性契约**：`model(options?: { tolerance?: number; maxFaces?: number; seed?: number })` 创建独立建模会话（默认 `tolerance = 1e-5`、`maxFaces = 65536`）。内部禁止调用 `Math.random()` 或 `Date.now()`；表面微噪点统一使用坐标确定性哈希。一旦某一步算子抛出 `ModelError`，会话标记为 poisoned，后续算子跳过并在 `finish()` 报告首个错误及操作序号。

### 1.2 语义选择器 `sel`（`kits/model/sel.ts`）

AI 严禁通过面下标或顶点下标选面（编辑后下标即漂移）。所有局部操作均接收 `FaceSelector` 或 `EdgeSelector` 表达式，每次算子执行时动态求值：

```ts
export interface FaceSelector {
  eval(mesh: EditMesh): number[]
  readonly expr: string
  and(other: FaceSelector): FaceSelector
  or(other: FaceSelector): FaceSelector
  not(): FaceSelector
  grow(steps?: number): FaceSelector
  shrink(steps?: number): FaceSelector
  largest(count?: number): FaceSelector
  smallest(count?: number): FaceSelector
  one(): FaceSelector // 结果不为恰好 1 个面时抛 model-selection-cardinality
  edges(include?: 'boundary' | 'interior' | 'all'): EdgeSelector
}

export const sel = {
  all(): FaceSelector,
  tag(name: string): FaceSelector,
  /** 匹配带 label 的算子生成的特定语义面：role 如 'top' | 'side' | 'inner' | 'rim' | 'bevel' | 'cap' */
  createdBy(label: string, role?: string): FaceSelector,
  /** 法线朝向匹配：dir 支持 '+x'|'-x'|'+y'|'-y'|'+z'|'-z' 或任意 Vec3，angleDeg 默认 15° */
  facing(dir: AxisDir | Vec3, angleDeg?: number): FaceSelector,
  /** 沿指定方向质心最靠极端的 count 个面（默认 1） */
  extreme(dir: AxisDir | Vec3, count?: number): FaceSelector,
  inBox(min: Vec3, max: Vec3): FaceSelector,
  near(point: Vec3, count?: number): FaceSelector,
  edges: {
    all(): EdgeSelector,
    sharp(): EdgeSelector,
    /** 相邻两面二面角满足 '>' | '<' 指定角度（平面为 0°，直棱角为 90°） */
    dihedral(op: '>' | '<', angleDeg: number): EdgeSelector,
    parallel(axis: AxisDir | Vec3, angleDeg?: number): EdgeSelector,
    boundary(): EdgeSelector,
  },
}
```

**空选择保护**：任何算子收到的选择器求值为空集时，绝不默认作用于全部，而是立即抛出 `ModelError('model-selection-empty')`。若选择器是 `facing('+z')` 选空而 `+y` 非空（或相反），错误的 `hint` 自动提示左手系轴向核对建议。

### 1.3 核心建模算子（`kits/model/ops.ts`）

`ModelSession` 提供以下链式或独立调用算子，每个改变拓扑的算子均支持可选 `{ label?: string; tag?: string; color?: Color; wear?: number }`：

| 类别 | 方法签名 | 功能与生成的 `role` 标记 |
|---|---|---|
| 基础体块 | `m.box({ size: Vec3, center?: Vec3, anchor?: 'center' \| 'bottom', tag?, label? })` | 轴对齐六面体；`anchor: 'bottom'` 时底面贴 `y = 0`（角色/道具防陷地默认推荐） |
| 基础体块 | `m.cylinder({ radius, radiusTop?, height, segments?: number, axis?: 'x'\|'y'\|'z', center?, anchor? })` | 圆柱/圆台；端面标 `cap`，柱面标 `side` |
| 基础体块 | `m.sphere({ radius, widthSegments?, heightSegments?, center?, scale?: Vec3 })` | 经纬球/椭球体 |
| 轮廓成型 | `m.extrudePolygon({ contour: [number, number][], holes?: [number, number][][], depth, plane?: 'xy'\|'xz'\|'yz', bevel?: number, label? })` | 2D 多边形（支持圆头槽 `slot2d`、切角矩形 `octRect2d` 带孔耳耳切三角化）挤出成型；端面 `cap`、侧面 `side`、倒角 `bevel` |
| 轮廓成型 | `m.revolve({ profile: [number, number][], segments?: number, axis?: 'x'\|'y'\|'z', angleDeg?: number, label? })` | 旋转体（炮管、轮毂、喷口、销钉） |
| 轮廓成型 | `m.sweep({ profile: [number, number][], path: Vec3[], closed?: boolean, twistDeg?: number, scaleEnd?: number, label? })` | 沿折线或 Catmull-Rom 样条扫掠（管路、护栏、机甲骨架） |
| 局部拓扑 | `m.inset(faces: FaceSelector, { thickness: number, depth?: number, region?: 'each' \| 'merged', label? })` | 面内缩生出边框；内面标 `inner`，边框环标 `rim`（舱门、观察窗核心算子） |
| 局部拓扑 | `m.extrude(faces: FaceSelector, { distance: number, scale?: number \| [number, number], region?: 'each' \| 'merged', label? })` | 沿面法线或给定方向挤出/内凹；顶面标 `top`，侧壁标 `side` |
| 局部拓扑 | `m.bevel(edges: EdgeSelector, { width: number, segments?: number, label? })` | 边倒角（`segments = 1` 斜切角，`segments >= 2` 圆弧过渡）；自动将 `width` 夹紧在相邻最短边长的 45% 以内防止面自交翻转，发生夹紧时记入 `diagnostics` |
| 局部拓扑 | `m.panelLine(edges: EdgeSelector, { width: number, depth: number, profile?: 'u' \| 'v' \| 'square', label? })` | 沿选中边切出装甲分件刻线槽，槽底标 `groove` |
| 局部拓扑 | `m.shell(openFaces: FaceSelector | null, { thickness: number, direction?: 'in' \| 'out', label? })` | 删去开口面后将薄壳加厚为闭合双层壁实体 |
| 变换复制 | `m.transform(faces: FaceSelector, { translate?: Vec3, rotate?: Vec3, scale?: Vec3 \| number, pivot?: Vec3 })` | 局部面集刚体/缩放变换（可用于楔形收口 `taper`） |
| 变换复制 | `m.mirror({ axis?: 'x' \| 'y' \| 'z', weldTolerance?: number })` | 跨轴镜像翻转绕序并焊接轴上重合顶点（建半边机身再对称闭合） |
| 变换复制 | `m.array(source: FaceSelector \| EditMesh, opts: LinearArray \| RadialArray \| CurveArray)` | 线性阵列、绕轴环形阵列、沿曲线等距切向对齐阵列 |
| 组合外观 | `m.append(other: ModelSession \| EditMesh, transform?: { at?: Vec3; rot?: Vec3; scale?: Vec3 \| number; tag?: string })` | 将子部件并入当前会话 |
| 组合外观 | `m.paint(faces: FaceSelector, color: Color, opts?: { wear?: number; aoFloor?: number })` | 按面赋予基础色、边缘磨损度与朝下环境暗部权重 |
| 组合外观 | `m.markSharp(edges: EdgeSelector, sharp?: boolean)` / `m.uvProject(opts?: { mode?: 'box' \| 'planar' \| 'cylindrical'; scale?: number })` | 标记硬法线边界（默认导出时对未标记边按 `autoSmoothDeg = 42` 切分硬边）；按米制比例自动生成完整 `uv0` |

**导出契约**：
- `m.finish(opts?: { normals?: 'auto' | 'weighted' | 'flat'; autoSmoothDeg?: number; uvScale?: number; tangents?: boolean }): MeshBuildResult`：未投影 UV 的面自动按米制盒式投影补齐；按硬边、材质槽与 UV 缝切分渲染顶点，计算面积/角度加权法线与 MikkTSpace 近似切线，将线性顶点色按分段公式编码为 sRGB（保留 HDR `> 1` 倍数），输出 `{ mesh: MeshData, bounds: { min: Vec3; max: Vec3 }, vertexCount, triangleCount, diagnostics }`。
- `m.register(ctx: Context, name: string, keySeed?: string): Shape`：若 `ctx.scene.meshCached(name, hash)` 命中则直接跳过上传，否则调 `ctx.scene.mesh(name, result.mesh, { key: hash })` 并返回 `'mesh:' + name`。

### 1.4 机械标准件配方 `recipes` 与关节组装 `rig`（`kits/model/recipes.ts`、`rig.ts`）

为避免 AI 反复手写紧固件与关节几何，`@pot/kit/model` 直接内置参数化部件生成函数（全部返回 `ModelSession`，可直接 `m.append` 或 `m.array`）：

- **紧固件与表面细节**：`recipes.rivet({ radius, headHeight, dome?: boolean })`（圆头/平头铆钉）、`recipes.hexBolt({ mSize, headHeight, washerRadius? })`（外六角螺栓带垫圈）、`recipes.panelLatch({ width, length, depth })`（装甲锁扣）、`recipes.ventSlats({ width, height, depth, count, tiltDeg? })`（百叶散热格栅）。
- **传动与连接结构**：`recipes.hinge({ pinRadius, knuckleRadius, length, knuckles?: number })`（多节插销铰链）、`recipes.piston({ cylinderRadius, rodRadius, stroke, extension })`（液压缸筒+活塞杆）、`recipes.gear({ module, teeth, thickness, boreRadius, hubRadius? })`（渐开线简化直齿轮）、`recipes.cable({ points: Vec3[], sag?: number, radius, radialSegments?: number, fittings?: boolean })`（悬链线自然下垂线缆带两端接头）。
- **刚性关节树与运动穿模扫描 `rig()`**：
  - `const r = rig()` → `r.joint(name, { parent, pivot: Vec3, kind: 'fixed' | 'revolute' | 'prismatic', axis?: Vec3, limits?: [number, number] })` → `r.part(jointName, session, { name?, designedContacts?: string[] })`。
  - `r.pose(anglesOrOffsets)`：计算正向运动学（FK）各关节世界矩阵，超出 `limits` 自动夹紧或报错。
  - `r.scanInterference(poseList)`：对非父子豁免（且不在 `designedContacts` 中）的刚性部件对，在给定关键姿态序列下先做世界 AABB 粗筛，再做三角面 BVH 相交检测，返回 `{ ok: boolean, collisions: [{ poseIndex, partA, partB, depth, suggestedOffset: Vec3 }] }`。
  - `r.toSkinnedMesh()`：将所有部件顶点变换到根空间（或保留骨骼局部空间）并写入 `boneIndices: Int32Array`（每顶点单骨骼权重 1），直接配合 `ctx.scene.spawn({ shape: 'mesh:...', bones })` 与 `scene.setTransforms` 实现单网格多关节渲染（替代 `kits/mech/hound.ts` 手写的 `Rig` 类）。

---

## 2. 脚本化资产构建期预构建（Cook）与缓存

### 2.1 设计取舍：为什么用 `data/.cooked/*.json`（Base64 块）而非裸二进制文件

核对现有宿主契约（`js/runtime/src/host.ts`、`js/pot-dev/src/web.js`）：
- `Host` 接口目前仅要求宿主实现 `readText(path: string): string | null`，未要求 `readBytes`；
- `pot-dev web` 构建单页应用时，`asText()` 会跳过含 `NUL` 字节的二进制文件，将纯文本资源统一内联进 `game.js` 的 `globalThis.__potFiles`。

若为 Cook 资产新发明二进制读取协议，必须同时修改 Unity `GameFS.cs`、Puerts 绑定、Web 宿主加载器与 Node 测试宿主，并强制升级 Runner。反之，采用**确定性 JSON 元数据 + Base64 编码 TypedArray 载荷**写入 `data/.cooked/<asset>.json`：
- **零宿主改动**：Unity Runner、独立发布包、Web 原生宿主、Node `pot-dev test` 全部通过现成的 `ctx.data.load` 读取；
- **解码极快**：10 万面以内的游戏资产编码后通常仅几十至几百 KB，V8 与现代浏览器解码 Base64 还原为 `Float32Array` / `Uint32Array` 耗时 `< 1 ms`，而省去的是构建期数十至数百毫秒的复杂倒角、重拓扑或离线程序贴图烘焙计算；
- **Git 与构建友好**：`.gitignore` 默认忽略 `data/.cooked/`（只提交几 KB 的 `src/assets/*.cook.ts` 源码），`pot-dev` 在开发、检查、打包与导出网页时自动增量生成。

### 2.2 源码编写约定与离线贴图烘焙辅助

游戏目录下放在 `src/assets/*.cook.ts` 的文件被识别为预构建资产配方（不作为运行时单元打入 `bundle.cjs`）：

```ts
// src/assets/turret.cook.ts
import { defineAssetCook } from '@pot/kit/model/cook'
import { model, sel, recipes } from '@pot/kit/model'

export default defineAssetCook({
  params: { barrelLen: 1.4, armorBevel: 0.025 },
  build({ params, bake }) {
    const base = model()
    base.box({ size: [1.2, 0.45, 1.2], anchor: 'bottom', tag: 'hull' })
    base.bevel(sel.edges.dihedral('>', 45), { width: params.armorBevel, segments: 2 })
    base.array(recipes.rivet({ radius: 0.015, headHeight: 0.008 }), {
      linear: { count: 6, start: [-0.5, 0.45, 0.52], step: [0.2, 0, 0] },
    })
    const built = base.finish()
    // 可选：CPU 确定性程序贴图或顶点/UV 环境光遮蔽（AO）贴图生成
    const aoMap = bake.ambientOcclusion(built.mesh, { width: 256, height: 256, rays: 32, maxDist: 0.4 })
    return {
      meshes: { turretBase: built.mesh },
      textures: { turretAo: aoMap }, // { width, height, linear: true, rgba: Uint8Array }
    }
  },
})
```

### 2.3 产物格式（`PotCookedBundle v1`）与增量指纹

输出文件路径为 `<gameDir>/data/.cooked/<relName>.json`：

```json
{
  "potCooked": 1,
  "source": "src/assets/turret.cook.ts",
  "fingerprint": "sha256:9f84c2...",
  "meshes": {
    "turretBase": {
      "vertexCount": 842,
      "indexCount": 2160,
      "bounds": { "min": [-0.6, 0, -0.6], "max": [0.6, 0.458, 0.6] },
      "positions": "<base64 Float32LE>",
      "normals": "<base64 Float32LE>",
      "uvs": "<base64 Float32LE>",
      "colors": "<base64 Float32LE>",
      "tangents": "<base64 Float32LE>",
      "indices": "<base64 Uint32LE>",
      "boneIndices": "<可选 base64 Int32LE>",
      "weights": "<可选 base64 Float32LE>"
    }
  },
  "textures": {
    "turretAo": {
      "width": 256,
      "height": 256,
      "linear": true,
      "mipmaps": true,
      "wrap": "clamp",
      "filter": "bilinear",
      "rgba": "<base64 Uint8>"
    }
  }
}
```

**增量构建与热重载衔接（`js/pot-dev/src/cook.js`）**：
1. 用 `esbuild.build({ entryPoints: [cookFile], bundle: true, write: false, metafile: true, platform: 'node', format: 'cjs' })` 打包单个 `.cook.ts`，对 `metafile.inputs` 所有依赖源码内容计算 SHA-256 得到 `fingerprint`。
2. 若目标 `data/.cooked/<name>.json` 已存在且 `fingerprint` 一致，直接跳过执行（耗时 `< 5 ms`）。
3. 未命中时在受控 `vm` 上下文（超时预算 15s，屏蔽 `fetch` / `fs` / 非确定性随机）执行 `build()`，编码并原子写入 `.tmp` 后重命名到 `data/.cooked/<name>.json`。
4. **生命周期自动挂载**：
   - `pot-dev check`、`pot-dev build`、`pot-dev pack`、`pot-dev web`、`pot-dev test` 入口前自动调用 `cookAll(gameDir)`；
   - `pot-dev dev` 守护进程用 `fs.watch` 监听 `src/assets/`，文件保存时自动后台增量重算对应的 `data/.cooked/<name>.json`；Runner 自身监听到 `data/.cooked/` 文件变化后，会走现有的 `devtools.changed` → `rt.data.invalidate` → 热重载读取该资产的游戏单元，无需新增任何 WebSocket 协议。
5. **运行时加载 API（`js/runtime/src/scene.ts`）**：
   - `ctx.scene.cookedMesh(assetName: string, meshKey?: string): Shape`：通过 `ctx.data.load('.cooked/' + assetName + '.json')` 读取并登记单元数据依赖；以 `${bundle.fingerprint}:${meshKey}` 作为缓存键调用 `meshCached`，未命中时解码 Base64 调 `ctx.scene.mesh(...)`，返回 `'mesh:cooked/' + assetName + '/' + meshKey`。
   - `ctx.scene.cookedTexture(assetName: string, texKey?: string): Texture`：解码 `rgba` 创建并返回随当前单元生命周期自动销毁（或按指纹复用的）`Texture` 句柄。

---

## 3. 正交四视图截图与空间穿模/悬空自检

### 3.1 正交四视图截图（`pot-dev screenshot --ortho`）

**目标**：让 AI 一次调用即可拿到带米制标尺、坐标轴向与包围盒尺寸的前/右/顶/轴测 2×2 标准工程拼图，一眼定位悬空、歪斜、比例失调与穿模。

**CLI 与 MCP 接口**：
- CLI：`pot-dev screenshot [out.png] [width=1024] [--ortho] [--target <entityPath|tag>] [--grid] [--json]`
- MCP：`pot_screenshot` 新增可选参数 `ortho: boolean`、`target: string`（只框选匹配特定 key 路径前缀或标签的实体，省略时框选全场景可见渲染体）、`grid: boolean`（默认 `ortho` 下为 `true`）。

**Runner 端实现规格（`packages/com.pot.devtools/Runtime/PotOrthoCapture.cs` + `PotDevClient.cs`）**：
1. `PotDevClient.Command` 新增字段 `public bool ortho; public string target; public bool grid = true;`。当 `ortho == true` 时进入 `CaptureOrthoCoroutine`。
2. **场景包围盒求取**：收集场景内所有 `Renderer.enabled && gameObject.activeInHierarchy`（排除天空盒与粒子）的世界 `Bounds` 并集；若传了 `target`，先调一次 JS 辅助函数查出目标实体对应的引擎对象 ID 集合，仅合并这些对象子树下的 `Renderer.bounds`，再按最大边长外扩 12% 留白得到观察盒 `focusBounds`（中心 `C`，半跨度 `R = max(extents.x, extents.y, extents.z) * 1.12`）。
3. **四象限离屏渲染**：创建单张 `W × W`（默认 `1024 × 1024`，每象限 `512 × 512`）临时 `RenderTexture`，新建临时隐藏 `Camera`（`orthographic = true`，`orthographicSize = R`，`nearClipPlane = 0.01f`，`farClipPlane = R * 6f`，深灰纯色背景 `#1E2229` 以便看清暗部轮廓，关闭泛光/雾效干扰）：
   - 左上象限 `(0, H/2, W/2, H/2)`：**Front（前视，从 `+Z` 望向 `-Z` 或 `-Z` 望向 `+Z` 明确标注 `FRONT (-Z -> +Z) | X-Y`）**，相机置于 `C + (0, 0, -R * 3)`，`LookAt(C)`；
   - 右上象限 `(W/2, H/2, W/2, H/2)`：**Right（右视，`+X -> -X | Z-Y`）**，相机置于 `C + (R * 3, 0, 0)`，`LookAt(C)`；
   - 左下象限 `(0, 0, W/2, H/2)`：**Top（顶视，`+Y -> -Y | X-Z`）**，相机置于 `C + (0, R * 3, 0)`，`up = (0, 0, 1)`；
   - 右下象限 `(W/2, 0, W/2, H/2)`：**Iso（轴测，`Yaw 45° Pitch 35.264°`）**，相机置于 `C + normalize(1, 0.816, -1) * (R * 3)`。
4. **网格与标尺叠加**：使用 `GL.Lines`（内置 `Hidden/Internal-Colored` 着色器）在三个正交象限绘制自适应步长网格（步长按 `R` 在 `0.1m / 0.5m / 1m / 5m / 10m` 中选取使每象限约 8~12 格）、`y = 0` 地平基准亮线、象限十字分割线；在读回的 `Texture2D` 左上角或通过返回 JSON 附带精确标尺元数据：
   ```json
   {
     "png": "<base64>",
     "width": 1024,
     "height": 1024,
     "ortho": true,
     "bounds": { "min": [-4.2, 0.0, -5.0], "max": [4.2, 2.8, 5.0], "size": [8.4, 2.8, 10.0] },
     "gridStepMeters": 1.0,
     "quadrants": { "topLeft": "front(-Z->+Z)", "topRight": "right(+X->-X)", "bottomLeft": "top(+Y->-Y)", "bottomRight": "iso" }
   }
   ```
5. 渲染完毕立即销毁临时相机与 `RenderTexture`，主相机与游戏帧状态零污染。

### 3.2 静态空间自检（`js/runtime/src/world/spatial-check.ts`）

无需启动 Unity Runner，直接在 Node 无画面宿主（`pot-dev check`）以及运行期 `pot-dev query spatial` 中对每个流程状态（`flowStates`）挂载后的实体布局做几何合理性检查：

1. **无画面宿主的包围盒追踪（`js/pot-dev/src/headless.js`）**：
   - 图元标准局部 AABB：`cube` / `sphere` / `cylinder`（高 2 半径 0.5 或按 Unity 标准原语精确对齐：`cube` `[-0.5..0.5]^3`、`sphere` `[-0.5..0.5]^3`、`capsule` / `cylinder` `[-0.5, -1, -0.5]..[0.5, 1, 0.5]`、`plane` `[-5, 0, -5]..[5, 0, 5]`、`quad` `[-0.5, -0.5, 0]..[0.5, 0.5, 0]`）；
   - `HeadlessEngine.mesh(name, positions)` 遍历 `Float32Array(positions)` 计算并保存局部 AABB `meshBounds.set(name, { min, max })`；
   - `HeadlessEngine` 记录每个 `spawn` 对象的 `shape`、`parent`、局部/世界变换与 `visible`，即可算出任意实体视觉子树的世界 AABB `visualBounds(entityId)`，与 `world` 中 `body` 积木声明的物理碰撞盒 `colliderBounds(entity)` 对照。
2. **四条内置空间规则**：
   - `POT-SPATIAL-001`（地面穿插 `ground-sink`，`warn`）：带 `moveTopdown` / `moveFps` 或 `body.solid` 的非地面实体，其底部 `minY` 落在承载地面顶面之下 `[-0.8m, -0.05m]` 区间（常见原因：`box` 中心在原点、`at` 的 `y` 却填了 `0` 导致下半截埋进地板）。
   - `POT-SPATIAL-002`（角色/道具异常悬空 `unexpected-float`，`warn`）：地面角色（带 `moveTopdown` 或初始应落地的单位）底部距离下方最近静态 `solid` 表面 `> 1.5m` 且下方完全没有承载碰撞体（脚下踩空出生即坠落深渊）。
   - `POT-SPATIAL-003`（静态刚体互相严重穿插 `solid-overlap`，`warn`）：两个 `body.solid === true` 且均不移动的实体碰撞盒，在三轴上的重叠深度均超过各自对应轴尺寸的 `35%` 且 `> 0.15m`（排除墙壁拼接的薄接缝，专抓摆重位置或复制忘改坐标的穿模体块）。
   - `POT-SPATIAL-004`（碰撞盒与视觉模型严重脱节 `collider-mismatch`，`warn`）：实体同时具备非空视觉网格与 `body` 碰撞盒，但两者中心偏移超过视觉尺寸的 `60%` 或体积比相差 `> 8` 倍且未显式声明触发区。

---

## 4. 结构化校验诊断与修复处方 `hint`

### 4.1 统一诊断结构（`js/runtime/src/world/diagnostics.ts`）

将分散在 `builder.js`、`tree.ts`、`inspect.ts`、`headless.js` 中的散装报错收敛为统一结构：

```ts
export interface PotDiagnostic {
  /** 稳定错误码，便于检索与统计 */
  code: string
  severity: 'error' | 'warn'
  /** 单行人类可读摘要（同步格式化进旧版 errors/warnings 字符串数组以保持兼容） */
  message: string
  /** 相对游戏目录的文件路径与行号（1-based） */
  file?: string
  line?: number
  column?: number
  /** 出问题的 TSX 实体 key 路径或流程状态 */
  entityPath?: string
  flowState?: string
  actual?: unknown
  expected?: string
  /** 直接告诉 AI 该怎么改的一句话可执行处方 */
  hint: string
}
```

### 4.2 高频误用诊断目录与内置处方

除现有语法、类型与被禁全局检查外，`pot-dev check` 新增 AST + 求值期的精准误用拦截：

| 错误码 | 级别 | 触发条件 | 自动生成的 `hint` 示例 |
|---|---|---|---|
| `POT-MANIFEST-001` | `error` | `manifest.plugins` 引用的单元文件不存在 | 在 `src/plugins/` 下创建对应 `.tsx`/`.ts`，或从 `manifest.json` 的 `plugins` 数组移除该名字 |
| `POT-TSX-001` | `error` | 给 `definePrefab` 产出的标签或 `<entity>` 传入了子元素 | Prefab 展开为单个扁平实体，不支持父子嵌套；需组合多实体请改写为普通函数组件返回 `<>...</>` |
| `POT-TSX-002` | `error` / `warn` | 未知积木名或积木属性名拼错 | 基于编辑距离给出最接近的候选名（如 `未知字段 smoothess，是否指 smoothness？`）及 `pot-dev blocks --name <block>` 查询命令 |
| `POT-INPUT-001` | `warn` | 源码中 `ctx.input.key(...)` 或按键规则传入 `'left'` / `'right'` / `'up'` / `'down'` / `'enter'` / `'esc'` | 运行时方向键名固定为 `'leftarrow'`/`'rightarrow'`/`'uparrow'`/`'downarrow'`，回车统一写 `'return'`，退出写 `'escape'` |
| `POT-PORT-001` | `warn` | 游戏源码直接使用 `window` / `document` / `localStorage` / `setTimeout` / `fetch` | Web 与独立包环境不一致：存档用 `state`，延时用 `ctx.timer` / `<rule on="after">`，屏幕尺寸用 `ctx.input.screen` |
| `POT-STAGE-001` | `warn` | 同一挂载树出现多个 `<stage>`，或相机 `at` 与 `look` 重合导致退化 | 每个场景最多保留一个 `<stage>`，并确保 `camera.at` 与 `camera.look` 距离大于 `0.01` |
| `POT-SPATIAL-001..004` | `warn` | 第 3.2 节检测到的陷地、踩空、碰撞重叠、碰撞与视觉脱节 | 给出具体实体的 `at` 当前值与消除穿插所需的目标坐标修正量（如 `建议将 at[1] 从 0 改为 0.5`） |

**向后兼容**：`checkGame(gameDir)` 返回 `{ ok, errors, warnings, diagnostics, types }`。旧调用方继续读 `errors: string[]`；`pot-dev check --json` 与 MCP `pot_check` 完整返回 `diagnostics` 数组。

---

## 5. `ctx.gfx` 单帧渲染状态与耗时诊断（`pot-dev gfx inspect`）

### 5.1 宿主接口与 JSON 协议

在 `js/runtime/src/host.ts` 的 `Engine` 接口新增可选只读方法：

```ts
/** 返回最近一帧运行时着色器（gfx）的状态与统计快照 JSON；不支持时可省略 */
gfxInspect?(filterJson?: string): string
```

返回 JSON 结构（Unity `PotGfx.cs` 与 Web `WebGfx` 严格对齐字段名）：

```ts
export interface GfxInspectReport {
  backend: 'd3d11' | 'metal' | 'gles3' | 'webgl2' | 'webgpu' | ''
  supported: boolean
  unsupportedReason?: string
  frameStats: {
    opaqueDraws: number
    transparentDraws: number
    shadowDraws: number
    postPasses: number
    bakeCount?: number
    nativePtrFetches?: number
    nativePtrCacheHits?: number
    packTimeUs?: number
    shaderCacheHits?: number
    shaderCacheMisses?: number
  }
  programs: {
    name: string
    ok: boolean
    lastError?: string
    vsUniformBytes: number
    fsUniformBytes: number
    samplers: { name: string; slot: number }[]
    customAttributes: string[]
  }[]
  draws: {
    entityId: number
    entityName?: string
    program: string
    queue: 'opaque' | 'transparent'
    shadows: boolean
    meshVertices: number
    instanceCount: number
    state: {
      cull: 'back' | 'front' | 'none'
      depthWrite: boolean
      depthTest: boolean
      blend: 'none' | 'alpha' | 'additive' | 'premultiplied'
      sceneDepth: boolean
    }
    uniforms: Record<string, number[] | string> // 数组长于 16 时截断为摘要 "[Float32x64]"
    textures: { name: string; texId: number; valid: boolean; width?: number; height?: number }[]
  }[]
  post: {
    enabled: boolean
    passes: { index: number; program: string; active: boolean; scale: number; format: string }[]
  }
  hints: string[]
}
```

### 5.2 自动诊断规则（`hints` 生成）

在 `js/runtime/src/gfx.ts`（或 `devtools/src/agent.ts`）对 `GfxInspectReport` 自动扫描常见渲染事故并追加 `hints`：
1. **未绑定贴图槽**：`program.samplers` 声明了自定义采样器（非 `pot_*` 内置贴图），但对应 `draw.textures` 中未设置或 `valid === false` → 提示具体 `entityId`、采样器名与回退行为。
2. **透明队列写深度**：`queue === 'transparent'` 且 `blend !== 'none'` 但 `state.depthWrite === true` → 提示多层粒子/水面互相硬裁切风险，建议设 `depthWrite: false`。
3. **编译错误被保留旧程序掩盖**：热重载改坏着色器时 `gfx` 会保留上一版可用程序避免闪退，若 `program.lastError` 非空 → 明确置顶提示当前画面运行的是旧版着色器并附带编译报错行号。
4. **单面网格阴影漏光或绕序异常**：结合单面 `cull: 'back'` 与负缩放实体给出绕序检查提示。

### 5.3 CLI 与 MCP 接线

- `js/devtools/src/agent.ts`：`query` 新增 `case 'gfx': return inspectGfx(rt, msg)`。
- `js/pot-dev/cli.js`：新增 `pot-dev gfx inspect [--program <名>] [--entity <id>] [--json]`。
- `js/pot-dev/src/mcp.js`：新增工具 `pot_gfx_inspect`（参数 `program?: string`、`entityId?: number`），无需拼 `pot_eval` 即可一步读取渲染管线全貌。

---

## 6. 实施顺序与测试计划

严格遵循小步快跑、每步独立单测与中文提交的节奏，前四步完全不需要重编 Runner，可立即落地生效：

| 里程碑 | 范围 | 涉及文件 | 验收标准与单测 |
|---|---|---|---|
| **M8.1 结构化诊断与静态空间自检** | 第 3.2、4 节 | `js/runtime/src/world/diagnostics.ts`、`spatial-check.ts`、`js/pot-dev/src/headless.js`、`builder.js` | 新增 `js/test/diagnostics.test.js` 与 `spatial-check.test.js`：覆盖键名误写、Prefab 嵌套、陷地、悬空、静态碰撞穿插及 `--json` 输出；存量全量测试全绿 |
| **M8.2 语义化建模套件核心** | 第 1.1–1.3 节 | `kits/model/{index,mesh,sel,ops,uv}.ts` | 新增 `js/test/kit-model.test.js`：验证左手系绕序、语义选择器稳定性（改尺寸后面数/区域不变）、`inset`/`extrude`/`bevel` 夹紧与水密性、法线/UV 完整性 |
| **M8.3 机械标准件配方与 `rig` 穿模扫描** | 第 1.4 节 | `kits/model/{recipes,rig}.ts` | 新增 `js/test/kit-model-rig.test.js`：用配方拼装带铰链与液压杆的机械臂，验证多姿态 FK 限位、`scanInterference` 穿模检出及导出单蒙皮 `MeshData` |
| **M8.4 脚本化资产 Cook 管线** | 第 2 节 | `kits/model/cook.ts`、`js/pot-dev/src/cook.js`、`js/runtime/src/scene.ts`、`cli.js`、`web.js` | 新增 `js/test/cook.test.js`：验证增量指纹命中跳过、超时与非确定性拦截、`cookedMesh`/`cookedTexture` 在 Node 与 Web 宿主加载及热重载联动 |
| **M8.5 正交四视图截图与 `gfx inspect`** | 第 3.1、5 节 | `PotOrthoCapture.cs`、`PotDevClient.cs`、`PotGfx.cs`、`web/gfx.ts`、`agent.ts`、`cli.js`、`mcp.js` | Web 端 `js/test/web-gfx-inspect.test.js` 单测先行；重建 Runner 后在 `shaders` 与 `saltline` 实测 `pot-dev screenshot --ortho` 四视图拼图与 `pot-dev gfx inspect` |
