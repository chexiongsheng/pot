# 坑点库

格式：现象 / 原因 / 做法 / 来源。能由框架消除的坑改框架，并标注“已由框架保证”。

## 游戏代码

### state 里放了 Entity 或函数
- 现象：`define` 或热重载快照时报“不可序列化”并给出路径。
- 原因：state 要能深拷贝、存档、冷重启恢复。
- 做法：只存位置、id、名字等描述；Entity 放闭包里，apply 时重建。
- 来源：设计约定，运行时 `assertSerializable` 检查（已由框架保证报错）。

### 低帧率穿墙、出界后看到"薄薄一层"的集装箱

- `update` 的 dt 是真实帧间隔，窗口在后台时约 0.25 s（运行时钳到 0.1 s 仍可能跨墙）。自写的 AABB 移动若一帧位移超过"盒厚 + 2×半径"，就会跨过薄盒（空气墙、栏杆）。新代码把移动与碰撞放进 `ctx.on('fixed-update')`（固定 1/60 秒一步，低帧率一帧补多步）；已有代码可按子步推进（每步不超过半径），并加"出了可玩区域就拉回 lastSafe"的兜底。
- 出界后看到的单层集装箱、薄墙通常是远景面片（只建了朝向地图内的一面），不是建模错误。
- 存档会原样恢复坏位置：在 `state.define` 里给 `validate`（如“是否在区域内、坐标是否有限”），不通过会自动回到 `init`，不要在 define 之后手写一遍修补。
- 移植的原版代码经常把 three 的 `Vector3` 传给期望数组的适配函数（`addBox(box.min, box.max)`），按下标取会得到 NaN，碰撞盒静默失效。适配层同时接受 `[x,y,z]` 和 `{x,y,z}`，并在启动时统计非有限值。

### 热重载后旧版本泄漏
- 现象：`lastReload.leaks` 非空，或多次重载后 heap 上涨。
- 原因：模块顶层或全局变量持有了 ctx、fiber、Entity、回调；或者用了全局 setTimeout。
- 做法：所有副作用走 ctx；不要缓存入口 fiber 或 ctx 到模块外。
- 来源：原型开发时 hmr 自身持有入口 fiber 导致泄漏。

### 单元之间 import 值
- 现象：A 单元 import 了 B 单元的函数或常量，改 B 时 A 的行为和 B 的挂载状态对不上，或 B 的顶层代码被执行两次。
- 原因：单元文件每次加载都重新执行，B 被 import 时是另一份模块实例，不是挂载中的那个 B。
- 做法：单元之间只 `import type`；数据通过 state 或 data 共享，子单元用 `ctx.use`；共用的纯函数、常量放 `src/lib/`（共享模块只有一份实例，改了会热重载所有用到它的单元）。
- 来源：设计约定。

### 用了 npm 包或 Node API
- 现象：报“不支持 require”或“找不到模块”。
- 原因：Runner 只解析相对路径（自动补 `.ts`、`.js`、`.json`、`/index.ts`）和 `@pot/core`。
- 做法：需要的算法自己写进 `src/lib/`。纯计算、无副作用的第三方库（如 Three.js 的几何与数学部分）可以用 esbuild 打成单个 CJS 文件放进 `src/vendor/`，配一个 `.d.ts`，按相对路径 import。打包时只从库的具体源文件导入，不要从主入口导入：主入口常带模块级副作用（例如 `LoadingManager` 一加载就 `new AbortController`，运行时里没有这个全局对象，单元直接启动失败）。
- 来源：saltline 移植原版枪模。

### 移植 Three.js 建模代码后模型镜像、全黑或颜色发灰
- 原因：Three.js 是右手系、-Z 为前；Unity 是左手系、+Z 为前。原版颜色都是线性值，Runner 的颜色按 sRGB 传入。
- 做法：建模代码保持原版坐标与数值不动（只改名），最后统一用 `geo.ts` 的 `toMesh()` 转换：Z 取反、三角形绕序反转、顶点色转 sRGB（可大于 1，作亮度倍数；新写的转换可以不转，直接给 `colorSpace: 'linear'`）。材质颜色用 `linearColor()` 转，`smoothness = 1 - roughness`。原版位置 `[x, y, z]` 在 Runner 里是 `[x, y, -z]`，绕 X、Y 轴的旋转取反。
- 来源：saltline 移植原版枪模。

