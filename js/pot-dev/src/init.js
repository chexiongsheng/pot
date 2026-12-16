/**
 * pot-dev init：创建独立 pot 游戏项目（合法的 TypeScript 项目，开箱可编译、IDE 类型可跳转）：
 * - 生成 manifest.json、tsconfig.json、src/plugins/<plugin>.tsx（基于 hello-tsx）、data/coins.json、.gitignore
 * - 按当前 pot-dev 自身版本号从 GitHub Releases 下载对应版本的 kits 到 .pot/kits/ 与 Runner API .d.ts 到 .pot/types/
 * - 自动生成 .pot/tsconfig.base.json（指向 .pot/types/*.d.ts 与 .pot/kits/*）和 .pot/types.d.ts
 *
 * 必填字段（id、name）支持通过参数传入；未传入时自动进入交互模式提示用户输入。
 * 可选字段带默认值：version="0.1.0"、apiVersion="0.1"、plugin="game"。
 */
const fs = require('fs')
const path = require('path')
const readline = require('readline/promises')
const { ensureTsconfigBase, generateGameTypes } = require('./builder')
const { downloadKits } = require('./kits')
const { downloadTypes } = require('./types')

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const PLUGIN_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/

function slugFromDir(dir) {
  const base = path.basename(path.resolve(dir)).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return base || 'my-game'
}

