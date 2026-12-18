/**
 * 流程定义（004 第 5.6、16.2、23 节）：校验 defineGame 的 flow，建状态索引，解析状态名。状态的应用在 WorldService 里。
 *
 * - 状态的身份是从顶层开始的点号路径（level1.play）。
 * - 不带点的名字按作用域解析：出发状态的子状态、父状态的子状态……直到顶层；带点的名字是完整路径。
 */
import type { PotChild } from './node'
import type { Controls } from './world'
import type { GameUI, GameWorld, SceneArgs } from './game'
import { checkControls } from './controls'

export interface FlowStateDef<V = Record<string, any>> {
  /** 事件名 → 目标状态（从本状态出发解析） */
  on?: Record<string, string>
  /** 暂停状态：进出都不重建场景，模拟暂停 */
  pause?: boolean
  /** 进入后调用（场景已重建） */
  enter?: (w: GameWorld<V & Record<string, any>>) => void
  /** 离开前调用（实体还在） */
  exit?: (w: GameWorld<V & Record<string, any>>) => void
  /** 本状态的场景：与游戏级 scene 同时挂着，挂载 id 为 单元名/状态路径 */
  scene?: (s: SceneArgs) => PotChild
  /** 本状态的界面：画在游戏级 ui 之后 */
  ui?: (w: GameWorld<V & Record<string, any>>, ui: GameUI) => PotChild
  /** 本状态的键位：叠在游戏的 controls 之上 */
  controls?: Controls
  /** 本状态的变量及初值：进入本状态时重置 */
  vars?: Record<string, any>
  /** 子状态 */
  states?: Record<string, FlowStateDef<V>>
  /** 初始子状态，缺省为第一个非暂停子状态 */
  start?: string
}

export interface FlowDef<V = Record<string, any>> {
  start: string
  states: Record<string, FlowStateDef<V>>
}

/** 存在 World 数据里的流程状态 */
export interface FlowData {
  /** 当前状态（可能是暂停状态）的路径 */
  state: string
  /** 当前状态自己的参数 */
  params: Record<string, any>
  /** 最近一个非暂停状态（总是叶子），scene 按它求值 */
  base: string
  /** base 自己的参数 */
  baseParams: Record<string, any>
  /** base 的祖先各自的参数（只有子状态时才有） */
  up?: Record<string, Record<string, any>>
}

export interface FlowNode {
  path: string
  def: FlowStateDef<any>
  parent: string | null
  /** 子状态路径 */
  children: string[]
  /** 初始子状态路径；叶子为 null */
  start: string | null
}

export interface FlowIndex {
  states: Map<string, FlowNode>
  /** 顶层状态路径 */
  top: string[]
  start: string
}

const NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const FUNCS = ['enter', 'exit', 'scene', 'ui'] as const

/** 状态路径的链：level1.play → ['level1', 'level1.play'] */
export function chainOf(path: string): string[] {
  if (!path) return []
  const parts = path.split('.')
  return parts.map((_, i) => parts.slice(0, i + 1).join('.'))
}

export function indexFlow(def: FlowDef<any>): FlowIndex {
  const states = new Map<string, FlowNode>()
  const add = (defs: Record<string, FlowStateDef<any>>, parent: string | null): string[] => {
    const paths: string[] = []
    for (const name of Object.keys(defs)) {
      const path = parent ? `${parent}.${name}` : name
      const s = defs[name]
      const node: FlowNode = { path, def: s, parent, children: [], start: null }
      states.set(path, node)
      paths.push(path)
      if (s.states) {
        node.children = add(s.states, path)
        const first = s.start ?? Object.keys(s.states).find((n) => !s.states![n].pause)
        node.start = first === undefined ? null : `${path}.${first}`
      }
    }
    return paths
  }
  const top = add(def.states, null)
  return { states, top, start: def.start }
}

/** 保留目标：暂停状态回到底下的状态（base），属于恢复（23.4） */
export const BACK = '^'

