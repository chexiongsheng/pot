# pot 高层写法指南：defineGame 与 TSX

这份文档讲的是 `games/*-tsx` 和 `saltline` 用的那套写法：一个 `defineGame({...})`，里面有流程（flow）、场景树（`<entity>`、`<rule>`、`<stage>`）、界面（`<panel>`、`<button>` 等）、积木（defineBlock）、预制件（definePrefab）和套件（kits）。内容按运行时源码（`js/runtime/src/world/`）的现状来写，示例代码都摘自仓库里的游戏。

004 设计文档讲的是"为什么这样设计"，`skills/pot-game-dev/references/world.md` 是给 AI 写游戏用的速查。这一份介于两者之间：想读懂示例、自己动手写一个游戏的时候看它。

读的顺序建议是先看第 1 章对整体有个印象，然后看第 3 章流程和第 5 章规则与事件，这两块最容易让人迷糊。其余章节可以当手册查。最后一章列出了每个示例用到了哪些东西、分别在哪一节讲。

目录：

1. 从 hello-tsx 看整体
2. defineGame 的字段
3. 流程（flow）
4. 场景树
5. 规则与事件
6. 一步之内发生了什么
7. 积木（defineBlock）
8. 预制件（definePrefab）
9. World 速查
10. 按键与触屏（controls）
11. 界面
12. 套件（kits）
13. 低层写法：hello 与 shaders
14. 回到最初的几个问题
15. 示例用到的东西在哪一节

---

## 1. 从 hello-tsx 看整体

`games/hello-tsx/src/plugins/game.tsx` 一共六十来行，却把这套写法的主要部件都用上了：

```tsx
const Player = definePrefab('player', { tags: ['player'], shape: { kind: 'cube', color: '#4fc3f7' }, moveTopdown: true, trigger: { radius: 0 } })
const Coin = definePrefab('coin', { tags: ['coin'], shape: { kind: 'sphere', scale: 0.5, color: '#ffd54f' }, trigger: { radius: 0.8 }, spin: true })
const pauseKey = defineBlock({ name: 'pauseKey', about: '按 pause 动作暂停', step(me, e, w) { if (w.cmd().pressed('pause')) w.goto('paused') } })

export default defineGame({
  kits: [topdown],
  vars: { score: 0, best: 0 },
  blocks: [pauseKey],
  controls: { actions: { pause: 'escape' } },
  flow: {
    start: 'title',
    states: {
      title: { on: { start: 'play' } },
      play: { on: { pause: 'paused', allCoins: 'over' }, enter: (w) => { w.vars.score = 0 } },
      paused: { pause: true, on: { resume: 'play', quit: 'title' } },
      over: { on: { again: 'play', quit: 'title' } },
    },
  },
  scene: (s) => <>
    <stage background="#1e2230" sun={{ rot: [50, -30, 0], intensity: 1.1 }} camera={{ at: [0, 12, -10], look: [0, 0, 0] }} />
    <entity name="ground" scale={2} shape={{ kind: 'plane', color: '#3a4a3a' }} />
    {s.state === 'play' && <>
      <Player at={[0, 0.5, 0]} pauseKey />
      {s.data.load('coins.json').coins.map((at, i) => <Coin key={i} at={at} />)}
      <rule on="touch" a={Player} b={Coin} do={(w, p, c) => { /* … */ }} />
    </>}
  </>,
  ui: (w) => { /* 按 w.flow.state 画标题、暂停、结束和 HUD */ },
})
```

先说清楚几个基本概念，后面的章节都建立在它们上面。

实体是世界里的一个东西，有位置、朝向、缩放、标签，身上挂着若干积木。积木是一段行为或数据：`shape` 决定它长什么样，`moveTopdown` 让它跟着 WASD 走，`trigger` 让它能和别的实体发生"碰到了"。积木可以挂在任何实体上，写法就是把积木名当成属性写在标签上，比如 `<Player pauseKey />` 就是给这个玩家多挂一块 `pauseKey`。

预制件是"一组积木加默认值"的打包，`definePrefab('coin', {...})` 返回的 `Coin` 既能当标签用（`<Coin at={...} />`），也能在规则里当过滤器用（`b={Coin}`）。

场景是一个函数 `scene(s)`，返回一棵 JSX 树，描述"现在世界里应该有哪些东西"。框架拿这棵树和当前世界做对比，增删实体。

场景树里框架自带的标签只有三个：`<entity>` 是一个空实体，要什么积木自己往上挂；`<rule>` 写"某个事件发生时执行什么"；`<stage>` 设置背景、太阳和相机。除了这三个，能写的就只有预制件了。`<Player>`、`<Coin>` 这种大写的，是游戏里 `definePrefab` 返回的变量，直接引用；`<gull>` 这种小写的，是按名字去查已登记的预制件，通常来自套件。界面树里框架自带的是另外一组：`<panel>`、`<row>`、`<column>`、`<scroll>`、`<text>`、`<button>`、`<bar>`、`<image>`、`<input>`、`<slider>`、`<canvas>`。两组标签不能混用，界面标签写进场景、或者场景标签写进界面，都会直接报错。

这几个标签各有哪些属性，分别在这里查：`<entity>` 见 4.1，`<stage>` 见 4.4，`<rule>` 见 5.1，界面标签见第 11 章。

界面是另一个函数 `ui(w, ui)`，每一帧都会调用，返回 `<panel>`、`<text>`、`<button>` 这些标签，框架负责画出来、处理点击。

流程是一个状态机。`title`、`play`、`paused`、`over` 是状态，`on` 写的是"在这个状态下收到某个事件就切到哪个状态"。界面上的 `<button emit="start">` 发出事件 `start`，`title` 的 `on` 里有 `start: 'play'`，于是切到 `play`。场景函数会在切换时重新求值，所以 `s.state === 'play' && ...` 这一段只在进入 play 后才出现。

整个模拟按固定步长推进（默认每秒 60 步）。每一步里，各个实体的积木依次执行 `step`，然后检测触发、处理事件，最后再处理状态切换。具体顺序在第 6 章。

后面的章节会反复用到几个词，先在这里说清楚。

模拟和表现层。模拟是上面说的按固定步长推进的那部分：实体的位置、积木的数据、`w.vars`、流程状态都属于模拟，同样的输入一定得到同样的结果，所以能存档、录像回放。表现层是每个渲染帧都跑的那部分：把实体画出来、放声音、插值让画面平滑。屏幕刷新率和模拟步长不一定对得上，一帧里可能走了零步、一步或几步模拟。表现层可以读模拟的数据，但不该直接改（改了不进录像，回放就对不上），要影响模拟就发事件（5.4）。积木的 `step` 和规则属于模拟，积木的 `view` 和界面 `ui` 属于表现层。

挂载。一个场景函数求值出来的那棵树，在世界里叫一个挂载。游戏级 `scene` 是一个挂载，每个带 `scene` 的状态各是一个挂载。实体和规则都记在自己所属的挂载下，挂载被删掉时，它下面的实体和规则一起没了。挂载的名字（挂载 id）是：游戏级的就是插件文件名，比如 `game.tsx` 的是 `game`；状态的是"文件名/状态路径"，比如 `game/level1.play`。

"标签"的两个意思。本文说"标签"时，大多指 JSX 里的 `<entity>`、`<Coin>`、`<button>` 这些元素；而实体身上的 `tags={['player']}` 是另一回事，是给实体打的分类名，用来过滤和查询（5.3、9）。为了区分，后者一律写作 `tags`。

---

## 2. defineGame 的字段

| 字段 | 作用 | 示例 |
| --- | --- | --- |
| `kits` | 用到的套件，套件带来积木、预制件、默认按键和变量 | `[topdown]`、`[fps, realistic, harbor, mech]` |
| `vars` | 游戏变量的初始值，放进 `w.vars`，存档和热重载都会保留 | `{ score: 0, best: 0 }` |
| `blocks` | 游戏自己写的积木，要在这里登记才能在场景里用 | `[pauseKey]`、`[...playerBlocks, slDirector, slAudio]` |
| `prefabs` | 额外登记的预制件。在场景里直接用到的预制件会自动登记，只有 `w.spawn('名字')` 用字符串生成时才需要写在这里 | |
| `controls` | 按键映射，叠在默认按键和套件按键之上 | `{ actions: { pause: 'escape' } }` |
| `flow` | 流程状态机 | 见第 3 章 |
| `load(ctx, step)` | 挂载场景前的准备工作，启动和热重载时都会执行 | saltline 在这里登记音效 |
| `scene(s)` | 游戏级场景，所有状态下都在 | |
| `ui(w, ui)` | 游戏级界面，每帧求值 | |

`vars` 有一个细节：热重载时已经存在的键会保留旧值，只有新加的键才用初始值。所以改了 `vars` 的初始值不会影响正在玩的这一局，想看到新的初始值需要重开。

`load` 在登记完积木和变量之后、挂载场景之前执行。`ctx` 是低层的插件上下文（第 13 章），能拿到 `ctx.world`、登记资源。热重载时 `load` 会再执行一遍，所以里面的代码要能重复执行。第二个参数 `step(text, progress?, until?)` 用来报告加载进度：`text` 显示在加载画面上，`progress` 是 0 到 1 的进度，指的是本单元自己的进度；`until` 表示接下来 `ctx.use` 加载的子单元占用 `progress` 到 `until` 这一段。`step` 返回 Promise，启动时 `await` 它，框架会按需让出一帧，加载画面才刷得出来，所以不要自己等帧。只是同步做点小事的话不用管它。saltline 只在 `load` 里做了两件同步的小事：

```tsx
load: (ctx) => {
  registerSfx(ctx)
  setGunEnv(ctx.world, harborGunEnv())
},
```

`scene` 收到的参数 `s` 有三个字段：`s.state` 是当前状态名，`s.params` 是状态参数，`s.data` 用来读 `data/` 目录下的文件。`s.data.load('coins.json')` 每次都会重新解析，界面这类每帧调用的地方最好自己缓存一下（第 11 章有例子）。

---

## 3. 流程（flow）

### 3.1 最简单的写法

```tsx
flow: {
  start: 'title',
  states: {
    title: { on: { start: 'play' } },
    play: { on: { pause: 'paused', allCoins: 'over' }, enter: (w) => { w.vars.score = 0 } },
    paused: { pause: true, on: { resume: 'play', quit: 'title' } },
    over: { on: { again: 'play', quit: 'title' } },
  },
},
```

`start` 是游戏启动时进入的状态。`on` 的键是事件名，值是目标状态名。`play` 状态下收到 `allCoins` 事件就切到 `over`，收到 `pause` 就切到 `paused`。

事件可以来自很多地方：界面按钮 `<button emit="start">`、规则里的 `w.emit('allCoins')`、套件发出的事件等等。第 5 章会细讲。对流程来说，所有事件都一样，只看名字。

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

`enter` 和 `exit` 的时机要说清楚。`enter` 在场景已经按新状态重建之后才调用，这时候新状态的实体已经在世界里了，可以直接 `w.query`。父子状态一起进入时，先调父的再调子的。`exit` 在离开之前调用，这时候旧实体还没删，顺序是先子后父。

钩子只有这两个，没有 `update` 之类的东西。每一步都要做的事，写成积木的 `step` 或者 `<rule on="every">`。

### 3.3 事件怎么找到处理它的状态

当前所在的状态其实是一条链。比如 saltline 战斗中，当前状态是 `play.playing`，链是 `play` → `play.playing`。

```tsx
play: {
  start: 'intro',
  on: { slPause: 'paused', slRetry: 'play', slRestart: 'play', slTitle: 'title' },
  states: { intro: {}, playing: {}, dead: {}, complete: {} },
},
```

收到一个事件时，框架从链的最深处开始往上找，找到第一个在 `on` 里写了这个事件的状态，用它的映射。`playing` 是空对象，没写 `slPause`，就往上找到 `play`，`play` 写了 `slPause: 'paused'`，于是切到 `paused`。

所以父状态的 `on` 对所有子状态都有效，子状态写了同名事件就会盖过父状态。链上谁都没写这个事件，就什么也不做，事件照常交给规则处理，只是流程不动。

暂停状态是个例外：处于暂停状态时，只看暂停状态自己的 `on`，不往下面的链上找。

