/**
 * 触屏层（004 第 6.6、20.4 节）：宿主只给触点列表（Engine.touches），摇杆、视角拖动和屏幕按钮都在这里做，Unity 与 Web 共用。
 * InputService 每帧开头调 sample()，按钮按的是虚拟键（与键盘一样被 World 指令、ctx.input、界面读到）；
 * 帧末提交界面前调 draw() 画在最上层。没有 controls.touch 配置时只有左半屏摇杆。
 */
import type { Engine } from './host'
import type { UIService } from './ui'

/** 摇杆满量程的拖动距离（像素，乘布局比例；同 V1 的底座半径） */
export const STICK_RANGE = 58
/** 布局的基准短边（像素）：位置与尺寸乘 min(屏宽, 屏高) / TOUCH_BASE */
export const TOUCH_BASE = 390
const SCALE_MIN = 0.8
const SCALE_MAX = 3
/** 摇杆推到底触发 sprint 的门槛（同 V1） */
const SPRINT_LEN = 0.93
const SPRINT_Y = 0.8

// 外观照 V1：底色 ink、边框与字 bone；按住时 signal
const INK = '#0b0d0f'
const BONE = '#e8e4da'
const SIGNAL = '#ffb347'

export interface TouchButton {
  /** 动作名：按下时按住 controls.actions 里这个动作的第一个键 */
  action?: string
  /** 直接给键（不用 World 时只能用这个） */
  key?: string
  /** 按钮上的字 */
  label?: string
  /** 按钮中心（像素，乘布局比例）；负数从右边、下边量 */
  at: [number, number]
  /** 直径（方形为边长），缺省 64 */
  size?: number
  /** circle（缺省）或 square */
  shape?: 'circle' | 'square'
  /** 字号，缺省 12 */
  textSize?: number
  /** 切换式：点一下按住，再点一下放开 */
  toggle?: boolean
  /** 按住时拖动同时转视角 */
  look?: boolean
  /** 缺省不显示，游戏用 ctx.input.touchButton(名字, true) 显示 */
  hidden?: boolean
}

export interface TouchControls {
  /** 何时显示按钮与视角拖动：lock（游戏请求锁定鼠标时，缺省）、always、never */
  show?: 'lock' | 'always' | 'never'
  /** 浮动摇杆：在屏幕左侧 zone（屏宽比例，缺省 0.5）内按下的手指，拖 range（缺省 58）像素为满量程；sprint 为推到底向前时按住的动作；false 关闭 */
  stick?: { zone?: number; range?: number; sprint?: string } | false
  /** 视角拖动：摇杆区和按钮以外的手指每像素的 look 量（缺省 0.1，同鼠标）；0 关闭 */
  look?: number
  /** 按钮，按名字合并；null 删掉 */
  buttons?: Record<string, TouchButton | null>
}

/** 合并触屏配置：后面的覆盖前面，buttons 按名字覆盖，写 null 的删掉 */
export function mergeTouch(list: readonly (TouchControls | null | undefined)[]): TouchControls | undefined {
  const items = list.filter(Boolean) as TouchControls[]
  if (!items.length) return undefined
  const out: TouchControls = {}
  const buttons: Record<string, TouchButton | null> = {}
  let any = false
  for (const t of items) {
    if (t.show !== undefined) out.show = t.show
    if (t.stick !== undefined) out.stick = t.stick === false ? false : { ...(out.stick || {}), ...t.stick }
    if (t.look !== undefined) out.look = t.look
    if (t.buttons) {
      any = true
      for (const [name, b] of Object.entries(t.buttons)) buttons[name] = b ? { ...buttons[name], ...b } as TouchButton : null
    }
  }
  if (any) out.buttons = Object.fromEntries(Object.entries(buttons).filter(([, b]) => b)) as Record<string, TouchButton>
  return out
}

interface Finger {
  role: 'none' | 'stick' | 'look' | 'button'
  button?: string
  x0: number
  y0: number
  x: number
  y: number
  ended: boolean
}

interface Placed {
  name: string
  key: string
  label: string
  x: number
  y: number
  r: number
  square: boolean
  text: number
  toggle: boolean
  look: boolean
}

interface Resolved {
  name: string
  key: string
  b: TouchButton
}

export class TouchPad {
  /** 游戏最近一次请求的锁定状态（cursor(locked)） */
  wantLock = false
  private _config: TouchControls | undefined
  private _buttons: Resolved[] = []
  private _visible = new Map<string, boolean>()
  private _sprintKey = ''
  private _fingers = new Map<number, Finger>()
  private _toggled = new Set<string>()
  private _held = new Set<string>()
  private _down = new Set<string>()
  private _up = new Set<string>()
  private _look: [number, number] = [0, 0]
  private _mode = false
  private _shown = false
  private _maskMouse = false
  private _placed: Placed[] = []
  private _scale = 1

