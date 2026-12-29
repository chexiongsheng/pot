/**
 * Web 帧率显示（004 第 20.6 节）：照 Runner 外壳状态条里的帧率，画布容器左下角一行小字。
 * 平滑照 PotRunner.Update：每帧向 1 / dt 逼近 5%；第一个样本直接取值。显示的整数变了才写元素，避免每帧改 DOM。
 * 只用到 textContent，Node 测试里用假元素即可。
 */

/** 用到的元素接口（HTMLElement 的子集） */
export interface FpsElement {
  textContent: string | null
}

export class FpsMeter {
  /** 平滑后的帧率；还没有样本时为 0 */
  fps = 0
  private shown = -1
  /** 诊断条接管了元素时不再写帧率 */
  silent = false

  constructor(private el: FpsElement | null) {}

  /** 每帧调用一次；dt 为未截断的帧间隔（秒），不大于 0 的忽略（首帧 rAF 时间戳可能早于启动时刻） */
  frame(dt: number) {
    if (!(dt > 0)) return
    const sample = 1 / Math.max(0.0001, dt)
    this.fps = this.fps > 0 ? this.fps + (sample - this.fps) * 0.05 : sample
    const n = Math.round(this.fps)
    if (n === this.shown || !this.el || this.silent) return
    this.shown = n
    this.el.textContent = `${n}fps`
  }
}

/**
 * 诊断条（URL 参数 potDiag=1，006 第 6.16 节）：每 0.5 秒把这段时间的平均值写到帧率元素上，例如
 * `17fps 帧58.8 JS12.1(逻辑4.0 渲染7.1 界面0.9 峰20) 步/帧3.2 丢1.20s 降3 物512 图40 声6`。
 * 「帧」远大于「JS」说明时间花在 GPU（或浏览器合成、发热降频）；两者接近说明卡在 JS。
 * 物体、贴图、声音数持续上涨说明有东西没回收。
 */
export class FrameDiag {
  readonly on: boolean
  private n = 0
  private frameMs = 0
  private tick = 0
  private render = 0
  private ui = 0
  private peak = 0
  private elapsed = 0
  private fixed0 = -1

  constructor(search: string, private el: FpsElement | null, public tag = '', allowNoEl = false) {
    let v: string | null = null
    try {
      v = new URLSearchParams(search || '').get('potDiag')
    } catch {}
    this.on = (!!el || allowNoEl) && v !== null && v !== '0' && v.toLowerCase() !== 'false'
  }

  /** 每帧调用；时间单位：raw 为秒，其余为毫秒。每 0.5 秒生成一次诊断文本并返回 */
  frame(raw: number, tickMs: number, renderMs: number, uiMs: number, fixedFrame: number, fixedDropped: number,
    degrade: number, objects: number, textures: number, sounds: number, fps: number): string | null {
    if (!this.on || !(raw > 0) || raw > 1) return null
    if (this.fixed0 < 0) this.fixed0 = fixedFrame
    const js = tickMs + renderMs + uiMs
    this.n++
    this.frameMs += raw * 1000
    this.tick += tickMs
    this.render += renderMs
    this.ui += uiMs
    if (js > this.peak) this.peak = js
    this.elapsed += raw
    if (this.elapsed < 0.5) return null
    const n = this.n
    const f = (v: number) => (v / n).toFixed(1)
    const prefix = this.tag ? `${this.tag} ` : ''
    const text = `${prefix}${Math.round(fps)}fps 帧${f(this.frameMs)} JS${f(this.tick + this.render + this.ui)}` +
      `(逻辑${f(this.tick)} 渲染${f(this.render)} 界面${f(this.ui)} 峰${this.peak.toFixed(0)})` +
      ` 步/帧${((fixedFrame - this.fixed0) / n).toFixed(1)} 丢${fixedDropped.toFixed(2)}s 降${degrade}` +
      ` 物${objects} 图${textures} 声${sounds}`
    if (this.el) this.el.textContent = text
    this.n = 0
    this.frameMs = this.tick = this.render = this.ui = this.peak = this.elapsed = 0
    this.fixed0 = fixedFrame
    return text
  }
}