### 3.4 状态名怎么解析

`on` 的写法到哪里都一样：键是事件，值是要去的状态。levels-tsx 里 `intro` 的 `on: { go: 'play' }`，意思就是"在 intro 收到 go，就去 play"，和 hello-tsx 的 `title: { on: { start: 'play' } }` 是同一回事。

这一节只回答一个小问题：有子状态之后，同一个名字可能出现好几次，`'play'` 到底指的是哪一个。

状态的完整名字是用点连起来的路径。levels-tsx 的三关是用同一个模板生成的，所以 `play` 一共有三个：`level1.play`、`level2.play`、`level3.play`。模板里只写了 `go: 'play'`，没写是哪一关的，框架的处理是"就近"：在第 2 关的 `intro` 里写 `'play'`，指的就是第 2 关自己的 `play`，不会跳到别的关。三关共用一个模板，靠的就是这一点。`clear`、`paused` 也一样，都是指本关的。

如果状态都在顶层，比如 hello-tsx，每个名字只有一个，就不用考虑这些，写什么就去哪个。

"就近"的准确说法是：从写这条 `on` 的状态出发，先看它自己有没有这个名字的子状态，再看它的父状态有没有，一层层往外，最后看顶层，用第一个找到的。以 `level2.intro` 里的 `'play'` 为例，依次试 `level2.intro.play`（没有）、`level2.play`（有），就定下来了。

往外一直找到顶层的例子在 lobby-tsx：

```tsx
room: {
  // …
  // start 从 lobby.room 往外解析到顶层的 match，载荷成为 match 的参数
  on: { start: 'match', maps: 'maps' },
},
```

`maps` 在 `lobby` 下面就找到了，是 `lobby.maps`。`match` 在 `lobby` 下面没有，一直找到顶层的 `match`。

想明确指定某一个，就写带点的完整路径。比如 lobby-tsx 的 `over` 里写的是 `room: 'lobby.room'`，带点的名字不走"就近"，直接按路径找。

`on` 里的名字找不到的话，游戏启动时就会报错，不用等到运行中才发现。

### 3.5 子状态与 start

带 `states` 的状态叫父状态。进入父状态时，会沿着 `start` 一路往下走，直到一个没有子状态的叶子。`start` 不写时，默认取第一个不是暂停状态的子状态。

saltline 的 `play` 写了 `start: 'intro'`，所以 `slStart: 'play'` 实际落到 `play.intro`。lobby-tsx 里 `lobby` 的 `start: 'maps'`，进入 `lobby` 就到 `lobby.maps`。

子状态之间切换不会动父状态的东西。父状态的 `scene` 不会重建，`vars` 不会重置，`enter` 也不会再调。lobby-tsx 利用了这一点：顶栏和 `pick`、`addBot` 两条规则放在 `lobby` 上，`maps` 和 `room` 只换界面。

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

`on` 是"收到事件就切"，`w.goto(name, params?)` 是在代码里直接切，不经过 `on`，目标状态的 `on` 里有没有这条都无所谓。名字的解析规则和 3.4 相同，从当前状态开始找。

saltline 的 `play` 的四个子状态之间，在 flow 里看不到任何迁移，原因就在这里：切换由导演积木在代码里完成。

```ts
// games/saltline/src/parts/director.tsx
function setPhase(w: World, sl: Sl, phase: SubPhase) {
  w.goto(`play.${phase}`)
  sl.t = 0
}
```

导演在 `step` 里判断：开场字幕播完了，就 `setPhase(w, sl, 'playing')`；玩家血量归零，就切到 `dead`；走进撤离点，就切到 `complete`。这些判断依赖血量、位置、计时，用代码写比拆成一堆事件更直接。

hello-tsx 的 `pauseKey` 积木也是直接 `w.goto('paused')`，并没有走 `play` 的 `on.pause`。

`w.goto` 不会立刻生效。在一步之内调用（积木的 `step`、规则、`enter`）时，要等这一步结束才切换；在步外调用时，在下一步开始时切换。同一步里调用多次，以最后一次为准。所以调用 `w.goto` 之后，这一步剩下的代码看到的仍是旧状态。

### 3.7 暂停状态：pause: true

写了 `pause: true` 的状态叫暂停状态。它盖在当前状态上面，下面的状态不退出，场景也不重建，只是整个模拟冻结：

- 积木的 `step` 不执行，`tick` 不增加；
- 不做触发检测，所以没有 `touch`；
- `every` 规则不跑；
- 事件照常处理，包括界面发来的事件。规则也照常响应，saltline 在暂停菜单里调设置，发的 `slSet` 事件会被规则接住，立刻生效；
- 延迟销毁照常处理。

"暂停"指的是模拟停住，不只是暂停菜单。过关结算（levels-tsx 的 `clear`）、对局记分板（lobby-tsx 的 `match.over`）也是暂停状态：世界停在那一刻，上面盖一层界面，等玩家选择下一步。字段名 `pause` 和 `w.overlayActive` 说的都是这件事。

暂停状态有几条限制：不能有子状态，不能有 `scene` 和 `vars`，也不能被任何 `start` 选中。它能用的是 `ui`、`controls`、`on`。`enter`、`exit` 写了也不会被调用，因为进出暂停状态都不走 3.12 那套进入、离开的流程。

从暂停状态回去有两种写法。

一种是写 `'^'`，意思是"回到暂停之前的那个状态"：

```tsx
paused: { pause: true, on: { slResume: '^', slRestart: 'play', slTitle: 'title' } },
```

saltline 的暂停可能发生在 `play.intro`、`play.playing` 等任何一个子状态上，写 `'^'` 就能回到原来那个。`w.goto('^')` 效果相同，只能在暂停状态中用，而且不能带参数。

另一种是直接写下面那个状态的名字。hello-tsx 写的是 `resume: 'play'`：

```tsx
paused: { pause: true, on: { resume: 'play', quit: 'title' } },
```

框架有一条规则：当前在暂停状态，目标正好是下面那个状态，而且没带参数，就当作恢复处理，不重建场景。hello-tsx 的 `play` 没有子状态，暂停时下面就是 `play`，所以 `resume: 'play'` 和 `'^'` 效果一样，金币和分数都还在。

但在 saltline 里不能这么写。暂停时下面是 `play.playing`，目标 `play` 和它不相等，就会变成重新进入 `play`，整局重开。这也是 saltline 的 `slRestart: 'play'` 能用来"重新开始任务"的原因。

在暂停状态里也可以直接切到另一个暂停状态，这时只换掉当前的暂停状态，下面的状态和场景都不动，不会重建。

levels-tsx 每关有两个暂停状态：`clear`（过关结算）和 `paused`。lobby-tsx 的 `match.over` 是记分板，顶层的 `paused` 是暂停。暂停状态放在哪一层，决定了它的名字能从哪里解析到。lobby-tsx 把 `paused` 放在顶层，`match.live` 的 `pause: 'paused'` 向外一路找到它。

### 3.8 状态参数

切换时可以带参数，参数会出现在 `w.flow.params` 和场景函数的 `s.params` 里。

带参数的方式有两种。`w.goto('match', { map, bots })` 是一种。另一种是事件的载荷：如果载荷是一个普通对象，切换时它就成为目标状态的参数。lobby-tsx 的按钮就是这样：

```tsx
<button emit="start" payload={{ map: w.vars.map, bots: w.vars.bots }}>开始</button>
```

先说清楚 `emit` 和 `payload` 的关系。一个事件由两部分组成：名字和载荷。按钮上的 `emit` 是事件名，`payload` 是跟着这个事件一起送出去的数据，两者是一对，`payload` 离开 `emit` 没有意义。点一下这个按钮，等同于在界面代码里调用 `ui.emit('start', { map, bots })`，也和在模拟代码里写 `w.emit('start', { map, bots })` 是同一个意思，区别只在下一步还是本步处理（见 5.4）。不写 `payload` 时，载荷就是 `undefined`。

载荷会原样跟着事件走到所有收这个事件的地方：

- `<rule on="start">` 的 `do` 第二个参数就是它，`do={(w, p) => ...}`（见 5.2 的参数表）。
- `w.on('start', (w, p) => ...)` 的第二个参数也是它。
- 流程的 `on` 如果把这个事件映射到某个状态，载荷就成为那个状态的参数，也就是本节说的这种用法。

第三条有两个限制。一是只有普通对象才会变成参数，数字、字符串、数组都不算，切过去时参数为空；所以想同时给流程传参，就把数据包成 `{ ... }`。二是目标写成 `'^'`（返回）时不带参数，载荷被忽略。载荷变成参数时会复制一份，之后改 `w.flow.params` 不会影响原对象。

