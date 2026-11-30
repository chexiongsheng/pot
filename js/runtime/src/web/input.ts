/**
 * Web 输入状态（004 第 20.4 节），语义照 PotInput.cs。不碰 DOM：host.ts 把事件喂进来，
 * runtime 每帧 tick 之后调 endFrame() 清空边沿与本帧增量，Node 上可直接测试。
 */
import { keyNameOf, mouseButtonName, normalizeKeyName } from './keys'

/** Unity 输入管理器缺省的鼠标灵敏度：Mouse X/Y = 像素位移 × 0.1 */
export const LOOK_SCALE = 0.1

export class WebInput {
  readonly held = new Set<string>()
  readonly down = new Set<string>()
  readonly up = new Set<string>()
  /** 本帧按下又抬起的键：本帧仍算按住，抬起在 endFrame 时生效（下一帧报抬起边沿） */
  private lateUp = new Set<string>()
  private lookX = 0
  private lookY = 0
  private wheelDelta = 0
  private typed = ''
  /** 模拟鼠标左键的手指（Touch.identifier），没有为 null */
  private mouseTouch: number | null = null
  /** 当前的手指：id → 位置；本帧抬起的标 ended，endFrame 时删掉 */
  private fingers = new Map<number, { x: number; y: number; ended: boolean }>()
  /** 最近的输入来自触屏：touchStart 置真，boot.ts 在真实的 mousedown 时置假 */
  touchMode = false
  /** 画布内的鼠标位置（CSS 像素，左上角为原点，与界面坐标一致） */
  mouseX = 0
  mouseY = 0

  /** 键盘事件：code 为 KeyboardEvent.code；按住自动重复（repeat）不产生新的按下边沿 */
  keyEvent(code: string, pressed: boolean): string {
    const name = keyNameOf(code)
    if (name) this.press(name, pressed)
    return name
  }

  /** 鼠标按键：button 为 MouseEvent.button */
  buttonEvent(button: number, pressed: boolean): void {
    this.press(mouseButtonName(button), pressed)
  }

  /**
   * 按下至少持续一帧（004 第 20.4 节）：同一帧内按下又抬起时（触屏轻点、很快的点击），
   * 这一帧报按下边沿且按住为真，抬起推迟到下一帧；否则按前后帧“按住”求边沿的界面按钮会丢掉这次点击。
   */
  press(name: string, pressed: boolean): void {
    if (pressed) {
      this.lateUp.delete(name)
      if (!this.held.has(name)) {
        this.held.add(name)
        this.down.add(name)
      }
    } else if (this.held.has(name)) {
      if (this.down.has(name)) this.lateUp.add(name)
      else {
        this.held.delete(name)
        this.up.add(name)
      }
    }
  }

  /** 鼠标移动：x、y 为画布内 CSS 像素；dx、dy 为本次位移（CSS 像素，DOM 的方向，y 向下） */
  moveEvent(x: number, y: number, dx: number, dy: number): void {
    this.mouseX = x
    this.mouseY = y
    this.lookX += dx * LOOK_SCALE
    this.lookY -= dy * LOOK_SCALE
  }

  // ---- 触屏（照 Unity 的鼠标模拟；摇杆与屏幕按钮在运行时的 touch.ts） ----

  /** 手指按下：id 为 Touch.identifier，x、y 为画布内 CSS 像素 */
  touchStart(id: number, x: number, y: number): void {
    this.touchMode = true
    if (this.mouseTouch === null) {
      this.mouseTouch = id
      this.moveEvent(x, y, 0, 0)
      this.press('mouse0', true)
    }
    this.fingers.set(id, { x, y, ended: false })
  }

  /** 手指移动：模拟鼠标的手指移动鼠标并计入 look */
  touchMove(id: number, x: number, y: number): void {
    if (id === this.mouseTouch) this.moveEvent(x, y, x - this.mouseX, y - this.mouseY)
    const f = this.fingers.get(id)
    if (f && !f.ended) {
      f.x = x
      f.y = y
    }
  }

  /** 手指抬起或取消 */
  touchEnd(id: number): void {
    if (id === this.mouseTouch) {
      this.mouseTouch = null
      this.press('mouse0', false)
    }
    const f = this.fingers.get(id)
    if (f) f.ended = true
  }

  /** 本帧的触点 [id, x, y, ended, ...]；最近的输入不是触屏时为 null（Engine.touches） */
  touches(): number[] | null {
    if (!this.touchMode) return null
    const out: number[] = []
    for (const [id, f] of this.fingers) out.push(id, f.x, f.y, f.ended ? 1 : 0)
    return out
  }

  /** 滚轮：WheelEvent.deltaY 与 deltaMode 折算成格数，向上为正（Unity 的 mouseScrollDelta.y） */
  wheelEvent(deltaY: number, deltaMode: number): void {
    const notches = deltaMode === 1 ? deltaY / 3 : deltaMode === 2 ? deltaY : deltaY / 100
    this.wheelDelta -= notches
  }

  /** 键入文字：可见字符原样，退格 \b，回车 \n */
  textEvent(text: string): void {
    this.typed += text
  }

  /** 窗口失焦：放开所有按住的键（产生抬起边沿）与所有手指，避免卡键 */
  blur(): void {
    for (const name of this.held) this.up.add(name)
    this.held.clear()
    this.lateUp.clear()
    this.mouseTouch = null
    for (const f of this.fingers.values()) f.ended = true
  }

  // ---- Engine 查询 ----

  axis(name: string): [number, number] {
    if (name === 'look') return [this.lookX, this.lookY]
    if (name !== 'move') return [0, 0]
    const h = this.held
    let x = 0, y = 0
    if (h.has('a') || h.has('leftarrow')) x -= 1
    if (h.has('d') || h.has('rightarrow')) x += 1
    if (h.has('s') || h.has('downarrow')) y -= 1
    if (h.has('w') || h.has('uparrow')) y += 1
    return [x, y]
  }

  key(name: string, mode: number): boolean {
    const n = normalizeKeyName(name)
    return mode === 1 ? this.down.has(n) : mode === 2 ? this.up.has(n) : this.held.has(n)
  }

  wheel(): number {
    return this.wheelDelta
  }

  textInput(): string {
    return this.typed
  }

  /** 每帧 tick 之后：清空边沿、本帧鼠标位移、滚轮与键入文字；推迟的抬起在这里生效 */
  endFrame(): void {
    this.down.clear()
    this.up.clear()
    for (const name of this.lateUp) {
      this.held.delete(name)
      this.up.add(name)
    }
    this.lateUp.clear()
    for (const [id, f] of this.fingers) if (f.ended) this.fingers.delete(id)
    this.lookX = this.lookY = 0
    this.wheelDelta = 0
    this.typed = ''
  }
}