### 枪模大小、位置和原版对不上
- 原因：原版用独立相机渲染枪模（固定 54° 视角），Runner 只有一个主相机，视角随设置、瞄准、冲刺变化。
- 做法：枪模挂在一个相机子节点下，每帧把它的缩放设为 `[k, k, 1]`，`k = tan(fov/2) / tan(54°/2)`，屏幕投影与原版一致；近裁面降到 0.02。
- 来源：saltline 移植原版枪模。

### state set 之后插件行为没变
- 原因：`state set` 整体替换对象，插件闭包里 `define` 拿到的还是旧对象。
- 做法：调试时改完 state 再 `pot reload <单元>`，或者只改字段（`eval` 里拿到活对象再赋值）。

### 导出 name 与文件名不一致
- 现象：预加载失败，“单元文件名是 x，但导出的 name 是 y”。
- 做法：`export const name` 与文件名保持一致（已由框架检查）。

### state 结构改了但没升版本
- 现象：读到 undefined 字段或旧结构。
- 做法：结构变化时 `version + 1` 并写 `migrate`。

### 主相机位置在热重载后不对
- 原因：主相机不归任何单元，不会被重建或还原。
- 做法：在负责场景的单元 apply 里每次都设置相机。

### 写实画面偏灰、偏暗或过曝
- 原因：Runner 是 Linear + HDR，sRGB 0.085 只相当于线性 0.0076；后处理曝光、雾色、环境光三者叠加很敏感。
- 做法：先关雾和后处理确认基础受光，再逐项加；雾色用暖灰而不是中性灰；改曝光每次 ±0.2 以内，顺光、逆光各截一张对比。
- 来源：saltline 写实化迭代。

### 贴图材质发白或像镜子
- 原因：mask 的金属度、光滑度会和 `metallic`/`smoothness` 相乘；不传 mask 时按参数原值，参数为 1 就是镜面。平整的盒子顶面在掠射角会反射整片天空。
- 做法：用贴图时传 `smoothness: 1, metallic: 1`，由 mask 控制；枪模等近景小件光滑度降到 0.6 左右并关掉 `wet`。

### quad 贴花看不见或文字镜像
- 原因：Unity 的 quad 正面朝 -Z。
- 做法：贴在 +Z 侧面向外时不转，-Z 侧转 180°；离表面留 5mm 左右防止闪烁。

### 受伤暗角用 UI 多层描边
- 现象：屏幕出现一圈圈同心方框。
- 做法：用 `scene.post({ vignette, vignetteColor })` 驱动，并对强度量化，变化时才调用。

### tiling 写成 `as const` 报类型错误
- 原因：`as const` 得到只读元组，不能赋给 `MaterialOptions`。
- 做法：直接把对象标注为 `MaterialOptions`。

### 暂停游戏用了 clock.pause
- 现象：UI、菜单也一起停了。
- 做法：游戏暂停用自己的 phase；`time pause` 只用于开发调试。

### 自定义着色器的限制（ctx.gfx）