另外，从界面发出的载荷必须能被 JSON 序列化，因为它要写进指令和录像，函数、实体对象这类值放进去会报错。实现见 [world.ts `emitUI`](../js/runtime/src/world/world.ts#L1207-L1216) 和流程处理事件的 [`_flowEvent`](../js/runtime/src/world/world.ts#L592-L608)。

`room` 的 `on` 把 `start` 映射到 `match`，载荷 `{ map, bots }` 就成了 `match` 的参数。`match` 在 `enter` 和 `scene` 里读它：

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

`w.flow.params` 是链上各层参数合在一起的结果，内层的同名键会覆盖外层。暂停状态激活时，`w.flow.params` 是暂停状态自己的参数。lobby-tsx 的记分板 `over` 因此不能从参数里拿地图，只能从 `w.vars` 取：

```tsx
<button emit="rematch" payload={{ map: w.vars.map, bots: w.vars.bots }}>再来一局</button>
```

saltline 用参数区分"重试"和"重新开始"。菜单发 `slRetry` 时带 `{ mode: 'retry' }`，导演积木的 `init` 里检查：

```ts
if (f.path[0] === 'play' && f.params.mode === 'retry') {
  sl.retries++
  sl.relays = sl.relays.map((r) => (r === 'cutting' ? 'live' : r))
} else {
  Object.assign(sl, freshSl(me.relays.length))
}
```

注意前面说过的恢复规则只在"没带参数"时成立。如果从暂停状态发出的事件带了一个对象载荷，即使目标就是下面那个状态，也会变成重新进入。

### 3.9 切换时场景怎么变

这一节回答"切状态时哪些东西会被删掉、哪些会留下"。

先看新旧两条链的公共部分。从 `play.intro` 切到 `play.playing`，公共部分是 `play`，只有 `intro` 退出、`playing` 进入。从 `play.playing` 切到 `title`，没有公共部分，相当于全部重来。

有一个特殊情况：从 `play` 切到 `play` 自己（saltline 的 `slRetry: 'play'`、levels-tsx 的 `retry: 'level1'`）也算从头进入，`play` 先退出再进入，场景全部重建。规则是：切换的目标状态本身，以及它下面的各层，一定会重新进入，哪怕目标就在当前链上。只有目标上面的公共部分能保留。所以 goto 自己就等于把自己整个重来一遍；从 `play.playing` 切到 `play` 也一样，`play` 和 `playing` 都会重进。

全部重来（保留 0 层）时：

- 所有用 `w.spawn` 生成的实体都删掉；
- 游戏级场景里的实体只留下标了 `keep` 的，其余删掉后按新的场景函数重新挂；
- 所有正在进行的接触（`touch` 的去重记录）清空。

只换内层（保留若干层）时：

- 游戏级场景重新求值，但没变的实体原样保留，不会重建。saltline 的四个子状态之间切换时，玩家、地图、敌人都不动，就是这个原因；
- `w.spawn` 出来的实体，如果它归属的状态还在链上就保留，否则删掉。

`w.spawn` 出来的实体归属于生成时链上最深的一个带 `scene` 的状态。在 levels-tsx 里，`level2` 有 `scene`，`level2.play` 也有 `scene`，那么在 `level2.play` 期间生成的实体就属于 `level2.play`，切到 `level2.clear` 时会被删掉。如果链上没有任何带 `scene` 的状态，生成的实体只在全部重来时删除。saltline 的 `play` 及其子状态都没有自己的 `scene`，所以导演刷出来的敌人在子状态之间切换时都留着，直到重新进入 `play` 或回标题。

状态自己的 `scene` 挂在独立的挂载下。离开这个状态时整个删掉。重新进入时同样只保留 `keep` 的实体。

`keep` 的用处是保住那些创建代价高、又不受流程影响的实体。saltline 的地图、天气、撤离点、配乐都标了 `keep`：

```tsx
<entity key="atmosphere" keep atmosphere={{ ...level.atmosphere, quality: tuning.quality.levels }} />
<entity key="weather" keep weather={level.weather} />
<entity key="extraction" keep tags={['extraction']} at={extraction.pos} beacon={{ radius: extraction.radius }} />
<entity key="audio" keep slAudio />
```

这样重试时港口几百个碰撞盒不用重建，配乐也不会断。没标 `keep` 的导演实体和玩家实体会重建，导演的 `init` 重新跑一遍，负责重新布置这一局。

### 3.10 状态自带场景、界面、按键和变量

levels-tsx 把一关需要的东西全部放进一个状态，用 `level(L)` 函数生成：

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

`FlowStateDef` 是状态定义的类型，从 `@pot/core` 导入。这几个字段的合并方式如下。

场景按层挂载：游戏级 `scene` 在最下面，然后是链上各个状态的 `scene`，从外到内。levels-tsx 的游戏级场景只放了一个 `<stage>`，在标题和结束这些没有场景的状态里起作用，进了关卡由关卡的 `<stage>` 覆盖。lobby-tsx 也是同样的做法。

界面也按层画：游戏级 `ui` 在最底下，链上各状态的 `ui` 从外到内依次往上叠，暂停状态的 `ui` 在最上面。某一层出错只跳过那一层，其他层照画。levels-tsx 在 `level1.paused` 里看到的是：游戏级的"累计用时"、`level1` 的关卡 HUD，最上面是 `paused` 的暂停菜单。

按键也按层合并：套件、游戏、链上各状态，最后是暂停状态。levels-tsx 的 `intro` 屏蔽了移动：

```tsx
intro: {
  vars: { introT: 0 },
  controls: { axes: { move: '' }, actions: { fwd: [], back: [], left: [], right: [] } },
  scene: () => <rule on="every" seconds={0.1} do={(w) => { if (++w.vars.introT >= 10) w.emit('go') }} />,
  // …
  on: { go: 'play' },
},
```

轴映射写空字符串、动作映射写空数组，就是屏蔽。第 10 章有完整说明。

状态变量 `vars` 和游戏变量的读写方式完全一样，都是 `w.vars.名字`，下面单独说一下两者的区别。

#### 状态变量和游戏变量

两种变量放在同一个 `w.vars` 对象里。游戏启动时，框架把套件的变量、`defineGame` 的 `vars`、所有状态的 `vars` 一起合进去。所以写法上没有区别，凡是能拿到 `w` 的地方都能读写：积木的 `step`、规则的 `do`、`enter`/`exit`、`ui(w)`。levels-tsx 里关卡变量和游戏变量就是混着用的：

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

场景函数是例外，它的参数 `s` 只有 `state`、`params`、`data`，拿不到 `w`，所以两种变量都读不到。要在场景里用变量，就放到规则的 `do` 里去读。

两者真正不同的是"什么时候回到初始值"：

| | 游戏变量（`defineGame` 的 `vars`） | 状态变量（状态里的 `vars`） |
| --- | --- | --- |
| 读写 | `w.vars.score` | `w.vars.lvlTime`，一样 |
| 何时写入初值 | 只在存档里还没有这个键时写一次 | 启动时也会先放进去，之后每次进入这个状态都重置 |
| 重开一局要不要自己清零 | 要。hello-tsx 在 `play` 的 `enter` 里写 `w.vars.score = 0`，levels-tsx 在 `title` 的 `enter` 里清 `totalTime`、`totalMiss` | 不用，进入状态时框架自动重置 |
| 离开状态后 | 不涉及 | 不会删除，保留最后的值，只是下次进入时再重置 |
| 热重载 | 已有的值保留 | 已有的值保留 |
| 能否重名 | 可以和套件变量同名，这时以游戏写的初值为准 | 不能和游戏变量、套件变量重名，否则启动报错；不同状态之间可以重名 |

"进入"的含义和 3.9、3.12 一致，有几种情况要注意：

- 重开本关（`retry: 'level1'`）算重新进入 `level1`，`lvlTime`、`lvlMiss` 都会清零；
- 从 `intro` 切到 `play` 只是换子状态，`level1` 没有重新进入，所以 `lvlTime` 不会被重置；
- 进出暂停状态都不算进入或离开，暂停之后点"继续"，`lvlTime` 接着原来的值走。

不同状态之间可以重名，三关的 `lvlTime` 就是这样。进入哪一关，就按那一关写的初值重置。启动时还没进入任何一关，这时 `w.vars.lvlTime` 的值取第一个声明它的状态写的初值。

用 `pot check` 或 `pot types` 生成的 `w.vars` 类型里，状态变量和游戏变量都在，因为类型是按运行时的 `w.vars` 生成的。

### 3.11 读当前状态：w.flow

`w.flow` 有四个字段：

| 字段 | 含义 | saltline 暂停时的值 |
| --- | --- | --- |
| `state` | 当前状态（暂停时是暂停状态） | `'paused'` |
| `base` | 暂停状态下面的状态 | `'play.playing'` |
| `path` | 从顶层到 `base` 的链，暂停时末尾再加上暂停状态 | `['play', 'play.playing', 'paused']` |
| `params` | 参数，见 3.8 | `{}` |

另外 `w.overlayActive` 表示当前是不是处于暂停状态。游戏没写 `flow` 时，`w.flow.state` 固定是 `'play'`。

几个示例分别这样用它：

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

假设从 `A.x` 切到 `B.y`（不是进入暂停状态，也不是恢复）：

1. 按 3.9 的规则算出保留几层；
2. 从深到浅调用要离开的状态的 `exit`，此时实体都还在；
3. 清理：删除该删的实体、状态挂载和接触记录；
4. 被进入的状态的 `vars` 重置成初始值；
5. 场景按新链重新求值、挂载；
6. 从浅到深调用被进入的状态的 `enter`。

切到暂停状态时只改当前状态，以上步骤都不做。从暂停状态恢复时也什么都不做，回到原状态继续模拟。从暂停状态切到别处（比如暂停菜单里点"回标题"）时，按暂停状态下面的那条链走上面的流程，离开的是 `play.playing` 和 `play`。

---

## 4. 场景树

### 4.1 实体标签

场景里能用的标签有三种：实体标签、`<rule>`、`<stage>`。界面标签（`<panel>` 之类）放进场景会报错。

实体标签可以是 `<entity>`，也可以是预制件（`<Player>`、`<Coin>`，或者套件里的预制件名，比如小写的 `<gull>`）。`<entity>` 本身就是一个什么积木都没有的空预制件。

标签上的属性分两类。一类是保留属性：

| 属性 | 含义 |
| --- | --- |
| `key` | 身份，见 4.3 |
| `at` | 位置 `[x, y, z]` |
| `rot` | 欧拉角，单位是度 |
| `scale` | 缩放，可以写一个数，也可以写 `[x, y, z]` |
| `name` | 名字，主要方便调试和检查器里查看 |
| `tags` | 分类名数组，比如 `['player']`，和预制件自带的 `tags` 合并去重 |
| `keep` | 流程切换时保留，见 3.9 |

其余属性一律当作积木名。值的写法有三种：写 `true` 表示挂上这块积木、用默认值；写一个对象表示挂上并覆盖其中几个字段；写 `false` 或 `null` 表示去掉（通常用来去掉预制件自带的积木）。

```tsx
<entity name="ground" scale={2} shape={{ kind: 'plane', color: '#3a4a3a' }} />
<Player at={[0, 0.5, 0]} pauseKey />
<Hazard key={`${x},${z}`} at={[x, 0.05, z]} scale={[1.9, 0.1, 0.9]} />
```

覆盖是按字段合并的。`Coin` 的 `shape` 是 `{ kind: 'sphere', scale: 0.5, color: '#ffd54f' }`，写 `<Coin shape={{ color: 'red' }} />` 只改颜色。积木名写错、字段名写错都会报错，并提示最接近的名字。

levels-tsx 用展开写法按关卡换操控方式，第三关的 `mover` 是 `{ tank: true }`，其余两关是 `{ moveTopdown: true }`：

```tsx
<Player key="p" at={L.start} {...L.mover} />
```

saltline 的玩家是一个 `<entity>` 挂了十块积木，几乎全部来自套件：

```tsx
<entity key="player" tags={['player']} at={[...start.pos]} rot={[0, start.yaw, 0]}
  slControl={{ regen: regenRate, fov }}
  moveFps={{ ...move, layers: ['default', 'playerWall'], ground: { y: 0, maxX: ground.groundMaxX }, bounds: ground.bounds ?? null }}
  cameraFps={{ fov, fovAds, fovSprint, bobX, bobY, lockCursor: false, near: 0.02, far: 600 }}
  health={{ max: maxHealth, regen: regenRate, regenDelay }}
  gunFps={{ /* … */ }}
  feedbackFps
  slRescue={{ seaY: ground.seaY, rescueDamage, rescued: data.load('flow.json').rescued }}
  viewGun viewFeedback />
```

实体是平的，不能有子实体。

### 4.2 场景函数与函数组件

`scene` 返回的树里可以用片段 `<>...</>`、数组、`null`、`false`、条件表达式，还可以用普通的函数组件。saltline 把关卡、玩家、导演各写成一个函数组件：

```tsx
scene: ({ data }) => <>
  <Level data={data} />
  <Player data={data} />
  <Director data={data} />
  <entity key="audio" keep slAudio />
</>,
```

函数组件就是一个接收 props、返回树的函数。`Player` 在里面读 `tuning.json`、`level.json`，返回一个 `<entity>`。`Director` 返回导演实体、撤离点和九条规则。

条件写法 `{s.state === 'play' && <>...</>}` 能用，是因为每次流程切换时游戏级场景都会重新求值（3.9）。quiz-tsx 用它让 `answer` 规则只在答题时存在：

```tsx
{s.state === 'quiz' && <rule on="answer" do={(w, p) => { /* … */ }} />}
```

当然，用状态自带的 `scene` 也能做到同样的事，而且更清楚。两种写法在示例里都有。

### 4.3 key 与实体身份

场景函数每次求值都会产生一棵新树，框架要知道新树里的哪个节点对应世界里的哪个实体，靠的是 key 路径。

路径由每一层的段拼成，段之间用 `/` 隔开。写了 `key` 的节点，段是 `名字:key`；没写的，段是 `名字#序号`，序号按同一层里同名节点出现的次数从 0 算。这里的"名字"分几种：`<entity>` 和 `<rule>` 就是 `entity`、`rule`；预制件用预制件名，`<Coin>` 是 `coin`；函数组件用函数名，`<Player>` 是 `Player`。函数组件和带 key 的片段 `<Fragment key="x">` 还会给里面的节点多加一层前缀，片段的前缀是 `#x`，没 key 的片段不加。所以 `<Coin key={3}>` 的路径是 `coin:3`，saltline 的玩家是 `Player#0/entity:player`（函数组件 `Player` 下的 `<entity key="player">`）。

两次求值之间路径相同，属性也没变，实体就原样保留；属性变了就更新；路径消失就删除。

`map` 出来的列表要写 key，不写会告警。不写的话删掉中间一个，后面的序号全部往前挪，实体身份就错位了。hello-tsx 的金币用了序号 `key={i}`，金币是静态布置，不会在列表中间增删，所以没问题。levels-tsx 的地砖用坐标当 key，lobby-tsx 的墙用 `wall${i}`，bot 用 `bot${i}`。

同一层出现两个相同的路径会报错。

### 4.4 stage

`<stage>` 设置背景、太阳和相机，一共只有三个属性：

```tsx
<stage background="#1e2230" sun={{ rot: [50, -30, 0], intensity: 1.1 }} camera={{ at: [0, 12, -10], look: [0, 0, 0] }} />
```

| 属性 | 写法 | 不写时 |
| --- | --- | --- |
| `background` | 颜色字符串，如 `'#1e2230'` | 背景保持原样，不会变回默认 |
| `sun` | 欧拉角数组 `[x, y, z]`，或对象 `{ rot, intensity, color }`；写 `false` 或 `null` 表示不要太阳 | 没有太阳 |
| `camera` | `{ at, look }`，`at` 是相机位置，`look` 是看向的点，可以只写其中一个 | 相机保持原样 |

`sun` 写成数组时，强度是 1，颜色是白色。写成对象时，没写的字段取默认值：`rot` 是 `[50, -30, 0]`，`intensity` 是 1，`color` 是 `'#ffffff'`。注意三个属性"不写时"的表现不一样：背景和相机不写就维持原样，太阳不写就是没有。quiz-tsx 只有界面，写了 `sun={false}`，效果和不写一样，写出来只是为了看着明白。

除了这三个，`<stage>` 没有别的属性，多写的会被忽略。它也不需要 `key`，不参与 4.3 的 key 路径。一棵场景树里只能有一个 `<stage>`，写了两个会报错。

这三项只在值变化时才应用一次，不是每帧都设。所以积木在运行中移动了相机，`<stage>` 不会每帧把它拽回去。相机跟随、第一人称相机这类会动的相机，就是由积木（`cameraFollow`、`cameraFps`）负责的，`<stage camera>` 只管初始机位。saltline 的写实画面（天空、雾、后处理）也不走 `<stage>`，而是用 realistic 套件的 `atmosphere` 积木。

游戏级场景和状态场景里都可能写 `<stage>`，这时只有一个生效，而且是整个替换，不是按字段合并。规则是：如果当前链上有状态的场景里写了 `<stage>`，就用最深的那个；都没有的话，用游戏级场景里的。暂停状态没有场景，不影响这个选择。

levels-tsx 和 lobby-tsx 都利用了这一点：游戏级场景里放一个 `<stage>` 当底子，标题、结束这些没有场景的状态就用它；进了关卡或对局，由状态场景里的 `<stage>` 接管；回到标题后，状态场景被删掉，又换回游戏级的那个。由于整个替换加上"不写就维持原样"，levels-tsx 关卡里的 `<stage>` 没写 `camera`，相机就停在游戏级 `<stage>` 设的位置上，再由玩家身上的 `cameraFollow` 带着走。

反过来有一个容易忽略的地方：从关卡回到标题时，游戏级 `<stage>` 的 `camera` 和上次设过的值相同，不算变化，所以不会重新设，相机停在关卡里最后跟随到的位置。levels-tsx 的标题状态场景里没有实体，看不出差别。如果你的菜单画面需要固定机位，就在关卡的 `<stage>` 里也写上 `camera`，这样两边的值不同，切回来时会重新设。

`<stage>` 的代码分在四个文件里，从写下标签到画面变化，按顺序是：

| 环节 | 位置 | 做了什么 |
| --- | --- | --- |
| 属性类型 | [types.ts `StageProps`](../js/runtime/src/world/types.ts#L73-L78) | TSX 里能写哪些属性，编辑器提示来自这里 |
| 求值 | [tree.ts `stage()`](../js/runtime/src/world/tree.ts#L349-L358) | 场景树求值时取出属性，一棵树只允许一个 |
| 登记与选择 | [world.ts `_applyMount`](../js/runtime/src/world/world.ts#L785-L795)、[`_stateStageId`](../js/runtime/src/world/world.ts#L400-L410)、[`get stage`](../js/runtime/src/world/world.ts#L420-L426) | 每个挂载各记一份；取当前生效的那份时，先找链上最深的状态，再退回游戏级 |
| 应用到画面 | [view.ts `_applyStage`](../js/runtime/src/world/view.ts#L276-L313)、[`normalizeSun`](../js/runtime/src/world/view.ts#L46-L50) | 每帧比较，值变了才设背景、重建太阳、摆相机；太阳的默认值在 `normalizeSun` 里 |

表现层每帧在 [view.ts:100](../js/runtime/src/world/view.ts#L100) 调一次 `_applyStage`，"只在值变化时应用"就是在这个函数里用 JSON 字符串比较实现的。

### 4.5 读数据文件与覆盖层

`s.data.load(path)` 读 `data/` 下的 JSON，泛型写法 `data.load<LevelData>('level.json')` 可以带类型。改了数据文件保存后会热重载。

挂载场景时，框架还会读 `data/overrides.json`。这是覆盖层：场景代码求值完之后，再按它给个别实体打补丁，不用改代码就能微调位置、颜色这类数值。格式是"挂载 id → key 路径 → 补丁"，挂载 id 见第 1 章，key 路径见 4.3：

```json
{ "game": { "coin:3": { "at": [2, 0.5, 1], "shape": { "color": "#ff0000" } } } }
```

这表示游戏级场景里 `coin:3` 这枚金币挪到 `[2, 0.5, 1]`，颜色改成红色。补丁里 `at`、`rot`、`scale`、`name`、`tags` 是整体替换；积木按字段合并，只改写到的字段；积木名后面写 `true` 表示加上这块积木（字段取默认值），写 `false` 或 `null` 表示去掉。路径对不上任何实体时会告警，通常是改了 key 之后忘了改覆盖层。

覆盖层一般不手写，而是用命令 `pot world set <key 路径> <补丁> [--mount game] [--save]` 改正在运行的世界。不带 `--save` 只改内存，刷新就没了；带 `--save` 才写进 `data/overrides.json`。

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

`on` 是事件名，`do` 是事件发生时执行的函数。`<rule>` 和实体一样跟着场景走：所在的场景层挂上时生效，层被删掉时规则也就没了。

`<rule>` 能写的属性就下面这些：

| 属性 | 必填 | 说明 |
| --- | --- | --- |
| `on` | 是 | 事件名。`touch`、`death`、`every` 三个是框架发的（5.2），其余是自定义事件，名字要是合法的标识符 |
| `do` | 是 | 处理函数，第一个参数总是 `w`，后面的参数随事件不同，见下表 |
| `a` | 否 | 过滤器，写 `tags` 里的名字、预制件名，或者预制件本身（5.3）。只对 `touch` 和 `death` 有用 |
| `b` | 否 | 过滤器，写法同 `a`。只对 `touch` 有用 |
| `seconds` | `every` 必填 | 间隔秒数，必须是正数。只对 `every` 有用 |
| `key` | 否 | 只影响 key 路径（4.3）。规则不对应实体，`map` 出来的规则不写 key 也不会告警，一般用不着 |

`do` 收到的参数：

| 事件 | 参数 | 例子 |
| --- | --- | --- |
| `touch` | `(w, a 侧实体, b 侧实体)` | `do={(w, p, c) => w.destroy(c)}` |
| `death` | `(w, 死掉的实体)` | |
| `every` | `(w)` | `do={(w) => { w.vars.lvlTime += 0.1 }}` |
| 自定义事件 | `(w, 载荷)`，载荷就是 `w.emit(name, payload)` 或按钮 `payload` 传的那个值 | `do={(w, p: { map: string }) => { w.vars.map = p.map }}` |

属性写在了不起作用的事件上，框架不会报错，只是忽略。比如给自定义事件写 `a`，并不会按实体过滤。同一个事件可以有多条规则，它们都会执行，互不影响。

### 5.2 三个内置事件

框架自己发出的事件只有三个。

`touch`：两个实体开始重叠时发出一次。两个实体都要挂 `trigger` 积木，形状取 `trigger` 的 `radius`（球）或 `box`（盒，半尺寸），会乘上实体的缩放。实体有 `body` 积木时改用 `body` 的形状。一直重叠着不会重复发，要分开之后再碰上才会再发。规则参数是 `(w, a, b)`。

`death`：一个实体被 `w.destroy` 之后，真正删除时发出。参数是 `(w, e)`，可以用 `a` 过滤是谁死了。`lifetime` 这类积木到时间删除实体，内部调的也是 `w.destroy`，同样会发。其他方式消失的实体不发 `death`：场景重新求值后不再出现的、切状态时被清理的、所在挂载被删掉的，都是直接移除。

`every`：定时触发，要写 `seconds`。框架把秒数换算成步数 `round(seconds / dt)`（至少 1 步），按全局步数取余来判断，所以第一次触发的时机不一定正好是挂上之后的整 `seconds` 秒。参数是 `(w)`。

```tsx
<rule on="every" seconds={1} do={(w) => { if (--w.vars.count <= 0) w.emit('go') }} />
```

除此之外的事件名都是自定义事件，名字必须是合法的标识符。

### 5.3 a 和 b 是过滤器，不是类型校验

`a`、`b` 的作用是筛选实体。可以写字符串，也可以写预制件。一个实体符合下面任一条件就算匹配：

- 它的 `tags` 里有这个名字；
- 它是这个预制件生成的，或者它的预制件通过 `is` 继承链继承了这个预制件。

hello-tsx 里 `a={Player} b={Coin}` 的意思是"玩家碰到金币时才执行"，场景里其他实体相互碰到不会进这条规则。写成 `a="player" b="coin"` 效果基本一样，因为这两个字符串既是预制件名，也分别在两个预制件的 `tags` 里。

`touch` 事件里两个实体的顺序是不确定的。框架会自动调换，保证传给 `do` 的第一个实体匹配 `a`、第二个匹配 `b`，所以 `(w, p, c)` 里的 `p` 一定是玩家，`c` 一定是金币。

用预制件当过滤器的另一个好处是 TypeScript 能推出参数类型，`c` 上能点出 `Coin` 的积木字段。

### 5.4 自定义事件从哪里来

| 来源 | 写法 | 说明 |
| --- | --- | --- |
| 模拟代码 | `w.emit(name, payload?)` | 积木 `step`、规则、`enter` 里都能调，事件进入本步的事件队列 |
| 界面按钮 | `<button emit="start" payload={...}>` | 点击后在下一步分发 |
| 界面代码 | `ui.emit(name, payload?)` | 同上，quiz-tsx 在输入框回车时调用，saltline 的菜单全用它 |
| 表现层 | `w.emitUI(name, payload?)` | 同上。fps 套件用它把表现层的射线命中结果送回模拟 |
| 套件 | 套件积木里 `w.emit` | 比如 fps 的 `gunFired`、`gunHit`，mech 的 `mechAlert`、`mechHurt` |

界面和表现层发出的事件不会立刻执行，而是作为下一步的输入，和按键一起采样，所以录像回放时也能复现。载荷要能序列化成 JSON。

一个事件被分发时，先执行所有 `on` 相同的 `<rule>`，再执行 `w.on` 注册的处理器（包括套件声明的 `on`），最后交给流程，按 3.3 的规则找状态切换。`touch` 和 `death` 不参与流程切换。

所以同一个事件既可以被规则处理，又可以触发切换。levels-tsx 的 `goal` 就是这样：`touch` 规则累计成绩后 `w.emit('goal')`，`play` 的 `on` 把 `goal` 映射到 `clear`。

`w.on(event, filter?, fn)` 是规则的代码版，返回一个取消函数。`touch` 和 `death` 可以带一个过滤器，写法同 `a`；`touch` 的处理函数收到 `(w, 匹配过滤器的实体, 另一个实体)`。

`w.on` 和 `<rule>` 的区别在于跟着谁走。`<rule>` 跟着场景挂载，挂载删掉规则就没了；`w.on` 跟着注册它的代码单元（插件文件），这个单元热重载或卸载时处理器自动移除，也可以随时调用返回的取消函数。每调用一次 `w.on` 就多一个处理器，所以要在插件加载时（`load` 或低层插件的 `apply`）注册一次，不要放在 `step` 或规则里反复调。示例游戏都没有直接用 `w.on`，套件声明的 `on` 就是框架替你用 `w.on` 注册的。

saltline 用一个带类型的小函数包装 `w.emit`，载荷写错时编译就会报错：

```ts
export function slEmit<K extends keyof SlEvents>(w: World, name: K, payload: SlEvents[K]) {
  w.emit(name, payload)
}
```

接收事件的规则集中写在 `Director` 组件里，套件事件和自己的事件放在一起：

```tsx
<rule on="mechAlert" do={alert} />
<rule on="gunFired" do={fired} />
<rule on="mechHurt" do={hurt} />
<rule on="slKill" do={kill} />
<rule on="slRadio" do={(w: World, text: string) => { /* 写进 w.vars.slHud */ }} />
<rule on="slSet" do={applySettings} />
```

### 5.5 用 every 轮询按键

规则没有"按键事件"，想在不写积木的情况下响应按键，levels-tsx 的做法是每步轮询一次：

```tsx
<rule on="every" seconds={1 / 60} do={(w) => {
  if (w.cmd().pressed('retry')) w.emit('retry')
  if (w.cmd().pressed('pause')) w.emit('pause')
}} />
```

`seconds={1 / 60}` 在默认步长下就是每步执行。把按键翻译成事件，交给 `on` 去切换状态。lobby-tsx 的 `live` 也是这么处理 Esc 的。

hello-tsx 换了一种做法：写一块 `pauseKey` 积木挂在玩家身上，在 `step` 里直接 `w.goto('paused')`。两种都行。注意暂停状态下 `step` 和 `every` 都不跑，所以暂停菜单里的"继续"只能靠界面按钮或界面代码发事件，saltline 就是在菜单代码里检测 Esc，再 `ui.emit('slResume')`。

### 5.6 事件处理的轮数上限

事件处理中可能又发出新事件，删除实体又会产生 `death`，这些会在同一步里继续处理。为了防止死循环，最多连续处理 8 轮，超出后剩余的事件会被丢弃，并打出一条错误日志。

### 5.7 实现在哪

`<rule>` 本身没有运行逻辑，求值后只是一条记录，由 world.ts 在合适的时机拿出来调用。想读源码的话，按下面的顺序看：

| 环节 | 位置 | 做了什么 |
| --- | --- | --- |
| 属性类型 | [types.ts `RuleProps`](../js/runtime/src/world/types.ts#L80-L87) | TSX 里能写哪些属性 |
| 求值与校验 | [tree.ts `rule()`](../js/runtime/src/world/tree.ts#L322-L347) | 检查事件名、`do`、`every` 的 `seconds`；把预制件过滤器换成预制件名，生成 `RuleSpec`。三个内置事件名写在 [tree.ts:59](../js/runtime/src/world/tree.ts#L59) |
| 登记 | [world.ts `_applyMount`](../js/runtime/src/world/world.ts#L785-L795) | 按挂载存进 `_rules`，挂载被删时规则跟着没了 |
| touch 的来源 | [world.ts `_detect`](../js/runtime/src/world/world.ts#L1490) | 每步收集带 `trigger` 的实体，找出新开始重叠的配对，生成 `touch` 事件 |
| every 的执行 | [world.ts:1445-1449](../js/runtime/src/world/world.ts#L1445-L1449) | 在一步的第 5 阶段直接调用，不经过事件队列 |
| 分发 | [world.ts `_dispatch`](../js/runtime/src/world/world.ts#L1294-L1326) | touch 按 `a`/`b` 过滤并调换参数顺序，death 按 `a` 过滤，自定义事件先跑规则、再跑 `w.on`、最后交给流程 |
| 过滤器匹配 | [world.ts `matches`](../js/runtime/src/world/world.ts#L1124) | 看 `tags` 和预制件的 `is` 继承链，5.3 节说的规则就在这里 |
| death 与轮数上限 | [world.ts `_drain`](../js/runtime/src/world/world.ts#L1463) | 处理事件队列和延迟销毁，删除实体时补发 `death`，超过 8 轮就丢弃 |

所以 every 和 touch 走的路不一样：every 规则在固定的阶段被逐条调用，不进事件队列，`w.on('every')` 也收不到；touch 和 death 进队列，和自定义事件一起由 `_dispatch` 分发。

上面的行号对应写这份文档时的代码，以后改动后可能会有偏移，按函数名搜索更可靠。

---

## 6. 一步之内发生了什么

模拟每一步按固定顺序执行：

1. 采样指令：读按键和轴，收下界面发来的事件。界面有焦点控件（比如正在输入框里打字）时，不采样键盘和轴；
2. 记下每个实体当前的位置和朝向，存进 `w.prev`，供表现层插值；
3. 按 `order` 从小到大，对每块积木执行它在所有实体上的 `step`。这一步里新生成的实体，下一步才开始执行 `step`；
4. 触发检测，产生 `touch`；
5. 执行到点的 `every` 规则；
6. 处理事件队列，顺序是界面事件、`touch`，然后是前面各阶段 `w.emit` 的事件；
7. 执行延迟销毁，产生 `death`。6 和 7 交替进行，直到没有新事件，最多 8 轮；
8. `tick` 加一，应用 `w.goto` 或事件请求的流程切换。

暂停状态下只做第 1 步、第 6 步和第 7 步，然后应用切换，`tick` 不变。

`w.destroy` 只是标记，实体要等到第 7 步才真正删除，所以销毁后本步里还能读到它。hello-tsx 在 `touch` 规则里先 `w.destroy(c)` 再 `w.count('coin')`，计数时已经不算被标记的那一个了。`w.query`、`w.count` 都会跳过已标记销毁的实体。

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
| `name` | 积木名，也就是在标签上写的属性名。必须是小写字母开头的驼峰，比如 `moveTank`；预制件名也是这个规则。和系统积木同名时，游戏登记的会覆盖系统的 |
| `about` | 一句话说明，检查器和报错里会显示 |
| `props` | 可配置的字段和默认值，实例上能覆盖的就是这些 |
| `state` | 运行时状态的初始值，不能在标签上配置，由积木自己维护 |
| `order` | 执行顺序，默认 0，越小越先。`init` 和 `step` 都按它排 |
| `init(me, e, w)` | 实体创建时立即调用一次，`w.spawn` 返回时已经执行完了 |
| `step(me, e, w)` | 每步调用 |
| `view` | 表现层钩子，见 7.3 |
| `native` | 原生实现（性能敏感的积木用，示例没用到） |

`step` 的三个参数：`me` 是这块积木在这个实体上的数据（`props` 合上 `state`），`e` 是实体本身，`w` 是世界。同一个实体上其他积木的数据在 `e.b` 里，saltline 的 `slControl` 就是通过 `e.b.moveFps.active` 去开关移动积木：

```ts
const slControl = defineBlock<typeof CONTROL_PROPS>({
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

它的 `order` 是 -1，保证在移动、开枪这些积木之前执行。落水救援 `slRescue` 的 `order` 是 1，排在移动之后，读到的是本步移动完的位置。导演 `slDirector` 的 `order` 是 10，排在所有战斗积木之后，看到的是这一步结算完的血量和位置。

### 7.2 积木的状态与 init

`state` 适合放那些需要跟着实体走、但不让外部配置的数据。导演用它缓存玩家实体的 id：

```ts
export const slDirector = defineBlock<typeof PROPS, { pid: number; bid: number }>({
  name: 'slDirector',
  order: 10,
  props: PROPS,
  state: { pid: -1, bid: -1 },
  init(me, _e, w) { /* 开局布置 */ },
  step(me, e, w) { /* 子阶段、中继、波次、撤离 */ },
  // view: { … }
})
```

两个泛型参数分别是 `props` 和 `state` 的类型。只有 `props` 时写一个就行，比如 `defineBlock<typeof CONTROL_PROPS>`。

`init` 在实体创建时执行一次。saltline 的导演实体没标 `keep`，每次进入 `title` 或 `play` 都会重建，`init` 就成了"开局布置"的地方。子状态之间切换时导演实体还在，`init` 不会再跑。

积木的数据都在世界数据里，存档、录像、热重载都会保留。所以 `step` 里不要把状态存在闭包或模块变量里。

### 7.3 表现层：view

`step` 跑在模拟里，要求确定性，不能碰渲染、声音。画东西、放声音放在 `view` 里：

| 钩子 | 时机 |
| --- | --- |
| `enter(me, e, ctx, w)` | 实体出现在画面上时，返回这个实体的表现对象（模型、灯光等），可以是一个，也可以是一组，不需要就不返回 |
| `update(me, e, objs, ctx, w)` | 每个渲染帧。`objs` 是 `enter` 返回的东西，统一成数组 |
| `exit(me, e, objs, ctx, w)` | 实体消失时，清理。`objs` 同上，框架会把它们从场景里移走 |
| `cost` | 启动时预热的权重，用于加载进度条 |

`ctx` 是低层的上下文（第 13 章），可以用 `ctx.scene`、`ctx.audio`、`ctx.clock` 等。saltline 的配乐积木 `slAudio` 只有 `view`，没有 `step`：

```ts
export const slAudio = defineBlock({
  name: 'slAudio',
  props: {},
  view: {
    enter(_me, e, ctx, w) {
      registerSfx(ctx as any)
      all.set(e.id, {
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
      stop(all.get(e.id)!)
    },
  },
})
```

`ctx.audio.loop` 返回一个句柄，可以 `set({ volume })` 调音量、`stop()` 停止。

表现层自己的状态（比如标题镜头走了几秒、渐黑程度）不该进存档，但又要跨帧保存。saltline 的做法是放在一个以 `w.registry` 为键的 `WeakMap` 里：

```ts
/** 按 w.registry 存：积木钩子与界面拿到的 World 是不同上下文的服务代理，registry 是同一个对象 */
const looks = new WeakMap<object, Look>()
function look(w: World): Look {
  let L = looks.get(w.registry)
  if (!L) looks.set(w.registry, (L = { /* … */ }))
  return L
}
export const directorFade = (w: World) => looks.get(w.registry)?.fade ?? 0
```

之所以用 `w.registry` 而不用 `w` 当键，是因为积木钩子、规则、界面拿到的 `w` 是不同的代理对象，只有 `registry` 在各处是同一个。导演的 `view.update` 算出渐黑程度，HUD 通过 `directorFade(w)` 读出来画。

表现层要实现插值平滑，可以用 `w.prev`（上一步的位置朝向）和 `ctx.clock.fixedAlpha`（当前帧在两步之间的位置）。topdown 套件的 `cameraFollow` 就是这么做的。

模拟改不了表现，表现也不该直接改模拟。表现层算出的东西要回到模拟，就用 `w.emitUI` 发事件（5.4）。

### 7.4 让 TSX 认识你的积木

自己写的积木要在 `defineGame` 的 `blocks` 里登记，运行时才认识。要让 TSX 在类型上也认识它（不报"属性不存在"，还能补全字段），需要扩展 `GameBlockProps`：

```ts
declare module '@pot/core' {
  interface GameBlockProps {
    slControl?: Partial<typeof CONTROL_PROPS> | boolean
    slRescue?: Partial<typeof RESCUE_PROPS> | boolean
  }
}
```

类似的还有 `GameBlockData`（让 `e.b.xxx` 有类型，可以配合 `BlockMe<typeof 积木>` 使用）和 `GameVars`（让 `w.vars` 有类型）。示例里简单的游戏没写这些声明，只是类型上宽松一些。

### 7.5 系统积木

不需要任何套件就能用的积木：

| 积木 | 字段（默认值） | 作用 |
| --- | --- | --- |
| `shape` | `kind`（cube，可选 cube、sphere、plane、cylinder、capsule、quad，或 `mesh:模型名`）、`color`（`'#ffffff'`）、`scale`（1，可写数字或 `[x, y, z]`） | 画一个基本形状 |
| `spin` | `speed`（90，度每秒） | 绕 y 轴转 |
| `trigger` | `radius`（0.5）、`box`（null，半尺寸 `[x, y, z]`） | 参与 `touch` 检测 |
| `lifetime` | `seconds`（2） | 到时间自动销毁 |
| `projectile` | `speed`（10）、`dir`（`[0, 0, 1]`，内部会归一化） | 沿方向飞行 |
| `light` | `color`（`'#ffffff'`）、`intensity`（1）、`range`（10） | 点光源 |
| `body` | `shape`（box，可选 box、sphere、capsule）、`size`（`[1, 1, 1]`，全长）、`radius`（0.5）、`height`（2，胶囊总高）、`center`（`[0, 0, 0]`，相对实体的偏移）、`layer`（`'default'`）、`solid`（true） | 碰撞体，供 `w.move`、`w.raycast`、`w.overlap` 使用 |

`body` 的形状是轴对齐的，不随实体旋转，但会乘上实体的 `scale`。`solid: false` 的碰撞体不会挡住 `w.move`，但射线、重叠检测和 `touch` 仍然算它，适合做感应区。

`shape` 里的 `scale` 只缩放画出来的形状，实体的 `scale` 还会影响 `trigger` 的大小。lobby-tsx 的旗杆用的是 `shape: { kind: 'cylinder', scale: [0.3, 1.5, 0.3] }`。

hello-tsx 的玩家 `trigger: { radius: 0 }`，半径为 0 的球。它和金币（半径 0.8）的距离小于 0.8 就算碰上。levels-tsx 的危险地砖用了 `trigger: { box: [0.5, 10, 0.5] }`，一个很高的盒子，玩家站在上面肯定会碰到。

---

## 8. 预制件（definePrefab）

```ts
const Player = definePrefab('player', { tags: ['player'], shape: { kind: 'cube', color: '#4fc3f7' }, moveTopdown: true, trigger: { radius: 0 } })
```

第一个参数是预制件名，第二个参数和实体标签的属性写法相同：`tags` 加上若干积木。还可以写 `is: '其他预制件名'` 继承另一个预制件，规则的过滤器会顺着继承链匹配。

预制件有三种用法：

- 当标签：`<Player at={...} />`；
- 当过滤器：`<rule a={Player}>`。`w.query`、`w.count` 只收字符串，写 `tags` 里的名字或预制件名；
- 运行中生成：`w.spawn(Player, { at })` 或 `w.spawn('player', { at })`。

在场景里直接用过的预制件会自动登记，`w.spawn` 传预制件句柄时也会自动补登记。只用字符串名 `w.spawn`、又从没在场景里出现过的预制件，要么写进 `defineGame` 的 `prefabs`，要么来自套件。saltline 生成敌人用的就是 mech 套件的预制件名：

```ts
return w.spawn(type, { at: [...pos], mechFoe: { pursuit, ...mechFoe }, ...rest })
```

`type` 是 `'gull'` 或 `'hound'`。`w.spawn` 的第二个参数和实体标签的属性一样，可以写 `at`、`rot`、`scale`、`name`、`tags` 和积木覆盖。

---

## 9. World 速查

积木、规则、`enter`、`exit`、界面拿到的都是同一套 `World` 接口。

| 属性 | 说明 |
| --- | --- |
| `w.dt` | 固定步长（秒），默认 1/60 |
| `w.tick` | 已走的步数，暂停状态下不增加 |
| `w.time` | `tick * dt` |
| `w.vars` | 游戏变量、套件变量、状态变量 |
| `w.flow` | 当前流程状态，见 3.11 |
| `w.overlayActive` | 是否处于暂停状态 |
| `w.registry` | 积木和预制件的登记表，也是表现层缓存的键 |
| `w.prev` | 上一步每个实体的 `{ pos, rot }`，插值用 |
| `w.view` | 表现层的部件登记（`bindPart`、`partOf`），让射线命中的模型部件能找回所属实体，套件用，一般游戏用不到 |

| 方法 | 说明 |
| --- | --- |
| `w.cmd(e?)` | 本步指令：`axis(name)` 取轴，`down(action)` 是否按住，`pressed(action)` 是否刚按下。参数 `e` 目前不起作用 |
| `w.rand()`、`w.rand(min, max)` | 确定性随机数，录像回放结果一致。模拟里不要用 `Math.random` |
| `w.spawn(prefab, props?)` | 生成实体，返回实体数据 |
| `w.destroy(e 或 id)` | 标记销毁，本步末尾生效 |
| `w.get(id)` | 按 id 取实体 |
| `w.query(filter?)`、`w.count(filter?)` | 按 `tags` 或预制件名查找、计数 |
| `w.matches(e, filter)` | 判断实体是否匹配过滤器 |
| `w.move(e, mover, options?)` | 按 `body` 做带碰撞的移动，见下文 |
| `w.raycast(from, dir, max?, { layers, ignore, solid })` | 射线检测，打中返回 `{ point, normal, dist, entity }`，没打中返回 `null` |
| `w.overlap(shape, at, options?)` | 区域检测，`shape` 是 `{ kind: 'sphere', radius }` 或 `{ kind: 'box', size }`，返回重叠的实体 |
| `w.on(event, filter?, fn)` | 注册事件处理，返回取消函数 |
| `w.emit(name, payload?)` | 发事件，本步处理 |
| `w.emitUI(name, payload?)` | 从界面或表现层发事件，下一步处理 |
| `w.goto(name, params?)` | 切换流程状态，见 3.6 |

`w.move` 是给角色用的移动：`mover` 是 `{ vel: [x, y, z], grounded }`，函数按 `vel` 和步长移动 `e.pos`，撞墙、落地时会顺带改 `vel` 和 `grounded`，所以 `mover` 要跨步保存，一般放在积木的 `state` 里。`options` 可以写 `radius`、`height`（角色的碰撞大小）、`stepUp`（能直接迈上去的台阶高度）、`dt`、`layers`（只和哪些层的 `body` 碰撞）、`ground: { y, maxX? }`（一块无限大的水平地面，写了 `maxX` 就只在 `x <= maxX` 处存在）。返回 `{ grounded, landed, hitWall, hitCeiling }`，`landed` 表示这一步刚落地。

实体数据 `EntityData` 的字段：`id`、`prefab`、`name`、`tags`、`pos`、`rot`、`scale`、`b`（各积木的数据，`e.b.health.hp` 这样取），以及框架内部使用的 `mount`、`path`、`spawn`、`scope`。`pos`、`rot` 可以直接改，levels-tsx 踩到地砖时就是 `p.pos = [0, 0.5, -5]` 把玩家送回起点。

`w.query` 每次都要遍历全部实体。saltline 港区有几百个碰撞盒，所以它用 `findPlayer` 缓存了玩家 id，先 `w.get` 试一下，失效了再 `w.query`。

---

## 10. 按键与触屏（controls）

### 10.1 动作和轴

代码里不直接问"W 键按下了没有"，而是问"前进动作按下了没有"。`controls` 负责把物理按键映射到动作名和轴名：

```tsx
controls: { actions: { pause: 'escape' } },
```

默认映射是：

```ts
axes:    { move: 'move', look: 'look' }      // move 是 WASD、方向键、摇杆；look 是鼠标移动
actions: { jump: ['space'], fire: ['mouse0'] }
```

动作的值可以写一个键名，也可以写一个数组表示多个键都行，比如 levels-tsx 第三关的 `left: ['a', 'leftarrow']`，A 键和左方向键都算。注意动作名和键名是两回事：`left` 是动作名，`'leftarrow'` 才是键名。在代码里用 `w.cmd().down('left')` 判断是否按住，用 `pressed` 判断是否刚按下；轴用 `w.cmd().axis('move')`，返回 `{ x, y }`。

键名沿用 Unity KeyCode 的名字，不区分大小写，习惯写小写：字母就是 `'a'`；数字是 `'alpha1'`，直接写 `'1'` 也行；常用的有 `'space'`、`'escape'`、`'return'`（回车）、`'tab'`、`'leftshift'`；方向键是 `'uparrow'`、`'downarrow'`、`'leftarrow'`、`'rightarrow'`，不能简写成 `'left'`、`'up'`。鼠标键是 `'mouse0'`（左）、`'mouse1'`（右）、`'mouse2'`（中）。写错的键名不会报错，只是永远按不下。

映射按层合并：默认值、套件、游戏、链上各状态，最后是暂停状态。后面的覆盖前面的同名项。

屏蔽的写法：轴映射成空字符串 `''`，这个轴就一直是 0；动作映射成空数组 `[]`，这个动作就永远不算按下。levels-tsx 和 lobby-tsx 的开场倒计时都靠它禁止移动：

```tsx
controls: { axes: { move: '' } },
```

界面上有控件获得焦点（比如在输入框里打字）时，模拟不采样任何键盘和轴，免得一边打字一边走路。

### 10.2 触屏

`controls.touch` 配置手机上的虚拟摇杆和按钮：

| 字段 | 说明 |
| --- | --- |
| `show` | `'lock'`（默认，游戏请求锁定鼠标时显示）、`'always'`、`'never'` |
| `stick` | 浮动摇杆 `{ zone, range, sprint }`，`false` 关闭。`zone` 是屏幕左侧多宽（屏宽比例，默认 0.5），`range` 是推满要拖多少像素（默认 58），`sprint` 是推到底时按住的动作 |
| `look` | 空白处拖动转视角的灵敏度，默认 0.1，0 关闭 |
| `buttons` | 按名字定义按钮，多层配置按名字合并，写 `null` 删掉 |

按钮的字段：

| 字段 | 说明 |
| --- | --- |
| `action` | 按下时等于按住这个动作的第一个键 |
| `key` | 直接给键名 |
| `label` | 按钮上的字 |
| `at` | 按钮中心坐标，负数表示从右边、下边往回量 |
| `size` | 直径或边长，默认 64 |
| `shape` | `'circle'`（默认）或 `'square'` |
| `textSize` | 字号，默认 12 |
| `toggle` | 点一下按住，再点一下松开（fps 套件的开镜用这个） |
| `look` | 按住按钮拖动时同时转视角 |
| `hidden` | 默认不显示，由界面代码 `ui.input.touchButton(名字, true)` 打开 |

levels-tsx 第三关是顶视角游戏，不锁鼠标，所以写 `show: 'always'`，关掉摇杆，换成四个方向按钮：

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

saltline 在 fps 套件的按钮之外加了两个。交互按钮平时隐藏，靠近中继时由菜单代码打开；暂停按钮直接给 `key: 'escape'`，按下等于按 Esc：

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

`ui(w, ui)` 每帧调用一次，返回一棵界面树。它是即时模式的：不用管创建和销毁，每帧按当前数据描述界面长什么样就行。

第二个参数 `ui` 的字段：

| 字段 | 说明 |
| --- | --- |
| `ui.width`、`ui.height` | 屏幕尺寸 |
| `ui.local` | 界面自己的状态，见 11.5 |
| `ui.emit(name, payload?)` | 发事件，下一步在模拟里分发 |
| `ui.focused` | 当前获得焦点的控件的 key 路径 |
| `ui.draw` | 底层绘制服务，和 `<canvas>` 拿到的是同一个 |
| `ui.input` | 输入服务，见 11.6 |
| `ui.audio` | 声音：`play(clip, { volume, pitch })`、`loop`、`volume` |
| `ui.data` | 读数据文件 |

`ui.data.load` 每次调用都会重新解析文件，而界面每帧都在调。示例里都会自己缓存一份：

```ts
// lobby-tsx
let MAPS: Record<string, MapDef> | undefined
const maps = (data: { load(path: string): any }): Record<string, MapDef> => (MAPS ??= data.load('maps.json'))

// saltline hud.tsx
let cached: { tuning: any; points: ReturnType<typeof levelPoints> } | undefined
// …
return (cached ??= { tuning: ui.data.load('tuning.json'), points: levelPoints(ui.data.load<LevelData>('level.json')) })
```

quiz-tsx 没缓存，题目少，也能接受。

界面怎么按状态分层，在 3.10 讲过。hello-tsx 和 quiz-tsx 只写了游戏级 `ui`，在里面按 `w.flow.state` 分支；levels-tsx 和 lobby-tsx 把界面拆到各个状态上；saltline 只写了游戏级 `ui`，再交给 `Hud` 和 `Menu` 两个函数组件，各自按 `phaseOf(w)` 决定画什么。

### 11.2 标签

容器：

| 标签 | 说明 |
| --- | --- |
| `<column>` | 竖向排列 |
| `<row>` | 横向排列 |
| `<panel>` | 带背景的竖向容器，默认 `pad` 12、`gap` 8、背景 `#1a1d26e6`、圆角 8 |
| `<scroll>` | 可滚动的竖向容器，`h` 必填，支持滚轮和拖动 |

内容：

| 标签 | 主要属性 |
| --- | --- |
| `<text>` | `size`（默认 16）、`color`、`bold`、`weight`、`spacing`（字距，单位 em）、`shadow`、`wrap`（自动换行，需要宽度）、`align` |
| `<button>` | `emit`、`payload`、`onPress`、`onHover`、`disabled`；样式有 `size`、`bold`、`weight`、`spacing`、`shadow`、`color`、`hoverColor`、`bg`、`hoverBg`、`border`、`radius`。默认 `pad` 是 `[8, 16]`，背景 `#3a7bd5`，圆角 6，没写 `hoverBg` 时悬停叠一层白 |
| `<bar>` | 进度条：`value`、`max`（默认 1）、`color`（默认 `#4caf50`）、`bg`、`radius`，默认 120×10 |
| `<image>` | `src`、`fit`（fill、contain、cover）、`tint`、`radius` |
| `<input>` | 单行输入框，受控：`value`、`onChange`、`onSubmit`、`placeholder`、`max`、`size`、`bold`、`color`、`bg`、`radius`，默认宽 200 |
| `<slider>` | 滑块：`value`、`min`、`max`、`step`、`onChange`、`disabled`、`color`、`bg`、`knob`，默认 200×20 |
| `<canvas>` | 自己画：`draw(d, box)`，见 11.4 |

`border` 可以写颜色，也可以写 `{ color, width }`。

### 11.3 布局属性

所有标签都能用的：

| 属性 | 说明 |
| --- | --- |
| `key` | 身份，列表里要写，焦点和滚动位置按 key 路径记 |
| `at` | 放在屏幕哪里，只对最外层节点有效。可以写九宫格名（`center`、`top-left`、`top-right` 等），也可以写像素坐标 `[x, y]` |
| `w`、`h` | 宽高，像素或百分比字符串 `'100%'` |
| `grow` | 在父容器里分剩余空间 |
| `pad` | 内边距：一个数、`[上下, 左右]` 或 `[上, 右, 下, 左]` |
| `hidden` | 隐藏，不占位置 |
| `opacity` | 透明度，会乘到所有子节点上 |

容器还有：`gap` 子节点间距；`align` 交叉轴对齐，取 start、center、end、stretch；`justify` 主轴分布，取 start、center、end、between。

几个常见组合：

```tsx
// quiz-tsx：题号和名字分在两头
<row justify="between">
  <text color="#ffffffaa">第 {i + 1} / {qs.length} 题</text>
  <text color="#ffffffaa">{w.vars.name}</text>
</row>

// quiz-tsx：选项按钮拉满宽度
<column gap={8} align="stretch">
  {q.options.map((o, k) => <button key={k} emit="answer" payload={{ choice: k }} bg="#2d4a7a">{'ABCD'[k]}. {o}</button>)}
</column>

// saltline：盖满全屏的渐黑层
{fade > 0.001 && <panel at={[0, 0]} w={W} h={H} bg={C.ink} radius={0} pad={0} opacity={fade} />}

// saltline：标题页内容贴底
<column at={[0, 0]} w={W} h={H} justify="end" pad={[0, x, H - bottom, x]} opacity={a}>
```

hello-tsx、levels-tsx、lobby-tsx 都定义了一个 `Menu` 函数组件，把居中面板和标题包起来，界面里就能写 `<Menu title="暂停">...</Menu>`。函数组件在界面里的用法和场景里一样。

### 11.4 canvas 与绘制方法

标签拼不出来的东西（准星、罗盘、进度环、渐变）用 `<canvas>` 自己画。`draw` 收到绘制服务 `d` 和这块区域 `b`（`{ x, y, w, h, alpha }`，`alpha` 是累乘后的透明度）：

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
| `gradient(x, y, w, h, stops, { angle, alpha, radius })` | 线性渐变，`angle` 取 0、90、180、270 |
| `line(x1, y1, x2, y2, color, width, alpha)` | 线段 |
| `arc(cx, cy, r, color, thickness, start, sweep, alpha)` | 圆弧，0 度朝上，顺时针 |
| `text(s, x, y, { size, color, bold, weight, spacing, shadow, wrap, align, valign, w, h, alpha })` | 文字 |
| `measure(text, size, font?, spacing?)` | 量文字尺寸，返回 `{ width, height }` |
| `image`、`clip`、`unclip`、`hex` | 图片、裁剪、颜色换算 |

saltline 的标题页背景就是两层渐变：

```tsx
d.gradient(0, 0, W, H, [['rgba(6,8,10,.7)', 0], ['rgba(6,8,10,0)', 0.46]], { angle: 0, alpha: a })
d.gradient(0, 0, W, H, [['rgba(6,8,10,.82)', 0], ['rgba(6,8,10,.5)', 0.38], ['rgba(6,8,10,0)', 0.72]], { angle: 90, alpha: a })
```

fps 套件在 `@pot/kit/fps/hud` 里提供了现成的 `drawCrosshair`、`drawCompass`，saltline 的准星和罗盘直接用了它们。

### 11.5 交互、焦点和 ui.local

界面可以全键盘操作。Tab 和 Shift+Tab 在可交互控件之间切换焦点，上下方向键也能移动焦点。不在输入框里时，左右方向键也移动焦点。焦点在滑块上时，左右方向键按 `step` 调值。Enter 或空格激活按钮，Esc 清除焦点。quiz-tsx 底部那行"Tab / 方向键选择，Enter 确认"说的就是这个。

按钮有两种响应方式：`emit` 加 `payload` 发事件给模拟，`onPress` 直接执行一个函数（通常是改 `ui.local`，或者自己调 `ui.emit`）。`onHover` 在鼠标移上去时调用，saltline 用它放一声轻响。

`ui.local` 存放界面自己的状态：输入框里的文字、当前打开的面板之类。它保存在状态服务里，热重载时保留，但不进录像，也不影响模拟。焦点和滚动位置也存在这里，键以 `$` 开头。

`ui.local` 和 `w.vars` 怎么选：只影响界面怎么显示、回放时不需要复现的，放 `ui.local`；会影响玩法的（分数、选的地图、设置里的灵敏度），放 `w.vars`，而且要通过发事件在模拟里改，不要在界面代码里直接赋值。

quiz-tsx 的输入框是一个典型的受控组件，值放在 `ui.local.name`：

```tsx
<input w="100%" value={ui.local.name ?? ''} max={12} placeholder="你的名字"
  onChange={(v) => { ui.local.name = v }}
  onSubmit={(v) => { if (v.trim()) ui.emit('start', { name: v.trim() }) }} />
<button emit="start" payload={{ name }} disabled={!name}>开始</button>
```

回车时 `onSubmit` 调 `ui.emit('start', { name })`，和点按钮效果一样。载荷成为 `quiz` 状态的参数，`quiz` 的 `enter` 从 `w.flow.params.name` 读出名字。

saltline 用 `ui.local.panel` 记住当前打开的是设置、操作说明还是项目介绍面板。设置面板的滑块改了值就发 `slSet` 事件：

```tsx
<slider w={cw} h={20} value={value} min={min} max={max} color={C.signal} bg={C.steel + '59'} knob={C.bone} onChange={set} />
```

### 11.6 ui.input：鼠标锁定与 Esc

`ui.input` 是底层输入服务，界面代码可以直接查按键（这和模拟里的 `w.cmd()` 不同，不经过动作映射，也不进录像）：

| 方法 | 说明 |
| --- | --- |
| `key(name)`、`pressed(name)`、`released(name)` | 按住、刚按下、刚松开 |
| `axis(name)` | 轴 |
| `cursor()`、`cursor(locked)` | 查询或设置鼠标锁定 |
| `focused()` | 窗口是否有焦点 |
| `touchControls`、`touching`、`touchButton(name, visible)` | 触屏相关 |
| `mouse`、`screen`、`wheel`、`text` | 鼠标位置、屏幕信息、滚轮、本帧输入的文字 |

第一人称游戏需要在战斗时锁定鼠标，菜单里放开；按 Esc 或者窗口失去焦点要暂停。saltline 的 `Menu` 开头就做这件事：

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

为什么放在界面里而不是写成积木：暂停期间模拟冻结，积木的 `step` 不跑，只有界面每帧都在执行，"暂停中按 Esc 继续"只能在这里检测。触屏的暂停按钮配的是 `key: 'escape'`，所以也走这段逻辑。

---

## 12. 套件（kits）

### 12.1 套件是什么

套件是一包可复用的积木、预制件、按键、变量和事件处理，用 `defineKit` 定义：

| 字段 | 说明 |
| --- | --- |
| `name`、`about` | 名字、说明 |
| `blocks`、`prefabs` | 带来的积木和预制件 |
| `controls` | 默认按键，叠在框架默认值之上、游戏之下 |
| `vars` | 套件变量，并进 `w.vars` |
| `on` | 事件处理，相当于对每个事件调一次 `w.on` |
| `requires` | 依赖的其他套件 |

游戏在 `kits` 里列出用到的套件。套件积木直接写在标签上就能用，函数和类型从套件模块导入。

### 12.2 topdown

hello-tsx、levels-tsx、lobby-tsx 用到。

`moveTopdown { speed: 5 }` 读 `move` 轴，x 对应世界 x，y 对应世界 z，适合俯视角移动。

`cameraFollow { offset: [0, 12, -10] }` 让相机跟着实体。它只有表现层，在 `view.update` 里用 `w.prev` 和 `ctx.clock.fixedAlpha` 插值出平滑的位置，再设置相机的 `position` 和 `lookAt`。

### 12.3 fps

saltline 用到。第一人称射击的玩法部分，与画面无关：

- `moveFps` 走、跑、蹲、跳和碰撞，`cameraFps` 第一人称相机，`health` 生命与回血，`gunFps` 射击规则（弹匣、射速、散布、后坐、开镜、换弹），`feedbackFps` 迈步、落地、受伤的计数与镜头震动；
- `aiChase`、`aiPatrol` 是简单的敌人行为，saltline 没用；
- `damage(w, e, n, from)` 扣血函数，saltline 的落水救援调用了它；
- `gunFps` 开枪时发出 `gunFired`，命中时发出 `gunHit`。套件自己的 `on` 处理 `gunReport`、`damaged`；
- 按键：`jump` 空格、`sprint` 左 Shift、`crouch` C 或左 Ctrl、`fire` 左键、`aim` 右键、`reload` R；
- 触屏：`show: 'lock'`，摇杆 `{ zone: 0.45, range: 58, sprint }`，按钮有开火、开镜（`toggle`）、换弹、跳跃；
- `@pot/kit/fps/hud` 提供 `drawCrosshair`、`drawCompass`、`crosshairGap`。

saltline 的玩家把这些积木全挂上，再用自己的 `slControl` 按阶段去开关它们的 `active`（7.1）。

### 12.4 realistic

saltline 用到。写实画面与声音：

- `atmosphere`：天空、雾、光照、后处理，`preset` 有 dusk、overcast、night，saltline 用的是黄昏；
- `weather`：雨、雨声、闪电和雷声；
- `beacon`：地面光圈、光柱和点光，状态 `on` 由游戏写，saltline 的撤离点在三处中继全部切断后点亮；
- `surface`：表面材质；
- `viewGun`：第一人称手和枪、枪口火焰、曳光、弹孔；`viewFeedback`：脚步声、受伤声、受伤红边、开镜后处理；
- `registerSfx(ctx)` 登记合成音效，`sfx(name)` 取音效；`setGunEnv(world, env)` 设置子弹打到不同表面时的效果；
- 变量 `renderQuality`，saltline 改画质设置时写它；
- 子路径模块：`@pot/kit/realistic/math`（`formatTime`、`catmull`、`dist2d` 等）、`@pot/kit/realistic/layers`（`MAP_LAYER`、`ENEMY_LAYER` 等碰撞层）、`@pot/kit/realistic/sfx`。

### 12.5 harbor

saltline 用到，依赖 realistic。港口这张地图：

- `<Harbor tex>` 组件，放在场景里就是整座港区（集装箱、起重机、货轮、仓库、海面、碰撞盒）；
- `harborLook`、`harborStatics` 积木；
- `harborGunEnv()` 给 `setGunEnv` 用，打到海里溅水花，打到集装箱出火花；
- 变量 `harborRelays`，导演把中继的状态写进去，地图上的中继模型跟着变；
- `@pot/kit/harbor/physics` 导出 `harborGround()`，给出地面、海面高度和出界范围。

### 12.6 mech

saltline 用到，依赖 fps 和 realistic。机械敌人：

- 积木 `mechFoe`（通用的感知、巡逻、交战）、`mechGull`（飞鸥）、`mechHound`（猎犬）、`mechBolt`（光弹）、`mechBoom`（爆炸）；
- 预制件 `gull`、`hound`、`bolt`、`boom`，saltline 用 `w.spawn('gull', {...})` 生成；
- 变量 `mechFrozen`（冻结所有敌人）、`mechHostile`（是否敌对）、`mechTokenGap`（攻击令牌间隔）；
- 套件的 `on` 处理 fps 的 `gunHit`、`gunFired`，用来判定命中和"听到枪声"；
- 发出 `mechAlert { entity, pos }`（发现玩家）和 `mechHurt { entity, kind, weak, killed, pos, damage, by }`（被打中）；
- 导出函数 `mechClear`（清场）、`mechHit`、`mechHear`。

saltline 的 `Director` 用 `<rule on="mechAlert">` 和 `<rule on="mechHurt">` 接这两个事件，转成自己的提示和战绩。

---

## 13. 低层写法：hello 与 shaders

`games/hello` 和 `games/shaders` 没用 `defineGame`，而是直接写插件。高层写法底下就是这一层，积木的 `view` 钩子拿到的 `ctx` 也是它。

一个插件导出 `name` 和 `apply(ctx, config)`：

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

`ctx.use(name, config)` 启用另一个插件并传配置。

需要跨热重载保留的数据用 `ctx.state.define` 声明，其他插件用 `ctx.state.get` 读：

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

`coins.ts` 用 `ctx.data.load<Level>('coins.json')` 读数据，在 `update` 里自己算距离、`coin.destroy()`，用 `ctx.logger('coins').info(...)` 打日志。和 hello-tsx 对比一下就能看出高层写法省了什么：碰撞检测、实体对比、状态保存都由框架代劳了。

低层常用的接口：

| 接口 | 说明 |
| --- | --- |
| `ctx.scene.background(color)` | 背景色 |
| `ctx.scene.light({ type, rotation, intensity, shadows })` | 灯光，`shadows: 'soft'` 开软阴影 |
| `ctx.scene.sky({ zenith, horizon, ground, reflection, ambient })` | 渐变天空，可用作反射和环境光 |
| `ctx.scene.spawn({ shape, name, position, scale, color })` | 生成物体，返回的对象可以改 `position`、`rotation`，调 `destroy()`、`shader()` |
| `ctx.scene.camera` | 相机：`position`、`rotation`、`lookAt()` |
| `ctx.scene.view({ fov })` | 视野 |
| `ctx.gfx.shader({ vertex, fragment })`、`ctx.gfx.supported` | 运行时着色器 |
| `ctx.audio.play`、`loop`、`volume` | 声音 |
| `ctx.clock.frame`、`time`、`fixedAlpha` | 帧号、时间、固定步之间的插值系数 |
| `ctx.input.axis(name)` | 输入 |
| `ctx.on('update', (dt, time) => {})` | 每帧回调 |
| `ctx.state.define`、`ctx.state.get` | 可保存的状态 |
| `ctx.data.load` | 读数据 |
| `ctx.logger(name)` | 日志，`info`、`warn` |

shaders 示例演示了运行时着色器。着色器文件放在 `data/shaders` 下，改了保存就热重载：

```ts
const water = gfx.shader({ fragment: 'shaders/water.frag' })
scene.spawn({ shape: 'plane', name: 'water', scale: 1.2, position: [0, 0, 0] })
  .shader(water, { blend: 'alpha', uniforms: { uShallow: '#5fd0c8', uDeep: '#0b3c66' } })

const holo = gfx.shader({ fragment: 'shaders/holo.frag' })
scene.spawn({ shape: 'sphere', name: 'holo', position: [-2.2, 1, 0.5], scale: 1.6 })
  .shader(holo, { blend: 'add', uniforms: { uColor: '#40c0ff' } })

const wobble = gfx.shader({ vertex: 'shaders/wobble.vert', fragment: 'shaders/clay.frag' })
```

`blend` 可以是 `'alpha'`（半透明）或 `'add'`（叠加发光），不写就是不透明。`uniforms` 里的颜色字符串会自动转成向量。平台不支持时 `gfx.supported` 为假，示例会打一条警告。

saltline 的导演在 `view` 里直接用了这一层：标题画面的巡游镜头改 `ctx.scene.camera`，调 `ctx.scene.view({ fov })` 收窄视野，切断中继时 `ctx.audio.play(sfx('cut'))`。

---

## 14. 回到最初的几个问题

hello-tsx 的 `play: { on: { pause: 'paused', allCoins: 'over' }, enter: ... }` 怎么理解？

理解是对的：`flow` 是状态机，`on` 是"在这个状态下收到某事件就切到某状态"，`enter` 是进入时的回调。状态上能写的还有 `exit`、`pause`、`scene`、`ui`、`controls`、`vars`、`states`、`start`，见 3.2。钩子只有 `enter` 和 `exit`。

`pause: true` 有什么用？

把这个状态变成暂停状态：它盖在原状态上，原状态不退出、场景不重建，整个模拟冻结，只处理事件。从它回去时可以写 `'^'` 回到原状态。hello-tsx 写的是 `resume: 'play'`，因为下面正好就是 `play`，而且没带参数，框架也按恢复处理。详见 3.7。

`<rule on="touch" a={Player} b={Coin}>` 里的 `Player` 和 `Coin` 是用来校验类型的吗？

不是。它们是过滤器：只有一个匹配 `Player`、一个匹配 `Coin` 的两个实体碰上，这条规则才执行，并且保证 `do` 的参数顺序和 `a`、`b` 对应。写成字符串 `'player'`、`'coin'` 也行。TypeScript 能借此推出参数类型，算是附带的好处。详见 5.3。

`touch` 是谁发出的？还有哪些内置事件？

框架每步做一次触发检测，两个都挂了 `trigger` 的实体开始重叠时发出 `touch`。内置事件一共三个：`touch`、`death`（实体被删除时）、`every`（定时）。其他事件都是游戏或套件自己发的，比如 `allCoins` 就是 hello-tsx 的规则里 `w.emit` 的。详见 5.2 和 5.4。

saltline 的 `playing: {}` 是空的，父级的 `on` 对所有子状态都有效吗？

有效。事件从当前最深的状态往上找，第一个写了这个事件的状态说了算。`playing` 没写，就用 `play` 的。详见 3.3。

`intro`、`playing`、`dead`、`complete` 之间看不到迁移，是代码触发的吗？

是。导演积木 `slDirector` 在 `step` 里根据开场计时、血量、是否到达撤离点，调用 `w.goto('play.' + phase)` 切换。`w.goto` 不需要 `on` 里有对应条目。进入 `play` 时，因为 `start: 'intro'`，自动落到 `play.intro`。详见 3.5 和 3.6。

---

## 15. 示例用到的东西在哪一节

hello-tsx：`defineGame` 的 `kits`、`vars`、`blocks`、`controls`、`flow`、`scene`、`ui`（2）；`on`、`enter`（3.1、3.2）；`pause: true` 和 `resume: 'play'` 的恢复（3.7）；`definePrefab`（8）；`defineBlock` 加 `w.cmd().pressed`、`w.goto`（3.6、7.1、9）；`<Player pauseKey />` 给实例加积木（4.1）；`s.state` 条件场景（4.2）；`s.data.load` 和 `key={i}`（4.3、4.5）；`<stage>` 的 `sun`、`camera`（4.4）；`<rule on="touch">`、`w.destroy`、`w.count`、`w.emit`（5、6）；`Menu` 函数组件、`<panel at="center">`、`<button emit bg>`、`<row at="top-left">`（11）；topdown 的 `moveTopdown`（12.2）；系统积木 `shape`、`trigger`、`spin`（7.5）。

levels-tsx：`tank` 积木的 `props`、`w.cmd(e).down`、改 `e.rot`（7.1、9）；`trigger: { box }`（7.5）；`cameraFollow`（12.2）；`level()` 模板与 `FlowStateDef`、`PotChild` 类型（3.10）；状态自带 `vars`、`controls`、`scene`、`ui`，以及状态变量和游戏变量的区别（3.10）；`on: { retry: 'level1' }` 的重新进入（3.9）；三关同名子状态的就近解析（3.4）；`intro` 的按键屏蔽（10.1）；`every` 计时与轮询按键（5.2、5.5）；`clear`、`paused` 两个暂停状态和 `'^'`（3.7）；`{...L.mover}` 展开积木（4.1）；`extra()` 里带坐标 key 的地砖和改 `p.pos` 的规则（4.3、9）；游戏级 `<stage>` 当常驻层（4.4）；`w.flow.path` 判断（3.11）；`<text at="top-right">`（11.3）；`title` 的 `enter` 和跳关事件（3.2）；第三关的触屏配置（10.2）。

lobby-tsx：模块级缓存读数据（11.1）；`botRun` 积木里的 `w.flow.path.includes` 和 `w.query('flag')[0]`（3.11、9）；`<button emit payload>` 载荷变参数（3.8）；父状态 `lobby` 的 `start`、常驻规则和顶栏（3.5）；`room` 里 `start: 'match'` 向外解析（3.4）；`match` 的 `enter` 读参数、`scene(s)` 用 `s.params`（3.8）；`Array.from` 生成 bot 与 key（4.3）；`warmup` 的状态变量、屏蔽移动、每秒 `every`（3.10、10.1）；`live` 的两条 `touch` 规则（5.3）；`over` 暂停状态和它的参数（3.8）；顶层 `paused` 的 `'^'` 和 `leave: 'lobby.room'`（3.4、3.7）；`cylinder` 形状与数组缩放（7.5）。

quiz-tsx：只有界面、没有实体的游戏，`<stage sun={false}>`（4.4）；`<input>` 受控写法与 `ui.local`（11.5）；`onSubmit` 里 `ui.emit` 带载荷（5.4、11.5）；`button disabled`、`w="100%"`（11.2、11.3）；`quiz` 的 `enter` 读 `w.flow.params.name`（3.8）；条件规则 `<rule on="answer">` 与规则里 `w.goto`（4.2、3.6）；`<bar>`、`<text wrap>`、`row justify="between"`、`column align="stretch"`、`<scroll h>`、带 key 的面板列表（11.2、11.3）；键盘操作（11.5）。

saltline：四个套件（12）；`vars: slVars` 与 `phaseOf`、`ageOf`、`slEmit`、`findPlayer`（3.11、5.4、9）；`controls` 的交互动作和两个触屏按钮（10）；`flow` 的子状态、空子状态、`'^'`、参数 `mode`（3.3 到 3.9）；`blocks` 与 `load`（2）；函数组件拼场景、`keep`（4.2、3.9）；`<Harbor>`、`atmosphere`、`weather`、`beacon`（12.4、12.5）；`slControl`、`slRescue` 的 `order` 和 `e.b`、`damage()`（7.1、12.3）；`declare module` 扩展 `GameBlockProps`（7.4）；`slAudio` 只有 `view`，用 `ctx.audio.loop` 的句柄（7.3）；`w.spawn('gull', ...)` 生成敌人（8）；导演的 `order`、泛型、`state`、`init` 区分重试、`w.goto`、`w.cmd().down('interact')`、`w.rand()`、`w.query('enemy')`、`mechClear`、写 `w.vars.harborRelays`（3.6、7.1、7.2、9、12.6）；以 `w.registry` 为键的表现缓存（7.3）；导演的九条规则（5.4）；`slSet` 在暂停中生效（3.7）；HUD 的 `<canvas>` 绘制、`opacity` 渐隐、`<bar>`、`border`（11.2 到 11.4）；菜单的鼠标锁定、Esc、焦点、`touchButton`、`ui.audio.play`、`gradient`、按钮样式、`<slider>`、`grow`、`hidden`（11）；视野与镜头 `ctx.scene.view`、`ctx.scene.camera`（13）。

hello：插件的 `name`、`apply`、`ctx.use`、`ctx.state`、`ctx.data`、`ctx.input`、`ctx.on('update')`、`ctx.logger`、`ctx.scene`（13）。

shaders：`ctx.scene.sky`、带阴影的灯光、`gfx.shader`、`.shader(s, { blend, uniforms })`、`gfx.supported`（13）。


