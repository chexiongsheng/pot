/**
 * controls 静态校验与多层合成（004 第 24.1、24.2 节）：
 * - 校验物理键名（Unity KeyCode 与 Web 宿主交集）、轴输入源、emit 事件名与 mute
 * - 按层合并 mute、axes、actions、emit 与触屏布局
 */
import { isPlainObject } from './registry'
import { mergeTouch } from '../touch'
import type { TouchControls } from '../touch'
import type { Controls, ResolvedControls } from './world'

const EVENT_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const BUILTIN_RULE_EVENTS = new Set(['touch', 'death', 'every', 'after'])

const NAMED_KEYS = new Set([
  'space', 'escape', 'return', 'tab', 'backspace', 'delete', 'insert',
  'home', 'end', 'pageup', 'pagedown', 'capslock', 'pause', 'print', 'scrolllock', 'numlock', 'menu',
  'uparrow', 'downarrow', 'leftarrow', 'rightarrow',
  'leftshift', 'rightshift', 'leftcontrol', 'rightcontrol', 'leftalt', 'rightalt',
  'leftmeta', 'rightmeta', 'leftcommand', 'rightcommand', 'leftwindows', 'rightwindows', 'leftapple', 'rightapple',
  'minus', 'equals', 'leftbracket', 'rightbracket', 'backslash',
  'semicolon', 'quote', 'backquote', 'comma', 'period', 'slash',
])

const KEY_HINTS: Record<string, string> = {
  left: 'leftarrow', arrowleft: 'leftarrow',
  right: 'rightarrow', arrowright: 'rightarrow',
  up: 'uparrow', arrowup: 'uparrow',
  down: 'downarrow', arrowdown: 'downarrow',
  enter: 'return（Unity 端不识别 enter）',
  esc: 'escape',
  shift: 'leftshift 或 rightshift',
  ctrl: 'leftcontrol 或 rightcontrol', control: 'leftcontrol 或 rightcontrol',
  alt: 'leftalt 或 rightalt', option: 'leftalt 或 rightalt',
  cmd: 'leftmeta 或 rightmeta', command: 'leftmeta 或 rightmeta', meta: 'leftmeta 或 rightmeta', win: 'leftmeta 或 rightmeta',
  del: 'delete', ins: 'insert', pgup: 'pageup', pgdn: 'pagedown', pgdown: 'pagedown',
  lmb: 'mouse0', mouseleft: 'mouse0', rmb: 'mouse1', mouseright: 'mouse1', mmb: 'mouse2', mousemiddle: 'mouse2',
}

const VALID_AXES = new Set(['', 'move', 'look'])

function distance(a: string, b: string) {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return dp[b.length]
}

function keyHint(raw: string): string {
  const k = raw.toLowerCase()
  if (KEY_HINTS[k]) return `，请改用 ${KEY_HINTS[k]}`
  const limit = k.length <= 4 ? 1 : 2
  const near = [...NAMED_KEYS]
    .map((c) => ({ c, d: distance(k, c) }))
    .filter(({ c, d }) => d <= limit || c.startsWith(k) || k.startsWith(c))
    .sort((x, y) => x.d - y.d)
    .slice(0, 3)
    .map(({ c }) => c)
  return near.length ? `，是不是 ${near.join('、')}？` : ''
}

/** 物理键名是否在 Unity 与 Web 双端共同支持的集合内（不区分大小写） */
export function isValidKeyName(name: string): boolean {
  if (typeof name !== 'string' || !name) return false
  const k = name.toLowerCase()
  if (NAMED_KEYS.has(k)) return true
  if (/^[a-z0-9]$/.test(k)) return true
  if (/^alpha[0-9]$/.test(k)) return true
  if (/^keypad([0-9]|period|divide|multiply|minus|plus|enter|equals)$/.test(k)) return true
  if (/^f([1-9]|1[0-5])$/.test(k)) return true
  if (/^mouse[0-6]$/.test(k)) return true
  return false
}

function assertKey(key: unknown, field: string, where: string) {
  if (typeof key !== 'string' || !isValidKeyName(key)) {
    const hint = typeof key === 'string' ? keyHint(key) : ''
    throw new Error(`${where}：${field} 的键名 ${JSON.stringify(key)} 无效${hint}`)
  }
}