- 支持 Windows D3D11 与 WebGL2（GLES3 后端，`ctx.gfx.backend` 为 `"gles3"`）；Android 包目前不含 `pot_gfx`，其他平台 `ctx.gfx.supported` 为 false，要提供普通材质的退路。这些平台上内置的雨丝和 `scene.burst` 粒子也不画（宿主不再有第二份实现），内置后处理退回 URP。
- 发布包的文字用内置字体子集（只含游戏文件里出现过的字）。运行时拼出来的字（玩家输入、网络文本）不在子集里，WebGL 上会缺字，要在 manifest `release.fontChars` 里补上。UI 文字竖直位置按参考行高 1.32em 对齐，复刻 CSS 的 `line-height` 小于 1 的大标题时，按行框中心 `valign: 'middle'` 摆放，不要用 `bottom`（字形会偏高）。
- 用自定义着色器的物体可以接收主光阴影（`pot_Lit` 已包含），但不进 SSAO，也不会出现在平面反射里；附加光（点光、聚光）没有阴影。后处理链（`gfx.post`）的 pass 拿不到主光阴影图，体积光暂时做不了。
- 用 `pot_DefaultSurface()` 初始化 `PotSurface`，不要逐字段手写，否则新增字段（如 `planar`）会是未定义值。
- 移植 three 材质优先用 `gfx.standard` 原文加 `onBeforeCompile`（见 api.md），比手改成 `pot_Lit` 更接近原版。限制：蒙皮实体不能用运行时着色器；没有自定义顶点属性；只画在主相机上（不进平面反射）；阴影仍由普通渲染器的回退材质投射，回退材质要保留 alphaTest 才能让镂空物体的阴影一致。
- 改了 `js/runtime` 后要 `npm --prefix js run build` 并重建 Runner，Runner 内打包的是 `Resources/pot/core.cjs`；只热重载游戏会出现 `ctx.gfx.standard is not a function` 或 `threeChunks` 为 undefined。
- 移植 three.js 的 `onBeforeCompile` 补丁：改 `directSpecular` 用 `s.specular`/`s.specularMax`；在 `opaque_fragment` 前改 `outgoingLight` 用 `pot_LitColor` 后自己 `pot_ApplyFog`；`s.ao` 同时影响环境漫反射和环境反射、不影响直射，与 three 的 `radiance *= k; iblIrradiance *= k` 不同，后者应折算为 `albedo *= k; specular *= k`。
- 移植时 three 的 `vGWorld`/`cameraPosition` 用 `(x, y, -z)` 换算，法线 `(nx, ny, nz)` 换回 Unity 是 `(nx, ny, -nz)`；自定义网格按 z 取反并反转三角形绕序。
- 没有实例化：原版 `InstancedBufferGeometry` + 每实例属性（雨、溅射、粒子）要把实例展开成普通网格，每个实例重复写它的顶点，实例数据塞进 `normals`（3 个浮点，原样传递）和 `uvs`（2 个浮点）；不要用 `colors`，会被当作 sRGB 转线性。
- 顶点着色器重算位置（以相机为中心循环、广告牌）时网格包围盒不可信，物体会被视锥剔除而时有时无：绑定时加 `frustumCull: false`（对应 three 的 `frustumCulled = false`）。
- three 的 `AdditiveBlending` 即 `blend: 'add'`（SrcAlpha, One）；`2·tan(fov/2)` 用 `2.0 * pot_Camera.z`，屏幕像素换算用 `pot_Resolution`（含 renderScale）。
- `gl_FragCoord.y` 原点随后端不同：D3D11 在左上（与 WebGL 相反），GLES3/WebGL 在左下。需要屏幕方向的效果用 `vUv` 或 `pot_WorldToUv` 求屏幕坐标，不要直接依赖 `gl_FragCoord.y`；只用作噪声种子则无所谓。
- WebGL 上着色器源码由后端直接交给 `GLctx.shaderSource`，绕开了 emscripten 的 C 预处理（它会把 `sat(max(max(a,b),c))` 这类嵌套函数式宏展开坏）；游戏侧照常写宏即可。
- 编译错误不会让画面消失：日志和错误浮层给出 `文件:行号`，旧版本继续绘制，改好即恢复。
- 片元着色器没用到的 uniform 会被编译器剔除，对它调用 `uniforms` 不报错也无效果。
- `gfx.bake` 的 `vUv` 与采样坐标一致（`vUv.y=0` 即贴图 `v=0`），不要再手动翻 y；颜色目标用 `format: 'srgb'` 并输出线性值，数据目标（遮罩、高度、法线）用 `rgba8`。
- 程序化材质优先 GPU 烘焙（原版 three.js 的 RenderTarget + 全屏 pass 可直接对照 `gfx.bake` 机械移植），CPU 逐像素生成 1024² 贴图要几秒；作为中间结果的 MRT 用 `filter: 'point', mipmaps: false`。

### 移植 EffectComposer 后处理（gfx.post）

- 写 `screen` 的最后一个 pass 输出线性颜色。原版最后一个 pass 输出 sRGB 编码值（`OutputPass` 或自己 pow 1/2.2），照搬会整体发灰偏亮，结尾补一次 `toLinear`。中间目标存 sRGB 值时用 `rgba8`，与原版一致。
- `pot_ScreenSize` 是当前 pass 输出目标的尺寸，不是屏幕尺寸。降采样 pass 的源像素大小用 `1.0 / vec2(textureSize(tSrc, 0))`；原版按 `resolution` 统一传的 uniform 要逐个核对。
- 时间累积（自动曝光、TAA）用 `history: true` 目标，首帧读到透明黑，着色器里把 `prev <= 0` 当作首帧直接取当前值，否则开局会从全黑慢慢亮起来。
- 深度、世界坐标用 `<pot/post>` 的 `pot_WorldPos`、`pot_IsSky`，不要照搬原版的 `cameraNear/Far` 线性化：Unity 是 reversed Z，且远平面不同。
- 原版的方向向量（太阳、闪电方向）是 three 坐标，传进来要把 z 取反；太阳屏幕位置用 `pot_WorldToUv(camPos + pot_SunDir * 500)`，z（w）< 0 时在相机后方，要关掉眩光。
- 链生效时（默认 `after: 'scene'`）内置后处理被关闭，`scene.post` 里的 tonemap、bloom、暗角等全部失效；退路是先查 `ctx.gfx.supported` 和每个着色器的 `ok`，`gfx.post` 出错会抛异常，捕获后再走 `scene.post`（见 realistic 套件的 `kits/realistic/post.ts` 与 `atmosphere` 的 `chain`）。
- 热重载中途报 `xxx is not defined`（新加了 import 的模块）多半是编辑过程中保存的中间版本，已自动回滚；以最后一次重载或冷启动的日志为准。

