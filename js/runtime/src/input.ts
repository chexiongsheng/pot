/**
 * input：只读输入。虚拟输入（开发工具注入）由宿主合并，JS 侧无感知。
 * 触屏的摇杆与屏幕按钮由 touch.ts 实现（004 第 6.6、20.4 节），在这里与宿主输入合并。
 */
import { Context, Service } from 'cordis'
import type { Host } from './host'
import { TouchPad } from './touch'
import type { TouchControls } from './touch'
import type { UIService } from './ui'

declare module 'cordis' {
  interface Context {
    input: InputService
  }
}

export class InputService extends Service {
  /** 触屏层：摇杆、视角拖动、屏幕按钮 */
  readonly touchPad = new TouchPad()

  constructor(ctx: Context, private _host: Host) {
    super(ctx, 'input')
  }

  /** move：WASD/方向键（触屏为摇杆），look：鼠标增量（触屏按钮显示时为视角拖动）。返回 { x, y } */
  axis(name = 'move') {
    const pad = this.touchPad
    if (name === 'move') {
      const s = pad.stick()
      if (s) return { x: s[0], y: s[1] }
    } else if (name === 'look' && pad.shown) {
      // 宿主的 look 此时只来自第一根手指的鼠标模拟，不用
      return { x: pad.look[0], y: pad.look[1] }
    }
    const [x, y] = this._host.engine.axis(name)
    return { x, y }
  }

  /** 按住。鼠标按键用 mouse0（左）、mouse1（右）、mouse2（中） */
  key(name: string) {
    return this._key(name, 0)
  }

  /** 本帧按下 */
  pressed(name: string) {
    return this._key(name, 1)
  }

  /** 本帧抬起 */
  released(name: string) {
    return this._key(name, 2)
  }

  private _key(name: string, mode: number) {
    const pad = this.touchPad
    if (pad.key(name, mode)) return true
    // 触屏按钮显示时，宿主用手指模拟的鼠标键都不算（移动、转视角时不误开火/误瞄准）。
    // Web 只把第一根手指模拟成 mouse0；Unity 的 simulateMouseWithTouches 在多指时还会产生 mouse1/mouse2
    if (pad.maskMouse && /^mouse\d$/.test(name.toLowerCase())) return false
    return this._host.engine.key(name, mode)
  }

  /** 锁定并隐藏鼠标（第一人称视角）；false 释放。不传参数时只返回当前是否锁定；触屏时返回游戏请求的状态（手机没有指针锁） */
  cursor(locked?: boolean) {
    if (locked !== undefined) {
      this.touchPad.wantLock = !!locked
      this._host.engine.cursor(locked)
    }
    return this.touchPad.active ? this.touchPad.wantLock : this._host.engine.cursorLocked()
  }

  /**
   * 触屏布局（004 第 6.6 节）：摇杆、视角拖动与屏幕按钮；undefined 恢复为只有左半屏摇杆。
   * 用 World 时写在 defineGame 的 controls.touch 里，不用直接调。actions 用来把按钮的 action 换成键
   */
  touchControls(config?: TouchControls | null, actions?: Record<string, string | string[]>) {
    const bad = this.touchPad.configure(config, actions)
    if (bad.length) this.ctx.logger('input').warn('触屏按钮 %s 没有可用的键（action 不在 controls.actions 里，或缺少 at）', bad.join('、'))
  }

  /** 最近的输入是否来自触屏 */
  touching() {
    return this.touchPad.active
  }

  /** 显示或藏起一个触屏按钮（配置里 hidden: true 的缺省藏起，例如靠近中继才出“交互”）；每帧调用即可 */
  touchButton(name: string, visible: boolean) {
    this.touchPad.setVisible(name, visible)
  }

  /** 运行时每帧开头调用：读触点 */
  beginFrame() {
    this.touchPad.sample(this._host.engine)
  }

  /** 运行时每个游戏帧提交界面前调用：触屏按钮画在最上层 */
  drawTouch(ui: UIService) {
    this.touchPad.draw(ui)
  }

  /** 鼠标位置（像素，左上角为原点，与 ctx.ui 坐标一致） */
  mouse() {
    const [x, y] = this._host.engine.mouse()
    return { x, y }
  }

  /** 屏幕尺寸（像素） */
  screen() {
    const [width, height] = this._host.engine.screen()
    return { width, height }
  }

  /** 本帧滚轮增量 */
  wheel() {
    return this._host.engine.wheel()
  }

  /** 本帧键入的文字：退格为 \b，回车为 \n（输入框用；只有桌面键盘） */
  text(): string {
    return this._host.engine.textInput?.() ?? ''
  }

  /** 窗口是否有焦点（失焦时可以自动暂停） */
  focused() {
    return this._host.engine.focused()
  }
}