/** 静态校验 Controls 对象；非法时抛带位置与修正建议的错误 */
export function checkControls(controls: unknown, where = 'controls') {
  if (!isPlainObject(controls)) throw new Error(`${where}：controls 必须是对象`)
  if (controls.axes !== undefined) {
    if (!isPlainObject(controls.axes)) throw new Error(`${where}：controls.axes 必须是对象`)
    for (const [name, src] of Object.entries(controls.axes)) {
      if (typeof src !== 'string' || !VALID_AXES.has(src)) {
        throw new Error(`${where}：controls.axes.${name} 的输入源 ${JSON.stringify(src)} 无效，可用 "move"、"look"（或 "" 表示屏蔽）`)
      }
    }
  }
  if (controls.actions !== undefined) {
    if (!isPlainObject(controls.actions)) throw new Error(`${where}：controls.actions 必须是对象`)
    for (const [action, keys] of Object.entries(controls.actions)) {
      if (typeof keys === 'string') {
        assertKey(keys, `controls.actions.${action}`, where)
      } else if (Array.isArray(keys)) {
        for (const k of keys) assertKey(k, `controls.actions.${action}`, where)
      } else {
        throw new Error(`${where}：controls.actions.${action} 必须是键名字符串或键名数组（[] 表示屏蔽）`)
      }
    }
  }
  if (controls.emit !== undefined) {
    if (!isPlainObject(controls.emit)) throw new Error(`${where}：controls.emit 必须是对象`)
    for (const [action, ev] of Object.entries(controls.emit)) {
      if (ev === null || ev === '') continue
      if (typeof ev !== 'string' || !EVENT_IDENT.test(ev) || BUILTIN_RULE_EVENTS.has(ev)) {
        throw new Error(`${where}：controls.emit.${action} 必须是自定义事件名（标识符，不能是内置事件）或 null/""，收到 ${JSON.stringify(ev)}`)
      }
    }
  }
  if (controls.mute !== undefined) {
    if (typeof controls.mute !== 'boolean' && (!Array.isArray(controls.mute) || controls.mute.some((n) => typeof n !== 'string' || !n))) {
      throw new Error(`${where}：controls.mute 必须是布尔值或非空字符串数组`)
    }
  }
  if (controls.touch !== undefined && controls.touch !== null) {
    if (!isPlainObject(controls.touch)) throw new Error(`${where}：controls.touch 必须是对象或 null`)
    if (controls.touch.buttons !== undefined) {
      if (!isPlainObject(controls.touch.buttons)) throw new Error(`${where}：controls.touch.buttons 必须是对象`)
      for (const [btn, def] of Object.entries(controls.touch.buttons)) {
        if (def === null || def === undefined) continue
        if (!isPlainObject(def)) throw new Error(`${where}：controls.touch.buttons.${btn} 必须是对象或 null`)
        if (def.key !== undefined) assertKey(def.key, `controls.touch.buttons.${btn}.key`, where)
      }
    }
  }
}

/** 按层折叠 controls（DEFAULT_CONTROLS → kits → defineGame → 状态链 → 暂停状态） */
export function foldControls(
  base: { axes: Record<string, string>; actions: Record<string, string | string[]>; emit?: Record<string, string> },
  layers: readonly (Controls | undefined)[],
  filterMaskedButtons = true,
): ResolvedControls {
  const axes: Record<string, string> = { ...base.axes }
  const actions: Record<string, string | string[]> = { ...base.actions }
  const emit: Record<string, string> = { ...(base.emit ?? {}) }
  const touchLayers: (TouchControls | null | undefined)[] = []

  for (const c of layers) {
    if (!c) continue
    let mutedMove = false
    if (c.mute === true) {
      for (const k of Object.keys(axes)) axes[k] = ''
      for (const k of Object.keys(actions)) actions[k] = []
      for (const k of Object.keys(emit)) delete emit[k]
      mutedMove = true
    } else if (Array.isArray(c.mute)) {
      for (const name of c.mute) {
        const isAxis = name in axes || VALID_AXES.has(name)
        if (isAxis) axes[name] = ''
        if (name in actions || !isAxis) actions[name] = []
        delete emit[name]
        if (name === 'move') mutedMove = true
      }
    }
    if (c.axes) Object.assign(axes, c.axes)
    if (c.actions) Object.assign(actions, c.actions)
    if (c.emit) {
      for (const [action, ev] of Object.entries(c.emit)) {
        if (ev === null || ev === '') delete emit[action]
        else if (ev !== undefined) emit[action] = ev
      }
    }
    if (mutedMove && axes.move === '' && c.touch !== null && c.touch?.stick === undefined) {
      touchLayers.push({ ...(c.touch ?? {}), stick: false })
    } else if (c.touch !== undefined) {
      touchLayers.push(c.touch)
    }
  }

  let touch = touchLayers.length === 1 ? touchLayers[0] ?? null : mergeTouch(touchLayers) ?? null
  if (filterMaskedButtons && touch?.buttons) {
    const masked = (a?: string) => a !== undefined && Array.isArray(actions[a]) && !actions[a].length
    if (Object.values(touch.buttons).some((b) => b && masked(b.action))) {
      touch = { ...touch, buttons: Object.fromEntries(Object.entries(touch.buttons).filter(([, b]) => !b || !masked(b.action))) }
    }
  }
  return { axes, actions, emit, touch }
}