### 移植原版自定义材质补丁（onBeforeCompile）

- 原版的 `#include <map_fragment>` 等替换不能照搬到 PotLit；把“贴图 + 参数 → albedo / 金属度 / 粗糙度 / AO”的纯函数部分挪进一个 bake 合成 pass，输出 PotLit 的 `map`（sRGB）与 `maskMap`（R 金属度、G AO、B 高度、A 光滑度 = 1 − 粗糙度），材质里 `metallic`、`smoothness` 设 1。
- three.js 的十六进制颜色按 sRGB 解释并转线性（ColorManagement），传进 bake 的颜色 uniform 若是数组要自己转线性。
- 依赖世界坐标、法线或屏幕导数的部分（宏观亮度变化、雨痕水珠、远距离镂空抖动）不能烘焙，只能写成完整的自定义着色器或暂时舍弃。

### 移植 HTML/CSS 菜单

- `rgba(...)`、颜色名传给 ui 会被当成十六进制解析成错色，先换成 `#rrggbbaa`。
- linear-gradient 用条带矩形近似时条带不要超过约 6px，16px 在亮背景上能看到竖向色阶。
- letter-spacing 按字绘制时缓存 `ui.measure` 的单字宽度（每次 measure 都是跨语言调用）；CSS 字距在末字后也有，按钮文字居中要补回半个字距。
- `valign: 'bottom'` 对齐的是字体框底，大字号（100px 以上）时字形底部和下方元素之间要多留 8px 左右。
- three 相机 `rotation.z` 是弧度，pot 的 `camera.rotation` 是度；在 `lookAt` 之后读出再写回才能叠加滚转。

### 移植 canvas 贴图与贴花

- `canvas.data` 是预乘 alpha 的 Float32；要非预乘 RGBA8 用 `pixels()`，直接喂 `scene.texture` 时用 `pixels(true)`（行序从下到上），否则贴图上下颠倒。
- 动态网格池（弹孔、贴花）初始全零时，`spawn` 不会建碰撞体，但网格一旦有效就会补建，并在每次 `scene.mesh` 更新时重新烘焙。池子本身不该参与射线检测，spawn 时传 `collider: false`（关掉后不再烘焙）。
- 会动的网格（门、闸杆、中继）要挡射线：`spawn({ shape: 'mesh:名字', collider: 'mesh', dynamic: true })`。不加 dynamic 时每次移动都会让 PhysX 重建静态碰撞体；只需粗略命中时用 `collider: 'box'` 或 `'convex'` 更省。
- gfx 没有 polygon offset，贴花沿法线外推几毫米防 z-fighting；网格没有切线，法线贴图用 `dFdx/dFdy` 重建切线框架。
- 调试命中类效果不要靠模拟鼠标（失焦会触发暂停），给游戏加一个调试事件，在 `eval` 里 `ctx.emit` 后看日志和截图。

### 表现层缓存在界面里读不到（高层写法）

积木的 `view` 把状态存在 `new WeakMap()` 里并以 `w` 作键时，界面或游戏单元按同样的键却读不到（例如渐黑一直是 0）——因为积木钩子、规则、界面、`ctx.world` 拿到的 `w` 是不同上下文的服务代理，两两不相等。**做法**：直接用框架内置的 `w.local(key, init?)` 跨帧本地状态槽（已由框架内部解包绕过代理），无需再手写 `WeakMap`；若确实需要 `WeakMap`，必须以 `w.registry` 作键。

### 界面里的提示一闪就没了，或暂停时还在走（高层写法）

界面树每帧求值，不能在里面订阅事件、存局部变量。提示文字和发生时的 `w.tick` 由规则记进 `vars`，界面按 `(w.tick - at) * w.dt` 算年龄；不要用 `ctx.clock.time`，否则暂停时提示照样淡出。

### 开局、重试一次卡一两秒（高层写法）

流程“进入”会销毁并重建游戏挂载的全部实体，外观积木（整张地图、后处理链）也跟着重建。给每个状态都有的实体标 `keep`。地图碰撞盒这类几百个实体同样标上，否则每次进入都重建碰撞表。

