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

  constructor(private el: FpsElement | null) {}

  /** 每帧调用一次；dt 为未截断的帧间隔（秒），不大于 0 的忽略（首帧 rAF 时间戳可能早于启动时刻） */
  frame(dt: number) {
    if (!(dt > 0)) return
    const sample = 1 / Math.max(0.0001, dt)
    this.fps = this.fps > 0 ? this.fps + (sample - this.fps) * 0.05 : sample
    const n = Math.round(this.fps)
    if (n === this.shown || !this.el) return
    this.shown = n
    this.el.textContent = `${n}fps`
  }
}
