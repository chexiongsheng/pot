# pot 高层写法指南：defineGame 与 TSX

这份文档讲的是 `games/*-tsx` 和 `saltline` 用的那套写法：一个 `defineGame({...})`，里面有流程（`flow`）、场景树（`<entity>`、`<rule>`、`<stage>`）、界面（`<panel>`、`<button>` 等）、积木（`defineBlock`）、预制件（`definePrefab`）和套件（`kits`）。内容按运行时源码（`js/runtime/src/world/`）的现状编写，示例代码都摘自仓库里的游戏。

仓库里相关文档的分工：

- `004` 设计文档：讲"为什么这样设计"。
- `skills/pot-game-dev/references/world.md`：给 AI 写游戏用的紧凑速查。
- 本文（`005`）：介于两者之间，适合想读懂示例、亲自动手写一个游戏时查阅。

推荐阅读顺序：先读 **第 1 章** 建立整体印象，再重点读 **第 3 章（流程）** 和 **第 5 章（规则与事件）**——这两块最容易让人迷糊；其余章节可当手册随用随查；**第 15 章** 提供了按示例反查章节的索引。

## 目录

**入门与结构**
- [1. 从 hello-tsx 看整体](#1-从-hello-tsx-看整体)
- [2. defineGame 的字段](#2-definegame-的字段)

**核心机制**
- [3. 流程（flow）](#3-流程flow)
- [4. 场景树](#4-场景树)
- [5. 规则与事件](#5-规则与事件)
- [6. 一步之内发生了什么](#6-一步之内发生了什么)

**行为与复用的积木体系**
- [7. 积木（defineBlock）](#7-积木defineblock)
- [8. 预制件（definePrefab）](#8-预制件defineprefab)
- [9. World 速查](#9-world-速查)

**交互、界面与扩展**
- [10. 按键与触屏（controls）](#10-按键与触屏controls)
- [11. 界面](#11-界面)
- [12. 套件（kits）](#12-套件kits)
- [13. 低层写法：hello 与 shaders](#13-低层写法hello-与-shaders)

**答疑与反查**
- [14. 常见问题](#14-常见问题)
- [15. 示例用到的东西在哪一节](#15-示例用到的东西在哪一节)

---

## 1. 从 hello-tsx 看整体

`games/hello-tsx/src/plugins/game.tsx` 一共五十来行，却把这套写法的主要部件都用上了：

```tsx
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

export default defineGame({
  kits: [topdown],
  vars: { score: 0, best: 0 },
  controls: { actions: { pause: 'escape' }, emit: { pause: 'pause' } },
  flow: {
    start: 'title',
    states: {
      title: { on: { start: 'play' } },
      play: {
        on: { pause: 'paused', allCoins: 'over' },
        enter: (w) => { w.vars.score = 0 },
      },
      paused: { pause: true, controls: { emit: { pause: 'resume' } }, on: { resume: '^', quit: 'title' } },
      over: { on: { again: 'play', quit: 'title' } },
    },
  },
  scene: (s) => <>
    <stage
      background="#1e2230"
      sun={{ rot: [50, -30, 0], intensity: 1.1 }}
      camera={{ at: [0, 12, -10], look: [0, 0, 0] }}
    />
    <entity name="ground" scale={2} shape={{ kind: 'plane', color: '#3a4a3a' }} />
    {s.state === 'play' && <>
      <Player at={[0, 0.5, 0]} />
      {s.data.load('coins.json').coins.map((at, i) => <Coin key={i} at={at} />)}
      <rule on="touch" a={Player} b={Coin} do={(w, p, c) => { /* … */ }} />
    </>}
  </>,
  ui: (w) => { /* 按 w.flow.state 画标题、暂停、结束和 HUD */ },
})
```

### 1.1 核心概念与区别：实体、积木、预制件、函数组件

初看 `hello-tsx`，最容易卡住的地方是：**上面明明写了 `const Player = definePrefab(...)`，下面又把 `<Player ... />` 叫做实体，而地面用的是 `<entity ... />`——难道不是只有 `<entity>` 才是实体吗？**

答案是：**不是。`<entity>`、`<Player>`、`<Coin>` 放进 `scene` 里，创建的都是实体！**

用做饼干（或面向对象里的"类与实例"）来理解最直观：

- **预制件（Prefab）= 模具 / 类（定义阶段）**。`const Player = definePrefab('player', {...})` 只是造了一个名叫 `Player` 的模具，这时世界里还没有任何玩家。
- **实体（Entity）= 按模具压出来的具体对象（实例）**。`<Player at={[0, 0.5, 0]} />` 放进场景，才真正按 `Player` 模具在世界里造出了 **1 个玩家实体**；`map` 出的 5 个 `<Coin key={i} at={at} />`，则是按 `Coin` 模具造出了 **5 个金币实体**。
- **那 `<entity>` 是什么？** 在框架源码（[prefabs.ts:8](../js/runtime/src/world/prefabs.ts#L8)）里，`entity` 本身就是一个**系统内置的空白预制件**：`definePrefab('entity', {})`。下面两种写法在运行时创建的玩家实体**完全等价**：

```tsx
// 写法 A：用预制件 <Player>（把常用积木提前打包，还能按需临时叠放新积木，如 spin）
<Player at={[0, 0.5, 0]} spin />

// 写法 B：用空白预制件 <entity> 手动展开（和写法 A 造出的是同一个实体）
<entity
  at={[0, 0.5, 0]}
  tags={['player']}
  shape={{ kind: 'cube', color: '#4fc3f7' }}
  moveTopdown
  trigger={{ radius: 0 }}
  spin
/>
```

地面只出现一次、没必要专门做模具，所以直接用空白的 `<entity>`；玩家和金币（尤其要重复摆多枚金币，还要在 `<rule>` 里按模具筛选 `a={Player} b={Coin}`）就先用 `definePrefab` 打包成模具。

看清"模具 vs 实例"后，四个概念的边界就完全清楚了：

- **实体（Entity）= 场上实际存在的某一个具体对象**。实体本身只是一个空壳，天生只带空间和身份信息（位置 `at`、旋转 `rot`、缩放 `scale`、`name`、`tags`），自己既看不见也不会动——好比 Unity 里的 `GameObject`。
- **积木（Block）= 插在实体上的单个"零件/能力"**，既有数据也有逻辑——好比 Unity 里的 `Component`。在 `hello-tsx` 里，金币实体身上插了三块积木：`shape`（长成黄色小球）、`trigger`（能被碰见）、`spin`（绕 Y 轴自转）；玩家实体插了 `shape`、`moveTopdown`（听 WASD 走）和 `trigger`。当内置与套件积木不够用时，可以用 `defineBlock` 自写新积木（如 `levels-tsx` 第三关的 `tank` 坦克操控，见第 7 章）。**积木和实体松耦合**：把 `spin` 插到玩家上，玩家也会原地旋转；把 `moveTopdown` 插到金币上，金币也会跟着键盘走。
- **预制件（Prefab）= 单个实体的"积木配方/模具"**。用 `definePrefab('coin', {...})` 打包后，写 `<Coin at={at} />` 等于按配方实例化出 1 个实体（还能局部改配料，如 `<Coin shape={{ color: 'red' }} />`）；写 `b={Coin}` 则在规则里当过滤器，意思是"只要是按 `Coin` 配方造出来的实体都算"。
- **函数组件 = 组合多个实体/规则的 TSX 复用函数**。

> **为什么说"预制件不能包含实体或其他预制件"？**
> 意思是：**一个预制件永远只对应 1 个扁平的实体**，不能像 Unity Prefab 或 HTML `<div>` 那样在内部嵌套父子实体（例如不能写 `<Car><Wheel /><Wheel /></Car>`，给 `<Player>` 或 `<entity>` 写子节点会直接报错 `M1 的实体是平的，不支持子节点`）。
> - 想基于已有预制件做**单实体变体**（例如在 `Coin` 基础上做一个更大、分值更高的 `BigCoin`）：用预制件继承 `is: 'coin'`（见第 8 章）。
> - 想把**多个实体和规则打成一包**复用（例如 `saltline` 里包含几百个物体的整座港区 `<Harbor>`，或者"导演实体 + 撤离点 + 9 条规则"组成的 `<Director>`）：用普通**函数组件**，返回 `<>...</>` 片段即可（见 4.2）。

把四者放在一起对照：

| 概念 | 一句话定位 | 对应类比 | 能包含多个实体吗 | 在 `hello-tsx` / `saltline` 中的例子 |
| --- | --- | --- | --- | --- |
| **实体** | 按预制件实例化出来的具体对象 | 饼干 / 对象实例 / `GameObject` | 不能（平的） | `<entity name="ground" ... />`、`<Player ... />`、`<Coin ... />` 各自产出的对象 |
| **积木** | 挂在实体上的单个行为或数据能力 | 零件 / `Component` | 不适用（挂在实体上） | `shape`、`moveTopdown`、`spin`、`levels-tsx` 的 `tank` |
| **预制件** | 单个实体的积木配方 + 默认值 | 饼干模具 / 类 / 蓝图 | 不能（支持 `is` 继承配方） | `const Player = definePrefab(...)`、系统内置的 `entity` |
| **函数组件** | 拼接一组实体、规则或界面的函数 | React 函数组件 | **可以**（返回多个标签） | `saltline` 的 `<Harbor>`、`<Director>`、`hello-tsx` 的 `<Menu>` |

理解了实体和积木，再看 `defineGame` 里另外三个驱动游戏的部件：

- **场景（`scene(s)`）**：返回一棵 JSX 树，声明**"某个状态开始时，世界里应该摆哪些实体和规则"**。框架把它和当前世界做对比，自动增删实体。
  - **执行时机（不是每帧！）**：`scene(s)` 只在**启动、非暂停状态切换、热重载、或命令行打补丁**时重新执行（详见 4.2）。比如 `hello-tsx` 启动时 `s.state === 'title'`，树里只有背景和地面；玩家点"开始"切到 `play` 时，`scene` 重新执行一次，`{s.state === 'play' && ...}` 成立，玩家、金币和规则被摆进世界；接下来游玩过程中 `scene` 不会再跑，金币被吃掉靠 `w.destroy(c)` 删除，直到再次切状态。
- **界面（`ui(w, ui)`）**：**每一渲染帧都会调用**，返回界面标签树，框架负责布局、绘制与响应点击。因为血量、分数、倒计时随时在变，每帧按最新数据重新描述界面最省心（即时模式，见第 11 章）。
- **流程（`flow`）**：管理游戏大阶段的状态机（如 `title → play → paused / over`）。按钮 `<button emit="start">` 发出 `start` 事件，`title` 的 `on` 把它映射到 `play`，触发状态切换与场景重建。
- **固定步长模拟**：游戏核心逻辑按固定步长推进（默认每秒 60 步，`dt = 1/60` 秒）。每一步里依次跑积木的 `step`、触发检测、处理事件、最后应用状态切换（完整顺序见第 6 章）。

四类核心回调的**执行频率对比**：

| 回调 | 所属层 | 什么时候执行 | 用来做什么 |
| --- | --- | --- | --- |
| `scene(s)` | 布置声明 | 启动、非暂停状态切换、热重载、打补丁时（**非每帧**） | 声明当前状态初始有哪些实体、`<stage>` 和 `<rule>` |
| 积木 `step` / `<rule>` | 模拟层 | 每个固定模拟步（默认 60 次/秒，暂停时冻结） | 移动、碰撞、扣血、计分、刷怪、判胜负 |
| 积木 `view.update` | 表现层 | 每个渲染帧（随屏幕刷新率变化） | 3D 位置插值、相机平滑、动画与音效播放 |
| `ui(w, ui)` | 表现层 | 每个渲染帧（暂停时也跑） | 画标题、HUD、暂停菜单、处理鼠标锁定与 Esc |

场景树与界面树各自有一套内置标签，**两组标签不能混用**，写错位置会直接报错：

| 归属 | 框架自带标签 | 自定义/扩展标签 | 属性查阅 |
| --- | --- | --- | --- |
| 场景树 | `<entity>`（空实体）、`<rule>`（事件规则）、`<stage>`（背景/太阳/相机） | 预制件：大写的 `<Player>`、`<Coin>` 直接引用 `definePrefab` 变量；小写的 `<gull>` 按名字查已登记的预制件（多来自套件）；以及返回场景标签的函数组件 | `<entity>` 见 4.1，`<stage>` 见 4.4，`<rule>` 见 5.1 |
| 界面树 | `<panel>`、`<row>`、`<column>`、`<scroll>`、`<text>`、`<button>`、`<bar>`、`<image>`、`<input>`、`<slider>`、`<canvas>` | 普通函数组件（如 `<Menu>`） | 第 11 章 |

### 1.2 几个贯穿全文的词

**模拟与表现层**

这里的**"模拟（Simulation）"不是单元测试里的 Mock/假数据，而是指游戏世界的规则内核本身**——位置、血量、分数、AI 决策、流程状态都在模拟层里按固定步长演算；而**"表现层（View / UI）"**只负责把模拟结果画到屏幕上、放出声音、收下玩家点击。

拿 `hello-tsx` 举例：玩家按住方向键走 10 步 → 坐标进入金币 0.8 米半径 → 触发 `touch` → 金币销毁、`score` 加 1 → 全部吃完切到 `over`，这些全在**模拟层**完成；而"把玩家画成蓝色方块、让金币在渲染帧里平滑自转、在屏幕左上角画出'得分 3'"属于**表现层**。

为什么要把两层拆开？（设计用意）

1. **手感与物理不随帧率飘移**：不同设备可能是 30fps、60fps、144fps 或偶发卡顿。模拟层永远用固定 `dt = 1/60s` 推演，移动距离和碰撞结果在所有机器上完全一致，不会因为掉帧而穿墙；表现层再用 `w.prev` 与 `fixedAlpha` 插值把高刷画面抹平。
2. **热重载与存档开箱即用**：模拟数据全是可序列化的纯对象（不挂在 Unity 对象或函数闭包上）。热重载改了外观代码时，只重建表现对象，血量、坐标和得分毫发无损；把模拟数据序列化成 JSON 就是完整存档。
3. **录像回放与无头自动化测试**：由于同样输入必得同样结果，只要录下初始存档 + 每步输入指令流（按键、轴、UI 事件），就能精确复现整局过程。这不仅能做录像和 Bug 复现，还能在**没有屏幕、不启动 Unity 的纯 Node 进程**里跑 `pot test` 做自动化回归测试。
4. **联机与跨平台/原生移植**：联机（帧同步或服务器权威）要求玩法逻辑能脱离画面独立运行；未来把热点积木迁到 C# 原生实现，或切换 Web / Unity 宿主时，玩法代码也无需重写。

| 维度 | 模拟（Simulation） | 表现层（View / UI） |
| --- | --- | --- |
| 运行频率 | 按固定步长推进（默认 60 步/秒） | 每个渲染帧执行（一帧可能走 0、1 或多步模拟） |
| 包含内容 | 实体位置、积木数据、`w.vars`、流程状态 | 绘制实体、播放声音、位置插值、界面渲染 |
| 对应代码 | 积木的 `step`、规则 `<rule>`、`enter`/`exit` | 积木的 `view`、界面函数 `ui` |
| 读写规则 | 相同输入必得相同结果，可存档、回放、无头单测 | 可读模拟数据，**不该直接改**（改了不进录像）；要影响模拟须发事件（见 5.4） |

**挂载（Mount）**

一个场景函数求值出来的那棵树，在世界里叫一个**挂载**。游戏级 `scene` 是一个挂载，每个带 `scene` 的状态各是一个挂载。实体和规则都归属于自己所在的挂载，挂载删除时，下面的实体和规则一并移除。

**设计用意**：挂载是场景的"生命周期分组"和"定位命名空间"。例如 `levels-tsx` 里，游戏级挂载放全局背景，第 1 关挂载放第 1 关的地砖、目标和规则——通关离开第 1 关时，框架直接整块删掉 `game/level1` 这个挂载，不用逐个手动清理实体和解绑事件；同时命令行调参和 `overrides.json`（4.5）也靠挂载 id 区分不同场景层。

- 游戏级挂载 id = 插件文件名（例如 `game.tsx` 为 `game`）。
- 状态挂载 id = `文件名/状态路径`（例如 `game/level1.play`）。

**"标签"与 `tags` 的区分**

本文说"标签"时，指 JSX 元素（如 `<entity>`、`<Coin>`、`<button>`）；实体身上的分类名数组统一写作 `tags`（如 `tags={['player']}`），用于过滤和查询（见 5.3、第 9 章）。

---

## 2. defineGame 的字段

| 字段 | 作用 | 示例 |
| --- | --- | --- |
| `kits` | 用到的套件，提供积木、预制件、默认按键和变量 | `[topdown]`、`[fps, realistic, harbor, mech]` |
| `vars` | 游戏变量的初始值，放进 `w.vars`，存档和热重载都会保留 | `{ score: 0, best: 0 }` |
| `blocks` | 游戏自写的积木，须在此登记才能在场景里用 | `[tank]`、`[...playerBlocks, slDirector, slAudio]` |
| `prefabs` | 额外登记的预制件。场景里直接用到的会自动登记，仅用字符串 `w.spawn('名字')` 生成时才需要写在这里 | |
| `controls` | 按键与动作事件映射，叠在默认按键和套件按键之上 | `{ actions: { pause: 'escape' }, emit: { pause: 'pause' } }` |
| `flow` | 流程状态机 | 见第 3 章 |
| `load(ctx, step)` | 挂载场景前的准备工作，启动和热重载时都会执行 | saltline 在这里登记音效 |
| `scene(s)` | 游戏级场景，所有状态下都在 | |
| `ui(w, ui)` | 游戏级界面，每帧求值 | |

### 启动与热重载时序

调用 `defineGame({...})` 并启动（或热重载）时，框架按下面顺序初始化各字段：

```text
1. 校验与展开 kits（检查重名冲突）、合并 controls、校验 flow 与状态 vars
        ▼
2. 登记 flow、套件的 blocks/prefabs/on、游戏的 blocks/prefabs、controls、vars
        ▼
3. 执行 load(ctx, step)（异步则 await；此时积木与 vars 已就绪，场景尚未挂载）
        ▼
4. setupScene：首次求值并挂载游戏级 scene 与初始状态链上的状态 scene
        │  └─ 注册监听：后续每次非暂停流程切换时重新执行 scene
        ▼
5. setupUI：挂上每帧 update 回调，之后每渲染帧求值 ui(w, ui)
        ▼
6. [仅冷启动加载期] warm：提前执行已挂载实体的 view.enter，上报“生成场景 k/n”进度
        ▼
7. 进入主循环：fixed-update 推进模拟步 + update 推进 view 与 ui
```

从时序上就能看清两个常见细节：为什么 `load` 里拿得到 `ctx.world` 和已登记的套件变量，却还没办法 `w.query` 到场景里的实体；以及为什么热重载时 `load` 会重跑（但不让帧，避免两个单元切换间隙插进模拟步）。

### 字段使用注意点

**`vars` 与热重载**：热重载时，已经存在的键会保留旧值，只有新加的键才写入初始值。因此修改 `vars` 初始值不会影响正在进行的这一局，想看到新初值需要重开。

**`load(ctx, step)` 的执行机制**：
- **时机与幂等性**：在登记完积木和变量之后、挂载场景之前执行；热重载时会再执行一遍，因此里面的代码必须能重复执行。
- **`ctx`**：低层插件上下文（第 13 章），可以拿到 `ctx.world` 并登记资源。
- **`step(text, progress?, until?)`**：可选的加载进度上报函数，返回 `Promise`。
  - `text` 显示在加载画面上，`progress` 是 0 到 1 的本单元进度。
  - `until` 表示接下来 `ctx.use` 加载的子单元占用 `progress` 到 `until` 这一段。
  - 启动时 `await step(...)`，框架会按需让出一帧刷新加载画面，不要自己等帧；如果只是同步做点小事，可以忽略这个参数。

saltline 只在 `load` 里做了两件同步的小事：

```tsx
load: (ctx) => {
  registerSfx(ctx)
  setGunEnv(ctx.world, harborGunEnv())
},
```

**`scene(s)` 的参数 `s`**：包含三个字段——`s.state`（当前状态名）、`s.params`（状态参数）和 `s.data`（读取 `data/` 目录下的文件）。注意 `scene(s)` 里**故意不提供 `w`**，因为场景函数只应依赖状态、参数和静态数据来布置初始世界，运行时变化交给模拟层；`s.data.load('coins.json')`（以及界面的 `ui.data.load`）默认返回缓存并递归冻结的只读对象，在每帧调用的 `ui` 里也可直接调用而无需手写缓存（需要原地修改返回数据时传 `{ mutable: true }`，见 4.5、11.1）。

---

## 3. 流程（flow）

**为什么需要 `flow`？** 如果不用状态机、而是自己拿一个 `w.vars.phase = 'play'` 到处写 `if`，每切一次阶段都要手动删光旧实体、清零关卡计时、在开场动画屏蔽移动键、在暂停菜单冻住怪物和物理，非常容易漏清理。`flow` 把这些随游戏大阶段变化的生命周期统一托管给框架：状态切过去，旧场景自动卸、新场景自动挂、变量自动重置、按键自动覆盖。

### 3.1 最简单的写法

```tsx
flow: {
  start: 'title',
  states: {
    title: { on: { start: 'play' } },
    play: {
      on: { pause: 'paused', allCoins: 'over' },
      enter: (w) => { w.vars.score = 0 },
    },
    paused: { pause: true, controls: { emit: { pause: 'resume' } }, on: { resume: '^', quit: 'title' } },
    over: { on: { again: 'play', quit: 'title' } },
  },
},
```

`start` 是游戏启动时进入的状态。`on` 的键是事件名，值是目标状态名：`play` 状态下收到 `allCoins` 就切到 `over`，收到 `pause` 就切到 `paused`。

事件来源很多：界面按钮 `<button emit="start">`、`controls.emit` 按键边沿（如按 Esc 发 `pause` / `resume`，见 10.1）、规则里的 `w.emit('allCoins')`、套件发出的事件等（见第 5 章）。对流程来说，所有事件都一视同仁，只看事件名。

### 3.2 一个状态里能写什么

| 字段 | 说明 |
| --- | --- |
| `on` | 事件到目标状态的映射。目标写 `'^'` 表示回到暂停之前的状态（见 3.7） |
| `enter(w)` | 进入时调用 |
| `exit(w)` | 离开时调用 |
| `pause` | 设为 `true` 表示这是暂停状态（见 3.7） |
| `scene(s)` | 这个状态自己的场景，进入时挂上，离开时整个删掉 |
| `ui(w, ui)` | 这个状态自己的界面，画在游戏级界面之上 |
| `controls` | 这个状态下的按键调整，叠在游戏的按键之上 |
| `vars` | 状态变量，每次进入这个状态都重置成初始值。读写和游戏变量一样，都是 `w.vars.名字`（对比见 3.10） |
| `states` | 子状态 |
| `start` | 进入这个状态时默认落到哪个子状态 |

`enter` 和 `exit` 的调用时机：
- **`enter`**：场景已按新状态重建之后才调用，此时新实体已在世界里，可以直接 `w.query`。父子状态一起进入时，**先父后子**。
- **`exit`**：离开之前调用，此时旧实体还没删。父子状态一起离开时，**先子后父**。

> **注意**：状态钩子只有 `enter` 和 `exit`，没有 `update`。每一步都要做的事，写成积木的 `step` 或 `<rule on="every">`。

### 3.3 事件怎么找到处理它的状态

当前所在的状态其实是一条链。例如 saltline 战斗中，当前状态是 `play.playing`，链是 `play` → `play.playing`。

```tsx
play: {
  start: 'intro',
  on: { slPause: 'paused', slRetry: 'play', slRestart: 'play', slTitle: 'title' },
  states: { intro: {}, playing: {}, dead: {}, complete: {} },
},
```

收到事件时，框架**从链的最深处往外找**，取第一个在 `on` 里声明了该事件的状态：

```text
收到 slPause
  └─ play.playing（未定义）──▶ play（命中 slPause: 'paused'）──▶ 切到 paused
```

- 父状态的 `on` 对所有子状态生效；子状态写同名事件会覆盖父状态。
- 链上都没写这个事件时，流程不动，但事件照常交给规则处理。
- **例外（暂停状态）**：处于暂停状态时，只看暂停状态自己的 `on`，不往下方的状态链继续查找。

### 3.4 状态名怎么解析

`on` 的写法到处一样：键是事件，值是要去的状态（如 levels-tsx `intro` 的 `on: { go: 'play' }` 与 hello-tsx `title` 的 `on: { start: 'play' }` 本质相同）。

引入子状态后，同一个名字可能出现多次（如 levels-tsx 三关共用模板，有 `level1.play`、`level2.play`、`level3.play`）。框架按两条规则解析目标名：

1. **不含点号（相对名）——就近向外查找**：从写这条 `on` 的状态出发，先找自己的子状态，再找父状态的直接子状态，逐层向外直到顶层，命中第一个即止。
2. **含点号（完整路径）——直接按路径定位**：不走就近查找，例如 lobby-tsx 的 `over` 里写 `room: 'lobby.room'`。

以 `level2.intro` 里写 `go: 'play'` 和 `lobby.room` 里写 `start: 'match'` 为例：

```text
在 level2.intro 解析 'play'：
  1. level2.intro.play（无）
  2. level2.play      （有！）──▶ 命中本关的 play

在 lobby.room 解析 'maps' 与 'match'：
  'maps'  : lobby.room.maps（无）→ lobby.maps（有！）
  'match' : lobby.room.match（无）→ lobby.match（无）→ 顶层 match（有！）
```

```tsx
// lobby-tsx
room: {
  // …
  // start 从 lobby.room 往外解析到顶层的 match，载荷成为 match 的参数
  on: { start: 'match', maps: 'maps' },
},
```

- 如果所有状态都在顶层（如 hello-tsx），每个名字唯一，直接写名字即可。
- `on` 里的目标名找不到时，游戏**启动时就会报错**，不用等到运行中才踩坑。

### 3.5 子状态与 start

带 `states` 的状态叫父状态。进入父状态时，会沿着 `start` 一路向下落到一个没有子状态的叶子；不写 `start` 时，默认取第一个不是暂停状态的子状态。

例如：saltline 的 `play` 写了 `start: 'intro'`，所以 `slStart: 'play'` 实际落到 `play.intro`；lobby-tsx 里 `lobby` 的 `start: 'maps'`，进入 `lobby` 就到 `lobby.maps`。

**子状态之间切换不会动父状态**：父状态的 `scene` 不重建、`vars` 不重置、`enter` 也不再调用。lobby-tsx 利用这一特性，把顶栏和 `pick`、`addBot` 两条规则放在 `lobby` 上，`maps` 和 `room` 只切换各自界面：

```tsx
lobby: {
  start: 'maps',
  scene: () => <>
    <rule on="pick" do={(w, p: { map: string }) => { w.vars.map = p.map }} />
    <rule on="addBot" do={(w, p: { d: number }) => { w.vars.bots = Math.max(0, Math.min(5, w.vars.bots + p.d)) }} />
  </>,
  ui: (w, ui) => <row at="top-left" gap={16} align="center">{/* 顶栏 */}</row>,
  on: { back: 'title' },
  states: {
    maps: { ui: /* 选地图 */, on: { next: 'room' } },
    room: { ui: /* 房间 */, on: { start: 'match', maps: 'maps' } },
  },
},
```

### 3.6 在代码里切换：w.goto

`on` 是"收到事件就切"，`w.goto(name, params?)` 是在代码里直接切，不经过 `on`（目标状态的 `on` 里有没有这条都无所谓）。状态名解析规则与 3.4 相同，从当前状态开始找。

saltline 的 `play` 的四个子状态之间在 `flow` 里看不到任何迁移，正是因为切换由导演积木在代码里完成：

```ts
// games/saltline/src/parts/director.tsx
function setPhase(w: World, sl: Sl, phase: SubPhase) {
  w.goto(`play.${phase}`)
  sl.t = 0
}
```

导演在 `step` 里根据血量、位置和计时直接决定阶段切换（开场字幕结束 → `playing`、血量归零 → `dead`、走进撤离点 → `complete`），比拆成一堆事件更直接。quiz-tsx 在 `<rule on="answer">` 里判断答完最后一题后直接 `w.goto('over')`，也是同样道理。

**`on` 声明式切换 vs `w.goto` 代码切换怎么选？**

| 对比项 | `on: { 事件: 目标状态 }` | `w.goto(目标状态, params?)` |
| --- | --- | --- |
| 触发方式 | 收到同名事件（按钮 `emit`、`controls.emit`、规则 `w.emit` 等）时由框架切换 | 在积木 `step`、规则 `do` 等代码里直接调用 |
| 优点 | 状态迁移图一目了然，按钮不用关心目标状态路径（例如 `hello-tsx` 的 `<button emit="start">`） | 依赖血量、坐标、计时等复杂判断时不用多绕一层事件（例如 `saltline` 导演判断撤离与阵亡） |
| 启动校验 | 目标状态名在启动时静态校验，写错立刻报错 | 运行到 `w.goto` 时才解析目标名 |

> **注意：`w.goto` 不是立刻生效**
> - 在步内调用（积木 `step`、规则、`enter`）：等**这一步结束**才切换（见第 6 章第 8 步）。
> - 在步外调用：在**下一步开始**时切换。
> - 同一步内调用多次，以**最后一次**为准；调用 `w.goto` 后，这一步剩下的代码看到的仍是旧状态。

### 3.7 暂停状态：pause: true

**设计用意**：如果用普通状态写暂停菜单，一跳过去就会把 `play` 的场景整块卸载，打到一半的怪、吃到一半的金币全没了。`pause: true` 专门解决"把世界定格在原地、在上面盖一层界面"的需求。

写了 `pause: true` 的状态叫**暂停状态**。它盖在当前状态上面，下面的状态不退出、场景不重建，整个模拟冻结：

- **冻结的部分**：积木 `step` 不跑、`tick` 不增加、不做触发检测（无 `touch`）、`every` / `after` 定时规则不跑。
- **照常运行的部分**：指令采样与 `controls.emit` 按键边沿照常运行、事件照常分发（含界面事件）、普通事件规则照常响应、延迟销毁照常执行。因此暂停菜单既能靠 `controls: { emit: { pause: 'resume' } }` 按同一键直接恢复，也能像 saltline 一样在暂停菜单里发 `slSet` 事件立刻改设置。

"暂停"指的是模拟停住，不只是暂停菜单。过关结算（levels-tsx 的 `clear`）、对局记分板（lobby-tsx 的 `match.over`）同样是暂停状态：世界定格在那一刻，上面盖一层界面等待玩家操作。字段名 `pause` 和 `w.overlayActive` 表达的都是这件事。

**暂停状态的限制**：
- 不能有 `states`、`scene`、`vars`，也不能被任何 `start` 选中。
- 只能使用 `ui`、`controls`、`on`。
- `enter`、`exit` 写了也不会被调用（进出暂停状态不走 3.12 的进入/离开流程）。
- 暂停状态之间可以直接互切：只换掉当前的暂停状态，下面状态与场景均不动。

**从暂停状态返回或跳走的规则（语义正交，无隐式重载）**：

| 写法 | 示例 | 行为与适用场景 |
| --- | --- | --- |
| 写 `'^'`（恢复） | `resume: '^'` 或 `w.goto('^')` | **唯一表示“恢复”的写法**：回到暂停之前的那个状态（`base`），**不重建场景、不重置变量、不调 `enter`/`exit`**；只能在暂停状态使用，且不能带参数 |
| 写具体状态名（重进/跳走） | `restart: 'play'`、`quit: 'title'` | **一律按“重新进入”处理**（无论目标是否等于底下的 `base`、无论是否带参数）：先离开原状态链、清理实体、重置状态 `vars`，再重建场景并调用 `enter` |

这样一看状态表就能分清意图：写 `'^'` 永远是继续原局，写状态名永远是重新进入那个状态。

```tsx
// hello-tsx：'^' 继续原局（金币和分数都在），'title' 回标题
paused: { pause: true, controls: { emit: { pause: 'resume' } }, on: { resume: '^', quit: 'title' } },

// saltline：'^' 回到暂停前的子状态（如 play.playing），'play' 重新开始整局任务（无需传哑参数）
paused: { pause: true, on: { slResume: '^', slRestart: 'play', slTitle: 'title' } },
```

暂停状态放在哪一层决定了它的名字能从哪里解析到：levels-tsx 每关有局部的 `clear` 和 `paused`；lobby-tsx 把 `over` 放在 `match` 下，把 `paused` 放在顶层（`match.live` 的 `pause: 'paused'` 向外一路找到它，`resume: '^'` 又精确回到 `match.live`）。

### 3.8 状态参数

切换状态时可以携带参数，在目标状态的 `w.flow.params` 和场景函数 `s.params` 里读取。

#### 两种传参方式

1. 代码切换：`w.goto('match', { map, bots })`。
2. 事件载荷：事件载荷为普通对象时，通过 `on` 切状态会自动成为目标状态的参数。

```tsx
<button emit="start" payload={{ map: w.vars.map, bots: w.vars.bots }}>开始</button>
```

#### `emit` 与 `payload` 的关系

一个事件由**名字**和**载荷**两部分组成：按钮上的 `emit` 是事件名，`payload` 是随事件送出的数据，两者成对使用（`payload` 离开 `emit` 没有意义，不写时载荷为 `undefined`）。点一下上面的按钮，等价于在界面里调用 `ui.emit('start', { map, bots })`，也与模拟代码里的 `w.emit('start', { map, bots })` 同义——区别只在下一步还是本步处理（见 5.4）。

同一份载荷会原样送到所有接收这个事件的地方：
- `<rule on="start">`：`do={(w, p) => ...}` 的第二个参数（见 5.1）。
- `w.on('start', (w, p) => ...)`：同样是第二个参数。
- 流程的 `on`：若把该事件映射到某状态，载荷就成为那个状态的参数。

#### 载荷变成状态参数的限制

- **只接受普通对象**：数字、字符串、数组都不算，切过去时参数为空；传参请包成 `{ ... }`。
- **返回 `'^'` 不带参数**：目标写 `'^'` 时事件载荷会被忽略；代码里写 `w.goto('^', { ... })` 会直接报错。
- **浅拷贝独立**：变为参数时会复制一份，后续改 `w.flow.params` 不影响原对象。
- **界面载荷必须可 JSON 序列化**：要写入指令与录像，放函数、实体对象等值会报错。

实现见 [world.ts `emitUI`](../js/runtime/src/world/world.ts) 和流程处理事件的 [`_flowEvent`](../js/runtime/src/world/world.ts)。

#### 读写示例与多层合并

lobby-tsx 中 `room` 的 `on` 把 `start` 映射到 `match`，载荷 `{ map, bots }` 成为 `match` 的参数，在 `enter` 和 `scene` 里读取：

```tsx
match: {
  start: 'warmup',
  enter: (w) => {
    const p = w.flow.params
    if (typeof p.map === 'string') w.vars.map = p.map
    if (typeof p.bots === 'number') w.vars.bots = p.bots
    w.vars.winner = ''
  },
  scene: (s) => {
    const all = maps(s.data)
    const m = all[s.params.map] ?? all.dust
    const bots: number = s.params.bots ?? 2
    // …按地图搭场景
  },
  // …
},
```

`w.flow.params` 是当前状态链上各层参数合并的结果（内层同名键覆盖外层）；**暂停状态激活时，`w.flow.params` 为暂停状态自己的参数，而 `w.flow.baseParams` 始终保留底层非暂停状态链合并后的参数**。因此 lobby-tsx 的记分板 `over`（暂停状态）可以直接把 `w.flow.baseParams` 作为"再来一局"的参数传回 `match`：

```tsx
<button emit="rematch" payload={w.flow.baseParams}>再来一局</button>
```

saltline 用参数区分"重试"与"重新开始"：菜单发 `slRetry` 时带 `{ mode: 'retry' }`，导演积木在 `init` 里判断：

```ts
if (f.path[0] === 'play' && f.params.mode === 'retry') {
  sl.retries++
  sl.relays = sl.relays.map((r) => (r === 'cutting' ? 'live' : r))
} else {
  Object.assign(sl, freshSl(me.relays.length))
}
```

**状态参数（`params`） vs 变量（`w.vars`）怎么选？**

| 对比项 | 状态参数（`w.flow.params` / `w.flow.baseParams` / `s.params`） | 变量（`w.vars`） |
| --- | --- | --- |
| 设计用意 | 一次性的**"入口传参 / 跳转意图"**，好比函数形参（"这次按哪张图开局""这次是重试还是重开"） | 局内持续读写的**共享状态**（分数、血量、当前用时、胜利者、回到大厅仍保留的上次偏好） |
| `scene(s)` 能否读取 | **能**（通过 `s.params`），可以直接决定摆哪张地图、几个 bot | **不能**（`scene(s)` 拿不到 `w`） |
| 生命周期 | 随所在状态链存在；暂停状态里仍可通过 `w.flow.baseParams` 读到底层参数 | 一直存在（状态变量在进入状态时重置） |
| 典型配合 | `lobby-tsx` 用 `s.params` 搭地图、记分板用 `w.flow.baseParams` 再来一局；同时把最近选过的 `map`/`bots` 存在 `w.vars` 供返回大厅后记住上次选择 | |

### 3.9 切换时场景怎么变

切状态时"哪些删掉、哪些留下"，核心规则只有一句：**比较新旧两条状态链的公共前缀；目标状态本身及其下层一定会重新进入，只有目标之上的公共部分才会保留。**

| 切换情形 | 示例 | 保留层数 | 发生什么 |
| --- | --- | --- | --- |
| 同父状态换子状态 | `play.intro` → `play.playing` | 保留 `play` | 游戏级场景重求值但不重建未变实体；`play` 及其下属 `spawn` 实体保留；只退出 `intro`、进入 `playing` |
| 切到自己或父级 | `play` → `play`、`play.playing` → `play`、`level1` → `level1` | 0 层（目标本身必重进） | 视为从头进入，`play` 先退出再进入，场景全部重建 |
| 跨顶层全量切换 | `play.playing` → `title` | 0 层 | 删掉全部 `w.spawn` 实体；游戏级场景仅保留带 `keep` 的实体，其余重挂；清空所有 `touch` 接触记录 |

**`w.spawn` 实体的归属**：动态生成的实体归属于生成时链上**最深的一个带 `scene` 的状态**；局部切换时，只要它归属的状态还在链上就保留，否则删除。
- 例如 levels-tsx 中 `level2` 和 `level2.play` 都有 `scene`，那么 `level2.play` 期间生成的实体属于 `level2.play`，切到 `level2.clear` 时会被删掉。
- 如果链上没有任何带 `scene` 的状态（例如 saltline 的 `play` 及其子状态都没有独立 `scene`），`w.spawn` 出的敌人仅在全部重来时才删除，在子状态之间切换会一直留着。

**状态自带 `scene`**：挂在独立挂载下，离开该状态时整个删掉；重新进入时同样只保留标了 `keep` 的实体。

**`keep` 属性**：用来保住创建代价高、又不受流程影响的实体。saltline 把地图、天气、撤离点、配乐标了 `keep`：

```tsx
<entity key="atmosphere" keep atmosphere={{ ...level.atmosphere, quality: tuning.quality.levels }} />
<entity key="weather" keep weather={level.weather} />
<entity key="extraction" keep tags={['extraction']} at={extraction.pos} beacon={{ radius: extraction.radius }} />
<entity key="audio" keep slAudio />
```

这样重试时港口几百个碰撞盒不用重建，配乐不会中断；未标 `keep` 的导演与玩家实体会重建，由导演 `init` 重新布置这一局。

### 3.10 状态自带场景、界面、按键和变量

levels-tsx 把一关所需的全部内容封装进一个状态，用 `level(L)` 模板函数生成（`FlowStateDef` 从 `@pot/core` 导入）：

```tsx
function level(L: LevelSpec): FlowStateDef {
  return {
    vars: { lvlTime: 0, lvlMiss: 0 },
    controls: { actions: { retry: 'r', pause: 'escape' }, ...L.controls },
    on: { retry: `level${L.n}` },
    scene: () => <>
      <stage background={L.background} sun={{ rot: [50, -30, 0], intensity: 1.1 }} />
      <entity key="ground" scale={3} shape={{ kind: 'plane', color: L.ground }} />
      <Player key="p" at={L.start} {...L.mover} />
      <Goal key="goal" at={L.goal} />
      {L.extra?.()}
      {/* 两条规则 */}
    </>,
    ui: (w) => <row at="top-left" gap={16} align="center">{/* 关卡 HUD */}</row>,
    states: { intro: {/*…*/}, play: {/*…*/}, clear: {/*…*/}, paused: {/*…*/} },
  }
}
```

四个状态级字段的**分层合并规则**如下：

| 字段 | 合并顺序（由底到顶 / 低优先到高优先） | 说明 |
| --- | --- | --- |
| `scene` | 游戏级 → 链上各状态（从外到内） | 按层独立挂载；`<stage>` 由最深的状态覆盖（见 4.4）。levels-tsx 与 lobby-tsx 在游戏级放底子 `<stage>`，进关后由关卡接管 |
| `ui` | 游戏级 → 链上各状态（从外到内） → 暂停状态 | 依次往上叠画；某层出错只跳过该层。例如 levels-tsx 在 `level1.paused` 同时显示游戏级累计用时、关卡 HUD 和顶层暂停菜单 |
| `controls` | 默认值 → 套件 → 游戏级 → 链上各状态 → 暂停状态 | 同名项后者覆盖前者；屏蔽写法见第 10 章 |
| `vars` | 套件 + 游戏级 + 所有状态合并进同一个 `w.vars` | 读写无差别，差异只在何时重置（详见下节） |

例如 levels-tsx 的 `intro` 用 `mute: true` 一键屏蔽移动与坦克按钮（仅保留重开键），并用 `after` 在满 1 秒后自动开跑（详见 5.2、第 10 章）：

```tsx
intro: {
  controls: { mute: true, actions: { retry: 'r' }, emit: { retry: 'retry' } },
  scene: () => <rule on="after" seconds={1} do={(w) => w.emit('go')} />,
  // …
  on: { go: 'play' },
},
```

#### 状态变量和游戏变量

两种变量都在同一个 `w.vars` 对象里：启动时框架把套件变量、`defineGame.vars` 和所有状态的 `vars` 一起合并进去。凡是能拿到 `w` 的地方（积木 `step`、规则 `do`、`enter`/`exit`、`ui(w)`）都能直接读写；唯一的例外是场景函数 `scene(s)`（只有 `state`、`params`、`data`，拿不到 `w`，需要变量时放到规则的 `do` 里读）。

```tsx
// 规则里：把本关成绩（状态变量）累加到总成绩（游戏变量）
<rule on="touch" a={Player} b={Goal} do={(w) => {
  w.vars.totalTime = Math.round((w.vars.totalTime + w.vars.lvlTime) * 10) / 10
  w.vars.totalMiss += w.vars.lvlMiss
  w.emit('goal')
}} />

// 界面里：直接读
<text>用时 {fmt(w.vars.lvlTime)}</text>
```

两者真正的区别在于**何时回到初始值**：

| 对比项 | 游戏变量（`defineGame` 的 `vars`） | 状态变量（状态里的 `vars`） |
| --- | --- | --- |
| 读写方式 | `w.vars.score` | `w.vars.lvlTime`（完全相同） |
| 何时写入初值 | 仅当存档里还没有该键时写一次 | 启动时写入，之后**每次进入该状态都重置** |
| 重开一局是否需手动清零 | 需要（如 hello-tsx 在 `play.enter` 清 `score`，levels-tsx 在 `title.enter` 清 `totalTime`、`totalMiss`） | 不需要，进入状态时自动重置 |
| 离开状态后 | 不涉及 | 不删除，保留最后的值，下次进入再重置 |
| 热重载 | 保留已有值 | 保留已有值 |
| 重名规则 | 可与套件变量同名（游戏初值优先） | **不能**与游戏变量或套件变量重名（启动报错）；不同状态之间可以重名 |

关于"进入"触发重置的边界（与 3.9、3.12 一致）：
- 重开本关（`retry: 'level1'`）算重新进入 `level1`，`lvlTime`、`lvlMiss` 清零。
- `intro` → `play` 只是换子状态，`level1` 没重进，`lvlTime` 不重置。
- 进出暂停状态不算进入/离开，继续游戏后 `lvlTime` 接着原来的值走。
- 不同状态间重名（如三关都有 `lvlTime`）：进入哪一关就按那一关的初值重置；启动尚未进关时，取第一个声明它的状态的初值。

`pot check` / `pot types` 生成的 `w.vars` 类型同时包含游戏变量和状态变量（按运行时 `w.vars` 生成）。

### 3.11 读当前状态：w.flow

`w.flow` 有五个字段，外加 `w.overlayActive` 表示当前是否处于暂停状态（未写 `flow` 时，`w.flow.state` 固定为 `'play'`）：

| 字段 | 含义 | saltline 暂停时的值 |
| --- | --- | --- |
| `state` | 当前状态（暂停时是暂停状态） | `'paused'` |
| `base` | 暂停状态下面的状态 | `'play.playing'` |
| `path` | 从顶层到 `base` 的链，暂停时末尾再加上暂停状态 | `['play', 'play.playing', 'paused']` |
| `params` | 当前激活状态的参数（暂停时为暂停状态自己的参数，见 3.8） | `{}` |
| `baseParams` | 底层非暂停状态链合并后的参数（即使处于暂停状态也保留底层参数，见 3.8） | `{ mode: 'retry' }`（重试局暂停时） |

几个示例的常见写法：

```ts
// saltline：合成一个"阶段"，标题、暂停之外取 play 的子状态
export function phaseOf(w: World): Phase {
  const f = w.flow
  if (f.state === 'title' || f.state === 'paused') return f.state
  return (f.base.split('.')[1] ?? 'playing') as SubPhase
}

// lobby-tsx：bot 只在对局进行中移动
if (!w.flow.path.includes('match.live')) return

// levels-tsx：在任意一关里都显示累计成绩
ui: (w) => w.flow.path.some((p) => p.startsWith('level')) ? <text at="top-right">…</text> : null,
```

hello-tsx 和 quiz-tsx 的界面直接按 `w.flow.state` 分支，场景函数按 `s.state` 分支，两者是同一个值。

### 3.12 一次切换的完整顺序

从 `A.x` 切到 `B.y`（普通切换）按以下 6 步执行：

1. 按 3.9 规则计算保留几层公共祖先；
2. **从深到浅**调用离开状态的 `exit`（此时旧实体仍在）；
3. 清理该删的实体、状态挂载和 `touch` 接触记录；
4. 重置将进入的状态的 `vars` 为初始值；
5. 场景按新链重新求值并挂载；
6. **从浅到深**调用进入状态的 `enter`。

不同切换类型走哪些步骤：

| 切换类型 | 行为 |
| --- | --- |
| 普通切换（`A.x` → `B.y`） | 完整执行上述 1–6 步 |
| 进入暂停状态 | 仅改当前状态，**1–6 步都不执行** |
| 从暂停状态恢复 | 不做任何清理或重建，回到原状态继续模拟 |
| 从暂停状态跳去别处（如"回标题"） | 按暂停状态下面的那条链走 1–6 步（离开的是 `play.playing` 和 `play`） |

---

## 4. 场景树

### 4.1 实体标签

场景里能用的标签有三类：实体标签、`<rule>`、`<stage>`（界面标签放进场景会报错）。实体是平的，**不能有子实体**。

实体标签可以是 `<entity>`（空预制件，什么积木都不带），也可以是预制件（如 `<Player>`、`<Coin>`，或套件里的预制件名 `<gull>`）。

**保留属性**：

| 属性 | 含义 |
| --- | --- |
| `key` | 身份，见 4.3 |
| `at` | 位置 `[x, y, z]` |
| `rot` | 欧拉角，单位是度 |
| `scale` | 缩放，可写单个数或 `[x, y, z]` |
| `name` | 名字，方便调试和检查器查看 |
| `tags` | 分类名数组（如 `['player']`），与预制件自带的 `tags` 合并去重 |
| `keep` | 流程切换时保留（见 3.9） |

**积木属性**：其余属性一律当作积木名，支持三种写法：

| 值写法 | 效果 |
| --- | --- |
| `true`（或简写属性名如 `pauseKey`） | 挂上这块积木，全部字段取默认值 |
| `{ ... }`（对象） | 挂上并**按字段合并**覆盖指定字段（例如 `<Coin shape={{ color: 'red' }} />` 只改颜色） |
| `false` 或 `null` | 去掉这块积木（常用来移除预制件自带的积木） |

积木名或字段名写错都会报错，并提示最接近的名字。

```tsx
<entity name="ground" scale={2} shape={{ kind: 'plane', color: '#3a4a3a' }} />
<Player at={[0, 0.5, 0]} pauseKey />
<Hazard key={`${x},${z}`} at={[x, 0.05, z]} scale={[1.9, 0.1, 0.9]} />
```

levels-tsx 用对象展开按关卡切换操控方式（第三关 `mover` 为 `{ tank: true }`，前两关为 `{ moveTopdown: true }`）：

```tsx
<Player key="p" at={L.start} {...L.mover} />
```

saltline 的玩家是一个 `<entity>` 挂了十块积木（几乎全部来自套件）：

```tsx
<entity
  key="player"
  tags={['player']}
  at={[...start.pos]}
  rot={[0, start.yaw, 0]}
  slControl={{ regen: regenRate, fov }}
  moveFps={{
    ...move,
    layers: ['default', 'playerWall'],
    ground: { y: 0, maxX: ground.groundMaxX },
    bounds: ground.bounds ?? null,
  }}
  cameraFps={{ fov, fovAds, fovSprint, bobX, bobY, lockCursor: false, near: 0.02, far: 600 }}
  health={{ max: maxHealth, regen: regenRate, regenDelay }}
  gunFps={{ /* … */ }}
  feedbackFps
  slRescue={{ seaY: ground.seaY, rescueDamage, rescued: data.load('flow.json').rescued }}
  viewGun
  viewFeedback
/>
```

### 4.2 场景函数、执行时机与函数组件

#### `scene(s)` 什么时候执行？（不是每帧！）

新手看到 `{s.state === 'play' && <Player ... />}` 时，很容易把它类比成 React 里的每帧渲染。**实际上 `scene(s)` 绝不是每帧执行**，它只在需要重新布置世界的 4 种时刻调用：

1. **冷启动时**：按 `flow.start` 初始状态求值并挂载一次。
2. **发生非暂停的状态切换时**：如 `title → play`、`play.intro → play.playing`、`play → play`（重试）。注意：**进入暂停状态或从暂停恢复不会重新执行 `scene(s)`**。
3. **热重载时**：修改了 `.tsx` 代码、`data/*.json` 或 `data/overrides.json`。
4. **运行期打补丁时**：命令行执行 `pot world set` 修改属性。

拿 `hello-tsx` 的一局游戏串一下时序：

```text
启动（state = title）──▶ 执行 scene(s) ──▶ 只挂出 stage 和 ground
玩家点"开始"（title → play）──▶ 执行 scene(s) ──▶ 挂出 Player、8 枚 Coin 和 touch 规则
游玩 30 秒（走了 1800 步模拟、1800 帧渲染）──▶ scene(s) 一次都不跑！
    └─ 玩家移动靠 moveTopdown.step；吃掉 3 枚金币靠 w.destroy(c)（对应 key 标记为 dead，不会复活）
按 Esc 暂停 / 点继续 ──▶ scene(s) 不跑！世界原地冻结再继续
吃完金币（play → over）──▶ 执行 scene(s) ──▶ 清理全部非 keep 实体，只留 stage 和 ground
点"再来一局"（over → play）──▶ 执行 scene(s) ──▶ 8 枚 Coin 重新摆齐
```

**为什么要这么设计？** 因为 `scene(s)` 是"关卡开局时的摆放清单"，而不是"每帧重绘"。游玩中的动态变化（移动、扣血、销毁、刷怪）全部交由模拟层（`step`、`<rule>`、`w.spawn`、`w.destroy`）维护；即使在同父状态间切子状态触发了重求值，框架也会记住已被 `w.destroy` 销毁的 key，不会把吃掉的金币偷偷复活。

#### 函数组件与条件场景

`scene` 返回的树支持片段 `<>...</>`、数组、`null`、`false`、条件表达式以及普通函数组件。因为实体本身是平的不能嵌套子节点（4.1），**把一组相关实体打包复用就靠函数组件**。例如 saltline 把关卡、玩家、导演各拆成一个函数组件：

```tsx
scene: ({ data }) => <>
  <Level data={data} />
  <Player data={data} />
  <Director data={data} />
  <entity key="audio" keep slAudio />
</>,
```

函数组件就是接收 props、返回树的函数。`Player` 读取 `tuning.json`、`level.json` 返回 `<entity>`；`Director` 返回导演实体、撤离点和九条规则；`<Harbor>` 返回整座港区几百个实体。

条件写法 `{s.state === 'play' && <>...</>}` 之所以生效，正是因为每次非暂停流程切换时游戏级场景都会重新求值（3.9）。quiz-tsx 用它让 `answer` 规则只在答题时存在：

```tsx
{s.state === 'quiz' && <rule on="answer" do={(w, p) => { /* … */ }} />}
```

也可以把这部分拆到状态自带的 `scene` 里，通常更清晰；两种写法在示例里都有使用。

#### 场景树摆放 vs 运行时 `w.spawn` 怎么选？

| 对比项 | 写在 `scene(s)` 标签树里 | 在代码里调 `w.spawn(...)` |
| --- | --- | --- |
| 适用场景 | 关卡开局就确定存在的东西（地面、墙、玩家、固定金币、触发区） | 游玩过程中按条件动态刷出的东西（子弹、爆炸、波次敌人） |
| 示例 | `hello-tsx` 从 `coins.json` 铺出的金币、`levels-tsx` 的地砖 | `saltline` 导演按波次刷出的 `'gull'` / `'hound'`、发射的光弹 `'bolt'` |
| 热重载与调参 | 支持 diff 保留实体，支持 `overrides.json` 按 key 路径微调 | 不在场景树里，随归属状态离开时自动清理（见 3.9） |

### 4.3 key 与实体身份

场景函数每次求值都会生成一棵新树，框架通过 **key 路径** 判断新树节点对应世界里的哪个实体：
- 两次求值之间路径相同且属性未变 → 实体原样保留；
- 路径相同但属性变化 → 更新实体；
- 路径消失 → 删除实体；
- 同一层出现两个相同路径 → 报错。

路径由各层的段用 `/` 拼接而成：

| 节点类型 | 有 `key` 时的段 | 无 `key` 时的段（序号按同层同名节点从 0 计） | 示例路径 |
| --- | --- | --- | --- |
| `<entity>` / `<rule>` | `entity:key` / `rule:key` | `entity#序号` / `rule#序号` | `entity:player` |
| 预制件（如 `<Coin>`） | `预制件名:key` | `预制件名#序号` | `<Coin key={3}>` → `coin:3` |
| 函数组件（加一层前缀） | `函数名:key/...` | `函数名#序号/...` | `Player` 下的 `<entity key="player">` → `Player#0/entity:player` |
| `<Fragment key="x">` | `#x/...` | 不加前缀 | `#x/coin:0` |

> **为什么列表一定要写 `key`？**
> 假设热重载时你把 3 枚金币里的第 2 枚从数据里删掉了：如果没写 `key`，原来的 3 枚路径依次是 `coin#0`、`coin#1`、`coin#2`；删掉中间那枚后，原来的第 3 枚变成了 `coin#1`——框架会以为"第 3 枚没了、第 2 枚瞬移到了第 3 枚的位置"，如果第 2 枚之前已经被吃掉（标了 `dead`），第 3 枚甚至会莫名消失。
>
> `map` 生成的列表不写 `key` 会告警。静态布置的列表可用索引（如 hello-tsx 金币 `key={i}`、lobby-tsx 墙 `wall${i}` 和 bot `bot${i}`）；动态或按位置区分的列表宜用业务标识（如 levels-tsx 地砖用坐标 `${x},${z}`）。

### 4.4 stage

`<stage>` 设置背景、太阳和相机，一共有三个属性（多写的属性会被忽略；不需要 `key`，不参与 4.3 的 key 路径；一棵场景树里只能有一个 `<stage>`，写两个会报错）：

```tsx
<stage background="#1e2230" sun={{ rot: [50, -30, 0], intensity: 1.1 }} camera={{ at: [0, 12, -10], look: [0, 0, 0] }} />
```

| 属性 | 写法与默认值 | 不写时的表现 |
| --- | --- | --- |
| `background` | 颜色字符串，如 `'#1e2230'` | **保持原样**，不会变回默认 |
| `sun` | 欧拉角 `[x, y, z]`（默认强度 1、白色）；或对象 `{ rot, intensity, color }`（默认 `rot: [50, -30, 0]`、`intensity: 1`、`color: '#ffffff'`）；写 `false`/`null` 表示不要太阳 | **没有太阳**（quiz-tsx 写 `sun={false}` 效果和不写一样，仅为表意清晰） |
| `camera` | `{ at, look }`，`at` 是位置、`look` 是朝向点，可只写其一 | **保持原样** |

**应用时机、切状态复位与动态相机**：这三项在**值变化、生效的 `<stage>` 来源挂载切换，或发生非暂停流程状态切换时**应用一次，不是每帧强制设置。因此：
- 局内运行中，`<stage camera>` 只负责初始机位，不会把 `cameraFollow`、`cameraFps` 等积木每帧移动过的相机拽回去；
- 从关卡（其 `<stage>` 未写 `camera`）切回标题，或重进同一状态时，框架会检测到流程切换或 `<stage>` 来源切换，**自动把标题/新状态的 `<stage camera>` 与 `background` 重新摆回初始位**，无需手动兜底。
- saltline 的写实天空、雾和后处理不走 `<stage>`，而是用 realistic 套件的 `atmosphere` 积木。

**多层 `<stage>` 的生效规则**：游戏级场景和状态场景都可能写 `<stage>`，优先取当前状态链上最深的状态场景里的 `<stage>`，未填写的字段（如关卡 `<stage>` 只改了 `background` 和 `sun`、没写 `camera`）在切回外层或游戏级 `<stage>` 时会自动按目标 `<stage>` 复位（暂停状态没有场景，不影响选择）。

- levels-tsx 和 lobby-tsx 在游戏级放一个底子 `<stage>` 给标题/结束画面用，进入关卡/对局后由状态场景的 `<stage>` 接管；levels-tsx 关卡里的 `<stage>` 没写 `camera`，相机留在原位再由 `cameraFollow` 带动，回到标题时又自动复位到游戏级 `<stage>` 的机位。

**源码实现链路**（表现层每帧在 [view.ts](../js/runtime/src/world/view.ts) 调用 `_applyStage`，结合 JSON 字符串、`stageId` 与 `flowSerial` 判断是否需要应用）：

| 环节 | 位置 | 做了什么 |
| --- | --- | --- |
| 属性类型 | [types.ts `StageProps`](../js/runtime/src/world/types.ts) | TSX 属性定义与编辑器提示 |
| 求值 | [tree.ts `stage()`](../js/runtime/src/world/tree.ts) | 场景树求值时提取属性，校验单棵树至多一个 |
| 登记与选择 | [world.ts `_applyMount`](../js/runtime/src/world/world.ts)、[`get stageId` / `get stage`](../js/runtime/src/world/world.ts) | 每个挂载各记一份；取生效项时先找最深状态，再退回游戏级，并暴露来源挂载 `stageId` 与状态切换序号 `flowSerial` |
| 应用到画面 | [view.ts `_applyStage`](../js/runtime/src/world/view.ts)、[`normalizeSun`](../js/runtime/src/world/view.ts) | 值变化、来源挂载变化或非暂停状态切换时更新背景、重建太阳、复位相机；太阳默认值见 `normalizeSun` |

### 4.5 读数据文件与覆盖层

**数据文件**：`s.data.load(path)` 读取 `data/` 下的 JSON，支持泛型 `data.load<LevelData>('level.json')`；保存修改后会清空缓存并触发热重载。
- **默认冻结缓存（零开销直读）**：`data.load(path)` 默认把解析结果递归 `Object.freeze` 后缓存在数据服务中，多次调用（包括在每帧执行的 `ui.data.load` 里直接调）都直接返回同一份只读对象，不会重复解析 JSON，也防止无意原地修改污染后续读取。
- **需要原地修改副本时**：传 `data.load(path, { mutable: true })`，每次返回一份全新的深拷贝可变对象。

**覆盖层（`data/overrides.json`）**：**设计用意**在于弥补 TSX 场景不是纯 JSON、运行期调参工具不能直接回写代码的局限——挂载场景求值完成后，框架按此文件给指定实体打补丁，开发者在运行中挪位置、改颜色时无需改源码。格式为 `挂载 id → key 路径 → 补丁`（挂载 id 见 1.2，key 路径见 4.3）：

```json
{ "game": { "coin:3": { "at": [2, 0.5, 1], "shape": { "color": "#ff0000" } } } }
```

- `at`、`rot`、`scale`、`name`、`tags`：整体替换。
- 积木字段：按字段合并，只改写到的字段；写 `true` 加积木（默认值），写 `false`/`null` 移除积木。
- 路径匹配不到任何实体时会告警（通常是改了 `key` 后忘了同步覆盖层）。
- 日常不必手写，直接用命令行调运行中的世界：

```bash
pot world set <key路径> <补丁JSON> [--mount game] [--save]
```

不带 `--save` 仅改内存（刷新失效）；带 `--save` 才会写入 `data/overrides.json`。

---

## 5. 规则与事件

### 5.1 rule 的写法

```tsx
<rule on="touch" a={Player} b={Coin} do={(w, p, c) => {
  w.destroy(c)
  w.vars.score++
  w.vars.best = Math.max(w.vars.best, w.vars.score)
  if (w.count('coin') === 0) w.emit('allCoins')
}} />
```

`on` 是事件名，`do` 是回调。`<rule>` 跟着场景挂载走：所在场景层挂上时生效，层被删除时一并移除。同一个事件可写多条规则，互不影响、都会执行。

**`<rule>` 的全部属性**：

| 属性 | 必填 | 说明 |
| --- | --- | --- |
| `on` | 是 | 事件名：`touch`、`death`、`every`、`after` 为框架内置（5.2），其余为自定义事件（须为合法标识符） |
| `do` | 是 | 处理函数，首参总是 `w`，其余参数见下表 |
| `a` | 否 | 过滤器（`tags` 名、预制件名或预制件本身，见 5.3）。仅对 `touch`、`death` 生效 |
| `b` | 否 | 过滤器（写法同 `a`）。仅对 `touch` 生效 |
| `seconds` | `every` / `after` 必填 | 间隔或延迟秒数，正数。仅对 `every`、`after` 生效 |
| `key` | 否 | 仅影响 key 路径（4.3）；规则不对应实体，`map` 出的规则省略 `key` 也不会告警 |

> 属性写在不生效的事件上（例如给自定义事件写 `a`）不会报错，框架直接忽略。

**`do` 回调的参数**：

| 事件 | 回调签名 | 示例 |
| --- | --- | --- |
| `touch` | `(w, a侧实体, b侧实体)` | `do={(w, p, c) => w.destroy(c)}` |
| `death` | `(w, 死掉的实体)` | |
| `every` | `(w)` | `do={(w) => { w.vars.lvlTime += 0.1 }}` |
| `after` | `(w)` | `do={(w) => w.emit('go')}` |
| 自定义事件 | `(w, 载荷)`（来自 `w.emit`、`controls.emit` 或按钮 `payload`） | `do={(w, p: { map: string }) => { w.vars.map = p.map }}` |

**什么时候写成 `<rule>`，什么时候写成积木 `step`？**

| 对比项 | 积木 `step` | 规则 `<rule>` |
| --- | --- | --- |
| 设计用意 | 描述**单个实体自身**的持续能力，可挂到任意实体复用 | 描述**跨实体交互**或**场景/关卡级**的事件响应 |
| 生命周期 | 跟着挂了它的实体走 | 跟着所在的场景挂载（`scene` 层）走 |
| 例子 | `hello-tsx` 里玩家按 WASD 走（`moveTopdown`）、金币自转（`spin`）；`levels-tsx` 的坦克转向（`tank`） | `hello-tsx` 里"玩家碰到金币 → 销毁金币 + 加分 + 全吃光结束"；`lobby-tsx` 里收到按钮 `pick` 事件切换地图 |

### 5.2 四个内置事件

框架自带四个内置事件，其余事件名均为自定义事件（须为合法标识符）：

- **`touch`（开始重叠）**：两个实体都挂了 `trigger` 积木并首次重叠时发一次。形状取 `trigger` 的 `radius`（球）或 `box`（半尺寸盒）乘以实体缩放；有 `body` 积木时改用 `body` 的形状。持续重叠不重复发，分开后再碰才会重发。参数为 `(w, a, b)`。
- **`death`（真正销毁）**：实体调用 `w.destroy` 后，在本步末尾真正删除时发出，可用 `a` 过滤。参数为 `(w, e)`。
  - 会触发：`w.destroy(e)`、`lifetime` 到期（内部同样调用 `w.destroy`）。
  - **不会触发**：场景重求值后消失、切状态被清理、所在挂载被删掉——这些都是直接移除。
- **`every`（周期定时触发）**：必填 `seconds`。框架换算成步数 `n = max(1, round(seconds / dt))`，按**所在挂载进入后的相对步数**（`mount.tick`，挂载后每走一步加 1，暂停时不增加）每满 `n` 步触发一次——重进状态或新挂子状态都严格从第 `n` 步起算，不会因全局 `w.tick` 相位碰巧整除而提前半拍触发。参数为 `(w)`。
- **`after`（单次延时触发）**：必填 `seconds`。同样按所在挂载的相对步数计时，满 `n = max(1, round(seconds / dt))` 步时**精确触发一次**（重进该状态重新挂载后会再次计时触发）。适合开场展示、结算延迟等一次性倒计时，无需额外声明倒计时变量。参数为 `(w)`。

```tsx
// lobby-tsx：热身每秒倒数一次，减到 0 开赛
<rule on="every" seconds={1} do={(w) => { if (--w.vars.count <= 0) w.emit('go') }} />

// levels-tsx：关卡 intro 展示满 1 秒后直接发 go 进入 play，无需额外变量
<rule on="after" seconds={1} do={(w) => w.emit('go')} />
```

### 5.3 a 和 b 是过滤器，不是类型校验

`a`、`b` 用来筛选实体，可写字符串或预制件句柄。满足以下任一条件即匹配：
- 实体的 `tags` 里包含该名字；
- 实体由该预制件生成，或其预制件通过 `is` 继承链继承了该预制件。

在 hello-tsx 中，`a={Player} b={Coin}` 表示"只有玩家碰到金币才执行"，写成 `a="player" b="coin"` 效果基本一致。使用预制件的两个额外好处：
1. **自动对齐参数顺序**：`touch` 检测到的两个实体顺序不定，框架会自动调换，保证 `do(w, p, c)` 里第一个参数匹配 `a`、第二个匹配 `b`。
2. **TypeScript 类型推导**：写预制件句柄时，TS 能自动推出 `c` 上属于 `Coin` 的积木字段类型。

### 5.4 自定义事件从哪里来

| 来源 | 写法 | 处理时机与说明 |
| --- | --- | --- |
| 按键边沿直转 | `controls: { emit: { pause: 'pause' } }` | 动作刚按下那一步自动发出同名/映射事件（**暂停状态也生效**，且由输入边沿确定性复现，不重复写录像） |
| 模拟代码 | `w.emit(name, payload?)` | 积木 `step`、规则、`enter` 里调用，进入**本步**事件队列 |
| 界面按钮 | `<button emit="start" payload={...}>` | 点击后在**下一步**分发 |
| 界面代码 | `ui.emit(name, payload?)` | 同上（quiz-tsx 回车提交、saltline 菜单均用它） |
| 表现层 | `w.emitUI(name, payload?)` | 同上（fps 套件用它把射线命中结果送回模拟） |
| 套件 | 套件积木里 `w.emit` | 如 fps 的 `gunFired`/`gunHit`，mech 的 `mechAlert`/`mechHurt` |

> **为什么界面/表现层事件要等到"下一步"才处理？**
> 渲染帧和模拟步是异步的，点击按钮发生在渲染帧里。如果当场修改 `w.vars` 或切状态，这一笔修改不会进入指令流，录像回放或联机就会对不上。延迟到下一步第 1 步作为输入采样后，按钮点击和键盘按下就完全平等地被录进指令流：
>
> ```text
> [渲染帧 N] 玩家点 <button emit="start" payload={{ map: 'dust' }}>
>     └─ 序列化 payload，排进“下步指令”队列（此时模拟世界不变）
>             ▼
> [模拟步 K] 第 1 步：采样本步按键 + 收下界面事件 start
>             ▼
> [模拟步 K] 第 6 步：分发 start ──▶ 跑 <rule> ──▶ 跑 w.on ──▶ 命中 flow.on，登记切到 match
>             ▼
> [模拟步 K] 第 8 步：真正执行状态切换、重跑 scene(s) 摆出 dust 地图
> ```
>
> 也正因为要写进指令和录像，界面发出的载荷必须能被 JSON 序列化。

**事件分发顺序**：

```text
分发事件 ──▶ 1. 所有匹配的 <rule> ──▶ 2. w.on 处理器（含套件声明的 on）──▶ 3. flow 的 on 状态切换
```

- `touch` 和 `death` 不参与第 3 步的流程切换。
- 自定义事件可以同时被规则处理并触发状态切换（例如 levels-tsx 的 `goal`：先被 `touch` 规则累计成绩并 `w.emit('goal')`，再由 `play` 的 `on` 映射到 `clear`）。

**`<rule>` 与 `w.on` 的区别**：

`w.on(event, filter?, fn)` 是规则的代码版，返回取消函数；对 `touch`/`death` 可传一个过滤器（写法同 `a`），`touch` 回调收到 `(w, 匹配过滤器的实体, 另一个实体)`。

| 对比项 | `<rule>` | `w.on` |
| --- | --- | --- |
| 生命周期 | 跟着所在场景挂载，挂载删除即失效 | 跟着注册它的代码单元（插件文件），热重载/卸载时自动移除，也可手动调用取消函数 |
| 适用位置 | 场景 JSX 树中（示例游戏均用它） | 插件加载时（`load` 或低层插件 `apply`）注册一次；**不要**在 `step` 或规则里反复调用。套件的 `on` 由框架用它代为注册 |

saltline 用泛型包装了 `w.emit`，让载荷写错时编译期就报错，并把接事件的规则集中写在 `Director` 组件里：

```ts
export function slEmit<K extends keyof SlEvents>(w: World, name: K, payload: SlEvents[K]) {
  w.emit(name, payload)
}
```

```tsx
<rule on="mechAlert" do={alert} />
<rule on="gunFired" do={fired} />
<rule on="mechHurt" do={hurt} />
<rule on="slKill" do={kill} />
<rule on="slRadio" do={(w: World, text: string) => { /* 写进 w.vars.slHud */ }} />
<rule on="slSet" do={applySettings} />
```

### 5.5 按键转事件：优先用 `controls.emit`

把"按下某个动作键（如 Esc 暂停、R 重开）"直接转成流程或规则事件时，**首选在 `controls.emit` 里声明**，无需专门写 `pauseKey` 积木或每步轮询的 `<rule on="every" seconds={1/60}>`：

```tsx
// 游戏级或状态级声明：按下 pause 动作发 'pause' 事件，暂停态里按同一键改发 'resume'
controls: { actions: { pause: 'escape', retry: 'r' }, emit: { pause: 'pause', retry: 'retry' } },
// 暂停状态里覆盖 emit，按 Esc 即可直接恢复！
paused: { pause: true, controls: { emit: { pause: 'resume' } }, on: { resume: '^', quit: 'title' } },
```

`hello-tsx`、`levels-tsx` 和 `lobby-tsx` 都用这种方式处理暂停与重开（详见 10.1）。只有在按键需要携带动态计算的条件或载荷时，才需要在积木 `step` 或规则里手写 `if (w.cmd().pressed('...'))`。

### 5.6 事件处理的轮数上限

事件处理中可能再发新事件，销毁实体也会产生 `death`，这些都会在本步继续处理。为防死循环，框架最多连续处理 **8 轮**，超出后丢弃剩余事件并打印错误日志。

### 5.7 实现在哪

`<rule>` 求值后只是一条记录，由 `world.ts` 在合适阶段调用（可按函数名搜索）：

| 环节 | 位置 | 做了什么 |
| --- | --- | --- |
| 属性类型 | [types.ts `RuleProps`](../js/runtime/src/world/types.ts) | TSX 属性定义 |
| 求值与校验 | [tree.ts `rule()`](../js/runtime/src/world/tree.ts) | 校验事件名、`do`、`every`/`after` 的 `seconds`；将预制件过滤器转为预制件名生成 `RuleSpec`（四个内置事件名见 `BUILTIN_EVENTS`） |
| 登记 | [world.ts `_applyMount`](../js/runtime/src/world/world.ts) | 按挂载存入 `_rules`，随挂载一并删除 |
| `touch` 来源 | [world.ts `_detect`](../js/runtime/src/world/world.ts) | 收集带 `trigger` 的实体，找出新重叠配对生成 `touch` |
| `every` / `after` 执行 | [world.ts `_step`](../js/runtime/src/world/world.ts) | 在一步的第 5 阶段先将各挂载 `mount.tick` 加 1，再按相对步数执行到点的 `every` 与恰好等于目标步数的 `after`（不进事件队列） |
| 分发 | [world.ts `_dispatch`](../js/runtime/src/world/world.ts) | `touch` 按 `a`/`b` 过滤并对齐参数顺序；`death` 按 `a` 过滤；自定义事件依次跑 `<rule>`、`w.on`、`flow` |
| 过滤器匹配 | [world.ts `matches`](../js/runtime/src/world/world.ts) | 按 `tags` 和预制件 `is` 继承链匹配（5.3 节规则） |
| `death` 与 8 轮上限 | [world.ts `_drain`](../js/runtime/src/world/world.ts) | 处理事件队列与延迟销毁，删除实体时补发 `death`，超 8 轮丢弃 |

---

## 6. 一步之内发生了什么

模拟每一步按固定 8 步顺序执行；处于**暂停状态**时只执行标有 `[暂停也跑]` 的步骤，`tick` 不增加：

```text
1. 采样指令、controls.emit 按键边沿与界面事件 [暂停也跑]
        │  （界面有焦点控件时跳过键盘与轴；mute 动作/轴置空）
        ▼
2. 保存各实体 pos/rot 到 w.prev（供表现层插值）
        ▼
3. 按 order 从小到大执行各积木 step
        │  （本步新 spawn 的实体，下一步才开始跑 step）
        ▼
4. 触发检测 ──▶ 产生 touch
        ▼
5. 各挂载 mount.tick++，执行到点的 every / after 规则
        ▼
6. 处理事件队列 [暂停也跑]   ◀──┐
        │  顺序：界面事件 → controls.emit → touch → 本步 w.emit
        ▼                       │ 交替直到队列清空
7. 执行延迟销毁 [暂停也跑]   ───┘（最多 8 轮）
        │  真正删除实体并产生 death
        ▼
8. tick++（暂停不增），应用 w.goto / 事件请求的流程切换 [切换在暂停也跑]
```

**延迟销毁的细节**：`w.destroy(c)` 只是打标记，实体要到第 7 步才真正删除，因此本步剩余代码仍可读到它的字段；但 `w.query` 和 `w.count` 会立刻跳过已标记销毁的实体。hello-tsx 在 `touch` 规则里先 `w.destroy(c)` 再判断 `w.count('coin') === 0`，之所以准确就是这个原因。

### 模拟循环与表现循环如何交织

上面 8 步是一次**固定模拟步**（`fixed-update`，每 `1/60` 秒推进一次），而画面刷新和界面绘制跑在**渲染帧**（`update`，频率取决于屏幕刷新率）。两条轨道交织时的关系如下：

```text
时间轴 ───▶   0ms           8ms           16.7ms        25ms          33.3ms
模拟(60Hz) :  [步 K]                      [步 K+1]                    [步 K+2]
120Hz 渲染 :  [帧1: α=0]    [帧2: α=0.5]  [帧3: α=0]    [帧4: α=0.5]  [帧5: α=0]
                               ▲
                               └─ 本帧没走模拟步，view.update 用 w.prev + fixedAlpha(0.5) 插值画中间位置

30Hz 卡顿  :  [步 K][步 K+1] ──▶ [帧1]    (一帧内连续补跑 2 步模拟，再统一画 1 帧，移动距离不缩水)
```

在每个渲染帧里，表现层依次做四件事（见 [view.ts `frame()`](../js/runtime/src/world/view.ts)）：
1. 检查 `<stage>` 是否有变化或发生状态/来源切换（需要时更新背景/太阳/相机）；
2. 对比当前实体表：新出现的实体调 `view.enter`，消失的实体调 `view.exit`；
3. 按 `order` 调所有积木的 `view.update`，再同步实体的位置/旋转到宿主场景；
4. 求值并绘制 `ui(w, ui)`。

> **一个实用细节：`init` 与 `view.enter` 的时间差**
> 在模拟步里调用 `w.spawn('gull', ...)` 时，积木的 `init` 会**立刻同步执行完毕**，`w.spawn` 返回时数据已经就绪；但表现层的 `view.enter`（创建 3D 模型、播入场音）不会在 `w.spawn` 里立刻跑，而是等到**下一次渲染帧**的 `view.frame()` 才调用。冷启动加载期的静态场景实体是特例，框架会用 `warm()` 提前把 `view.enter` 跑完并显示进度条（见第 2 章启动时序）。

---

## 7. 积木（defineBlock）

### 7.1 基本结构

```ts
const tank = defineBlock({
  name: 'tank',
  about: '坦克式操控：动作 left/right 转向，fwd/back 沿朝向前后移动',
  props: { speed: 4, turn: 120 },
  step(me, e, w) {
    const c = w.cmd(e)
    const turn = (c.down('right') ? 1 : 0) - (c.down('left') ? 1 : 0)
    const move = (c.down('fwd') ? 1 : 0) - (c.down('back') ? 1 : 0)
    if (turn) e.rot[1] = (e.rot[1] + turn * me.turn * w.dt + 360) % 360
    if (!move) return
    const a = e.rot[1] * Math.PI / 180
    e.pos[0] += Math.sin(a) * move * me.speed * w.dt
    e.pos[2] += Math.cos(a) * move * me.speed * w.dt
  },
})
```

| 字段 | 说明 |
| --- | --- |
| `name` | 积木名，即写在标签上的属性名。须为小写字母开头的驼峰（如 `moveTank`，预制件名同理）；与系统积木同名时，游戏登记的会覆盖系统的 |
| `about` | 一句话说明，显示在检查器和报错中 |
| `props` | 可配置的字段与默认值，实例上可覆盖这些字段 |
| `state` | 运行时状态的初始值，不能在标签上配置，由积木自行维护 |
| `order` | 执行顺序，默认 `0`，越小越先；`init` 和 `step` 都按此排序 |
| `init(me, e, w)` | 实体创建后调用一次（`w.spawn` 返回前立即执行；场景挂载时等**同批全部实体入表/更新完毕后**统一执行，因此 `init` 内 `w.query` / `w.raycast` 不受 JSX 书写先后顺序影响） |
| `step(me, e, w)` | 每步调用一次 |
| `view` | 表现层钩子（见 7.3） |
| `native` | 原生实现（性能敏感的积木用，示例未用到） |

`step` 的三个参数：`me` 是本积木在该实体上的数据（`props` 与 `state` 合并），`e` 是实体本身，`w` 是世界。**直接内联写 `props` 与 `state` 字面量即可自动推导出 `me` 的完整类型，无需手写泛型参数**；读取同实体其他积木的数据走 `e.b`，例如 saltline 的 `slControl` 通过 `e.b.moveFps.active` 开关移动积木：

```ts
const slControl = defineBlock({
  name: 'slControl',
  order: -1,
  props: CONTROL_PROPS,
  step(me, e, w) {
    const ph = phaseOf(w), m = e.b.moveFps, c = e.b.cameraFps, h = e.b.health, g = e.b.gunFps
    w.vars.mechFrozen = ph === 'title'
    w.vars.mechHostile = ph === 'playing'
    m.active = (ph === 'playing' || ph === 'intro') && h.hp > 0
    // …
  },
})
```

**用 `order` 安排积木协作顺序**（以 saltline 为例）：

| `order` | 积木 | 意图 |
| --- | --- | --- |
| `-1` | `slControl` | 在移动、开枪之前先按阶段开关各积木的 `active` |
| `0`（默认） | `moveFps`、`gunFps`、敌人 AI 等 | 核心玩法逻辑 |
| `1` | `slRescue`（落水救援） | 排在移动之后，读取本步移动后的最新位置 |
| `10` | `slDirector`（导演） | 排在全部战斗积木之后，读取本步结算完的血量与位置 |

### 7.2 积木的状态与 init

`state` 适合存放跟随实体、但不对外配置的运行时数据，例如导演用它缓存玩家实体 id：

```ts
export const slDirector = defineBlock({
  name: 'slDirector',
  order: 10,
  props: PROPS,
  state: { pid: -1, bid: -1 },
  init(me, _e, w) { /* 开局布置 */ },
  step(me, e, w) { /* 子阶段、中继、波次、撤离 */ },
  // view: { … }
})
```

- 直接把 `props` 和 `state` 写成对象或常量即可零泛型自动推导 `me` 类型；仅当字段含有可空联合类型（如 `number[] | null`）需要显式放宽初值 `null` 的类型时，才需写 `defineBlock<PropsType, StateType>(...)`。
- **同批挂载两阶段 `init`**：场景首次挂载、切状态或热重载 diff 时，框架先把本批所有新增实体的创建、已有实体的属性更新与旧实体的移除全部落入世界实体表和碰撞表，最后再统一调用本批新增积木的 `init`。因此无论 `<Director>` 在 JSX 里写在 `<Player>` 和 `<Level>` 前面还是后面，`init` 里调 `w.query('player')` 或 `w.raycast` 都能完整看到同批所有实体。
- saltline 的导演没标 `keep`，每次进入 `title` 或 `play` 都会重建，`init` 自然承担"开局布置"；子状态之间切换时不重建，`init` 不会重跑。

**`props` vs `state` 怎么分工？**

| 对比项 | `props`（出厂配置） | `state`（运行时记忆） |
| --- | --- | --- |
| 能否在 JSX 标签上配置 | **能**（例如 `<Player tank={{ speed: 6 }} />`） | **不能**，写进标签会报错 |
| 谁来改它 | 外部通过预制件、标签属性、覆盖层配置；运行中一般不变 | 积木自己在 `init` / `step` 里读写维护 |
| 存档与热重载 | 进世界数据；热重载改了标签属性会按新值更新并重建 `view` | 进世界数据；存档、录像与热重载均保留 |
| 例子 | `tank` 的 `speed: 4, turn: 120`；`health` 的 `max: 100` | `slDirector` 缓存的 `pid`/`bid`；角色移动器的速度向量 `vel` |

> **不要把模拟状态放进闭包或模块变量**：放在积木 `state` 里的数据随世界一起存档、录像和热重载，闭包里的状态会破坏确定性与回放。

### 7.3 表现层：view

`step` 跑在模拟层，要求确定性，不能碰渲染与声音；画面与音频逻辑写在 `view` 里：

| 钩子 | 时机 |
| --- | --- |
| `enter(me, e, ctx, w)` | 实体出现在画面上时调用；可返回一个或一组表现对象（模型、灯光等），不需要可不返回 |
| `update(me, e, objs, ctx, w)` | 每个渲染帧调用；`objs` 是 `enter` 的返回值（统一成数组） |
| `exit(me, e, objs, ctx, w)` | 实体消失时清理；框架会自动把 `objs` 从场景中移走 |
| `cost` | 启动预热权重，用于计算加载进度条 |

`ctx` 是低层上下文（第 13 章），可用 `ctx.scene`、`ctx.audio`、`ctx.clock` 等。saltline 的配乐积木 `slAudio` 只有 `view`，没有 `step`，用 `w.local` 保存每个实体的音频句柄表：

```ts
export const slAudio = defineBlock({
  name: 'slAudio',
  props: {},
  view: {
    enter(_me, e, ctx, w) {
      registerSfx(ctx as any)
      w.local('sl.audioMix', () => new Map<number, Mix>()).set(e.id, {
        drone: ctx.audio.loop(sfx('drone'), { volume: 0.25 }),
        tension: ctx.audio.loop(sfx('tension'), { volume: 0 }),
        // …
      })
    },
    update(_me, e, _objs, ctx, w) {
      // 按阶段调两条循环音的音量；设置里的总音量变了就 ctx.audio.volume(vol)；
      // 无线电、命中计数变了就 ctx.audio.play(sfx('hit'), { volume: 0.5, pitch: 1.25 })
    },
    exit(_me, e, _objs, _ctx, w) {
      const all = w.local<Map<number, Mix>>('sl.audioMix')
      if (all?.get(e.id)) stop(all.get(e.id)!)
    },
  },
})
```

`ctx.audio.loop` 返回一个句柄，支持 `set({ volume })` 调音量、`stop()` 停止。

**表现层的跨帧缓存（`w.local`）**：表现层自身的状态（如标题巡游时间、渐黑程度、音频句柄）不该进存档和世界哈希，但又需要在积木 `view` 与 `ui(w)` 之间跨帧共享。直接用 `w.local(key, init?)` 即可（内部存储在当前世界实例上，自动绕过不同上下文 `w` 服务代理不一致的坑）：

```ts
const LOOK_KEY = 'sl.directorLook'
const look = (w: World): Look =>
  w.local(LOOK_KEY, () => ({ orbitT: 0, fade: 0, /* … */ }))

export const directorFade = (w: World) => w.local<Look>(LOOK_KEY)?.fade ?? 0
```

导演在 `view.update` 里更新 `look(w).fade`，HUD 直接通过 `directorFade(w)` 读取绘制；无需手写 `new WeakMap()` 也不用操心 `w` 代理身份差异。

**插值与数据回传**：
- 表现层平滑插值可使用 `w.prev`（上一步位置/朝向）和 `ctx.clock.fixedAlpha`（当前渲染帧在两步之间的比例），如 topdown 套件的 `cameraFollow`。
- 模拟不能改表现，表现也不该直接改模拟；表现层结果要送回模拟时，用 `w.emitUI` 发事件（见 5.4）。

### 7.4 让 TSX 认识你的积木（自动生成）

自写积木在 `defineGame.blocks` 登记后，**在 `pot-dev init` 创建的标准项目里，运行 `pot-dev check` 或在 Dev Server 热重载保存时，工具会自动在 `.pot/types.d.ts` 中为你生成全套类型声明**：
- `GameBlockProps`：JSX 标签上的积木属性补全与类型检查；
- `GameBlockData`：`e.b.xxx` 上的积木字段类型（含 `props` 与 `state`）；
- `GameVars`：`w.vars` 上的游戏变量与状态变量类型。

日常开发无需手写 `declare module '@pot/core'`；仅在编写独立发布的自定义套件，或仓库内未把 `.pot/types.d.ts` 纳入 `tsconfig.json`（如 `saltline` 在 `src/parts/*.tsx` 末尾保留了轻量 `GameBlockProps` 声明以便裸克隆直接跑 `tsc`）时，才需要手动扩展接口。

### 7.5 系统积木

无需引入任何套件即可使用的内置积木：

| 积木 | 主要字段（默认值） | 作用 |
| --- | --- | --- |
| `shape` | `kind`（`'cube'`）、`color`（`'#ffffff'`）、`scale`（`1` 或 `[x, y, z]`） | 绘制基本几何体或 `mesh:模型名` |
| `spin` | `speed`（`90`，度/秒） | 绕 y 轴旋转 |
| `trigger` | `radius`（`0.5`）、`box`（`null`，半尺寸 `[x, y, z]`） | 参与 `touch` 重叠检测 |
| `lifetime` | `seconds`（`2`） | 到时间自动 `w.destroy` |
| `projectile` | `speed`（`10`）、`dir`（`[0, 0, 1]`，自动归一化） | 沿指定方向飞行 |
| `light` | `color`（`'#ffffff'`）、`intensity`（`1`）、`range`（`10`） | 点光源 |
| `body` | `shape`（`'box'`）、`size`（`[1, 1, 1]` 全长）、`radius`（`0.5`）、`height`（`2` 胶囊总高）、`center`（`[0, 0, 0]`）、`layer`（`'default'`）、`solid`（`true`） | 碰撞体，供 `w.move`、`w.raycast`、`w.overlap` 使用 |

常用细节补充：
- **`shape.kind`**：可选 `cube`、`sphere`、`plane`、`cylinder`、`capsule`、`quad`，或 `mesh:模型名`。`shape.scale` 只缩放渲染外观（如 lobby-tsx 旗杆 `shape: { kind: 'cylinder', scale: [0.3, 1.5, 0.3] }`），而实体自身的 `scale` 还会影响 `trigger` 和 `body` 尺寸。
- **`body`**：`shape` 可选 `box`、`sphere`、`capsule`；形状始终**轴对齐**（不随实体旋转），但会乘上实体 `scale`；`center` 是相对实体的偏移。`solid: false` 不阻挡 `w.move`，但射线、重叠检测与 `touch` 仍会计入，适合做感应区。
- **`trigger` 示例**：hello-tsx 玩家设 `trigger: { radius: 0 }`（半径 0 的球），与半径 `0.8` 的金币距离小于 `0.8` 即触发 `touch`；levels-tsx 危险地砖设 `trigger: { box: [0.5, 10, 0.5] }`（很高的盒子），玩家站上必触发。

**`trigger` vs `body` 怎么选？**

| 对比项 | `trigger`（触发感应） | `body`（碰撞体） |
| --- | --- | --- |
| 设计用意 | 轻量判断是否"碰到了"，驱动 `<rule on="touch">` | 物理阻挡（撞墙、踩台阶）与空间查询（射线、范围检测） |
| 是否阻挡 `w.move` 移动 | **不阻挡**（玩家直接穿过去） | `solid: true` 时**阻挡**；`solid: false` 时不阻挡 |
| 能否被 `w.raycast` / `w.overlap` 命中 | 不能 | **能** |
| 两者同时挂在同一实体上时 | `touch` 检测改用 `body` 的形状，无需重复配尺寸 | 正常参与移动阻挡与空间查询 |
| 典型例子 | `hello-tsx` 的金币拾取、`levels-tsx` 踩危险地砖回起点 | `saltline` 港区的集装箱/墙体碰撞盒、`lobby-tsx` 阻挡玩家的墙 |

---

## 8. 预制件（definePrefab）

**设计用意**：积木拆得很细（外观、移动、触发、旋转各是一块），如果每个实体都从 `<entity>` 手动拼一遍会又长又容易漏。预制件把**"某类实体的常用积木组合 + 默认值"**起一个名字，同时让规则过滤、运行时 `w.spawn`、存档和热重载都能通过这个名字识别同类实体。

```ts
const Player = definePrefab('player', {
  tags: ['player'],
  shape: { kind: 'cube', color: '#4fc3f7' },
  moveTopdown: true,
  trigger: { radius: 0 },
})
```

第一个参数是预制件名，第二个参数与实体标签属性一致（`tags` + 若干积木）。

**单实体变体（`is` 继承） vs 多实体组合（函数组件）**

预制件只能描述**单个实体**的积木配方，**不能嵌套子实体或其他预制件**（1.1、4.1）。需要复用时按场景二选一：

- **基于已有预制件做变体 → 用 `is` 继承**：属性按字段深合并，写 `false`/`null` 可去掉父预制件自带的积木；而且 `<rule on="touch" b={Coin}>` 会沿着 `is` 链自动匹配到子类：

```ts
// 继承 Coin：保留 spin 和 tags:['coin']，只把球改大、改红、扩大触发半径
const BigCoin = definePrefab('bigCoin', {
  is: 'coin',
  shape: { scale: 0.9, color: '#ff7043' },
  trigger: { radius: 1.2 },
})
```

- **把多个实体（或实体 + 规则）打包成一组 → 用函数组件**：例如 `saltline` 的 `<Director>` 返回"导演实体 + 撤离点实体 + 9 条规则"，`<Harbor>` 返回整座港区几百个实体（见 4.2）。

**预制件的三种用法**：
1. **作 JSX 标签**：`<Player at={...} />`。
2. **作规则过滤器**：`<rule a={Player}>`（注意 `w.query`、`w.count` 只收字符串，写 `tags` 名或预制件名）。
3. **运行时动态生成**：`w.spawn(Player, { at })` 或 `w.spawn('player', { at })`。

**登记规则**：场景里直接用过的预制件会自动登记；`w.spawn` 传预制件句柄时也会自动补登记。只有"仅用字符串名 `w.spawn` 且从未在场景出现过"的预制件，才需要写进 `defineGame.prefabs`（或来自套件）。

例如 saltline 生成 mech 套件的 `'gull'` / `'hound'` 敌人，`w.spawn` 第二参数写法与实体标签属性完全一致（支持 `at`、`rot`、`scale`、`name`、`tags` 和积木覆盖）：

```ts
return w.spawn(type, { at: [...pos], mechFoe: { pursuit, ...mechFoe }, ...rest })
```

---

## 9. World 速查

积木、规则、`enter`/`exit` 和界面拿到的都是同一套 `World` 接口。

### 属性

| 属性 | 说明 |
| --- | --- |
| `w.dt` | 固定步长（秒），默认 `1/60` |
| `w.tick` | 已走的步数，暂停状态下不增加 |
| `w.time` | `tick * dt` |
| `w.vars` | 游戏变量、套件变量、状态变量 |
| `w.flow` | 当前流程状态（见 3.11） |
| `w.overlayActive` | 是否处于暂停状态 |
| `w.registry` | 积木与预制件登记表，也是表现层缓存键（见 7.3） |
| `w.prev` | 上一步每个实体的 `{ pos, rot }`，插值用 |
| `w.view` | 表现层部件登记（`bindPart`、`partOf`），把射线命中的模型部件映射回实体；套件使用，一般游戏用不到 |

### 方法（按功能分组）

**输入与随机**

| 方法 | 说明 |
| --- | --- |
| `w.cmd(e?)` | 本步指令：`axis(name)` 取轴，`down(action)` 按住，`pressed(action)` 刚按下（参数 `e` 目前不起作用） |
| `w.rand()` / `w.rand(min, max)` | 确定性随机数，保证录像回放一致；模拟代码里**不要用 `Math.random`** |

**实体增删与查询**

| 方法 | 说明 |
| --- | --- |
| `w.spawn(prefab, props?)` | 生成实体，返回实体数据 |
| `w.destroy(e 或 id)` | 标记销毁，本步末尾真正删除 |
| `w.get(id)` | 按 id 取实体 |
| `w.query(filter?)` / `w.count(filter?)` | 按 `tags` 或预制件名查找/计数（每次遍历全部实体，高频查询可像 saltline 的 `findPlayer` 那样缓存 id，先 `w.get` 再兜底 `w.query`） |
| `w.matches(e, filter)` | 判断实体是否匹配过滤器 |

**移动与空间检测**

| 方法 | 说明 |
| --- | --- |
| `w.move(e, mover, options?)` | 按 `body` 做带碰撞的角色移动（详见下文） |
| `w.raycast(from, dir, max?, { layers, ignore, solid })` | 射线检测，命中返回 `{ point, normal, dist, entity }`，未命中返回 `null` |
| `w.overlap(shape, at, options?)` | 区域检测，`shape` 为 `{ kind: 'sphere', radius }` 或 `{ kind: 'box', size }`，返回重叠实体列表 |

**事件、流程与表现本地缓存**

| 方法 | 说明 |
| --- | --- |
| `w.on(event, filter?, fn)` | 注册事件处理器，返回取消函数 |
| `w.emit(name, payload?)` | 发事件，本步处理 |
| `w.emitUI(name, payload?)` | 从界面或表现层发事件，下一步处理 |
| `w.goto(name, params?)` | 切换流程状态（见 3.6；暂停态恢复写 `w.goto('^')`） |
| `w.local<T>(key, init?)` | 读取或惰性初始化当前世界实例上的本地状态（不进存档与世界哈希，供表现层与 UI 跨帧共享，见 7.3） |

### `w.move` 与 `EntityData` 说明

**`w.move(e, mover, options?)`**：
- `mover`：`{ vel: [x, y, z], grounded }`。函数会按 `vel` 和步长移动 `e.pos`，并在撞墙、落地时顺带更新 `vel` 和 `grounded`，因此 `mover` 应跨步保存（通常放在积木 `state` 里）。
- `options`：可选 `radius`、`height`（角色碰撞尺寸）、`stepUp`（可直接迈上的台阶高度）、`dt`、`layers`（仅与指定层的 `body` 碰撞）、`ground: { y, maxX? }`（无限水平地面，写 `maxX` 时仅在 `x <= maxX` 存在）。
- 返回值：`{ grounded, landed, hitWall, hitCeiling }`，其中 `landed` 表示本步刚落地。

**`EntityData` 字段**：
- 常用字段：`id`、`prefab`、`name`、`tags`、`pos`、`rot`、`scale`、`b`（各积木数据，如 `e.b.health.hp`）。`pos` 和 `rot` 可直接修改（例如 levels-tsx 踩中危险地砖时用 `p.pos = [0, 0.5, -5]` 送回起点）。
- 内部字段：`mount`、`path`、`spawn`、`scope`（框架内部使用）。

---

## 10. 按键与触屏（controls）

### 10.1 动作、轴、按键直转事件与屏蔽

**设计用意**：为什么不直接在积木里写 `if (pressed('w'))`？把"物理按键"和"玩法动作"拆成两层有四个好处：
1. **多键等效与改键解耦**：比如 `levels-tsx` 第三关把 `left` 同时绑到 `['a', 'leftarrow']`，积木里只问 `down('left')`，不用关心玩家按的是键盘还是方向键。
2. **无缝兼容手机触屏**：虚拟摇杆和触屏按钮直接映射到同一个 `move` 轴或 `action`（如 `fire`、`interact`），玩法积木一行不用改。
3. **按状态一键屏蔽或改绑**：开场倒计时状态写一句 `mute: true`（或 `mute: ['move', 'fire']`），角色立刻停步且自动收起摇杆/触屏按钮，不用在 `moveTopdown` 积木里写一堆 `if (state === 'intro')`。
4. **统一进指令流**：模拟步第 1 步把动作与轴采样成指令，供录像回放、自动化测试和联机复用。

代码里不直接查物理按键，而是查抽象后的**动作名**和**轴名**；`controls` 负责把物理按键映射到动作和轴，并支持在按下瞬间直接发出事件：

```tsx
controls: { actions: { pause: 'escape' }, emit: { pause: 'pause' } },
```

框架默认映射：

```ts
axes:    { move: 'move', look: 'look' }      // move = WASD / 方向键 / 摇杆；look = 鼠标移动
actions: { jump: ['space'], fire: ['mouse0'] }
```

- 动作可绑单个键名或键名数组（多键等效），例如 levels-tsx 第三关 `left: ['a', 'leftarrow']`。
- **动作名 ≠ 键名**：上例中 `left` 是动作名，`'leftarrow'` 才是键名。代码中用 `w.cmd().down('left')`、`w.cmd().pressed('left')` 查动作，用 `w.cmd().axis('move')` 查轴（返回 `{ x, y }`）。

**常用键名速查**（沿用 Unity KeyCode 名称，不区分大小写，习惯小写；**启动时静态校验物理键名与内置轴名，写错如 `'left'`、`'esc'` 会立刻报错并给出最相近的合法键名提示**）：

| 类别 | 键名写法 |
| --- | --- |
| 字母 | `'a'` … `'z'` |
| 数字 | `'alpha1'` … `'alpha0'`，直接写 `'1'` … `'0'` 也可 |
| 常用功能键 | `'space'`、`'escape'`、`'return'`（回车）、`'tab'`、`'leftshift'`、`'leftcontrol'`、`'f1'` … `'f12'` |
| 方向键 | `'uparrow'`、`'downarrow'`、`'leftarrow'`、`'rightarrow'`（写 `'left'`、`'up'` 启动即报错并提示 `'leftarrow'`、`'uparrow'`） |
| 鼠标键 | `'mouse0'`（左）、`'mouse1'`（右）、`'mouse2'`（中） |

**按键边沿直转事件（`controls.emit`）**：
- 写法：`emit: { 动作名: '事件名' }`（传 `''` 或 `null` 可在子状态/暂停状态取消外层映射）。
- 语义：每步第 1 步采样完动作后，凡是本步刚按下（`pressed` 边沿）且配有 `emit` 的动作，自动发出对应的无载荷事件，紧跟界面事件进入第 6 步分发（`<rule>` → `w.on` → `flow.on`）。
- **暂停状态同样生效**：因此游戏级写 `emit: { pause: 'pause' }`、暂停状态写 `controls: { emit: { pause: 'resume' } }`，按同一个 Esc 键即可丝滑暂停与恢复，而且回放时直接由录下的按键边沿复现，不会重复写入录像事件列表。

**分层合并与屏蔽（`controls.mute`）**：
- 合并优先级：默认值 → 套件 → 游戏级 → 状态链各层 → 暂停状态（后者覆盖同名项）。
- **一键屏蔽（`mute`）**：
  - `mute: true`：清空**此前外层合并下来的全部轴与动作**，并自动隐藏虚拟摇杆与绑了被屏蔽动作的触屏按钮；**同一层**同时写在 `axes` / `actions` 里的键仍会保留（例如 `levels-tsx` 的 `intro` 写 `controls: { mute: true, actions: { retry: 'r' }, emit: { retry: 'retry' } }`，禁掉全部移动和坦克按钮但保留 R 键重开）。
  - `mute: ['move', 'fire']`：只把列出的轴或动作置空，其余照常保留。
  - 若内层子状态需要重新放开外层 `mute` 过的输入，写 `mute: false` 或重新赋动作/轴即可。
- 也可以单独把某条轴设为空字符串 `''`、某个动作设为空数组 `[]`。
- 界面上有控件获得焦点（如正在输入框打字）时，模拟自动停止采样键盘与轴，避免边打字边走路。

**`w.cmd()` / `controls.emit` vs `ui.input` 怎么选？**

| 对比项 | `w.cmd()` / `controls.emit`（模拟层指令） | `ui.input`（界面/表现层底层输入，见 11.6） |
| --- | --- | --- |
| 查询内容 | 抽象后的**动作名 / 轴名**（如 `'pause'`、`'move'`） | **原始物理键名**、鼠标位置、鼠标锁定、窗口焦点 |
| 是否进录像与单测 | **是**（按固定步长采样，保证回放一致） | **否**（直接读当前渲染帧硬件状态） |
| 暂停状态下能否用 | `controls.emit` **能用**；`w.cmd()` 在 `step` 里因模拟冻结不跑 | **能**（适合处理窗口失焦自动暂停、鼠标锁定、面板内 Esc 关闭子页） |
| 适用位置 | `controls` 配置、积木 `step`、`<rule>` | `ui(w, ui)` 界面代码 |

### 10.2 触屏

`controls.touch` 配置手机端虚拟摇杆和按钮：

| 字段 | 说明 |
| --- | --- |
| `show` | `'lock'`（默认，锁鼠标时显示）、`'always'`、`'never'` |
| `stick` | 浮动摇杆 `{ zone, range, sprint }`，`false` 关闭。`zone` 为左侧触控区宽占比（默认 `0.5`），`range` 为推满拖动像素（默认 `58`），`sprint` 为推到底按住的动作 |
| `look` | 空白处拖动转视角灵敏度，默认 `0.1`，`0` 关闭 |
| `buttons` | 按按钮名定义；多层配置按名合并，写 `null` 删除 |

单个按钮的字段：

| 字段 | 说明 |
| --- | --- |
| `action` | 按下时等同于按住该动作的第一个键 |
| `key` | 直接指定键名 |
| `label` | 按钮文字 |
| `at` | 按钮中心坐标 `[x, y]`，负数表示从右边/下边往回量 |
| `size` | 直径或边长，默认 `64` |
| `shape` | `'circle'`（默认）或 `'square'` |
| `textSize` | 字号，默认 `12` |
| `toggle` | 点一下按住、再点松开（fps 套件开镜用它） |
| `look` | 按住按钮拖动时同时转视角 |
| `hidden` | 默认隐藏，由界面代码 `ui.input.touchButton(名字, true)` 控制显隐 |

levels-tsx 第三关是顶视角不锁鼠标，配置 `show: 'always'` 并把摇杆换成四个方向按钮：

```tsx
touch: {
  show: 'always',
  stick: false,
  buttons: {
    left: { action: 'left', label: '左转', at: [60, -80] },
    right: { action: 'right', label: '右转', at: [140, -80] },
    fwd: { action: 'fwd', label: '前进', at: [-80, -150] },
    back: { action: 'back', label: '后退', at: [-80, -70] },
  },
},
```

saltline 在 fps 套件按钮基础上新增了交互（平时隐藏，靠近中继时由菜单打开）和暂停按钮（直接绑 `key: 'escape'`）：

```tsx
controls: {
  actions: { interact: ['e'] },
  touch: {
    buttons: {
      interact: { action: 'interact', label: '交互', at: [-220, -130], size: 68, hidden: true },
      pause: { key: 'escape', label: '暂停', at: [-33, 33], size: 42, shape: 'square' },
    },
  },
},
```

```tsx
input.touchButton('interact', ph === 'playing' && (sl.interact >= 0 || sl.hint >= 0))
```

---

## 11. 界面

### 11.1 ui 函数和 GameUI

`ui(w, ui)` 每帧调用一次，返回一棵界面树。它是**即时模式（Immediate Mode）**的：不用操心创建、持有引用和销毁控件，每帧按当前最新数据描述界面长什么样即可。

**为什么 `ui(w, ui)` 每帧都跑，而 `scene(s)` 只在切状态时跑？** HUD 里的分数、血条、弹药、倒计时几乎帧帧都在变，即时模式让界面天然成为模拟数据的实时投影（不用写"血量变了手动改 `<bar>` 宽度"的同步代码）；而 3D 场景里成百上千个物体在局内结构稳定，只需在切状态时布置一次。

| 对比项 | `scene(s)`（场景树） | `ui(w, ui)`（界面树） |
| --- | --- | --- |
| 执行时机 | 启动、非暂停状态切换、热重载、打补丁 | **每个渲染帧**（暂停时也跑） |
| 能否直接读 `w.vars` / 实体 | 不能（只拿到 `s.state`、`s.params`、`s.data`） | **能**（直接读 `w`，但不要直接改，要改请发事件） |
| 节点结构 | 扁平（实体不能嵌套子实体） | **树形嵌套**（容器 `<panel>`/`<row>`/`<column>` 包裹子控件） |
| 对应阶段 | 搭建初始世界 | 绘制画面叠加层与交互控件 |

第二个参数 `ui` 的字段：

| 字段 | 说明 |
| --- | --- |
| `ui.width`、`ui.height` | 屏幕尺寸 |
| `ui.local` | 界面自己的状态（见 11.5） |
| `ui.emit(name, payload?)` | 发事件，下一步在模拟里分发 |
| `ui.focused` | 当前获得焦点的控件的 key 路径 |
| `ui.draw` | 底层绘制服务，与 `<canvas>` 拿到的是同一个 |
| `ui.input` | 输入服务（见 11.6） |
| `ui.audio` | 声音：`play(clip, { volume, pitch })`、`loop`、`volume` |
| `ui.data` | 读数据文件 |

> **`ui.data.load` 已内置缓存**：`data.load` 默认把解析后的对象冻结并缓存（见 4.5），即使在每帧执行的 `ui` 里直接写 `ui.data.load('maps.json')` 也不会重复解析 JSON。只有当你还需要基于 JSON **预计算派生结构**（如 `saltline` 的 `levelPoints(...)`）时，才需要缓存派生结果：

```ts
// lobby-tsx：直接读内置冻结缓存，零额外代码
const maps = (data: { load(path: string): any }): Record<string, MapDef> => data.load('maps.json')

// saltline hud.tsx：缓存基于 level.json 计算出的派生点位数组
let cached: { tuning: any; points: ReturnType<typeof levelPoints> } | undefined
return (cached ??= {
  tuning: ui.data.load('tuning.json'),
  points: levelPoints(ui.data.load<LevelData>('level.json')),
})
```

界面按状态分层的方式见 3.10。示例中的三种组织风格：
- **单一 `ui` 按状态分支**：hello-tsx、quiz-tsx 只写游戏级 `ui`，内部按 `w.flow.state` 分支。
- **按状态拆分 `ui`**：levels-tsx、lobby-tsx 把各状态界面分别挂在状态定义上。
- **游戏级 `ui` 拆成函数组件**：saltline 只写游戏级 `ui`，交给 `Hud` 和 `Menu` 两个函数组件，各自按 `phaseOf(w)` 决定画什么。

### 11.2 标签

**容器标签**：

| 标签 | 说明 |
| --- | --- |
| `<column>` | 竖向排列 |
| `<row>` | 横向排列 |
| `<panel>` | 带背景的竖向容器，默认 `pad: 12`、`gap: 8`、背景 `#1a1d26e6`、圆角 `8` |
| `<scroll>` | 可滚动的竖向容器，**`h` 必填**，支持滚轮和拖动 |

**内容标签**：

| 标签 | 核心功能属性 | 常用样式与默认值 |
| --- | --- | --- |
| `<text>` | `wrap`（自动换行，需给定宽度）、`align` | `size`（默认 `16`）、`color`、`bold`、`weight`、`spacing`（字距，单位 em）、`shadow` |
| `<button>` | `emit`、`payload`、`onPress`、`onHover`、`disabled` | `size`、`bold`、`weight`、`spacing`、`shadow`、`color`、`hoverColor`、`bg`（默认 `#3a7bd5`）、`hoverBg`（不写时悬停叠一层白）、`border`、`radius`（默认 `6`）、默认 `pad: [8, 16]` |
| `<bar>` | `value`、`max`（默认 `1`） | `color`（默认 `#4caf50`）、`bg`、`radius`，默认 `120×10` |
| `<image>` | `src`、`fit`（`fill` / `contain` / `cover`） | `tint`、`radius` |
| `<input>` | 受控单行输入：`value`、`onChange`、`onSubmit`、`placeholder`、`max` | `size`、`bold`、`color`、`bg`、`radius`，默认宽 `200` |
| `<slider>` | `value`、`min`、`max`、`step`、`onChange`、`disabled` | `color`、`bg`、`knob`，默认 `200×20` |
| `<canvas>` | `draw(d, box)` 自绘（见 11.4） | 通过 `w`、`h` 指定区域 |

`border` 可写颜色字符串，也可写 `{ color, width }`。

### 11.3 布局属性

**通用布局属性**（所有界面标签均可使用）：

| 属性 | 说明 |
| --- | --- |
| `key` | 身份，列表里须写；焦点和滚动位置都按 key 路径记录 |
| `at` | 屏幕定位，**只对最外层节点有效**。可写九宫格名（`center`、`top-left`、`top-right` 等）或像素坐标 `[x, y]` |
| `w`、`h` | 宽高，像素数值或百分比字符串（如 `'100%'`） |
| `grow` | 在父容器里分配剩余空间 |
| `pad` | 内边距：单个数、`[上下, 左右]` 或 `[上, 右, 下, 左]` |
| `hidden` | 隐藏且不占位置 |
| `opacity` | 透明度，会累乘到所有子节点 |

**容器专有属性**：`gap`（子节点间距）；`align`（交叉轴对齐：`start` / `center` / `end` / `stretch`）；`justify`（主轴分布：`start` / `center` / `end` / `between`）。

几个常见布局组合：

```tsx
// quiz-tsx：题号和名字分居两头
<row justify="between">
  <text color="#ffffffaa">第 {i + 1} / {qs.length} 题</text>
  <text color="#ffffffaa">{w.vars.name}</text>
</row>

// quiz-tsx：选项按钮拉满宽度
<column gap={8} align="stretch">
  {q.options.map((o, k) => (
    <button key={k} emit="answer" payload={{ choice: k }} bg="#2d4a7a">
      {'ABCD'[k]}. {o}
    </button>
  ))}
</column>

// saltline：盖满全屏的渐黑层
{fade > 0.001 && <panel at={[0, 0]} w={W} h={H} bg={C.ink} radius={0} pad={0} opacity={fade} />}

// saltline：标题页内容贴底
<column at={[0, 0]} w={W} h={H} justify="end" pad={[0, x, H - bottom, x]} opacity={a}>
```

hello-tsx、levels-tsx、lobby-tsx 都封装了 `Menu` 函数组件（居中面板 + 标题），在界面里直接写 `<Menu title="暂停">...</Menu>`，用法与场景里的函数组件一致。

### 11.4 canvas 与绘制方法

标签拼不出来的元素（准星、罗盘、进度环、渐变）用 `<canvas>` 自绘。`draw` 回调接收绘制服务 `d` 和区域 `b`（`{ x, y, w, h, alpha }`，`alpha` 是累乘后的透明度）：

```tsx
<canvas w={60} h={60} draw={(d: UIService, b: Box) => {
  // …
  d.arc(cx, cy, 24, C.ink, 6, 0, 360, 0.55 * b.alpha)
  if (sl.interact >= 0) d.arc(cx, cy, 24, C.signal, 6, 0, 360 * clamp(sl.progress, 0, 1), b.alpha)
}} />
```

这是 saltline 切断中继时的进度环。可用的绘制方法：

| 方法 | 说明 |
| --- | --- |
| `rect(x, y, w, h, color, { radius, alpha })` | 填充矩形 |
| `border(x, y, w, h, color, thickness, { radius, alpha })` | 描边矩形 |
| `gradient(x, y, w, h, stops, { angle, alpha, radius })` | 线性渐变，`angle` 取 `0`、`90`、`180`、`270` |
| `line(x1, y1, x2, y2, color, width, alpha)` | 线段 |
| `arc(cx, cy, r, color, thickness, start, sweep, alpha)` | 圆弧，0 度朝上，顺时针 |
| `text(s, x, y, { size, color, bold, weight, spacing, shadow, wrap, align, valign, w, h, alpha })` | 文字 |
| `measure(text, size, font?, spacing?)` | 测量文字尺寸，返回 `{ width, height }` |
| `image`、`clip`、`unclip`、`hex` | 图片、裁剪区域、颜色换算 |

saltline 的标题页背景由两层渐变叠加而成：

```tsx
d.gradient(0, 0, W, H, [['rgba(6,8,10,.7)', 0], ['rgba(6,8,10,0)', 0.46]], { angle: 0, alpha: a })
d.gradient(0, 0, W, H, [['rgba(6,8,10,.82)', 0], ['rgba(6,8,10,.5)', 0.38], ['rgba(6,8,10,0)', 0.72]], { angle: 90, alpha: a })
```

fps 套件在 `@pot/kit/fps/hud` 中已提供现成的 `drawCrosshair` 和 `drawCompass`，saltline 的准星和罗盘直接复用它们。

### 11.5 交互、焦点和 ui.local

**全键盘导航**（quiz-tsx 底部提示的"Tab / 方向键选择，Enter 确认"）：
- `Tab` / `Shift+Tab`、上下方向键：在可交互控件间切换焦点（不在输入框时，左右方向键也可切换）。
- 焦点在 `<slider>` 上时：左右方向键按 `step` 调值。
- `Enter` / 空格：激活按钮；`Esc`：清除焦点。

**按钮响应方式**：
- `emit` + `payload`：直接发事件给模拟；
- `onPress`：执行函数（常用于改 `ui.local` 或手动调 `ui.emit`）；
- `onHover`：鼠标悬停时触发（saltline 用它播一声轻响）。

**`ui.local` 与 `w.vars` 怎么选**：

| 维度 | `ui.local` | `w.vars` |
| --- | --- | --- |
| 定位 | 纯界面状态（输入框文字、当前展开的面板） | 影响玩法的状态（分数、选的地图、灵敏度设置） |
| 热重载 | 保留（存于状态服务，焦点与滚动位置也在此，键以 `$` 开头） | 保留 |
| 录像回放 | **不进录像**，不影响模拟 | 进模拟与录像 |
| 修改方式 | 在界面回调里直接赋值 | **不要在界面里直接改**，发事件由模拟规则修改 |

quiz-tsx 的受控输入框把值存在 `ui.local.name`，回车时 `onSubmit` 调 `ui.emit('start', { name })` 与点按钮等效，载荷成为 `quiz` 状态的参数，在 `quiz.enter` 里从 `w.flow.params.name` 读取：

```tsx
<input w="100%" value={ui.local.name ?? ''} max={12} placeholder="你的名字"
  onChange={(v) => { ui.local.name = v }}
  onSubmit={(v) => { if (v.trim()) ui.emit('start', { name: v.trim() }) }} />
<button emit="start" payload={{ name }} disabled={!name}>开始</button>
```

saltline 用 `ui.local.panel` 记录当前打开的是设置、操作说明还是项目介绍面板；设置面板的滑块变动时发 `slSet` 事件：

```tsx
<slider w={cw} h={20} value={value} min={min} max={max} color={C.signal} bg={C.steel + '59'} knob={C.bone} onChange={set} />
```

### 11.6 ui.input：鼠标锁定与 Esc

`ui.input` 是底层输入服务，界面代码可直接查询按键（与模拟里的 `w.cmd()` 不同：**不经过动作映射，也不进录像**）：

| 方法 | 说明 |
| --- | --- |
| `key(name)`、`pressed(name)`、`released(name)` | 按住、刚按下、刚松开 |
| `axis(name)` | 轴 |
| `cursor()`、`cursor(locked)` | 查询或设置鼠标锁定 |
| `focused()` | 窗口是否有焦点 |
| `touchControls`、`touching`、`touchButton(name, visible)` | 触屏相关 |
| `mouse`、`screen`、`wheel`、`text` | 鼠标位置、屏幕信息、滚轮、本帧输入文字 |

第一人称游戏需要在战斗时锁定鼠标、菜单里放开，并在按 Esc 或窗口失焦时暂停。saltline 把这段逻辑放在 `Menu` 开头：

```tsx
const wantLock = ph === 'playing' || ph === 'intro'
if (input.cursor() !== wantLock && (wantLock ? input.focused() : true)) input.cursor(wantLock)
input.touchButton('interact', ph === 'playing' && (sl.interact >= 0 || sl.hint >= 0))
const focus = input.focused()
if (wantLock && (input.pressed('escape') || (L.lastFocus !== false && !focus))) {
  L.lastFocus = focus
  L.panel = ''
  ui.emit('slPause')
  return null
}
L.lastFocus = focus
if (L.panel && input.pressed('escape')) L.panel = ''
else if (ph === 'paused' && input.pressed('escape')) {
  ui.emit('slResume')
  return null
}
```

> **为什么写在界面里而不是积木里？** 暂停期间模拟冻结，积木的 `step` 不跑，只有界面每帧都在执行——"暂停中按 Esc 继续"只能在这里检测。触屏暂停按钮配置了 `key: 'escape'`，因此也复用同一段逻辑。

---

## 12. 套件（kits）

### 12.1 套件是什么

**为什么需要套件（系统 → 套件 → 游戏三层体系）？**
不同游戏差异很大：俯视角休闲游戏用不到 FPS 枪械，问答游戏甚至没有 3D 实体。pot 把所有积木和预制件分成三层：
- **系统层**：只放与玩法和美术风格都无关的最小底座（`shape`、`trigger`、`body` 等 7 块积木，以及空预制件 `<entity>`），开箱即用。
- **套件层**：把某一种玩法（如 `topdown`、`fps`）或某一种风格/场景资产（如 `realistic`、`harbor`、`mech`）所需的积木、预制件、默认键位、变量和事件处理打成一包，按需引入。
- **游戏层**：只写本游戏独有的规则、导演与定制积木（如 `saltline` 的 `slControl`、`slDirector`）。

这种分层既避免了核心越来越臃肿，又让不同玩法与风格可以自由混搭——例如 `saltline` 同时引入 `fps`（玩法）+ `realistic`（写实视听）+ `harbor`（港口地图）+ `mech`（机械敌人），彼此解耦、各司其职。

套件用 `defineKit` 定义：

| 字段 | 说明 |
| --- | --- |
| `name`、`about` | 名字、说明 |
| `blocks`、`prefabs` | 提供的积木与预制件 |
| `controls` | 默认按键，叠在框架默认值之上、游戏之下 |
| `vars` | 套件变量，合并进 `w.vars` |
| `on` | 事件处理，等价于逐条调用 `w.on` |
| `requires` | 依赖的其他套件 |

游戏在 `defineGame.kits` 里声明用到的套件；套件积木直接写在标签上即可使用，辅助函数和类型从对应套件模块导入。

**内置套件一览**：

| 套件 | 定位 | 依赖 | 使用示例 |
| --- | --- | --- | --- |
| `topdown` | 俯视角移动与平滑跟随相机 | 无 | hello-tsx、levels-tsx、lobby-tsx |
| `fps` | 第一人称移动、视角、射击与生命（纯玩法，与画面无关） | 无 | saltline |
| `realistic` | 写实大气、天气、第一人称枪模/反馈与合成音效 | 无 | saltline |
| `harbor` | 港口完整地图与碰撞/材质环境 | `realistic` | saltline |
| `mech` | 机械敌人 AI、预制件与受击/警报事件 | `fps`、`realistic` | saltline |

### 12.2 topdown

hello-tsx、levels-tsx、lobby-tsx 使用。

- **`moveTopdown { speed: 5 }`**：读 `move` 轴（`x` 对应世界 x，`y` 对应世界 z），适合俯视角移动。
- **`cameraFollow { offset: [0, 12, -10] }`**：纯表现层积木，在 `view.update` 里结合 `w.prev` 和 `ctx.clock.fixedAlpha` 插值平滑位置，再更新相机的 `position` 和 `lookAt`。

### 12.3 fps

saltline 使用，提供与画面解耦的第一人称射击玩法：

- **积木**：`moveFps`（走/跑/蹲/跳与碰撞）、`cameraFps`（第一人称相机）、`health`（生命与回血）、`gunFps`（弹匣、射速、散布、后坐、开镜、换弹）、`feedbackFps`（迈步/落地/受伤计数与镜头震动）；另含简单的敌人行为 `aiChase`、`aiPatrol`（saltline 未使用）。
- **事件**：`gunFps` 开枪发 `gunFired`、命中发 `gunHit`；套件自带 `on` 处理 `gunReport`、`damaged`。
- **按键**：`jump` 空格、`sprint` 左 Shift、`crouch` C / 左 Ctrl、`fire` 左键、`aim` 右键、`reload` R。
- **触屏**：`show: 'lock'`，摇杆 `{ zone: 0.45, range: 58, sprint }`，按钮含开火、开镜（`toggle`）、换弹、跳跃。
- **导出函数与子模块**：`damage(w, e, n, from)` 扣血函数（saltline 落水救援调用）；`@pot/kit/fps/hud` 提供 `drawCrosshair`、`drawCompass`、`crosshairGap`。

saltline 的玩家挂齐这组积木，再由自定义 `slControl` 按阶段切换它们的 `active`（见 7.1）。

### 12.4 realistic

saltline 使用，提供写实画面与音效：

- **积木**：
  - `atmosphere`：天空、雾、光照、后处理（`preset` 支持 `dusk`、`overcast`、`night`，saltline 用黄昏 `dusk`）。
  - `weather`：雨、雨声、闪电和雷声。
  - `beacon`：地面光圈、光柱和点光，状态 `on` 由游戏控制（saltline 在三处中继全部切断后点亮撤离点）。
  - `surface`：表面材质。
  - `viewGun`（第一人称手枪模型、枪口火焰、曳光、弹孔）与 `viewFeedback`（脚步声、受伤声、受伤红边、开镜后处理）。
- **变量**：`renderQuality`（saltline 改画质设置时写入）。
- **导出函数与子模块**：`registerSfx(ctx)` 登记合成音效、`sfx(name)` 取音效；`setGunEnv(world, env)` 设置子弹命中不同表面的特效；子路径 `@pot/kit/realistic/math`（`formatTime`、`catmull`、`dist2d` 等）、`@pot/kit/realistic/layers`（`MAP_LAYER`、`ENEMY_LAYER` 等碰撞层）、`@pot/kit/realistic/sfx`。

### 12.5 harbor

saltline 使用，依赖 `realistic`，提供整座港口地图：

- **组件与积木**：`<Harbor tex>` 场景组件（集装箱、起重机、货轮、仓库、海面、碰撞盒）；`harborLook`、`harborStatics` 积木。
- **变量**：`harborRelays`（导演写入各中继状态，地图上的中继模型随之变化）。
- **导出函数与子模块**：`harborGunEnv()` 供 `setGunEnv` 使用（打海面溅水花、打集装箱出火花）；`@pot/kit/harbor/physics` 导出 `harborGround()` 提供地面、海面高度与出界范围。

### 12.6 mech

saltline 使用，依赖 `fps` 和 `realistic`，提供机械敌人：

- **积木**：`mechFoe`（通用感知、巡逻、交战）、`mechGull`（飞鸥）、`mechHound`（猎犬）、`mechBolt`（光弹）、`mechBoom`（爆炸）。
- **预制件**：`gull`、`hound`、`bolt`、`boom`（saltline 用 `w.spawn('gull', {...})` 生成）。
- **变量**：`mechFrozen`（冻结敌人）、`mechHostile`（是否敌对）、`mechTokenGap`（攻击令牌间隔）。
- **事件**：套件 `on` 监听 fps 的 `gunHit`、`gunFired` 做命中与听觉判定；向外发出 `mechAlert { entity, pos }`（发现玩家）和 `mechHurt { entity, kind, weak, killed, pos, damage, by }`（受击）。saltline 的 `Director` 用 `<rule>` 接这两个事件转为无线电提示和战绩。
- **导出函数**：`mechClear`（清场）、`mechHit`、`mechHear`。

---

## 13. 低层写法：hello 与 shaders

`games/hello` 和 `games/shaders` 没用 `defineGame`，而是直接写低层插件。

**高层与低层的关系（设计用意）**：高层写法（`defineGame` + 积木 + TSX）完全构建在低层 API 之上，并不是把低层藏起来的黑盒。pot 采用**"逐级退出"**的思路：90% 的常规玩法（摆实体、移动、触发、流程、UI）用高层写最省代码；一旦遇到积木覆盖不了的定制需求（比如 `shaders` 演示的自定义着色器，或 `saltline` 导演在 `view` 里手控巡游镜头、收窄视野和精确控制循环音效），随时可以直接退回低层 `ctx`，两者能在同一个游戏里无缝混用。

积木 `view` 钩子和 `load` 拿到的 `ctx` 就是这一层的上下文。一个低层插件导出 `name` 和 `apply(ctx, config)`，用 `ctx.use(name, config)` 启用其他插件：

```ts
// games/hello/src/plugins/world.ts
export const name = 'world'

export function apply(ctx: Context) {
  ctx.scene.background('#1e2230')
  ctx.scene.light({ type: 'directional', rotation: [50, -30, 0], intensity: 1.1 })
  ctx.scene.spawn({ shape: 'plane', name: 'ground', scale: 2, color: '#3a4a3a' })

  const camera = ctx.scene.camera
  camera.position = [0, 12, -10]
  camera.lookAt([0, 0, 0])

  ctx.use('player', { speed: 5 })
  ctx.use('coins')
}
```

跨热重载保留的数据用 `ctx.state.define` 声明，其他插件用 `ctx.state.get` 读取：

```ts
// games/hello/src/plugins/player.ts
const state = ctx.state.define<PlayerState>('player', {
  version: 1,
  init: () => ({ position: [0, 0.5, 0], score: 0 }),
})
const body = ctx.scene.spawn({ shape: 'cube', name: 'player', position: state.position, color: '#4fc3f7' })

ctx.on('update', (dt) => {
  const { x, y } = ctx.input.axis('move')
  if (!x && !y) return
  state.position[0] += x * speed * dt
  state.position[2] += y * speed * dt
  body.position = state.position
})
```

`coins.ts` 用 `ctx.data.load<Level>('coins.json')` 读数据，在 `update` 里手算距离、`coin.destroy()` 并用 `ctx.logger('coins').info(...)` 打日志。对比 `hello-tsx` 就能直观看出高层写法省去了什么：碰撞检测、实体比对、状态保存全由框架代劳。

**低层常用接口速查**：

| 分类 | 接口 | 说明 |
| --- | --- | --- |
| 场景 | `ctx.scene.background(color)` | 背景色 |
| 场景 | `ctx.scene.light({ type, rotation, intensity, shadows })` | 灯光，`shadows: 'soft'` 开软阴影 |
| 场景 | `ctx.scene.sky({ zenith, horizon, ground, reflection, ambient })` | 渐变天空，可用作反射与环境光 |
| 场景 | `ctx.scene.spawn({ shape, name, position, scale, color })` | 生成物体，返回对象可改 `position`/`rotation`，调 `destroy()`、`shader()` |
| 场景 | `ctx.scene.camera` / `ctx.scene.view({ fov })` | 相机（`position`、`rotation`、`lookAt()`）与视野 |
| 着色器与音频 | `ctx.gfx.shader({ vertex, fragment })`、`ctx.gfx.supported` | 运行时着色器及平台支持检测 |
| 着色器与音频 | `ctx.audio.play`、`loop`、`volume` | 声音播放与控制 |
| 时钟与输入 | `ctx.clock.frame`、`time`、`fixedAlpha` | 帧号、时间、固定步间插值系数 |
| 时钟与输入 | `ctx.input.axis(name)` / `ctx.on('update', (dt, time) => {})` | 输入查询与每帧回调 |
| 状态与工具 | `ctx.state.define` / `ctx.state.get` | 可保存状态 |
| 状态与工具 | `ctx.data.load` / `ctx.logger(name)` | 读数据与日志（`info`、`warn`） |

**运行时着色器（`games/shaders`）**：着色器文件放在 `data/shaders` 下，保存即热重载；`blend` 可选 `'alpha'`（半透明）或 `'add'`（叠加发光），不写为不透明；`uniforms` 里的颜色字符串自动转向量；平台不支持时 `gfx.supported` 为假（示例会打印警告）：

```ts
const water = gfx.shader({ fragment: 'shaders/water.frag' })
scene.spawn({ shape: 'plane', name: 'water', scale: 1.2, position: [0, 0, 0] })
  .shader(water, { blend: 'alpha', uniforms: { uShallow: '#5fd0c8', uDeep: '#0b3c66' } })

const holo = gfx.shader({ fragment: 'shaders/holo.frag' })
scene.spawn({ shape: 'sphere', name: 'holo', position: [-2.2, 1, 0.5], scale: 1.6 })
  .shader(holo, { blend: 'add', uniforms: { uColor: '#40c0ff' } })

const wobble = gfx.shader({ vertex: 'shaders/wobble.vert', fragment: 'shaders/clay.frag' })
```

高层游戏的 `view` 钩子也会直接用到低层接口：例如 saltline 导演在 `view` 中操作 `ctx.scene.camera` 做标题巡游镜头、用 `ctx.scene.view({ fov })` 收窄视野、切断中继时调 `ctx.audio.play(sfx('cut'))`。

---

## 14. 常见问题

这一章汇总阅读 `hello-tsx` 和 `saltline` 时最常遇到的六个疑问，供快速回顾。

### Q1：`hello-tsx` 的 `play: { on: { pause: 'paused', allCoins: 'over' }, enter: ... }` 怎么理解？

`flow` 是状态机：`on` 定义"在该状态下收到某事件时切到哪个状态"，`enter` 是进入时的回调。状态上还能写 `exit`、`pause`、`scene`、`ui`、`controls`、`vars`、`states`、`start`（见 3.2）。钩子只有 `enter` 和 `exit`，没有 `update`。

### Q2：`pause: true` 有什么用？从暂停状态怎么恢复、怎么重开？

`pause: true` 把这个状态变成**暂停状态**：盖在原状态之上，原状态不退出、场景不重建，模拟冻结但事件与 `controls.emit` 照常处理。从暂停状态出发**只有写 `'^'` 才是恢复原局**（如 `resume: '^'`）；写任何具体状态名（如 `restart: 'play'`、`quit: 'title'`）一律视为重新进入那个状态（详见 3.7）。

### Q3：`<rule on="touch" a={Player} b={Coin}>` 里的 `Player` 和 `Coin` 是类型校验吗？

不是，它们是**过滤器**：只有一个匹配 `Player`、一个匹配 `Coin` 的实体相碰时规则才触发，且框架会自动对齐 `do` 的参数顺序与 `a`/`b` 一致。写成字符串 `'player'`、`'coin'` 也行；传预制件变量还能顺带让 TypeScript 推出参数类型（详见 5.3）。

### Q4：`touch` 是谁发出的？还有哪些内置事件？

框架每步执行一次触发检测，两个都挂了 `trigger` 的实体首次重叠时发出 `touch`。内置事件共四个：`touch`、`death`（实体真正被销毁时）、`every`（按挂载相对步数周期定时）、`after`（按挂载相对步数单次延时）。其余事件均由游戏、按键 `controls.emit` 或套件发出，如 `allCoins` 是 `hello-tsx` 在规则里 `w.emit` 的（详见 5.2、5.4）。

### Q5：`saltline` 的 `playing: {}` 是空的，父级 `play` 的 `on` 对子状态有效吗？

有效。事件从当前最深状态逐层向外查找，由第一个声明了该事件的状态处理；`playing` 没写，就会向上命中 `play` 的 `on`（详见 3.3）。

### Q6：`intro`、`playing`、`dead`、`complete` 之间看不到迁移，是代码触发的吗？

是的。导演积木 `slDirector` 在 `step` 里根据开场计时、血量、是否到达撤离点，直接调用 `w.goto('play.' + phase)` 切换（`w.goto` 不要求 `on` 中有对应条目）。进入 `play` 时，因配置了 `start: 'intro'`，自动落到 `play.intro`（详见 3.5、3.6）。

### Q7：实体、积木、预制件到底怎么区分？预制件能包含其他实体或预制件吗？

拿 `hello-tsx` 的金币来说：场上某坐标上的那枚具体金币是**实体**（空壳，相当于 `GameObject`）；它身上的 `shape`、`trigger`、`spin` 是**积木**（单个能力，相当于 `Component`）；把这几块积木和默认值打包起名为 `Coin` 就是**预制件**（单实体的蓝图）。**预制件不能包含子实体或其他预制件**（实体是平的）；要做单实体变体用 `is` 继承（第 8 章），要把多个实体打包复用用普通**函数组件**（如 `saltline` 的 `<Harbor>`、`<Director>`，见 1.1、4.2）。

### Q8：`scene(s)` 是每帧执行还是切状态时执行？

**绝不是每帧执行**（每帧执行的是 `ui(w, ui)` 和 `view.update`）。`scene(s)` 只在启动、发生非暂停的状态切换、热重载或运行期 `pot world set` 打补丁时执行，用来声明初始布置；进入/恢复暂停状态也不会重跑 `scene(s)`（详见 1.1、4.2）。

### Q9："模拟"的作用是什么？只是为了跑 UT 测试吗？

不止于此。"模拟"不是测试 Mock，而是游戏规则内核本身。把它与渲染/音效/UI 拆开，同时带来四项能力：固定步长保证不同帧率下手感一致不穿墙、纯数据支持热重载保留进度与存档、确定性支持录像回放与无画面的 Node 自动化测试（`pot test`），以及联机和跨宿主/C# 原生移植（详见 1.2、第 6 章）。

---

## 15. 示例用到的东西在哪一节

**仓库示例一览**：

| 示例 | 定位与特点 | 重点展示的能力 |
| --- | --- | --- |
| `hello-tsx` | 最简顶视角捡金币 | `defineGame` 最小闭环、预制件、积木、单层流程、基础 UI |
| `levels-tsx` | 三关闯关 + 坦克操控 | 状态模板、子状态就近解析、状态变量/按键/场景分层、触屏按钮 |
| `lobby-tsx` | 选图房间 + 人机抢旗对局 | 按钮 `payload` 传状态参数、父状态常驻规则/顶栏、多级暂停与路径跳转 |
| `quiz-tsx` | 纯界面问答（无实体） | 受控 `<input>`、`ui.local`、全键盘导航、滚动与拉伸布局 |
| `saltline` | 完整第一人称港口潜行射击 | 多套件协作、导演积木与 `order`、`keep`、表现层缓存、自定义 Canvas HUD 与音频 |
| `hello` | 低层插件版捡金币 | 低层 `apply(ctx)`、`ctx.state`、`ctx.on('update')`（对比高层写法） |
| `shaders` | 运行时着色器演示 | `ctx.gfx.shader`、`blend`、`uniforms`、天空与软阴影 |

### hello-tsx

- **结构与流程**：`defineGame` 的 `kits` / `vars` / `controls` / `flow` / `scene` / `ui`（2）；`controls.emit` 按键直转暂停/恢复事件（5.5、10.1）；`on` 与 `enter`（3.1、3.2）；`pause: true` 与 `resume: '^'` 恢复（3.7）。
- **场景与实体**：`definePrefab`（8）；`s.state` 条件场景（4.2）；`s.data.load` 与 `key={i}`（4.3、4.5）；`<stage>` 的 `sun` / `camera`（4.4）；系统积木 `shape` / `trigger` / `spin`（7.5）；topdown 的 `moveTopdown`（12.2）。
- **规则与界面**：`<rule on="touch">`、`w.destroy`、`w.count`、`w.emit`（5、6）；`Menu` 函数组件、`<panel at="center">`、`<button emit bg>`、`<row at="top-left">`（11）。

### levels-tsx

- **流程与状态模板**：`level()` 模板与 `FlowStateDef`、`PotChild` 类型（3.10）；状态自带 `vars` / `controls` / `scene` / `ui` 及状态变量与游戏变量区别（3.10）；`on: { retry: 'level1' }` 重进（3.9）；三关同名子状态就近解析（3.4）；`clear` / `paused` 两个暂停状态与 `'^'`（3.7）；`title` 的 `enter` 与跳关事件（3.2）；`w.flow.path` 判断（3.11）。
- **积木、场景与规则**：`tank` 积木的零泛型 `props`、`w.cmd(e).down`、改 `e.rot`（7.1、9）；`trigger: { box }`（7.5）；`cameraFollow`（12.2）；`{...L.mover}` 展开积木（4.1）；`extra()` 坐标 key 地砖与改 `p.pos` 的规则（4.3、9）；游戏级 `<stage>` 当常驻层与切回标题自动复位相机（4.4）；`after` 开场 1 秒自动开跑、`every` 计时与 `controls.emit` 按键发事件（5.2、5.5）。
- **按键、触屏与界面**：`intro` 的 `mute: true` 一键屏蔽输入并保留重开键（10.1）；第三关触屏配置（10.2）；`<text at="top-right">`（11.3）。

### lobby-tsx

- **流程与参数**：`<button emit payload>` 载荷变状态参数（3.8）；父状态 `lobby` 的 `start`、常驻规则和顶栏（3.5）；`room` 的 `start: 'match'` 向外解析（3.4）；`match` 的 `enter` 读参数与 `scene(s)` 用 `s.params`（3.8）；`warmup` 的状态变量、`mute: ['move']` 屏蔽移动与每秒 `every`（3.10、10.1）；`over` 暂停状态用 `w.flow.baseParams` 再来一局（3.8）；顶层 `paused` 的 `'^'`、`controls.emit` 与 `leave: 'lobby.room'`（3.4、3.7、10.1）。
- **积木、场景与数据**：`data.load` 内置冻结缓存直读（4.5、11.1）；`botRun` 积木的 `w.flow.path.includes` 与 `w.query('flag')[0]`（3.11、9）；`Array.from` 生成 bot 与 key（4.3）；`live` 的两条 `touch` 规则（5.3）；`cylinder` 形状与数组缩放（7.5）。

### quiz-tsx

- **无实体场景与规则**：`<stage sun={false}>`（4.4）；`quiz` 的 `enter` 读 `w.flow.params.name`（3.8）；条件规则 `<rule on="answer">` 与规则内 `w.goto`（4.2、3.6）。
- **表单与布局**：`<input>` 受控写法与 `ui.local`（11.5）；`onSubmit` 调 `ui.emit` 带载荷（5.4、11.5）；`button disabled` 与 `w="100%"`（11.2、11.3）；`<bar>`、`<text wrap>`、`row justify="between"`、`column align="stretch"`、`<scroll h>`、带 key 的面板列表（11.2、11.3）；全键盘操作（11.5）。

### saltline

- **工程与流程**：四个套件协作（12）；`blocks` 与 `load`（2）；`vars: slVars`、`phaseOf`、`ageOf`、`slEmit`、`findPlayer`（3.11、5.4、9）；`flow` 子状态、空子状态、`'^'` 恢复与 `'play'` 重开、参数 `mode`（3.3–3.9）；`slSet` 在暂停中生效（3.7）。
- **场景与套件能力**：函数组件拼场景与 `keep`（4.2、3.9）；`<Harbor>`、`atmosphere`、`weather`、`beacon`（12.4、12.5）；`w.spawn('gull', ...)` 生成敌人（8）；`controls` 交互动作与两个触屏按钮（10）。
- **自写积木与导演**：`slControl` / `slRescue` 零泛型 `defineBlock`、`order`、`e.b`、`damage()`（7.1、12.3）；`.pot/types.d.ts` 自动生成积木与变量类型（7.4）；纯 `view` 积木 `slAudio` 与 `ctx.audio.loop` 句柄（7.3）；导演的 `order`、`state`、两阶段 `init` 区分重试、`w.goto`、`w.cmd().down('interact')`、`w.rand()`、`w.query('enemy')`、`mechClear`、写 `w.vars.harborRelays`（3.6、7.1、7.2、9、12.6）；`w.local` 跨帧表现层缓存（7.3）；导演九条规则（5.4）；视野与镜头 `ctx.scene.view` / `ctx.scene.camera`（13）。
- **界面与绘制**：HUD 的 `<canvas>` 绘制、`opacity` 渐隐、`<bar>`、`border`（11.2–11.4）；菜单的鼠标锁定、Esc、焦点、`touchButton`、`ui.audio.play`、`gradient`、按钮样式、`<slider>`、`grow`、`hidden`（11）。

### hello 与 shaders（低层）

- **hello**：插件的 `name`、`apply`、`ctx.use`、`ctx.state`、`ctx.data`、`ctx.input`、`ctx.on('update')`、`ctx.logger`、`ctx.scene`（13）。
- **shaders**：`ctx.scene.sky`、带阴影的灯光、`gfx.shader`、`.shader(s, { blend, uniforms })`、`gfx.supported`（13）。