### 暂停菜单里改的设置不生效（高层写法）

设置由某个积木在 `step` 里同步给套件时，暂停状态中模拟不走，改了也要等继续才生效。改设置用 `ui.emit` 发事件，规则在暂停中照常执行，在规则里直接写到位（例如同时写 `w.vars.renderQuality`）。

## 工具与环境

### 类型检查用错 tsc
- 做法：直接用 `pot-dev check <游戏目录>`（使用 `pot-dev` 内置的 TypeScript 版本并自动维护 `.pot/tsconfig.base.json`），不要混用版本不一致的全局 `tsc`。

### 自动化输入没反应
- 原因：Runner 窗口不在前台时收不到系统按键。
- 做法：调试时用 `eval` 改 state（如 phase、yaw、health）再截图。

### 帧率突然只有约 4fps，CPU 和显卡都不忙
- 原因：同时开了两个 Runner 连同一个 Dev Server。旧版 Dev Server 只保留一个连接，两边互相顶替、反复重连，`logs` 里不断出现"新的 Runner 连接，替换旧连接"。和游戏内容、敌人数量无关。
- 现状：新版 Dev Server 会拒绝第二个 Runner（日志“已拒绝第二个 Runner 连接”，`pot status` 的 `rejected`），后开的 Runner 状态栏显示“Dev 被另一个 Runner 占用”，不再互相顶替；要让新 Runner 接手，在它的 F1 面板点“连接”。
- 做法：仍建议启动前先 `Stop-Process -Name PotRunner`，确认 `Get-Process PotRunner` 只有一个，否则 CLI 命令发给的是先开的那个。

### 测帧率时数字忽高忽低，窗口在后台
- 原因：Runner 开了 runInBackground，失焦本身不降速，但 Windows 有时把后台窗口降到约 4 帧。
- 做法：测量前激活 Runner 窗口；`pot perf` 的宿主行会显示“窗口未激活”，失焦且帧率低于上限一半时提示数据作废。

### 帧率低，profile 里 cordis 的匿名函数和 createShadow 自身耗时很高
- 原因：单元、积木钩子、规则、界面拿到的 `ctx.world` 等服务是 cordis 的追踪代理，每次访问方法或 getter 都要包一层（约 10~15µs），方法里的 `this` 也是代理。每帧对几百个实体逐个调服务方法，开销就到毫秒级。World 的纯读方法（query、get、chain、matches、count）和 data、dt、vars 等 getter 已在内部绕过代理。
- 做法：`pot-dev profile 3` 看“库内耗时按最近的项目调用方归并”表，找到是哪个项目函数触发的；把循环内的服务调用提到循环外（先取一次 `w.data` 或一次 `query` 的结果再遍历），或换成一次调用的批量写法。

### PowerShell 改含中文的文件后乱码
- 原因：Windows PowerShell 5 的 `Set-Content`/`Get-Content` 默认不是 UTF-8。
- 做法：用编辑器、文件工具或 Node 脚本（UTF-8）修改源码，不要直接用 PowerShell 5 默认编码写含中文的文件。

### Runner 相关与性能排查

见 `unity-side.md`。

## 热重载报 `ReferenceError: X is not defined`（导出常量）

现象：`export const A = 1, B = 2, C = 4` 只有第一个能用，其余在运行时未定义，tsc 不报错。原因是开发期转译器 sucrase 的缺陷，devtools 现已在转译前自动改写，正常写即可。若仍遇到（例如用的是旧 Runner），先确认 Runner 带的是新版 `devtools.cjs`，或临时拆成每条 `export const` 只声明一个变量。

## 自建粒子：把实例数据塞进普通顶点属性

粒子、广告牌这类每顶点要带很多数据的效果，用 `scene.mesh` 的 `attributes` 加 `gfx.shader` 的 `attributes` 声明自定义顶点属性（最多 7 个 vec4，Float32 原样传），不要再把数据塞进 normal/uv/color：color 的 rgb 会被逐分量 sRGB→线性，HDR 颜色要放进自定义属性（如 `aAxis`、`aCol`、`aMisc`）。

## 射线打地面"未命中"

地坪若用 `collider: false` 的大平面，`scene.raycast` 打不到地面。给射线传 `planes`，例如 `scene.raycast(o, d, { planes: [{ y: 0, region: { maxX: 30 }, tag: 'ground' }, { y: -1.6, region: { minX: 30 }, tag: 'water' }] })`，与碰撞体命中一起取最近，平面命中带回 `tag`。

## 积水算了涟漪法线，倒影却纹丝不动