  /** 设置布局；actions 为 controls.actions（把按钮的 action 换成键）。返回解析不了的按钮名 */
  configure(config: TouchControls | null | undefined, actions?: Record<string, string | string[]>): string[] {
    this._config = config ?? undefined
    this._buttons = []
    const bad: string[] = []
    for (const [name, b] of Object.entries(config?.buttons ?? {})) {
      if (!b) continue
      const mapped = b.action !== undefined ? actions?.[b.action] : undefined
      const key = b.key ?? (Array.isArray(mapped) ? mapped[0] : mapped)
      if (!key || !Array.isArray(b.at) || b.at.length < 2) {
        bad.push(name)
        continue
      }
      this._buttons.push({ name, key: String(key).toLowerCase(), b })
    }
    const st = config?.stick
    const sprint = st && st.sprint !== undefined ? actions?.[st.sprint] ?? st.sprint : undefined
    const sprintKey = Array.isArray(sprint) ? sprint[0] : sprint
    this._sprintKey = sprintKey ? String(sprintKey).toLowerCase() : ''
    this._visible.clear()
    this._toggled.clear()
    return bad
  }

  /** 显示或藏起 hidden 按钮（也可以藏起普通按钮）；藏起时正按着的放开 */
  setVisible(name: string, visible: boolean): void {
    this._visible.set(name, !!visible)
  }

  get config(): TouchControls | undefined {
    return this._config
  }

  /** 最近的输入来自触屏 */
  get active(): boolean {
    return this._mode
  }

  /** 按钮与视角拖动正在生效 */
  get shown(): boolean {
    return this._shown
  }

  /** 宿主模拟的 mouse0 是否要屏蔽：布局显示时，以及刚隐藏、手指还没全抬起时 */
  get maskMouse(): boolean {
    return this._shown || this._maskMouse
  }

  /** 本帧视角拖动量（同鼠标的 look，y 向上为正） */
  get look(): [number, number] {
    return this._look
  }

  /** 虚拟键：mode 0 按住、1 本帧按下、2 本帧抬起 */
  key(name: string, mode: number): boolean {
    const n = name.toLowerCase()
    return mode === 1 ? this._down.has(n) : mode === 2 ? this._up.has(n) : this._held.has(n)
  }

  /** 摇杆值：最后按下的摇杆手指，y 向上为正，长度不超过 1；没有摇杆手指为 null */
  stick(): [number, number] | null {
    let last: Finger | undefined
    for (const f of this._fingers.values()) if (f.role === 'stick' && !f.ended) last = f
    if (!last) return null
    const range = this._stickRange()
    let x = (last.x - last.x0) / range
    let y = (last.y0 - last.y) / range
    const len = Math.hypot(x, y)
    if (len > 1) {
      x /= len
      y /= len
    }
    return [x, y]
  }

  /** 每帧开头：读触点，更新手指用途、虚拟键与视角 */
  sample(engine: Engine): void {
    const list = engine.touches?.() ?? null
    const prev = this._held
    this._held = new Set()
    this._look = [0, 0]
    if (!list) {
      this._mode = this._shown = this._maskMouse = false
      this._fingers.clear()
      this._toggled.clear()
      this._edges(prev)
      return
    }
    this._mode = true
    const [W, H] = engine.screen()
    this._scale = Math.min(SCALE_MAX, Math.max(SCALE_MIN, Math.min(W, H) / TOUCH_BASE))
    const cfg = this._config
    const show = cfg?.show ?? 'lock'
    const shown = !!cfg && show !== 'never' && (show === 'always' || this.wantLock)
    if (this._shown && !shown) {
      this._toggled.clear()
      if (this._fingers.size) this._maskMouse = true
    }
    this._shown = shown
    this._placed = shown ? this._place(W, H) : []
    for (const name of this._toggled) if (!this._placed.some((p) => p.name === name)) this._toggled.delete(name)
    const zone = this._stickZone()
    const sens = cfg ? cfg.look ?? 0.1 : 0
    const seen = new Set<number>()
    for (let i = 0; i + 3 < list.length; i += 4) {
      const id = list[i], x = list[i + 1], y = list[i + 2], ended = !!list[i + 3]
      seen.add(id)
      let f = this._fingers.get(id)
      if (!f) {
        f = { role: 'none', x0: x, y0: y, x, y, ended: false }
        const b = shown ? this._hit(x, y) : undefined
        if (b) {
          f.role = 'button'
          f.button = b.name
          if (b.toggle && !this._toggled.delete(b.name)) this._toggled.add(b.name)
        } else if (zone > 0 && x <= W * zone) f.role = 'stick'
        else if (shown && sens > 0) f.role = 'look'
        this._fingers.set(id, f)
      } else if (!f.ended) {
        const dx = x - f.x, dy = y - f.y
        if (shown && (f.role === 'look' || (f.role === 'button' && this._placed.find((p) => p.name === f!.button)?.look))) {
          this._look[0] += dx * sens
          this._look[1] -= dy * sens
        }
        f.x = x
        f.y = y
      }
      if (ended) f.ended = true
    }
    if (shown) {
      for (const f of this._fingers.values()) {
        if (f.role !== 'button') continue
        const p = this._placed.find((q) => q.name === f.button)
        if (p && !p.toggle) this._held.add(p.key)
      }
      for (const name of this._toggled) {
        const p = this._placed.find((q) => q.name === name)
        if (p) this._held.add(p.key)
      }
    }
    if (this._sprintKey) {
      const v = this.stick()
      if (v && Math.hypot(v[0], v[1]) > SPRINT_LEN && v[1] > SPRINT_Y) this._held.add(this._sprintKey)
    }
    // 抬起的手指（与宿主漏报的）在算完本帧之后删掉：同帧按下又抬起的按钮这一帧仍算按住
    for (const [id, f] of this._fingers) if (f.ended || !seen.has(id)) this._fingers.delete(id)
    if (!this._fingers.size) this._maskMouse = false
    this._edges(prev)
  }