function escapeJsxAttr(text) {
  return String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 默认入口模块源码（内容基于 games/hello-tsx/src/plugins/game.tsx） */
function renderDefaultGameTsx(gameName) {
  const title = escapeJsxAttr(gameName)
  return `import { defineBlock, defineGame, definePrefab } from '@pot/core'
import topdown from '@pot/kit/topdown'

const Player = definePrefab('player', { tags: ['player'], shape: { kind: 'cube', color: '#4fc3f7' }, moveTopdown: true, trigger: { radius: 0 } })
const Coin = definePrefab('coin', { tags: ['coin'], shape: { kind: 'sphere', scale: 0.5, color: '#ffd54f' }, trigger: { radius: 0.8 }, spin: true })
const pauseKey = defineBlock({ name: 'pauseKey', about: '按 pause 动作暂停', step(me, e, w) { if (w.cmd().pressed('pause')) w.goto('paused') } })

const Menu = (p: { title: string; children?: any }) =>
  <panel at="center" w={320} align="stretch" gap={12} pad={24}>
    <text size={36} bold align="center">{p.title}</text>
    {p.children}
  </panel>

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
    if (f === 'title') return <Menu title="${title}">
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
`
}

const DEFAULT_COINS_JSON = {
  color: '#ffd54f',
  radius: 0.8,
  coins: [
    [3, 0.5, 2],
    [-2, 0.5, 4],
    [-4, 0.5, -3],
    [5, 0.5, -4],
    [0, 0.5, 6],
  ],
}

async function askRequired(promptFn, label, example, validate) {
  for (;;) {
    const raw = await promptFn(`${label}（必填，例如 ${example}）：`)
    const value = String(raw ?? '').trim()
    const err = validate(value)
    if (!err) return value
    console.error(`输入无效：${err}`)
  }
}

function validateId(v) {
  if (!v) return '游戏 id 不能为空'
  if (!ID_RE.test(v)) return '游戏 id 只能包含字母、数字、点号、下划线和连字符，且须以字母或数字开头'
  return null
}

function validateName(v) {
  if (!v) return '游戏名称 name 不能为空'
  return null
}

/**
 * 初始化新的 pot 游戏项目。
 * options:
 *   dir?: string           目标目录，默认 '.'
 *   id?: string            manifest.id（必填，缺失时交互询问）
 *   name?: string          manifest.name（必填，缺失时交互询问）
 *   version?: string       manifest.version，默认 '0.1.0'
 *   apiVersion?: string    manifest.apiVersion，默认 '0.1'
 *   plugin?: string        默认插件文件名（不含扩展名），默认 'game'
 *   force?: boolean        目标已有 manifest.json 时是否覆盖
 *   skipKits?: boolean     跳过从 Releases 下载 kits
 *   kitsUrl?: string       自定义 kits zip 下载地址或本地路径
 *   skipTypes?: boolean    跳过从 Releases 下载 Runner API .d.ts
 *   typesUrl?: string      自定义 types zip 下载地址或本地路径
 *   releasesBase?: string  自定义 GitHub 仓库根 URL（测试用）
 *   apiUrl?: string        自定义对应 tag 的 GitHub Releases API 地址
 *   fallbackKits?: boolean 下载失败时是否回退本地内置 kits（默认 true）
 *   fallbackTypes?: boolean 下载失败时在仓库内是否回退本地源码类型（默认 true）
 *   prompt?: (q: string) => Promise<string>  自定义交互输入（测试用）
 */
async function initGame(options = {}) {
  const dir = path.resolve(options.dir ?? '.')
  const manifestPath = path.join(dir, 'manifest.json')
  if (fs.existsSync(manifestPath) && !options.force) {
    return { ok: false, error: `${manifestPath} 已存在；如需覆盖请传入 --force` }
  }

  let id = typeof options.id === 'string' ? options.id.trim() : ''
  let name = typeof options.name === 'string' ? options.name.trim() : ''
  const version = String(options.version || '0.1.0').trim()
  const apiVersion = String(options.apiVersion || '0.1').trim()
  const plugin = String(options.plugin || 'game').trim()

  if (!PLUGIN_RE.test(plugin)) {
    return { ok: false, error: `插件名不合法：${plugin}（只能包含字母、数字、下划线和连字符）` }
  }

  const missing = []
  if (!id) missing.push('--id')
  if (!name) missing.push('--name')

  if (missing.length) {
    const canInteract = typeof options.prompt === 'function' || (process.stdin.isTTY && process.stdout.isTTY)
    if (!canInteract) {
      return {
        ok: false,
        error: `缺少必填参数：${missing.join('、')}（非交互模式下请通过命令行参数传入，例如：pot-dev init <目录> --id pot.${slugFromDir(dir)} --name "My Game"）`,
      }
    }
    let rl = null
    const promptFn = options.prompt ?? (async (q) => {
      if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout })
      return rl.question(q)
    })
    try {
      const slug = slugFromDir(dir)
      if (!id) id = await askRequired(promptFn, '游戏 ID (manifest.id)', `pot.${slug}`, validateId)
      if (!name) name = await askRequired(promptFn, '游戏名称 (manifest.name)', slug.replace(/[-_]+/g, ' '), validateName)
    } finally {
      rl?.close()
    }
  }

  const idErr = validateId(id)
  if (idErr) return { ok: false, error: idErr }
  const nameErr = validateName(name)
  if (nameErr) return { ok: false, error: nameErr }

  const manifest = {
    id,
    name,
    version,
    apiVersion,
    plugins: [plugin],
  }

  const tsconfig = {
    extends: './.pot/tsconfig.base.json',
    include: ['src', '.pot/*.d.ts'],
  }

  fs.mkdirSync(path.join(dir, 'src/plugins'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })

  const written = []
  const write = (rel, content) => {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
    written.push(rel)
  }

  write('manifest.json', JSON.stringify(manifest, null, 2) + '\n')
  write('tsconfig.json', JSON.stringify(tsconfig, null, 2) + '\n')
  write(`src/plugins/${plugin}.tsx`, renderDefaultGameTsx(name))
  write('data/coins.json', JSON.stringify(DEFAULT_COINS_JSON, null, 2) + '\n')

  const gitignorePath = path.join(dir, '.gitignore')
  if (!fs.existsSync(gitignorePath)) {
    write('.gitignore', '.pot/\n')
  }

  const [kits, coreTypes] = await Promise.all([
    options.skipKits
      ? Promise.resolve({ skipped: true })
      : downloadKits(path.join(dir, '.pot/kits'), {
          kitsUrl: options.kitsUrl,
          releasesBase: options.releasesBase,
          apiUrl: options.apiUrl,
          fallback: options.fallbackKits !== false,
        }),
    options.skipTypes
      ? Promise.resolve({ skipped: true })
      : downloadTypes(path.join(dir, '.pot/types'), {
          typesUrl: options.typesUrl,
          releasesBase: options.releasesBase,
          apiUrl: options.apiUrl,
          fallback: options.fallbackTypes !== false,
        }),
  ])
  if (!options.skipKits && !kits.ok) return { ok: false, dir, files: written, error: kits.error }
  if (!options.skipTypes && !coreTypes.ok) return { ok: false, dir, files: written, kits, error: coreTypes.error }

  const tsconfigBase = ensureTsconfigBase(dir)
  let types = null
  let typesWarning = null
  try {
    const res = await generateGameTypes(dir)
    if (res.ok) types = res.file
    else typesWarning = (res.errors ?? []).join('; ')
  } catch (err) {
    typesWarning = err?.message ?? String(err)
  }

  const warnings = []
  if (kits.warning) warnings.push(kits.warning)
  if (coreTypes.warning) warnings.push(coreTypes.warning)
  if (typesWarning) warnings.push(`生成 .pot/types.d.ts 失败：${typesWarning}`)

  return {
    ok: true,
    dir,
    manifest,
    files: written,
    kits,
    coreTypes,
    tsconfigBase,
    ...(types ? { types } : {}),
    ...(warnings.length ? { warnings } : {}),
  }
}

module.exports = { initGame, renderDefaultGameTsx, DEFAULT_COINS_JSON }