`pot_Lit` 只按法线把倒影采样点平移约 0.05·距离，细小涟漪几乎看不出。要让倒影晃动，给 `s.planarOffset` 赋屏幕 uv 偏移（法线投到视线前方/侧方，乘 `(积水 + 0.03)/(1 + 距离·0.07)`，钳到 ±0.12）。

## 刚性多足角色传送后腿被拉直、身体悬空

步态记录的是落脚点的世界坐标，实体被直接改位置（出生、复活、存档恢复、调试传送）后脚还停在旧处，IK 把腿拉到极限。每帧检查脚与机身标准落点的水平距离，超过一步长（如 1.2 m）就整体重置落脚点并清步态相位。

## 四足/车式移动横着走、倒着走

朝向与速度方向各算各的，转向又有限速时，就会看到机身侧滑。原版做法：速度只沿机身前方，大小乘 `max(0, cos(朝向差))`，朝向用带阻尼的角速度追目标。

## PowerShell `-replace` 不区分大小写

调试时用 `(Get-Content -Raw x.js) -replace 'YAW', '0'` 做模板替换，会把 `p.yaw` 一起换掉导致语法错误。用 `-creplace`。

## 画面全是洋红（粉紫色）

现象：物体都是纯洋红色，日志无报错。这是 Runner 自身缺陷（着色器没打进 Runner），不是游戏代码问题，游戏侧无法也不应修复：游戏不能新增 Unity 着色器（自定义效果用 `ctx.gfx` 的 GLSL，那条路径不会洋红）。遇到时把截图和日志反馈给 Runner 维护者。

（Runner 维护者注意：Runner 内置着色器必须放在 core 的 Resources 或 Always Included 中；构建 Runner 不要加 `-nographics`，否则着色器不会编译。）

## 热重载一次要好几秒

单元每次热重载都会重新执行，里面的 `scene.mesh` 会把网格重新生成并上传一遍。大网格这样写：`scene.mesh(name, () => toMesh(geo), { key })`。key 相同时 Runner 直接复用已有网格，生成函数不会被调用。key 要随内容变化：建模代码放在 `src/lib/*.ts` 里，在模块顶层取一个随机戳（saltline 的 `moduleStamp()`），共享模块只有自己或依赖改动时才重新执行，所以戳正好在"建模代码没动"的热重载之间保持不变。着色器不用处理，源码没变 Runner 不会重编。saltline 的 world 单元由此从约 6.3 秒降到约 0.2 秒。

## 多部件角色每帧同步变换很慢、渲染器很多

刚性分件的角色（机器狗）不要每个"骨骼 × 材质"建一个网格实体再逐个设变换。做法：每种材质合成一个带 `boneIndices` 的网格（saltline 的 `skinMesh()`），`spawn({ shape, bones })` 建成蒙皮网格；每帧把所有骨骼的世界变换写进一个 `Float32Array`，调一次 `scene.setTransforms(ids, data)`。注意：
- `bones` 的顺序就是 `boneIndices` 里的下标；不给 `bindPoses` 时顶点必须已经在各自骨骼的局部空间里（three 里挂在骨骼下的几何体经 `toMesh` 后正好满足）。
- 蒙皮实体不能用运行时着色器（`entity.shader` 会抛错），这类部件保持刚性分件，挂在骨骼实体下。
- 蒙皮实体没有碰撞体。命中体用 `spawn({ visible: false, collider: true, parent: 骨骼 })`，不要再用"全黑叠加材质"假装隐藏，那样仍然会被绘制。
- `setTransforms` 的四元数是 Unity 坐标系：three 的世界矩阵先做 `S·M·S`（S 为 z 取反）再 decompose，分量可直接使用（saltline 的 `writeUnityTRS()`）。

## 启动很慢、窗口像卡死

启动时所有单元的 apply 在一次同步调用里跑完，期间窗口不刷新。做法：在高层写法里把耗时工作写进 `defineGame` 的 `load(ctx, step)`（见 `SKILL.md`“加载进度”），场景实体的表现由框架在启动期间预热（按积木的 `view.cost` 加权推进进度条，日志“预热最慢：…”列出单个超过 100 毫秒的实体；一个积木建得太久就拆成几个实体）。注意：
- 在 await 之后注册的 `ctx.on('update')`、`ctx.effect` 照常生效，`update` 用到的变量在 await 前后都可访问。
- 其他单元在启动期间读 `ctx.state` 时，被 await 中的单元可能还没 define 好，读时要判空。
- 运行时着色器的编译结果缓存在 `persistentDataPath/cache/shaders`（按后端、编译器版本和源码哈希），第二次打开不再编译。怀疑缓存有问题时删掉这个目录即可；启动日志 `[pot] 游戏已启动（X 秒，着色器缓存命中 a/b）` 可以看命中情况。

