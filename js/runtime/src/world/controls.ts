/**
 * controls 静态校验（004 第 24.1 节）：校验物理键名（Unity KeyCode 与 Web 宿主交集）与轴输入源，对常见误写给出修正提示。
 */
import { isPlainObject } from './registry'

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