/** 解析状态名：from 为出发状态路径（null 为顶层）；找不到返回 null */
export function resolveState(index: FlowIndex, from: string | null, name: string): string | null {
  if (name.includes('.')) return index.states.has(name) ? name : null
  let scope = from
  while (scope !== null) {
    const path = `${scope}.${name}`
    if (index.states.has(path)) return path
    scope = index.states.get(scope)?.parent ?? null
  }
  return index.states.has(name) ? name : null
}

/** 按 start 从 path 一路下降到叶子 */
export function descend(index: FlowIndex, path: string): string {
  let node = index.states.get(path)
  while (node && node.start) {
    path = node.start
    node = index.states.get(path)
  }
  return path
}

export function checkFlow<V>(flow: unknown): FlowDef<V> {
  const fail = (message: string): never => {
    throw new Error(`defineGame：flow ${message}`)
  }
  if (!flow || typeof flow !== 'object') fail('必须是对象 { start, states }')
  const def = flow as FlowDef<V>
  const checkStates = (states: unknown, where: string) => {
    if (!states || typeof states !== 'object' || Array.isArray(states)) fail(`${where}缺少 states`)
    const names = Object.keys(states as object)
    if (!names.length) fail(`${where}的 states 至少要有一个状态`)
    for (const name of names) {
      if (!NAME.test(name)) fail(`的状态名 ${JSON.stringify(name)} 必须是标识符`)
      const s = (states as any)[name]
      if (!s || typeof s !== 'object') fail(`的状态 ${name} 必须是对象`)
    }
  }
  checkStates(def.states, '')
  const index = indexFlow(def)
  for (const node of index.states.values()) {
    const s = node.def
    const p = node.path
    for (const key of FUNCS) {
      if (s[key] !== undefined && typeof s[key] !== 'function') fail(`的状态 ${p} 的 ${key} 必须是函数`)
    }
    if (s.vars !== undefined && (!s.vars || typeof s.vars !== 'object' || Array.isArray(s.vars))) fail(`的状态 ${p} 的 vars 必须是对象`)
    if (s.controls !== undefined) checkControls(s.controls, `defineGame：flow 的状态 ${p}`)
    if (s.pause) {
      for (const key of ['states', 'scene', 'vars'] as const) {
        if (s[key] !== undefined) fail(`的暂停状态 ${p} 不能有 ${key}`)
      }
    }
    if (s.states !== undefined) {
      checkStates(s.states, `的状态 ${p} `)
      if (s.start !== undefined && (typeof s.start !== 'string' || !(s.start in s.states))) fail(`的状态 ${p} 的 start ${JSON.stringify(s.start)} 不是它的子状态`)
      if (!node.start) fail(`的状态 ${p} 至少要有一个非暂停子状态`)
      if (index.states.get(node.start!)!.def.pause) fail(`的状态 ${p} 的 start 不能是暂停状态（pause）`)
    } else if (s.start !== undefined) fail(`的状态 ${p} 没有 states，不能写 start`)
    for (const [event, target] of Object.entries(s.on ?? {})) {
      if (!NAME.test(event)) fail(`的状态 ${p} 的事件名 ${JSON.stringify(event)} 必须是标识符`)
      if (target === BACK) {
        if (!s.pause) fail(`的状态 ${p} 在 ${event} 时写了 '^'：只有暂停状态（pause）才能回到底下的状态`)
        continue
      }
      if (typeof target !== 'string' || !resolveState(index, p, target)) fail(`的状态 ${p} 在 ${event} 时切到不存在的状态 ${JSON.stringify(target)}`)
    }
  }
  if (typeof def.start !== 'string' || !index.top.includes(def.start)) fail(`的 start ${JSON.stringify(def.start)} 不是已定义的状态`)
  if (def.states[def.start].pause) fail(`的 start 不能是暂停状态（pause）`)
  return def
}

/** 初始流程数据：state 为叶子路径；有祖先时写 up */
export function initialFlow(state = 'play'): FlowData {
  const chain = chainOf(state)
  const f: FlowData = { state, params: {}, base: state, baseParams: {} }
  if (chain.length > 1) f.up = Object.fromEntries(chain.slice(0, -1).map((p) => [p, {}]))
  return f
}