## Web 原生宿主（pot-dev web）与 Unity 版的差异

目标是观感与玩法一致，做不到逐像素一致。

- `ctx.gfx.backend` 是 `'webgl2'`，不是 Unity WebGL 包的 `'gles3'`；按后端分支时两者都当 GLES 处理（`gl_FragCoord.y` 原点在左下）。
- 着色器版本头由宿主换成 `#version 300 es`；采样器从纹理单元 8 起分配，单个着色器的采样器不要超过 16 个。
- `gfx.bake` 的 `rgba16f` 在没有 `EXT_color_buffer_float` 的设备上退回 `rgba8`，`rgba32f` 可能只能点采样；烘焙出的贴图不能用在界面图片上（界面是 Canvas2D）。
- 后处理链与 `pot_SceneDepth` 可用；透明物体补进场景深度时不做 alpha 裁剪，镂空透明物体在深度里是实心的。
- 画质：SMAA 按 FXAA 处理，SSAO 不绘制；阴影用 5×5 PCF 近似 URP 的 7×7 tent。
- 雨丝、粒子迸发、内置后处理由运行时用 gfx 实现，与 Unity 版走同一份代码；文字、界面字形由浏览器栅格化，宽度可能略有出入，布局要靠 `uiMeasure` 而不是写死宽度。
- 物理：convex 碰撞体按双面网格处理（不求凸包）。
- 浏览器要求用户手势后才能出声、锁指针：第一次点击前没有声音，`cursor(true)` 会在下一次点击画布时生效。
- 触屏与 Unity 一致：第一根手指当 `mouse0`（拖动计入 `look`），左侧按下的手指是 `move` 浮动摇杆；手机没有指针锁，触屏时 `cursor()` 返回游戏最近一次请求的状态，所以“`cursor() !== 想要的` 就再调一次”的写法不会每帧重复请求。开火、跳跃、暂停等屏幕按钮用 `controls.touch` 配（见 `SKILL.md`“按键与触屏”），不要自己在界面里画。按钮缺省只在锁定鼠标时显示（`show: 'lock'`），菜单里放开鼠标后按钮隐藏，手指照常点界面。只在特定时机出现的按钮（交互、拾取）写 `hidden: true`，在界面组件里每帧调 `ui.input.touchButton(名字, 条件)`；组件有提前 `return` 时，调用要放在 `return` 之前，否则按钮会停在上一帧的状态。

## 高层 DSL、套件与无画面测试

### `gunFps` 射线命中永远为 0（只挂了 `trigger` 没挂 `body`）
- 现象：朝靶子开火没有触发 `gunHit`，`pot-dev test` 里命中次数始终为 0。
- 原因：`gunFps` 默认 `hitscan: 'world'` 调用 `w.raycast`，只检测挂了 `body` 积木的实体；`trigger` 仅用于 `touch` 重叠，不进射线检测。
- 做法：可被射击但不阻挡玩家移动的目标挂 `body={{ shape: 'box' | 'sphere', ..., solid: false }}`。

### `tests/*.json` 里设置 `axis.look` 后视角顶到极限（86°）
- 现象：测试脚本里设了一次 `axis: { look: [0, -7] }`（甚至尝试用 `up: ["look"]` 取消），结果 `pitch` 几步就飙到 `pitchLimit`（86°），完全打偏。
- 原因：`axis` 设后每步保持，`up` 只对 `actions` 有效；而 `moveFps` 每步把 `look.y * 2 * sensitivity` 从 `pitch` 里减去，持续叠加。
- 做法：只转一步时，在下一拍显式归零 `{ "at": t+1, "axis": { "look": [0, 0] } }`；且注意 `k = 2 * sensitivity`，单步转 `θ` 度应设 `look.y = -θ / (2 * sensitivity)`（`pitch > 0` 为向下看）。

### `shape` 趴在地上，与 `body.center` 错位
- 现象：`pot-dev test` 射线能命中空中 `y=1.6` 的弱点，但进 Runner 画面发现靶面/弱点球趴在地面 `y=0`，或圆柱靶面水平躺着。
- 原因：`shape` 永远画在实体原点 `e.pos`，不受 `body.center` 偏移影响；`cylinder` 默认沿 Y 轴竖直，压扁后是水平圆盘。
- 做法：需要把外观和碰撞对齐到目标高度时，直接把实体 `at` 放到对应高度（如 `[x, 1.6, z]`）并让 `body.center` 为 `[0, 0, 0]`，或在自定义 `view` 里偏移；竖立圆靶加 `rot={[90, 0, 0]}`；并养成用 Runner + `pot-dev screenshot` 验收画面的习惯。

