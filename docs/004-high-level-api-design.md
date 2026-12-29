# 004 pot：高层游戏编写方式（积木与 TSX）设计文档

状态：M1 到 M4 已完成，M3.5 已完成，M6 实施中（计划调整，先于 M5）。方向已定：可序列化的实体数据内核，加 TSX 作为唯一的编写前端。第 14 节是远期的待决事项，各阶段用到的部分在第 15 到 20 节的实施规格里给出临时决定
上级文档：`001-game-runner-design.md` 第 7 节（Game API 设计原则）、`002-hot-reload-design.md`
修订：第 4 版。第 1 版推荐“数据内核加 JSON 与 TS 双前端”，第 2 版把两种前端合并为 TSX，第 3 版补充 M1 实施规格（第 15 节），第 4 版加入套件（6.12）：积木与预制件分系统、套件、游戏三层，系统级只留与玩法和风格无关的部分；第 5 版补充 M2 实施规格（第 16 节）；之后依次补充 M3（第 17 节）、M4（第 18 节）、M3.5（第 19 节）、M6（第 20 节）的实施规格

## 0. 摘要

现有 Game API（下称低层）让游戏自己处理输入、自己在 `update` 里改位置、自己把状态镜像到场景。本文在它之上加一层高层 API：游戏由现成的积木（物体、玩家、NPC、触发区、界面等）摆放和配置而成，积木不够用时退回低层自己写。高层完全用低层实现，两层可以在同一个游戏里混用。

编写形式只有一种：TSX。场景是一棵标签树，标签的属性是配置，需要逻辑的地方直接写 TS 函数。一个小写标签背后的积木可以用 TS 实现，也可以用 C# 或 wasm 实现，写游戏的人看不出区别。界面也用同一套标签写。

TSX 只是前端。它下面的内核与第 1 版相同：实体数据存在 `state` 里，模拟与表现分开，输入先变成指令再进模拟。多语言实现、脱离 Unity、联机这三项需求都靠内核满足，与前端用什么写无关。

TSX 在 pot 现有转译链上已验证可行，需要一处修正（`.tsx` 文件分两遍转译，见 5.8）。

## 1. 背景与问题

以 `games/hello` 为例，一个“方块吃金币”的游戏由 3 个单元加 1 个数据文件组成，共 2739 字节（`world.ts` 542、`player.ts` 804、`coins.ts` 1245、`coins.json` 148）。其中真正表达设计意图的信息只有：场景长什么样、玩家怎么动、碰到金币加分。其余都是每个游戏重复的样板：

| 样板 | 出处 | 说明 |
|---|---|---|
| 读输入、乘速度、乘 dt、写位置 | `hello/player.ts` | 每个可控角色写一遍 |
| 状态镜像：`state.position` 改完再赋给 `body.position` | `hello/player.ts`、Skill 规则 8 | “场景是 state 的投影”靠手写保证 |
| 距离判断当碰撞 | `hello/coins.ts` | 低层只有射线和扫掠，没有重叠查询和触发事件 |
| 已拾取列表、按列表决定是否重建 | `hello/coins.ts` | 实体的生死要自己记进 state |
| 角色移动与碰撞 | `saltline/lib/physics.ts`（161 行）、`saltline/plugins/player.ts`（159 行） | 分轴 AABB、上台阶、子步防穿墙、土狼时间，都是通用逻辑 |
| 带类型的事件总线 | `saltline/lib/bus.ts` | 单元之间不能 import 值，只能自建事件约定 |
| 阶段切换与菜单 | `saltline/plugins/game.ts`（10.6 KB）、`menu.ts`（16.1 KB） | 标题、进行中、暂停、结算的流程每个游戏都有 |

这些样板带来三个问题：AI 生成和阅读它们要花 token；手写的部分容易出坑（坑点库里的“低帧率穿墙”“存档恢复坏位置”都出自这里）；逻辑直接读 `ctx.input`、直接改场景对象，将来联机和换宿主都要重写。

## 2. 需求与约束

来自讨论的需求：

1. 提供高层 API，游戏由现成积木摆放配置而成；高层基于低层实现，两层同时提供，积木不够时用低层自行构造。
2. 高层要让 AI 用尽量少的 token 写出游戏，同时保持灵活，两层组合能做出大部分游戏；人也容易理解。
3. 积木可以用 TS 写，也可以用 C# 写：先用 TS 快速迭代，成熟后整体或部分移植到 C# 提升性能。
4. 高层不依赖 Unity，将来可以在 Web 或小游戏环境用原生 JS API 和 wasm 实现积木。
5. 考虑联机游戏怎么支持。

已确认的范围：

| 问题 | 结论 |
|---|---|
| 编写形式 | TSX 是唯一前端。不再有 JSON 场景格式，也不再有另一套 TS 辅助函数写法 |
| 首批覆盖的游戏类型 | 3D 动作/射击/冒险、2D/俯视角休闲、界面重的类型都要，积木库按需扩充。因此先定机制，积木清单随真实游戏补 |
| 联机形态 | 小房间实时（服务器权威加状态同步）、帧同步、弱联网/回合制都要支持 |
| C# 积木的分发 | 官方积木随 Runner 内置；同时保留游戏通过 `extraPackages` 自带 C# 积木的扩展口 |
| 脱离 Unity 的优先级 | 只保证设计上不依赖，Web 原生后端远期再做 |

沿用的既有约束：持久数据只放 `state` 且可序列化；副作用都经 `ctx` 注册，随单元卸载回收；Runner 尽量一次发布长期稳定，游戏只有 TS 和数据；游戏逻辑只通过 `Host` 接触外部（`js/runtime/src/host.ts`）；开发期转译用 sucrase，发布用 esbuild，类型检查交给 `pot check`。

## 3. 设计原则

1. 标签说明“有什么”，函数只写“特别之处”。场景、实体、属性是标签和属性；只有属性表达不了的逻辑才写函数。
2. 高层是低层的用户，不是替代品。高层的每个积木都用公开的低层 API 写成，不走后门，这样游戏自己写的积木与官方积木地位相同。
3. 模拟与表现分开。模拟只读写实体数据和输入指令，不碰场景对象；表现把数据画出来。这一条同时服务于热重载、存档、联机、换宿主和换语言。
4. 状态即数据。实体数据可序列化、有模式（schema），热重载、存档、网络同步、`query` 用同一份数据。TSX 树只描述初始布置，不保存运行状态。
5. 逐级退出。从配置属性，到写一条规则，到写一个积木，到写普通单元，每一级只在上一级不够时才用，且互相可见。
6. 可发现。积木自带名字、一句话说明和属性模式，AI 按需查询，不需要把整个积木库读进上下文。
7. 跨语言开销随玩法量增长，不随世界规模增长。每帧跨语言调用的次数不应该取决于场景里有多少个实体（第 7 节）。

## 4. 方向与结论

第 1 版比较了四个方向，这里只保留结论：

| 方向 | 做法 | 主要问题 |
|---|---|---|
| 一：标准单元库 | 一批可配置的现成单元，在 `manifest.json` 里列出 | 没有统一的实体模型，跨单元关系仍靠手写，联机和 C# 移植没有统一的数据约定 |
| 二：TS 组合式 DSL | 用 TS 函数组合场景，逻辑写内联回调 | 场景是代码执行的结果，工具难以读写；闭包不能上网络 |
| 三：数据场景加事件表 | 场景、预制件、规则全是 JSON | 逻辑稍复杂，事件表就长成一门蹩脚的语言；没有类型检查 |
| 四：数据内核加双前端 | 三的数据格式作规范形式，二的写法作辅助 | 两种写法并存，要靠约定取舍 |

第 1 版推荐方向四。进一步看，方向三的场景本质是一棵带属性的树，方向二是用函数调用拼出同一棵树，两者可以用同一种语法表达，这就是 TSX。本版的结论是：保留方向四的内核，把它的两个前端合并成 TSX。

TSX 为什么能同时取代两者：

| 需要的性质 | 第 1 版靠什么 | TSX 靠什么 |
|---|---|---|
| 简单游戏省 token | JSON 场景 | 标签与 JSON 体量相当（hello-tsx 约 0.9 KB），且不需要另一个文件装规则 |
| 校验与提示 | JSON Schema | tsc：属性名拼错、类型不对直接报在行号上，编辑器有补全 |
| 逻辑不长成新语言 | 字符串动作加按名字注册的 TS 函数 | 规则的 `do` 就是 TS 函数，没有字符串动作 |
| 程序化生成内容 | 另一套 TS 辅助函数 | `map`、条件表达式、自定义组件 |
| 积木可换实现 | 名字加模式 | 小写标签和属性名就是名字，实现在哪种语言里对标签不可见 |
| 界面重的游戏 | 另一套 JSON 界面树 | 同一套标签语法，写法已被 Web 验证 |

换成 TSX 放弃了两样东西，各有补偿（5.9）：

- 场景不再是可以直接读写的数据文件。补偿：内核能输出树的 JSON 视图供工具读；人在 Runner 里调的参数写进覆盖层文件而不是改源码。
- 非 JS 宿主不能直接加载场景。这一点实际影响不大，因为各宿主本来都要运行 JS 才能执行规则和 TS 积木。

未采纳的还有节点树加脚本类（Godot、Unity 式）：状态放在类实例里，热重载和存档都要另做序列化；逻辑与对象绑死，模拟与表现分不开。TSX 的树看上去像节点树，区别在于标签只是布置说明，状态在 World 里。

## 5. TSX 前端

### 5.1 一个完整的例子

hello 用高层重写后只有一个单元 `src/plugins/game.tsx` 和原来的数据文件：

```tsx
import { defineGame, definePrefab } from '@pot/core'

const Player = definePrefab('player', { tags: ['player'], shape: { kind: 'cube', color: '#4fc3f7' }, moveTopdown: true, trigger: { radius: 0 } })
const Coin = definePrefab('coin', { tags: ['coin'], shape: { kind: 'sphere', scale: 0.5, color: '#ffd54f' }, trigger: { radius: 0.8 }, spin: true })

export default defineGame({
  vars: { score: 0 },
  scene: (s) => <>
    <stage background="#1e2230" sun={{ rot: [50, -30, 0], intensity: 1.1 }} camera={{ at: [0, 12, -10], look: [0, 0, 0] }} />
    <entity name="ground" scale={2} shape={{ kind: 'plane', color: '#3a4a3a' }} />
    <Player at={[0, 0.5, 0]} />
    {s.data.load('coins.json').coins.map((at, i) => <Coin key={i} at={at} />)}
    <rule on="touch" a={Player} b={Coin} do={(w, p, c) => { w.destroy(c); w.vars.score++ }} />
  </>,
  ui: (w) => <text at="top-left" size={28}>得分 {w.vars.score}</text>,
})
```

`manifest.json` 写 `"plugins": ["game"]`。玩家和金币是 hello 自己的预制件，用系统积木（`shape`、`trigger`、`spin`）和 `moveTopdown` 拼成；系统级不提供 `player`、`coin` 这类带玩法和外观口味的预制件（6.12）。输入采样、位置更新、状态镜像、碰撞判断、已拾取列表、热重载保留状态都由内核和积木承担。`s.data` 就是现有的 `ctx.data`，它会记下这个单元读过 `coins.json`，数据文件一改，场景就重新求值。

`defineGame` 返回的是一个普通单元（default 导出带 `apply`，现有 `resolvePlugin` 已接受这种形式），所以单元模型不用改，游戏可以同时有别的普通单元：`"plugins": ["game", "weather"]`。

`defineGame` 的参数是一个对象，不是树的部分放在对象字段里，只有两处用标签：

| 字段 | 内容 | 形式 |
|---|---|---|
| `vars` | 全局变量及初值 | 对象 |
| `controls` | 键位到指令的映射（6.6） | 对象 |
| `flow` | 流程状态及切换（5.6） | 对象 |
| `kits` | 引入的套件（6.12），按 import 得到的套件对象列出 | 数组 |
| `blocks`、`prefabs` | 游戏自写的、只在运行时才用到的积木和预制件，用于按名字登记 | 数组 |
| `scene` | 世界里有什么 | 返回标签树的函数 |
| `ui` | 屏幕上画什么 | 返回标签树的函数 |

### 5.2 标签是什么

| 写法 | 含义 | 谁实现 |
|---|---|---|
| 小写标签 `<entity>`、`<enemy>`、`<stage>` | 按名字登记的预制件（系统、已引入的套件或游戏自己登记的）或内置节点 | 系统、套件或游戏，积木可以是 TS、C#、wasm |
| 大写标签 `<Coin>`、`<Level>` | 预制件句柄（`definePrefab` 的返回值，游戏自己的或从套件 import 的）或普通函数组件 | 游戏或套件的 TS |
| 片段 `<>...</>` | 只分组，不产生实体 | 无 |
| `<rule>` | 一条规则（5.6） | 内核 |

实体标签的属性分两类。保留属性有六个：`key`、`at`、`rot`、`scale`、`name`、`tags`。其余属性名都是积木名，值是对该积木属性的覆盖。`<Player moveTopdown={{ speed: 8 }}>` 的意思是：用 `player` 预制件，把其中 `moveTopdown` 积木的 `speed` 改成 8；预制件里没有这个积木时就加上它。`<entity>` 是不带任何积木的空预制件，系统级只提供这一个预制件，一次性的物体直接写 `<entity shape={{ kind: 'plane' }} />`。

积木名用驼峰，不用点号和连字符：`<a.b>` 在 JSX 里是成员访问，带连字符的属性名拼错时 tsc 不报错。

预制件是起了名字的积木组合，可以继承，覆盖时按字段深合并：

```tsx
import { definePrefab } from '@pot/core'

export const Coin = definePrefab('coin', {
  tags: ['coin'],
  shape: { kind: 'sphere', scale: 0.5, color: '#ffd54f' },
  trigger: { radius: 0.8 },
  spin: { speed: 90 },
})
export const BigCoin = definePrefab('bigCoin', { is: Coin, shape: { scale: 1 }, trigger: { radius: 1.4 } })
```

`definePrefab` 一定要给名字。运行中生成实体时内核记录的是“预制件名加可序列化的属性”，热重载和读档靠它重建：`w.spawn(Bullet, { at, projectile: { speed: 20 } })` 与 `w.spawn('bullet', {...})` 等价。`w.spawn` 只接受预制件，不接受任意函数组件。同名时游戏的优先于套件的，套件的优先于系统的；两个套件之间同名报错（6.12）。

普通函数组件用来组织和批量生成，它必须是纯函数：

```tsx
const Row = ({ z, n }: { z: number; n: number }) =>
  <>{Array.from({ length: n }, (_, i) => <Coin key={i} at={[i * 2 - n, 0.5, z]} />)}</>
```

实体标签第 1 版没有子节点，实体之间是平的。父子变换是否支持列为待决。

### 5.3 两棵树，两种节奏

`scene` 和 `ui` 都返回标签树，但求值时机完全不同：

| | `scene` | `ui` |
|---|---|---|
| 签名 | `(s) => 树`，`s` 里只有流程状态名 `s.state`、流程参数 `s.params` 和数据文件 `s.data` | `(w, ui) => 树`，可以读 World 的任何数据 |
| 何时求值 | 进入流程状态、热重载、流程参数变化、读过的数据文件变化 | 每帧 |
| 结果去哪 | 与上次的树按 key 对比，变成实体的创建、更新、销毁 | 直接画到即时模式的 `ctx.ui`，不保留 |
| 在哪运行 | 所有宿主，包括无画面的服务器 | 只在有画面的宿主 |
| 能否读运行状态 | 不能 | 能 |

世界不采用“每帧渲染整棵树再对比”的做法，原因有三个：一千个实体每帧对比一次的开销随世界规模增长；逐帧变化的量（位置、速度）是模拟的结果，不是谁“设置”出来的；每帧求值会让闭包里的东西变成事实上的状态。逐帧逻辑写在积木的 `step` 里。

界面相反，每帧求值最简单：现有 `ui` 本来就是即时模式，界面节点数量少，而且界面内容就是 World 数据的函数。

### 5.4 实体的身份：key 路径

每个实体标签在树里有一个 key 路径，由各层的 `key` 组成，没写 `key` 的用“标签名加在兄弟中的序号”。World 按挂载实例记录见过的每个 key 及其状态，记录本身存在 `state` 里。`scene` 重新求值时：

| key 的情况 | 处理 |
|---|---|
| 新树里有，记录里没有 | 创建实体 |
| 新树里有，实体还活着 | 属性原地更新，运行状态不动 |
| 新树里有，实体在玩法中已被销毁 | 保持销毁，不重建 |
| 新树里没有，实体还活着 | 销毁 |

第三行取代了 hello 手写的“已拾取列表”：热重载后吃掉的金币不会回来。进入一个流程状态时记录清空，场景从头建立；标了 `pause: true` 的暂停状态（暂停菜单）进出都不重建。

属性是初值，不是受控值。`at` 这类会被模拟改写的属性，只有当它在新旧两棵树之间变了才重新应用。改了源码里金币的坐标，金币会移过去；没改玩家的 `at`，玩家留在走到的位置。

运行中用 `w.spawn` 生成的实体不在树里，不参与对比，按“预制件名加属性”自行重建表现。

其他单元可以用 `ctx.world.mount(树)` 挂自己的子树，各挂载实例的 key 记录互相独立，单元卸载时它挂的实体一并回收。

### 5.5 五条规矩

1. 属性是初值，不是受控值。写 `<Player at={[0, 0.5, 0]}>` 不会每帧把玩家拉回原点。
2. 世界不走“每帧渲染再对比”。逐帧逻辑写在积木的 `step` 里，`scene` 不读运行状态。
3. 没有 `useState`、`useEffect` 之类的 hooks。场景函数和组件必须是纯函数，状态只放 World 的 `vars` 和积木状态里，界面的本地状态放 `ui.local`。这是 pot “持久数据只放 `state`”在 TSX 里的对应规定，也是热重载和联机能成立的前提。
4. 能换成 C# 实现的只有按名字登记的东西，也就是用 `defineBlock` 定义的积木。大写的函数组件永远是 TS。
5. 积木名、预制件名、事件名用驼峰标识符，不用点号和连字符。

### 5.6 规则与流程

规则是标签，放在 `scene` 的树里，随所在子树生效和失效：

```tsx
<rule on="touch" a="player" b="coin" do={(w, p, c) => { w.destroy(c); w.vars.score++ }} />
<rule on="death" a="coin" do={(w) => { if (w.count('coin') === 0) w.emit('allCoins') }} />
<rule on="every" seconds={2} do={(w) => w.spawn(Enemy, { at: [w.rand(-8, 8), 0.5, 10] })} />
```

事件种类：`touch`（两个实体开始重叠）、`enter` 与 `exit`（进出触发区）、`death`（实体被销毁）、`every`（定时），以及用 `w.emit('名字')` 发出的自定义事件。`a`、`b` 按标签或预制件名筛选。

`do` 一律是 TS 函数，没有字符串动作，也没有内置动作表。函数不能序列化，但规则不需要上网络：各端加载的是同一个游戏包，规则由树里的位置（key 路径）标识，网络上只传指令和实体数据。`do` 运行在模拟阶段，受模拟侧的约束（6.3）。

流程是对象，界面按当前状态选择画什么：

```tsx
const Menu = () =>
  <column at="center" gap={16}>
    <text size={64}>Hello Pot</text>
    <button emit="start">开始</button>
  </column>

export default defineGame({
  vars: { score: 0 },
  flow: {
    start: 'title',
    states: { title: { on: { start: 'play' } }, play: { on: { allCoins: 'title' } } },
  },
  scene: (s) => s.state === 'play' && <Level n={s.params.level ?? 1} />,
  ui: (w) => w.flow.state === 'title' ? <Menu /> : <text at="top-left" size={28}>得分 {w.vars.score}</text>,
})
```

状态切换由事件触发（`on` 里的映射），或在规则里调 `w.goto('play', { level: 2 })`。

### 5.7 类型

- 系统积木、`entity`、`stage`、`rule`、界面标签的 `JSX.IntrinsicElements` 随 `@pot/core` 提供，由 `jsx-runtime.ts` 导出 `namespace JSX`。实体标签的属性类型是“六个保留属性，加每个已知积木名对应的可选属性覆盖”。套件和游戏的预制件推荐用大写句柄，类型直接来自 import，不依赖类型生成；套件积木的属性覆盖类型由套件以声明合并补进 `@pot/core`，引入即生效。
- 游戏自写的积木要出现在属性名里，`vars` 要出现在 `w.vars` 的类型里。JSX 元素的类型无法从 `defineGame` 的参数反推，所以这两样由 `pot check` 和 `pot dev` 在 Node 宿主上加载游戏后生成到 `.pot/types.d.ts`，以声明合并的方式补进 `@pot/core`。`vars` 的类型是否这样给列为待决。
- 世界标签与界面标签共用一个 `JSX.IntrinsicElements`，tsc 分不出“把 `<button>` 写进了 `scene`”。这类错误由求值时的运行期校验和 `pot check` 报出。
- 开发模式用 `jsxDEV`，每个节点带源文件和行号。内核的报错和 `pot query world` 的结果可以指到 `game.tsx:行号`。

### 5.8 接入现有转译链

已用 pot 现有的 sucrase 3.35.1 实测。结论：TSX 可以接入，但 `.tsx` 文件要改成两遍转译。

现在的做法是先用 `splitMultiExports` 做文本级预处理，再交给 sucrase 一遍完成。`splitMultiExports` 不认识 JSX，五个用例全部出错：JSX 文本含逗号、`map` 里的自闭合标签、文本含撇号、片段与属性里的字符串、`<T,>(x: T) => x` 泛型箭头函数。改成两遍后五个用例全部正确，`jsxDEV` 带的行号也正确：

| 遍 | sucrase 选项 | 作用 |
|---|---|---|
| 第一遍 | `transforms: ['typescript', 'jsx']`，`jsxRuntime: 'automatic'`，`jsxImportSource: '@pot/core'`，`disableESTransforms: true`，开发期 `production: false` | 去掉类型和 JSX，保留 ESM |
| 中间 | `splitMultiExports` | 此时已没有 JSX，文本处理安全 |
| 第二遍 | `transforms: ['imports']`，`disableESTransforms: true` | 转成 CommonJS |

纯 `.ts` 文件现有做法没有问题（泛型箭头函数、泛型调用都验证过），不需要动。

改动点：

| 位置 | 现状 | 改动 |
|---|---|---|
| `js/runtime/src/jsx-runtime.ts`、`jsx-dev-runtime.ts`（新增） | 无 | 导出 `jsx`、`jsxs`、`Fragment`、`jsxDEV` 和 `namespace JSX`。函数只做一件事：生成 `{ tag, key, props, 源位置 }` 的普通对象 |
| `js/runtime/src/runtime.ts` 第 102 行的模块表 | 只有 `@pot/core` 和 `cordis` | 加 `@pot/core/jsx-runtime`、`@pot/core/jsx-dev-runtime` 两项。加载器的 `require` 先查模块表，表里有就不会触发“只能依赖 @pot/core”的报错 |
| `js/devtools/src/loader.ts` 第 26 行附近 | `UNIT_EXTS`、`RESOLVE_SUFFIXES`、后缀正则都没有 `tsx` | 加 `.tsx`、`/index.tsx` |
| `js/devtools/src/loader.ts` 第 61 到 62 行 | 一遍转译 | `.tsx` 走上表的两遍 |
| `js/devtools/src/loader.ts` 第 71 行 `TRANSPILER_ID` | `sucrase-3.35.1/multi-export-1` | 改值，让旧缓存失效 |
| `js/devserver/builder.js` 第 11 行 | `external` 过滤只精确匹配 `@pot/core` 和 `cordis` | 两个 jsx 子路径也标为外部，并保留各自的名字 |
| `js/devserver/builder.js` 第 37 到 38 行 | `listUnits` 只认 `ts`、`js` | 加 `tsx` |
| `js/devserver/builder.js` 第 62 行起的 esbuild 选项 | 无 jsx 设置 | 加 `jsx: 'automatic'`、`jsxImportSource: '@pot/core'` |
| 各游戏和模板的 `tsconfig.json`、`js/tsconfig.json` | 无 jsx 设置 | 加 `"jsx": "react-jsx"`、`"jsxImportSource": "@pot/core"`，`paths` 加 `@pot/core/jsx-runtime` 与 `@pot/core/jsx-dev-runtime`（游戏的 `paths` 会覆盖继承来的，两项都要写） |

不引入 React 或 Preact 作为依赖。场景树的求值就是调用纯函数、展开片段、算 key 路径，几百行以内。界面运行时的选择见 6.8。

### 5.9 放弃 JSON 场景后的补偿

- `pot query world --tree` 输出当前场景树的 JSON 视图（标签、key、属性、源位置），`pot query world` 输出实体的当前数据。AI 观察到的结构与它写的标签一一对应。
- `pot world set <key 路径> <属性补丁>` 在运行期按 key 改属性，用于试参数。
- 覆盖层：人在 Runner 里调好的参数写进数据文件（如 `data/overrides.json`，按 key 路径存属性补丁），内核在 `scene` 求值后叠加它。源码不被工具改写，覆盖层可以随时并回源码或丢弃。
- 大批量关卡数据仍然放 `data/` 下的 JSON，在 `scene` 里用 `s.data.load` 读入后 `map` 成标签，hello 的金币坐标就是这样。

## 6. 内核设计

### 6.1 分层

```plantuml
@startuml
package "游戏包" {
  [game.tsx：defineGame\n场景、规则、界面、流程] as Game
  [src/blocks、src/prefabs\n自写积木与预制件] as Own
  [普通单元 src/plugins/*.ts] as Units
}
package "套件（随 Runner 分发的源码，按需引入）" {
  [玩法套件：topdown、fps ...] as Kits
  [风格套件：写实、体素 ...] as Styles
}
package "高层（@pot/core 的 world 部分）" {
  [TSX 前端：jsx-runtime、树求值、key 对比] as Front
  [World 内核：实体、积木调度、事件、指令] as Kernel
  [系统积木（TS，可有 C# 或 wasm 实现）] as Blocks
}
package "低层（现有 Game API）" {
  [scene / input / ui / audio / gfx / state / clock] as Low
}
package "宿主" {
  [Unity（C#）] as Unity
  [Node（无渲染）] as Node
  [Web 原生（远期）] as Web
}
Game --> Front
Game ..> Kits : import
Game ..> Styles : import
Kits --> Kernel
Styles --> Kernel
Own --> Kernel
Front --> Kernel
Blocks --> Kernel
Kernel --> Low : 数据存 state\n表现走 scene 等
Units --> Low
Units ..> Kernel : ctx.world
Low --> Unity
Low --> Node
Low --> Web
@enduml
```

World 内核是 `@pot/core` 的一个核心服务 `ctx.world`。`defineGame` 生成的单元在 `apply` 里把 `scene` 的树挂到它上面。

### 6.2 概念

| 概念 | 含义 | 类比 |
|---|---|---|
| World | 一局游戏的全部实体数据，存在 `state` 里 | 内存数据库 |
| 实体 | 一个 id 加若干积木的数据 | GameObject |
| 积木（Block） | 复用的最小单位：一份带模式的数据，加上处理这份数据的模拟逻辑和表现逻辑 | Kaplay 组件、GDevelop 行为 |
| 预制件 | 起了名字的积木组合和默认属性，可以继承。玩家、NPC、金币、墙都是预制件 | Prefab |
| 套件（Kit） | 一组配套的积木、预制件、环境预设、键位和界面组件，代表一种玩法或一种风格，游戏按需引入（6.12） | 资源包、模板包 |
| 场景 | `scene` 函数返回的标签树：实体布置、环境、规则 | 关卡 |
| 规则 | 事件到 TS 函数的映射 | 事件处理 |
| 变量（vars） | 全局数据，如得分、关卡号 | 全局状态 |
| 指令（Cmd） | 每个玩家每一步的输入：若干轴和动作 | 输入帧 |
| 流程（flow） | 标题、进行中、暂停、结算等阶段及其切换 | 状态机 |

### 6.3 积木的定义

积木把属性（标签里配置的、运行中不变）、状态（运行中变化、要存档和同步）、模拟、表现四样东西放在一起：

```ts
// 系统积木、套件积木与游戏自写积木写法相同。游戏的放在 src/blocks/
import { defineBlock } from '@pot/core'

export default defineBlock({
  name: 'moveTopdown',
  about: '俯视角平面移动，读 move 轴',
  props: { speed: 4 },                 // 属性：来自标签，只读
  state: { vx: 0, vz: 0 },             // 状态：进 World，可存档、可同步
  needs: ['transform'],
  // 模拟：固定步长。只读写实体数据和指令，不碰 ctx.scene，不用 Math.random、Date
  step(me, e, w) {
    const a = w.cmd(e).axis('move')
    me.vx = a.x * me.speed
    me.vz = a.y * me.speed
    e.pos[0] += me.vx * w.dt
    e.pos[2] += me.vz * w.dt
  },
})
```

```ts
export default defineBlock({
  name: 'shape',
  about: '基本形状的外观',
  props: { kind: 'cube', color: '#ffffff', scale: 1 },
  // 表现：只在有画面的宿主上运行，可以使用全部低层 API
  view: {
    enter(me, e, ctx) {
      // 返回的对象由内核保管：实体销毁、积木热重载、场景切换时自动 destroy
      return ctx.scene.spawn({ shape: me.kind, color: me.color, scale: me.scale })
    },
    // update(me, e, obj, ctx) {}      变换同步由内核统一做，多数积木不需要写
  },
})
```

`props` 的默认值同时就是类型和模式的来源，标签里 `shape={{ kind: 'cube' }}` 的补全与校验由它推出。

### 6.4 每一步的执行顺序

```plantuml
@startuml
start
:收集本步指令 Cmd\n（本地输入 / 网络 / 回放）;
partition "模拟（fixed-update，可在任何宿主运行）" {
  :按顺序执行各积木的 step;
  :碰撞与触发检测，产生事件;
  :执行规则的 do 函数;
  :应用延迟的创建与销毁;
}
partition "表现（update，仅有画面的宿主）" {
  :对新增和删除的实体执行积木的 view.enter / exit;
  :执行积木的 view.update;
  :求值 ui 函数并绘制;
}
partition "帧末" {
  :把本帧的变换写入合并成一次 setTransforms\n（按 fixedAlpha 插值）;
}
stop
@enduml
```

模拟建立在现有的 `fixed-update`（`clock.fixedStep`，默认 1/60 秒）上，表现建立在 `update` 上。顺序由阶段决定，不由注册先后决定。另有三个细节：

- 变换写入先记在 JS 侧，帧末一次发给宿主；中途有读回（屏幕坐标、拾取）时提前冲刷，保证读到的是最新值。
- 每帧的模拟步数要有上限，掉帧时丢弃多余的时间而不是越追越慢。现有 `clock` 已经这样做（`maxFixedSteps` 默认 8，丢弃的时间计入 `fixedDropped`）。
- 表现用上一步和这一步的位置按 `clock.fixedAlpha` 插值，帧率高于步频时画面依然平滑。

坑点库里“低帧率穿墙”“每帧逐个设变换很慢”两类问题由内核统一解决。

### 6.5 存储模型（待决）

积木的属性和状态都声明了模式，内核据此决定怎么存。三种做法：

| 做法 | 说明 | 取舍 |
|---|---|---|
| 对象式 | 每个实体一个普通对象，积木数据是它的字段 | 最简单；但 C# 积木每步都要整体搬运数据，快照和差量慢 |
| 列式 | 数值字段按积木和字段存成 TypedArray 的列（同 bitECS），其他字段存旁路对象表 | 快照、差量、哈希都是内存块操作；可以与 C# 或 wasm 共享内存；直接访问列的写法不直观 |
| 列式加游标（推荐） | 存储同列式，积木代码通过可复用的游标对象访问（上例中的 `me`、`e`），写法与对象式相同且不产生分配 | 实现多一层访问器；热点积木仍可直接拿列批量处理 |

推荐第三种。`state` 服务本来就允许 TypedArray，所以 World 整体放进 `ctx.state.define('world', ...)` 后，热重载保留状态、冷重启、存档都不需要改动。模式变化（加字段、删字段）由内核按字段名自动迁移，不需要手写 `version` 和 `migrate`；类型变了的字段重置并告警。

### 6.6 输入：指令

积木不直接读 `ctx.input`，而是读本步的指令 `w.cmd(e)`。键位映射写在 `defineGame` 的 `controls` 里，不写时用默认映射：

```ts
controls: {
  axes: { move: ['wasd', 'arrows', 'stick.left'], look: ['mouse', 'stick.right'] },
  actions: { jump: ['space', 'pad.a'], fire: ['mouse0', 'pad.rt'] },
}
```

指令是一小块可序列化的数据（几个轴加一个动作位图）。单机时内核每步从 `ctx.input` 采样生成；联机时来自网络；回放时来自录像。001 第 10.2 节计划中的 `record`/`replay` 因此可以直接实现：录下指令流和初始快照即可。界面事件也走指令（6.8）。

触屏按钮写在 `controls.touch` 里。套件给缺省布局，游戏按按钮名覆盖，写 `null` 删掉一个按钮：

```ts
controls: {
  touch: {
    show: 'lock',                     // 何时显示按钮与视角拖动区：lock（游戏请求锁定鼠标时，缺省）、always、never
    stick: { zone: 0.45, range: 58, sprint: 'sprint' }, // 摇杆：在屏幕左侧 zone（屏宽比例，缺省 0.5）内按下的手指，拖 range（缺省 58）像素为满量程；false 关闭
    look: 0.1,                        // 视角拖动：摇杆区和按钮以外的手指，每像素的 look 量（同鼠标）；0 关闭
    buttons: {
      fire: { action: 'fire', label: '开火', at: [-63, -105], size: 86, textSize: 14, look: true },
      aim: { action: 'aim', label: '瞄准', at: [-150, -64], size: 60, toggle: true },
      interact: { action: 'interact', label: '交互', at: [-220, -130], size: 68, hidden: true },
      pause: { key: 'escape', label: '暂停', at: [-33, 33], size: 42, shape: 'square' },
    },
  },
}
```

- 摇杆是浮动的（同王者荣耀与原版 V1）：手指在摇杆区按下的地方出现底座，拖动时摇杆头跟着走，拖出底座时贴在边上；抬起后消失，没按时不画。`sprint` 为动作名：摇杆推到底（长度大于 0.93）且向前（y 大于 0.8）时按住这个动作的第一个键，手机上不用单独的疾跑按钮。
- 按钮：`action` 表示按下时按住这个动作映射的第一个键，`key` 直接给键；`at` 是按钮中心，负数从右边、下边量；`size` 是直径（方形为边长），缺省 64；`shape` 为 `circle`（缺省）或 `square`；`toggle` 为点一下按住、再点一下放开；`look` 为按住时拖动同时转视角；`label` 是按钮上的字，`textSize` 是字号，缺省 12。位置、尺寸、字号与摇杆的 `range` 都乘 `min(屏宽, 屏高) / 390`（限制在 0.8 到 3），手机横屏为 1，与 V1 的 CSS 像素一致；按下判定半径放大 15%，重叠时取最近的按钮。
- 按需显示：`hidden: true` 的按钮缺省不显示，游戏每帧调 `ctx.input.touchButton(名字, 是否显示)` 切换（例如靠近中继时才出“交互”）。不显示的按钮不画、按不到；正按着时被藏起来就放开（含切换式）。重新配置（热重载）时回到 `hidden` 的缺省值。
- 外观照 V1：底色 `#0b0d0f` 38%，边框与字 `#e8e4da` 55%；按住（含切换式按住）时底色 `#ffb347` 32%，边框与字 `#ffb347`。摇杆底座边框 `#e8e4da` 50%、底色 `#0b0d0f` 18%，摇杆头直径为底座的 0.41 倍。
- 按钮按的是虚拟键，World 指令、`ctx.input.key`/`pressed` 和界面都读得到，录像里与键盘没有区别。按下至少持续一帧（20.4）。
- 显示条件：最近的输入来自触屏，并且满足 `show`。显示时宿主用第一根手指模拟的 `mouse0` 和 `look` 一律屏蔽，免得移动时误开火，`look` 只来自视角拖动和带 `look` 的按钮；隐藏时（菜单）照常模拟鼠标，界面可以点。布局由隐藏变显示或反过来时，正按着的手指不改用途，直到抬起；切到隐藏时放开所有按钮（含切换式）。按钮和摇杆画在界面最上层。
- 触屏时 `ctx.input.cursor()` 返回游戏请求的锁定状态（手机浏览器没有指针锁），按“锁定时才读视角”写的游戏照常工作。
- 没有 `touch` 配置时只有左半屏摇杆，与原来一样。不用 World 的游戏可以直接调 `ctx.input.touchControls(配置)`，这时 `action` 不可用，只能写 `key`。

### 6.7 模拟侧的碰撞

低层目前只有射线和球体扫掠（走 Unity PhysX），没有重叠查询和触发事件，而且 PhysX 在 Node 上不存在、结果也不保证各机一致。因此高层在模拟侧自带一个轻量碰撞模块（TS 实现，后续可移植到 C# 或 wasm）：

- 形状：盒、圆/球、胶囊；静态体用空间网格索引。
- 能力：重叠与触发（产生 `touch`、`enter`、`exit` 事件）、运动学角色移动（分轴推进、上台阶、贴地、子步，即 `saltline/lib/physics.ts` 的通用化）、射线。
- 2D 游戏用同一模块，只是忽略一个轴。

需要真实刚体动力学（堆箱子、布娃娃、车辆）的游戏有两条路。一是积木在表现侧直接用宿主物理，标记为“非确定”，可用于单机和以 Runner 为房主的联机，不能用于帧同步。二是在模拟侧接入 wasm 物理库，例如 Rapier 的确定性构建：它能整体快照和恢复，能在没有场景的 Node 进程里步进，和 World 的存档、回滚、权威服务器都对得上，本文倾向于这条路。前提是 Puerts 的 V8 在各目标平台上都有 WebAssembly，需要实测；体积代价是几 MB 的 wasm 文件。此项仍列入待决。

### 6.8 界面

界面用标签写，`ui` 函数每帧求值，结果直接画到现有的即时模式 `ctx.ui`：

- 标签：`<text>`、`<button>`、`<bar>`、`<image>`、`<row>`、`<column>`、`<panel>`、`<scroll>`、`<input>`。排版用弹性布局的一个子集。
- 事件只经指令影响 World：`<button emit="start">` 或在回调里 `ui.emit('start')`。这样界面操作与按键一样能被录制、回放、上网络。
- 界面自己的状态（哪个标签页打开、滚动位置、输入框内容）放 `ui.local`。它存在 `state` 里所以热重载不丢，但不属于 World，不同步。
- 界面组件同样是纯函数，没有 hooks。

现有 `ui` 只有矩形、描边、渐变、线、弧、文字六种绘制命令和单轴行列排布，界面重的游戏还缺几样能力，列在第 10 节。

界面运行时有三种做法，M1 采用第一种：

| 做法 | 说明 | 取舍 |
|---|---|---|
| 自己写极小求值器（采用） | 每帧调用 `ui` 函数，遍历树，算布局，发绘制命令。不保留节点，没有 hooks | 代码量小，与即时模式 `ui` 和“状态只放 state”完全一致；用不了 React 生态的组件库 |
| 嵌 Preact 加一层仿 DOM | 宿主侧提供 `createElement`、`appendChild`、`setAttribute` 等接口，Preact 原样运行 | 得到完整的组件模型和 hooks；但 hooks 状态在 Preact 内部，与规矩 3 冲突，热重载要另想办法 |
| react-reconciler 自定义宿主 | 用 React 本体，自己实现宿主配置 | 最完整也最重：宿主配置要上千行，热重载时保住 hooks 状态还得读 React 的内部结构 |

对话、卡牌、背包等更专门的界面作为组件包按需求再做，不在首批范围。

### 6.9 与低层混用：四级逃生口

| 级别 | 做法 | 典型代价 |
|---|---|---|
| 0 | 改属性、换预制件 | 标签里一个属性 |
| 1 | 写一条 `<rule>`，或用函数组件批量生成 | 几行 TSX |
| 2 | 在 `src/blocks/` 里写一个积木，表现部分可以使用全部低层 API | 一个文件 |
| 3 | 写普通单元，通过 `ctx.world` 读写实体、监听事件、挂子树；也可以完全不经过 World | 与现在相同 |

另外提供“弹出”：`pot eject <积木名>` 把系统或套件积木的 TS 源码复制到游戏的 `src/blocks/`，同名的游戏积木优先，改完即热重载。`pot eject --kit <套件名>` 把整个套件复制进游戏，之后不再随 Runner 更新。

普通单元里可以这样使用 World：

```ts
export function apply(ctx: Context) {
  ctx.world.on('death', 'enemy', (w, enemy) => ctx.scene.burst({ kind: 'spark', pos: enemy.pos }))
  ctx.on('update', () => {
    for (const e of ctx.world.query('enemy')) { /* 自己画血条等 */ }
  })
}
```

以 saltline 为例，这意味着玩家、敌人、拾取物可以换成积木，而海面、雨、后处理链这些专门的渲染代码原样保留为普通单元。

### 6.10 热重载与存档

- World 数据在 `state` 里，积木、规则、场景的热重载都不丢状态。
- 改积木代码：只重建该积木的表现对象（`view.exit` 后 `view.enter`），模拟数据原样保留；模式变化按 6.5 自动迁移。
- 改 `game.tsx` 或它引用的文件：单元重载，`scene` 重新求值，按 5.4 的 key 对比处理。规则函数换成新的，下一步生效。
- 存档就是 World 快照（含 key 记录），沿用现有存档机制。

这里没有 React 式热重载的难题。React 的状态在 hooks 里，重载后要按“组件位置加 hook 顺序”把值对回去，对不上就丢；pot 的状态一开始就不在组件里，重载只是重新求值一个纯函数。

### 6.11 面向 AI 的配套

- `pot blocks [关键字]`（CLI 和 MCP）：列出积木、预制件、界面标签的名字、一句话说明、属性模式，按需查看单个的详细说明。Skill 主文件只讲规则和查询方法，不罗列积木。
- `pot check`：tsc 管属性名和类型；内核在 Node 宿主上把 `scene` 求值一遍，报出 tsc 查不到的问题（标签放错树、引用了未登记的预制件、重复的 key、规则筛选的标签不存在），错误带 `game.tsx:行号`。
- `pot query world`、`pot world set`、覆盖层（5.9）。
- `pot test`：在 Node 宿主上加载游戏，喂一段录制的指令跑若干步，出现任何报错即失败，可选对比 World 哈希。AI 不开 Runner 就能验证逻辑没坏。
- 类型声明由工具生成（`.pot/types.d.ts`），不手写。
- 游戏模板里放一份简短的 `AGENTS.md`，写明五条规矩和查询命令，指向 Skill。

### 6.12 套件

积木和预制件分三层：

| 层 | 内容 | 怎么用 | 例子 |
|---|---|---|---|
| 系统 | 与玩法、风格都无关的机制 | 不用声明，直接可用 | 积木 `shape`、`spin`、`trigger`、`lifetime`、`light`；预制件只有 `entity` |
| 套件 | 一种玩法或一种风格配套的积木、预制件、`stage` 预设、默认键位、界面组件、数据与贴图 | import 后列进 `defineGame({ kits })` | 玩法套件 `topdown`、`fps`；风格套件“写实”（从 saltline 整理）、“体素”（Minecraft 式） |
| 游戏 | 只有这个游戏用的 | 写在 `src/blocks`、`src/prefabs`，或直接写在 `game.tsx` 里 | hello 的 `player`、`coin` |

进入系统级的条件：至少两个套件都要用，且语义上不带玩法或外观的口味。满足条件的从套件里提上来，套件改为直接用系统的。名字带玩法含义的（`player`、`enemy`、`coin`）、缺省值带外观倾向的（颜色、尺寸）都不进系统。

玩法和风格分开做套件。“3D 写实 FPS”是两个维度：写实管材质、天空、后处理和 `stage` 预设，FPS 管移动、相机、射击、生命值。拆开后能组合出“写实 + FPS”“体素 + FPS”“写实 + 俯视角”。玩法套件里的外观只给中性缺省，由风格套件或游戏覆盖；风格套件不登记玩法积木。

引入用 import，不在 `manifest.json` 里声明。依赖写在代码里看得见，预制件句柄和预设的类型直接来自 TS，不用等类型生成：

```tsx
import { defineGame } from '@pot/core'
import fps, { Enemy } from '@pot/kit/fps'
import realistic from '@pot/kit/realistic'

export default defineGame({
  kits: [realistic, fps],
  scene: () => <>
    <stage {...realistic.dusk} />
    <Enemy key="e1" at={[0, 0, 10]} />
  </>,
})
```

规则：

- 套件的入口默认导出 `defineKit({ name, about, blocks, prefabs, controls, vars, requires })` 的结果，另外可以具名导出预制件句柄、函数组件、`stage` 预设（普通对象）和界面组件。
- 登记顺序：系统在栈底，`kits` 按列出顺序登记在其上，游戏的 `blocks`、`prefabs` 和树里直接引用的句柄在最上。同名时上层覆盖下层，套件可以有意覆盖系统积木（如风格套件换掉 `shape` 的材质）。
- 两个套件之间同名直接报错，报出两个套件的名字，不按引入顺序静默覆盖；游戏自己也登记了这个名字时不报错，视为游戏明确做了选择。
- 只 import 了句柄、没把套件列进 `kits`：句柄引用的预制件照常自动登记（15.4），但它用到的套件积木没有登记，求值报“未知的积木 X，它属于套件 fps，请加到 kits”。
- `requires` 列出依赖的其他套件，引入时先登记依赖；同一个套件被直接和间接引入多次只登记一次。
- 套件的 `controls` 是默认键位，游戏的 `controls` 按动作名逐项覆盖。
- 分发：套件是随 Runner 分发的 TS 源码（仓库里的 `kits/<名字>/`），加载器把 `@pot/kit/<名字>` 解析到这里，按 `src/lib` 那样的共享代码对待：改套件源码会热重载所有用到它的单元。`pot build` 把用到的套件源码一起打进 bundle，发布出去的游戏不依赖 Runner 带的套件版本。游戏的 import 白名单从“相对路径和 `@pot/core`”放宽为再加 `@pot/kit/*`。
- 弹出：`pot eject --kit <名字>` 把整个套件复制进游戏改成相对路径引用，之后与 Runner 的版本脱钩（6.9）。
- 类型：套件积木的属性覆盖类型由套件以声明合并补进实体标签的属性类型，只有 import 了该套件的游戏能看到。
- 工具：`pot blocks` 标出每个积木和预制件来自系统、哪个套件或游戏；没引入的套件里的积木也能搜到，并给出引入写法。`pot check` 报套件冲突。

时间安排：套件机制在 M3 随 saltline 迁移实现，`fps` 与写实套件在那时成形，接口按真实需要再定。M1 只把系统级瘦身：预制件只留 `entity`；`moveTopdown`、`cameraFollow` 暂留系统，标为将迁入 `topdown` 套件，迁移时 hello-tsx 改为引入 `topdown`。

## 7. TS、C#、wasm 多实现

目标是一个积木先有 TS 实现，之后可以再有 C# 实现，两者可以互换，写标签的人不需要知道。

- 约定：积木的名字加模式（字段名、类型、顺序）就是接口。C# 实现声明同名积木和同样的字段，内核启动时向宿主询问有哪些原生实现及其模式哈希，哈希一致就用原生实现的 `step`，否则用 TS 实现并告警。
- TS 实现始终保留：它是参考实现，也是没有原生实现的宿主（Node 服务器、Web 原生）上的实现。
- 一致性检验：`pot block verify <积木名>` 用同一段录制的指令分别跑两种实现，比较 World 哈希或在容差内比较数值。
- 部分移植：一个积木只有 `step` 的热点部分值得移植时，把它拆成两个积木，一个留在 TS，一个移到 C#。
- 分发：官方积木的 C# 实现放在 `com.pot.core` 里随 Runner 发布，游戏无感知。游戏自带的 C# 积木走 001 第 12 节的 `extraPackages` 和自定义 Runner，接口相同；这类游戏应当同时保留 TS 实现，否则通用 Runner 打不开它。
- wasm：与 C# 同样的接口，列放在 wasm 线性内存里，JS 侧的 TypedArray 视图直接指向它。wasm 模块按名字、版本、内容哈希标识，哈希不符就拒绝使用并退回 TS 实现。

跨语言边界的四条约束：

1. 配置一次性跨过去。原生积木的属性在实体创建时作为一份配置整体传入，不逐个属性赋值。
2. 稳态开销随玩法量增长，不随世界规模增长。每步每个原生积木只有一次跨语言调用，C# 直接在列上处理全部实体，不逐实体往返。
3. 批量数据走一个缓冲区。变换、事件、差量都放在 TypedArray 里一次传递，人数不变时复用同一个缓冲区。
4. 多条命令合并成一次调用。一帧内的创建、销毁、移动先在 JS 侧攒起来再发。

检验一个设计是否合格的问题是：逐帧的 JS 开销是随世界规模增长，还是随玩法量增长。

一次跨语言调用的代价是纯 JS 运算的数百倍，按一帧预算的一成算只够几百次调用，所以不能逐实体跨语言。M4 要在 Puerts 上实测这几项：一次 `setTransforms` 与逐个赋值的对比、单次属性读写、纯 JS 运算。

JS 与 C# 之间的列能否做到零拷贝共享取决于 Puerts 的 ArrayBuffer 传递方式，需要在原型阶段实测；做不到时退化为每步拷贝该积木用到的列。

另一个要记住的事实：pot 用 V8，有 JIT 的平台上 TS 模拟很快；但 iOS 不允许 JIT，JS 是解释执行，热点积木在那里更需要 C# 实现。

C# 接口示意：

```csharp
[PotBlock("moveTopdown")]
public struct MoveTopdown : IPotBlock
{
    public float speed;      // 属性，与 TS 的 props 同名
    public float vx, vz;     // 状态，与 TS 的 state 同名
    public void Step(ref PotEntity e, in PotWorld w) { /* 与 TS 的 step 一一对应 */ }
}
```

## 8. 不依赖 Unity

运行时本来就只通过 `Host` 和 `Engine` 接口接触外部，测试里已经有 Node 上的内存宿主（`js/test/helpers.js`）。高层在此基础上再加四条规则：

1. 内核、TSX 求值和所有积木的模拟部分只依赖 World 数据和指令，不调用任何 `Engine` 方法。
2. 积木的表现部分只通过 `ctx.scene`、`ctx.ui`、`ctx.audio` 等低层服务工作，不直接访问 `CS.*`。
3. CI 在 Node 宿主上跑完整的高层用例（场景求值、模拟结果、事件、规则），作为“不依赖 Unity”的持续证明。
4. 游戏代码能用的全局对象有一份明确的清单（可移植契约）。

可移植契约的做法：先按各宿主的引导脚本实际提供了什么，推出一份“所有宿主都有”的清单；清单之外的浏览器专有全局对象，在每个宿主上都屏蔽成 `undefined`，包括真正的浏览器。这样第三方库的特性检测会自动走非浏览器分支，游戏也不会无意中依赖只在某个宿主上存在的东西。pot 的清单要按 Puerts、Node、Web 三个宿主的实际情况定，起点可以是：定时器、`queueMicrotask`、`performance`、`URL`、`TextEncoder`，网络只经 `ctx.net`，存储只经 `state`。`pot check` 检查游戏代码对清单外全局对象的使用。

将来做 Web 原生宿主时，要实现的是 `Engine` 接口的一个子集。每个积木的表现部分用到了哪些低层能力可以静态得出，从而算出一个游戏对宿主的最低要求，对应 `manifest.capabilities`。只用基本形状、精灵和界面的游戏，需要的 `Engine` 子集很小。

## 9. 联机

### 9.1 共同基础

三种联机形态共用四件事，单机游戏按高层写法写出来就已经具备：

1. World 是可序列化的数据，可以整体或差量发送。
2. 玩家对 World 的影响只经过指令，界面操作也是指令。
3. 模拟按固定步长运行，与表现分离，可以在没有画面的 Node 进程里运行。
4. 随机数用 `w.rand()`（种子在 World 里），时间用 `w.time`。

TSX 没有带来新的障碍：`scene` 是纯函数，各端求值结果相同；规则函数不上网络，各端从同一个游戏包里按 key 路径取到同一个函数；`ui` 只在本地运行。

在此之上，实体有 `owner`（属于哪个玩家槽位），状态字段可以标记 `local`（纯装饰，不同步）。单机相当于只有一个玩家、使用本地驱动的联机。

### 9.2 三种驱动

| | 权威同步（小房间实时） | 帧同步 | 回合制与弱联网 |
|---|---|---|---|
| 谁运行模拟 | 权威端：Node 服务器，或某个玩家的 Runner 做房主 | 每个客户端各自运行 | 权威端（服务器或房主） |
| 网络上传什么 | 上行指令，下行 World 差量（每秒 10 到 20 次，字段可按模式量化） | 只传每步的指令 | 离散动作，以及动作后的状态差量 |
| 客户端做什么 | 远端实体插值；自己的实体用同一份积木代码做预测，收到权威状态后回滚重放 | 等齐指令后推进；可选回滚（快照和恢复本来就有） | 发动作，等结果 |
| 对确定性的要求 | 无 | 严格：只能用标记为确定的积木，定期比对 World 哈希，不一致时从房主重新同步 | 无 |
| 服务器 | 需要运行游戏逻辑（Node 加无渲染宿主） | 只需转发 | 可以很薄；异步对战时把 World 快照存在服务器上 |

确定性的具体约束（只有帧同步需要）：

- JS 的加减乘除和开方在各引擎上结果一致，但 `Math.sin`、`Math.pow` 等不保证逐位一致，所以模拟侧提供 `w.math` 的确定版本，`pot check` 对帧同步游戏检查模拟代码（积木的 `step` 和规则的 `do`）里的 `Math.random`、`Date`、`Math.sin` 等用法。
- 同一个积木的 TS 实现和 C# 实现不保证逐位一致，所以一局帧同步游戏里所有参与者必须使用同一种实现，握手时比对积木实现的哈希，不一致则统一退回 TS 实现。
- 使用宿主物理的积木不能用于帧同步。接入确定性版本的 wasm 物理库后，刚体可以用于帧同步。

### 9.3 低层需要新增的部分

- `ctx.net`：连接、房间、收发消息的低层服务，`Host` 增加对应接口（Unity 用 C# WebSocket，Web 用原生 WebSocket）。初期只做 WebSocket，UDP 类传输以后再议。
- `pot serve <游戏目录> --mode authority|relay`：基于现有 Dev Server 的 WebSocket 基础做一个房间服务器。权威模式下它在 Node 里加载同一个游戏包运行模拟。
- 开发闭环：`pot` 可以在一个 Node 进程里起一个服务器加若干无画面的机器人客户端，AI 不开多个 Runner 就能验证联机逻辑；机器人的输入用录制的指令流。

排行榜、登录这类服务不属于模拟，作为普通的服务型单元提供，不进入 World。

### 9.4 房间与房主

房间层的几条规定：

- 房主由房间服务指定，不由各客户端自己推算。各端自己用“id 最小的成员当房主”这类规则时，断线的连接可能还留在成员列表里，会选出一个已经不在的房主，全体失步。
- 掉线后一段时间内（默认一分钟）重连，拿回原来的槽位和名字。实体的 `owner` 指向槽位而不是连接，所以重连后控制权自然恢复。
- 应用切到后台或页面隐藏时主动让出房主。
- 中继模式的房间只转发，不理解游戏内容；权威模式才运行模拟。

## 10. 需要补的低层能力

高层只用公开的低层 API 实现，下列缺口要先在低层补上（核对自 `js/runtime/src` 和 `PotInput.cs`）：

| 能力 | 现状 | 用途 |
|---|---|---|
| 正交相机 | `scene.view` 只有 fov、near、far | 2D 和俯视角游戏 |
| 精灵、图集、瓦片地图 | 没有，只能用带贴图的 quad 拼 | 2D 游戏 |
| 手柄 | 没有手柄；触屏按钮由 `controls.touch` 提供（6.6） | 指令映射 |
| 网络 | 没有 | 联机 |
| 外部资源加载（glb、图片、音频文件）与骨骼动画播放 | 网格、贴图、音频目前都由代码生成 | 不适合程序化生成的内容（001 第 9 节） |
| 寻路 | 没有 | NPC。可以先在模拟侧用网格寻路实现，不依赖宿主 |
| 重叠查询、触发事件、刚体 | 只有射线和球体扫掠 | 由 6.7 的模拟侧碰撞覆盖，刚体待决 |
| 界面：弹性布局子集 | 只有单轴行列排布 | 界面重的游戏 |
| 界面：裁剪与滚动 | 没有 | 列表、背包、长文本 |
| 界面：图片 | 只有矩形、描边、渐变、线、弧、文字 | 图标、立绘、卡面 |
| 界面：输入框 | 没有 | 起名、聊天 |
| 界面：焦点与手柄导航 | 没有 | 手柄和键盘操作菜单 |

## 11. 首批积木与预制件（建议）

按“先让 hello 和一个 2D 小游戏、一个界面游戏能用高层写出来”来定，之后随真实游戏补充。按 6.12 分层：

| 层 | 类别 | 名字 |
|---|---|---|
| 系统 | 基础积木 | `transform`、`shape`、`sprite`、`light`、`sound`、`lifetime`、`spin` |
| 系统 | 碰撞积木 | `body`（静态或运动学）、`trigger` |
| 系统 | 通用玩法积木 | `health`、`damage`、`spawner`、`projectile`、`timer`（两个以上套件用到时才提上来，之前放在首个用到的套件里） |
| 系统 | 预制件 | `entity` |
| 系统 | 内置节点 | `stage`（环境与相机）、`rule` |
| 系统 | 界面标签 | `text`、`button`、`bar`、`image`、`row`、`column`、`panel`、`scroll`、`input` |
| 套件 `topdown` | 积木与预制件 | `moveTopdown`、`cameraFollow`、`pickup`；`player`、`npc`、`zone` |
| 套件 `platformer` | 积木与预制件 | `movePlatformer`、`cameraFixed`；`player`、`enemy` |
| 套件 `fps` | 积木与预制件 | `moveFps`、`cameraFps`、`aiChase`、`aiPatrol`、`aiFlee`；`player`、`enemy`、`bullet` |
| 套件 写实、体素 | 风格 | `stage` 预设、材质与后处理参数、`wall`、`ground` 等外观预制件 |
| 示例 | hello | `player`、`coin`，写在游戏里 |

`movePath`（沿路径）先放进用到它的套件。规则函数里常用的 World 方法：`w.destroy`、`w.spawn`、`w.emit`、`w.goto`、`w.count`、`w.query`、`w.rand`、`w.vars`、`w.play`（音效）、`w.after`（延时）。

## 12. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| M1 内核最小版加 TSX 接入 | jsx 运行时与两遍转译（5.8）；`defineGame`、树求值与 key 对比；World 服务、带模式的积木、固定步调度、帧末变换批量同步、事件与规则、指令层；约 10 个积木；最简的 `ui` 求值（文本） | 用 5.1 的写法重写 hello，对比字节数和 AI 生成所用的 token；热重载后吃掉的金币不回来；存档行为不变 |
| M2 界面与工具（施工说明见第 16 节） | 界面标签与布局、流程、`ui.local`；补界面的低层缺口；`pot blocks`、`pot check` 的求值校验、类型生成、`pot query world`、覆盖层、`pot test`；Skill 更新 | AI 只凭 Skill 和 `pot blocks` 写出一个新的小游戏和一个界面为主的小游戏 |
| M3 混用验证与套件 | 模拟侧碰撞、`moveFps`、AI 积木；套件机制（6.12：`defineKit`、`kits`、`@pot/kit/*` 解析与打包、冲突报错）；从 saltline 整理出 `fps` 与写实两个套件，把它的玩家和敌人换成积木，渲染单元保留；`moveTopdown`、`cameraFollow` 迁入 `topdown` 套件 | 行为与现版本一致，代码量明显下降；hello-tsx 改为引入 `topdown` 后行为不变 |
| M3.5 saltline 全面迁移（施工说明见第 19 节） | 套件资源（着色器等数据文件进套件）；saltline 的模型、贴图、着色器、渲染、特效进 `realistic`，港口场景进 `harbor`，机械敌人进 `mech`，枪械逻辑进 `fps`；导演逻辑改为积木、流程与 `vars`；界面改为 `ui` 树；全游戏只有 `game.tsx` 一个 `defineGame` | `games/saltline` 只剩 TSX 与配置数据；玩家金标准与敌人回归测试通过，实机行为一致；手写源码大幅减少 |
| M4 C# 积木 | 原生实现注册、列共享与跨语言开销实测、`pot block verify`；移植碰撞和一个移动积木；评估 wasm 物理库 | 同一录像两种实现结果一致，给出性能对比 |
| M5 联机 | `ctx.net`、房间服务、本地回环驱动与录像回放、权威同步、帧同步、回合制，按此顺序 | 每种驱动各有一个示例游戏和 Node 上的自动化用例 |
| M6 Web 原生宿主（施工说明见第 20 节，先于 M5 实施） | `Engine` 子集的 Web 实现、可移植契约的屏蔽层 | hello 的高层版本在不含 Unity 的网页里运行；最终 saltline 在网页里运行 |

每个阶段结束都可以停下来评估，M1 的结果决定是否继续。

## 13. 风险

| 风险 | 应对 |
|---|---|
| 高层抽象不合用，AI 反而要读更多文档 | M1 就用真实对比数据说话；积木文档按需查询；高层不合用时逃生口保证不会卡住 |
| AI 按 React 的习惯写：用 hooks、把属性当受控值、在 `scene` 里读运行状态 | 运行时不导出 hooks，写了就是编译错误；`pot check` 的求值校验给出针对性的提示；模板的 `AGENTS.md` 和 Skill 开头就写五条规矩 |
| 没写 `key` 的列表在增删元素后身份错位 | `map` 产生的节点缺 `key` 时 `pot check` 告警；序号 key 只用于静态布置 |
| 世界标签与界面标签共用命名空间，tsc 查不出放错树 | 运行期校验加 `pot check`；两类标签的名字不重叠 |
| 积木越做越多越细，名字记不住 | 预制件承担“常用组合”，AI 多数时候只接触预制件标签；`pot blocks` 支持按意图搜索；属性名有补全 |
| 场景不再是数据文件，工具改不了源码 | 树的 JSON 视图、运行期补丁、覆盖层（5.9） |
| 自己写的界面求值器功能不够 | 先满足首批游戏；界面树的格式与 React 元素相近，以后可以换成 Preact 加仿 DOM 而不改游戏代码中不用 hooks 的部分 |
| 列式存储增加内核复杂度 | 游标访问器把它藏在内核里；内核有独立的 Node 用例 |
| JS 与 C# 不能零拷贝共享列 | 原型阶段先测；退化方案是每步只拷贝用到的列 |
| JS 模拟的性能不够，尤其在不允许 JIT 的平台 | 这正是 C# 积木要解决的；M3 用 saltline 的敌人数量做基准，M4 在 iOS 上实测 |
| Puerts 的 V8 在某些平台没有 WebAssembly | 接 wasm 物理库之前先实测；不行则刚体只走宿主物理 |
| 帧同步的确定性难以保证 | 作为三种驱动里最后做的一个；用哈希比对和 `pot check` 规则尽早发现问题 |
| 两层 API 并存，学习成本上升 | Skill 明确次序：先属性，再规则，再积木，最后单元 |

## 14. 待决事项

1. 界面运行时：M1 用自己写的极小求值器（6.8），M2 在它上面加布局（16.1）；做界面重的游戏时再评估是否改用 Preact 加仿 DOM。
2. 类型给法：已定为生成（16.9）。`vars` 和游戏自写积木的类型由 `pot check`、`pot types` 写到 `.pot/types.d.ts`。
3. 存储模型：对象式、列式、列式加游标（推荐第三种）。M4 实测后暂不改（18.14 第 7 步）：原生积木的瓶颈在每步传属性，先做“属性只传一次”。
4. 系统积木与套件的 TS 源码放在哪：已定方向（6.12）。系统积木打进 Runner 的 `core.cjs`；套件作为随 Runner 分发、可热重载、可弹出的源码模块，发布时打进游戏的 bundle。待定的是套件目录在 Runner 包里的位置和版本号规则，M3 实施时定。
5. 刚体动力学：只在表现侧用宿主物理（非确定），还是在模拟侧接入 wasm 物理库（倾向后者，取决于 WebAssembly 可用性的实测）。M4 实测 Runner 的 V8 没有 WebAssembly，iOS 无 JIT 也用不了（18.14 第 8 步），改为倾向走原生积木（C# 物理库），待用户确认。
6. 实体层级：实体标签是否允许子节点和父子变换，还是保持平的、只用片段和函数组件分组。
7. 登记方式：套件已定为 import 加 `defineGame({ kits })`，两个套件同名报错（6.12）。游戏自写的积木与预制件仍待定：在 `defineGame` 里显式列出，还是约定 `src/blocks/`、`src/prefabs/` 目录自动加载。
8. 命名：积木在代码里叫 Block 是否合适；服务名 `ctx.world`、入口 `defineGame` / `defineBlock` / `definePrefab` 是否沿用。
9. 2D 的坐标约定：2D 场景里 `at` 用两个数（x、y）并由内核映射到三维，还是始终写三个数。

## 15. M1 实施规格

本节是 M1 的施工说明，按它可以直接动手。凡是与前文不同的地方以本节为准；前文标为待决的事项，M1 一律按 15.1 的临时决定做，不阻塞实施。

### 15.1 M1 的临时决定

| 事项 | M1 的做法 | 以后 |
|---|---|---|
| 存储模型（6.5） | 对象式：每个实体一个普通对象。积木代码只通过 `me`、`e` 访问数据，不直接摸存储结构 | 换列式加游标时积木代码不改 |
| 界面运行时（6.8） | 自己写极小求值器，M1 只支持 `<text>` | M2 加布局与其余标签 |
| 登记方式（待决 7） | 游戏自写的积木和预制件在 `defineGame({ blocks, prefabs })` 里显式列出；用大写标签直接引用的预制件自动登记 | 再评估目录约定 |
| 系统积木放哪（待决 4） | `js/runtime/src/world/blocks/`、`world/prefabs.ts`，打进 core。系统预制件只有 `entity`；`moveTopdown`、`cameraFollow` 暂留系统 | M3 做套件机制（6.12），这两个积木迁入 `topdown` 套件 |
| 类型（待决 2） | 官方标签有准确类型；实体标签另加索引签名 `[block: string]: any`，游戏自写积木名不报错；`w.vars` 类型为 `Record<string, any>` | M2 生成 `.pot/types.d.ts` 后去掉索引签名 |
| 实体层级（待决 6） | 平的，实体标签带子节点即报错 | 再议 |
| 2D 坐标（待决 9） | 一律三个数 | 再议 |
| 变换 | `pos`、`rot`、`scale` 是实体自带字段，不是积木；第 11 节的 `transform` 在 M1 不存在 | 不变 |
| 流程 | 不做 `flow`，`s.state` 固定为 `'play'`，`s.params` 为 `{}`；写了 `flow` 报错并提示 M2 | M2 |
| 输入 | 只有本地驱动，`w.cmd(e)` 忽略 `e`，返回本地玩家的指令 | M5 按 `owner` 取 |
| 碰撞 | 只做触发重叠（球与盒），产生 `touch`；不做挡路、射线、角色移动 | M3 |
| 刚体 | 不做 | 待决 5 |
| 示例游戏 | 新建 `games/hello-tsx`，不改 `games/hello`：`hmr`、`runtime`、`state`、`devserver`、`no-eval` 等测试依赖 hello 的现有单元 | hello-tsx 稳定后再决定是否替换 |

### 15.2 文件清单

新增：

| 文件 | 内容 |
|---|---|
| `js/runtime/src/jsx-runtime.ts` | `jsx`、`jsxs`、`Fragment`、`namespace JSX` |
| `js/runtime/src/jsx-dev-runtime.ts` | `jsxDEV`、`Fragment`，再导出 `JSX` |
| `js/runtime/src/world/node.ts` | `PotNode` 类型、`isNode`、源位置格式化 |
| `js/runtime/src/world/registry.ts` | `defineBlock`、`definePrefab`、积木表与预制件表、深合并 |
| `js/runtime/src/world/tree.ts` | 树求值：展开、解析预制件、算 key 路径、校验，输出扁平的描述表 |
| `js/runtime/src/world/world.ts` | `WorldService`（`ctx.world`）：数据、挂载与对比、调度、事件、规则、指令 |
| `js/runtime/src/world/collide.ts` | 触发重叠检测 |
| `js/runtime/src/world/view.ts` | 表现：`view.enter/update/exit`、`stage`、帧末批量变换 |
| `js/runtime/src/world/ui-eval.ts` | 界面求值器 |
| `js/runtime/src/world/game.ts` | `defineGame` |
| `js/runtime/src/world/blocks/index.ts`、`world/prefabs.ts` | 系统积木与预制件（15.11） |
| `js/test/jsx.test.js`、`world-tree.test.js`、`world-diff.test.js`、`world-sim.test.js`、`world-view.test.js`、`world-hmr.test.js`、`world-builtin.test.js` | 见 15.12 |
| `games/hello-tsx/`：`manifest.json`、`tsconfig.json`、`src/plugins/game.tsx`、`data/coins.json` | 5.1 的写法；`coins.json` 复制自 hello |

修改：`runtime.ts`（安装 `WorldService`，模块表加两个 jsx 子路径）、`index.ts`（导出 `defineGame`、`defineBlock`、`definePrefab`、`Fragment` 和 World 相关类型，另以 `jsxRuntime`、`jsxDevRuntime` 两个名字导出 jsx 模块供模块表引用）、`plugins.ts`（`CORE_SERVICES` 加 `'world'`）、`js/devtools/src/loader.ts`、`js/devserver/builder.js`、各 `tsconfig.json`（均见 5.8）。`WorldService` 装在 `LoadingService` 之后、`PluginsService` 之前，并声明 `static inject = ['clock', 'state', 'input', 'scene', 'ui']`：cordis 4 里服务访问别的服务必须声明依赖，否则构造时就报错。

### 15.3 JSX 节点

```ts
export const Fragment = Symbol.for('pot.fragment')

export interface PotNode {
  type: string | typeof Fragment | Prefab | ((props: any) => PotChild)
  key: string | null            // 统一转成字符串
  props: Record<string, any>    // 子节点在 props.children，不另存
  source?: { file: string; line: number; col: number }
}
export type PotChild = PotNode | string | number | boolean | null | undefined | PotChild[]

export function jsx(type, props, key?): PotNode            // jsxs 与它相同
export function jsxDEV(type, props, key, isStatic, source, self): PotNode
```

函数只构造对象，不做别的。sucrase 的 `jsxDEV` 给出的 `source` 是 `{ fileName, lineNumber, columnNumber }`，在这里转成上面的形状。`JSX.Element` 就是 `PotNode`，`JSX.ElementChildrenAttribute` 是 `{ children: {} }`。

### 15.4 树求值

`evaluate(root, registry) → { entities: EntitySpec[], rules: RuleSpec[], stage: StageSpec | null, prefabs: Prefab[] }`，纯函数，Node 上可单测。`prefabs` 是树里以句柄直接引用的预制件（如 `<Coin />`），挂载时由 `WorldService` 补登记，这样游戏不登记也能用自己的预制件。出错时把全部错误收齐后一起抛出，`error.errors` 是逐条的列表。

逐个子节点按下列规则处理：

| 节点 | 处理 |
|---|---|
| `null`、`undefined`、`true`、`false`、`''` | 跳过 |
| 数组、不带 `key` 的片段 | 透明，子节点并入当前层 |
| 带 `key` 的片段 | 在路径上加一段 `#key`，再展开子节点 |
| 函数组件 | 路径加一段，以返回值继续展开 |
| `rule` | 生成 `RuleSpec { path, on, a, b, seconds, do, source }` |
| `stage` | 生成 `StageSpec`，一棵树只能有一个 |
| 其余小写标签，或 `definePrefab` 的返回值 | 生成 `EntitySpec` |
| 字符串、数字 | 报错：场景树里不能有文本 |

路径段的格式：有 `key` 时是 `名字:key`，没有时是 `名字#n`，`n` 是同一父层里同名节点的序号，从 0 开始；名字是标签名、预制件名或函数组件的函数名。整条路径用 `/` 连接，例如 `Level#0/coin:3`。同一棵树里路径重复即报错。

`EntitySpec` 的解析：

```ts
interface EntitySpec {
  path: string
  prefab: string                          // 预制件名
  at: [number, number, number]            // 缺省 [0, 0, 0]
  rot: [number, number, number]           // 欧拉角，度，缺省 [0, 0, 0]
  scale: [number, number, number]         // 写一个数时扩成三个
  name?: string
  tags: string[]                          // 预制件链上的 tags 与标签上的合并去重
  blocks: Record<string, Record<string, any>>   // 积木名到属性
  source?: PotNode['source']
}
```

属性按“预制件链从根到叶，最后是标签上的属性”的顺序深合并：普通对象逐字段合并，数组和其他值整个替换。每个积木最终的属性是“积木 `props` 默认值，加上述合并结果”。

积木属性的值可以是对象，也可以是 `true` 或 `false`：`true` 等同 `{}`，即加上这个积木、全部用默认值（如 `definePrefab('coin', { trigger: true })`）；`false` 或 `null` 表示去掉链上前面带来的这个积木（如 `<coin spin={false} />`）；`undefined` 不影响。其他值报错。`tags` 在预制件定义与标签上都可以写，合并去重。

校验，出错时报错信息都带 `文件:行号`：

| 情况 | 报错 |
|---|---|
| 小写标签不是登记的预制件，也不是 `rule`、`stage` | 未知的标签，列出相近的名字 |
| 属性名不是保留属性，也不是登记的积木 | 未知的积木 |
| 积木属性里有该积木 `props` 没有的字段 | 未知的字段 |
| 实体标签有子节点 | M1 不支持子节点 |
| 路径重复 | 重复的 key，提示用 `key` 或带 `key` 的片段区分 |
| 规则的 `on` 不是 `touch`、`death`、`every`，也不是合法的标识符 | 未知的事件 |

另外还校验：`at`、`rot`、`scale` 必须是三个有限数（`scale` 可写一个数）；`name` 必须是字符串；积木值必须是对象、`true`、`false` 或 `null`；`<rule>` 必须有 `do` 函数，`every` 必须有正数 `seconds`；`is` 链上的名字必须已登记且不能成环；函数组件抛出的异常记为一条错误。

### 15.5 World 数据

`WorldService` 在构造时调用 `ctx.state.define('world', { init })`，归属为 `(host)`，热重载和冷重启都靠现有的 `state` 机制保留。`state.restore` 可能换掉对象，所以内核每次进入 `fixed-update`、`update` 时都重新 `ctx.state.get('world')`，不跨帧缓存引用。

因此 `state.info()` 里会多出一条归属 `(host)` 的 `world` 条目。热重载回滚只恢复本次涉及单元拥有的 key，`world` 不在其中；回滚时旧单元重新 `apply` 并挂载，对比会把实体改回旧树的样子。

```ts
interface WorldData {
  nextId: number
  tick: number                             // 已执行的模拟步数
  seed: number                             // w.rand 的 uint32 状态
  vars: Record<string, any>
  entities: Record<string, EntityData>     // id 到实体
  mounts: Record<string, MountData>
  contacts: Record<string, true>           // 正在重叠的实体对，键为 '小id:大id'
}
interface EntityData {
  id: number
  prefab: string
  mount: string | null                     // w.spawn 生成的为 null
  path: string | null
  name?: string
  tags: string[]
  pos: Vec3; rot: Vec3; scale: Vec3
  b: BlockDataOf                           // 每个积木一个对象：属性与状态放在一起；类型见下
  spawn?: Record<string, any>              // w.spawn 的覆盖参数，用于重建
}
interface MountData {
  keys: Record<string, { id: number; dead: boolean; last: string }>   // last：上次应用的 EntitySpec 规范化 JSON
}
```

`me` 就是 `e.b[积木名]`。属性与状态放在同一个对象里，属性约定只读。`e.b` 的类型 `BlockDataOf` 是 `BuiltinBlockData & GameBlockData & { [积木名: string]: Record<string, any> }`：系统积木与声明过的套件积木按名字带类型（`e.b.moveFps.walk` 是 `number`，字段写错会报错），其余积木名照旧放行。套件在 `declare module '@pot/core'` 里扩充 `GameBlockData`，值用 `BlockMe<typeof 积木>`（即 `props & state`）。字段不写可选：实体上有没有这个积木由调用方判断，可能没有时写 `e.b.moveFps as GameBlockData['moveFps'] | undefined` 或先查 `w.matches`。游戏自写的积木没有生成数据类型（运行时的缺省值推不出 `null` 起步的状态之类的类型），要跨积木读时自己扩充。不进 `state` 的东西放在 `WorldService` 的内存表里，丢了可以重建：按积木名的实体索引、上一步的变换（插值用）、表现对象、当前规则表、事件队列。冷重启后这些表从 `WorldData` 重建。

`vars` 的合并：`defineGame` 的 `vars` 里有、`WorldData.vars` 里没有的键补上初值，已有的键保留。

冷重启时 `runtime.init` 先安装服务、后 `importJSON`，构造时 define 的 `world` 条目会被导入的整个替换（`defined` 也变回 false）。所以 `WorldService` 只在构造时 define 一次占住归属，之后一律 `get`，不保留构造时拿到的引用。

### 15.6 挂载与对比

`ctx.world.mount(tree, { id })` 求值后按 5.4 的表对比，挂载 id 缺省为调用单元的名字。对比时对每个 `EntitySpec`：

| 情况 | 处理 |
|---|---|
| 记录里没有 | 创建实体，各积木的状态取默认值，调用 `init`，记下 `last` |
| 记录里有且活着，`prefab` 变了 | 销毁后按新的创建 |
| 记录里有且活着 | 拿新旧 `last` 逐项比较：`at`、`rot`、`scale` 各自变了才写回实体；某积木的属性变了，只覆盖属性字段，状态字段不动；新增的积木加上，消失的积木去掉。然后更新 `last` |
| 记录里有，`dead` 为真 | 不动 |
| 记录里有，新树里没有 | 活着则销毁；删掉记录 |

玩法中销毁一个属于挂载的实体时，把它的记录标为 `dead`，不删除。

对比造成的销毁（`prefab` 变了、新树里没有）不是玩法事件，不发 `death`。

单元回收与重载：`mount` 通过调用单元的 `ctx.effect` 登记。单元被回收时，挂载只标记为“脱离”，实体不动；如果在下一次清扫之前同一 id 被重新挂载，就是热重载，按上表对比；否则就是单元被移除，销毁它的全部实体并删除记录。用 `w.spawn` 生成的实体不属于任何挂载，生成它的单元脱离时不清理。

已确认（读 `devtools/src/hmr.ts` 的 `reload`）：热重载事务从开始到提交或回滚全程持有 `clock.freeze()`，冻结时 `clock.tick` 在触发 `fixed-update`、`update` 之前就返回；回滚也在冻结期内。所以回收与重新 `apply` 之间不会插进任何一步，上面的做法成立，不需要额外的重载完成事件。

清扫的时机与范围：

- 清扫在 `fixed-update` 与 `update` 中先到的那一处执行。帧率高于步频时一帧可能没有 `fixed-update`，只挂在 `fixed-update` 上会让被移除单元的实体多显示若干帧。
- 冷重启（`importJSON` 带回 `mounts`）后，本次运行里还没有被挂载过的记录一律视为脱离，第一次清扫时处理。例如 manifest 去掉了某个单元，它挂的实体在冷重启后也要清掉，不能永远留在数据里。

`scene` 的重新求值不需要额外的触发机制：热重载、数据文件变化都会让 `defineGame` 生成的单元重新 `apply`，`apply` 里求值并挂载即可。

规则表按挂载 id 存在内存里，每次挂载整体替换，所以热重载后新函数下一步生效。

### 15.7 World 接口

`ctx.world` 与规则里的 `w` 是同一个对象。

```ts
interface World {
  readonly dt: number                     // clock.fixedStep
  readonly time: number                   // tick * dt
  readonly tick: number
  readonly vars: Record<string, any>
  mount(tree: PotChild, options?: { id?: string }): void
  spawn(prefab: string | Prefab, props?: SpawnProps): EntityData   // 立即加入数据，下一步起参加 step
  destroy(e: EntityData | number): void   // 延迟到本步末尾
  get(id: number): EntityData | undefined
  query(filter?: string): EntityData[]    // 省略为全部存活实体
  count(filter?: string): number
  on(event: string, filter: string, fn: Handler): () => void
  on(event: string, fn: Handler): () => void
  emit(name: string, payload?: any): void
  cmd(e?: EntityData): Cmd
  rand(): number                          // [0, 1)
  rand(min: number, max: number): number
}
interface Cmd {
  axis(name: string): { x: number; y: number }
  down(action: string): boolean
  pressed(action: string): boolean        // 本步刚按下
}
```

`SpawnProps` 与实体标签的属性相同（保留属性加积木覆盖）。`filter` 匹配实体的标签，或匹配它预制件链上的任一名字，所以 `bigCoin` 也匹配 `coin`。`w.on` 从普通单元调用时随该单元回收。`w.rand` 用 mulberry32，状态在 `seed` 里。

“待销毁”指已调用 `destroy`、还没在第 7 步应用的实体：它仍在 `entities` 里，但 `get`、`query`、`count` 都不返回它，也不再参加 `step` 和触发检测。

### 15.8 每一步

`fixed-update` 里按顺序：

1. 采样指令：按 `controls` 映射，轴读 `ctx.input.axis(名字)`，动作读 `ctx.input.key(键)`，任一键按住即为按下；`pressed` 由内核比较本步与上一步得出，不用 `ctx.input.pressed`，因为一帧可能跑零步或多步。缺省映射是 `axes: { move: 'move', look: 'look' }`、`actions: { jump: ['space'], fire: ['mouse0'] }`。
2. 记录每个实体的上一步变换（插值用）。
3. 按积木的 `order`（缺省 0，小的先，同序按登记顺序）逐个积木，对拥有它的存活实体调用 `step(me, e, w)`。
4. 触发检测（15.9），产生 `touch` 事件。
5. `every` 规则：记 `n = max(1, round(seconds / dt))`，在第 n、2n… 步触发，即本步的 `(tick + 1) % n === 0`（`tick` 在第 8 步才加一）。这样 `seconds={0.5}` 在开局 60 步里恰好触发 2 次，第 0 步不会立刻触发。
6. 处理事件队列，依次是 `touch`、自定义事件；对每个事件按规则在树里的顺序调用匹配的 `do`。
7. 应用延迟销毁，每销毁一个发 `death`，处理 `death` 规则；规则里又销毁或发事件的，回到第 6 步，最多 8 轮。超过时报错一次，丢弃队列中剩余的事件，剩余待销毁的实体直接移除（挂载记录照样标 `dead`，但不再发 `death`），保证这一步能结束。
8. `tick` 加一。

`touch` 的匹配：对实体对 `(x, y)`，规则的 `a` 匹配 `x` 且 `b` 匹配 `y` 时调用 `do(w, x, y)`；否则反过来匹配时调用 `do(w, y, x)`。实体对按 id 从小到大处理，结果确定。处理某个 `touch` 事件时，若任一方已被移除或已在待销毁中（例如同一步里前面的规则 `destroy` 了它），整个事件跳过。规则或积木抛出的异常按“来源 + 信息”去重，只打印一次（带规则的源位置），不中断这一步的其余部分。

进入 `fixed-update` 时先执行一次清扫（15.6），再从第 1 步开始。

### 15.9 触发检测

拥有 `trigger` 积木的实体参加检测。`trigger` 的属性是 `{ radius: 0.5 }` 或 `{ box: [x, y, z] }`（半边长），都乘以实体的 `scale`，中心在实体位置。检测球与球、球与盒、盒与盒（不旋转的盒）。实体数在 256 以内时两两检测，以上用格子大小为 4 的均匀网格。本步重叠且不在 `contacts` 里的实体对产生 `touch` 并加入 `contacts`；不再重叠或已销毁的实体对从 `contacts` 删除。

### 15.10 表现

在 `update` 里，`ui` 之前：

1. 应用 `stage`：与上次应用的值比较，变了才调用 `ctx.scene.background`、`ctx.scene.light`、相机的 `position` 与 `lookAt`。`stage` 的属性：`background`（颜色）；`sun`，写成欧拉角数组时为平行光的旋转、强度 1，写成 `{ rot, intensity, color }` 时逐项指定；`camera: { at, look }`。平行光对象由 `WorldService` 持有，`sun` 变了时先销毁旧的再建。
2. 新出现的实体，对它的每个积木调用 `view.enter(me, e, ctx, w)`，返回的场景对象（一个、数组或空）记在内存表里，并记下每个对象创建时的缩放。消失的实体，先调 `view.exit`，再销毁它的场景对象。积木定义对象被替换（热重载）时，对拥有它的实体重做 `exit` 与 `enter`。
3. 调用各积木的 `view.update(me, e, objs, ctx, w)`。
4. 变换同步：`enter` 返回的对象都跟随实体。位置为上一步与本步按 `ctx.clock.fixedAlpha` 线性插值，旋转为两个四元数球面插值，缩放为实体缩放乘以对象创建时的缩放。所有对象写进一个复用的 `Float32Array`（每个 10 个数），一帧只调用一次 `ctx.scene.setTransforms`。

欧拉角与 `scene.spawn` 的 `rotation` 用同一约定，换算函数优先用 `scene.ts` 现有的，没有就新增并加测试。表现对象不经调用单元的 `ctx.effect`，由 `WorldService` 自己管，单元重载时不会被误回收。

实施时补充的约定（M1）：

- 表现由 `WorldService` 自己的 `update` 处理器驱动（先清扫，再表现）。`WorldService` 装在 `PluginsService` 之前，它的处理器先于游戏单元的 `update`，所以自然在 `ui` 之前。
- `view.enter`、`update`、`exit` 收到的 `ctx` 是 `WorldService` 构造时的 ctx，用它 `scene.spawn` 的对象生命周期归内核，不随单元回收；`scene.objects` 里的展示归属改记为实体所属挂载的单元（`w.spawn` 的实体记为 `(world)`，平行光记为给出 `stage` 的单元），`pot query objects game` 能查到；实体消失或积木定义被替换时，`exit` 之后由内核逐个 `destroy`。积木定义没变（例如只改了 `game.tsx`，积木在别的模块里）时对象保留，不重建。这个 ctx 能用的服务是 World 声明 inject 的那些：`clock`、`state`、`input`、`scene`、`ui`、`audio`、`gfx`、`data`（后三个是 M3.5 第 5 步加的，见 19.5）。
- 跟随实体的对象位置与实体位置相同，不保留创建时的位置偏移；需要偏移的效果在 `view.update` 里自己摆放、不要从 `enter` 返回。
- `sun` 写成对象时缺省 `rot: [50, -30, 0]`、`intensity: 1`、`color: '#ffffff'`；`stage` 去掉 `sun`（或整个 `stage`）时平行光销毁，背景与相机保持最后一次的值。`camera` 的 `at`、`look` 任一变化时两者一起重新应用（`lookAt` 依赖位置）。
- 欧拉角换算新增在 `scene.ts`：`eulerToQuaternion`（`q = qY * qX * qZ`，即 Unity 的 `Quaternion.Euler`）与 `slerpQuaternion`（取短弧）。
- 积木属性被挂载对比改了（热重载改了 `<coin shape={{ color }}>`、改了预制件定义）时，也对该实体重做 `exit` 与 `enter`，否则 `shape` 这类只在 `enter` 里读属性的积木看不到新值。判据是 `WorldService` 的内存表 `revision(id)`：对比改动已有积木的属性时加一，表现记下 `enter` 时的值，不同就重建。只按实体计，一个积木改了，该实体的全部表现对象都重建。玩法里 `step` 改 `me` 的字段不算，需要逐帧反映的积木在 `view.update` 里自己读。

### 15.11 积木、预制件、界面、defineGame

```ts
interface BlockDef<P extends object, S extends object> {
  name: string
  about: string
  props?: P
  state?: S
  order?: number
  init?(me: P & S, e: EntityData, w: World): void
  step?(me: P & S, e: EntityData, w: World): void
  view?: {
    enter?(me: P & S, e: EntityData, ctx: Context, w: World): SceneObject | SceneObject[] | void
    update?(me: P & S, e: EntityData, objs: SceneObject[], ctx: Context, w: World): void
    exit?(me: P & S, e: EntityData, objs: SceneObject[], ctx: Context, w: World): void
  }
}
function defineBlock<P, S>(def: BlockDef<P, S>): BlockDef<P, S>
function definePrefab(name: string, def: { is?: Prefab | string; tags?: string[]; [block: string]: any }): Prefab
```

`definePrefab` 的返回值是一个可调用的函数 `(props) => PotNode`，函数上带 `prefab`（名字）、`def`（定义）和一个标记，`tree.ts` 靠标记识别。做成函数而不是普通对象 `{ name, def }`，是因为 TSX 的大写标签 `<Coin />` 要求标签类型可调用，否则过不了类型检查；`tree.ts` 不会调用它，只读 `prefab` 与 `def`。名字必须是小写开头的驼峰标识符（与小写标签同名，`<coin>` 与 `<Coin>` 指同一个预制件）。`is` 可以写预制件句柄，也可以写已登记的预制件名。登记时游戏的同名积木、预制件覆盖系统的，撤销登记（热重载卸载游戏单元）后露出系统的；同 `order` 的积木按名字第一次登记的先后执行，重新登记不改变先后。

M1 的系统积木：`shape`（`kind` 为 cube、sphere、plane、cylinder 等 `scene.spawn` 支持的形状，`color`，`scale`）、`spin`（`speed`，度每秒，绕 y 轴）、`moveTopdown`（`speed`，读 `move` 轴，写 `pos` 的 x、z）、`trigger`（15.9）、`lifetime`（`seconds`，到时销毁）、`projectile`（`speed`、`dir`）、`cameraFollow`（`offset`，在 `view.update` 里移动相机）、`light`（点光源）。其中 `moveTopdown`、`cameraFollow` 带玩法口味，按 6.12 本属 `topdown` 套件，M1 没有套件机制所以暂留系统，M3 迁出。

M1 的系统预制件只有 `entity`（空）。第 3 版曾内置 `player`、`coin`、`ground`、`wall`、`bullet`，它们带玩法和外观口味（`player` 绑定俯视角移动，`coin` 是黄色转圈小球），不符合 6.12 的准入条件，已移除：hello-tsx 自己定义 `player` 和 `coin`，地面写成 `<entity shape={{ kind: 'plane' }} />`。

界面求值器：`ui(w, ctx.ui)` 每帧在表现之后调用，返回的树里只认片段、数组、函数组件和 `<text>`。`<text>` 的子节点里的字符串和数字拼成一行；`at` 是九宫格位置名（`top-left`、`top`、`top-right`、`left`、`center`、`right`、`bottom-left`、`bottom`、`bottom-right`）或像素坐标 `[x, y]`，九宫格离屏幕边缘 16 像素；`size`、`color`、`bold` 原样传给 `ctx.ui.text`，对齐方式由 `at` 推出。其他标签报错，同一个标签只报一次。实现为 `createUIRenderer(onError)`（`world/ui-eval.ts`），返回 `(tree, ui) => void`，求值器自带去重表；`defineGame` 每个单元建一个。`<text>` 缺省 `at` 为 `top-left`；九宫格的锚点是去掉 16 像素边距后的矩形的角、边中点和中心，水平对齐依次为 left、center、right，垂直为 top、middle、bottom；`[x, y]` 为左上对齐。数组里的 `null`、`false` 忽略；直接写在树里（不在 `<text>` 里）的字符串报错。

`defineGame(def)` 返回 `{ apply(ctx) }`，不设 `name`，由加载器按文件名命名。`apply` 依次：登记 `blocks`、`prefabs`；合并 `vars`；以 `s = { state: 'play', params: {}, data: ctx.data }` 求值 `scene` 并 `ctx.world.mount`；有 `ui` 时 `ctx.on('update', ...)` 每帧求值界面。登记和 `on` 都随单元回收。

实施时补充的约定（M1）：

- 文件：系统积木都在 `world/blocks/index.ts`（导出 `BUILTIN_BLOCKS`），系统预制件在 `world/prefabs.ts`（`BUILTIN_PREFABS`，只有 `entity`），`defineGame` 在 `world/game.ts`，标签类型在 `world/types.ts`。`WorldService` 构造时把它们登记在栈底，不随任何单元撤销。
- 系统积木的缺省值：`shape { kind: 'cube', color: '#ffffff', scale: 1 }`，`enter` 时 `scene.spawn`，名字取实体的 `name`，没有就取预制件名；`spin { speed: 90 }`，写 `rot[1]` 并对 360 取模；`moveTopdown { speed: 5 }`，读 `w.cmd(e).axis('move')`；`trigger { radius: 0.5, box: null }`；`lifetime { seconds: 2 }`，状态 `age` 按 `w.dt` 累加，到时 `w.destroy(e)`；`projectile { speed: 10, dir: [0, 0, 1] }`，`dir` 为世界方向、内部归一化；`cameraFollow { offset: [0, 12, -10] }`，在 `view.update` 里按插值后的位置摆相机并 `lookAt` 实体，晚于 `stage` 的相机，所以两者都写时跟随生效；`light { color: '#ffffff', intensity: 1, range: 10 }`，`enter` 时建点光源。
- 预制件的触发半径：`trigger { radius: 0 }` 表示按实体中心点判定。hello-tsx 的玩家用它，与 hello 的“玩家中心进入金币 0.8 米内即拾取”一致。
- `defineGame` 也设置 `controls`（`w.setControls`），撤销时只在当前映射仍是自己设的情况下恢复默认（热重载新旧单元先后不定）。`w.controls` 读当前映射。
- `flow` 在 M1 传了就报错（“M1 还不支持”），不静默忽略；`scene`、`ui` 不是函数、`prefabs` 不是 `definePrefab` 的结果时同样在 `defineGame` 调用处报错。
- `ui` 函数本身抛错时，报一次（同一信息连续出现不重复），该帧不画；求值器内部的报错走 `createUIRenderer` 的去重。日志都用 `world` 记录器。
- `JSX.IntrinsicElements` 给出 `entity`、`stage`、`rule`、`text` 的属性类型；实体标签的属性是六个保留属性加八个系统积木的可选覆盖（对象、`true`、`false`、`null`），另有索引签名放行游戏自写的积木和按名字登记的预制件标签（M2 由 `.pot/types.d.ts` 收紧）。游戏的预制件推荐写成大写句柄，类型直接来自 `definePrefab`。`rule` 的 `do` 统一为 `(w, ...args: any[]) => unknown`：按 `on` 区分签名的联合类型会让箭头函数参数失去上下文类型，在 `noImplicitAny` 下报错。

### 15.12 测试与验收

测试放在 `js/test/`，用 `helpers.js` 的 `startGame(files)`、`frames`、`run` 和 `MockEngine`，单元源码以 `.tsx` 文件放进 `files`。`MockEngine` 没有注入轴的口子就加一个。

| 文件 | 覆盖 |
|---|---|
| `jsx.test.js` | 节点形状、`Fragment`、`key` 转字符串、`jsxDEV` 的源位置；5.8 的五个转译用例经加载器加载后运行正确；`TRANSPILER_ID` 已改 |
| `world-tree.test.js` | 预制件继承与深合并；`scale` 扩成三个数；路径格式与重复报错；15.4 校验表的每一行，报错带行号 |
| `world-diff.test.js` | 15.6 表的每一行；`at` 未变时实体位置不被拉回；`dead` 的实体不重建；`vars` 合并 |
| `world-sim.test.js` | `moveTopdown` 在注入轴后移动；`touch` 规则销毁金币并加分；`death`、`every`、自定义事件；第 7 步的轮数上限；同一输入跑两次 World 完全相同 |
| `world-view.test.js` | 实体出现与消失时场景对象创建与回收；一帧只调用一次 `setTransforms`；`stage` 不变时不重复调用 |
| `world-hmr.test.js` | 改 `game.tsx` 后：吃掉的金币不回来、玩家位置保留、`vars` 保留、新规则生效；改金币坐标后金币移动；从 manifest 去掉单元后实体全部销毁；`exportJSON` 后冷重启 World 一致；另：改预制件属性后表现重建。manifest 变化在 Runner 里由 C# 冷重启，测试以“导出状态、换 manifest 冷启动”模拟 |
| `world-builtin.test.js` | 系统积木与 `entity` 已登记，第 3 版的 `player`、`coin` 等不再内置；`shape`、`spin`、`projectile`、`lifetime`、`cameraFollow`、`light` 的行为；游戏同名覆盖与撤销后露出系统的；`controls` 生效与撤销 |

另在 `devserver.test.js` 里加一例：`buildRelease` 一个含 `.tsx` 的游戏，产物能在 Node 宿主上跑起来。实施时直接构建 `games/hello-tsx`：检查 bundle 里 `@pot/core/jsx-runtime` 保持为外部引用，不带加载器启动后朝第一个金币走，界面从“得分 0”变为“得分 1”。

tsconfig 的补充（实施时发现）：各游戏和模板的 `tsconfig.json` 用 `extends` 继承 `js/tsconfig.json`，`jsx`、`jsxImportSource` 随之继承；但 `paths` 会被游戏自己的 `paths` 整体覆盖，所以游戏的 `paths` 必须把 `@pot/core/jsx-runtime` 和 `@pot/core/jsx-dev-runtime` 两项都写上，路径相对游戏目录。现有的 hello、saltline、shaders 和模板一并补齐，没有 `.tsx` 的游戏不受影响。

M1 验收：`npm test` 全部通过（含原有用例）；`pot check games/hello-tsx` 通过；`games/hello-tsx` 在 Runner 里可玩，行为与 hello 相同；报告 hello-tsx 与 hello 的源码字节数对比。

### 15.13 实施顺序

1. jsx 运行时与转译链（5.8），`jsx.test.js` 通过。
2. `registry.ts`、`tree.ts`，`world-tree.test.js` 通过。这两步不依赖运行时，可以先在 Node 上完成。
3. `WorldService` 的数据、挂载与对比、调度、事件、规则、指令、触发检测，`world-diff`、`world-sim` 通过。
4. 表现与界面求值器，`world-view` 通过。
5. 系统积木与预制件、`defineGame`，`world-hmr` 通过。
6. `games/hello-tsx`、各 `tsconfig`、发布构建，跑全量 `npm test` 与 `pot check`。

## 16. M2 实施规格

本节是 M2 的施工说明。凡与前文不同的地方以本节为准。M2 分成两半：前一半让游戏能写流程和像样的界面（16.2 到 16.5），后一半给 AI 配齐不开 Runner 就能查、改、测的工具（16.6 到 16.10）。

### 16.1 M2 的临时决定

| 事项 | 决定 | 理由 |
|---|---|---|
| 界面运行时（待决 1） | 继续用自己写的求值器，加布局 | M1 的求值器已证明够用；布局是纯计算，不需要保留节点 |
| 类型给法（待决 2） | 生成。`pot check`、`pot types` 在 Node 宿主上加载游戏后写 `.pot/types.d.ts` | 游戏不用手写声明；生成物不入库 |
| 焦点导航 | 只做键盘：Tab、Shift+Tab、方向键、Enter、空格、Esc | 低层还没有手柄（第 10 节），手柄导航随手柄一起做 |
| 输入框 | 只做桌面键盘（Unity `Input.inputString`）；手机软键盘不在 M2 | 软键盘要走 `TouchScreenKeyboard`，交互与桌面不同，单独做 |
| 图片 | `<image src>` 的 `src` 是低层的 `Texture` 对象（画布、文字贴图、`scene.texture` 的结果） | 外部图片文件加载属于第 10 节的资源加载，不在 M2 |
| `pot test` 的输入 | 测试脚本直接给指令（轴、动作、界面事件），不经过键位映射；也能从 Runner 录制 | 指令是 World 的输入（6.6），绕开键位才可复现 |
| 无画面检查用的宿主 | 新增 `js/devserver/headless.js`，提供无画面的 `Engine` | `pot check`、`pot blocks`、`pot test`、`pot types` 共用；测试里的 `MockEngine` 不挪到产品代码 |
| 验收方式 | 本次由实施者写两个示例游戏验证（16.11）；“AI 只凭 Skill 写出游戏”的盲测留给用户另开会话或授权子智能体做 | 实施者看过全部实现，自己写不算盲测 |

### 16.2 流程

```ts
flow?: {
  start: string
  states: Record<string, {
    on?: Record<string, string>      // 事件名 → 目标状态
    pause?: boolean                  // 暂停状态：进出都不重建场景，模拟暂停
    enter?: (w: World) => void       // 进入后调用（场景已重建），可在这里重置 vars
  }>
}
```

- World 数据加一项 `flow: { state, params, base }`，存在 `state` 里，热重载、冷重启都保留。`base` 是最近一个非暂停状态，`scene` 按它求值；不写 `flow` 时 `state` 与 `base` 都是 `'play'`，与 M1 相同。
- `w.flow` 只读，给出 `state`、`params`、`base`。`w.goto(name, params?)` 请求切换；名字不在 `states` 里时报错。
- 事件触发切换：自定义事件（`w.emit`、界面事件）在规则和 `w.on` 处理完之后，查当前状态的 `on`，有映射就 `goto`。事件的 `payload` 是普通对象时作为 `params`，否则不带 `params`。`touch`、`death`、`every` 不参与。
- 切换在当前步的第 7 步之后统一应用；不在步内调用时（例如普通单元里）到下一步开始时应用。一步里多次 `goto` 以最后一次为准。
- 应用规则：
  - 目标是暂停状态：只改 `state`、`params`，不动场景。
  - 当前是暂停状态、目标是 `base`、且没带 `params`：恢复，不动场景。
  - 其他情况都是“进入”：`state`、`base` 设为目标，`params` 设为传入值（缺省 `{}`）；销毁 `w.spawn` 生成的实体，清空接触表；游戏挂载的 key 记录清空、实体销毁（不标 `dead`），再以新状态求值 `scene` 并挂载；最后调用 `enter`。其他单元用 `ctx.world.mount` 挂的子树不受影响。
  - 例外：标签上写了 `keep` 的实体（M3.5 第 8 步加）保留记录与实体，重新挂载时照常按 key 对比：新状态的场景里还有它就只更新变了的属性（状态不动），没有了才删。用于每个状态都有、重建又贵的布景（关卡几何、环境、后处理链），以及大量静态碰撞盒。
- 暂停状态下每一步只做第 1 步（采样指令）和第 6、7 步（事件、延迟销毁），积木 `step`、触发检测、`every` 都不跑，`tick` 不加一。表现照常画，插值的上一步变换等于当前值。
- 热重载后 `flow` 定义变了、当前状态不存在时，记一条警告并进入 `start`。
- `flow` 由 `defineGame` 交给 `WorldService.setFlow`，撤销规则与 `controls` 相同。一个 World 同时只能有一个 `flow`，第二个设置者报错。

### 16.3 界面：参数、事件与本地状态

`ui` 的签名改为 `(w, ui: GameUI) => 树`（M1 的第二个参数是 `ctx.ui`，改动不兼容，M1 示例没有用到它）：

| 成员 | 说明 |
|---|---|
| `ui.width`、`ui.height` | 屏幕尺寸 |
| `ui.local` | 界面本地状态，普通对象。存在 `state` 里（键 `ui:<单元名>`，归该单元），热重载与冷重启保留，不属于 World，不进录像 |
| `ui.emit(name, payload?)` | 发界面事件。进入下一步的指令，在那一步的第 6 步按自定义事件分发，所以能被录制、回放 |
| `ui.focused` | 当前焦点控件的 key 路径，没有时为 `null` |
| `ui.draw` | 原始的 `ctx.ui`，逃生口：在树之后画任意即时模式内容 |
| `ui.data` | 数据文件，与 `scene` 的 `s.data` 相同（第 7 步补充，16.15） |
| `ui.input`、`ui.audio` | 原始的 `ctx.input`、`ctx.audio`（M3.5 第 9 步补充）：与 `draw` 一样是表现层的逃生口，用来做按键快捷键（Esc）、失焦暂停、鼠标锁定、按钮音效。要改 World 仍只能经 `ui.emit` |

界面里的回调（`onPress`、`onChange`、`onSubmit`）只应改 `ui.local` 或调 `ui.emit`，不直接改 World。M2 不强制，`pot check` 也不查，写进 Skill 的规矩里。

界面树里节点的身份用与场景树相同的 key 路径（5.4），焦点、滚动位置、按下状态都按路径记。`map` 出来的列表要写 `key`。

### 16.4 界面：标签与布局

通用属性（所有界面标签）：

| 属性 | 含义 |
|---|---|
| `at` | 只对顶层节点有效：九宫格位置名或 `[x, y]`，缺省 `top-left`；九宫格离屏幕边缘 16 像素 |
| `w`、`h` | 像素，或 `'50%'` 这样相对父容器内容区的百分比；不写为内容尺寸 |
| `grow` | 主轴上分剩余空间的权重，缺省 0 |
| `pad` | 内边距，数或 `[上下, 左右]` 或 `[上, 右, 下, 左]` |
| `hidden` | 为真时不占位、不绘制 |

容器属性（`row`、`column`、`panel`、`scroll`）：`gap`（缺省 0，`panel` 为 8）、`align`（交叉轴 `start`、`center`、`end`、`stretch`，缺省 `start`）、`justify`（主轴 `start`、`center`、`end`、`between`，缺省 `start`）。

| 标签 | 属性 | 说明 |
|---|---|---|
| `<column>`、`<row>` | 容器属性 | 纵向、横向排列，本身不画东西 |
| `<panel>` | 容器属性；`bg`（缺省 `'#1a1d26e6'`）、`border`、`radius`（缺省 8） | 纵向排列，带底色，缺省 `pad` 12 |
| `<text>` | `size`（16）、`color`、`bold`、`wrap`、`align`（`left`、`center`、`right`，在自身宽度内） | 子节点里的字符串和数字拼起来；`wrap` 需要确定的宽度（`w` 或父容器 `stretch`） |
| `<button>` | `emit`、`payload`、`onPress`、`disabled`、`size`、`color`、`bg`、`w`、`h` | 点击或焦点上按 Enter、空格时：有 `emit` 就 `ui.emit(emit, payload)`，再调 `onPress`。子节点是文字 |
| `<bar>` | `value`、`max`（1）、`color`、`bg`、`w`（120）、`h`（10）、`radius` | 进度条 |
| `<image>` | `src`（`Texture`）、`w`、`h`、`fit`（`fill`、`contain`、`cover`）、`tint`、`radius` | 不写宽高时用贴图尺寸 |
| `<scroll>` | 容器属性；`h` 必填 | 纵向滚动，内容超出时裁剪；滚轮和拖动滚动；位置按路径记在 `ui.local` |
| `<input>` | `value`、`onChange`、`onSubmit`、`placeholder`、`w`（200）、`size`、`max` | 单行输入框，受控：显示 `value`，键入时以新值调 `onChange`；Enter 调 `onSubmit` |
| `<slider>` | `value`、`min`（0）、`max`（1）、`step`（范围的 1/20）、`onChange`、`w`（200）、`h`（20）、`color`、`bg` | 滑块（M3.5 第 9 步补充）：可获得焦点；按下后拖动按鼠标横坐标取值，焦点上左右方向键按 `step` 增减；值变了才调 `onChange` |
| `<canvas>` | `w`、`h`、`draw(d, box)` | 自绘区（M3.5 第 9 步补充）：在布局里占位，按树的顺序调 `draw`，`d` 为 `ctx.ui`，`box` 为 `{ x, y, w, h, alpha }`（`alpha` 为累乘后的 `opacity`，自己乘到颜色上）。不参与命中检测。罗盘、准星、渐变遮罩这类排不出来的东西用它 |

M3.5 第 9 步补充：`<text>`、`<button>` 加 `weight`（字重 100 到 900，优先于 `bold`）、`spacing`（字距，单位 em）、`shadow`（1 像素投影），量字时一并计入；`<button>` 加 `border`（同 `panel`）、`hoverBg`（悬停时的底色，缺省为在 `bg` 上叠一层白）、`onHover`（指针移入时调一次）。通用属性加 `opacity`（0 到 1，乘到自身与全部子孙的绘制上）。

布局是弹性布局的子集，每帧两遍：自底向上量内容尺寸，自顶向下分配位置。顶层节点各自独立排布在屏幕上。没有换行、绝对定位子节点、`z` 序（后画的在上）。

交互：命中检测用本帧布局。按钮在“按下与抬起都在它上面”时触发；`disabled` 的不响应、画成半透明。焦点控件是按钮和输入框，按树的顺序排；Tab、方向键移动焦点，点击输入框获得焦点，Esc 取消焦点。没有焦点时，Enter 和方向键不被界面占用，照常进入指令。

界面标签和场景标签的名字不重叠。界面树里出现实体标签、`rule`、`stage`，或场景树里出现界面标签，都报错并指出放错了树。

### 16.5 低层补齐

| 能力 | JS | 宿主命令与 C# |
|---|---|---|
| 裁剪 | `ui.clip(x, y, w, h)`、`ui.unclip()`，可嵌套，取交集 | 新命令 `c`（压栈）与 `C`（出栈）；`PotUI.cs` 用 `GUI.BeginClip` 加平移矩阵，保持坐标为屏幕坐标 |
| 图片 | `ui.image(tex, x, y, w, h, { tint, radius, uv })` | 新命令 `i`：贴图 id、颜色、圆角、uv 矩形；`PotUI.cs` 按 id 取贴图（与材质贴图同一张表） |
| 文字输入 | `ctx.input.text()`：本帧键入的字符串，退格为 `\b`，回车为 `\n` | `Engine.textInput()`，C# 读 `Input.inputString` |

`MockEngine` 同步加这三项，测试能断言裁剪和图片命令、注入键入的文字。

### 16.6 树视图与 `pot query world`

- `WorldService` 记下每个挂载最近一次求值的树视图：每个实体、规则、`stage` 一条，含 key 路径、标签名、属性（函数显示为 `"[function]"`）、源位置。只在开发工具查询时生成 JSON，平时只保存求值结果的引用。
- devtools 新增查询：`query world` 返回 `tick`、`flow`、`vars`、实体列表（id、预制件、路径、位置、积木数据）；`query world <筛选>` 按标签或预制件筛选；`query tree [挂载]` 返回树视图。CLI 为 `pot query world [筛选]`、`pot query tree [挂载]`，MCP 加同名参数。

### 16.7 运行期补丁与覆盖层

- 覆盖层文件 `data/overrides.json`：`{ "<挂载 id>": { "<key 路径>": { 属性补丁 } } }`。补丁的写法与标签属性相同：`at`、`rot`、`scale`、`name`、`tags` 整体替换，积木名对应的对象按字段合并，`false` 去掉积木。
- `defineGame` 挂载时读覆盖层（经 `ctx.data`，改文件即热重载），`WorldService.mount` 在求值之后、对比之前把补丁叠到对应路径的实体描述上。对不上的路径记一条警告（只记一次）。
- `pot world set <key 路径> <补丁 JSON> [--mount game] [--save]`：不带 `--save` 时只在运行期叠加（存在内存表里，下一次挂载时一并叠加，冷重启后丢失），立即触发一次重新挂载；带 `--save` 时由 Dev Server 写进游戏目录的 `data/overrides.json`（与已有内容深合并），再由文件变化触发热重载。游戏来自 `.potg` 或网址时 `--save` 报错。
- `pot world clear [--save]` 清掉运行期补丁（`--save` 同时清空文件里该挂载的部分）。

### 16.8 `pot blocks`

- 在无画面宿主上加载游戏（不需要 Runner），从登记表列出积木和预制件，再加上静态的界面标签表和内置节点（`stage`、`rule`）。
- 每项给出：名字、层（`system`、`game`，M3 起有套件名）、一句话说明、属性及缺省值；积木另给 `state` 字段，预制件另给继承链、标签和积木组合。`definePrefab` 的定义里新增可选的 `about` 字段。
- `pot blocks` 列出全部（每项一行）；`pot blocks <关键字>` 按名字和说明过滤；`pot blocks --name <名字>` 输出单项的完整 JSON。MCP 工具 `pot_blocks` 参数相同。
- 不在游戏目录下运行时只列系统级的。

### 16.9 `pot check` 的求值校验与类型生成

`pot check` 在 tsc 之后加一步：在无画面宿主上加载游戏的源码，启动，推进 2 个固定步并画一帧界面，收集：

- 启动失败的单元（`runtime.failures`）；
- `world` 记录器的错误（树求值、规则、积木、界面求值），带 `文件:行号`；
- 告警：`map` 产生的实体或界面节点没写 `key`（求值时数组里的节点缺 `key` 即记，路径仍用序号）；覆盖层里对不上的路径。

错误使 `ok` 为假，告警放在 `warnings` 里不影响 `ok`。之后写 `.pot/types.d.ts`：

```ts
// 由 pot check 生成，不要手改
import type { Over } from '@pot/core'
declare module '@pot/core' {
  interface GameBlockProps {
    jumps?: Over<{ height: number }>
  }
  interface GameVars {
    score: number
  }
}
export {}
```

- 积木属性的类型由 `props` 缺省值推出：数、字符串、布尔照搬；三个数的数组为 `Vec3`，其他数组为元素类型的数组；普通对象递归；`null` 为 `any`。
- `vars` 的类型由合并后的 `w.vars` 推出，规则写法同上。
- `@pot/core` 里新增空接口 `GameBlockProps`、`GameVars` 和类型 `Over`；`EntityProps` 继承 `GameBlockProps`，`World` 的 `vars` 类型为 `GameVars & Record<string, any>`（后来改为 `VarsOf`：生成过类型时就是 `GameVars`；`World` 的范围见 19.3 F）。实体标签的索引签名在 M2 保留，等套件的类型方案（6.12）一起收紧。
- 游戏模板和示例的 `tsconfig.json` 的 `include` 加 `.pot/*.d.ts`。`.pot/` 不入库。
- `pot types <游戏目录>` 只做生成这一步。

### 16.10 `pot test` 与录制

测试脚本放在游戏的 `tests/*.json`：

```json
{
  "name": "吃到第一个金币",
  "steps": 120,
  "input": [
    { "at": 0, "axis": { "move": [0.83, 0.55] } },
    { "at": 45, "axis": { "move": [0, 0] } },
    { "at": 50, "emit": "pause" },
    { "at": 51, "down": ["fire"] },
    { "at": 52, "up": ["fire"] }
  ],
  "expect": { "vars": { "score": 1 }, "count": { "coin": 4 }, "flow": "play", "hash": "可选" }
}
```

- `pot test [游戏目录] [--update]`：在无画面宿主上从空存档启动游戏，按脚本逐步推进。`input` 里 `at` 是步号，`axis` 设置并保持轴的值，`down`、`up` 设置动作，`emit` 发界面事件。运行中出现任何错误日志、`expect` 不符、启动失败，该脚本失败。
- `hash` 是 World 数据（去掉 `contacts`）规范化 JSON 的 FNV-1a 值；`--update` 把当前值写回脚本。
- 没有 `tests/` 时跑一个冒烟脚本：无输入推进 300 步，没有错误即通过。
- 指令注入：`WorldService.setCommandSource(fn)` 接管第 1 步的采样，`fn(tick)` 返回 `{ axes, down, events }`；不设时照常从 `ctx.input` 采样。
- 录制：`pot record start`、`pot record stop <文件>`。Runner 侧从开始那一步起记下每一步的指令，停止时只保留变化点，写成上面的格式（`steps` 为录制的步数，`expect` 填停止时的 `vars`、`flow` 和 `hash`）。录制从 `pot restart --reset` 之后开始才可复现，`pot record start --reset` 会先做这一步。

### 16.11 Skill、模板与示例

- Skill 主文件加一节“高层写法”：五条规矩、界面回调的规矩、查询顺序（`pot blocks` → 写 → `pot check` → `pot test` → Runner）。标签与流程的细节放 `references/world.md`，主文件不罗列积木。
- 游戏模板改为高层写法：`src/plugins/game.tsx`、`tests/smoke.json`、`AGENTS.md`（五条规矩和命令，指向 Skill）。原来的低层模板保留为 `templates/game-lowlevel/`。
- `games/hello-tsx` 加流程：标题（开始按钮）、进行中（Esc 暂停）、暂停（继续、回标题）、全部吃完进入结算（得分、再来一局）。`tests/` 放一个吃金币的脚本。
- 新增 `games/quiz-tsx`，以界面为主：标题页输入名字，问题来自 `data/questions.json`，每题四个按钮、进度条，答完显示成绩和可滚动的答题回顾。场景只有背景。覆盖 `panel`、`row`、`column`、`button`、`bar`、`scroll`、`input`、`text wrap` 和焦点导航。

### 16.12 文件清单

新增：`js/runtime/src/world/flow.ts`（流程定义校验与应用）、`world/ui-layout.ts`（量尺寸与排布）、`world/ui-tags.ts`（各界面标签的量、画、交互，以及 `pot blocks` 用的界面标签表）、`world/inspect.ts`（树视图、登记表导出、类型生成、World 哈希）、`js/devserver/headless.js`（无画面宿主与“加载游戏”）、`js/devserver/gametest.js`（`pot test`）、`games/quiz-tsx/`、`skills/pot-game-dev/references/world.md`、`templates/game-lowlevel/`。

修改：`world/world.ts`（流程、界面事件、指令源、覆盖层、运行期补丁、树视图）、`world/game.ts`（`flow`、`GameUI`、覆盖层）、`world/ui-eval.ts`（改为布局版）、`world/tree.ts`（`map` 缺 `key` 告警、放错树的报错）、`world/types.ts`（界面标签类型、`GameBlockProps`、`GameVars`、`Over`）、`registry.ts`（`definePrefab` 的 `about`）、`ui.ts`、`input.ts`、`host.ts`、`PotUI.cs`、`PotInput.cs`（或 `PotHost` 的引擎接口所在处）、`js/devtools/src/agent.ts`（`query world`、`query tree`、`world`、`record`）、`js/devserver/cli.js`、`mcp.js`、`server.js`（`--save` 写文件）、`builder.js`（`checkGame` 加求值校验与类型生成）、`js/test/helpers.js`（`MockEngine` 加三项）、`games/hello-tsx/`、Skill 与模板。

### 16.13 测试

| 文件 | 覆盖 |
|---|---|
| `world-flow.test.js` | 进入状态时场景重建、`spawn` 的实体被清、`enter` 被调用；暂停状态不重建、模拟暂停、`tick` 不走；恢复与“带参数进入”的区别；事件映射切换；一步多次 `goto` 取最后一次；热重载与冷重启保留流程状态；当前状态被删掉时回到 `start` |
| `ui-layout.test.js` | 行列的内容尺寸、`gap`、`pad`、`grow`、`align`、`justify`、百分比、`hidden`；九宫格顶层定位；`wrap` 文字的高度 |
| `ui-tags.test.js` | 各标签的绘制命令；按钮的按下抬起判定、`disabled`、`emit` 进入下一步并触发流程切换；焦点导航；输入框键入、退格、回车；滚动的裁剪与滚轮；`ui.local` 热重载后保留；放错树的报错 |
| `world-tools.test.js` | 树视图；覆盖层与运行期补丁；对不上的路径告警；`map` 缺 `key` 告警；类型生成的内容；World 哈希对同一输入稳定 |
| `devserver.test.js` 增补 | `pot check` 报出树求值错误与告警并生成类型文件；`pot blocks` 列出系统与游戏的积木；`pot test` 跑通 hello-tsx 的脚本、改坏后失败、`--update` 写回哈希；`world set --save` 写文件 |

M2 验收：`npm test` 全部通过（原有的 pot_gfx 一致性用例除外，它在 M1 之前就失败）；`pot check`、`pot test` 对 hello-tsx 和 quiz-tsx 通过；两个游戏在 Runner 里实机可玩，焦点导航和输入框可用；报告两个游戏的源码字节数。

### 16.14 实施顺序

1. 流程（16.2），`world-flow` 通过。
2. 低层补齐（16.5）：JS、`MockEngine`、C#，重建 Runner 实测三条新命令。
3. 界面参数、布局与标签（16.3、16.4），`ui-layout`、`ui-tags` 通过。
4. 树视图、覆盖层、运行期补丁、`pot query world`、`pot world set`（16.6、16.7）。
5. 无画面宿主、`pot blocks`、`pot check` 的求值校验与类型生成（16.8、16.9）。
6. `pot test` 与录制（16.10）。
7. hello-tsx 的流程、quiz-tsx、Skill 与模板（16.11），Runner 实测，跑全量测试。

### 16.15 实施时补充的约定

按实施顺序记录，与上文不一致的以这里为准。

- 流程（第 1 步）：World 数据里的 `flow` 另存 `baseParams`（`base` 的参数），暂停状态的 `params` 不覆盖它；“进入”清理的是 `flow` 所属单元的挂载（挂载 id 即单元名）。同一单元实例重复挂载（流程切换时）沿用已注册的回收，不重复登记。
- 低层（第 2 步）：`unclip` 的命令是 `C` 加一个空字段（C# 跳过长度小于 2 的记录）。裁剪内部 C# 用“减去裁剪原点”保持屏幕坐标，不改 `GUI.matrix`，线和弧的旋转支点因此正确。开发工具加了 `pot input text <文字>`（MCP `pot_input` 的 `text`），注入的文字在下一次 JS tick 由 `ctx.input.text()` 读到一次，AI 不碰键盘也能测输入框。实测：嵌套裁剪取交集、圆角贴图、uv 子图方向、退格都正确。
- 界面（第 3 步）：
  - 有焦点控件时 World 第 1 步不采样键盘和轴（全部屏蔽，按单元记），焦点取消后恢复；没有焦点时界面不占用任何键。
  - “列表”的判定：`jsxs`（以及 `jsxDEV` 的 `isStatic`、多参数的 `createElement`）把节点标为子节点静态，静态子节点数组里的元素不算列表，其余数组（`map` 的结果）里缺 `key` 的节点告警。15.3 里“`jsxs` 与 `jsx` 相同”不再成立。
  - 顶层 `<text>` 改为按框定位：先量出文字框，再按 `at` 放进离边缘 16 像素的区域，文字在框内左对齐（M1 是以锚点为对齐点）。视觉上与 M1 相同，绘制命令带上了框的宽高。
  - 面积为零的元素、被 `scroll` 完全裁掉的元素不画，也不参与命中检测。
  - 按钮的焦点与点击：按下时若在按钮或输入框上就获得焦点，点到别处（含 disabled 的按钮）取消焦点。
  - 文字的量与换行由求值器自己做（按词断行，中日韩字符可在任意处断），每行一条 `t` 命令，不依赖宿主的 `wrap`，Node 与 Runner 排版一致。
- 检视与补丁（第 4 步）：
  - 运行期补丁和覆盖层都在“求值之后、对比之前”叠加，所以补丁改 `at` 会把实体移过去，清掉补丁后实体回到源码里的值（对比看到 `at` 变了）。同一路径多次 `world set` 深合并。
  - `WorldService` 记下每个挂载最近一次的树（PotNode）和覆盖层，运行期补丁变化时用它重新求值并对比，不需要再调 `scene`。挂载脱离时一并清掉。
  - 补丁里未知的积木、积木没有的字段、对不上的路径都只告警（每条一次），合法的部分照常生效；`world set` 对不存在的挂载直接报错。
  - `--save` 由 Dev Server 直接写文件，不经过 Runner；只支持以本机目录打开的游戏（Runner 上报的 `game.kind` 为 `Directory`）。`world clear --save` 删掉文件里该挂载的部分。
  - `pot query world <筛选>` 复用 `query` 的第二个参数；`pot world list` 列出当前的运行期补丁。
- 无画面宿主、`pot blocks`、求值校验与类型（第 5 步）：
  - 无画面宿主优先加载 `js/dist` 的产物，没有时用包里的 `core.cjs`、`devtools.cjs`；引擎没实现的方法一律返回空串（多数宿主方法以空串表示成功）。只对源码里出现 `defineGame` 的游戏做求值校验和类型生成，低层游戏的 `pot check` 行为不变。
  - 求值校验收集 `world` 记录器的 error 与 warn（只取第一行），去掉与 `runtime.failures` 重复的“启动失败”。
  - 场景树也做“列表缺 `key`”告警，判定方式与界面树相同（16.15 第 3 步）；`rule`、`stage` 不要求 `key`。
  - `w.vars` 的类型为 `VarsOf`：生成过 `GameVars` 时就是它（新变量要先写进 `defineGame` 的 `vars` 再跑 `pot check`），没生成过时放行任意字段。生成文件 `import type { Over, Vec3 }`。游戏的 `tsconfig.json` 的 `include` 要加 `.pot/*.d.ts`（hello-tsx 已加，模板在第 7 步加）。
  - 生成的类型只含游戏自写的积木（与系统积木同名的覆盖不生成，类型沿用系统的）；实体标签的索引签名保留，所以拼错的积木名 tsc 仍不报，靠求值校验报“未知的积木”。
  - `definePrefab` 的定义里可写 `about`（保留字段，不当积木名）。`pot blocks` 的层只有 `system`、`game`；不在用 `defineGame` 的游戏目录下时只列系统级。
- `pot test` 与录制（第 6 步）：
  - 脚本的步号按“固定步”计，暂停状态下 World 的 `tick` 不走，但仍算一步，否则脚本没法在暂停中发 `resume`。指令源因此不用 `tick`，每个固定步调用一次。录制同样逐固定步记录，两边一致。
  - 指令源接管后，没给值的轴为 0、没按的动作为假，键盘、鼠标与界面事件队列都不读；脚本的 `emit` 直接成为那一步的指令事件。
  - `expect.vars` 按子集比较（只比写出来的字段）；运行中任何 error 日志都算失败。
  - 录制结果的 `expect` 填停止时的 `vars`（整份）、`flow` 和 `hash`。回放要与录制一致，录制必须从空存档开始：`pot record start --reset` 先冷重启清档。Runner 帧率低时一帧会补多步，指令仍是逐步记的，回放不受影响。
  - 新增 `world/script.ts`（脚本展开、录制压缩）；`pot test` 只支持用 `defineGame` 的游戏。
- 示例、Skill 与模板（第 7 步）：
  - `pot check` 的求值校验在开始状态推进 2 步之后，再用 `w.goto` 逐个切到 `flow` 里其余的状态，各推进 2 步（16.9 只推进开始状态）。否则 `s.state === 'play' && ...` 这类分支里的错误、缺 `key` 告警查不出来；切换时抛出的错误记为“流程状态 <名字>：...”。类型仍按开始状态时的 `vars` 生成。`pot blocks` 同样逐个状态推进 1 步，只在后面状态里用到的预制件也能列出。为此 `WorldService` 加只读的 `flowStates`（`flow` 里的全部状态名）。
  - `GameUI` 加 `data`（即 `ctx.data`），界面能读数据文件（quiz-tsx 的题目）。16.3 的表格补这一项。
  - 函数组件把 `children` 转放进别的标签时（`<Menu>` 里的 `{p.children}`），那个数组到了新位置不带 `jsxs` 的静态标记，会被误判为 `map` 列表并告警缺 `key`。`makeNode` 在静态子节点数组上挂不可枚举的 `Symbol.for('pot.staticChildren')`，场景树与界面树判定“列表”时同时看这个标记。
  - 布局：`column`（含 `panel`、`scroll`）里带 `wrap` 的 `text` 即使父容器不是 `align="stretch"`，也按父容器的内容宽度量（父容器宽度确定时），否则嵌套 `panel` 里的长文字不换行。16.4 里“`wrap` 需要确定的宽度”仍成立，只是来源多了这一种。
  - 模板位于 Skill 目录下：新模板是 `skills/pot-game-dev/templates/game/`（`game.tsx`、`data/coins.json`、`tests/smoke.json`、`AGENTS.md`，`tsconfig.json` 的 `include` 加 `.pot/*.d.ts`），原低层模板改名为 `skills/pot-game-dev/templates/game-lowlevel/`。16.11、16.12 里的 `templates/game-lowlevel/` 指的就是它。
  - hello-tsx 的暂停键用一个游戏积木 `pauseKey`（`w.cmd().pressed('pause')` 时 `w.goto('paused')`）挂在玩家上，`controls` 把动作 `pause` 映射到 Esc；暂停、结算等界面用一个函数组件 `Menu`。`devserver.test.js` 里改写 hello-tsx 源码的用例随之调整替换串。
  - 后续待办（不在 M2 内做）：界面结构变化后焦点不复位。quiz-tsx 答完一题换下一题时，焦点停在原来的按钮位置，按 Tab 移到下一个选项，而不是落到新题的第一个选项上。要定的行为：流程状态切换、或焦点所在节点的 key 路径消失时，焦点清空还是移到第一个可聚焦节点；是否提供 `autoFocus` 属性让界面声明首个焦点。实机验证时发现，记录于 2026-11-25。

## 17. M3 实施规格

M3 的目标见第 13 节：模拟侧碰撞、`moveFps`、AI 积木、套件机制；整理出 `fps` 与写实两个套件；saltline 的玩家和敌人改为积木（渲染单元保留）；`moveTopdown`、`cameraFollow` 迁入 `topdown` 套件。本节是实施规格，与 6.7、6.12 不一致的以这里为准。

### 17.1 临时决定

- 第 14 节待决第 4 项（套件目录与版本）：
  - 套件源码放仓库根的 `kits/<名字>/`，入口是 `kits/<名字>/index.ts`。
  - `npm run build`（`js/scripts/build.js`）把全部套件源码打成 `packages/com.pot.core/Runtime/Resources/pot/kits.json`（入库），格式为 `{ "files": { "topdown/index.ts": "源码", ... } }`。Runner 没有套件目录时从这里读。
  - 套件版本跟随 core，不单独编号，`defineKit` 不设 `version`。发布的游戏（`pot build`）把用到的套件打进 bundle，运行时不再依赖 Runner 里的套件。
- 套件目录（KitRoot）的来源，按顺序取第一个存在的：Runner 参数 `-potKits=<目录>`、环境变量 `POT_KITS`、编辑器下的 `<Unity 工程>/../kits`。都没有时只读 `kits.json`，套件不热重载。
- 第 5 项（刚体）仍不做。碰撞只有静态体与运动学角色移动，`body` 不带速度积分。
- 第 6 项（实体层级）保持平的。

### 17.2 套件机制

`defineKit` 与 `kits`：

```ts
// kits/topdown/index.ts
import { defineKit, defineBlock } from '@pot/core'
export const moveTopdown = defineBlock({ ... })
export default defineKit({
  name: 'topdown',
  about: '俯视角移动与跟随相机',
  blocks: [moveTopdown, cameraFollow],
  prefabs: [],
  controls: { move: { axis: 'wasd' } },
  requires: [],
})

// games/hello-tsx/src/plugins/game.tsx
import topdown from '@pot/kit/topdown'
export default defineGame({ kits: [topdown], ... })
```

- `defineKit` 返回冻结的句柄，并登记到全局的套件目录（名字到句柄），供报错与 `pot blocks` 使用。重复 `defineKit` 同名时以后者为准（热重载）。
- `defineGame` 的 `kits`：先按 `requires` 展开闭包（深度优先，依赖在前，去重），再按顺序登记，全部在游戏的 `blocks`、`prefabs` 之前。`controls` 的合并顺序为套件（展开后的顺序）、游戏，按动作名覆盖。
- 两个套件登记了同名的积木或预制件时报错“积木 X 同时由套件 a 和 b 提供”，除非游戏自己的 `blocks`/`prefabs` 也有这个名字（游戏覆盖二者）。套件与系统同名时套件覆盖系统，不报错。
- `vars`（M3.5 第 5 步加）：套件需要的全局变量及初值，套件的积木读写 `w.vars` 里的这些键（游戏借此把开关交给套件，例如 mech 的 `mechFrozen`）。合并顺序同 `controls`：套件按展开后的顺序、游戏最后，同名以后者的初值为准；两个套件声明了同一个键时报错“变量 X 同时由套件 a 和 b 声明”，除非游戏的 `vars` 也有这个键。合并结果再按原规则补进 `WorldData.vars`（已有的键保留）。键名建议带套件名前缀。
- `on`（M3.5 第 7 步加）：`{ 事件名: (w, payload) => void }`，套件对 World 事件的处理器，`defineGame` 在登记完该套件的积木与预制件后用 `w.on` 挂上，早于游戏在 `load`、`setupScene` 里挂的处理器（同一事件的处理器按套件展开顺序、游戏最后执行；`<rule>` 照旧先于全部处理器）。用途是套件之间用事件对接而不互相 import 实现，例如 mech 的 `on.gunHit` 把 fps 的命中换算成敌人受伤。值必须是函数，否则 `defineKit` 报错。
- 登记表的条目带来源 `source`：`system`、`kit:<名字>`、`game`。`registry.sourceOf(kind, name)` 返回栈顶的来源。
- 树求值遇到未知的积木或预制件时，查全局套件目录：有套件提供这个名字就报“未知的积木 X，它属于套件 fps，请加到 defineGame 的 kits”，否则沿用原来的报错。

模块解析：

- 加载器（`js/devtools/src/loader.ts`）支持 `@pot/kit/<名字>[/子路径]`，按 `RESOLVE_SUFFIXES` 解析，模块的记录路径为 `@pot/kit/topdown/index.ts` 这种形式。套件内的相对路径 import 不得越出该套件的目录；套件不能 import 游戏目录的文件。
- 读取：`Host` 增加可选方法 `readKit(path)`（`path` 形如 `topdown/index.ts`），找不到返回 `null`。Unity 侧 `GameFS.ReadKit` 先读 KitRoot 下的文件，再回退 `kits.json`；无画面宿主与测试直接读仓库的 `kits/`。宿主没有 `readKit` 时，引入套件报“当前宿主不支持套件”。
- 热重载：GameSession 在有 KitRoot 时另起一个监视器，变化的路径加前缀 `@pot/kit/` 后与游戏文件一样交给 `devtools.changed`，加载器按记录路径失效并反向传播到依赖它的游戏模块。
- 原来的报错“游戏代码只能依赖 @pot/core 和游戏目录内的相对路径文件”改为“只能依赖 @pot/core、@pot/kit/* 和游戏目录内的相对路径文件”。
- `pot build`：`builder.js` 加一个 esbuild 插件，把 `@pot/kit/*` 解析到仓库的 `kits/`，打进 bundle；import 白名单加 `@pot/kit/*`。
- 游戏与模板的 `tsconfig.json` 的 `paths` 加 `"@pot/kit/*": ["<到仓库 kits 的相对路径>/*"]`。

工具：

- `pot blocks` 的层为 `system`、套件名、`game`。未引入的套件也列出来（层为套件名，另标 `"available": true`，并给出引入写法），这样 AI 查得到“有个 fps 套件提供 moveFps”。
- 类型：套件在自己的源码里对 `GameBlockProps` 做声明合并（`declare module '@pot/core' { interface GameBlockProps { moveTopdown?: Over<...> } }`），引入套件即得到类型；`pot check` 生成的 `.pot/types.d.ts` 只含 game 层的积木。
- `pot check` 报套件之间的同名冲突（即上面的报错）。
- `pot eject --kit <名字> [游戏目录]`：把套件源码复制到游戏的 `src/kits/<名字>/`，并把游戏里的 `@pot/kit/<名字>` 改成相对路径。之后这份副本归游戏所有，不再随 Runner 更新。

### 17.3 topdown 套件

- `moveTopdown`、`cameraFollow` 从 `js/runtime/src/world/blocks/` 移到 `kits/topdown/`，从 `BUILTIN_BLOCKS` 和 `BuiltinBlockProps` 去掉。代码不改，只改 import。
- hello-tsx 加 `import topdown from '@pot/kit/topdown'` 和 `kits: [topdown]`，其余不变，`pot test` 的哈希不变即为“行为不变”。
- 用到这两个积木的测试改为引入套件（测试经无画面宿主读仓库的 `kits/`）；`devserver.test.js` 的层断言改为 `kit:topdown` 对应的 `topdown`。

### 17.4 模拟侧碰撞

把 saltline `src/lib/physics.ts` 的做法通用化，放进 World（6.7）。代码在 `collide.ts`（碰撞表、网格、`move`、`raycast`、`overlap`），World 只做转发。

积木 `body`（系统级）：

- 属性 `{ shape: 'box' | 'sphere' | 'capsule', size: [1, 1, 1], radius: 0.5, height: 2, center: [0, 0, 0], layer: 'default', solid: true }`。`size` 是盒的全长；`capsule` 是竖直胶囊，`height` 为含两端半球的总高；`center` 是相对实体位置的偏移。尺寸与偏移乘以实体的缩放，旋转不计（碰撞体一律轴对齐）。
- 没有 `static` 属性：带 `body` 的实体都进碰撞表，World 不给它们积分速度（17.1 第 5 项，刚体不做）。会动的实体（敌人）也可以带 `body`，供射线和重叠查询命中。
- `solid: false` 只参加 `raycast`、`overlap` 与触发，不挡 `move`。
- `layer` 是任意字符串。三个查询都接受 `layers`（字符串数组），省略时为全部层。saltline 的 `bulletOnly`、`playerOnly` 用层表达：`bullet` 只给子弹的射线用，`playerWall` 只给玩家的 `move` 用。

碰撞表：

- 由实体的 `body` 推出，不进 World 数据，热重载、读档后自然重建。
- 按 XZ 平面的均匀网格（格长 4）索引。表在每个固定步第一次查询时刷新：逐个比较带 `body` 实体的位置、缩放与 `body` 属性，变了的重新入格；实体增删、挂载对比改了实体时也触发刷新。同一步内先移动静态体再查询，要到下一步才看得到新位置。
- 候选按实体 id 升序处理。实体按关卡数据的顺序生成时，这与 saltline 遍历盒数组的顺序一致，逐步结果才能一致。

`w.move(e, mover, options)`：运动学角色移动，逐项照搬 saltline 的 `Collision.move`：

- 角色是竖直的轴对齐盒（与 saltline 相同，不是胶囊）：底面中心为 `e.pos`，半宽 `radius`，高 `height`。
- `mover` 是 `{ vel: Vec3, grounded: boolean }`，一般放在调用它的积木的状态里。按 `vel × dt` 推进，按最大分量切成不超过 0.2 米的子步（最多 64 步）；每个子步先 X、Z 分轴推进（着地时可上不高于 `stepUp` 的台阶，撞墙时把该轴速度清零），再处理 Y 的落地与撞顶，最后在下坡时吸附到 `stepUp` 以内的支撑面。函数会改 `e.pos`、`mover.vel`、`mover.grounded`。
- `options`：`{ radius = 0.3, height = 1.8, stepUp = 0, dt = w.dt, layers, ground }`。`ground: { y, maxX? }` 是一块无限大的水平地面，`maxX` 给出时只在 `x <= maxX` 处存在（对应 saltline 的 `groundMaxX`，码头外是海）。
- 只看 `solid` 的碰撞体，跳过 `e` 自己的 `body`。球与胶囊按包围盒参加 `move`。
- 返回 `{ grounded, landed, hitWall, hitCeiling }`。

`w.raycast(from, dir, maxDist, { layers, ignore })`：

- 盒用 slab 法，球、竖直胶囊用解析解。`dir` 内部归一化。
- 起点在某个碰撞体内部时忽略该碰撞体（与 Unity 的射线行为一致）。`ignore` 为实体或实体 id，跳过它。
- 返回最近的 `{ point, normal, dist, entity }` 或 `null`；距离相同取 id 小的。纯 JS，Node 与 Runner 结果相同。

`w.overlap(shape, at, { layers, ignore })`：

- `shape` 为 `{ kind: 'sphere', radius }` 或 `{ kind: 'box', size }`，`at` 为中心。
- 球与盒、球与球、球与胶囊精确判定；盒与胶囊按胶囊的包围盒。返回重叠的实体，按 id 升序。

触发：带 `trigger` 的实体若也有 `body`，触发检测用 `body` 的形状（盒为盒，球为球，胶囊取包围盒）和偏移，`trigger` 自己的 `radius`、`box` 不再用；没有 `body` 时沿用原来的判定。

### 17.5 fps 套件

套件在 `kits/fps/index.ts`，引入写法 `import fps, { damage } from '@pot/kit/fps'`。

- `moveFps`：saltline 玩家移动的通用版，逐项照搬 `player.ts` 的 `control`（视角、蹲伏、加速、土狼时间与跳跃缓冲、重力、`w.move`、出界拉回、步伐）。
  - 属性（缺省取 saltline 的 `tuning.json`）：速度 `walk`、`sprint`、`crouch`、`ads`；加速度 `accelGround`、`decelGround`、`accelAir`；`gravity`、`jumpApex`、`coyote`、`jumpBuffer`、`stepUp`；角色盒 `radius`、`height`、`crouchHeight`；眼高 `eye`、`crouchEye`、`eyeRate`；视角 `sensitivity`（每单位鼠标增量转 2×sensitivity 度）、`adsLook`、`invertY`、`pitchLimit`；`stride`（步长，算步伐相位）；碰撞 `layers`（null 为全部层）、`ground`（缺省 `{ y: 0 }`，null 为没有无限地面）；出界 `bounds`（`{ min: [x, z], max: [x, z] }` 或 null）、`fallY`（低于它拉回，null 不检查）；`actions`（指令名，缺省 `move`、`look`、`jump`、`sprint`、`crouch`）。
  - 状态（与属性不能同名）：`vel`、`yaw`、`pitch`、`grounded`、`crouched`、`coyoteT`（土狼时间余量）、`buffer`、`lastSafe`、`curHeight`、`curEye`、`bob`（步伐相位，整数部分变化即一步，游戏据此放脚步声）、`speed`（水平速度）、`sprinting`、`landed`（本步落地时的下落速度，否则 0）、`aim`（瞄准程度 0 到 1，由武器等别的积木写入，影响速度、视角灵敏度、能否冲刺与相机 fov）。
  - `init` 时 `yaw` 取 `e.rot[1]`，`lastSafe` 取 `e.pos`；每步把 `e.rot` 写成 `[0, yaw, 0]`。
  - 蹲伏起身前用 `w.overlap` 检查头顶（只看 `solid` 碰撞体），挡住则保持蹲伏。
  - 状态 `active`（缺省 true）：为 false 时整步跳过（不移动、不转视角、不更新步伐），由游戏按自己的阶段（菜单、暂停、死亡）写入。指令照常按步采样，所以重新启用时不会把停用期间的按键当成新按下。
  - 落地音效、脚步声、落水救援、扣血这类游戏专属的反馈不在积木里，游戏读状态自己做。
- `cameraFps`：读同一实体的 `moveFps` 状态，每帧把相机放在插值后的位置加眼高处，带 fov（`fov`、`fovAds`、`fovSprint`）、步伐摆动（`bobX`、`bobY`）与震动。
  - 状态 `shake`（0 到 1，别的积木写入，每步按 `shakeDecay` 衰减）与 `kick`（`[pitch, yaw]` 附加角度，武器后坐力写入）。
  - 震动的抖动由 `w.tick` 推出的伪随机给出：表现层不能调 `w.rand`（会改动 World 的随机序列，表现帧数又因机器而异，结果就不可复现了），也不用 `Math.random`。
  - `lockCursor`（缺省 true）：进入时锁定鼠标，退出时释放。
  - 状态 `active`（缺省 true）：为 false 时不动相机（标题画面、结算画面由游戏自己摆相机），震动照常衰减。
  - 视角角度直接取状态（随固定步更新），位置按插值。刷新率高于固定步频率时视角会有阶梯感，记为后续事项。
- `health`：属性 `{ max: 100, regen: 0, regenDelay: 4 }`，状态 `hp`（`init` 时为 `max`）、`lastHit`（最近受伤的 `w.time`，初值 -1e9；不用 -Infinity，它存档后会变成 null）。每步在 `hp > 0`、距 `lastHit` 超过 `regenDelay` 时按 `regen` 每秒回血。`order` 为 5，排在移动与游戏的一般积木之后：同一步里先受伤（比如落水救援扣血）再判断回血。
- `damage(w, e, n, from?)`：套件导出的函数，不是 `w.damage`（系统层不依赖套件积木）。实体没有 `health` 或已经 `hp <= 0` 时什么也不做，返回 false；否则扣血、记 `lastHit`，发 `damaged` 事件，`hp` 到 0 时再发 `died` 事件。两个事件的 payload 都是 `{ entity, amount, from }`（`from` 为实体 id 或 null）。自定义事件不经过 `a`/`b` 过滤，处理函数自己看 `payload.entity`。`died` 不销毁实体，销毁与否由游戏决定。
- `aiChase`：追击 `target`（标签或预制件名）里 `range` 内最近的一个；`sight` 为 true 时从眼高向目标眼高打 `w.raycast`（只看 `solid`），被挡住就不算看见。看见时朝目标水平移动到 `stopAt` 以内并转身；看丢后走到最后看见的位置再停下。移动用 `w.move`（带重力）。状态 `vel`、`grounded`、`seen`、`lastSeen`（`[x, y, z]` 或 null）、`targetId`。
- `aiPatrol`：按 `points` 顺序巡逻，到点停 `wait` 秒，`loop` 为 false 时到头折返。同一实体有 `aiChase` 且在追（`seen` 或 `lastSeen` 不为空）时让出，不移动。
- `aiChase`、`aiPatrol` 是套件的示例；saltline 的鸥、犬不用它们（见 17.7）。
- 套件提供的动作映射：`move` 为 WASD、`look` 为鼠标、`jump` 为空格、`sprint` 为左 Shift、`crouch` 为 C 或左 Ctrl。

World 的配套改动：

- 增量类输入按帧累积：`look` 是“本帧的鼠标增量”，第 1 步按固定步采样时，一帧跑多步会把同一增量重复计入，一帧没有步时又丢掉。改为：每帧的第一个固定步取“上次以来累积的增量 + 本帧增量”，同一帧后续的步取 0；没有跑步的帧在 `update` 里把本帧增量累积起来。界面捕获输入时一律为 0。哪些输入源是增量由 World 的 `DELTA_INPUTS`（目前只有 `look`）决定，它是输入源的属性，与指令名无关。
- `w.raycast`、`w.overlap` 的选项加 `solid`：为 true 时只看 `solid` 的碰撞体。

### 17.6 saltline 玩家迁移

- 迁移前先录金标准：在旧版上用固定的输入脚本（走、跑、跳、蹲、上台阶、贴墙、落水）跑 840 步（最初写 600 步，为覆盖贴墙滑行和跨长凳加到 840），逐步记下位置、`grounded`、`crouched`、生命与 `yaw`；迁移后同一脚本比对，位置误差不超过 1e-4。这需要 saltline 的玩家改为固定步推进（旧版用 `update` 的可变 `dt`），所以先做一个只改步长的提交，再录金标准。
- 关卡的盒改为带 `body` 的实体（静态、按层），由新的 collision 单元从 `level` 数据生成（不放在 world 单元里：world 单元负责渲染，金标准用例在无画面宿主里只加载 collision 与 player）；渲染不变。
- 玩家改为实体 `<entity key="player" moveFps={...} cameraFps={...} health={...} />`；落地音效、脚步声、落水救援、回血等 saltline 专属逻辑写成游戏积木。
- 其他单元（weapon、enemies、hud）读写的 `player()` 状态改由适配函数 `player(ctx)` 从实体上取，签名不变，避免一次改动所有单元。

### 17.7 saltline 敌人迁移

- 敌人是 `w.spawn` 生成的实体（预制件 `gull`、`hound`，标签 `enemy`）。三个游戏积木：`slFoe`（共用的感知、警戒状态、攻击循环与开火，属性 `kind`、`pursuit`）、`slGull`（飞行、避障、坠毁）、`slHound`（地面移动、扑击、倒地）。生命用 fps 套件的 `health`（`regen` 为 0），子弹命中调用套件的 `damage`。
- 弹道是实体（预制件 `bolt`）加游戏积木 `slBolt`（飞行、寿命、打中玩家、撞墙），不用系统的 `projectile`、`lifetime`：它们不知道 saltline 自己的暂停阶段，暂停时弹道会继续飞。爆炸的火球只是表现，实体（预制件 `boom`）加系统 `lifetime`（0.6 秒）即可。攻击令牌的间隔放 `w.vars.tokenGap`，持有令牌的数量每步重新统计。
- 模型、动画保留为表现：积木只写状态，enemies 单元在 `update` 里按实体建、拆模型并驱动动画，位置按固定步插值。表现对状态变化的反应（死亡时掉旋翼、熄灯，猎犬开火的炮管后坐）由表现比对状态得出（`mode` 变为 `dying`、`fired` 步号变化），模拟不调用表现。开火口改为按朝向旋转的固定偏移（旧版猎犬取炮管骨骼的世界位置，那是表现层的数据）。
- 子弹命中仍由 weapon 对渲染模型的部件做射线（部件到实体的映射在 enemies 单元），命中后在事件处理里改实体状态。
- 视线、避障、弹道撞墙从 `scene.raycast`（引擎物理）改为 `w.raycast`（层 `default`、`bullet`）；猎犬移动用 `w.move`（层 `default`，地面与码头边同玩家）。关卡的碰撞盒与渲染网格并不完全重合，所以行为只能做到“近似一致”：验收看实机可玩、敌人能追击和攻击，不做逐步比对。随机改用 `w.rand`；AI 从 `update` 的可变 `dt` 改为固定步。
- 敌人列表不再放 `ctx.state`（`saltline/enemies` 去掉），hud 与 game 用 `foes(ctx)` 从实体读。
- saltline 不再用 `Collision`：`physics.ts` 只留 `levelBoxes`，`world-collide.test.js` 比对用的 `Collision` 移到 `js/test/fixtures/saltline-collision.ts`（迁移前的原样副本）。
- 最初计划分几个提交（先犬后鸥），实际一次完成：攻击令牌是两种敌人共用的，拆开就要在旧单元与新积木之间同步令牌，比一次迁移更麻烦。

### 17.8 写实套件

套件在 `kits/realistic/index.ts`，引入写法 `import realistic, { presets, materials, lightningValue } from '@pot/kit/realistic'`。只抽“换个游戏也能用”的部分；apron、sea、中继、saltline 自己的后处理链与雨幕着色器留在游戏里。

`atmosphere`：一个场景的环境，放在任意一个实体上（一个场景只放一个，多个时后 enter 的覆盖前面的）。

- 属性：`preset`（`dusk` 黄昏、`overcast` 阴天、`night` 夜晚，缺省 `dusk`）；分节覆盖 `sun`、`sky`、`ambient`、`fog`、`post`、`weather`（缺省 `{}`，在 enter 时与预设的同名节深合并，字段与低层 `scene.light`、`scene.sky`、`scene.ambient`、`scene.fog`、`scene.post`、`scene.weather` 相同）；`rain`（0 到 1，简写：写入 `weather` 的 `rain`，`wetness` 取 `min(1, rain × 2)`，`puddles` 取 `rain`，`weather` 节里显式给的字段优先）；`reflection`（平面反射分辨率比例，0 关闭，开启时反射平面高度为 0，材质的 `planar` 才有效）；`lightning`（`null` 不打雷，或 `{ every, first, power, flash }`，缺省 `every: [30, 60]` 秒、`first: [12, 30]` 秒、`power: [0.3, 1]`、`flash: 1`）。
- 预设的数值：`dusk` 取自 saltline 的 `tuning.json` 的 `look`（去掉天气，天气由 `rain` 与 `weather` 给）；`overcast`、`night` 是新调的。`presets` 导出这三份数据（只读），游戏可以拿来改了再传。
- 表现：enter 时建主方向光（`sun`，带软阴影），依次应用天空、环境光、雾、后处理、天气、反射，最后 `scene.refreshEnvironment()`。主方向光不作为 enter 的返回值（返回的对象会跟随实体变换），由套件自己持有，exit 时销毁；exit 同时关雾、把雨量、湿润、积水归零、关反射。天空与后处理没有“恢复缺省”，exit 不动它们。
- 不与 `<stage sun>` 同用：两者都会建方向光。用了 `atmosphere` 时 `<stage>` 只给 `camera`、`background`。
- 闪电：状态 `active`（缺省 true，游戏暂停时写 false，与 `moveFps` 相同）、`next`（距下一次的秒数，-1 表示还没排）、`t`（距上一次的秒数）、`power`、`strikes`（累计次数）。每步 `t` 增加；`active` 时 `next` 减少，到 0 时打一次：`power` 在区间内取 `w.rand`，发事件 `lightning`，payload 为 `{ entity, power, delay }`，`delay` 是雷声相对闪光的延迟（saltline 的公式 `0.5 + (1 - power) × 2 + 随机 0.6`），游戏自己放雷声。之后 `next` 在 `every` 区间内重新取。`first` 是第一次的间隔。
- 闪光曲线是 saltline 的原式：`lightningValue(t, power)` 在 `t < 0.9` 时为 `power × e^(-5t) × (0.55 + 0.45 × sin 47t × sin(13t + 1))`，否则 0；导出给有自定义后处理的游戏用。`atmosphere` 自己的表现在 `view.update` 里把环境光与雾色乘以 `1 + 值 × flash × 3`，闪光结束后恢复一次，不闪时不调用。
- 状态只有闪电的几项，`t`、`next` 进 World 数据，存档、热重载后接着算。

`surface`：带材质预设的外形。

- 属性 `{ kind: 'cube', color: null, scale: 1, material: 'concrete' }`。`kind`、`scale` 同系统的 `shape`；`material` 为预设名或材质参数对象（`MaterialOptions` 里的数值、颜色与字符串字段，贴图不能进 World 数据）；`color` 为 null 时取预设的颜色，再没有就是白色。
- 预设（`materials` 导出）：`wetGround`（湿地面：光滑、`wet: 1`、`planar`）、`metal`（金属）、`concrete`（粗糙混凝土）。名字写错时报“未知的材质预设 X，可用 …”。
- 不改系统的 `shape`：给 `shape` 加属性会改动所有实体的 World 数据，hello-tsx 的哈希就变了。

saltline 不改用这个套件：它的天空、雾、后处理由自己的着色器链驱动，雨是 apron 遮罩上的雨幕，雷电提亮的是自定义后处理的 uniform，这些都是游戏专属的。`dusk` 预设与闪电的时间分布、曲线来自它。

测试 `kit-realistic.test.js`：预设与分节覆盖、`rain` 简写、exit 时清理、`surface` 的预设与报错、闪电按 `w.rand` 排期并发事件、`active` 为 false 时不打、闪光期间环境光变亮之后恢复。

M3.5 第 13 步改（19.4）：天气从 `atmosphere` 拆成 `weather` 积木，在 `kits/realistic/weather.ts`。上面 `atmosphere` 的 `rain`、`weather`、`lightning` 属性与闪电状态都搬过去，`atmosphere` 不再有状态，预设里也不再有 `weather` 节，exit 不再碰天气。

`weather`：一个场景的天气，放在任意一个实体上（一个场景只放一个）。

- 属性：`rain`（0 到 1，缺省 0）；`wetness`、`puddles`（缺省 null，按雨量取 `min(1, rain × 2)` 与 `rain`，即原来的简写规则）；`rainColor`、`wind`（null 时用 Runner 的缺省）；`sound`（雨声在雨量为 1 时的音量，缺省 0.78，0 不放）；`lightning`（同原来，`sound` 的缺省改为 true：天气自己管雷声）；`shaderRain`（同原来）。
- 状态与模拟：闪电的 `active`、`next`、`t`、`power`、`strikes`、`delay`，排期、`w.rand` 的用法与 `lightning` 事件不变。
- 表现：enter 时 `scene.weather`（雨量、湿度、积水、雨色、风）。内置雨滴数取 `atmosphere` 当前画质档的 `drops`（`shaderRain` 且着色器可用时为 0），档位变化时重下。雨量与 `sound` 都大于 0 时放雨声循环，音量 `sound × rain`，暂停状态（`w.overlayActive`）时乘 0.23。闪电后按 `delay` 放雷声，强度大于 0.6 为近雷。exit 时雨量、湿度、积水归零，雨声随之停。
- 读天气：`currentWeather(w)` 返回 `{ rain, wetness, puddles }`，场景里没有 `weather` 时为 undefined。给地图自己画的雨幕、积水用（harbor）。按 `w.registry` 登记，积木与界面拿到的 World 代理都读得到。
- 与 `atmosphere` 的交点只有闪电：`atmosphere` 每帧读 `weather` 的闪电状态，自己按固定步插值算闪光值，有后处理链时写 `uThunder` 与新闪电的 `uFlashDir`，没有链时提亮环境光与雾。两个实体谁先谁后都没有一帧的延迟。`atmosphere` 在画质档变化时登记当前档的 `drops`，给 `weather` 读。
- `lightningValue` 移到 `weather.ts`，仍从 `@pot/kit/realistic` 导出。

### 17.9 文件清单

新增：`kits/topdown/`、`kits/fps/`、`kits/realistic/`、`js/runtime/src/world/kit.ts`（`defineKit`、展开与冲突检查、全局目录）、`js/runtime/src/world/collide.ts`（碰撞表、网格、`move`、`raycast`、`overlap`）、`js/runtime/src/world/blocks/body.ts`、`packages/com.pot.core/Runtime/Resources/pot/kits.json`（生成）。

修改：`registry.ts`（来源）、`game.ts`（`kits`）、`tree.ts`（未知积木的提示）、`world.ts`（碰撞表、`move`、`raycast`、`overlap`、增量输入的按帧累积）、`blocks/index.ts`、`blocks/trigger.ts`、`types.ts`、`inspect.ts`、`host.ts`、`unity.ts`、`js/devtools/src/loader.ts`、`js/scripts/build.js`、`js/devserver/builder.js`、`headless.js`、`cli.js`、`mcp.js`、`GameFS.cs`、`GameSession.cs`、`PotRunner.cs`、`games/hello-tsx/`、`games/saltline/`、Skill 与模板。

### 17.10 测试

| 文件 | 覆盖 |
|---|---|
| `world-kit.test.js` | `kits` 展开 `requires` 且只登记一次；套件之间同名报错、游戏覆盖后不报；`controls` 覆盖顺序；未引入套件时的提示；登记表来源；热重载后套件改动生效 |
| `loader.test.js` 增补 | `@pot/kit/x` 解析与后缀；套件内相对路径越界报错；套件文件变化使依赖它的游戏模块失效 |
| `world-collide.test.js` | 网格索引增删；`move` 的分轴推进、上台阶、落地吸附、撞顶、层过滤；与 saltline `Collision` 在同一组盒上的逐步结果一致；`raycast` 盒、球、胶囊；`overlap` |
| `kit-fps.test.js` | `moveFps` 走、跑、跳（顶点高度）、土狼时间、跳跃缓冲、蹲伏顶头不能起身；`health` 回血与死亡事件 |
| `kit-realistic.test.js` | `atmosphere` 的预设、分节覆盖、`rain`、清理、闪电；`surface` 的材质预设 |
| `devserver.test.js` 增补 | `pot blocks` 的套件层与未引入套件；`pot build` 打进套件；`pot eject --kit` |

M3 验收：`npm test` 通过（pot_gfx 一致性用例除外）；hello-tsx 引入 `topdown` 后 `pot test` 哈希不变；saltline 玩家的金标准比对通过，敌人实机可玩；报告 saltline 迁移前后的源码字节数。

### 17.11 实施顺序

1. 套件机制（17.2），`world-kit`、`loader` 增补通过，Runner 实测套件热重载。
2. topdown 套件（17.3），hello-tsx 哈希不变。
3. 模拟侧碰撞（17.4），与 saltline `Collision` 的比对用例通过。
4. fps 套件（17.5）。
5. saltline 玩家迁移（17.6）：固定步、金标准、迁移、比对。
6. saltline 敌人迁移（17.7）。
7. 加载进度（17.13）：`load` 钩子、`ctx.loading.within`、启动时预热表现。
8. 写实套件（17.8）。
9. Skill、模板与文档同步。

### 17.12 实施时补充的约定

按实施顺序记录，与上文不一致的以这里为准。

第 1 步（套件机制）：

- KitRoot 的第三个来源不是固定的 `<Unity 工程>/../kits`，而是从 `Application.dataPath` 向上最多 6 层，找同时有 `kits/` 和 `packages/com.pot.core` 的目录（仓库根），取其下的 `kits/`。这样编辑器与本机构建出的 Runner（`release/runner/<平台>/`）都能找到，不必传 `-potKits`。
- C# 侧不是一个 `GameFS.ReadKit`，而是两个：`GameFS.ReadKitFile(path)` 只读 KitRoot 下的文件，`GameFS.KitsBundle()` 返回 `kits.json` 的原文。回退与 JSON 解析放在 `unity.ts` 的 `readKit` 里（先读文件，读不到再查懒解析的 `files`），C# 不解析 JSON。
- `kits.json` 由 `build.js` 在打包之后生成，内容不变时不重写（避免无谓的 Unity 导入）；`.meta` 用 `TextScriptImporter`，与 `core.cjs` 一样入库。
- 测试宿主（`test/helpers.js`）的 `readKit`：`host.kits`（`Map`，键形如 `base/index.ts`）存在时只读它，否则读仓库的 `kits/`。`startGame` 的 `setupHost` 用来注入测试套件。
- 加载器里套件的判定：记录路径以 `@pot/kit/<名字>/` 开头即属于该套件；相对路径解析后不在这个前缀下就报“越出套件目录”。游戏代码用相对路径走进 `@pot/` 同样报错。17.10 里 `loader.test.js` 的增补并进了 `world-kit.test.js`（经真实的加载器与无画面宿主跑）。
- `pot blocks`：层按 `registry.sourceOf` 判定（`system`、套件名、`game`）。每个套件另有一项 `kind: 'kit'`，带 `usage`（引入写法）、`imported`、`blocks`、`prefabs`、`requires`；未引入套件里的积木、预制件照常列出，标 `available: true`。CLI 文本输出在名字后标“（已引入）”或“（未引入：写法）”。不在 `defineGame` 游戏目录下时列系统级与全部套件。
- `.pot/types.d.ts` 只为来源是 `game`、不与系统同名、且不属于任何套件的积木生成类型；套件积木的类型靠套件自己的声明合并。
- `pot eject --kit` 只改写本套件的 import（`'@pot/kit/<名字>'` 与 `'@pot/kit/<名字>/子路径'`，前缀相同的别的套件如 `<名字>-two` 不动）；副本里对其他套件的 `@pot/kit/*` 引用保持不变。目标目录已存在时报错，不覆盖。MCP 对应工具 `pot_eject`（`kit`、`dir`）。测试见 `eject.test.js`。
- 仓库在第 1 步还没有真实套件，17.10 里 `devserver.test.js` 的增补（套件层、`pot build` 打进套件）放到第 2 步，用 `topdown` 做。

第 2 步（topdown 套件）：

- 套件文件是 `kits/topdown/index.ts` 一个文件，含两个积木、对 `GameBlockProps` 的声明合并与 `defineKit`。
- 所有游戏与两个模板的 `tsconfig.json` 都加了 `"@pot/kit/*": ["../../kits/*"]`（不只 hello-tsx），这样以后引入套件不用再改配置。`game` 模板与 hello-tsx 一样引入 `topdown`。
- hello-tsx 两个用例的哈希不变（`3af39306`、`308d9a76`）。
- `devserver.test.js` 补了：`pot build` 把套件打进 bundle（bundle 里没有 `require("@pot/kit/...")`）；`pot blocks` 的 `moveTopdown` 层为 `topdown`、套件项 `imported`；不在游戏目录时套件 `imported: false`、积木 `available: true`。
- Skill 的 `references/world.md` 先改了系统积木列表并加一句套件用法，完整的 Skill 同步仍在第 8 步。

第 3 步（模拟侧碰撞）：

17.4 在动手前按 saltline 的实际实现改过一遍，与最初的写法相比：

- 角色碰撞体是竖直的轴对齐盒，不是“胶囊近似为圆柱”。saltline 的 `Collision` 就是盒，要做到金标准误差 1e-4 只能照搬。
- `w.move` 的参数由 `delta` 改为 `mover: { vel, grounded }`：saltline 撞墙时会在子步中途清零该轴速度，落地吸附还要读上一步的 `grounded`，只给位移做不到逐步一致。
- `body` 去掉 `static`，加 `center`；碰撞表改为每步第一次查询时按比较刷新，不再说“静态体被移动时更新索引”（World 拿不到属性被改的通知）。
- `layers` 省略时为全部层，三个查询一致。
- 射线起点在碰撞体内时忽略该碰撞体。

实施时的细节：

- `body` 在 `blocks/body.ts`；`trigger` 仍在 `blocks/index.ts`，只改了说明（17.9 写的 `blocks/trigger.ts` 不存在）。
- 尺寸换算：盒 `size × |scale|`；球半径乘 `max(|sx|, |sy|, |sz|)`（与 `trigger` 一致）；胶囊半径乘 `max(|sx|, |sz|)`，高乘 `|sy|`，高小于直径时按球。`center` 乘带符号的缩放。
- 碰撞表在三种情况下刷新：`tick` 变了、实体增删或挂载对比改了实体（`_bodyVer`）、World 数据对象被整体替换（读档、冷重启）。刷新时逐个比较位置、缩放与 `body` 属性拼成的签名。等待销毁（`w.destroy` 之后、本步末尾之前）的实体不再命中，与 `w.get` 一致。
- 覆盖超过 64 个格子的碰撞体（大地面）不入格，每次查询都参加；查询区域的格子数不少于已用格子数时直接遍历全表。
- `w.move` 每个子步取一次候选，区域为 `pos ± (radius + 本子步水平位移 + 1 米)`。
- `w.raycast` 的 `maxDist` 缺省为无穷远；`layers` 不是数组时报错。`w.overlap` 一律严格小于（相切不算）。
- 与 saltline 的比对没有用 saltline 的关卡（它依赖 `level`、`origlevel` 与渲染侧数据），而是 3 组随机关卡（各 60 个 0.25 米网格上的盒，含台阶、墙、悬空的顶，地面 `maxX = 20`）各 600 步，随机方向与速度（含 30 m/s 触发多子步）、随机起跳；位置、速度、`grounded` 与三个标志逐位相等，比 17.6 要求的 1e-4 更严。真实关卡的比对在第 5 步做。
- `js/tsconfig.json` 补了 `@pot/kit/*` 路径并把 `kits/` 纳入检查：第 2 步漏了，`npm run typecheck` 报找不到 `@pot/kit/topdown`。
- Skill 的 `references/world.md` 加了 `body` 与三个查询的一段说明。

第 4 步（fps 套件）：

17.5 在动手前改过一遍，与最初的写法相比：

- 伤害不是 `w.damage(e, n)`，而是套件导出的 `damage(w, e, n, from)`：`health` 是套件积木，系统层的 World 不该依赖它。17.9 的 `world.ts` 一项相应去掉 `damage`。
- `cameraFps` 的震动不用 `w.rand`：表现层每帧调用它会推进 World 的随机种子，而表现帧数因机器而异，模拟就不可复现了。改为由 `w.tick` 推出的伪随机。
- 发现 `look` 这类增量输入按固定步采样会重复或丢失，World 加了按帧累积（17.5 末尾），这是 `moveFps` 视角可复现、手感正确的前提。
- 补充了属性、状态的完整列表与 `damaged`、`died` 的 payload。

实施时的细节：

- 状态字段不能与属性同名（`defineBlock` 会报错），所以土狼时间的余量叫 `coyoteT`（属性 `coyote` 是时长），瞄准程度叫 `aim`（属性 `ads` 是瞄准时的速度，沿用 saltline `tuning.json` 的名字）。
- 增量累积只在 `ctx.input` 采样时生效；`pot test` 的注入指令与录像回放本来就是逐步的值，不受影响。界面捕获期间的增量直接丢弃，不留到捕获结束后。
- `w.raycast`、`w.overlap` 的选项加了 `solid`；`moveFps` 起身检查与 `aiChase` 的视线都只看 `solid` 的碰撞体，与 saltline 只看关卡盒一致。
- `moveFps` 起身检查等价于 saltline 的 `blocked(x, y + 0.05, z, r - 0.02, h - 0.05)`，用 `w.overlap` 的盒实现（严格小于，与 `blocked` 相同）。
- `moveFps` 的 `lastSafe` 只在着地、不低于 `ground.y - 0.01`、且在 `bounds` 内时更新；拉回时速度清零（saltline 的落水救援另有 1.5 米偏移和扣血，留给游戏积木）。
- `aiChase` 与 `aiPatrol` 各自有 `vel`、`grounded`；同一实体两个都有时，追击中由 `aiChase` 移动，闲着时由 `aiPatrol` 移动，任何一步只调用一次 `w.move`。
- `cameraFps` 的 `lockCursor`：`enter` 时锁定，`exit` 时释放。`moveFps` 不检查鼠标是否锁定（saltline 只在锁定时读 `look`），菜单等场合由流程或界面捕获屏蔽输入。
- 测试 `kit-fps.test.js` 11 个用例：增量输入（一帧半步、一帧两步、界面捕获）、走跑与瞄准的速度、视角、跳跃顶点（约 0.95，半隐式欧拉比 `jumpApex` 低约 `v0·dt/2`）、土狼时间、跳跃缓冲、低顶蹲伏、`fallY`/`bounds` 拉回、相机与光标、`health`/`damage`、`aiChase` 视线、`aiPatrol` 与让出。

第 5 步（saltline 玩家迁移）：

17.5、17.6 在动手前改过一遍：17.5 加了 `moveFps`、`cameraFps` 的 `active` 与 `health` 的 `order`；17.6 的金标准步数改为 840，并写明 collision 单元单独成立的理由。

实施时的细节：

- collision 单元在 `games/saltline/src/plugins/collision.tsx`，加载阶段排在 world 之后（“加载碰撞”）。盒由 `physics.ts` 新增的 `levelBoxes(level)` 给出：先是 `buildSolids` 的盒（层 `default`），再是 `origlevel` 的盒，`bulletOnly` 为 `bullet` 层、`playerOnly` 为 `playerWall` 层、其余为 `default`。旧的 `levelCollision(level, who)` 改为基于同一份 `levelBoxes` 过滤，敌人迁移前仍由 enemies 使用，两边的盒保证一致。
- 玩家的 `moveFps` 用 `layers: ['default', 'playerWall']`，`ground` 为 `{ y: 0, maxX: 码头边 }`，`bounds` 取关卡边界。
- 游戏积木两个：`slControl`（order -1）按阶段写 `moveFps.active`（intro 或 playing 且活着）、`cameraFps.active`（不是标题与结算）、`health.regen`（停用时为 0），并把武器的瞄准程度、设置里的灵敏度、反转、fov 写进去；鼠标未锁定时把 `sensitivity` 写成 0，代替旧版“只在锁定时读 look”。`slFeedback`（order 1）做受伤闪红的衰减、落地音效与震动、脚步声、落水救援（偏移 1.5 米、扣血）。
- `defineGame` 的 `controls` 为空时不再调用 `setControls`：saltline 有多个 `defineGame` 单元，后加载的空映射会把套件的映射清掉。
- 适配函数 `player(ctx)` 在 `types.ts`，返回 getter 对象，只有 `sprinting`（武器开火时打断冲刺）与 `shake` 可写，其余只读。实体 id 用模块级变量缓存：`ctx.world` 每次返回新的代理，不能当 WeakMap 的键，否则每次都全表 `query`（关卡有几百个碰撞实体），金标准用例从 2.5 秒变成 15.8 秒。缓存不是状态，失效时重新查询。
- 金标准 840 步直接通过，位置误差在 1e-4 内，`grounded`、`crouched` 逐步相等，生命误差 1e-3 内，`yaw` 1e-6 内，没有放宽容差。
- 相机位置改为插值（旧版取当前位置），刷新率高于 60Hz 时更平滑；视角角度仍取状态。
- 实机验证：intro 与 playing 可动，走 3.8 m/s、冲刺 6.4 m/s、跳高约 0.93 米；受伤、回血到 100、死亡后停用、重试回到出生点、暂停不能动都正常。World 开销实测每个固定步约 0.52 毫秒、每帧 `view.frame` 约 0.41 毫秒，帧率不受迁移影响。
- 源码字节数：迁移前 `player.ts` 8481、`physics.ts` 5906、`types.ts` 2654，合计 17041；迁移后 `player.tsx` 4675、`collision.tsx` 846、`physics.ts` 6574、`types.ts` 4363，合计 16458。玩家单元本身减少约 45%，增加的部分是适配函数与 `levelBoxes`，敌人迁移完成后适配函数可以删去。

第 6 步（saltline 敌人迁移）：

17.7 在动手前按实际做法重写过一遍：弹道不用系统的 `projectile`、`lifetime`（不知道 saltline 的暂停），表现比对状态而不由模拟调用，开火口改为固定偏移，行为只要求近似一致，`Collision` 移到测试夹具，一次提交完成。

实施时的细节：

- 单元在 `games/saltline/src/plugins/enemies.tsx`（替换 `enemies.ts`），`defineGame` 引入 `fps` 套件，`vars: { tokenGap: 0 }`。积木 `slFoe`（order 0）、`slGull`、`slHound`（order 1）、`slBolt`（order 2）；预制件 `gull`、`hound`（标签 `enemy`，带 `health`）、`bolt`、`boom`（`lifetime` 0.6 秒）。
- 暂停：积木在 `step` 开头检查阶段，`paused`、`title` 时直接返回，与旧版只在这两个阶段冻结一致（`dead` 时敌人照常活动）。
- 存活数与持有令牌数每步只统计一次（按 `w.tick` 缓存），`tokenGap` 在同一处减 `dt`。
- 生成仍走 `saltline/spawn` 事件，在事件里 `w.spawn(type, { at, slFoe: { pursuit }, health: { max } })`；`saltline/clear-enemies` 销毁敌人、弹道与爆炸并把 `tokenGap` 清零。
- 命中部件到实体的映射 `partOwner` 由表现层建模型时登记，子弹事件里查到实体后调用 `damage`，血量归零时转入 `dying`。鸥坠地时生成 `boom` 并销毁自身；犬倒地 9.7 秒后销毁，模型随实体消失回收。
- 弹道、爆炸的画面用对象池（32 个胶囊、4 个火球），按实体位置与 `lifetime.age` 绘制。
- 实机验证：开局 8 个敌人由 `pending` 生成，鸥发现玩家后进入 `combat` 并开火，玩家掉血，罗盘出现敌人标记；子弹事件击杀鸥、犬各一，鸥坠毁后消失，犬约 10 秒后回收，击杀数加 2；暂停 2 秒内敌人位置、模式与 `tokenGap` 不变；重试后敌人与弹道清空。运行日志无新错误。
- 源码字节数：迁移前 `enemies.ts` 28570、`physics.ts` 6574、`types.ts` 4363、`hud.ts` 12159、`game.ts` 10877，合计 62543；迁移后 `enemies.tsx` 29998、`physics.ts` 1610、`types.ts` 4634、`hud.ts` 12048、`game.ts` 10817，合计 59107（另有测试夹具 `saltline-collision.ts` 5100，不计入游戏）。敌人单元本身略增（行为照搬，多了积木声明、状态初值与对象池），减少主要来自 `Collision` 移出游戏。

第 7 步（加载进度）：

17.13 在动手前写好；实施时把“有要预热的实体时”改成“有 `scene` 时”（见 17.13 进度区间一节，apply 开始时还不知道实体数）。

实施时的细节：

- `LoadingService` 加 `window` 与 `within(lo, hi)`，非法区间（不满足 `0 <= lo <= hi <= 1`）抛错，`begin` 时重置为 `[0, 1]`。
- `WorldView` 把 `frame` 里的 enter/exit 抽成 `_enter`，新增 `warm(e)`（建 `EntityView` 并 enter，返回新建的积木表现数）与 `hasView(e)`。第一帧照常走 `_enter`，已建的表现不会重复创建。
- `defineGame` 的 apply：登记完成、`mergeVars` 之后，有 `load` 时先执行；`load` 的 `step` 只在启动加载期间（apply 开始时 `loading.active`）回报并可能让帧，热重载时直接返回已完成的 Promise。`load` 返回 Promise 时 apply 也返回 Promise，否则保持同步。之后挂载场景、设置界面，启动期间再逐个预热本挂载里带表现的实体，每个之后 `step("生成场景 k/n")`。
- `load` 不是函数时 `defineGame` 报“load 必须是函数”。
- saltline 的 game 单元在每个 `ctx.use` 前调用 `ctx.loading.within(本阶段进度, 下一阶段进度)`，循环后恢复 `[0, 1]`。world 单元仍自己报绝对进度，不受影响；collision、enemies 等 `defineGame` 单元的预热进度落在各自阶段内。
- 测试 `js/test/world-loading.test.js` 5 个用例：`load` 时机、按帧驱动的区间映射（读数据 0.4、生成场景 1/4 为 0.85、4/4 为 1）、`within`（0.5..0.7）与非法区间、热重载重跑不让帧且实体保留、`load` 非函数报错。
- 实机验证：重建 Runner 后 saltline 启动 5.35 秒、hello-tsx 0.05 秒，均无报错，画面正常。

第 8 步（写实套件）：

17.8 在动手前重写（atmosphere、surface 两块积木，dusk、overcast、night 三个预设，wetGround、metal、concrete 三种材质预设），实施与文档一致。

实施时的细节：

- 套件位于 `kits/realistic/index.ts`，用 `@pot/kit/realistic` 引入。导出 `presets`、`materials`、`lightningValue`、`resolveAtmosphere`、`resolveSurface` 和两块积木，执行 `node scripts/build.js` 后由 kits.json 打包进 Runner。
- 主方向光由 `view.enter` 创建，存在模块级 Map 中，不作为返回值（返回值会跟随实体变换）；`view.exit` 时销毁主方向光，关闭雾与反射，并把雨、湿度、积水归零。
- 闪电只在 `step` 中排期与抽取强度，然后发出 `lightning` 事件（`{entity, power, delay}`，delay 供雷声使用）；闪光由 `view.update` 按 `lightningValue` 缩放环境光与雾色，数值不变时跳过。
- 测试 `js/test/kit-realistic.test.js` 5 个用例：预设与覆盖、rain 与反射、缺省黄昏与未知预设、闪电排期与闪光恢复及 `active` 为 false、热重载去掉后的清理、surface 预设与报错。
- 实机验证：用临时演示游戏（地面、混凝土方块、金属球）在 dusk、overcast（rain 0.6）、night（rain 1）三个流程状态间切换，三种画面区别明显，平面反射与金属高光正常；切换后场景中只剩一个 atmosphere 实体，闪电事件按 3 秒后首次、之后每 6 到 9 秒一次触发，无报错。
- scene 不能读 `w.vars`（SceneArgs 只有 state、params、data），想随变量切换环境，应该用流程状态或带 key 的实体来驱动，演示即采用这种做法。

第 9 步（Skill、模板与文档同步）：

- `SKILL.md`：`defineGame` 的字段加上 `kits`、`load`，并用一句话列出三个套件；`references/world.md` 的目录说明同步更新。
- `references/world.md`：骨架示例加 `kits`、`load`；套件段加 `realistic`；新增“写实环境”一节（`atmosphere` 的预设、分节覆盖、`rain`、`reflection`、`lightning` 事件，`surface` 的材质预设，以及按流程状态切换环境的写法）和“加载进度”一节（`load(ctx, step)`、启动预热、80% 与 20% 的分配、`within`）。
- `references/api.md` 的 `ctx.loading`：加 `window`、`within(lo, hi)`，以及父单元挂 `defineGame` 子单元时的用法。`references/pitfalls.md` 的“启动很慢”一条指向 `load`。
- 模板 `templates/game/AGENTS.md` 加“套件”一节。不新增写实模板：写实环境只需在场景里加两三个实体，在 `world.md` 中给出示例就够了，多一个模板反而要多维护一份 `tests` 与哈希。
- `pot blocks` 能列出 `realistic` 套件和它的积木，用临时演示游戏跑 `pot check` 通过。

M3 收尾（遗留问题）：

- Escape 暂停：实机连续切换 6 次都正常（`escape`、`Escape` 两种键名都能识别）。之前报告的“不生效”是测试时玩家已经死亡（dead 阶段不响应暂停），代码没有问题。
- 存档卡在暂停：存档中 `resume` 被写成了 `paused`（调试时直接改 state 造成），之后“继续”和 Escape 都会回到 `paused`，出不来。game 单元加了 `resumable`：恢复时只回到 `intro` 或 `playing`，旧存档也能恢复。
- 玩家死后敌人：感知本来就只在 `playing` 阶段生效，弹道也只在 `playing` 阶段伤人，但已经开始的连发会继续打完。现在不在 `playing` 阶段时直接中止连发并交还令牌；敌人照常巡逻、搜索，死亡画面背后的世界不冻结。
- 敌人行为与旧版只是近似一致：新增 `js/test/saltline-enemies.test.js`，在真实关卡上锁定迁移后的行为（同样输入逐步相同；交战、预警、开火、掉血；暂停冻结；死后不再生成弹道；clear-enemies 清空）。撤掉上一条修复时，“死后”用例会失败。测试宿主的 MockEngine 补了 `localRotation` 缺省值。
- saltline 不改用 realistic 套件，维持 17.8 的结论。

### 17.13 加载进度

现状：低层有 `ctx.loading.step(text, progress)`，Runner 外壳在启动期间画加载界面与进度条；saltline 的低层单元写成 `async apply`，分阶段 `await` 报进度。`defineGame` 写的游戏没有插 `await` 的地方，只能显示“加载 单元名”；场景实体的表现（`view.enter`）要到加载结束后的第一帧才一次性创建，大场景会在进度条消失后卡一帧。

分三层，M3 做前两层：

1. 自动进度：启动加载期间（`loading.active`），`defineGame` 首次挂载场景后，把本挂载实体的表现逐个提前创建（顺序与 `view.frame` 相同），每个实体后 `step`，文字“生成场景 k/n”。游戏什么都不写就有真实进度，窗口不卡。之后的第一帧发现表现已建，不重复 enter。热重载与流程切换不预热，照旧在 `update` 里创建。
2. 声明式预载：`defineGame` 加可选的 `load?: (ctx, step) => void | Promise<void>`，在登记套件、积木、预制件、流程、`controls`、`vars` 之后、挂载场景之前执行，用来预读数据、模型、编译材质。`step(text, p)` 的 `p` 是本单元内的 0..1。
3. 自定义加载画面（不在 M3）：游戏用 `ui` 按加载进度自己画。要调整外壳与游戏绘制的切换时机，以后再做。

进度区间：

- 低层新增 `ctx.loading.within(lo, hi)`：设置接下来加载的单元可用的进度区间（绝对值），`begin` 时重置为 `[0, 1]`。由多个单元组成、自己报进度的父单元（如 saltline 的 game）在每个 `ctx.use(子单元)` 前调用；只有一个 `defineGame` 单元的游戏不用管。
- `defineGame` 单元在开始 apply 时读取区间：有 `load` 且有 `scene` 时，`load` 的 `step(p)` 映射到前 80%；只有 `load` 时映射到整个区间。apply 开始时场景还没挂载，不知道要预热多少实体，所以按有无 `scene` 划分。
- 预热从 `load` 实际报到的位置接着走到区间末尾（M3.5 第 10 步改，原为固定从 80% 开始）：`load` 什么都没报（只做同步准备）时预热独占整个区间，进度条不会先跳到 80% 再慢慢走。场景里没有带表现的实体时，剩下的部分由下一次回报补齐。
- 预热按权重推进（M3.5 第 10 步加）：积木的 `view.cost`（缺省 1）是建表现的相对耗时，实体的权重为它带表现的积木的 `cost` 之和，进度按累计权重算。整张关卡这类一个实体就要建几秒的积木给大的 `cost`，几百个小实体合起来也不会把进度条拉偏。预热结束后，最慢的 3 个实体（单个超过 100 毫秒）记一条 info 日志（实体 key 路径、积木、耗时），用来调 `cost` 与拆分积木。
- `load` 的 `step(text, p, until?)`：给了 `until` 时，还把接下来在 `load` 里 `ctx.use` 的子单元区间设为本单元内 `p..until` 映射后的绝对区间（相当于替调用者换算好再调 `within`）；`load` 结束后恢复为本单元的区间。游戏入口本身是 `defineGame`、又在 `load` 里挂低层子单元时用它（saltline 第 4 步起的 game.tsx），不必自己换算 80% 的分配。热重载时同样设置区间，只是不回报、不让帧。

约束：

- `load` 在每次 apply 时执行，包括热重载；它应可重复执行，靠服务的缓存去重。热重载时 `step` 不让帧，`load` 里也不要自己等帧（`ctx.loading.frame`、计时器）：回收与重新 apply 之间插进固定步，会把已脱离挂载的实体清掉（15.6）。
- 预热把 `view.enter` 从第一帧提前到本单元 apply 内，`enter` 依赖的资源须由本单元的 `load` 或此前加载的单元准备好。
- 测试 `world-loading.test.js`：`load` 的时机（积木、`vars` 已登记，场景尚未挂载）；区间映射与 `within`；预热后对象已建、第一帧不重复；按帧驱动的宿主会让帧并回报“生成场景”；热重载时 `load` 重跑、不让帧、实体保留。

## 18. M4 实施规格

M4 的目标见第 12 节：积木可以有 C# 实现，与 TS 实现互换，写标签的人不需要知道；实测跨语言开销；`pot block verify` 检验两种实现一致；移植碰撞和一个移动积木；评估 wasm 物理库。本节是实施规格，与第 7 节、6.5 不一致的以这里为准。

### 18.1 临时决定

- 存储仍是对象式（6.5 待决第 3 项暂不动）。原因：M1 到 M3 的哈希、热重载、存档、覆盖层、录制回放都建立在“World 是 state 里的普通对象”上，改成列式是一次大重构；而 Puerts 3.0.3 的 `ArrayBuffer` 在 JS 与 C# 之间是拷贝（`SetTransforms` 即如此），列式也做不到零拷贝。所以原生积木走第 7 节的退化方案：每步把用到这个积木的实体的字段打包进一个 `Float64Array`，跨一次语言边界，再解包写回。是否改列式等 18.2 的实测与 18.9 的性能对比出来再定。
- 原生实现只替换 `step`。`init`、`view` 始终是 TS。原生 `step` 不能调用 `w.emit`、`w.rand`、`w.spawn`、`w.destroy`、`w.query`；需要这些的积木按第 7 节“部分移植”拆开，或者留在 TS。
- 数值一律用 `double`，与 JS 的 number 相同；超越函数用 18.7 的 `PotMath`（照搬 V8 的实现），使两种实现可以逐位一致，`pot block verify` 先比哈希。
- 只有官方积木（系统与仓库 `kits/` 里的套件）有 C# 实现，放在 `com.pot.core`。游戏自带 C# 积木（第 7 节“分发”的第二种）接口相同，但 M4 不做 `extraPackages` 的打通。
- 本机只能测 Windows。iOS（不允许 JIT）与 Android 上的实测、wasm 在这些平台的可用性列为需要用户确认的项目。

### 18.2 跨语言开销实测

在 Runner 里实测，结果记进 18.14：

- 空调用：JS 调一个无参、无返回的 C# 静态方法，每次耗时。
- 带标量参数与返回值的调用。
- `ArrayBuffer` 往返：JS 传 1 KB、64 KB、1 MB 的 `Float64Array`，C# 原样返回，每次耗时与每 KB 耗时。
- 变换写入：1000 个场景对象逐个设置位置，对比一次 `setTransforms`。
- 纯 JS 基准：同样数据量的循环运算。

测量代码：`packages/com.pot.core/Runtime/PotBench.cs`（只含 `[Preserve]` 的测试方法）与 `js/scripts/bench-interop.js`（用 `pot eval` 在 Runner 里执行）。

### 18.3 布局

布局是积木的 TS 实现与 C# 实现之间的接口：一串按顺序排列的字段，每个字段有路径与类型，占若干个 double 槽。规范写法为 `<积木名>|<字段>:<类型>;<字段>:<类型>;...`，两边逐字比较，不一致就不用原生实现。

类型：

| 类型 | 槽数 | 说明 |
|---|---|---|
| `f` | 1 | 数 |
| `b` | 1 | 布尔，0 或 1 |
| `f<n>` | n | 定长数组，如 `f3` |
| `f?` | 2 | 可为 null 的数：有无、值 |
| `layers` | 1 | 碰撞层名数组或 null，按 World 的层号表换成位掩码；null 为全部层 |
| `axis` | 2 | 值是指令轴名的字符串，传的是本步这个轴的 x、y（只读） |
| `action` | 2 | 值是动作名的字符串，传的是本步的 down、pressed（只读） |
| `?{...}` | 1 + 子字段 | 可为 null 的对象：先一个有无槽，再按子字段排；null 时子字段为 0 |

推导：先 `props` 后 `state`，各按声明顺序。缺省值是数、布尔、数字数组、普通对象（展开为 `a.b` 路径）时自动推出类型；缺省值是 null、字符串、字符串数组，或者类型要用 `f?`、`axis` 这类时，积木在定义里给提示：

```ts
defineBlock({
  name: 'moveFps',
  props: MOVE_PROPS,
  state: MOVE_STATE,
  native: {
    layers: 'layers',
    ground: { '?': { y: 'f', maxX: 'f?' } },
    bounds: { '?': { min: 'f2', max: 'f2' } },
    fallY: 'f?',
    actions: { move: 'axis', look: 'axis', jump: 'action', sprint: 'action', crouch: 'action' },
  },
  step(me, e, w) { ... },
})
```

推不出类型、又没有提示的字段，整个积木就没有布局（`pot blocks --name` 说明原因），不能有原生实现。`pot blocks --name <积木>` 输出规范布局字符串，写 C# 实现时照抄。

### 18.4 原生实现的注册与选择

C# 侧：

```csharp
[PotBlock("moveTopdown", Kit = "topdown")]
public sealed class MoveTopdownNative : IPotNativeBlock
{
    public const string Layout = "moveTopdown|speed:f";
    public string LayoutString => Layout;
    public bool UsesCollision => false;
    public void Step(PotBatch b) { /* 对 b 里的全部实体执行一步 */ }
}
```

- `PotNative`（`[Preserve]` 静态类）在首次调用时用反射收集带 `[PotBlock]` 的类型；`PotNative.Blocks()` 返回 JSON：`[{ name, kit, layout, collision }]`。`Kit` 为空表示系统积木。
- JS 侧 `Host` 增加可选的 `nativeBlocks?(): string`、`nativeStep?(name, buf: ArrayBuffer): ArrayBuffer`、`nativeBodies?(buf: ArrayBuffer): void`。没有这些方法的宿主（Node、测试）就没有原生实现；测试宿主可以注入 JS 写的“假原生实现”，用来测打包、选择与 verify 的流程。
- 选择：World 在积木登记表变化后重新计算。一个积木用原生实现，要同时满足：宿主有同名实现；登记表栈顶的来源与实现的 `Kit` 对应（`kit:<名字>`，系统为 `system`），游戏自己覆盖或 eject 了的不用；TS 有布局且与 C# 的布局字符串相同。宿主有同名实现但布局不同时，告警一次，给出两边的字符串，改用 TS。
- `w.native`：`'auto'` 或 `'off'`（缺省；2026-12-03 起由 `'auto'` 改为 `'off'`，两宿主默认都跑 TS 实现，C# 实现保留，供 verify 与手动开启）；devtools 与 verify 用它切换。`pot query world` 列出当前使用原生实现的积木。

### 18.5 每步的批量执行

积木的 `step` 阶段，原生积木不再逐实体调用，而是：

1. 收集本步开始时存活、带这个积木的实体（顺序与 TS 相同：`data.entities` 的遍历顺序）。
2. 打包成 `Float64Array`：头部 `[数量, 每实体槽数, dt, tick]`，之后每个实体 `[id, pos×3, rot×3, 布局字段…]`。`axis`、`action` 按 `w.cmd(e)` 取值。
3. 用到碰撞的实现，在调用前检查碰撞表的版本，变了就用 `nativeBodies` 把全部碰撞体按 id 升序发过去（静态关卡只在首步发一次）。
4. 调 `nativeStep`，得到同样格式的缓冲区，把 `pos`、`rot` 与 `state` 里的字段写回实体；`props` 与 `axis`、`action` 不写回。
5. 出错（C# 抛异常、返回长度不对）时告警一次，这个积木改用 TS，不中断模拟。

缓冲区按积木复用，实体数不变时不分配。

### 18.6 原生碰撞

`collide.ts` 的 `BodyTable` 移植为 C# 的 `PotCollide`：`Move`、`Overlap`、`Raycast` 与 TS 逐行对应（候选按 id 升序、子步长 0.2、同样的 EPS 与分轴顺序），网格只是加速结构，可以自己实现。碰撞体缓冲区每个 `[id, 形状, 中心×3, 尺寸×3, 半径, 高, 层位, solid]`，与 TS 的 `BodyEntry` 对应。层名到位的映射由 JS 的碰撞表给出，最多 32 层。

只有原生积木在 C# 里调用 `PotCollide`；TS 积木的 `w.move` 仍走 TS，避免逐实体跨语言。

### 18.7 两个原生积木与 PotMath

- `moveTopdown`（topdown 套件）：打通流程用，没有超越函数。
- `moveFps`（fps 套件）：真正的移动积木，用到 `PotCollide.Move`、`Overlap`（起身检查）与 `sin`、`cos`、`exp`、`sqrt`、`hypot`。
- `PotMath`：`Sin`、`Cos`、`Exp` 照搬 V8 `base/ieee754`（fdlibm），`Hypot` 照搬 V8 `Math.hypot` 的缩放与补偿求和；`Sqrt` 用硬件。参数很大（`|x| > 2^19·π/2`）时三角函数走 fdlibm 的大参数分支，同样照搬。原生积木里不用 `System.Math` 的超越函数。
- C# 代码按 TS 的运算顺序逐句翻译（`a * b * c` 不改成 `a * (b * c)`），取余用 `%`（两边都是 IEEE fmod）。

### 18.8 `pot block verify`

```
pot block verify <积木> [--test tests/x.json] [--steps 600] [--tolerance 1e-9]
```

只能在 Runner 里跑（Node 没有原生实现）。devtools 命令 `verify`：

1. 当前不能处于暂停状态（模拟不走），否则报错。
2. 记下 World 数据的快照、指令来源与 `w.native`。
3. 两遍：先 `'off'` 后 `'auto'`。每遍把 World 数据换回快照的副本，设指令来源（有 `--test` 时用脚本的输入，`at` 相对于当前步；没有时零输入），连续执行 `steps` 步，逐步记下 World 哈希、这个积木的全部字段与实体变换，并累计这个积木 `step` 阶段的耗时。
4. 恢复快照、指令来源与 `w.native`。
5. 返回：`identical`（每步哈希都相同）、第一个不同的步与字段、各字段的最大偏差、`ok`（逐位一致，或最大偏差不超过容差）、两种实现在这个积木上的耗时。

注意：两遍会把规则与 TS 积木各执行一次，有副作用的（例如在 `step` 里放音效）会重复。积木没有原生实现时报“积木 X 没有可用的原生实现”，并给出原因（宿主没有、来源不符、布局不同）。

### 18.9 性能对比

临时演示游戏：平地上铺一些带 `body` 的盒子，N 个带 `moveFps` 的实体（同一份输入）。N 取 1、100、1000，用 verify 的耗时与 `pot query info` 的每步耗时，对比 TS 与 C#。另在 saltline 上跑一次，记下玩家积木两种实现的耗时。结果写进 18.14，并据此回答 18.1 留下的“是否改列式”。

### 18.10 wasm 评估

- 在 Runner（Windows、Puerts V8）里检查 `WebAssembly` 是否可用；手写一个小模块，测 JS 调 wasm 的单次开销，以及 JS 的 `Float64Array` 直接指向 wasm 内存（零拷贝）是否可行。
- 书面评估一个物理库（Rapier 的确定性版本）：体积、接口、跨平台确定性、接入方式（作为模拟侧的刚体，对应待决第 5 项）。M4 不接入。
- iOS 上 V8 无 JIT 时 WebAssembly 是否可用，本机测不了，列为需要用户确认的项目。

### 18.11 文件清单

新增：`js/runtime/src/world/layout.ts`（布局推导、规范字符串、打包与解包）、`js/runtime/src/world/native.ts`（原生实现的选择与批量执行）、`js/devtools` 的 verify 命令、`packages/com.pot.core/Runtime/Native/`（`PotNative.cs`、`PotBatch.cs`、`PotBlockAttribute.cs`、`PotCollide.cs`、`PotMath.cs`、`Blocks/MoveTopdown.cs`、`Blocks/MoveFps.cs`）、`PotBench.cs`、`js/scripts/bench-interop.js`。

修改：`registry.ts`（`native` 提示）、`world.ts`（步中调度、`w.native`）、`collide.ts`（版本号与导出缓冲区）、`host.ts`、`unity.ts`、`kits/topdown`、`kits/fps`（布局提示）、`headless.js`、`cli.js`、`mcp.js`、`js/test/helpers.js`（假原生实现）、Skill。

### 18.12 测试

| 文件 | 覆盖 |
|---|---|
| `world-layout.test.js` | 自动推导与提示；规范字符串；推不出时的原因；打包、解包往返；`axis`、`action`、`layers`、`?{}` |
| `world-native.test.js` | 用 JS 假原生实现：选择规则（来源、覆盖、布局不同时告警并回退）；批量执行结果与 TS 逐位相同；出错回退；`w.native = 'off'`；碰撞体缓冲区只在版本变化时发送 |
| `block-verify.test.js` | verify 的两遍、恢复快照、哈希相同时 `identical`、故意改坏假实现时给出第一个不同的步与字段 |
| `dmath.test.js` | `dmath.sin/cos` 的特殊值、与 `Math` 的差不超过 1 ulp、奇偶性、fdlibm 的已知结果（与 C# `PotMath` 的逐位比较在 Runner 里做） |

C# 侧没有自动化测试，靠 Runner 里的 verify：`moveTopdown` 用 hello-tsx 的 `tests/*.json`，`moveFps` 用 saltline 的玩家输入。

M4 验收：`npm test` 通过（pot_gfx 一致性用例除外）；两个原生积木的 verify 逐位一致（做不到时说明原因并给出最大偏差）；18.2 与 18.9 的测量表；wasm 评估结论。

### 18.13 实施顺序

1. 跨语言开销实测（18.2）。
2. 布局（18.3）与 `pot blocks` 输出布局。
3. 原生实现的选择与批量执行（18.4、18.5），先用 JS 假原生实现测通。
4. C# 桥与 `moveTopdown` 的 C# 实现，Runner 实测 hello-tsx。
5. `pot block verify`（18.8）。
6. 原生碰撞、`PotMath` 与 `moveFps` 的 C# 实现（18.6、18.7），verify saltline。
7. 性能对比（18.9）。
8. wasm 评估（18.10）。
9. Skill 与文档同步。

### 18.14 实施时补充的约定

按实施顺序记录，与上文不一致的以这里为准。

第 1 步（跨语言开销实测）：

测量条件：Windows Runner（IL2CPP，Puerts 3.0.3 V8），AMD Ryzen 9 9950X；`node js/scripts/bench-interop.js`，C# 侧为 `PotBench.cs`。

| 项目 | 每次 |
|---|---|
| 空调用 `Noop()` | 0.015 µs |
| 标量参数与返回值 `Add(a, b)` | 0.055 µs |
| 传入 1 KB / 64 KB / 1 MB | 0.6 µs / 23 µs / 220 µs |
| 往返 1 KB / 64 KB / 1 MB | 1.65 µs / 67 µs / 620 µs |
| 往返加一遍计算 1 KB / 64 KB / 1 MB | 1.75 µs / 73 µs / 690 µs |
| 纯 JS 运算（每元素 `a*0.999+sqrt(a+1)`） | 0.0061 µs |
| 纯 C# 同样运算 | 0.0016 µs |
| 1000 个对象逐个设位置 | 1500 µs |
| 1000 个对象一次 `setTransforms`（只写位置，含 JS 填数） | 100 µs |

结论：

- 第 7 节“一次跨语言调用的代价是纯 JS 运算的数百倍”在这个平台不成立：空调用约等于 2 到 3 次 JS 运算，标量调用约 9 次。贵的是封送与引擎侧的工作：逐个设位置每个 1.5 µs（数组参数加 Unity Transform），是一次批量写入的 15 倍。
- 缓冲区往返约 0.6 µs/KB（约 1.6 GB/s），与数据量成正比，固定开销约 1 µs。1000 个实体、每个 60 个 double（480 字节）往返约 0.3 ms。
- 同样的数值运算 C# 比 V8 快约 4 倍。
- 所以 18.1 的退化方案（每步打包拷贝）够用：拷贝的开销远小于把运算搬到 C# 省下的时间，暂不需要列式存储。逐实体跨语言（例如 TS 积木逐个调 C# 的碰撞）也不算贵，但每次还要封送参数和结果，仍按批量设计。
- 这些数字只代表有 JIT 的 V8 加 IL2CPP。iOS 上 V8 无 JIT，JS 运算会慢一个数量级，C# 积木的收益更大；需要在设备上实测（列为需要用户确认的项目）。

第 2 步（布局）：

- 可为 null 的对象在规范字符串里展开成扁平条目：先 `ground:?`（有无槽），再 `ground.y:f;ground.maxX:f?`，不写成 `?{...}` 嵌套，两边按 `;` 切开即可解析。18.3 的表里 `?{...}` 一行以此为准。
- 实现在 `js/runtime/src/world/layout.ts`：`deriveLayout`（按定义对象缓存）、`packBatch`/`unpackBatch`、单个实体的 `packEntity`/`unpackEntity`。解包时数字数组原地写（长度相同时），`f?` 为 0 写回 null，`?` 为 0 时整个对象写回 null。缓冲区长度或实体 id 不符时抛错。
- 类型为 `f` 但运行时不是数时打包成 NaN，不报错；校验留给 verify。
- `layers` 位掩码按无符号 32 位存进 double，null 为 `0xFFFFFFFF`。
- `pot blocks` 的积木项：有 `step` 的积木带 `layout`（规范字符串）或 `layoutError`（原因）。`moveFps` 加了提示（`layers`、`ground`、`bounds`、`fallY`、`actions`），布局共 54 个字段。
- 测试 `world-layout.test.js` 5 个用例。

第 3 步（原生实现的选择与批量执行）：

- 18.3 补一种提示：以 `@` 开头的键不是字段，而是写死名字的输入，类型只能是 `axis` 或 `action`，排在全部字段之前。`moveTopdown` 的 `step` 直接读 `w.cmd(e).axis('move')`，没有对应字段，加了 `native: { '@move': 'axis' }`，布局为 `moveTopdown|@move:axis;speed:f`。提示只在定义上，不进 World 数据，hello-tsx 的哈希不变。
- 调度在 `js/runtime/src/world/native.ts`（`NativeBlocks`）。`WorldService` 改为绑定宿主安装（构造参数多一个 `host`）。`w.native` 只接受 `auto`、`off`；`w.nativeBlocks.reason(名字)` 给出不能用原生实现的原因；`pot query world` 的结果多一项 `native`（当前走原生实现的积木）。
- 选择结果按登记表的 `version` 缓存，热重载改了积木后重新计算。布局不同的告警按内容去重，只出现一次。
- 出错回退：解包前先校验全部实体的 id，校验失败或 C# 抛错时什么都不写回，本步由 TS 执行，之后这个积木一直用 TS，直到 `w.nativeBlocks.reset()`。
- 层号表放在 World：`w.layerMask(名字数组)`、`w.layerBit(名字)` 按出现顺序分配位号，超过 32 层告警。
- 测试 `world-native.test.js` 6 个用例，用 JS 写的假原生 `moveTopdown`：结果与 TS 逐位相同、`off`、布局不同、来源不对（套件不符、游戏覆盖）、出错与格式不对时回退、宿主没有原生实现。

第 4 步（C# 桥与 moveTopdown）：

- C# 接口与 18.4 的示意有出入：`IPotNativeBlock` 的成员是 `Layout`（布局字符串属性）、`UsesCollision`、`Bind(PotBatch)`（首次使用时取字段偏移，`b.Offset("speed")`）、`Step(PotBatch)`（对整批实体执行，原地写 `b.Data`）。`PotBlockAttribute` 继承普通 `Attribute`，实现类另加 `[Preserve]`（IL2CPP 裁剪）。文件在 `packages/com.pot.core/Runtime/Native/`：`PotBlock.cs`（特性、接口、`PotBatch`）、`PotNative.cs`（反射收集、`Blocks`、`Step`、`Bodies`）、`PotCollide.cs`（第 4 步只存缓冲区）、`Blocks/MoveTopdown.cs`（命名空间 `Pot.Blocks`）。
- `PotBatch` 自己解析布局字符串算偏移（类型的槽数与 `layout.ts` 相同），每块积木一个，`Data` 数组按长度复用。返回时新建 `byte[]` 交给 Puerts（拷贝），与 18.2 测的“往返”一致。
- `moveTopdown` 的 C# 实现照 TS 的 `if (!x && !y)`：0、-0、NaN 都算没有输入。
- 实机：Runner 启动 hello-tsx 后 `PotNative.Blocks()` 返回 `moveTopdown`，`w.inspect().native` 为 `['moveTopdown']`，注入 move 轴后玩家由 C# 实现移动，没有告警。两种实现的逐步比对在第 5 步用 verify 做。

第 5 步（pot block verify）：

- 实现在 `js/runtime/src/world/verify.ts`，由 `w.verifyNative(积木, { script, steps, tolerance })` 调用；devtools 命令 `verify`；CLI `pot block verify`，MCP `pot_block_verify`。`--test` 的相对路径先按当前目录找，再按 Runner 正在运行的游戏目录找。Dev Server 的命令白名单加了 `verify`，这条命令的超时是 10 分钟。
- World 为此加了 `w.stepNow()`（立即执行一步）、`w.commandSource`、`w.overlayActive`。
- 逐步比较的字段：带这个积木的实体的 `pos`、`rot` 与积木的全部字段（数组、对象展开成 `vel.0`、`stride.walk`）。数值个数乘步数超过 200 万时只比最后一步（结果里 `perStep: false`），每步的 World 哈希仍然全比。
- `ok`：每步哈希都相同；或者有字段差异但最大偏差不超过容差。哈希不同而字段全同（差异在别的积木或 vars）时 `ok` 为 false。
- 计时：宿主的 `now()`。Unity 上是 C# 的 `PotNative.Now()`（Stopwatch），`Time.realtimeSinceStartupAsDouble` 被 IL2CPP 裁剪掉了，取不到。Runner 的 V8 没有 `performance`。`tsMs`、`nativeMs` 是这个积木 step 阶段的累计耗时；`tsStepMs`、`nativeStepMs` 是整个模拟步（不含 verify 自己的哈希与记录）。
- 测试 `block-verify.test.js` 4 个用例（假原生实现）：逐位一致与恢复、偏差的定位与容差、零输入与参数检查、没有原生实现与 devtools 命令。
- 实机：hello-tsx 的 `tests/all-coins.json`（395 步）与 `tests/first-coin.json` 延长到 2000 步，C# 的 `moveTopdown` 与 TS 逐位一致（`identical: true`）。

第 6 步（原生碰撞、PotMath 与 moveFps）：

- 18.7 的“照搬 V8 的 fdlibm”不成立：这个 Runner 的 V8 的 `Math.sin`、`Math.cos` 是从 glibc 移植的查表实现，与 fdlibm 在约 3% 的输入上差 1 ulp（实测 3.5 万个输入里 sin 1022 个、cos 983 个）；`Math.exp`、`Math.hypot` 与 fdlibm、V8 的 Torque 实现逐位一致。不凭记忆照搬 glibc 的表，改为：内核提供确定性数学 `dmath`（`js/runtime/src/world/dmath.ts`，fdlibm 的 sin、cos，从 `@pot/core` 导出），模拟积木在 `step` 里用 `dmath.sin/cos` 代替 `Math.sin/cos`；C# 的 `PotMath.Sin/Cos` 是同一算法。这对 M5 帧同步与 M6 换 JS 引擎也是必要的（不同引擎的 `Math.sin` 不保证相同）。fps 套件的 `forward`、`right` 已改用 `dmath`，saltline 玩家金标准仍然通过。
- `dmath` 与 `PotMath` 的三角函数在 `|x|` 超过 `2^19·π/2`（约 82 万弧度）时没有照搬 `__kernel_rem_pio2`，各自退回 `Math`/`System.Math`，不保证一致。`PotMath.Max/Min` 按 JS 语义处理 NaN 与正负零（`System.Math.Max(0, -0)` 是 -0）。
- 实测（Runner 里 `PotBench.MathBatch` 对 `pot.dmath` 与 `Math`）：sin、cos 对 `dmath` 各 34778 个输入、exp 对 `Math.exp` 34786 个、hypot 对 `Math.hypot` 20007 组，全部逐位相同。
- C# 碰撞 `PotCollide` 只移植了 `move` 与盒的 `overlap`（`moveFps` 用到的），`raycast` 与球的 `overlap` 没有移植。候选按 XZ 包围盒逐个筛（没有网格），按 id 升序遍历：JS 的网格只是更大的超集，多出的碰撞体在精确判定里都不命中，结果相同。
- 碰撞体同步：`BodyTable` 加 `version`（增、删、改时加一）与 `exportNative`；World 在用到碰撞的原生积木执行前比较碰撞表版本与等待销毁的 id 列表，变了才发。缓冲区格式见 `PotCollide.cs` 的注释。静态关卡只发一次。
- verify 结果加了 `changedSteps`（TS 那一遍里积木字段有变化的步数）。起因：第一次在 saltline 上 verify 时玩家已经死了，`moveFps.active` 为 false，两边什么都没做，结果“逐位一致”却没有意义。为 0 时要换一段输入或先让实体动起来。
- 实机（saltline，开新局、清掉敌人，用玩家金标准的 840 步输入，去掉落水传送）：未锁鼠标（灵敏度被置 0）时 778 步有变化，锁定鼠标、初始 yaw 37.5° 时 788 步有变化，C# 的 `moveFps` 都与 TS 逐位一致（`identical: true`）。
- 顺带发现：saltline 有 559 个碰撞体，`BodyTable.sync` 每个固定步重算全部签名（字符串拼接），约 0.6 ms，是 `moveFps` 在 TS 与 C# 两边耗时的大头。留给第 7 步的性能对比一并说明。
- Runner 的 V8 里 `typeof WebAssembly` 为 `undefined`（第 8 步的前提）。

第 7 步（性能对比）：

测量对象：临时游戏 fpsbench（平地、40 个带 `body` 的盒子，N 个带 `moveFps` 的实体，同一段 600 步输入：前进、转视角、冲刺、蹲、周期起跳），在 Runner 里用 verify 的计时；每个 N 先跑一遍预热再计数。三个 N 两种实现都逐位一致。

测量过程中发现并修了两处 TS 侧的问题，修之前的数字（TS 每实体每步约 96 µs）不能用：

- 经 `ctx.world` 调用 World 的方法时，`this` 是 cordis 的代理，World 内部每次属性访问都要过代理（每次还新建函数、`defineProperty`）。verify 与 `stepNow` 就是这样调用的，于是两遍的耗时都被放大一个数量级。改为在构造时绑定原始实例（`w.stepNow`、`w.verifyNative` 是构造时赋值的箭头函数）。平时由 `fixed-update` 驱动的步本来就是原始实例，不受影响。
- `w.data`、`w.dt` 每次都经根上下文的代理取 `state`、`clock`，`w.move` 一次要取好几回。改为模拟步内缓存（步开始时取一次，步结束清掉），步外照旧每次重新取。这一条对所有游戏的正常运行都有效。
- 另把布局的打包、解包改为按布局生成专用函数（`compileLayout`，`new Function`），与通用版逐位相同（测试比对），1000 个实体时 JS 侧从每步 1.29 ms 降到 0.59 ms。

结果（Windows Runner：V8 有 JIT，C# 为 IL2CPP；毫秒每步）：

| N | TS `moveFps` | C# `moveFps`（含打包、拷贝、解包） | 其中跨语言调用（拷贝与 C# 计算） |
|---|---|---|---|
| 1 | 0.036 | 0.035 | |
| 100 | 0.113 | 0.165 | |
| 1000 | 0.882 | 1.113 | 0.49 |

无 JIT 的估算（Node `--jitless`，1000 个实体；C# 侧不受 JIT 影响，沿用上表的 0.49）：TS 4.63 ms；原生的 JS 侧 2.10 ms，加 C# 侧约 2.6 ms，原生快约 1.8 倍。有 JIT 时 Node 的数字是 TS 0.87、原生 JS 侧 0.33。

结论：

- 有 JIT 时，`moveFps` 这类“每实体几十次浮点运算加一次碰撞”的积木，TS 每实体约 0.9 µs，已经够快；C# 计算本身快约 4 倍，但每步把 61 个槽（488 字节）在两边打包、拷贝、解包的开销把优势吃掉了，原生反而慢 25%。
- 无 JIT 时（iOS）TS 慢约 5 倍，原生快约 1.8 倍，有意义。但打包、解包也是 JS，同样变慢，占了原生开销的八成。
- 下一步不是改列式，而是第 7 节约束 1“配置一次性跨过去”：属性在实体创建时（或属性变化时）发一次，C# 侧按实体 id 缓存，每步只传状态、输入与变换。`moveFps` 的 61 个槽里 37 个是属性，可省六成的打包与拷贝。这需要属性变化的检测（运行期补丁、覆盖层、热重载都会改属性），记为 M4 之后的待办；18.5 的“每步打包全部字段”暂时保留。
- 18.1 留下的“是否改列式”：暂不改。列式能免掉打包、解包，但现在的瓶颈在“每步传属性”，先做上一条；等 iOS 实测后再评估。
- 原生积木更适合计算重的积木（大量射线、寻路、群体避让），或者无 JIT 的平台。`pot block verify` 会给出两种实现的耗时，游戏可以按实测决定要不要用（`w.native = 'off'`）。
- saltline 的 `BodyTable.sync` 每步重算 559 个碰撞体的签名（约 0.6 ms，第 6 步记录）仍是 TS 侧的大头之一，也记为待办（例如只对标了可移动的碰撞体重算）。

第 8 步（wasm 评估）：

- Windows Runner（Puerts 3.0.3 自带的 V8）里 `typeof WebAssembly` 为 `undefined`；`SharedArrayBuffer`、`Atomics`、`BigInt64Array` 都有。JS 调 wasm 的开销、`Float64Array` 直接指向 wasm 内存是否可行，都无从测起。
- 静态检查各平台的 V8 二进制（只作旁证）：Android 三个 ABI 的 `libPapiV8.so` 里连 `WebAssembly.Module` 字符串都没有，应是构建时关掉了 webassembly；Windows、macOS、Linux、iOS、OpenHarmony 的二进制里有这个字符串，但 Windows 上运行时没有暴露。
- iOS 不允许 JIT，V8 只能无 JIT 运行；V8 在无 JIT 模式下不支持 wasm（Node 加 `--jitless` 时也会提示关掉 `expose_wasm`）。所以即使重新编译 Puerts 的 V8 打开 webassembly，iOS 上也用不了，而 iOS 恰恰是最需要原生加速的平台（第 7 步）。
- 物理库的书面评估（以 Rapier 为例）：Rapier 的 JS 版（`@dimforge/rapier3d-deterministic`）只有 wasm 构建，打开增强确定性后跨平台结果一致，wasm 约 1.5 到 2 MB，接口经 wasm-bindgen。按上面的结论，它在 Runner 里用不了。
- 结论与建议（第 14 节待决第 5 项）：不走 wasm。模拟侧的刚体如果要做，走 M4 的原生积木路径：TS 留参考实现（或只在有原生实现的宿主上提供刚体），C# 用确定性的物理库（BEPUphysics v2、Jitter2 一类的纯 C# 库）或自己写的简化刚体。跨架构（x64 与 ARM）的浮点一致性要另行验证，第 6 步的逐位一致只在同一台 x64 机器上测过。在这之前，刚体仍只在表现侧用宿主物理（不确定，不进 World）。这一条需要用户确认。
- 第 7 节、18.10 里“wasm 与 C# 同样的接口”的设想暂不实施。

第 9 步（Skill 与文档同步）：

- Skill：`references/world.md` 的积木规则加了“三角函数用 `dmath`”，新增“原生积木（C#）”一节（现有的原生积木、`w.native`、`pot block verify` 与 `changedSteps`、何时值得用、布局字符串）；`SKILL.md` 的验证顺序补 verify，索引更新；`references/unity-side.md` 的“C# 侧的坑”补写原生积木的要点与 IL2CPP 裁剪引擎 API 的坑。
- 文档：18.12 测试表加 `dmath.test.js`；第 14 节待决第 3、5 项补 M4 的结论。

M4 验收：

- `npm test` 274 个用例，273 个通过，唯一失败的是一直失败的 pot_gfx 一致性用例；`tsc` 通过；hello-tsx 的两个测试哈希不变，saltline 玩家金标准通过。
- 两个原生积木逐位一致：`moveTopdown` 在 hello-tsx 的 `all-coins`（395 步）与 `first-coin`（延长到 2000 步）；`moveFps` 在 saltline 的 840 步玩家输入（未锁鼠标 778 步、锁定并转视角 788 步有变化），以及 fpsbench 的 1、100、1000 个实体各 600 步。
- 测量表见第 1 步（跨语言开销）与第 7 步（性能对比）；wasm 评估见第 8 步。

M4 留下的待办：

- 原生积木的属性只传一次（第 7 节约束 1），需要属性变化的检测。
- `BodyTable.sync` 每步重算全部碰撞体签名，saltline 上约 0.6 ms。
- iOS、Android 真机实测（无 JIT 的 TS 耗时、IL2CPP 在 ARM 上与 x64 是否逐位一致，Android 上 clang 可能把乘加合成 FMA）。
- C# 碰撞只移植了 `move` 与盒的 `overlap`；`dmath` 的三角函数在超大参数时不保证一致。
- 游戏自带 C# 积木（`extraPackages`）没有打通。

## 19. M3.5 saltline 全面迁移（施工说明）

M3 把 saltline 的玩家和敌人换成了积木，但渲染、武器、界面、导演逻辑仍是低层单元，模型、贴图、着色器都在游戏目录里，手写源码只少了 0.3%。本阶段用 saltline 验证整套架构：游戏目录只留 TSX 与配置数据，风格需要的东西都在套件里。迁移中发现架构说不通的地方随时调整，调整记在 19.5。

判断归属的标准：换一种玩法（例如用同样的套件搭一个大逃杀）还用得上的，进套件；只属于 saltline 这一局玩法的（中继、增援节奏、撤离、结算），留在游戏。

### 19.1 目标结构

```
games/saltline/
  manifest.json  tsconfig.json  icon.png
  data/flow.json  level.json  tuning.json   玩法配置
  src/plugins/game.tsx                     唯一的单元，唯一的 defineGame
  src/parts/*.tsx                          本游戏的积木、预制件、界面组件（导演、中继、增援、撤离、hud、菜单）
```

删除 `src/lib`、`src/vendor`、`data/shaders`。`src/parts` 里的文件只导出定义，不调用 `defineGame`、不注册单元（现在 `player.tsx` 里自带一个 `defineGame`，是 M3 为了逐个替换单元的过渡写法）。

### 19.2 套件划分

| 套件 | 定位 | 从 saltline 移入 |
|---|---|---|
| `realistic` | 写实风格：渲染管线、材质、模型工具、特效、音效 | `orig/port`、`vendor/three-geo`、`geo`、`meshes`、`mats`、`sl-shaders`、`sl-patch`、`pac9-mats`、`textures`、`post` 与后处理着色器、`fx`、`decals`、`sfx`、`math`、`palette`，以及第一人称视图模型 `gun`、`hands` 与对应着色器 |
| `harbor`（依赖 `realistic`） | 港口场景内容：道具模型、关卡构建、关卡碰撞盒 | `level`、`origlevel`、`collision` 的碰撞盒、中继模型，以及 `apron`（地面积水）、`sea`（海面）、`rain`（雨幕与檐口滴水）与对应着色器（第 8 步从 realistic 移来：三者的范围、积水斑块、码头线、海面轮廓、室内盒都是这张图的，换一张图用不上） |
| `mech`（依赖 `fps`、`realistic`） | 机械敌人：模型与行为积木 | `gull`、`hound`、`models`，`enemies` 里的 `slFoe`、`slGull`、`slHound`、`slBolt`（去掉 `sl` 前缀） |
| `fps` | 第一人称玩法 | 新增枪械逻辑积木（弹匣、射速、散布、换弹、命中射线），saltline 的 `weapon` 逻辑移入 |

套件里的代码不得依赖某个游戏的阶段、事件名或全局状态：敌人“何时追击、打到谁”由属性和事件给出；`decals` 的 `surfaceAt` 依赖 `origlevel`，改为由调用方传入表面查询。小文件（`physics`、`rating` 等）按用途归入，纯属本游戏的留在 `src/parts`。

套件按玩家能认出来的东西提供（第 11 步加）：一个地方（港口）、一种敌人（机械猎犬、机械飞鸥）、一把枪，不按引擎的分层（碰撞、模型、着色器）切。一个地方由套件导出的地图组件给出，碰撞、外观都在里面：harbor 导出 `<Harbor>`，游戏不再自己拼碰撞盒与布景（第 11 步时天气也在里面，第 14 步移到游戏的关卡）。套件可以导出函数组件（`.tsx`），组件里只用本套件与所依赖套件的积木，和游戏的组件一样写。这条也为积木预览（19.6）留出入口：预览一个地方就是只放它的地图组件，预览一种敌人就是生成它的预制件，所以地图组件要能脱离具体游戏单独放。

名词（第 14 步定）：名字相同就指同一个东西，游戏领域里约定俗成的意思优先。

| 名词 | 含义 | 在哪 |
|---|---|---|
| 场景（scene） | 一个流程状态下世界里的全部实体：关卡、玩家、导演、配乐。切流程状态时按 key 对比重建，标 `keep` 的留下。`ctx.scene` 是引擎的画面接口，积木的 `view` 用它往画面里放物体、光、天空、雾 | 框架：`defineGame.scene`、`ctx.scene` |
| 地图（map） | 一个地方：地形、碰撞、模型，以及跟时段天气无关的环境动态（海浪、起重机、远处闪灯、海鸥）。不含时段、天气，也不含任务；不给属性也能放出来 | 套件：harbor 的 `<Harbor>`（`map.tsx`） |
| 时段（atmosphere） | 一天里的什么时候：主光、天空、环境光、雾、后处理、画质档 | realistic 的 `atmosphere` |
| 天气（weather） | 雨（雨量、湿度、积水、雨色、风、雨声）与闪电。地图自己画雨幕、积水时读它；自己画了雨就告诉它（`paintRain`），它就不再撒内置雨滴 | realistic 的 `weather` |
| 关卡（level） | 一关：地图 + 时段 + 天气 + 布置。同一张地图换时段、天气、布置就是另一关 | 游戏：saltline 的 `<Level>`（`parts/level.tsx`）与 `data/level.json` |
| 布置 | 一关在地图上的点位：出生点、目标（中继）、敌人出生点、撤离点、标题镜头路线 | 游戏：`level.json` |
| 流程状态（flow state） | 标题、一局、暂停这类大的切换，切换时场景按 key 重建 | `defineGame.flow` |
| 阶段（phase） | 一局里的小阶段（开场、交战、阵亡、撤离），由导演切换，不重建场景 | saltline 的 `play` 子状态（`play.intro` 等，23.12；原为 `vars.sl.phase`） |
| 导演（director） | 按关卡的布置推进一局：开场、刷敌、目标、撤离、结算 | saltline 的 `slDirector` |
| 外观积木 | 只有表现（`view`）的积木，例如 harbor 的 `harborLook` | 套件 |

不再用的说法：“场景组件”改叫地图组件，“场景积木”改叫外观积木（都和“场景”撞名）；“地方”（place）就是地图；harbor 里的 `level` 都改掉（`harborLevel`、`buildLevel`、`origLevel`、`LEVEL_LAYER`、标签 `level`），`level` 只指游戏的关卡。

### 19.3 架构调整

A. 套件资源。套件除代码外还能带数据文件（着色器、JSON）。`ctx.data` 与 `ctx.gfx` 的路径可以写成 `@pot/kit/<名字>/<路径>`，读取次序：游戏的 `data/kits/<名字>/<路径>`（发布时复制的副本，或弹出后的副本），再回退到宿主的套件目录（`host.readKit`）。着色器里 `#include` 的相对路径按包含它的文件解析，可以跨进套件。读者登记与热重载规则同普通数据文件（DataService 按完整路径登记读者，dev agent 收到套件资源的变化时同样强制重载）。`kits.json` 收录 `.vert`、`.frag`、`.glsl`。`pot build` 把游戏用到的套件（按打包时实际引入的模块统计）的资源复制到发布包的 `data/kits/<名字>/`，游戏自己的副本优先；`pot eject` 把资源复制到 `data/kits/<名字>/`（代码与 JSON 仍复制到 `src/kits/<名字>/`），代码里带资源扩展名的 `'@pot/kit/<名字>/…'` 字符串不改写，运行时自然读到游戏的副本。资源指扩展名不是 `.ts`、`.tsx`、`.js` 的文件。

B. 积木的宿主能力。模拟侧（`init`、`step`）只读写实体与 World，不拿 `ctx`；音效、震屏、特效等表现由 `w.emit` 发事件，表现侧（积木的 `view`、套件或游戏的表现积木）处理。不再用模块级的 `host` 变量（现在 `player.tsx` 的写法）。需要新增的 World 能力在实施时补，记在 19.5。

C. 导演逻辑。开局、中继、增援、撤离、结算写成积木，挂在一个单例实体上；阶段走 `flow`（暂停用 `pause: true` 的暂停状态）；`GameState` 改放 `w.vars`；`lib/bus` 的事件改用 `w.emit` 与 `rules`，事件名与载荷在 `src/parts` 里声明类型。

D. 界面。`hud`、`menu` 从即时模式 `ctx.ui` 改为 `ui` 树；罗盘、准星等自绘部分用 `ui.draw`。

E. 组装。`game.tsx` 是唯一的 `defineGame`：`kits` 列出 `fps`、`realistic`、`harbor`、`mech`，`blocks` 与 `prefabs` 列出 `src/parts` 的定义，`scene` 布置玩家、关卡、环境与导演实体，`ui` 组装界面。

F. 积木钩子的类型。`init`、`step` 的参数是 `(me, e, w)`，`view` 的 `enter`、`update`、`exit` 另有 `ctx` 与 `objs`。`e` 的类型是 `EntityData`，`pos`、`rot`、`scale` 为 `Vec3`；`w` 的类型是 `World`：给游戏代码（积木、规则的 `do`、流程的 `enter`、界面函数）用的接口，只有时间（`dt`、`tick`、`time`）、`vars`、`flow`、`overlayActive`、`rand`、`cmd`、实体增删查（`spawn`、`destroy`、`get`、`query`、`count`、`matches`）、物理查询（`move`、`raycast`、`overlap`）、事件（`on`、`emit`、`emitUI`）、`goto`、插值用的 `prev`、表现层的部件登记 `view`（`bindPart`、`unbindPart`、`partOf`）与作缓存键的 `registry`。`WorldService` 实现它；挂载、补丁、录制、指令来源、原生实现等框架内部能力不在里面，框架与开发工具照旧用 `WorldService`，游戏 `load` 里的 `ctx.world` 也还是它。`enter` 返回场景对象（`Entity`）、它们的数组或不返回，`objs` 是 `Entity[]`。`e.b` 按积木名带类型（第 6 节 `EntityData` 下的说明）：系统积木与套件积木是 `props & state`，套件用 `GameBlockData` 与 `BlockMe` 声明。起因：这些参数原来都是 `any`，导演里写错的 `w.down`（应为 `w.cmd().down`）类型检查发现不了，中继一直切不断。

### 19.4 步骤

每一步行为不变（或差异有记录），`npm test` 通过、saltline 的 `pot check` 通过、玩家金标准与敌人回归测试通过后单独提交。第 3、8、9、10 步另在 Runner 里实机验证。

1. 本节文档与第 12 节里程碑行。
2. 套件资源（19.3 A）：DataService、gfx 预处理、dev agent 热重载、`kits.json`、`pot build`、`pot eject`，补测试。
3. 资产搬家：`src/lib`、`src/vendor`、`data/shaders` 按 19.2 机械地移入套件，游戏改为从 `@pot/kit/*` 引入，行为不变。回归测试的引用路径同步改。
4. 单一 `defineGame`：`player`、`enemies`、`collision` 改为 `src/parts` 里只导出定义的模块，由 `game.tsx` 组装；渲染、武器、界面、导演暂时仍是低层单元，由 `game.tsx` 的 `load` 里 `ctx.use` 挂载。
5. 敌人行为进 `mech`，去掉对 saltline 阶段和事件的依赖。
6. 导演逻辑（19.3 C）。
7. 武器：`fps` 的枪械积木，`realistic` 的视图模型与命中效果。
8. 场景渲染积木化：`world.ts` 拆为 `realistic` 与 `harbor` 的表现积木与预制件，在 `game.tsx` 的 `scene` 里组装。
9. 界面改为 `ui` 树（19.3 D）。
10. 收尾：删除 `lib/types`、`lib/bus` 等残余，同步 Skill 与文档，统计手写源码字节数（游戏与套件分开计），实机验证。实施中加入：加载进度的修正（17.13 的“M3.5 第 10 步改”）。
11. 港口作为一个地方（19.2 末段）：harbor 导出 `<Harbor>`（关卡碰撞盒、天气、港区模型），saltline 删除 `parts/level.tsx`、`parts/stage.tsx`；撤离点信标归导演组件（它是任务目标，导演点亮它），环境声直接写在 `game.tsx` 的 `scene` 里。`game.tsx` 的场景读起来是“港口、突击队员、任务、环境声”。
12. 港口不再读游戏的数据：港区本身的样子（堆场、仓库、围栏、道具、起重机、远景）第 8 步起就由 harbor 的 `origlevel`（原版关卡代码）建，`level.json` 里只有码头的 `quay`（码头边、轨道）还在用，集装箱、杂物、桅杆、系缆桩、起重机、仓库、围栏、楼梯、栈桥、配色只被 `buildLevel` 已经走不到的分支（`origStatic` 为假）读。码头参数改为 harbor 的常量，删除死分支与这些字段；`buildLevel()`、`levelBoxes()`（改名 `harborBoxes()`）不再取数据，`harborLevel` 去掉 `level` 属性，`<Harbor>`、`<HarborColliders>` 去掉 `data`、`level`，不给属性也能放出来（预览要用）。saltline 的 `level.json` 只留这一关在港口里的点位（中继、开局位置、敌人出生点、撤离点、标题镜头路线），`level` 从此只指“这一关”。
13. 天气单独成积木（规格见 17.8 末段）：玩家说“黄昏下暴雨”，黄昏是时段与画面，暴雨是天气。realistic 的 `atmosphere` 只管主光、天空、环境光、雾、后处理（链）、画质档位、反射；新增 `weather` 积木管雨（雨量、湿度、积水、雨色、风、雨声）与闪电（排期、事件、雷声）。闪光提亮画面是两者唯一的交点，由 `atmosphere` 读 `weather` 的闪电状态。`<Harbor>` 放两个实体：`atmosphere`（黄昏）与 `weather`（暴雨）。saltline 的 `parts/audio.ts` 去掉雨声，只剩配乐（低鸣、交战紧张感）与提示音。顺带的修正：港口的雨幕与积水地坪原来写死雨量 0.6、全湿，不跟 `<Harbor weather>` 走；改为每帧读 `weather`。分两次提交：先拆 `weather`（realistic、harbor 的 `place.tsx`、saltline），再港口跟随天气。
14. 地图与关卡分开（名词见 19.2 末）：港口是地图，不该替游戏决定黄昏还是正午、下不下雨。`<Harbor>` 只放碰撞盒与港区模型，去掉 `weather`、`exposure`、`quality`、`lightning` 属性，`place.tsx` 改名 `map.tsx`。时段与天气由游戏的关卡配：saltline 新增 `parts/level.tsx`，`<Level>` 放 `<Harbor>`、`atmosphere`、`weather`；时段与天气写进 `level.json`（`atmosphere`、`weather` 两节），画质档与贴图档仍在 `tuning.json`，删去没人读的 `tuning.look`。`LevelData` 与 `levelPoints` 从 harbor 移到 `parts/level.tsx`（布置属于关卡；harbor 只留原版坐标换算 `P`、`R`）。`weather` 的 `shaderRain` 属性改为地图声明：雨幕真的建出来时 harbor 调 realistic 的 `paintRain(w, owner, true)`，weather 据此不撒内置雨滴，游戏不必知道哪张地图自己画雨。
15. harbor 内部去掉 `level`：`scene.ts` 改名 `look.ts`，`harborLevel` 改名 `harborLook`；`level.ts` 改名 `quay.ts`，`buildLevel` 改名 `buildQuay`；`origlevel.ts` 改名 `origmap.ts`，`origLevel` 改名 `origMap`；渲染层 `LEVEL_LAYER` 改名 `MAP_LAYER`（realistic 的 `layers.ts`）；碰撞盒的标签 `level` 改为 `map`。
16. 玩家反馈下沉：saltline 的 `slFeedback` 里大半是任何第一人称游戏都要的。受伤红屏的累积与衰减、重落地震屏、落地与脚步计数进 fps 的新积木 `feedbackFps`（受伤由套件的 `on.damaged` 累加，取代游戏里的 `<rule on="damaged">`）；脚步、落地、受伤的音效与受伤红边、低血量、开镜的后处理是写实风格的，进 realistic 的新积木 `viewFeedback`（读 `feedbackFps`、`health`、`gunFps`；第一人称相机在用时才显示，暂停状态时低血量不再过渡）。地面平面（码头地面与海面，子弹求交用）、海面高度、码头边界与空气墙范围是港口地图的，harbor 导出 `harborGround()`，saltline 的玩家与敌人都从它取，`tuning.json` 去掉 `player.seaY`。游戏留下按阶段开关的 `slControl` 与落水救援 `slRescue`（掉进海里拉回码头、扣血、发提示，是本游戏的规矩）。`moveFps` 不动（有 C# 原生实现，要逐位一致）。

### 19.5 实施记录

（每步完成后补写：架构调整、遇到的问题、数字。）

第 2 步（套件资源）：

- `DataService` 认 `@pot/kit/<名字>/<路径>`：先读 `data/kits/<名字>/<路径>`，再 `host.readKit`；含 `..` 或缺名字时报“套件资源路径不对”。读者同时登记在 `@pot/kit/…` 与 `kits/…` 两个键下，套件目录的变化（GameSession 加了 `@pot/kit/` 前缀）和游戏副本 `data/kits/…` 的变化都找得到读者。
- dev agent：`@pot/kit/` 下的非代码文件与 `data/` 一样按读者强制重载。
- gfx：`#include "@pot/kit/…"` 按绝对的套件路径解析，其余相对路径照旧按包含它的文件解析，所以套件着色器的相对 include 自然留在套件里。
- `kits.json` 收录 `.vert`、`.frag`、`.glsl`；`buildRelease` 用 esbuild 的 metafile 统计实际引入的套件，返回 `kits` 与 `kitResources`。
- 测试 `kit-resources.test.js`：读取与 include、副本优先、两种路径的热重载、路径校验、build 与 eject。

第 3 步（资产搬家）：

- 52 个文件用 `git mv` 移走：realistic 收 17 个模块、`orig/port.ts`、`vendor/three-geo` 与 21 个着色器（含 `post/`）；harbor 收 `level`、`origlevel`、`physics` 与 `lamp`、`gull` 着色器；mech 收 `gull`、`hound`、`models` 与 `gullcone.frag`。游戏的 `src/lib` 只剩 `types`、`bus`、`rating`、`palette`，`src/vendor` 与 `data/shaders` 已删除。
- import 由脚本按旧位置解析再映射：同一套件内用相对路径，跨套件与游戏里一律 `@pot/kit/<套件>/<模块>`；着色器路径改成 `@pot/kit/<套件>/shaders/…`。
- 为满足 19.2 的依赖方向做了三处拆分：渲染层常量 `LEVEL_LAYER`、`ENEMY_LAYER`、`VIEW_LAYER` 移到 `realistic/layers`（harbor/level 转出）；右手系到 Unity 的转换 `toUnityPos`、`toUnityTransform`、`writeUnityTRS`、`hdr` 移到 `realistic/three-unity`（harbor/origlevel 转出）；`decals.surfaceAt(boxes, point)` 由调用方传关卡碰撞盒。这样 mech 只依赖 realistic 与 fps，`EnemyType` 也由 mech 自己定义，套件不再引用游戏文件。
- harbor、mech 有了 `index.ts`（`requires` 分别为 `[realistic]`、`[fps, realistic]`），积木留到第 5 步以后再登记。
- 验收：`npm test` 277/278（仅 pot_gfx 一致性），玩家金标准与敌人回归不变；`pot check`、`pot test` 通过；`pot build` 引入 fps、harbor、mech、realistic 四个套件、复制 26 个套件资源；Runner 实机开局画面与迁移前一致（`shots/m35s3-play.png`），无新错误。
- 技术债：`orig/port.ts` 是原版整段关卡代码（约 305KB），先放 realistic，第 8 步按场景与通用部分再拆；音效名仍是 `saltline.<名字>`；`palette` 暂留游戏，第 9 步随界面处理；`kits.json` 从约 28KB 涨到约 900KB（port 与 three-geo 占大头），它随 com.pot.core 进每个发布包，第 10 步要让发布包只带用到的套件或干脆不带 `kits.json`（发布构建本来就把套件代码打进 bundle）。


第 4 步（单一 defineGame）：

- `src/plugins/game.tsx` 是唯一的 `defineGame`：`kits` 为 `fps`、`realistic`、`harbor`、`mech`，`blocks`、`prefabs`、`vars.tokenGap` 来自 `src/parts`；`scene` 先放 `<LevelColliders>` 再放 `<Player>`。顺序必须如此：`w.move` 按实体 id 升序处理候选，关卡盒先建、玩家后建，id 顺序才与迁移前（collision 单元先挂）一致，金标准才逐步不变。
- `src/parts`：`level.tsx`（关卡碰撞盒的函数组件）、`player.tsx`（`slControl`、`slFeedback` 与 `Player` 组件）、`enemies.tsx`（四个积木、四个预制件）、`director.ts`（原 game.ts 的导演逻辑，拆成 `defineGameState` 与 `director`）。`player`、`enemies` 的模块级 `host` 和事件接线暂时保留为 `wirePlayer`、`wireEnemies`，在 `load` 里调用；第 5、6 步改成 19.3 B 的写法后删除。
- 架构调整：`load` 的 `step(text, p, until?)` 加第三个参数（见 17.13）。入口本身是 `defineGame`、又要在 `load` 里挂低层子单元时，不加它就得手算 `within` 的绝对区间。
- 顺序约束：`GAME` 状态要在挂载 world、weapon、hud、menu 之前定义（它们 apply 时就读），导演的 update 要在它们之后注册（迁移前 game 单元在最后挂子单元之后才注册处理器），所以导演拆成两个函数分别放在 `load` 的首尾。
- 两个回归测试的入口改为 `defineGame` 组装同样的 parts，不再 `ctx.use('collision')` 等。
- 验收：`npm test` 278/279（仅 pot_gfx 一致性），玩家 840 步金标准、敌人回归 5 例不变；`tsc`、`pot check`、`pot test`（hash 3fb0ba35）通过。Runner 实机：挂载单元只剩 `game`，关卡盒 559 个、玩家 1 个，开局画面与第 3 步一致（`shots/s4-start.png`）；改 `parts/player.tsx` 触发“热重载 game”，玩家实体 id 与生命保留，无新错误。热重载后阶段变成 paused，是 Runner 窗口在后台时导演的“失焦自动暂停”，迁移前即如此。
- 字节数：游戏 `plugins` + `parts` 共 127153 字节（game.tsx 1579，parts 47382，仍是低层单元的 world、weapon、hud、menu 78192）。这一步只是重组，不追求变小。

第 5 步（敌人行为进 mech）：

- 设计。mech 的积木改名 `mechFoe`、`mechGull`、`mechHound`、`mechBolt`，预制件 `gull`、`hound`、`bolt`、`boom` 随套件登记。套件不知道 saltline 的阶段和事件，靠下面几样东西接上：
  - 套件 `vars`（17.2）：`mechFrozen`（为 true 时敌人、弹道整体不动，表现也停）、`mechHostile`（为 false 时不感知目标、不开新的连发、不造成伤害）、`mechTokenGap`（攻击令牌间隔，原游戏的 `tokenGap`）。saltline 的 `slControl`（order -1，每步最先）按阶段写前两个：paused、title 时冻结，只有 playing 时敌对。暂停改为 flow 暂停状态是第 6 步的事。
  - 目标：`mechFoe.target`（标签，缺省 `player`），取第一个匹配的实体。眼高、胸高取目标的 `moveFps.curEye` 与 `moveFps.curHeight × 0.6`（没有 moveFps 时为 1.6 与 1.08），生命取 `health.hp`。
  - 伤害：弹道、扑击、爆炸都直接调 fps 的 `damage(w, 目标, n, 来源)`；爆炸另给目标的 `cameraFps.shake` 加值。玩家的受伤反馈（红屏、震屏、受伤音效）由游戏 `w.on('damaged')` 处理；落水救援仍走游戏自己的 `saltline/damage-player`。
  - 事件：转入交战时 `w.emit('mechAlert', { entity, pos })`，导演用 `w.on` 监听。
  - 导出函数：`mechHit(w, part, damage, from, weakMultiplier)` 由场景对象 id 找到敌人、扣血、受击击退、转入交战，死亡时转入 dying，返回 `{ kind, weak, killed, pos }`（不是敌人时返回 null），saltline 的子弹处理据此发 `saltline/kill` 与命中标记；`mechHear(w, pos)` 是枪声的听觉警觉；`mechClear(w)` 清掉敌人、弹道、爆炸并把令牌间隔归零。生成直接用 `w.spawn('gull' | 'hound', 覆盖)`。
  - 调参：`mechFoe.sense`（视距、视锥、丢失、搜索、听觉半径、令牌数）、`mechGull` 与 `mechHound` 的各项（射击、移动、扑击、爆炸）都是属性，缺省值等于 saltline 原来的 tuning.json；地面 `mechFoe.ground = { y, maxX, sea }`（maxX 以外为海面 sea）与射线层 `mechFoe.layers` 也是属性。saltline 生成敌人时把 tuning.json 的值作为覆盖传入。
  - 表现进积木的 `view`：`mechFoe.view` 建、拆模型，驱动动画与特效，按状态戳出音效：`fired` 步号变了播开火声（音高在模拟里用 `w.rand` 算好放进状态，随机序列不变），`attack` 从 idle 进入 telegraph 播预警声，受击计数 `hits` 变了做受击动画；`mechBolt.view`、`mechBoom.view` 画弹道和爆炸，爆炸 enter 时播爆炸声。表现用的模型、命中部件到实体的映射、材质放在套件模块的 Map 里，只是表现缓存，不是状态。
  - 积木排序的变化：套件积木登记在游戏积木之前，`mechGull`、`mechHound`（order 1）现在排在 `slFeedback`（order 1）前面。二者只通过玩家位置相关（落水救援会挪玩家），只影响落水那一步敌人看到的玩家位置，可以接受。
- 实施（5a，8d550f8）：KitDef 加 `vars`，`mergeKitVars` 按套件顺序、游戏最后合并，两个套件声明同一个键时报错（17.2）。
- 实施（5b）：mech 的代码按职责分三个文件：`foe.ts` 是模拟（五个积木、四个预制件、`mechHit`、`mechHear`、`mechClear`），`look.ts` 是表现（三个 view、模型与部件映射、材质），`target.ts` 是按标签找目标与眼高、胸高、生命的读法。`mechBoom` 只有 view，没有 step，寿命交给系统积木 `lifetime`。`enemies.tsx` 只剩 `wireEnemies`：把 tuning.json 映射成覆盖后 `w.spawn`，接 `clear-enemies`、枪声与子弹三个事件，约 1.8KB。`saltline/alert` 从事件表删掉，导演改听 `mechAlert`；`lib/types` 的 `foes()` 改读 `mechFoe`。
- 与设计的出入：开火声没有放在 `mechFoe.view` 按 `fired` 播，而是放在 `mechBolt.view.enter`（音高仍由模拟写进 `mechBolt.pitch`），一发弹道一声，写法更直接。
- 架构调整（框架）：积木 view 拿到的是 World 服务构造时的 ctx，cordis 下只能访问 World 声明过 inject 的服务，view 里 `ctx.audio`、`ctx.gfx` 报“cannot get property without inject”。表现层放音效、建材质、读资源是常规需求，所以 `WorldService.inject` 加上 `audio`、`gfx`、`data`（Runtime 里它们都在 world 之前装好，不会卡住 world）。积木作者在 view 里可以直接用 `ctx.scene`、`ctx.audio`、`ctx.gfx`、`ctx.data`、`ctx.clock`、`ctx.input`、`ctx.ui`、`ctx.state`。
- 已知差异（都只在表现层或时序上，模拟结果不变）：
  - 弹道在同一步内生成又销毁时不会出声（view 没有 enter 的机会）。
  - 预警声、爆炸声从模拟挪到表现，暂停时不再补播。
  - 玩家受伤反馈改走 `damaged` 事件，在当步事件分发时生效，不再在伤害调用处立刻生效；`mechAlert` 同样在步末分发。在步外调用 `mechHit`（子弹事件处理）时，它触发的 `mechAlert` 到下一步才分发。
  - 热重载 mech 套件时，旧模块 Map 里的材质不回收（只建一次，量很小）。
  - 旧存档里带 `slFoe` 等已删积木的实体会残留（`pot restart --reset` 可清）；`foes()` 改为只取带 `mechFoe` 的实体，残留实体不再让 hud 报错。存档迁移不在本阶段处理。
- 验收：`npm test` 279/280（仅 pot_gfx 一致性），玩家 840 步金标准、敌人回归 5 例通过；`tsc`、saltline 的 `tsc`、`pot check`、`pot test`（冒烟 hash 7ba010f7，积木名变了，哈希随之变化）通过。Runner 实机（重建后，清空存档）：开局 8 个敌人按 `mechFoe` 生成，靠近后转入交战，“发现敌情”提示、玩家掉血与红屏、阵亡结算都正常；猎犬的烘焙材质与灯光正常（`shots/step5b-hound.png`），重置后没有新的错误日志。
- 字节数：游戏 `plugins` + `parts` 共 99061 字节（第 4 步 127153），其中 `parts` 19340（第 4 步 47382），`enemies.tsx` 1789。mech 套件 88304 字节（`foe` 24231、`look` 10884、`target` 1150、`index` 1789，其余是第 3 步搬来的模型与动画）。

第 6 步（导演逻辑）：

- 阶段。`game.tsx` 的 `flow` 只有三个状态：`title`、`play`、`paused`（`pause: true` 的暂停状态）。intro、playing、dead、complete 是 `play` 里的子阶段，放在 `w.vars.sl.phase`。dead、complete 不做成暂停状态：原版阵亡后敌人照常移动、已发出的弹道飞完，敌人回归测试也依赖这一点。`phaseOf(w)` 合成旧的六个阶段名（flow 为 `play` 时取 `sl.phase`，否则取 flow 状态名），hud、menu、world 和积木都用它。（第 23 章有了子状态后，这四个子阶段迁成了 `play` 的子状态，`sl.phase` 删除，见 23.12。）

  ```ts
  flow: { start: 'title', states: {
    title: { on: { slStart: 'play' } },
    play: { on: { slPause: 'paused', slRetry: 'play', slRestart: 'play', slTitle: 'title' } },
    paused: { pause: true, on: { slResume: 'play', slRestart: 'play', slTitle: 'title' } },
  } }
  ```

- 菜单命令改用 `ctx.world.emitUI`（进指令与录像）：开始 `slStart`，继续 `slResume`（不带载荷，即恢复），重新开始 `slRestart { mode: 'fresh' }`，重试 `slRetry { mode: 'retry' }`，返回标题 `slTitle`，暂停 `slPause`。结算页的“再次出击”发 `slRestart`。`slRestart` 必须带载荷：在暂停中进入当前的 base 状态，不带参数会被当成恢复（16.2）。
- 状态。`src/parts/state.ts` 定义 `w.vars` 的三个键：`sl`（一局的进度：子阶段、子阶段已过的模拟秒数 `t`、任务计时、重试次数、中继状态、交互进度、提示、交战标记、战绩、待生成队列、追击增援计数、低血量提示、撤离提示冷却）、`slSettings`（灵敏度、反转、音量、视野、画质）、`slPanel`（菜单子面板）。`GAME` 状态与 `defineGameState` 删除，旧存档里的 `GAME` 丢弃。事件名与载荷在 `state.ts` 的 `SlEvents` 里声明，`slEmit(w, name, payload)` 带类型地发：`slRadio`、`slWarn`、`slMessage`（字符串），`slFeed { text, weak }`，`slKill { kind, weak }`。
- 导演 `src/parts/director.tsx`：
  - 积木 `slDirector`（order 10，在所有套件与玩家积木之后），挂在单例实体 `<entity key="director">` 上，属性是 flow.json 与关卡点位（中继、生成点、撤离点）和敌人生成覆盖，状态只缓存玩家 id。
  - 开局布置写在 `init` 里：每次进入 flow 状态都会重建场景，导演实体随之新建，`init` 自然执行，用不上 flow 的 `enter`。进入 `title` 时重置 `sl`；进入 `play` 时，`params.mode === 'retry'` 则重试次数加一、正在切断的中继改回 live，否则重置 `sl`；然后子阶段设为 intro，按巡逻配置与已切断数排队敌人。玩家、敌人、弹道随场景重建或 `_enterCleanup` 自然复位，不再需要 `reset`、`clear-enemies` 事件。
  - `step`：子阶段计时；intro 结束转 playing（首次开局发开场无线电）；playing 下任务计时、阵亡、低血量提示、中继交互（指令 `interact`，`controls.actions` 加 `interact: ['e']`）、待生成队列（生成点评分改用 `w.rand`）、追击增援、撤离。
  - `view`：标题镜头（从 `ctx.data` 读关卡的镜头路径）、切断音效与切断中的滴答声、渐黑值（导出 `directorFade(w)` 给 hud）。这些是表现，用模块级 store 记，不进存档。
  - `Director` 组件返回导演实体和两条规则：`<rule on="mechAlert">`（playing 时首次交战发无线电，并发方向警告）、`<rule on="slKill">`（记战绩、发击杀信息）。
- 敌人：`src/parts/enemies.ts` 只剩两个函数：`foeSpawns(tuning, level)` 把 tuning.json 映射成鸥与犬的生成覆盖，`spawnFoe(w, spawns, type, pos, pursuit)` 生成。`wireEnemies` 删除；武器开枪时直接调 `mechHear`，命中时直接调 `mechHit`，击杀发 `slKill`。
- 玩家：`slControl` 从 `vars.slSettings` 读灵敏度、反转、视野，属性给回血速度与缺省视野；按 `phaseOf` 写 `mechFrozen`（只在 title）、`mechHostile`（只在 playing）。暂停冻结改由暂停状态完成，mech 的表现在 `mechFrozen || w.overlayActive` 时停。`slFeedback` 的 `step` 只计数（脚步、落地、受伤）并写震屏，音效由它的 `view` 按计数变化播；落水救援直接调 `damage`（playing 时）并发 `slMessage`。受伤反馈是 `Player` 组件里的 `<rule on="damaged">`。`wirePlayer` 与模块级 `host` 删除，瞄准程度与相机后坐由武器每帧写进玩家实体。
- 过渡期的低层单元（第 7、9 步再改）：menu 接管鼠标锁定、Esc 与失焦暂停、界面音效，面板与设置读写 `vars`；weapon 用 `onFlowEnter` 在进入 `play` 时重置（重试保留弹药）；hud 用 `w.on` 收 `slRadio` 等事件，`onFlowEnter` 时清空提示；world 改用 `phase`、`settings` 辅助函数。`lib/bus` 只剩 `debug`、`hitmarker`、`post` 三个单元间事件。
- 预计的差异：每次进入 `play` 都重建 559 个关卡碰撞盒；中继交互、intro 与渐黑按模拟步计时；暂停期间子阶段时间不再累计（修正了原版暂停后 intro 立即结束的问题）；暂停中有面板时按 Esc 只关面板（原版同时恢复）；没锁定鼠标时不再屏蔽视角输入（由菜单保证游戏中总是锁定）。
- 实施：框架没有改动，flow 暂停状态、`emitUI`、`w.on`、`onFlowEnter`、`overlayActive` 都是 M2、M3 已有的能力，够用。`lib/types` 只剩读取函数：`game(ctx)` 取 `vars.sl`，`settings(ctx)` 取 `vars.slSettings`，`phase(ctx)` 即 `phaseOf`，外加玩家、武器、敌人的读法，第 10 步删除。武器每帧在 `tick` 之前写 `cameraFps.kick`、之后写 `moveFps.aim`，保持与 `wirePlayer` 时相同的读写时机。mech 的 `look.ts` 三个 view 在 `w.overlayActive` 时也停。
- 回归测试：玩家金标准的入口去掉 `GAME` 与 `wirePlayer`，直接给 `vars.sl.phase = 'playing'` 与 `vars.slSettings`，不带 flow（`w.flow.state` 视为 `play`），840 步结果不变。敌人回归的探针改用 `spawnFoe`、`mechClear`，flow 只有 `play` 与暂停状态 `paused`；暂停用例改为 `goto('paused')`、`goto('play')`，阵亡用例直接写 `vars.sl.phase = 'dead'`。
- 流程验证（临时探针单元暴露 world，用 `emitUI` 驱动全流程，未提交）：标题按开始进入 intro，待生成 8 个，鼠标锁定；6 秒后 playing，场上 3 个敌人；暂停后 flow 为 `paused`、敌人位置不变、鼠标解锁；继续回到 `play`，`t` 接着走；生命归零进入 dead，鼠标解锁；重试后重试次数为 1、已切断的中继保留；重新开始后重试次数归零、中继全部 live；返回标题。全程无错误与警告。
- 验收：`npm test` 279/280（仅 pot_gfx 一致性），玩家金标准与敌人回归 6 例通过；`tsc`、saltline 的 `tsc`、`pot check`、`pot test`（冒烟 300 步，hash 9cc30054）通过。`git grep` 确认游戏与套件里没有 `GameState`、`wirePlayer`、`wireEnemies`、`GAME`、`phaseTime` 与旧的 `saltline/*` 导演事件。Runner 实机留到第 8 步一起做。
- 字节数：游戏 `plugins` + `parts` 共 103992 字节（第 5 步 99061），其中 `parts` 22219（`director.tsx` 11660、`player.tsx` 5198、`state.ts` 3119、`enemies.ts` 1352、`level.tsx` 890），`plugins` 81773（`game.tsx` 1826，仍是低层单元的 weapon 27439、world 22866、menu 17443、hud 12199）；`lib` 5275。略涨是因为 `state.ts` 的类型声明与事件表，以及导演拆出 step、view 与两条规则后的样板；导演逻辑本身没有变短，主要收获是状态进了 `w.vars`、阶段进了 flow、单元间事件改成带类型的 World 事件。mech 套件 88514 字节。

第 7 步（武器）：

- 目标。低层单元 `plugins/weapon.ts`（约 27KB）拆成两半：枪的规则（弹匣、射速、散布、后坐、换弹、开火与命中判定）是 fps 的积木 `gunFps`，在模拟里跑、进存档与录像；枪的样子（视图模型、双手、弹簧姿态、枪口火焰、曳光、弹孔、水花、枪声）是 realistic 的积木 `viewGun`，只有 view。敌人受伤由 mech 用套件事件对接，saltline 只剩属性与两条规则。
- 架构调整（框架）：
  - `KitDef.on`（见 17.2）：套件之间靠事件对接。fps 不认识 mech，mech 不 import fps 的枪；fps 发 `gunHit`，mech 的 `on.gunHit` 接。
  - `WorldView` 的部件登记：`w.view.bindPart(objectId, 实体或 id, tag?)`、`unbindPart(objectId)`、`partOf(objectId)`（返回 `{ entity, tag }`，没登记或实体已不在时为 null）。积木表现把它建的场景对象（如敌人的命中体）登记到实体上，别的积木的表现做场景射线后就能知道打中了谁；实体的表现退出时自动注销它的全部部件。约定 `tag: 'weak'` 表示弱点。mech 原来自己维护的“部件到敌人”映射（`look.ts` 的 `S.parts`、`partOwner`）改用它。
- `gunFps`（fps，order 2，排在 `moveFps` 与各 order 1 积木之后）：
  - 属性：`magSize`、`reserveStart`、`rpm`、`damage`、`weakMultiplier`、`range`、`spreadHip`、`spreadAds`、`spreadMove`、`bloomPerShot`、`bloomMax`、`recoilPitch`、`recoilYaw`、`recoilRecover`、`adsTime`、`reloadTactical`、`reloadEmpty`、`reloadMagIn`（补弹时刻，1.345 秒）、`reloadBolt`（空仓换弹的枪机复位时刻，2.19 秒）、`hitscan`（`'world'` 或 `'view'`）、`layers`（world 模式的碰撞层）、`viewMask`、`viewPlanes`（view 模式的场景射线参数）、`actions`（缺省 `{ fire: 'fire', aim: 'aim', reload: 'reload' }`）。弹匣容量、初始备弹、腰射散布不叫 `mag`、`reserve`、`spread`：这三个名字是状态（当前弹数、当前散布），积木的属性与状态在同一个对象上，不能重名；游戏的配置数据照旧，接线时换名。fps 的 `controls.actions` 加 `fire: ['mouse0']`、`aim: ['mouse1']`、`reload: ['r']`。
  - 状态：`active`、`mag`、`reserve`、`reloading`、`reloadT`、`reloadTotal`、`ads`、`cooldown`、`bloom`、`recoilP`、`recoilY`、`spread`、`sprintT`、`trigger`（这一步扣着扳机，给表现的扳机手指用）、`boltLocked`，计数 `shots`、`dry`、`reloads`（表现据计数变化放声音与动画），以及最近 8 发的环 `fired`（每项 `{ k: 发序号, o: 起点, d: 方向, r?: 已有命中 }`）。枪的“踢动”（原版的 `kick`）只影响视图模型，由 `viewGun` 按 `shots` 的变化自己算，不进状态。
  - 每步：不活跃或生命归零时只让 `ads` 回落。否则按指令求扳机与开镜（冲刺中、换弹中不开镜），`ads` 按 `adsTime` 线性变化，`sprintT` 阻尼趋近；按换弹键或空仓扣扳机开始换弹，到 `reloadMagIn` 补弹、空仓时到 `reloadBolt` 解锁枪机；扣着扳机且不在换弹时，冷却到了就开火（与原版相同，不看 `sprintT`；`sprintT` 只给表现收枪用），开火打断冲刺（写 `moveFps.sprinting = false`），一步最多补 3 发。散布用 `w.rand` 在锥内抖动（与原版相同的公式，三角函数用 `dmath`），然后更新 bloom 与后坐。每发 `w.emit('gunFired', { entity, origin, dir, shot })`，起点是眼睛（`pos + [0, moveFps.curEye, 0]`）。最后写同一实体的 `moveFps.aim = ads`、`cameraFps.kick = [recoilP, recoilY]`，fps 套件内部的积木直接互相读写。
  - 命中判定两种模式：`'world'` 在模拟里用 `w.raycast` 打碰撞体，命中实体就当步发 `gunHit`，用于命中体就是碰撞体的游戏。`'view'` 用于命中体只存在于表现里的游戏（saltline 的敌人命中体挂在动画骨骼上，模拟侧没有）：`gunFps.view` 对每个新的发序号做一次场景射线，打中登记过的部件就 `w.emitUI('gunReport', { entity, shot, target, weak, point, normal })`；套件的 `on.gunReport` 校验射手还活着、`shot` 在环里且没报告过、目标还在、距离不超过 `range`，然后发 `gunHit`。回写走 `emitUI`，进下一步的指令与录像，回放时不需要表现也能重现命中；无画面运行时没有表现，也就没有命中。
  - `gunHit` 的载荷：`{ entity: 射手, target, weak, point, normal, dir, damage: damage × (weak ? weakMultiplier : 1), shot }`。fps 只报告命中，不扣血：扣谁的血、怎么换算交给接收方（有 `health` 的普通目标可以由游戏一条规则调 `damage`）。
- mech：`mechHit(w, target, n, dir?, weak?)` 的第二个参数改为敌人实体，`n` 已含弱点倍率。套件 `on.gunHit`：目标带 `mechFoe` 时调 `mechHit`，再发 `mechHurt { ...MechHit, by: 射手 }`；`on.gunFired`：调 `mechHear(w, origin)`。`look.ts` 的命中体改用 `w.view.bindPart(part, e.id, weak ? 'weak' : 'body')`。
- realistic 的 `viewGun`（只有 view，order 3，排在 `cameraFps` 之后，相机先摆好再算枪口位置）：从 weapon.ts 原样迁来视图模型（pac9 各部件与湿润材质）、双手与换弹动作、镜片与红点、枪口火焰与闪光、8 条曳光、5 组弹簧、开镜 fov 与姿态公式，以及弹孔与命中特效（`createDecals`、`createFx`）。它只按结构读同一实体的 `gunFps`、`moveFps`、`cameraFps`（type-only 引入 fps 的类型，不引入实现），按计数驱动：`shots` 变化时对环里每个新的发序号放枪口火焰、火光、弹簧冲量、枪声、曳光与命中效果；`dry` 变化放空仓声；`reloads` 变化放换弹声并重置换弹动作的时间点。换弹动作的时间用 `reloadT + fixedAlpha × dt` 插值；子弹可见为 `!boltLocked || (reloading && t > 0.86)`；枪机锁定读 `boltLocked`；扳机手指读 `trigger`，收枪读 `sprintT`。命中效果自己再打一次场景射线（复用 `gunFps` 的 `viewMask`、`viewPlanes`、`range`，不另设属性）：`partOf` 有结果就是打中目标（光点与火花），否则按表面放弹孔、碎屑或水花。可见条件为 `cameraFps.active` 且生命大于 0；暂停状态下只设可见，其余冻结；`gunFps.active` 为假时（intro、阵亡）特效照常衰减，姿态不更新（与原版相同）。场景相关的查询由游戏注入：`setGunEnv(w, { surface(point, normal, tag), shelter(camPos) })`，前者返回表面种类（金属、木头、混凝土、水），后者给雨淋程度（0 到 1）；缺省 `surface` 在 tag 为 `'water'` 时返回 `'water'`、否则 `'concrete'`，`shelter` 返回 1（露天）。harbor 提供实现 `harborGunEnv()`（碰撞盒材质、积水遮罩、室内盒），saltline 在 `load` 里设置。
- `viewGun` 的资源与回收：重试时场景重建，玩家实体的表现会 exit 再 enter；而 `gfx.shader`、`gfx.standard` 每次调用都重新编译，贴图生成也慢。所以分两层。按 World 缓存（WeakMap，表现缓存，不进存档）：pac9 材质、枪口火焰着色器、手套与刻字贴图、网格注册、枪与手的几何、弹孔池与粒子池；enter 时 `clear()` 清掉上一局的弹孔与粒子，不给二者补 `destroy`（World 没有销毁钩子，这些随 World 一直存在，与 mech 的材质相同）。按实体建：全部场景对象（相机下的 fov 节点、枪身各部件、双手、刻字、镜片、红点、枪口、火焰、火光、8 条曳光），enter 不返回对象（挂在相机下，变换自己管），exit 时倒序逐个 destroy（先子后父，JS 侧的对象登记也一并清掉）。
- saltline：`Player` 加 `gunFps={{ ...tuning.weapon, hitscan: 'view', viewMask, viewPlanes }}` 与 `viewGun`；`slControl` 写 `gunFps.active`（playing 且活着）；`Director` 加 `<rule on="gunFired">`（战绩开枪数）与 `<rule on="mechHurt">`（命中数，击杀时发 `slKill`）。hud 的命中标记与命中、击杀音效改听 `mechHurt`；`weapon(ctx)` 改读玩家的 `gunFps`。删除 `weapon.ts`、`WEAPON` 状态与 `saltline/debug`、`saltline/hitmarker` 两个事件，`load` 不再挂 weapon。
- 预计的差异：
  - 开火从渲染帧改到固定步，随机数从 `Math.random` 改为 `w.rand`，冒烟 hash 会变；玩家金标准不开枪，应当不变。
  - 命中晚一步（经指令回写），无画面运行与 `pot test` 里打不中敌人。
  - 不再要求鼠标锁定才能开火（由菜单保证游戏中总是锁定）。
  - 命中标记、命中与击杀音效由事件驱动，在命中的下一步出现。
  - 视图模型的走动晃动原版读 WASD 按键，`viewGun` 不读输入，改用 `moveFps.vel` 在朝向上的投影（除以走速）；手感接近，数值不逐帧相同。
- 实施（7a，fps）：gunFps 按上面实现，测试在 kit-fps.test.js（world 模式的射速、命中、后坐与开镜；打空、空仓换弹的补弹与枪机时刻、战术换弹、没有备弹；不活跃或死亡不开火；view 模式经 emitUI 回写、弱点倍率，以及重复、不在环里、打自己、超出射程、坐标非法的报告被拒）。
- 实施（7b，mech）：mechHit(w, target, n, dir?, weak?)；on.gunHit 发 mechHurt，on.gunFired 调 mechHear；look.ts 删除 S.parts 与 partOwner，命中体改登记到 w.view。saltline 的 weapon.ts 过渡期改为先 w.view.partOf 再按新签名调 mechHit，行为不变（冒烟 hash 仍为 9cc30054）。saltline-enemies.test.js 加一例：枪声惊动巡逻的犬，gunHit 扣血并发 mechHurt，打玩家不算，打死后进入 dying。
- 实施（7c，viewGun 与 harbor；7d，saltline 接线）：
  - realistic 新增 `kits/realistic/viewgun.ts`（约 27KB，基本是 weapon.ts 的表现部分原样迁来），导出 `viewGun`、`setGunEnv`、`GunEnv`；套件的 `blocks` 为 atmosphere、surface、viewGun。湿润度按 `shelter` 的结果趋近：露天（结果为 1）速率 0.6，遮蔽下 0.25，与原版一致。表现的帧间隔由 `clock.time` 差分求得，上限 0.1 秒。
  - `setGunEnv` 按 `w.registry` 存，不按 `w`：游戏在 `load` 里传的 `ctx.world` 是服务代理，表现钩子拿到的是 World 本体，二者作 WeakMap 键对不上（第一版就是这样，`harborGunEnv` 没生效，弹孔一律按混凝土；水面平面靠 tag 照样有水花，实机没看出来，由下面的测试发现）。传 `null` 恢复缺省。套件里按 World 缓存的 WeakMap 都在表现或模拟钩子里取，键是同一个本体，不受影响。
  - 测试 `kit-viewgun.test.js` 5 例：视图模型挂在相机下、8 条曳光，开枪放枪声与表面命中声；打中登记的部件只放光点与火花；`setGunEnv` 注入水面；打空后空仓声与换弹声，生命归零隐藏；热重载两次去掉、加回 viewGun，场景对象数不增长，枪口火焰着色器不重复编译。
  - harbor 新增 `harborGunEnv()`：`surface` 先认 tag 为 `'water'`，再按碰撞盒材质（`surfaceAt`），朝上、低于 0.08 米且在积水遮罩里的点算水面；`shelter` 在室内盒里返回 0.3，否则 1。
  - saltline：`Player` 从 `tuning.json` 的 `weapon` 取属性，`mag`、`reserve`、`spread` 换名为 `magSize`、`reserveStart`、`spreadHip`，`viewMask` 为关卡层与敌人层，`viewPlanes` 为码头地面（y=0）与水面（y=-1.6）两块平面。`weapon(ctx)` 改为直接返回玩家的 `gunFps` 状态，hud 照旧读。加载进度改为场景 0 到 0.95、界面 0.95 到 0.99（少了 weapon 一步）。删除 `plugins/weapon.ts`（474 行）、`WeaponState`、`WEAPON`，`lib/bus.ts` 只剩 `saltline/post`。
  - 字节数：`src/plugins` 加 `src/parts` 约 78KB，`src/lib` 约 4.9KB。
  - 测试：玩家金标准的入口 `kits` 加 realistic（`Player` 带 `viewGun`，无画面运行时它没有表现，只需要积木名已登记），840 步结果不变。冒烟 hash 由 9cc30054 变为 8ba0dee8（开火改到固定步，与预计一致）。
  - Runner 实机：开火时枪口火焰、曳光、后坐、弹药计数（30 到 25）正常，弹孔与水花正常；把犬摆到准星前开枪，3 发命中，犬的生命值下降，战绩命中数加 3；按 R 换弹，换弹姿态与“换弹中”提示正常，补弹后弹匣由 22 回到 30、备弹由 150 扣到 142；阵亡后隐藏，重试后枪模重建（30/150），连续 4 次重试后场景对象数、引擎对象数、实体数都不增长。

第 8 步（场景渲染）：

- 架构调整（框架）：实体标签加 `keep`（见 16.2）。流程的“进入”会销毁并重建游戏挂载的全部实体，saltline 每次开局、重试、回标题都要进入状态；场景渲染变成积木后，关卡几何、几百个原版网格、后处理链也会跟着重建，每次要卡一两秒。标了 `keep` 的实体跨状态保留，新状态的场景里还有同一 key 时只对比属性。`keep` 进 `MountRecord`（不进 `EntityData`，不影响 `worldHash` 的实体部分），不参与 `last` 的对比串；不是布尔值时报错。测试 `world-flow.test.js` 加两例。
- 目标。删除低层单元 `plugins/world.ts`（约 23KB）。它做了五件事，按“换一种玩法还用不用得上”分开：环境（太阳、天空、雾、后处理链、画质档位、雷电）是写实风格通用的，进 realistic；港口的地面、海面、雨幕、关卡几何与原版模型、动画、中继灯是这张图的，进 harbor；撤离点信标是通用的目标标记，进 realistic；环境声（雨声、低鸣、交战紧张感随阶段变化）与总音量是本游戏的混音，留在 saltline 写成表现积木。
- realistic：
  - `atmosphere` 扩展（不另立积木：saltline 的 `look` 除天气外与 dusk 预设逐项相同，闪电的时间分布与闪光曲线本来就取自 saltline）：
    - `chain: { exposure?, sunColor? } | null`：运行时着色器可用时用 `post` 模块的后处理链（bloom 金字塔、自动曝光、调色等），不再调 `scene.post(post)`；不可用时照旧用 URP 后处理。`sunColor` 缺省取环境的 `sky.sun`。有链时闪电的闪光写链的 `uThunder`（`lightningValue × 0.35 × flash`，与原版相同），每次新闪电随机一个 `uFlashDir`；不再按闪光提亮环境光与雾（原版也没有）。没有链时保持原来的提亮。
    - `setPostValues(w, values)`：游戏驱动的后处理参数（`uDamage`、`uLowHealth`、`uAds` 等），存到 World 上，`atmosphere` 的表现在下一帧写进链。按 `w.registry` 存（与 `setGunEnv` 同理）。没有链时忽略。
    - `lightning.sound: boolean`：表现层在闪电后按事件的 `delay` 放雷声（强度大于 0.6 为近雷，音量 `0.35 + 0.65 × power`）。`delay` 同时记进状态（`atmosphere.delay`），表现据 `strikes` 的变化取用。
    - `quality: QualityLevel[] | null`：画质档位表。有表时按套件变量 `w.vars.renderQuality`（realistic 的 `vars`，缺省 2）选档，进场和档位变化时应用 `scene.quality`、平面反射（排除视图模型层）、`scene.post({ ao, antialias })`、链的 bloom 开关、`scene.weather` 的内置雨滴数；没有表时反射照旧由 `reflection` 决定。
    - `shaderRain: boolean`：雨由别的积木用着色器画（harbor 的 `harborLevel`），运行时着色器可用时内置雨滴粒子数为 0。
  - `beacon`：目标标记（地面光圈、光柱、点光，脉动）。属性 `radius`、`color`，状态 `on`（由游戏写）。
  - 音效：`registerSfx` 是幂等的，用到音效的套件表现（`atmosphere` 有雷声时、`viewGun`、`beacon` 不用）在 enter 里调用，不再依赖游戏先注册。
- fps：`cameraFps` 加 `near`、`far`（0 为不改），进场时设置（原版 0.02 与 600 米）。
- harbor：
  - `apron`、`sea`、`rain` 与 7 个着色器移入，各自补 `destroy()`（场景对象与贴图），供表现 exit 回收。
  - `harborLevel`（一个实体）：地面（apron）、海面、雨幕、`buildLevel` 的关卡几何（地面、海面在 apron、sea 可用时由它们代替）、原版动态网格（闸杆、中继等，每帧同步原版动画）、远景闪灯与海鸥、原版点光、中继灯。属性 `tex`（贴图档，0 为缺省，与原 `tuning.quality.tex` 相同）。中继的状态读套件变量 `w.vars.harborRelays`（`'live' | 'cutting' | 'cut'` 数组，游戏写），按原版 `setState` 驱动模型与灯。
  - `harborStatics`：原版合并后的静态网格，属性 `chunk`、`of` 把列表分成若干份，每份一个实体。原 world.ts 在装配几百个网格时逐个让帧回报进度；表现的 enter 是同步的，分份后启动预热（17.13）在实体之间让帧，加载界面不会卡住。
  - 材质（`createMats`）、表面贴图、喷字贴花、闪灯与海鸥着色器按 World 缓存，几个积木共用；场景对象按实体建，exit 倒序销毁。
- saltline：
  - `game.tsx` 的 `scene` 加 `<Stage>`（`parts/stage.tsx`）：环境实体（`atmosphere`：dusk 加 `tuning.look.weather`、`chain`、`lightning: { sound: true }`、`quality` 取 `tuning.quality.levels`、`shaderRain`），`harborLevel`、若干 `harborStatics`，撤离点 `beacon`，环境声 `slAmbience`。关卡盒与玩家仍在前面（实体 id 顺序影响 `w.move`）。布景实体与关卡碰撞盒都标 `keep`：重试不再重建 559 个碰撞盒与整张港口；碰撞盒保留旧 id、玩家新建，id 仍是碰撞盒在前。
  - `slControl` 写 `w.vars.renderQuality = 设置.quality`；`slDirector` 写 `w.vars.harborRelays = sl.relays`，并按“三处中继都断开且不在标题”写撤离点的 `beacon.on`。
  - `slAmbience`（`parts/ambience.ts`，只有 view）：雨声、低鸣、紧张感三条循环音，按阶段与是否交战调音量（与原版相同），设置里的总音量变化时调 `ctx.audio.volume`。
  - hud 改用 `setPostValues`；`lib/bus.ts` 只剩这一个事件，删除。`load` 不再挂 world，加载进度改为界面与菜单两段，场景的进度由启动预热按实体回报。
  - 删除调试事件 `saltline/thunder`（手动打雷）。
- 预计的差异：
  - 闪电的随机数从 world 单元自己的 `rng(97)` 改为 `w.rand`，World 随机序列多了消耗，冒烟 hash 会变；闪电方向与雷声音高用表现层的 `Math.random`。
  - 闪电只在模拟走时排期：标题与游戏中会打雷，暂停时不打（原版暂停时也不倒计时）。
  - 加载进度：场景部分由“编译材质、生成地面……”这些文字变成“生成场景 k/n”。
- 实施：
  - 框架（提交 b1f623b）：`keep` 按上面实现。
  - realistic：`atmosphere` 的 `chain`、`quality`、`shaderRain`、`lightning.sound` 与 `setPostValues` 按设计实现；表现层的帧间隔与 mech、viewGun 一样由 `clock.time` 差分求得（上限 0.1 秒）。`atmosphere` 的状态多了 `delay`（最近一次闪电到雷声的秒数）。`beacon` 的脉动用 `clock.time`，不进状态。套件 `vars` 加 `renderQuality`（缺省 2）。`registerSfx`、`sfx` 从套件入口导出；viewGun、mech 的三个表现在 enter 里调 `registerSfx`。
  - harbor：`kits/harbor/scene.ts`（约 20KB，基本是 world.ts 的场景部分原样迁来）。`harborLevel` 的属性多了 `level`（关卡数据文件，缺省 `level.json`）：积木不该写死游戏的文件名。`apron`、`rain` 补 `destroy()`，`createSea` 改为返回海面对象（原来返回布尔）。套件 `vars` 加 `harborRelays`。
  - saltline：`parts/stage.tsx`（布景，静态网格分 8 份）、`parts/ambience.ts`（`slAmbience`）；`slDirector` 写 `harborRelays`（变了才写，写副本）与信标的 `on`（按标签 `extraction` 找实体，id 缓存在状态 `bid`）；`slControl` 写 `renderQuality`，菜单改画质时也直接写（暂停中模拟不走，`slControl` 写不到，原来 world 单元每帧读设置）；关卡碰撞盒与布景标 `keep`；`cameraFps` 的 `near: 0.02, far: 600`；`load` 先 `registerSfx`（界面单元的音效不等布景进场）。删除 `plugins/world.ts`、`lib/bus.ts`。
  - 测试：`kit-realistic.test.js` 加 3 例（链、画质档位与 `renderQuality`、`shaderRain`、`setPostValues`；雷声按 delay 与近雷；信标显隐、脉动与销毁）；新增 `kit-harbor.test.js`（用 saltline 的关卡数据：地面、海面、雨幕、静态与动态网格、三个中继灯随 `harborRelays` 变化；`keep` 跨状态不重建；去掉后布景对象全部销毁、加回时对象数复原）。`npm test` 299/300（仅 pot_gfx 一致性），玩家金标准与敌人回归不变；`pot check`、`pot test` 通过，冒烟 hash 由 8ba0dee8 变为 ab615a74（闪电改用 `w.rand`、新增 vars，与预计一致）。
  - Runner 实机（重建后）：启动 3.9 秒，无报错。三个固定机位（堆场、码头、中继）与迁移前的截图对比，地面积水与反射、海面、雨幕、集装箱材质、起重机、远景、光照与后处理一致（`shots/s8-before-*.png`、`s8-after-*.png`）。连续 3 次重试，环境与港口实体的 id 不变，场景对象 646、引擎对象 205 不增长；三处中继断开后撤离点光圈与光柱亮起；画质切到 0 档后分辨率下降、bloom 关闭；把闪电提前后触发正常。
  - 遗留：
    - 加载进度：`defineGame` 的 `load` 占前 80%、预热占后 20%（17.13），saltline 的 `load` 现在只挂界面，耗时几乎全在预热，进度条会很快走到 80% 再慢慢走完；`harborLevel` 的 enter 是一整块（材质编译、地面、海面、雨幕、动态网格），加载界面在这一块里不刷新。可以让 `load` 的 `step` 报一个预计占比，或者把 `harborLevel` 再拆成几个实体，第 10 步再看。
    - 套件资源随 World 缓存（材质、着色器、贴图）不在热重载套件模块时释放，与 mech、viewGun 相同。
  - 字节数：saltline 的 `src` 共 64370 字节（第 7 步后约 83KB，少了 world.ts 22866 与 bus.ts，多了 stage 1434、ambience 2569）；harbor 的 `scene.ts` 20604，realistic 的 `index.ts` 由约 12KB 增到 20176。

第 9 步（界面）：

- 目标。低层单元 `plugins/hud.ts`（约 12KB）、`plugins/menu.ts`（约 17KB）改为 `game.tsx` 的 `ui` 树（`parts/hud.tsx`、`parts/menu.tsx`），`plugins` 只剩 `game.tsx`，`load` 不再挂任何单元。
- 架构调整（框架，见 16.3、16.4 的“M3.5 第 9 步补充”）：
  - `<text>`、`<button>` 的 `weight`、`spacing`、`shadow`；通用属性 `opacity`。原版菜单的标题、按钮都用字重与字距，HUD 与菜单大量淡入淡出。
  - `<canvas>`。19.3 D 原写“罗盘、准星等自绘部分用 `ui.draw`”，但 `ui.draw` 在整棵树之后画：HUD 的渐黑要盖住罗盘，菜单的渐变遮罩要垫在文字下面，顺序不对。改为在树里占位、按树的顺序画的标签。
  - `<slider>`：设置面板的灵敏度、视野、音量。
  - `<button>` 的 `border`、`hoverBg`、`onHover`：原版菜单的次按钮是半透明底加描边，悬停变色并放一声提示音。
  - `GameUI` 的 `input`、`audio`。
- fps 套件加 `@pot/kit/fps/hud`：`drawCompass(d, opts)`（方位刻度、四向文字、目标标记、威胁短条）与 `drawCrosshair(d, opts)`（按散布张开的十字、中心点、命中标记），颜色由参数给。第一人称射击通用，换一种玩法（大逃杀）也用得上；saltline 的 `<canvas>` 调用它们。
- saltline：
  - HUD 的瞬时提示（无线电字幕、敌情警告、消息、命中标记、击杀信息）原来是 hud 单元的局部变量，靠 `w.on` 收事件。界面树每帧求值、不能订阅事件，改为导演的规则记进 `w.vars.slHud`（文字与发生时的 `tick`），界面按 `(w.tick - at) × w.dt` 算年龄。暂停时 `tick` 不走，提示冻结（与原版相同）；进入流程状态时导演清掉警告、消息、击杀信息（原 `onFlowEnter`），字幕保留。
  - 后处理参数（受伤红边、低血量、开镜）改由 `slFeedback` 的表现写；无线电、命中、击杀的提示音由环境声积木一并放（`slAmbience` 改名 `slAudio`，按 `slHud` 里的序号变化放）。
  - 设置：菜单改设置走 `ui.emit('slSet', 补丁)`，导演的规则合并进 `w.vars.slSettings` 并写 `renderQuality`（暂停中事件照常分发）。原来菜单直接改 vars，不进录像，画质还要另写一份。打开哪个面板记在 `ui.local.panel`（原 `vars.slPanel`，它是界面本地状态，不该在 World 里）。
  - 鼠标锁定、Esc 暂停与继续、失焦暂停仍在菜单里做（与原 menu 单元相同），用 `ui.input` 判断、`ui.emit` 发流程事件。
  - `lib/palette` 移到 `parts/palette.ts`，`lib/rating` 并入菜单。
- 预计的差异：元素由布局排，位置与原来可能差几像素；按钮有键盘焦点框；冒烟 hash 会变（vars 多了 `slHud`）。
- 实施：
  - 框架（提交 193684f）：按上面实现。量字接口 `Measurer` 的第三个参数由 `bold` 改为字体 `{ bold, weight, spacing }`，换行与按钮、输入框的尺寸都按它量；带字距的文字由 `ctx.ui` 逐字提交。按钮的 `hoverColor`（悬停文字颜色）实施时顺手加了。滑块按下即获得焦点，焦点上左右键改值、不移动焦点。测试在 `ui-tags.test.js` 加 3 例（字重字距与投影、`opacity` 累乘、canvas 的框；滑块拖动对齐 step、方向键与夹紧；按钮悬停底色与描边、`onHover` 只调一次、`ui.audio`、`ui.input`）。hello-tsx、quiz-tsx 的 `pot test` 哈希不变。
  - 一处老问题：导演表现层的状态（渐黑、标题镜头计时）按 World 存在 WeakMap 里，键是积木钩子拿到的 `w`；而界面与普通单元拿到的 `w` 是另一个上下文的服务代理，对象身份不同（实测：积木钩子、界面、`ctx.world` 三者两两不等，经代理读出的对象属性也会被包一层；只有 `w.registry` 这类普通数据是同一个对象）。所以第 6 步以来原 hud 单元读到的渐黑一直是 0：标题首尾的淡入淡出、开场与阵亡的渐黑都没画出来。导演的缓存改按 `w.registry` 存后正常。约定（与 `setGunEnv`、`setPostValues` 相同）：表现层按 World 建的 WeakMap 缓存，若要被界面或游戏单元读到，键用 `w.registry`。写进 Skill 的坑点。
  - saltline：`parts/hud.tsx`（10260 字节）、`parts/menu.tsx`（15721）代替 `plugins/hud.ts`（12363）、`plugins/menu.ts`（17486）；`parts/ambience.ts` 改名 `parts/audio.ts`（`slAudio`）；`lib/palette` 移到 `parts/palette.ts`，`lib/rating` 并入菜单，`vars.slPanel` 删除。`game.tsx` 的 `load` 只剩注册音效与 `setGunEnv`，不再挂任何单元，`plugins` 只剩 `game.tsx`。
  - 界面上与原版的差别：按钮可用键盘焦点（Tab、方向键、Enter），有焦点框；反转视角开关改为写“开/关”的圆角按钮；标题字号按字数粗估收窄（原来按实测宽度）；大标题行高按 1.3 倍字号排（原版 CSS 0.8），标题与 eyebrow 的间距略大。
  - 验证：`npm test` 302/303（仅 pot_gfx 一致性），玩家金标准与敌人回归不变；`tsc`、`pot check` 通过；冒烟 hash 由 ab615a74 变为 6d0d2fee（vars 多了 `slHud`、删了 `slPanel`）。Node 上跑整个游戏（含界面树）走标题、设置面板、改设置（`slSet` 合并进设置并写 `renderQuality`）、开场字幕、HUD（警告、击杀信息、准星四条线与命中标记、罗盘）、暂停、阵亡、结算，无报错。Runner 实机（重建后）：标题、设置面板、开场字幕与渐黑、HUD、暂停、阵亡、结算的画面与原版布局一致（`shots/s9-*.png`）；Esc 暂停、Esc 继续、面板里 Esc 只关面板不继续都正常；改 `menu.tsx` 热重载正常。
  - 字节数：saltline 的 `src` 共 64582 字节（第 8 步后 64370）。界面两个文件从 29849 降到 25981，但提示改进 vars 后导演多了 5 条规则、玩家多了后处理、声音多了提示音，总量基本持平。fps 的 `hud.ts` 5417 字节。

第 10 步（收尾）：

- 删除 `lib/types.ts`（`player(ctx)` 等把积木状态映射成旧字段名的视图，第 9 步后只剩两个回归测试在用）；测试改为直接读玩家实体（`b.moveFps`、`b.health`）。`src/lib` 目录随之删除，saltline 的 `src` 只剩 `plugins/game.tsx` 与 `parts`。
- 加载进度（17.13 改）：第 8 步后 saltline 的 `load` 只做同步准备，进度条一开始就跳到 80%，场景耗时全在后 20%，而且按实体个数平分（几百个碰撞盒不建表现，不算；布景十来个实体耗时却差很多）。改为预热从 `load` 实际报到的位置接着走、按积木的 `view.cost` 加权；预热后把最慢的几个实体记进日志。harbor、realistic 的重积木按实测给 `cost`。
- Skill 与文档：把 M3.5 新增的能力与坑写进 Skill（`keep`、套件资源与 `vars`、`<canvas>`、`<slider>`、`opacity`、字重字距、`ui.input`、`ui.audio`、`view.cost`；表现层缓存按 `w.registry` 作键；界面每帧求值，瞬时提示要进 vars；改设置走界面事件）。
- 实施：
  - 加载进度：`view.cost` 进 `BlockDef.view`；`WorldView.viewCost(e)` 为带表现的积木的 `cost` 之和；预热从 `loading.progress`（夹在本单元区间内）接着走，按累计权重回报，单个超过 100 毫秒的实体记进“预热最慢”日志（取前 3 个）。实测 saltline（Windows）：玩家（viewGun 为主）约 350 ms、harborLevel 约 350 ms、harborStatics 前两份 300 ms 与 200 ms、其余几份 6 到 60 ms，atmosphere 约 25 ms；据此 `viewGun` 的 `cost` 取 5、`harborLevel` 取 4，其余缺省 1。改后 saltline 的进度从 0 开始按权重走到 1（原来一开始就跳到 0.8）。`world-loading.test.js` 改 2 例的预期并加 1 例（`load` 没报进度时预热独占、按 `cost` 加权、慢实体日志）。
  - 两个回归测试不再引用 `lib/types`，结果不变（玩家 840 步、敌人 6 例）。
  - Skill：`SKILL.md` 列出 saltline 作为完整写实 FPS 的例子与 `src/parts` 的拆法；`world.md` 补 `keep`、`view.cost`、表现层缓存按 `w.registry` 作键、fps 的 `gunFps` 与 `hud`、realistic 的 `beacon`、`viewGun`、`atmosphere` 进阶属性、harbor 与 mech、套件 `vars`、加载进度新规则、界面的 `input`、`audio`、`opacity`、字重字距、`<slider>`、`<canvas>`、瞬时提示进 vars；`pitfalls.md` 加 4 条（表现层缓存读不到、界面提示、开局卡顿与 `keep`、暂停中改设置），“启动很慢”一条补 `view.cost` 与拆分积木；两处指向 saltline 旧文件的引用改为套件。
  - 字节数（手写源码，不含机械移植的原版代码 `orig/port.ts`、`vendor/three-geo`、`sl-shaders`、`sl-patch` 共约 530KB，也不含数据 JSON）：
    - 迁移前（e61c2ba）：saltline 的 `src` 404473 字节加 `data/shaders` 50624，共 455097；套件 fps 15182、realistic 11829、topdown 1951，共 28962。合计 484059。
    - 迁移后：saltline 的 `src` 60955 字节（12 个文件减去删掉的 `lib/types`，没有着色器）；套件 fps 30540、realistic 248519、harbor 96738、mech 89582、topdown 1951，共 467330（含着色器）。合计 528285。
    - 游戏这一侧减少 87%（455097 → 60955）；总量增加约 9%，多出来的是积木的声明（`about`、`props`、`state`）、按 World 缓存与回收、`setGunEnv` 这类注入接口和更多的注释。数据 JSON 为 13018 字节，前后相同。
  - Runner 实机（最终代码重建后）：启动 3.8 秒，无报错；标题到开局正常，开局后玩家 1 个、敌人 2 个，场景对象 360、引擎对象 270。第 8、9 步的截图对照仍然成立。
  - 遗留：
    - Runner 包里的 `kits.json`（约 1MB）带全部套件；发布包只带用到的套件需要 `pot build` 按游戏的 `kits.json` 生成，留作后续。
    - `viewGun`、`harborLevel` 的 `cost` 是 Windows 上的实测，手机上比例可能不同。

第 11 步（港口作为一个地方）：

- 起因：第 4 步把碰撞单元搬成 `parts/level.tsx`（`LevelColliders`），第 8 步又另起 `parts/stage.tsx`（`Stage`，天气、港区模型、撤离点、环境声）。两个名字没有统一（`Stage` 还和系统的 `<stage>` 标签撞名），而且按引擎的分层（碰撞、画面）把同一座港口切在两处，游戏要自己知道“先放碰撞盒、再放玩家、最后放布景”。对玩家来说港口就是一个地方。
- 约定（19.2 末段）：套件按玩家认得出来的东西提供；一个地方是套件导出的场景组件。
- harbor：新增 `place.tsx`，导出 `<Harbor data level? tex? weather? exposure? quality? lightning? chunks?>` 与 `<HarborColliders data level?>`。`<Harbor>` 依次放碰撞盒（即 `<HarborColliders>`）、天气（realistic 的 `atmosphere`，缺省黄昏暴雨，`shaderRain`，闪电带雷声）、`harborLevel`、`chunks` 份 `harborStatics`，全部标 `keep`。`<HarborColliders>` 单独导出给无画面的回归测试用（测试只引入 fps、realistic、mech，没有 harbor 的场景积木）。这是第一个由套件导出的组件；套件里的 `.tsx` 由 devtools 的加载器转译，Runner 与无画面宿主相同，构建器与 `kits.json` 原本就收 `.tsx`，不用改。
- saltline：删除 `parts/level.tsx`、`parts/stage.tsx`。撤离点信标移进 `<Director>`（它是任务目标，导演点亮它）；环境声 `<entity key="audio" keep slAudio />` 直接写在 `game.tsx` 的 `scene` 里。场景读起来是港口、突击队员、任务、环境声：
  `<Harbor data weather={tuning.look.weather} quality={tuning.quality.levels} tex />`、`<Player>`、`<Director>`、环境声。
- 顺序：碰撞盒仍在玩家之前（`w.move` 按 id 升序处理候选）。天气、模型、撤离点、环境声没有碰撞体，位置不影响模拟：把它们放到玩家前面、开局后推进 1500 步（8 只敌人出场巡逻），去掉实体 id 与路径后 581 个实体与 World 数据完全相同。
- 验证：`npm test` 303/304（仅 pot_gfx 一致性），玩家 840 步金标准、敌人回归、harbor 套件测试不变；`tsc`、`pot check` 通过；冒烟 hash 由 6d0d2fee 变为 9d8db754（实体的 key 路径由 `LevelColliders#0/…` 变为 `Harbor#0/HarborColliders#0/…`，布景实体的 id 排到玩家之前）。与 HEAD 对比开局后 1500 步：去掉 id 与路径后实体状态、随机种子、vars 全同，只有挂载记录里的 key 路径不同。实体的积木属性与迁移前相同（`harborLevel` 多写了缺省的 `level: 'level.json'`），没有做 Runner 实机验证。
- 字节数：saltline 的 `src` 由 86812 降到 83405 字节（第 10 步之后补过注释，所以比第 10 步的 60955 多）；harbor 的 `place.tsx` 4102 字节。

第 12 步（港口不再读游戏的数据）：

- 起因：港区的样子第 8 步起由 harbor 的 `origlevel`（原版关卡代码）建，`buildLevel` 只走 `origStatic` 分支，`level.json` 里只有码头的 `quay` 还在用；集装箱、杂物、桅杆、系缆桩、起重机、仓库、围栏、楼梯、栈桥、配色都是死数据。港口却要游戏把 `data` 和文件名传进来，离开 saltline 就放不出来（19.6 的预览做不了）。
- harbor：`level.ts` 的码头参数改为常量 `QUAY`（`X` 30、`RAILS` [18.5, 28.5]），`buildLevel()` 不要参数，只出地面、码头面、码头边、码头墙、轨道、海面、码头边空气墙与车道标线；删除 `full` 分支、`block`、`CONTAINER`、`PROPS`、`shade`。`LevelData` 只剩玩法点位（`relays`、`playerStart`、`extraction`、`spawns`、`cinematic`），`levelPoints` 去掉 `shed`。`physics.ts` 的 `levelBoxes(level)` 改为 `harborBoxes()`。`harborLevel` 去掉 `level` 属性；`<Harbor>` 与 `<HarborColliders>` 去掉 `data`、`level`，不给属性也能放出来（`<Harbor />`）。
- saltline：`level.json` 只留点位（7751 降到 2577 字节），note 写明港口布局在 harbor 里。`player.tsx` 用 `harborBoxes()` 取边界与地面范围；`enemies.ts` 的 `foeSpawns(tuning)` 用 `QUAY.X` 判断脚下是地面还是海面；`game.tsx` 写 `<Harbor weather quality tex />`。点位仍由游戏读 `level.json` 再交给 `levelPoints` 转坐标：出生点、中继、撤离点、敌人出生点属于这局任务，不属于港口。
- 验证：`npm test` 303/304（仅 pot_gfx 一致性），玩家金标准、敌人回归、harbor 套件测试不变；`tsc`、`pot check` 通过；冒烟 hash 由 9d8db754 变为 f404422a（只因 `harborLevel` 的属性少了 `level`）。与 HEAD 对比开局后 1500 步：581 个实体、随机种子、vars 全同，只有 `harborLevel` 实体的属性与挂载记录少了 `level: 'level.json'`。没有做 Runner 实机验证。
- 字节数：harbor 的 `.ts`/`.tsx` 由 76473 降到 62090（`level.ts` 20284 降到 6172），`place.tsx` 3910；saltline 的 `src` 83369。

第 13 步（天气积木）：

- 起因：saltline 的 `parts/audio.ts` 自己放雨声，固定 0.35、暂停时 0.08，和港口下多大的雨无关；雨量、湿度、闪电又都是 `atmosphere` 的属性。玩家说“黄昏下暴雨”，黄昏和暴雨是两样东西，雨声应跟着雨走。
- realistic：新增 `weather.ts`，`weather` 积木按 17.8 末段的规格实现（雨、雨声、闪电排期与雷声，`currentWeather`、`resolveWeather` 导出）。`atmosphere` 去掉 `weather`、`rain`、`lightning`、`shaderRain` 属性和全部状态（不再有 `step`），三个预设去掉干燥的 `weather` 节；画质档的 `drops` 用 `setWeatherDrops` 交给 weather，闪光用 `lightningNow(w, alpha)` 读 weather 的闪电状态（链上 `uFlashDir`、`uThunder`，没有链时提亮环境光与雾，算法不变）。`lightningValue` 移到 `weather.ts`，`index.ts` 转导出。发布与缓存都按 `w.registry` 作键。
- harbor：`<Harbor>` 放两个实体，`atmosphere`（黄昏、链、画质档）和紧随其后的 `weather`（缺省黄昏暴雨 `DUSK_STORM`，`lightning` 开时为 `{}`，`shaderRain: true`）。`weather` 属性的类型改为 `Partial<WeatherProps>`。weather 实体占原来 atmosphere 的位置，消耗 `w.rand` 的先后不变。
- saltline：`audio.ts` 只剩配乐（低鸣、交战紧张感）与提示音，去掉雨声循环；`game.tsx` 的注释由“环境声”改为“配乐与提示音”。雨声音量由 0.35 变为 `0.78 × 0.45` = 0.351，暂停时由 0.08 变为约 0.081（`× 0.23`）；暂停判断由 `phaseOf(w) === 'paused'` 改为 `w.overlayActive`，saltline 的暂停就是 flow 的暂停状态。
- 测试：`helpers.js` 的测试宿主记下循环音音量（`loopVolumes`）。`kit-realistic.test.js` 改为 atmosphere 与 weather 分开写，新增“雨滴数跟画质档”“雨声音量与暂停压低”两例。
- 验证：`npm test` 305/306（仅 pot_gfx 一致性），玩家 840 步金标准、敌人回归、harbor 套件测试不变；`tsc`、saltline 的 `tsc`、`pot check` 通过；冒烟 hash 由 f404422a 变为 d304293d（多了 weather 实体，闪电状态从 `atmosphere` 搬到 `weather`）。与 HEAD 对比开局后 1500 步：随机种子、vars、其余 580 个实体全同；闪电状态（`next` 3.07163、`t` 124.5、`strikes` 0）原样出现在 weather 实体上，atmosphere 实体只剩画面属性。没有做 Runner 实机验证。
- 遗留：港口的雨幕与积水地坪写死雨量 0.6，不跟 `<Harbor weather>`，下一步改为读 `currentWeather(w)`。
- 字节数：realistic 的 `index.ts` 18278、`weather.ts` 8449；harbor 的 `place.tsx` 4026；saltline 的 `audio.ts` 3835，`src` 83363。

第 13 步续（港口跟随天气）：

- 起因：第 13 步的遗留。港口的雨幕与积水地坪写死雨量 0.6、全湿，`<Harbor weather>` 改成小雨或去掉天气，地面照样是湿的。
- harbor：`scene.ts` 的 `harborLevel` 每帧在 `syncOrig` 之后读 `currentWeather(w)`，值变了才调雨幕的 `setRain` 与地坪的 `setRain`、`setWet`。换算写在 `harborRainLevels`：雨量 ×4/3、湿度 ÷0.85，都封顶 1。`DUSK_STORM` 的雨量 0.45、湿度 0.85，换算后正是原来写死的 0.6 与全湿，所以缺省黄昏暴雨的画面与第 13 步前一致（地坪 `uRain` 0.6、`uWetG` 1）。没有 weather 实体时雨量与湿度为 0，港口是干的，雨幕随之淡出。
- 测试：`kit-harbor.test.js` 新增一例：黄昏暴雨时地坪 0.6/1、雨幕 0.6；改为雨量 0.9、湿度 0.425 后地坪 1/0.5，600 帧后雨幕到 1；去掉天气后地坪 0/0，再过 600 帧雨幕停用。
- 验证：`npm test` 306/307（仅 pot_gfx 一致性），玩家金标准、敌人回归不变；`tsc`、saltline 的 `tsc`、`pot check` 通过；冒烟 hash 仍为 d304293d（只改表现层）。没有做 Runner 实机验证。
- 字节数：harbor 的 `scene.ts` 21904。

第 14 步（地图与关卡分开）：

- 起因：`<Harbor>` 里放了黄昏的 `atmosphere` 和暴雨的 `weather`，港口替游戏决定了时段与天气；`level` 在 harbor 里指“港区几何”，在 saltline 里指“这一关的点位”；`defineGame.scene` 与 harbor 的“场景积木”“场景组件”也撞名。名词表见 19.2 末。
- realistic：`weather` 去掉 `shaderRain` 属性，新增 `paintRain(w, owner, on)`：地图自己画雨时声明，只要还有一个声明，内置雨滴数就是 0；表现层每帧看声明有没有变，变了重下 `ctx.scene.weather`。原来是 `shaderRain && ctx.gfx.supported`，现在由地图在雨幕真的建出来时声明，更准。
- harbor：`place.tsx` 改名 `map.tsx`，`<Harbor>` 只剩 `tex`、`chunks`，放碰撞盒、`harborLevel`、`harborStatics`；`harborLevel` 建出雨幕时 `paintRain(w, L, true)`，重建与退出时撤销。`level.ts` 去掉 `LevelData` 与 `levelPoints`，只留码头几何与原版坐标换算 `P`、`R`。
- saltline：新增 `parts/level.tsx`，`<Level>` 放 `<Harbor>`、`atmosphere`、`weather`（都标 keep），`LevelData`（多了 `atmosphere`、`weather` 两节）与 `levelPoints` 也在这里；`level.json` 加上时段（`preset: 'dusk'`、`chain.exposure` 1）与天气（原 `DUSK_STORM` 加 `lightning: {}`），`tuning.json` 删去没人读的 `look`（黄昏的数值以 realistic 的 `dusk` 预设为准）。`game.tsx` 的场景是 `<Level>`、`<Player>`、`<Director>`、配乐；导演、HUD、玩家从 `./level` 取点位。
- 实体顺序：原来是碰撞盒、atmosphere、weather、港区模型；现在是碰撞盒、港区模型、atmosphere、weather，weather 仍在玩家、导演之前，碰撞盒仍在角色之前，港区模型没有 `step`，所以 `w.rand` 的消耗先后与碰撞候选顺序都不变。
- 测试：`kit-realistic.test.js` 的 `shaderRain` 一例改为 `paintRain`：声明后雨滴为 0，换画质档仍为 0，撤销后回到画质档的 100。玩家金标准与敌人回归改从 `@pot/kit/harbor/map` 引入 `HarborColliders`。
- 验证：`npm test` 306/307（仅 pot_gfx 一致性），玩家金标准、敌人回归、harbor 套件测试不变；`tsc`、saltline 的 `tsc`、`pot check` 通过；冒烟 hash 由 d304293d 变为 5acea5cb。与 HEAD 对比开局后 1500 步：582 个实体、随机种子、vars 全同，只有 weather 少了 `shaderRain`，挂载记录的 key 多了一层 `Level#0/`。没有做 Runner 实机验证。
- 字节数：harbor 的 `map.tsx` 3181，realistic 的 `weather.ts` 9315；saltline 的 `parts/level.tsx` 2597，`level.json` 2996，`tuning.json` 2790，`src` 86086。

第 15 步（harbor 内部去掉 level）：

- 改名：`scene.ts` → `look.ts`（`harborLevel` → `harborLook`，`buildLevelLook` → `buildMapLook`，`LevelLook` → `MapLook`，`HarborLevelProps` → `HarborLookProps`）；`level.ts` → `quay.ts`（`buildLevel` → `buildQuay`）；`origlevel.ts` → `origmap.ts`（`origLevel` → `origMap`）；realistic 的 `LEVEL_LAYER` → `MAP_LAYER`；碰撞盒标签 `level` → `map`；港区网格的对象名前缀 `level:`、`level-dyn:` → `map:`、`map-dyn:`，码头几何缺省名 `level` → `quay`；雨幕的 `createRain` 参数 `level` → `map`（类型 `RainMap`），`Rain.level` → `Rain.amount`，`harborRainLevels` → `harborRainTargets`。注释里的“场景积木”“关卡几何”改为“外观积木”“码头几何”“地图几何”。`orig/port.ts` 里的 `createLevel`、`level-merged` 是原版代码的名字，不改。
- 引用方：saltline 的 `level.tsx`、`enemies.ts` 改从 `@pot/kit/harbor/quay` 取 `P`、`R`、`QUAY`，`player.tsx` 改用 `MAP_LAYER`；`kit-harbor.test.js` 按新的对象名前缀数；Skill 的 `world.md`、`pitfalls.md` 里“整张关卡”“关卡碰撞盒”改为地图。
- 验证：`npm test` 306/307（仅 pot_gfx 一致性）；`tsc`、saltline 的 `tsc`、`pot check` 通过；冒烟 hash 由 5acea5cb 变为 a470d649（积木名与标签变了）。与 HEAD 对比开局后 1500 步：582 个实体、随机种子、vars 全同，把 `map` 标签、`harborLook` 换回旧名后逐行相同。没有做 Runner 实机验证。
- 字节数：harbor 的 `look.ts` 22090、`quay.ts` 5134、`origmap.ts` 8896、`map.tsx` 3177、`rain.ts` 5633。

第 16 步（玩家反馈下沉）：

- 起因：saltline 的 `player.tsx` 有三块，只有阶段控制和落水救援是本游戏的规矩，受伤红屏、重落地震屏、脚步计数任何第一人称游戏都要，脚步声与受伤红边、低血量、开镜后处理是写实风格的样子，地面与海面平面是港口地图的数据。
- fps：新增 `feedbackFps`（order 1，属性 `hurtFade` 1.2、`hurtBase` 0.35、`hurtDamage` 40、`shakeDamage` 25、`landSpeed` 4、`landShake` 0.15，状态 `hurt`、`lastStep`、`steps`、`lands`、`hits`）。`step` 做红屏衰减、重落地与迈步计数；受伤由套件的 `on.damaged` 累加红屏与震屏、计 `hits`，取代游戏里的 `<rule on="damaged">`。套件的 `on` 先于场景里的 rule 注册，两者都在同一次事件派发里被调用（`w.emit` 入队、延后派发），所以累加的时机与原来相同。
- realistic：新增 `feedback.ts` 的 `viewFeedback`（只有表现，属性 `lowFrom` 0.55、`lowTo` 0.12、`lowRate` 4），读同一实体的 `feedbackFps`、`health`、`gunFps`、`moveFps`。原来按阶段判断“是否在局内”，现在改为 `cameraFps.active`（saltline 的 `slControl` 在 title、complete 关相机，与原判断一致）；原来“暂停时低血量不过渡”改为 `w.overlayActive`。`setPostValues` 与新增的 `takePostValues` 移进 `post.ts`（`viewFeedback` 与 `atmosphere` 都要用，避免循环引用），`index.ts` 照旧导出 `setPostValues`。
- harbor：`physics.ts` 新增 `harborGround()`，返回 `seaY`（`SEA_Y` -1.6）、`groundMaxX`（`QUAY.X` 30）、`bounds` 与射线平面 `planes`（地面 y=0、x≤30 记 ground；海面 y=-1.6、x≥30 记 water）。
- saltline：`player.tsx` 删去 `slFeedback` 与 `hurt` 规则，新增 `slRescue`（order 1，只做落水救援，属性 `seaY`、`rescueDamage`、`rescued`）；玩家实体加 `feedbackFps`、`viewFeedback`，`gunFps.viewPlanes` 用 `harborGround().planes`；`playerBlocks` 为 `[slControl, slRescue]`。`enemies.ts` 的地面与海面改取 `harborGround()`，不再读 `QUAY` 与 `tuning.player.seaY`；`tuning.json` 删去 `seaY`。
- 顺序：`slRescue` 与 `feedbackFps` 同为 order 1，套件积木先登记，`feedbackFps` 先执行，与原 `slFeedback` 先计数后救援一致；`slRescue` 和原来一样在 `moveFps` 不活跃时不救援。
- 测试：`kit-fps.test.js` 加 `feedbackFps` 一例（从 3 米落下计一次重落地；受伤 20 红屏约 0.85、震屏、`hits` 加一；再受伤封顶 1，每秒褪 1.2）。玩家金标准（含第 300 步落水救援扣血）不改即通过。
- 验证：`npm test` 307/308（仅 pot_gfx 一致性）；`tsc`、saltline 的 `tsc`、`pot check` 通过；冒烟 hash 由 a470d649 变为 39eebbf5（玩家的积木换了）。与 HEAD 对比开局后 1500 步：582 个实体、随机种子、vars 全同；玩家实体把 `feedbackFps` 的状态与 `slRescue` 的属性合回 `slFeedback` 后完全相同（`hits` 都是 13），其余实体与挂载记录逐行相同。没有做 Runner 实机验证。
- 字节数：fps 的 `index.ts` 27939，realistic 的 `feedback.ts` 3631、`index.ts` 17988，harbor 的 `physics.ts` 2354；saltline 的 `player.tsx` 由 9524 降到 6178，`src` 82769。

第 17 步（积木钩子的类型，19.3 F）：

- 起因：导演的 `step` 里写了 `w.down('interact')`（World 上没有这个方法，应为 `w.cmd().down`），从 05a6b56 起按住交互键每步都报错，中继切不断，站在中继旁时导演这一步后面的出兵、追兵、撤离判定也被跳过。钩子参数是 `any`，类型检查看不到；积木报错只记一次日志；原有测试没有按交互键。修复与回归测试 `js/test/saltline-director.test.js`（站到中继旁按住交互键，中继切断、进度增加、无报错）单独提交 b975798。
- 类型：`world.ts` 新增 `World` 接口（成员见 19.3 F），`WorldService implements World`，去掉 `type World = WorldService`；`Handler` 的 `w` 改为 `World`；`EntityData` 的 `pos`、`rot`、`scale` 与 `w.prev` 改为 `Vec3`。`registry.ts` 的 `BlockDef`：`e` 为 `EntityData`，`w` 为 `World`，`objs` 为 `Entity[]`，`enter` 返回 `ViewObjects`（`Entity`、它的数组、`null` 或不返回），泛型缺省值由 `any` 改为 `Record<string, any>`。
- 连带修改：`kits/mech/foe.ts` 一处 `[...f.home]` 推不出三元组，改为逐个分量；`game.ts` 把 `WorldService` 转成 `GameWorld<V>` 时先经 `World`（生成了 `GameVars` 的游戏里直接转会报不可比较）。
- 没做：套件与游戏里的辅助函数（如 `findTarget(w: any, …)`、导演的 `cutRelay`、界面组件的 `w`）仍是 `any`，钩子里直接写的调用才受检查；`e.b` 仍是 `Record<string, Record<string, any>>`，按积木名带类型另行评估。
- 验证：`npm test` 308/309（仅 pot_gfx 一致性）；其中 `pot check（defineGame 游戏）` 用例起初报了上面 `game.ts` 的转换错误（只有生成了 `GameVars` 的游戏才会触发），修后通过；`tsc`、saltline 的 `tsc`、`pot check` 通过；`pot test` 冒烟 hash 39eebbf5 不变（只改了类型）；玩家金标准、敌人回归、导演测试共 8 例通过。saltline 源码未改，字节数不变。

第 18 步（辅助函数的类型）：套件与 saltline 里把 `w`、实体参数写成 `any` 的辅助函数（mech 的 `findTarget`、`eyeOf`、`mechHit`、`mechClear`、look 的动画函数，fps 的 `damage`、`walkTo`、`onGunReport`，realistic 的 viewgun、weather，saltline 的导演、`findPlayer`、`phaseOf`、`spawnFoe`、界面组件，框架的 `KitHandler`）改为 `World`、`EntityData`，`findTarget`、`findPlayer` 返回 `EntityData | undefined`。类型检查只多报了两处：`phaseOf` 把 flow 状态名当阶段返回（补 `as Phase`），`onGunReport` 没收窄 `shooter`（并进已有的判空）；没有发现新的错误调用。行为不变：`npm test` 308/309（仅 pot_gfx），两处 `tsc`、`pot check` 通过，冒烟 hash 39eebbf5 不变，三组 saltline 回归 8 例通过。

第 19 步（`e.b` 按积木名带类型）：`types.ts` 新增可扩充的 `GameBlockData`、系统积木的 `BuiltinBlockData`，`EntityData.b` 改为 `BlockDataOf = BuiltinBlockData & GameBlockData & { [积木名: string]: Record<string, any> }`；`registry.ts` 新增 `BlockMe<D>`（从积木定义取 `props & state`）。fps、mech、realistic（含 weather）、harbor、topdown 各自扩充 `GameBlockData`，写成 `moveFps: BlockMe<typeof moveFps>`，没有出现循环推断。取舍：字段不写可选，否则现有的 `e.b.moveFps.x` 都要改；索引签名保留，游戏自写的积木名照旧放行（`pot check` 不生成数据类型：运行时缺省值推不出 `null` 起步的状态等类型，生成了反而误报）。框架里 `_create` 的 `b: {}` 补 `as BlockDataOf`，其余代码无需改动，类型检查没有报出错误访问。用临时文件确认：`e.b.moveFps.nope` 报不存在，字段类型不符报错，未声明的积木名不报。行为不变：`npm test` 308/309（仅 pot_gfx），两处 `tsc`、`pot check` 通过，冒烟 hash 39eebbf5 不变，回归 8 例通过。

### 19.6 后续：积木预览

需求：单独看一个套件提供的东西，不进具体游戏，例如预览港口、机械猎犬、机械飞鸥。设计待定，先记约束：

- 预览的单位是玩家能认出来的东西（19.2 末段）：地图是套件的地图组件（`<Harbor>`），角色与敌人是预制件（`hound`、`gull`）。
- 地图组件不给属性也能放出来，用套件自带的缺省数据（第 12 步把港区布局移进 harbor 就是为此）。
- 敌人预览要能不依赖玩家：没有目标时站着待机或按巡逻走，`mechFrozen` 可以冻结行为只看模型与动画。
- 入口可能是 `pot preview <套件> <组件或预制件>`，在 Runner 里起一个只挂这一项、带自由相机的临时游戏；也可能放进 devtools。实施前再定。

## 20. M6 实施规格

M6 的目标见第 12 节：`Engine` 的 Web 实现与可移植契约的屏蔽层，游戏不经 Unity 在普通网页里运行。计划调整后 M6 先于 M5 实施。验收分两档：先让 hello-tsx 跑起来（20.2 的 web-1），最后让 saltline 跑起来（web-3）。本节是实施规格，与第 8 节不一致的以这里为准。

### 20.1 临时决定

- 渲染自己写，直接用 WebGL2，不引入 three.js 的渲染器。原因：一是坐标、光照、雾、阴影的约定要和 Unity 侧（`PotScene.cs`、`PotLit.shader`、pot_gfx）一致，套一层 three 的场景图反而要处处换算；二是 saltline 的 gfx 着色器本来就写成 GLSL ES（gfx.ts 开头），在 WebGL2 上只需要换版本头与少量宏，pot_gfx 的 WebGL 后端（`Plugins/WebGL/pot_gfx/backend_gles3.cpp`）就是这么做的，可以照着移植；三是体积小，web-1 只需要几个图元和一个光照着色器。
- 宿主代码放在 `js/runtime/src/web/`（TS，参与 typecheck），单独打包为 `dist/web.js`（含运行时核心，esbuild iife，`globalThis.pot`），不进 `core.cjs`，也不进 Unity 包。
- 浏览器里只跑发布包，不转译 TS、不热重载。开发期仍用 Runner；网页是发布目标。`pot web <游戏目录> [输出目录]` 先走 `buildRelease`，再产出静态站点（20.6）。
- `readText` 是同步接口，所以游戏的文本文件（`manifest.json`、`data/**`、套件资源）在构建时打进 `game.js` 的文件表，启动前全部在内存里；`bundle.cjs` 包成 `globalThis.__potBundle` 工厂（与 `PotBuild.cs` 的 bundle-factory 相同），浏览器不需要 `eval`。
- `host.platform` 增加 `'web'`。`cacheRead/cacheWrite` 用 `localStorage`（键前缀 `pot:<游戏 id>:`），state 存档同样走它；`nativeBlocks` 不提供，原生积木一律用 TS 实现（18.4 的回退本来就有）。
- 没实现的 `Engine` 方法不报错：第一次调用时 `warn` 一次“Web 宿主不支持 X”，返回中性值（与 `headless.js` 的 `wrapEngine` 同一约定：字符串方法返回 `''`，查询返回 `null` 或 0）。这样能力不全的游戏也能先跑起来，缺什么一眼可见。

### 20.2 能力分档

按真实游戏实际调用的 `Engine` 方法分档（在无画面宿主上把 hello-tsx、saltline 的各流程状态各推进 120 帧统计得出）：

| 档 | 方法 | 目标游戏 |
|---|---|---|
| web-1 | `spawn`（cube、sphere、capsule、cylinder、plane、quad、empty）、`destroy`、`exists`、`count`、`setVec`、`getVec`、`setTransforms`、`lookAt`、`setColor`、`setActive`、`visible`、`light`、`lightIntensity`、`cameraId`、`setBackground`、`view`、`axis`、`key`、`mouse`、`screen`、`wheel`、`focused`、`textInput`、`cursor`、`cursorLocked`、`uiSubmit`、`uiMeasure`、`gfxBackend` | hello-tsx |
| web-2 | `material`、`surface`、`emission`、`fog`、`ambient`、`ambientTrilight`、`lightOptions`、`mesh`、`meshCached`、`meshTangents`、`meshColors`、`meshAttribute`、`texture`、`destroyTexture`、`matTexture`、`matFloat`、`matVector`、`collider`、`colliderShape`、`layer`、`raycast`、`sphereCast`、`audio*` | 带材质、网格、音效、射线的中等游戏 |
| web-3 | `gfxProgram`、`gfxDestroyProgram`、`gfxBind`、`gfxUniform`、`gfxUniformArray`、`gfxTexture`、`gfxInstances`、`gfxBakeBegin`、`gfxBake`、`gfxPost`、`gfxPostEnable`、`render`（sky、fog、weather、reflection、quality、post、refresh）、`textTexture`、`canvasText`、`burst`、`skin`、`meshSkin` | saltline |

`manifest.capabilities` 的静态推导（第 8 节末段）不在 M6 做；M6 用上表的运行时统计代替，`pot web` 构建后可以打印游戏用到而 Web 宿主没实现的方法（20.8）。

### 20.3 场景与坐标

- 场景数据与渲染分开：`web/scene.ts` 的 `WebScene` 是纯 JS 的对象表（层级、局部变换、颜色、灯光、相机、环境），不碰 DOM，Node 上可测；`web/gl.ts` 每帧读它画出来。
- 坐标沿用 Unity：左手系，Y 向上，相机看 +Z；欧拉角是度，旋转顺序与 Unity 相同（先 Z，再 X，再 Y，与 `scene.ts` 的 `eulerToQuaternion` 一致）。`getVec('rotation')` 返回 0 到 360 的欧拉角（与 Unity 的 `eulerAngles` 同一范围）。
- 视矩阵 = diag(1, 1, -1) × 相机世界矩阵的逆，投影用 OpenGL 约定的透视矩阵（竖直 fov）。z 翻转不改变屏幕上的 x、y，所以 Unity 约定的网格（顺时针为正面）在 WebGL 里用 `frontFace(CW)`。
- 图元尺寸与 Unity 内置相同：cube 边长 1；sphere 直径 1；capsule 高 2、半径 0.5；cylinder 高 2、半径 0.5；plane 10 × 10、法线 +Y；quad 1 × 1、法线 -Z。
- 默认值与 `PotScene.Clear` / `ResetEnvironment` 相同：相机在 (0, 1, -10)、无旋转，fov 60、near 0.3、far 1000，背景 (0.1, 0.1, 0.12)，平坦环境光 (0.35, 0.35, 0.38)，无雾。
- `setColor` 的颜色是 sRGB。绘制在线性空间做光照，最后转回 sRGB 输出（Unity 工程用线性色彩空间）。
- web-1 的光照：一个主平行光（第一个 directional 灯，`RenderSettings.sun` 同一规则）加最多 8 个点光或聚光，漫反射用 Lambert，高光用 Blinn-Phong，光滑度缺省 0.5，近似 URP Lit；点光衰减按 Unity URP 的平滑衰减（距离平方反比，到 range 处平滑降到 0）。阴影放到 web-3。

### 20.4 输入

`web/input.ts` 把 DOM 事件折算成 `PotInput.cs` 的语义：

- 键名：`KeyboardEvent.code` 映射到 Unity `KeyCode` 名的小写，例如 `KeyW` → `w`、`Digit1` → `alpha1`（也接受 `1`）、`Space` → `space`、`Escape` → `escape`、`Enter` → `return`、`ShiftLeft` → `leftshift`、`ArrowUp` → `uparrow`；鼠标按键 0、1、2 → `mouse0`、`mouse1`、`mouse2`。
- `key(name, mode)`：mode 0 按住、1 本帧按下、2 本帧抬起。按下与抬起的边沿在每帧 `tick` 之后清空；窗口失焦时清空所有按住的键，避免卡键。
- `axis('move')`：WASD 或方向键，左为 x = -1，W 为 y = +1，两个方向同时按为 0；不做归一化（与 `PotInput.cs` 相同）。`axis('look')`：本帧鼠标移动量（锁定指针时用 `movementX/Y`，y 向上为正）。
- `mouse()`：画布内的像素坐标，左上角为原点；`screen()`：画布的像素尺寸（CSS 尺寸 × `devicePixelRatio`）；`wheel()`：本帧滚轮量，向上为正；`focused()`：页面可见且有焦点；`textInput()`：本帧输入的字符，退格为 `\b`，回车为 `\n`。
- `cursor(true)` 请求 Pointer Lock，浏览器要求在用户手势里调用，所以失败时在下一次点击画布时重试；`cursorLocked()` 读实际状态。
- 浏览器的默认行为（空格滚页、方向键、Tab、右键菜单）在画布有焦点时屏蔽。
- 触屏照 Unity 的鼠标模拟：第一根按下的手指当鼠标左键 `mouse0`（按下前先把 `mouse()` 移到触点，拖动计入 `look`），这根手指抬起后下一根按下的手指才接替。画布设 `touch-action: none` 并屏蔽触摸的默认行为（滚动、缩放、浏览器补发的鼠标事件）；触摸不请求指针锁。
- 摇杆和触屏按钮（6.6）不在宿主里做，由运行时的 `touch.ts` 统一实现，Unity 与 Web 共用。宿主只提供 `Engine.touches()`：返回本帧的触点，扁平数组 `[id, x, y, ended, ...]`，像素、左上角为原点（与 `mouse()` 一致），本帧抬起的手指带 `ended = 1` 再出现一次，同帧按下又抬起的也出现这一次；最近的输入不是触屏（用过鼠标）时返回 `null`。Unity 侧是 `PotInput.Touches()` 加 `TouchAt(i)`，原来 `PotInput.TouchMove` 的左半屏摇杆移到运行时：没有 `controls.touch` 时运行时照旧在左半屏按下的手指做摇杆，以按下点为中心，拖 80 像素为满量程，有摇杆手指时 `axis('move')` 取摇杆值（代替键盘值）。
- 按下至少持续一帧：同一帧内按下又抬起时（触屏轻点时浏览器补发的 mousedown、mouseup 是一起到达的，很快的点击也可能），这一帧报按下边沿且按住为真，抬起推迟到下一帧。界面按钮和 World 指令都按前后帧的“按住”求边沿，不这样处理这次点击就丢了。Unity 侧 `PotInput.Key` 同样处理（真实输入的 `GetKeyDown` 与 `GetKeyUp` 同帧时）。

### 20.5 界面

`web/ui.ts` 用一张叠在 WebGL 画布上的 Canvas2D 复刻 `PotUI.cs` 的命令（记录分隔 `\u001e`，字段分隔 `\u001f`，颜色 rrggbbaa）：

- `r` 圆角矩形、`b` 描边、`l` 线、`a` 弧（度，0 度朝上、顺时针）、`g` 渐变（按预乘 alpha 插值，Canvas2D 的 `createLinearGradient` 也是预乘插值）、`t` 文字、`i` 图片（贴图 id 指向 `texture` 建的贴图，web-2 起支持）、`c`/`C` 裁剪压栈与出栈。
- 文字：字体族 `"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif`；行高 1.32 em；九宫格对齐与 w、h 为 0 时以 (x, y) 为锚点的规则同 `PotUI.cs`；flags 的粗体、阴影（黑色、alpha 0.75、偏移 1 像素）、换行（按宽度断行，中文逐字可断）、等宽、字重（位 4 到 7 为字重 / 100）。
- `uiMeasure` 用同一套断行与行高，返回 [宽, 高]，保证布局与绘制一致。
- `uiSubmit` 只保存命令串，绘制在每帧渲染之后统一做；命令串不变时不重画。

### 20.6 构建与页面

- `js/scripts/build.js` 增加 `dist/web.js`（入口 `js/runtime/src/web/index.ts`，含运行时核心）。
- `pot web <游戏目录> [输出目录]`（缺省 `<游戏目录>/.pot/web`）：先 `buildRelease` 到临时目录，再写出：
  - `index.html`：一个全屏画布与加载界面，先下载 `pot-web.js`、`game.js`，然后调用 `pot.web.boot()`。
  - `pot-web.js`：`dist/web.js` 的副本。
  - `game.js`：`globalThis.__potFiles = { 路径: 文本 }`（manifest.json、data/**）与屏蔽层包裹的 `globalThis.__potBundle`（20.7）。
- 页面入口 `pot.web.boot(options?)`：建画布与宿主，`createRuntime(host)` 后 `start()`；启动期间每帧调 `root.loading.pump()` 并把 `host.loading` 的进度显示在加载界面上；运行后每帧 `runtime.tick(dt)`（dt 上限 0.1 秒），再渲染场景与界面。页面隐藏时暂停。
- 加载界面照 Runner 外壳的 `DrawLoading`：`#pot-loading` 是不透明的全屏层，居中显示游戏名、6 像素高的进度条和一行文字（`42%  阶段`），遮住启动中的半成品场景。用 DOM 而不是画布画，原因：
  - 页面一打开就显示，不用等两个脚本下载完；
  - 进度未知时的来回滑块是 CSS transform 动画，运行时执行长段同步代码、帧循环停住时浏览器仍能播放；
  - 报错文字可以选中复制。
- 下载阶段：`index.html` 的内联脚本按顺序 `fetch` 两个文件，进度 = 已读字节 ÷ 构建时写进页面的两个文件大小之和（流读出的是解压后的字节，与服务器是否压缩无关）。读完包成 Blob（末尾加 `//# sourceURL=原地址`，报错里仍是原文件名），用 `<script>` 加载，不用 eval。`file:` 协议、没有 `fetch` 或流、读取或 Blob 脚本失败时退回 `<script src>`，进度条改为来回滑块。
- 启动阶段：`boot()` 接管同一个元素（`web/splash.ts`），progress 小于 0 时显示滑块、不显示百分比。下载与启动各算各的进度（同 Unity：WebGL 加载器的进度条之后是外壳的加载界面）。启动成功后隐藏；失败或运行中报错时整个元素换成左上角的红色错误文字，底色半透明。
- `boot({ loadingElement })` 传入的元素里没有进度条（`.pot-bar`）时，只写文字，兼容自写的测试页面。
- 帧率显示照 Runner 外壳状态条里的帧率：`boot()` 在画布容器左下角加一行小字 `60fps`（11 像素、白色 45% 不透明，不接收指针事件），叠在界面画布之上、加载界面之下。数值照 `PotRunner.Update` 平滑，每帧向 `1 / dt` 逼近 5%，dt 用未截断的帧间隔；第一个样本直接取值，不从 0 爬升；显示的整数变了才写 DOM。实现在 `web/fps.ts`；`boot({ fps: false })` 不显示。外壳的其余几项（游戏名、运行状态、Dev Server 连接、F1 面板）网页上没有对应，不显示。
- 验收时用 `pot web` 产出的目录做静态预览，在浏览器里实际操作。

### 20.7 可移植契约与屏蔽层

- 清单（`js/runtime/src/portable.ts` 导出 `PORTABLE_GLOBALS`）：JS 内置对象（`Object`、`Math`、`JSON`、`Promise`、`Map`、`Set`、`WeakMap`、`WeakRef`、`Symbol`、类型化数组、`Error` 系列等）加 `setTimeout`、`clearTimeout`、`setInterval`、`clearInterval`、`queueMicrotask`、`performance`、`URL`、`TextEncoder`、`TextDecoder`、`console`、`globalThis`。
- 屏蔽名单（`BLOCKED_GLOBALS`）：`window`、`self`、`document`、`navigator`、`location`、`history`、`localStorage`、`sessionStorage`、`indexedDB`、`fetch`、`XMLHttpRequest`、`WebSocket`、`Worker`、`Image`、`Audio`、`HTMLElement`、`HTMLCanvasElement`、`requestAnimationFrame`、`cancelAnimationFrame`、`alert`、`process`、`require`、`module`（`require`、`module` 由模块包装另给）、`Buffer`、`CS`、`puer`。
- Web 构建的屏蔽做法：`game.js` 里把 bundle 包成 `globalThis.__potBundle = (function (window, self, document, ...) { return function (exports, require, module, __filename) { 代码 } })()`，外层不传参数，名单里的名字在游戏代码里全部是 `undefined`，第三方库的特性检测自然走非浏览器分支。运行时核心不包这一层。
- `pot check` 增加一项：游戏源码（`src/**`，不含套件）里把名单内的名字当自由变量用时报警告，指出文件与行号。做法是用 TypeScript 的语法树找没有本地声明的标识符，属性访问与对象键不算。

### 20.8 web-2、web-3 的要点

- 材质：`material` 的 mode（lit、lit-fade、lit-cutout、lit-twosided、unlit、unlit-fade、additive）对应混合、深度写入与剔除；`surface` 的金属度与光滑度进 web-1 的光照着色器（改为 GGX 近似）；`emission` 直接加到输出。
- 网格：`mesh` 的参数与 Unity 侧相同（位置、法线、UV、顶点色、索引的 ArrayBuffer），`key` 相同的网格共用缓冲区；`meshAttribute` 的通道进 location 5 起的顶点属性（与 gfx.ts 的 `vertexInputs` 一致）。
- 贴图：`texture` 的数据是 RGBA8，`linear` 决定是否按 sRGB 采样，mipmap、wrap、filter、aniso 照参数设。
- 碰撞与射线：`colliderShape` 记录 box、sphere、capsule、mesh，`raycast`/`sphereCast` 在 JS 里做（对象数不多，先遍历；慢了再加网格加速），结果格式与 Unity 相同；`layer` 与 mask 按位过滤。
- 音频：WebAudio。`audioClip` 收 PCM16 base64；空间音效用 `PannerNode`，听者跟随相机；浏览器要求用户手势后才能出声，第一次点击或按键时 `resume()`。
- gfx：照 `backend_gles3.cpp` 移植。着色器预置代码与 `BUILTIN_UNIFORMS`、`LIBRARY` 由运行时传入，Web 宿主只把 `#version 310 es` 换成 `#version 300 es` 并按 WebGL2 的限制处理（`layout(location)` 只用于顶点输入与片元输出）；uniform 按名字缓存位置；`pot_*` 内置 uniform 每帧、每个对象填充，约定与 `PotGfx.cs` 的 `FrameBuiltins`、`ObjectBuiltins` 相同。`gfxBake` 用帧缓冲（MRT 用 `drawBuffers`，浮点目标要 `EXT_color_buffer_float`），`gfxPost` 按 pass 链在 HDR 帧缓冲上执行。
- `render`：sky、fog、weather、reflection、quality 各有一份 JSON 配置，Web 宿主照 `PotRender.cs` 实现对应的效果；quality 里 Web 做不到的项忽略并告警一次。
- 阴影：主平行光的级联阴影贴图，参数与 `pot_ShadowMatrix`、`pot_ShadowSpheres` 约定一致，pot_gfx 着色器的 `<pot/shadow>` 可直接用。
- 以上每一项先对照 Unity 侧实现读清楚约定，再写 Web 版；做不到逐像素一致，目标是画面观感与玩法一致。

### 20.9 文件清单

新增：`js/runtime/src/portable.ts`；`js/runtime/src/web/`（`index.ts` 入口与 `pot.web.boot`、`host.ts` 宿主、`scene.ts` 场景数据、`math.ts` 矩阵与四元数、`geometry.ts` 图元、`gl.ts` 渲染、`input.ts`、`keys.ts` 键名映射、`ui.ts`，web-2、web-3 再加 `mesh.ts`、`audio.ts`、`physics.ts`、`gfx.ts`、`render.ts`）；`js/devserver/web.js`（`pot web` 构建）；测试见 20.10。

修改：`host.ts`（`platform` 加 `'web'`）、`js/scripts/build.js`（`dist/web.js`）、`cli.js`、`mcp.js`（`pot web`）、`builder.js`（`pot check` 的全局对象检查）、Skill。

### 20.10 测试

| 文件 | 覆盖 |
|---|---|
| `web-keys.test.js` | DOM `code` 到 Unity 键名的映射；`move` 轴的合成；按下、抬起边沿只在一帧内为真；同帧按下又抬起时抬起推迟一帧；触屏的鼠标模拟与 `touches()` 触点列表 |
| `touch.test.js` | 运行时的触屏层：无配置时的左半屏浮动摇杆；摇杆推到底触发 `sprint`；按钮按下、切换式、带 `look` 的按钮、方形按钮、`hidden` 与 `touchButton`；视角拖动；布局显示时屏蔽模拟的 `mouse0`；触屏时 `cursor()` 返回请求状态；`controls.touch` 按按钮名合并 |
| `web-scene.test.js` | `WebScene` 的层级与局部、世界变换；`setTransforms` 的四种 flags；`getVec('rotation')` 与 Unity 一致的欧拉角范围；`lookAt`；默认相机与环境 |
| `web-ui.test.js` | 命令串解析；`uiMeasure` 的断行与行高（用假的测量函数） |
| `web-build.test.js` | `pot web` 产出三个文件；`game.js` 在 `vm` 里执行后 `__potFiles`、`__potBundle` 可用，屏蔽名单里的名字在游戏代码里为 `undefined`；`index.html` 带加载界面与两个文件的字节数；下载脚本在 `vm` 里用假 DOM 与 fetch 跑通按字节进度、`file:` 与 fetch 失败时退回 `<script src>` |
| `web-splash.test.js` | 加载界面的文字与进度条：进度未知时滑块、不显示百分比；已知时宽度与百分比；报错与隐藏；没有进度条的元素只写文字 |
| `web-fps.test.js` | 帧率显示：第一个样本直接取值，之后每帧逼近 5%；忽略不大于 0 的帧间隔；显示的整数不变时不写元素；没有元素时只计数 |
| `web-host.test.js` | 不含 DOM 的 Web 宿主（`WebScene` 加空渲染）上跑 hello-tsx 的发布包与 `tests/*.json`，结果哈希与无画面宿主相同 |
| `portable.test.js` | `pot check` 能指出游戏源码里的 `window`、`document.title` 等，属性访问 `a.window` 与局部变量不报 |

画面靠浏览器里实际运行验收：hello-tsx 能从标题进游戏、WASD 移动、吃金币、Esc 暂停、吃光后进结束页；saltline 能进菜单、开始关卡、移动射击，画面与 Unity 版观感一致。

### 20.11 实施顺序

每一步单独提交。

1. 第 20 节规格。
2. `platform: 'web'` 与可移植契约清单（20.7 的 `portable.ts`）。
3. `web/math.ts`、`web/scene.ts`：场景数据与变换，Node 测试。
4. `web/keys.ts`、`web/input.ts`：输入。
5. `web/ui.ts`：界面绘制与测量。
6. `web/geometry.ts`、`web/gl.ts`：图元与 web-1 光照渲染。
7. `web/host.ts`、`web/index.ts` 与 `dist/web.js`；`pot web` 与屏蔽层；hello-tsx 在浏览器里跑通（web-1 验收）。
8. `web-host.test.js`、`web-build.test.js`；`pot check` 的全局对象检查。
9. web-2：材质与网格、贴图、雾与环境光、碰撞与射线、音频，各自一次提交。
10. web-3：gfx 程序与绑定、bake、实例、post、render 各项、阴影、文字贴图、蒙皮，各自一次提交。
11. saltline 在浏览器里跑通（web-3 验收）。
12. Skill 与文档同步。

### 20.12 实施时补充的约定

宿主与构建：

- 没实现的方法在运行时第一次调用时 `warn` 一次并返回中性值；20.2 末尾说的“`pot web` 构建后打印没实现的方法”没有做，以运行时告警为准。
- `ctx.gfx.backend` 在 Web 宿主上按实际选用的渲染后端返回 `'webgpu'` 或 `'webgl2'`（Unity 的 WebGL 包是 `'gles3'`）；没有可用图形上下文时 `gfxUnsupported` 返回原因，gfx 的方法整组不提供。单 Worker 隔离与纯 TS WebGPU 后端规格见第 25 节与 `009-web-worker-and-webgpu.md`。
- 界面与 `mouse()`、`screen()` 用 CSS 像素；3D 画布按 `devicePixelRatio` 与 `quality.renderScale` 决定实际分辨率。

顶点、贴图单元与蒙皮：

- 顶点属性 location：0 位置、1 法线、2 UV、3 顶点色（已转线性）、4 切线、5 起为 `meshAttribute` 与 gfx 的自定义输入，12、13 为骨骼下标（整数）与权重。
- 纹理单元：0 到 2 为材质贴图与内置后处理（gl.ts 只缓存这三个的绑定），3 环境立方体、4 平面反射、5 阴影图集、7 骨骼贴图，8 起给 gfx 的采样器。gfx 建贴图、拷贝深度等临时绑定一律用单元 8，避免打乱 gl.ts 的缓存。
- GPU 蒙皮：骨骼矩阵 = 骨骼世界矩阵 × bindPose，写进 RGBA32F 骨骼贴图，顶点着色器里蒙皮，结果直接在世界空间。蒙皮实体不能用运行时着色器（同原生）。

物理、音频、文字、粒子：

- 碰撞在 JS 里做，网格碰撞体用局部空间三角形 BVH；convex 按双面网格处理（不求凸包），层级里有切变时盒子的球体扫掠按正交盒近似。
- 音频照 PotAudio：一次性声音池 24 个，空间声音 2 到 70 米线性衰减、z 取反；浏览器要求手势，第一次按键或点击时解锁。
- 文字贴图照 `PotRender.TextTexture`：行高 1.2 倍字号，按 sRGB 带 mipmap 注册；用离屏 Canvas2D 栅格化，字形与 Unity 不逐像素一致。
- 粒子三个池（spark、glow、smoke）各 4000 上限；spark 的世界碰撞用射线近似，smoke 的阻尼换算成与帧率无关。

环境与画面：

- HDR 颜色（sky.sun、粒子、发光）照 `PotScene.HdrToLinear`：最大分量大于 1 时先除以它转线性再乘回，不能整体按 sRGB 转换，否则过曝。
- sky.ambient 用天空球谐做环境光；sky.reflection 的探针是立方体贴图，按粗糙度取 mip；雾为高度雾加太阳散射，全局量按 `SyncSun` 同步。
- 场景画到 HDR 离屏（RGBA16F，可多重采样）再解析；后处理照 URP 14 的 Uber 顺序，调色 LUT 在 CPU 上烘焙成 3D 贴图；`antialias` 为 2（SMAA）时按 FXAA 处理；SSAO 只解析配置，不绘制。
- 平面反射：镜像相机加斜裁剪画到半分辨率 HDR mipmap 目标，按层剔除；gfx 物体不进反射（同原生）。
- 雨丝的随机数用 mulberry32(1234)，不是 `System.Random(1234)`，雨滴分布不同但统计一致。
- 主光阴影照 URP 14：缺省 140 米、4 级（0.04、0.13、0.38）、4096 图集；软阴影用 5×5 双线性 PCF，近似 URP 高质量的 7×7 tent。

gfx：

- 每次 gfx 绘制、烘焙、后处理之后调用 `restore()` 恢复 GL 状态，gl.ts 随后重新 `useProgram`。
- 渲染目标格式：`rgba16f` 需要 `EXT_color_buffer_float`，没有时退回 `rgba8`；`rgba32f` 没有 `OES_texture_float_linear` 时只能点采样。烘焙贴图是 GPU 贴图，不能用在界面（Canvas2D）上。
- 场景深度拷贝只在主相机、非倒影、`wantsDepth()` 为真时做（后处理链有未关闭的 pass 读 `depth`，或透明队列的程序采样 `pot_SceneDepth`）。顺序：普通不透明 → 带 sceneDepth 的 gfx 不透明 → 拷贝深度（DEPTH_COMPONENT24，必须 NEAREST 采样）→ 透明队列里带 sceneDepth 的非实例网格用纯深度程序补画进拷贝（对应原生的 DepthOnly 预渲染，不做 alpha 裁剪）→ 不带 sceneDepth 的 gfx 不透明 → 透明。
- 后处理链：stage 0 在内置后处理之前执行并关闭内置后处理；stage 1 在内置后处理之后执行，此时内置后处理先画到 SRGB8_ALPHA8 的中间目标（存线性值），链读写它，最后拷到画布。`scene` 输入是画面的 RGBA16F 拷贝；`depth` 没有拷贝时给白贴图。目标新建或所写 pass 被关闭时清成透明黑；history 目标两张交替，读当前、写另一张，画完翻转。pass 里 `pot_LightCount` 为 0、模型矩阵为单位阵。错误文字与 `PotGfx.Post` 相同。

触屏按钮（6.6）：

- 帧顺序：`runtime.tick` 在 loading 之后、clock 之前调 `input.beginFrame()` 读触点；每个游戏帧在 `ui.flush()` 之前调 `input.drawTouch(ui)`，按钮画在最上层。宿主的 `endFrame` 在 tick 之后，所以本帧抬起的手指带 ended=1 再出现一次，同帧轻点也算按下。
- 按钮按住的手指抬起那一帧仍算按住，下一帧才报抬起（与 Web 宿主的推迟抬起一致）。
- fps 套件的缺省布局照 V1（show 为 lock，只在游戏锁定鼠标时显示）：摇杆区左侧 45%、底座半径 58、推到底向前即疾跑；右下一个大的开火 `fire`（86，带 look），周围三个小圆：跳 `jump`（上）、换弹 `reload`（左上）、瞄准 `aim`（左下，切换式）。蹲没有屏幕按钮（V1 也没有）。游戏按名字增删，例如 saltline 加靠近中继才出现的交互 `interact` 与右上角方形的暂停（`key: 'escape'`）。

## 21. 内置效果下沉到 gfx

### 21.1 原因

Web 宿主为了与 Unity 一致，把雨丝（web/rain.ts）、粒子迸发（web/particles.ts）、URP 风格后处理（web/post.ts 的 bloom、Uber、LUT、FXAA）各写了一遍。它们走的是 `engine.render('weather' | 'post')`、`engine.burst()` 这类效果级接口，后果是每加一个平台或引擎（Unreal、Godot），这些效果都要再实现一遍；以后加大雾、闪电等效果，也要每个平台再写一遍。

这些效果只用到 gfx 已有的能力：运行时着色器、实例绘制、全屏后处理链、烘焙。所以应该放在运行时里，用 gfx 实现一次，所有平台共用。宿主只提供基础能力。

### 21.2 分层

- 基础能力（宿主必须实现）：实体与网格、材质、灯光与阴影、相机、射线与碰撞、音频、界面、文字贴图，以及 render 中与渲染管线绑定的部分（fog、sky、ambient、reflection、quality、湿润与积水的全局量、SSAO），还有 gfx 的程序、绑定、实例、烘焙、后处理链。
- 内置效果（运行时用 gfx 实现）：雨丝、粒子迸发、内置后处理（bloom、调色、暗角、色差、颗粒、FXAA）。
- 回退：gfx 不可用（`gfx.supported` 为假或宿主没有 `gfxInstances`）时，雨丝与粒子迸发不画，宿主不提供第二份实现（见 21.10）；内置后处理仍调用宿主的 `render('post')`，Unity 用 URP Volume 做调色与 bloom，这只是开关引擎自带的后处理，不是另写一份效果。新平台只要实现了 gfx，就不需要实现这些效果。

判断标准：只依赖“画一批三角形、读写屏幕贴图”的效果下沉；需要改动渲染管线本身（额外相机、深度法线预渲染、所有内置材质共享的全局量）的留在宿主。

保留在宿主的项与理由：

- fog：雾是所有内置材质与 gfx 程序共享的全局量（`pot_Fog`、`pot_FogParams`），由管线统一施加。宿主只提供参数，大雾天只是调参，不需要平台新写代码；体积光、雾墙这类额外效果以后用 gfx 实现。
- sky、ambient、reflection：天空同时决定环境光球谐和反射探针，与管线的光照绑定。
- 平面反射、阴影、quality（离屏、MSAA、renderScale）：需要额外相机或改动管线。
- SSAO：需要深度法线预渲染，Unity 由 URP 渲染特性提供。
- 湿润、积水、雨滴波纹：是内置材质读取的全局量。
- 文字贴图：依赖平台字体栅格化。
- Web 最后转 sRGB 写入画布：属于宿主的输出职责。

### 21.3 EffectsService

- 运行时内部服务 `effects`（`runtime/src/effects/`），安装在 Gfx 之后，注入 scene、gfx、clock、data。不对插件公开，也不加入 CORE_SERVICES。
- 资源（程序、实体、帧监听）建在 effects 自己的 ctx 里，属于运行时，不随调用方插件卸载。这与原来宿主状态的语义一致：插件调了 `scene.weather({ rain: 1 })` 后卸载，雨仍然在下。
- effects 构造时登记到 `scene.effects`，dispose 时清除。`scene.weather / burst / post` 在 `effects` 存在且 gfx 可用时委托给它；不可用时 weather 只发湿润参数，burst 什么都不做，post 交给宿主。
- 内置效果的实体名以 `pot:` 开头，`collider: false`，不进阴影，关闭视锥剔除。`scene.find` 等查询可以看到它们，游戏不应改动。

### 21.4 雨丝

- 一个 quad 实体（`pot:rain`），每滴是一个实例，实例属性 `aRnd`（vec4），用 mulberry32(1234) 依次取 4 个数。着色器原样移植 web/rain.ts 的顶点与片元逻辑：雨滴在以相机为中心的盒子里循环，按风和速度下落，朝向相机展开成细条，近处与盒子边缘淡出，逆光方向加太阳高光，颜色受雾色影响。
- uniform：`uRainColor`（rgb 转线性，a 不变）、`uBox`、`uSpeed`、`uWind`、`uLen`、`uWidth`、`uIntensity`。相机、时间、雾色、太阳都取内置 uniform。
- 绑定：blend premultiplied，transparent 队列，cull none，不写深度，不做视锥剔除，不投影。
- 状态语义同 Web 的 setWeather：rain、wetness、puddles 夹到 0..1。需要雨丝的条件是：给了 rain 时看 rain>0，没给时保持当前开关只改参数（旧宿主没给 rain 时只看是否建过，rain 归零后再调 weather 改别的字段会让雨丝按旧强度重新出现，这里不照搬）。drops 给了就用：0 或负数表示不画雨丝（地图自己画雨，例如 realistic 套件），其余夹到 100..60000；没给时首次为 8000，之后不变（旧宿主把 0 当 8000，这里按套件本意改正）。只在 drops 变化时重传实例。intensity 等于 rain。rainColor、wind、box、speed、length、width 局部覆盖。缺省值：color [0.7,0.75,0.8,0.35]，box [28,18,28]，speed 11，wind [1.2,0.4]，length 0.9，width 0.012。rain 为 0 或 drops 为 0 时实体隐藏。
- 不论 gfx 是否可用，发给宿主的都只有 `render('weather', { wetness, puddles, rain })`，宿主只设湿润、积水与波纹的全局量，不画雨丝。原来的 `strands` 字段（让 Unity 关掉自己的雨丝）随 Unity 雨丝一起删除（21.10）。

### 21.5 粒子迸发

- 模拟移到运行时（`effects/particles.ts`），照原 web/particles.ts：spark、glow、smoke 三个池，各 4000 上限，参数缺省、曲线、重力、smoke 阻尼 `pow(1 - 0.08, dt*30)`、spark 用 `engine.raycast`（mask -1，所有层）做的碰撞反弹都不变。在 effects 的 `update` 里推进，所以受时钟暂停影响。随机数用 Math.random（可替换，测试用）。`scene.burst` 直接把参数对象交给模拟，不再经过 JSON。
- 绘制：每种一个 quad 实体（`pot:particles:smoke` 等），首次迸发时按 smoke、spark、glow 的顺序建齐。每帧推进后把活着的粒子写成实例数据：`iPos`（位置 + 当前尺寸，尺寸已乘生命周期曲线）、`iVel`（速度）、`iColor`（颜色已乘曲线），没有粒子时实例数为 0。半轴在顶点着色器里算，算法同 gl.ts：默认取相机的右、上轴（来自 `pot_View`）；spark 有 `uStretch` 时沿速度去掉视线分量的方向拉长，长为 `size + |v|·stretch`。这样不依赖 CPU 端的相机矩阵，相机在 update 之后移动也不会滞后一帧。圆点在片元里按原圆点贴图的公式现算（`1 - 距中心距离` 再 smoothstep），不用贴图。雾：spark、glow 乘 `pot_FogFactor`（雾透过率），smoke 用 `pot_ApplyFog`。spark、glow 用 add 混合，smoke 用 alpha 混合，都不写深度、不剔除、不投影。
- 颜色照 HDR 规则转线性后除以最大分量（至少 1），alpha 保留。
- gfx 不可用时不画粒子。`Host.burst` 删除（21.10），宿主不再实现粒子。

### 21.6 内置后处理

- `scene.post` 的状态语义同 Web 的 setPost：第一次调用时 tonemap 设为 aces，enabled 缺省为真，JSON 局部覆盖，缺省值同 20.12。
- 用 gfx 后处理链实现（`effects/post.ts`，程序名 `pot:post:*`，全屏 pass 用 `#include <pot/post>`），pass 照 URP 14，共 19 个，下标固定：
  - 0 prefilter（13 抽头加软膝阈值）：scene → `__pot_bloom_d0`。
  - 1..10 金字塔：blurH（`d(i-1)` → `u(i)`）与 blurV（`u(i)` → `d(i)`）交替，i 为 1..5；目标 `__pot_bloom_d{i}`、`__pot_bloom_u{i}` 的 scale 为 1/2^(i+1)。
  - 11..15 upsample（B 样条双三次，按 scatter 混合）：i 从 4 到 0，低层输入在 i=4 时为 d5，其余为 u(i+1)，输出 u(i)。
  - 以上 16 个 pass 名为 `bloom`。
  - 16 uber（色差、bloom、暗角、曝光、LUT、颗粒）→ screen，名为 `final`。
  - 17 uber → `__pot_uber`（srgb），18 FXAA（按纹素偏移采样邻点）→ screen，两者名为 `fxaa`。
  - uber 输入为 `uSource: scene`、`uBloom: u0`、`uLut`；颗粒种子在着色器里由 `floor(pot_Time.x*60)` 取模得到，像素坐标为 `floor(vUv * pot_ScreenSize.xy)`；输出夹到 0..1。
- 调色 LUT：用 `gfx.bake` 把调色（白平衡、色调、通道、阴影中间调高光、对比度、饱和度、tonemap）烘焙成 1024×32 的 2D 条带（32 级立方展开，rgba16f），uber 按 URP 的 ApplyLut2D 在 LogC 空间采样。只有调色参数（`gradeParams` 的结果）变化时才重烘，重烘后两个 uber pass 改绑新 LUT，旧 LUT 释放。CPU 的 `gradeParams` 负责把配置换算成 uniform。
- 开关用链的 `enable(name)`：bloom 为 0 时关 `bloom` 组（uber 的 bloom 强度同时置 0）；antialias 为 0 时开 `final`、关 `fxaa`，否则反过来（SMAA 按 FXAA 处理）。只改参数时用 `setPass` 更新 uniform，不重发链。enabled 为假时撤掉内置链，再次开启时重建。
- 发给宿主的只有 `render('post', { enabled: 0, ao, aoRadius, aoDirect })`：关闭宿主内置调色，SSAO 仍由宿主负责。
- 与游戏的 `gfx.post` 组合（GfxService 统一发送）：
  - 游戏链 stage 0（缺省 `after: 'scene'`）时只发游戏链，内置链不生效，与原来“stage 0 关闭内置后处理”一致。
  - 游戏链为 `after: 'urp'` 时，把内置链和游戏链拼成一条 stage 0 链：内置链中输出 `screen` 的 pass 改写 `__pot_ldr`（rgba16f，保留名，游戏不能用），游戏链里的 `scene` 输入改读它。
  - 只有内置链时，按 stage 0 发送，输出 `screen`。
  - 游戏链的 pass 下标对外不变，发给宿主时加上内置链的 pass 数。
  - 宿主每次换链都会释放旧链的目标与绑定，所以 GfxService 每次重发都按各链记录的 uniform（`set` 的共享值、`setPass` 的逐 pass 值）重建绑定，发送后补发被关闭的 pass。内置链只用逐 pass 值，不用共享 uniform。
- Unity 在 gfx 可用时同样使用运行时链，URP Volume 不再参与（stage 0 本来就会关闭它）。SMAA 按 FXAA 处理。

### 21.7 各平台改动

- Web：删除 web/rain.ts、web/particles.ts 及其在 gl.ts、render.ts 中的引用；web/post.ts 只保留离屏、MSAA 解析、深度拷贝、gfx 链的执行与最后转 sRGB（有链时不论 stage 都在解析后的场景目标上执行）。参数换算（白平衡、阴影高光、bloom）移到 `runtime/src/effects/post.ts`；CPU 版调色与 LUT 烘焙（gradeColor、bakeLut、色调映射）删除，改由 GPU 烘焙。`burst` 不再实现，`render('weather')` 只处理湿润与积水，`render('post')` 只保存 SSAO 参数。
- Unity：雨丝（PotRender.Weather 的 rainGo、BuildRainMesh、PotRain.shader）与粒子（PotRender.Burst、ParticleSystem 池、圆点贴图）删除，见 21.10；后处理保留 URP Volume 作回退。
- 新平台：只需实现 21.2 的基础能力。

### 21.8 测试

- mock 宿主：效果走 gfx 时断言程序、绑定 flags、实例数与 uniform，宿主收到的 weather 只有 `wetness`、`puddles`、`rain`，post 为 `enabled: 0`；去掉 `gfxInstances` 时断言 weather 仍只发湿润参数、burst 不报错也不画、post 回退到宿主。
- 粒子模拟：数量上限、寿命回收、重力、阻尼、碰撞反弹（mock raycast）、暂停时不推进。
- 后处理：pass 列表、bloom 开关、LUT 重烘条件、与 `after: 'urp'` 游戏链组合后的下标偏移与 `scene` 改写、stage 0 游戏链独占。
- Web 宿主相关测试随删改同步。

### 21.9 实施顺序

每步一次提交：

1. 本节规格。
2. 雨丝：effects 服务、`scene.weather` 委托、Unity `strands`、测试。
3. 删除 Web 雨丝。
4. 粒子：运行时模拟与绘制、回退、`Host.burst` 可选、测试。
5. 删除 Web 粒子。
6. 内置后处理：运行时链、LUT 烘焙、与游戏链组合、测试。
7. 精简 Web 后处理。
8. Skill 文档同步。
9. 删除 Unity 雨丝回退（21.10）。
10. 删除 Unity 粒子回退与 `Host.burst`（21.10）。

### 21.10 删除 Unity 雨丝与粒子回退

21.2 原本让 Unity 保留旧的雨丝与粒子，在 gfx 不可用（pot_gfx 原生插件加载失败）时回退。实际价值很小，代价却是 Unity 里留着第二份实现：

- realistic、harbor 等套件的画面本来就依赖 gfx。gfx 不可用时整个画面已经缺了一大块，只保住雨丝和火花没有意义。
- 留着它，改雨丝或粒子参数时 TS 与 C# 要两边同步，正是 21.1 想避免的情况。

所以删除：

- 雨丝：PotRender 的 rainGo、rainMat、rainMesh、BuildRainMesh，WeatherCfg 的 rainColor、wind、box、speed、length、width、drops、strands，以及 PotRain.shader。`Weather` 只设 `_PotWetness`、`_PotPuddles`、`_PotRain` 三个全局量（`_PotRain` 是 PotLit 的雨滴波纹强度，属于内置材质，保留）。
- 粒子：PotRender 的 BurstCfg、Burst、Particles、DotTexture 与粒子池，`Host.burst` 及 unity.ts 的绑定。`scene.burst` 在 gfx 不可用时什么都不做。
- 后处理不删：gfx 不可用时仍由 `render('post')` 开关 URP Volume。它只是配置引擎自带的后处理，没有自己写的着色器，维护成本低，至少还能有色调映射。

gfx 不可用时游戏仍能运行，只是没有雨丝和粒子；`gfx.supported` 为假时 Runner 已有告警（加载 pot_gfx 失败的日志），不另加提示。

## 22. Unity gfx 宿主的性能

### 22.1 问题

Runner（IL2CPP、D3D11、多线程渲染）跑 saltline，在仓库里只有 27~28 帧（960×540，q2）。Profiler 中 PotGfx 的每个 pass 约 8ms，主相机和平面反射相机各有一套 Opaque、Transparent pass。

原因是 GfxPass 每画一个 draw，都要取网格的顶点、索引缓冲指针和每张贴图的指针，实例绘制还要取实例缓冲的指针（`GetNativeVertexBufferPtr`、`GetNativeIndexBufferPtr`、`GetNativeTexturePtr`、`GetNativeBufferPtr`）。多线程渲染下，这几个调用每次都要等渲染线程同步：实测约 9µs，渲染线程忙时更久，而读普通 Mesh 属性只要约 0.3µs。两台相机每帧合计要调用上千次。

### 22.2 做法

- 在一次渲染内缓存原生指针。PotRenderDriver 订阅 `RenderPipelineManager.beginContextRendering` / `endContextRendering`，在开始时打开缓存、清空，结束时关闭缓存、清空。这段时间包住一次渲染的所有相机，中间不运行游戏脚本，资源不会被替换。
- 普通贴图、网格、GraphicsBuffer 在一次渲染内复用指针。RenderTexture 可能在打包或后处理里重建，所以只在一次 `Pack` / `RunPost` 内缓存。取到的指针为 0 时不缓存。烘焙等渲染之外的路径不开缓存，每次照旧去取。
- GfxPass、PostPass 设置 `profilingSampler`，在 Profiler 里分别显示为 `PotGfx.Opaque`、`PotGfx.Transparent`、`PotGfx.Planar.Opaque`、`PotGfx.Planar.Transparent`、`PotGfx.Post`，不再显示为 `Unnamed_ScriptableRenderPass`。这一项只在 Unity 6 以前生效，Unity 6 用 AddUnsafePass 时给的名字。
- `PotGfx.FrameStats()` 返回上一次渲染的统计“draw 数,实际取指针次数,缓存命中次数”，测量时可以通过 Dev Server 的 eval 读取。

### 22.3 实测

条件：Runner，saltline 仓库内机位 [-2,0,19.5]、yaw 90，960×540，q2，暂停菜单，窗口激活（失焦时 Runner 会被限速到约 4 帧，不能用来测量）。

- 帧率：27~28 升到 42.7（三次测量分别为 42.6、42.7、42.7）。
- FrameStats：113 个 draw，实际取指针 294 次，缓存命中 842 次。
- 画面：反射、阴影、后处理、实例化物体与优化前一致。右墙红蓝跳变均值为 7.07，与修复摩尔纹后的 7.40 持平。日志无异常。

其他实验，作为后续参考：

- 平面反射：分辨率降到 0.1 时只有 27.7 帧，说明瓶颈不在像素。隔 2 帧渲染一次是 31.9 帧，隔 3 帧是 33.7 帧，完全不渲染是 38.6 帧（以上都是加缓存前的数据）。PotRender 的 UpdatePlanar 每帧会在 LateUpdate 里重设反射相机的 far 与 cullingMask，所以在外部改这两项不会生效。
- JS 侧：PotRuntime.Update 每帧约 10.7ms，其中界面树重建约 8ms（暂停菜单时测得）。原因与修复见 22.5。

### 22.4 realistic 的色差与摩尔纹

- 镜头色差（`uCA`）原来直接按通道错位全分辨率画面。屏幕边缘的偏移约半像素，瓦楞板这类 2~3 像素周期的细纹，R、B 通道恰好反相，就成了红蓝摩尔纹。现在改为只错位 1/4 分辨率模糊图（bloom 降采样 `d1`）的低频部分（提交 15ec51a）。
- 受伤时的整幅通道错位（`uDamage`）原来也作用在全分辨率画面上。玩家带伤时（受伤余量在暂停菜单下不会消退），偏移不到一个像素，瓦楞墙同样出现红蓝条纹。现在改为 `uDamage` 从 0.25 到 0.6 逐步恢复全分辨率撕裂，其余部分并入镜头色差，只错位低频（提交 54ad162）。右墙相邻像素 R-B 跳变均值：`uDamage` 为 0.11 时从 20.9 降到 6.8，为 0.3 时从 25.3 降到 8.0（无伤为 7.0）；0.5 以上保留撕裂（22.9 / 19.1），红边与降饱和不变。
- 只改 `.frag` 时 Dev Server 的热重载停在 preload，不会重建后处理链，要 `pot reload game` 才会用上新着色器。

### 22.5 cordis 追踪代理的开销

插件拿到的 `ctx.world` 是 cordis 4 的追踪代理（createTraceable）。每次经代理访问方法或 getter 都会 createShadow（`ctx.extend` 再套一层 Proxy），方法内的 `this` 也是代理，实测每次约 10~15µs。`World.query` 对每个实体调用 `this.matches`、`this.chain`、`this._pendingSet`，saltline 有 582 个实体，一次 query 要 6.6ms；HUD 罗盘每帧调用 `w.query('enemy')`，所以 UI 每帧约 8.7ms。

做法：World 中不看调用方 ctx 的纯读成员（`data`、`dt`、`tick`、`time`、`vars`、`flow`、`overlayActive`，以及 `get`、`chain`、`matches`、`query`、`count`），内部用 `Symbol.for('cordis.original')` 取原对象再访问。`state`、`clock` 在 runtime.init 时于根上只安装一次，构造时缓存原对象；`data` 仍然每次重新 `get`，因为 `state.restore`、`importJSON` 会整个替换数据。`on`、`mount` 等依赖 `this.ctx` 是调用方 ctx（随调用单元回收）的方法仍走代理。另外，把 Service 存进字段后再经代理读取，会被再包一层追踪代理，存字段时要先取原对象。

实测（Runner，22.3 的同一机位，暂停菜单）：query 从 6.6ms 降到 0.067ms，UI 从 8.7ms 降到 2.05ms，JS tick 从 11.4ms 降到 3.9ms，帧率从 39.7 升到 60（`targetFrameRate` 上限）。战斗中 tick 5.4ms、54 帧。提交 5dbf874。

定位方法：Runner 加 `-potJsDebug=9229`（或环境变量 `POT_JS_DEBUG=9229`）启动，Puerts 的 ScriptEnv 会在该端口打开 V8 inspector（提交 5208bdb）。用 Chrome DevTools 连接，或用 `ws` 写一个 CDP 客户端，依次发送 `Profiler.enable`、`Profiler.setSamplingInterval`、`Profiler.start`、`Profiler.stop`，得到 `.cpuprofile`，按自身时间和调用者汇总。Runner 里 `realtimeSinceStartupAsDouble` 读不到，JS 插桩计时用 `CS.System.Diagnostics.Stopwatch.GetTimestamp()`。（现在直接用 `host.now()`，即 `PotNative.Now()`，见 22.6。）

### 22.6 性能排查工具：pot perf 与 pot profile

22.3 和 22.5 的测量都靠临时脚本，现在固化为 Dev Server 的两条命令，CLI 与 MCP 同名（`pot_perf`、`pot_profile`），用法写进 Skill 的 `unity-side.md`“性能排查”。

`pot perf [秒=3]`（JS 侧命令，由 devtools agent 处理）：

- 运行时的 `Runtime.probe?: (tickMs, uiMs) => void` 是测量探针。设置后 `tick` 用 `hostNow(host)` 计时（优先 `host.now`，其次 `performance.now`，最后 `Date.now`），UI 提交（`drawTouch` 和 `flush`）单独计时，每帧结束时回调。不设置时没有额外开销。
- agent 设置探针，按宿主帧采样到墙钟时间满（200ms~60s），再卸下探针。同一时间只允许一次，第二次直接报错。暂停只停游戏时钟，宿主帧照常跑，所以暂停菜单下也能测。
- 结果：`frameMs`、`tickMs`、`uiMs` 各给 avg、p50、p95、max；另有 `fps`、`otherMs`（帧间隔均值减 tick 均值，即 C#、渲染提交和等待）、`jsShare`。
- 宿主快照来自新增的 `Host.perfStats?(): string`，Unity 侧是 `PotHost.PerfStats()`，字段有 focused、runInBackground、targetFrameRate、vSync、width、height、quality、gpu、api、multithreaded、gfx（`PotGfx.FrameStats()`：draw 数、取原生指针次数、缓存命中次数）、jsDebugPort。
- 提示规则：窗口未激活且帧率低于上限一半时，数据作废；开了 vSync 时说明受刷新率限制；帧率到上限的 95% 时提醒比较 `tickMs`；JS 占比 50% 以上建议 `pot profile`，否则指向 Unity Profiler；p95 超过均值两倍且大于 20ms 时提示抖动。Runner 开了 runInBackground，失焦本身不一定降速，只看焦点会误报，所以要结合帧率判断。

`pot profile [秒=3] [--focus 子串] [--top 25] [--out 文件] [--inspect 端口] [--host IP] [--json]`（`js/devserver/profile.js`，在 CLI 或 MCP 进程内直接连 inspector，不经过 Runner 的命令通道）：

- 连接目标：Runner 在 hello 中上报 `jsDebugPort`（`PotRuntime.JsDebugPort`，没开时为 -1），Dev Server 记录 Runner 连接的对端地址，`pot status` 的 `runner` 里有 `jsDebugPort` 和 `address`。缺省连 `ws://<address>:<jsDebugPort>`，可用 `--inspect`、`--host` 覆盖。inspector 端口不用 `--port`，因为全局 `--port` 是 Dev Server 端口。
- 采样：CDP 的 `Profiler.enable`、`setSamplingInterval`（100µs）、`start`，开始后并行发一次 `perf`（时长少 100ms），到时 `stop`、`disable`，`.cpuprofile` 存到 `--out`（缺省 `profile.cpuprofile`），可拖进 Chrome DevTools 看火焰图。
- 汇总：每个节点记为 `函数名 文件:行`，`core.cjs` 的行号按 esbuild 的分段注释（`// runtime/src/xxx.ts`）二分查找，标出源文件。表有自身耗时、包含耗时（同一函数递归只计一次）、库内耗时（cordis、vendor、Puerts 胶水和无 url 的原生帧，归到最近的非库调用方）；`--focus` 再给出匹配函数的直接调用方和三层调用链。同期 perf 成功时每行加按帧数折算的 `ms/帧`。`(program)` 和 `(idle)` 记为 JS 之外的时间。
- Runner 没开 inspector 时报错，并提示加 `-potJsDebug=9229` 重启（端口只在创建 ScriptEnv 时生效）；连不上时提示检查是否有别的调试器占着连接。

实测（Win64 Runner，saltline 暂停在 22.3 的机位）：`pot perf 3` 约 60 帧，JS tick 均值约 3.8ms（占帧时间约 22%），UI 提交约 0.06ms，gfx 113 个 draw；`pot profile 3` 中 JS 执行约占采样时间的 25%，cordis 代理的匿名函数自身约 1.4ms/帧，分散在多个调用方。不带 `-potJsDebug` 启动时 profile 给出上述报错，perf 的宿主行显示 inspector 未开。测试见 `js/test/hmr.test.js`（agent perf）和 `js/test/profile.test.js`（汇总）。

## 23. 多场景、关卡与房间：状态自带内容与子状态

### 23.1 现状与问题

16.2 的流程是扁平状态机 `{ start, states: { 名字: { on, pause, enter } } }`，整个游戏只有一个 `scene` 和一个 `ui`。能做到的：用 `w.goto(状态, 参数)` 带参数进入状态，scene 按 `s.state`、`s.params` 求值（参数化关卡）；暂停状态做暂停菜单、结算。

做不到或很别扭的：

- 一个游戏只有一个 scene 和一个 ui，不同关卡、大厅、对局的内容全写在同一个函数里，靠 `if (s.state === ...)`、`w.flow.state` 分支（hello-tsx 的 ui 就是一串 if）。
- controls 全局一份。第三关换成坦克式操控、大厅里不响应移动，只能在积木里判断状态。
- 流程只有一层。saltline 的 intro、playing、dead、complete 放不进 flow，只好写进 `vars.sl.phase` 自己管（19 章，现已迁成 play 的子状态，见 23.12）；“每关都有开场、进行、结算”这种重复结构没法复用。
- 没有按状态作用域的变量。本关计时、本关失误数要在 enter 里手动清零，忘了就带到下一关。
- `w.spawn` 的实体只在进入新状态时全部清掉，没法表达“对局里生成的东西在对局内的阶段切换时保留”。

常见的游戏组织形式：

- 闯关：标题、第 1 关、第 2 关……每关场景不同，界面、操控也可能不同；每关内部又有开场、进行、结算。
- 房间对战（CS 式）：标题、大厅（选地图、房间设置），开始后带着地图名和设置进入对局；对局内有热身、进行、记分板，结束回到房间。
- 大地图加子场景（JRPG 的大地图与战斗、城镇）：进入子场景再回来，大地图要恢复原样。
- 纯界面游戏（问答、卡牌）：多个界面页面，没有或只有很少的世界内容。

### 23.2 成熟引擎的做法

| 概念 | UE | Unity | Godot | 其他 | pot 对应 |
|---|---|---|---|---|---|
| 关卡、地图 | Level/Map，`OpenLevel` | Scene，`SceneManager.LoadScene` | `change_scene_to_packed` | Phaser 的 Scene | 带 `scene` 的流程状态 |
| 每张图的规则、操控、HUD | 每张图配 GameMode（Pawn、PlayerController、HUD）；Enhanced Input 的 Mapping Context | 场景里的管理对象；Input System 的 Action Map 切换 | 场景根节点脚本、CanvasLayer | | 状态上的 `controls`、`ui`、`enter`、`exit` |
| 跨关保留的数据 | GameInstance | `DontDestroyOnLoad`、常驻 Bootstrap 场景 | Autoload 单例 | | 游戏级 `vars`、游戏级 scene（常驻层） |
| 关卡内的阶段 | GameMode 的 MatchState（WaitingToStart、InProgress、WaitingPostMatch）、StateTree | 自写状态机 | 自写状态机 | Bevy 的 SubStates、XState 的层级状态 | 子状态 `states` |
| 叠加加载 | Level Streaming（常驻关卡加子关卡） | Additive 加载 | 实例化 PackedScene 加为子节点 | Phaser 多场景并行 | 游戏级 scene 加各层状态的 scene 同时挂着 |
| 随状态清理的实体 | 换图时 Actor 随关卡销毁 | 换场景时对象销毁 | 换场景时节点释放 | Bevy 的 StateScoped 实体 | 状态挂载随状态删除；`w.spawn` 的实体归属最近的场景（23.6） |
| 进入、离开回调 | BeginPlay、EndPlay | `sceneLoaded`、OnDestroy | `_ready`、`_exit_tree` | Bevy 的 OnEnter、OnExit | `enter`、`exit` |
| 过渡 | Seamless Travel 的过渡地图 | 加载画面场景 | | | 暂不做（23.13） |

取舍：

- 不引入“场景资源”这一层。pot 的 scene 本来就是函数加数据，“一张地图”就是一个带 scene 的状态加参数，地图数据放在 data 里。
- 用层级状态机（statechart）同时表达“关卡”和“关卡内阶段”，不另造 GameMode、MatchState 两套概念。状态上挂 scene、ui、controls、vars，相当于 UE 每张图配一个 GameMode。
- 游戏级的 scene、ui、vars 是常驻层（GameInstance、Autoload、Bootstrap 场景），状态的内容叠在上面（Additive、Level Streaming）。

### 23.3 写法

状态可以自带内容，也可以嵌套子状态：

```tsx
defineGame({
  vars: { total: 0 },                 // 游戏级：跨关保留
  scene: () => <stage background="#202530" />,   // 常驻层，可以不写
  ui: (w) => <text at="top-right">总分 {w.vars.total}</text>,
  flow: {
    start: 'title',
    states: {
      title: { ui: (w) => <Title />, on: { start: 'level1' } },
      level1: {
        scene: (s) => <Meadow />,     // 本关场景
        ui: (w) => <Hud />,           // 本关界面
        controls: { actions: { dash: 'leftshift' } },
        vars: { lvlTime: 0 },         // 进入 level1 时重置
        on: { retry: 'level1' },
        start: 'intro',               // 缺省为第一个非暂停子状态
        states: {
          intro: { controls: { axes: { move: '' } }, ui: (w) => <Banner />, on: { go: 'play' } },
          play: { on: { goal: 'clear' } },
          clear: { pause: true, ui: (w) => <Clear />, on: { next: 'level2' } },
        },
      },
      level2: { /* ... */ },
    },
  },
})
```

状态定义的字段：

- `on`、`pause`、`enter`：同 16.2。
- `scene(s)`：本状态的场景，与游戏级 scene 同时挂着。挂载 id 为 `单元名/状态路径`（如 `game/level1`），覆盖层（16.7）也按这个 id 写。
- `ui(w, ui)`：本状态的界面，与游戏级 ui 同时画。
- `controls`：本状态的键位，叠在游戏的 controls 之上。
- `vars`：本状态的变量及初值。进入本状态时重置为初值。
- `exit(w)`：离开前调用（实体还在）。
- `states`、`start`：子状态与初始子状态。

暂停状态（`pause: true`）可以有 `on`、`ui`、`controls`，不能有 `states`、`scene`、`vars`；它的 `enter`、`exit` 不调用（同 16.2）。暂停状态可以写在别的状态的 `states` 里。

### 23.4 状态路径与名字解析

- 状态的身份是从顶层开始的点号路径：顶层的 `title`，子状态 `level1.play`。`w.flow.state`、`base`、pot test 的 `expect.flow`、`pot check` 逐个访问的都是路径。
- 名字按作用域解析：不带点的名字，先找出发状态的子状态，再找它父状态的子状态（兄弟），依次往上直到顶层。带点的名字是从顶层开始的完整路径。
- `on` 里的目标从声明它的状态出发解析；`w.goto` 从当前状态（含暂停状态）出发解析。所以每关都可以有同名的 `intro`、`play`、`clear`，`on: { goal: 'clear' }` 找到的是本关的 clear；用函数生成每关的子状态（关卡模板）即可复用。
- 进入一个有子状态的状态时，按 `start` 一路下降到叶子状态。当前非暂停状态（base）总是叶子。
- 事件冒泡：非暂停状态时从叶子往上找第一个声明了这个事件的状态；暂停状态时只看暂停状态自己的 `on`（暂停菜单不会触发底下状态的事件，同 16.2）。
- 保留目标 `'^'`（回到底下的状态）：只能写在暂停状态的 `on` 里（`on: { resume: '^' }`），或在暂停状态激活时 `w.goto('^')`。效果是回到 base，属于恢复（23.5 第 1 条）：不重建、不调 `enter`，事件载荷忽略，`w.goto('^', 参数)` 报错。回到的是 base，不是上一个暂停状态。有了它，暂停菜单可以放在顶层：任意关卡、任意子状态里 `on: { pause: 'paused' }` 往外解析到顶层的 paused，`resume: '^'` 回到原处。非暂停状态激活时调 `w.goto('^')` 报错“只有暂停状态激活时才能回到底下的状态”。
- `checkFlow` 递归校验：状态名是标识符；`on` 的目标能解析到（`'^'` 只允许出现在暂停状态里）；`start` 是自己的非暂停子状态；顶层 `start` 不能是暂停状态；暂停状态没有 `states`、`scene`、`vars`；`scene`、`ui`、`enter`、`exit` 是函数。

### 23.5 切换

请求切到状态 T（`w.goto` 或事件）时：

1. T 是暂停状态：只改 `state` 与 `params`，不重建，同 16.2。当前在暂停状态时，只有目标为 `'^'` 才是恢复（见 24.3 收敛后的规则；写具体状态名一律视为重新进入）。
2. 否则按 `start` 从 T 下降到叶子 L，得到新链（从顶层到 L 的路径）。旧链是旧 base 的链（暂停状态不算）。
3. 保留层数 k = min(新旧链的公共前缀长度, T 在新链里的下标)。也就是说 T 本身与它下面的状态一定重新进入（`goto('level1')` 是重开本关，play 里 `retry: 'play'` 是重开 play），T 的祖先如果本来就在链上则保留。冷启动校正（状态已不在 flow 里时的强制切换）k 为 0。
4. 离开的状态是旧链第 k 层起的部分，进入的状态是新链第 k 层起的部分。按顺序：
   - 离开的状态自下而上调 `exit`。
   - 清理（23.6）。
   - 写入 `data.flow`：`state`、`base` 为 L，`params`、`baseParams` 为 L 自己的参数；有祖先时另写 `up: { 祖先路径: 参数 }`。T 的参数是请求带的参数，保留的祖先沿用原来的参数，其余进入的状态为 `{}`。扁平流程不写 `up`，数据与 hash 不变。
   - 重新合成 controls（23.7）。
   - 进入的状态自上而下把 `vars` 重置为初值。
   - 重建场景：游戏级 scene 与新链上所有带 scene 的状态重新求值并对比（保留的状态只是对比，通常没有改动）。
   - 进入的状态自上而下调 `enter`。
5. 启动时进入初始状态（下降到叶子）不调 `enter`、不重置 vars（初值本来就是），同 16.2。

### 23.6 清理与 spawn 的归属

- k 为 0（换了顶层状态，含所有扁平流程的切换）：同 16.2，游戏级挂载只保留标了 keep 的记录，`w.spawn` 的实体全部删除，接触表清空。
- k 大于 0（只换了子状态）：游戏级挂载不清理，只按新的参数重新对比；接触表只去掉涉及已删除实体的条目。
- 状态挂载：离开且不再进入的状态，整个挂载删除（实体、记录、规则、stage）；重新进入的状态只保留 keep 记录，随后重新求值对比。
- `w.spawn` 的实体记下归属 `scope`：生成时状态链上最深的、带 scene 的状态。切换时归属不在保留链（新链前 k 层）上的删除；没有归属的（当时链上没有带 scene 的状态）只在 k 为 0 时删除。效果是“生成的东西属于最近的场景”：对局（带 scene）里生成的 bot 在热身切到进行时保留，离开对局时删除。扁平流程或没有状态 scene 时不写 `scope`，数据不变。
- stage：优先取当前链上最深的、给了 stage 的状态挂载，没有时同原来，取最后一个给了 stage 的挂载。

### 23.7 controls 分层

- 生效的键位 = 缺省映射、kits、游戏的 controls（这三层同 17.2，合成后由 `setControls` 交给 World），再依次叠上当前链上各状态的 controls，暂停状态激活时最后叠上它的。轴、动作按名字覆盖，触屏布局用 `mergeTouch`（按钮按名字覆盖，写 null 删掉）。
- 轴映射为空串表示屏蔽：`controls: { axes: { move: '' } }` 时本步 move 轴恒为零；动作映射为空数组表示屏蔽。屏蔽对 pot test、录像注入的指令同样生效（录下的指令本来就是零），这样“开场横幅期间不能动”可以测。
- 屏蔽的动作，其触屏按钮在合成时一并去掉（不用在状态里再写 `buttons: { fwd: null }`），离开该状态后按钮恢复；`pot check` 因此也不会报“触屏按钮没有可用的键”。
- World 在设置 controls、设置 flow、状态变化后重新合成，只在动作或触屏布局变化时调 `ctx.input.touchControls`。`w.controls` 是合成结果，`controlsBase` 是游戏设的那层（defineGame 撤销时按它判断是不是自己设的）。

### 23.8 ui 叠加

每帧依次画：游戏级 ui、当前链上各状态的 ui（自上而下）、暂停状态的 ui。各层包在以状态路径为 key 的片段里，焦点、滚动位置按层分开记，某层出错只跳过这一层。没有任何状态写 ui 时直接画游戏级 ui，key 路径与原来相同。

### 23.9 vars 作用域

- 状态的 vars 在 defineGame 时并入初值（`mergeVars`），所以 `pot types` 生成的 `GameVars` 里有它们，积木里照常 `w.vars.lvlTime` 读写。
- 进入该状态时重置为初值，离开时不删（结算界面、下一关开场还能读到上一关的数）。
- 与游戏级、套件的变量同名报错（重置的归属不清）；不同状态声明同名变量允许（每关模板都有 `lvlTime`），各自进入时按自己的初值重置，defineGame 时并入的初值取先声明的。
- 状态回调里的 `w.vars` 类型是 `V & Record<string, any>`：游戏级变量有类型，状态变量放行。

### 23.10 w.flow 与 scene 的参数

- `w.flow` 增加 `path`：当前链（从顶层到 base），暂停状态激活时末尾再加上它，例如 `['level1', 'level1.play', 'level1.clear']`。判断“是否在第 1 关”写 `w.flow.path.includes('level1')`。
- `w.flow.params`：非暂停状态时为链上各层参数从上到下合并的结果（`goto('match', { map })` 之后在 `match.live` 里也读得到 `map`）；暂停状态时为它自己的参数，同 16.2。
- 游戏级 scene 的 `s.params` 为整条链合并的参数；状态的 scene 的 `s.params` 为从顶层合并到该状态的参数。`s.state` 都是叶子路径。
- `flowStates` 返回所有状态的路径（含子状态与暂停状态），`pot check` 逐个求值；不带参数也要能求值（参数给缺省值）。

### 23.11 兼容性

扁平流程的行为、数据、hash 不变：每次切换的 k 都是 0，不写 `up`、`scope`。`w.flow` 多了 `path` 字段，按 deepEqual 比较 `w.flow` 的测试要补上。

### 23.12 示例游戏

- `games/levels-tsx`（闯关）：标题，三关，结束。每关用同一个关卡模板生成子状态 intro（横幅，屏蔽移动）、play、clear（结算，暂停状态）、paused（暂停菜单，暂停状态，`resume: '^'`）。草地关用 topdown 移动；迷宫关有危险地砖，踩到回起点、失误加一；第三关换成坦克式操控（左右转向、前后移动，带自己的触屏按钮）。关卡变量（本关用时、失误）进入时重置，游戏级变量（总用时、总失误）跨关累计，结束界面显示汇总。过关条件都是走到终点。
- `games/lobby-tsx`（房间对战）：标题，大厅（父状态带顶栏；子状态 maps 选地图、room 调 bot 数后开始），对局 `match` 以参数接收地图名和 bot 数，地图来自 `data/maps.json`；对局内 warmup（倒计时，不能动）、live（先到旗子的赢）、over（记分板，暂停状态，回房间或再来一局）。暂停 paused 放在顶层：`match.live` 的 `pause: 'paused'` 往外解析到它，`resume: '^'` 回到 live，`leave: 'lobby.room'` 回房间。选过的地图、bot 数存在游戏级 vars（GameInstance）里，回到房间时还在。
- saltline 的阶段迁成 `play` 的子状态（原为 `vars.sl.phase`，19 章第 6 步）：

  ```ts
  flow: { start: 'title', states: {
    title: { on: { slStart: 'play' } },
    play: { start: 'intro', on: { slPause: 'paused', slRetry: 'play', slRestart: 'play', slTitle: 'title' },
            states: { intro: {}, playing: {}, dead: {}, complete: {} } },
    paused: { pause: true, on: { slResume: '^', slRestart: 'play', slTitle: 'title' } },
  } }
  ```

  - 子状态都不带 scene：游戏级 scene 在子状态之间切换时只按参数对比，玩家、敌人、弹道都不动，导演的 `init` 也不重跑，与原来改 `sl.phase` 的效果相同。dead、complete 仍然不是暂停状态（敌人照常移动、弹道飞完）。
  - 导演切阶段改为 `w.goto('play.playing')` 等，同时把 `sl.t` 清零。`goto` 在步末应用，原来改完 `sl.phase` 也是本步直接 return，所以下一步看到的阶段与原来一致。导演的 `init` 只在进入 `play`（自动下降到 `play.intro`）或 `title` 时跑，判断用 `w.flow.path[0]`，重试读 `w.flow.params.mode`（链上合并的参数）。
  - `phaseOf(w)`：flow 状态为 title、paused 时就是它；否则取 base 的第二段（`play.dead` → dead），没有 flow 时为 playing。hud、menu、audio、玩家积木照旧用它，不用改。
  - 继续游戏必须用 `'^'`：base 是 `play.playing` 这类叶子，写 `slResume: 'play'` 会被当成重新进入 play。`slRestart` 从暂停发出时目标是 `play`，与 base 不同，所以带不带载荷都是重新进入（原来必须带载荷）。
  - 存档、热重载里旧的 flow 状态 `play` 不再是叶子，按冷启动校正回到标题并打一条警告；`sl` 里多出的 `phase` 字段无害。pot test 的 `expect.flow` 与 hash 随之变化，vars 不变。

### 23.13 暂不做

- 按状态的加载与过场（UE 的过渡地图、加载画面场景）：现在切换是同步的，大场景的预热只在启动加载期做（17.13）。以后可以给状态加 `load`，切换时先进入过渡状态。
- 挂起父场景（JRPG 从大地图进战斗，回来时大地图原样）：现在离开即删除。暂时的做法是在 `exit` 里把需要的位置、状态存进游戏级 vars，回来时在 scene 或 `enter` 里恢复。

## 24. 高层 DSL 人体工学与语义收敛

围绕 005 编写体验复盘，在不破坏确定性录像回放、热重载保留状态与无头测试的前提下，收敛隐式分支并消除高频样板。按四个独立阶段落地：

### 24.1 第一批：零破坏增强（只读数据缓存、键名校验、积木类型推导）

1. **`DataService.load` 默认缓存冻结对象**：
   - `data.load<T>(path, options?: { mutable?: boolean }): T` 先调用 `_track(path)` 记录当前调用单元的读取依赖（确保热重载仍能精确找出所有读者），再默认返回缓存并经递归 `Object.freeze` 冻结的对象；`ui(w, ui)` 每帧直接调用 `ui.data.load('maps.json')` 只需一次哈希查找，无需在业务模块顶层手写缓存变量。
   - 需要原地修改返回对象时传 `{ mutable: true }`，每次返回深拷贝副本。
   - 新增 `data.invalidate(path?)`：清除指定路径（规范化后含套件双键）或全部 JSON 缓存；`devtools` 在处理数据文件变更热重载前先调用 `rt.data.invalidate(p)`，且缓存项记录源文本引用，底层文件内容变化时即使未走 `invalidate` 也会自动重新解析。
2. **`controls` 物理键名与轴名静态校验**：
   - 在 `defineKit`、`defineGame`、`checkFlow`、`w.setControls` 中静态校验 `controls.axes`（允许 `''`、`'move'`、`'look'`）、`controls.actions`（允许单键或键数组，空数组 `[]` 为屏蔽）以及 `controls.touch.buttons` 的直写 `key`。
   - 键名必须在 Unity `KeyCode` 与 Web 宿主双端共同支持的标准键名集合内（大小写不敏感）；对常见误写给出直接修正提示（如 `'left'`/`'arrowleft'` 提示 `'leftarrow'`，`'enter'` 提示 `'return'`，`'esc'` 提示 `'escape'`，`'shift'`/`'ctrl'` 提示区分左右修饰键）。
3. **`defineBlock` 零泛型推导与 `GameBlockData` 生成**：
   - `BlockDef<P, S>` 的钩子参数 `me` 使用 `NoInfer<P & S>` 阻断反向推导，内联书写 `props` 与 `state` 对象字面量即可精确推出 `me` 类型，无需额外提取 `PROPS` 常量再传泛型参数。
   - `generateTypes` 在 `.pot/types.d.ts` 中除 `GameBlockProps`、`GameVars` 外，一并生成 `GameBlockData`（合并游戏自写积木的 `props` 与 `state` 类型），使 `e.b.<积木>` 直接具备完整字段类型；Dev Server 在收到本机目录游戏热重载成功事件且存在 `.pot/types.d.ts` 时，后台自动刷新类型文件。

### 24.2 第二批：流程与输入瘦身（`controls.emit`、`controls.mute`、相对计时与 `after`）

1. **`controls.emit` 动作边沿直转事件**：
   - `Controls` 新增 `emit?: Record<string, string | null>`：键为动作名，值为自定义事件名（`''` 或 `null` 取消上层继承的映射）。
   - 在固定步第 1 阶段完成 `_down` 采样（含回放注入）与录像记录之后，对 `_controls.emit` 中满足 `_down[action] && !_prevDown[action]` 的项，直接向本步事件队列推入无载荷自定义事件。
   - 因为采样阶段在暂停状态（`pause: true`）下照常运行，正常游玩态与暂停态共用同一套 `controls.emit` 即可完成按键暂停与恢复（例如游戏级 `emit: { pause: 'pause' }`，暂停状态 `controls: { emit: { pause: 'resume' } }`），省去 `1/60` 秒轮询规则、专用按键积木与 `ui.input` 物理键监听；派生事件不重复写入录像 `events`，回放由 `down` 边沿确定性重现。
2. **`controls.mute` 语义化输入屏蔽**：
   - `Controls` 新增 `mute?: boolean | string[]`。合成该层 `controls` 时：若 `mute: true`，先将已继承的全部 `axes` 置 `''`、`actions` 置 `[]`（若触屏未显式声明 `stick`，在 `move` 轴被屏蔽时自动隐藏摇杆）；若 `mute` 为字符串数组，只将列出的轴置 `''`、动作置 `[]`。随后再叠加本层显式写出的 `axes`、`actions`、`emit`（允许“一键屏蔽全部输入，仅保留 `pause` 键”）。
3. **挂载相对计时与 `<rule on="after">`**：
   - `MountData` 新增可选字段 `tick?: number`（挂载首次建立或流程重进清空重建时的起始 `data.tick`；`tick === 0` 时省略该字段以保持初始世界哈希不变，热重载对比保留原 `tick`）。
   - 设步数 `n = Math.max(1, Math.round(rule.seconds / dt))`，相对于所属挂载的已走步数 `elapsed = data.tick + 1 - (mount.tick ?? 0)`：
     - `<rule on="every" seconds={...}>` 在 `elapsed > 0 && elapsed % n === 0` 时触发（消除在任意步切入状态时的相位偏差）。
     - 新增内置事件 `<rule on="after" seconds={...}>`：正数 `seconds` 必填，在 `elapsed === n` 那一步触发一次，省去为单次延时专门声明计时变量与累加规则。

### 24.3 第三批：暂停恢复语义收敛与 `w.flow.baseParams`

1. **暂停恢复统一收敛为 `'^'`**：
   - 废除 16.2 / 23.5 中“当前处于暂停状态、目标恰好等于 `base` 且不带对象参数时视为恢复”的隐式重载。
   - 规定从 `pause: true` 状态出发时，**只有**目标写 `'^'`（`on: { resume: '^' }` 或 `w.goto('^')`）才是恢复底层状态；写任何具体状态名（无论是否等于 `base`、无论是否带参数）一律视为重新进入该状态（执行 `exit`、清理、重置状态 `vars`、重建场景与 `enter`）。
2. **`w.flow.baseParams`**：
   - `w.flow` 只读快照新增 `baseParams: Record<string, any>`，始终返回底层非暂停状态链合并后的参数（非暂停状态时与 `params` 相同；暂停状态激活时 `params` 为暂停状态自身参数，`baseParams` 仍能直接读到底层对局/关卡的参数，无需在 `enter` 中借道 `w.vars` 转存）。

### 24.4 第四批：底层透明化与指南同步

1. **挂载两阶段 `init`**：
   - `_diff` 应用一次挂载时，先完成本挂载内全部新建/变更实体的创建、属性写入、旧实体移除并推进碰撞表版本，最后再按实体与积木执行顺序统一调用新增积木的 `init`，使同一挂载内靠前书写的实体在 `init` 中做 `w.query`、`w.raycast`、`w.overlap`、`w.move` 时也能看到同批挂载的全部实体。
2. **`<stage>` 缺省回退与切状态相机复位**：
   - `WorldService` 维护递增的流程进入序号 `flowSerial`（每次非恢复的流程切换加一）。`WorldView._applyStage` 在当前 `<stage>` 未声明 `background` 或 `camera` 时同步清空对应缓存键；当生效的 `<stage>` 来源挂载或 `flowSerial` 发生变化且当前生效 `<stage>` 声明了 `camera` 时，重新应用相机位姿，避免关卡内被移动过的相机在切回标题或重开本关后残留旧位置。
3. **表现层跨帧状态槽 `w.local`**：
   - `World` 接口新增 `local<T>(key: string | symbol, init: () => T): T` 与 `local<T = undefined>(key: string | symbol): T | undefined`，内部存于 `WorldService` 实例的 `Map` 中（跨热重载保留、不进 `WorldData` 与录像、不受上下文服务代理包装影响），替代业务侧手写 `WeakMap(w.registry)` 的底层技巧。
4. **文档与 Skill 同步**：
   - 同步更新 `docs/005-dsl-guide.md` 与 `skills/pot-game-dev/SKILL.md` 中的规则说明、推荐范式与示例代码。

### 24.5 套件着色器 UTF-8 BOM 剥离与 `pot-dev run` 套件目录对齐

- **根因**：`kits/harbor/shaders/apron.frag` 带有 UTF-8 BOM（`\uFEFF`）。本机仓库内的 Runner 从磁盘 `kits/` 经 C# `File.ReadAllText` 读取时会自动剥离 BOM；但 `pot-dev run` 拉起公共缓存 `~/.pot/runners/<version>/` 下的 Runner 时既不在仓库树内又未传 `-potKits`，回退读取 `build.js` 用 `fs.readFileSync` 打出的 `Resources/pot/kits.json`，保留下来的 `\uFEFF` 被 `gfx.preprocess` 插在 `#line` 指令之后送入 `glslang` 导致编译失败。
- **全链路修复**：
  1. 清理 `kits/harbor/shaders/apron.frag` 文件头的 UTF-8 BOM，并在 `js/scripts/build.js` 生成 `kits.json` 时统一剥离文件头 `\uFEFF`。
  2. `DataService._read` 与 `gfx.preprocess` 均在入口剥离前导 `\uFEFF`，兼顾 Windows 工具保存的带 BOM `.json` / `.frag` / `.vert` 文件及内联着色器源码。
  3. `pot-dev run` 按目标游戏目录解析有效套件目录（`resolveKitsDir`，优先 `<game>/.pot/kits`，其次仓库 `kits/` 或内置 `assets/kits/`），启动 Runner 时传入 `-potKits=<目录>`，复用已连接且运行中的 Runner 切游戏时同步更新 `GameFS.KitRoot`，使公共缓存中的预编译 Runner 与 `pot-dev check` / `test` / `web` 读取同一份套件资源并立即生效。

## 25. Web 原生宿主 Worker 化与纯 TS WebGPU 后端（009）

详细设计与里程碑见 `009-web-worker-and-webgpu.md`，核心契约如下：

1. **三项硬约束**：
   - **零运行时 WASM**：运行时不携带任何跨端图形库或着色器编译器 WASM，GLSL ES → WGSL 转译与反射全部在 `pot-dev web` 构建阶段离线完成。
   - **三文件纯静态产物不变**：输出目录保持 `index.html + pot-web.js + game.js` 三个文件，不依赖 `SharedArrayBuffer` 与 `COOP/COEP` 响应头；Worker 通过 `pot-web.js` 同源或 `Blob` 自举创建。
   - **双后端与双线程模式透明回退**：支持 `navigator.gpu`（且自定义着色器预转译条目齐备）时优先选用纯 TS `WebGpuRenderer`（`wgpu.ts` + `wgpu-gfx.ts`），否则回退 `WebRenderer`（WebGL2）；支持 `OffscreenCanvas` 时将 `Runtime + WebScene + WebPhysics + WebRenderBackend + WebUI` 整体放入专用游戏 Worker，否则回退主线程循环，对游戏代码完全透明。
2. **渲染后端统一契约（`web/backend.ts`）**：
   - `WebGfxBackend` 统一暴露 `backendName: 'webgl2' | 'webgpu'` 与 `program` / `bind` / `uniform` / `uniformArray` / `texture` / `instances` / `bakeBegin` / `bake` / `post` / `postEnable` / `inspect?`。
   - `WebRenderBackend` 统一暴露 `kind: 'webgl2' | 'webgpu'`、`gfx`、`render(scene, width, height, timeSec)`、`extraStats?()`、`dispose()`。
3. **单 Worker 隔离与主线程桥接（`worker-protocol.ts` + `worker-runtime.ts`）**：
   - 主线程仅保留 DOM 输入监听、`AudioContext` 真实播放、`localStorage` 落盘、加载界面与左下角帧率/诊断条；`glCanvas` 与 `uiCanvas` 经 `transferControlToOffscreen()` 移交 Worker。
   - 文字测量与贴图栅格化在 Worker 内直接用 `OffscreenCanvas` 2D 上下文同步完成；`cacheRead` 读启动时注入的内存快照，`cacheWrite` 同步改内存表并异步通知主线程写回 `localStorage`；音频经 `WorkerAudioProxy` 收集本帧操作与监听者位姿，帧末随 `frame` 消息批量交给主线程 `WebAudio`。
4. **构建期 WGSL 预转译（`js/pot-dev/src/wgsl-cook.js`）**：
   - `buildWeb` 在无画面宿主预热与静态扫描中捕获宏展开后的最终 `(vs, fs)` GLSL 源码，按 `std140` 收拢散装 Uniform 到 `@group(1) @binding(0)`，将采样器拆分为独立 `texture_*` + `sampler` 对并离线转译为 WGSL，按 FNV-1a 64 位哈希缓存于 `<gameDir>/.pot/shader-cache/`，写入 `game.js` 的 `globalThis.__potShaders`。
5. **纯 TS WebGPU 管线与可观测性（`wgpu.ts` + `wgpu-gfx.ts`）**：
   - 裁剪空间 `[0, 1]`，主相机与平面反射开启 Reversed-Z（`depth32float`，近 1 远 0，`greater-equal`），全屏 Quad 左上角 `(0, 0)`，正常相机 `frontFace: 'cw'`、镜像相机 `'ccw'`、主光阴影双面 `cullMode: 'none'`。
   - 三层 `BindGroup`（帧常量与环境贴图 / 材质与动态偏移 UBO / 全场 `potObjects` + `potBones` 只读 `StorageBuffer`），静态网格块连续静止后录入 `GPURenderBundle` 零开销重放；桌面端支持半分辨率 Compute GTAO（`scene.render.post.ao > 0`）。
   - URL 参数支持 `?potWebBackend=auto|webgpu|webgl2` 与 `?potWebWorker=0|1`；诊断条带 `[wgpu·W]` / `[gl2·M]` 等前缀，`__potApp.renderStats()` 与 `await __potApp.fetchStats()` 返回后端、Worker 状态、RenderBundle 命中与动态提交统计。