  /** 帧末提交界面前：画按钮与摇杆（只在布局显示时；摇杆只在手指按着时，画在按下处） */
  draw(ui: UIService): void {
    if (!this._shown) return
    const s = this._scale
    const line = Math.max(1, 1.5 * s)
    for (const p of this._placed) {
      const on = this._held.has(p.key)
      const radius = p.square ? 0 : p.r
      const x = p.x - p.r, y = p.y - p.r, d = p.r * 2
      ui.rect(x, y, d, d, on ? SIGNAL : INK, { radius, alpha: on ? 0.32 : 0.38 })
      ui.border(x, y, d, d, on ? SIGNAL : BONE, line, { radius, alpha: on ? 1 : 0.55 })
      if (p.label) ui.text(p.label, p.x, p.y, { size: p.text, color: on ? SIGNAL : BONE, align: 'center', valign: 'middle', weight: 600, spacing: 0.14 })
    }
    let stick: Finger | undefined
    for (const f of this._fingers.values()) if (f.role === 'stick') stick = f
    if (!stick) return
    const range = this._stickRange()
    const cx = stick.x0, cy = stick.y0
    ui.rect(cx - range, cy - range, range * 2, range * 2, INK, { radius: range, alpha: 0.18 })
    ui.border(cx - range, cy - range, range * 2, range * 2, BONE, line, { radius: range, alpha: 0.5 })
    const v = this.stick() ?? [0, 0]
    const kr = range * 0.414
    const kx = cx + v[0] * range, ky = cy - v[1] * range
    ui.rect(kx - kr, ky - kr, kr * 2, kr * 2, BONE, { radius: kr, alpha: 0.3 })
    ui.border(kx - kr, ky - kr, kr * 2, kr * 2, BONE, line, { radius: kr, alpha: 0.7 })
  }

  private _edges(prev: Set<string>) {
    this._down.clear()
    this._up.clear()
    for (const k of this._held) if (!prev.has(k)) this._down.add(k)
    for (const k of prev) if (!this._held.has(k)) this._up.add(k)
  }

  /** 摇杆区宽度（屏宽比例）；0 表示没有摇杆。没有配置时为左半屏 */
  private _stickZone(): number {
    const st = this._config ? this._config.stick : undefined
    if (st === false) return 0
    return st?.zone ?? 0.5
  }

  private _stickRange(): number {
    const st = this._config?.stick
    return (st ? st.range ?? STICK_RANGE : STICK_RANGE) * this._scale
  }

  private _place(W: number, H: number): Placed[] {
    const s = this._scale
    const out: Placed[] = []
    for (const { name, key, b } of this._buttons) {
      if (!(this._visible.get(name) ?? !b.hidden)) continue
      const ax = Number(b.at[0]) || 0, ay = Number(b.at[1]) || 0
      out.push({
        name,
        key,
        label: b.label ?? '',
        x: ax < 0 || Object.is(ax, -0) ? W + ax * s : ax * s,
        y: ay < 0 || Object.is(ay, -0) ? H + ay * s : ay * s,
        r: ((b.size ?? 64) * s) / 2,
        square: b.shape === 'square',
        text: Math.round((b.textSize ?? 12) * s),
        toggle: !!b.toggle,
        look: !!b.look,
      })
    }
    return out
  }

  /** 按下点落在哪个按钮上（判定半径放大 15%，取最近的；方形按边长判定） */
  private _hit(x: number, y: number): Placed | undefined {
    let best: Placed | undefined
    let bestD = Infinity
    for (const p of this._placed) {
      const d = p.square ? Math.max(Math.abs(x - p.x), Math.abs(y - p.y)) : Math.hypot(x - p.x, y - p.y)
      if (d <= p.r * 1.15 && d < bestD) {
        best = p
        bestD = d
      }
    }
    return best
  }
}