### 用了 `realistic` 套件但画面没有写实氛围
- 现象：引入了 `kits: [fps, realistic]`，但场景仍是 `<stage>` 的纯色背景。
- 做法：场景树中必须放入 `<entity key="env" atmosphere={{ preset: 'dusk' | 'overcast' | 'night' }} />`。

### PowerShell `Set-Content` 写的 `tests/*.json` 报 JSON 解析错误
- 现象：旧版 `pot-dev test` 报 `Unexpected token ... is not valid JSON`。
- 原因：Windows PowerShell 5.1 的 `Set-Content -Encoding UTF8` 默认写入 UTF-8 BOM。
- 做法：`pot-dev test` 已内置 UTF-8 BOM 剥离容错；仍建议用文件写入工具或 Node 脚本写无 BOM UTF-8 文件。

### 直接前台运行 `pot-dev dev` 导致会话卡死，或加管道后端口立刻消失
- 现象：在 AI 终端里直接同步跑 `pot-dev dev` 会一直阻塞等待返回；尝试 `pot-dev dev | Select-Object -First 3` 后 `pot-dev status` 报 `ECONNRESET`/连不上 7788。
- 原因：`pot-dev dev` 默认是常驻前台进程、永不退出；管道读完前几行后会立刻发信号终止上游进程，把 Dev Server 一起杀掉。
- 做法：始终使用 `pot-dev dev --daemon`（后台启动并等端口就绪后立即返回 JSON；已在运行则自动复用）；调试结束用 `pot-dev dev stop` 关闭。

### `<rule on="gunHit">` 命中了却始终不计分（误写 `w.get(p.target)`）
- 现象：子弹射线确实命中了靶子，弹药减少、日志无报错，但 `<rule on="gunHit">` 中分数始终为 0。
- 原因：`gunHit` 载荷里的 `p.target` 和 `p.entity` **均已是 `EntityData` 对象，不是数字 ID**；把对象传给 `w.get(p.target)` 会返回 `undefined`，后续判断静默跳过。
- 做法：直接读 `p.target.tags`、`p.target.name`、`p.target.pos`、`p.target.b`；`w.raycast` 的 `hit.entity` 同理。

### `pot-dev eval` 返回 `null` 或在 `time pause` 下 `emitUI` 不生效
- 现象：执行 `pot-dev eval "const x = ...; x"` 返回 `null`；或在 `pot-dev time pause` 状态下执行 `pot-dev eval "ctx.world.emitUI('start')"` 后场景仍停在标题界面。
- 原因：`eval` 含分号/声明等多语句时不会隐式返回最后一个表达式，需显式 `return`；`emitUI` 在下一步模拟的第 1 步才采样入队，暂停时不推步就不会生效。
- 做法：多语句写成 `pot-dev eval "const x = ...; return x"`；在暂停模式下发完 `emitUI` / `goto` 后紧跟 `pot-dev time step 1` 推一步；有倒计时玩法截图前建议 `emitUI('start')` 后立刻 `pot-dev time step 2` 冻结在局内，防止后台跑完倒计时进入 `over`。

### `scene` 列表为消 `<#fragment>` 缺 `key` 告警误用 `<row>` 包 3D 实体，或在 `<entity>` 上写 `data-*`
- 现象：`pot-dev check` 报“界面标签不能放进场景树”或“未知的积木 data-id”。
- 原因：场景标签与界面标签不可混用；`<entity>` 除 `key`/`at`/`rot`/`scale`/`name`/`tags`/`keep` 7 个保留属性外，所有属性均按积木名解析。
- 做法：列表每项要渲染多个 3D 实体时，用 `list.flatMap((t) => [<entity key={`${t.id}-a`} ... />, <entity key={`${t.id}-b`} ... />])` 返回带 `key` 的扁平数组，或抽成带 `key` 的函数组件；实体业务标识放在 `name`、`tags` 或自定义积木的 `props`。

### `<rule on="start">` 里再次 `w.emit('start')` 引发事件死循环
- 现象：单步触发超 8 轮报错并丢弃事件。
- 原因：事件会按 `<rule>` → `w.on` → `flow.on` 的顺序自动向下流转，不需要在 `<rule>` 中重发同名事件给 `flow.on`。
- 做法：`<rule on="start">` 只做副作用（初始化变量等），绝不再调 `w.emit('start')`。


