/**
 * Web 加载界面（004 第 20.6 节）：index.html 里的 #pot-loading，照 Runner 外壳的 DrawLoading 显示游戏名、进度条与一行文字。
 * 下载阶段由 index.html 的内联脚本更新，boot() 之后由这里接管同一个元素。
 * 进度未知时进度条加 pot-indeterminate 类，由 CSS 动画画来回移动的滑块（帧循环停住时也在动）。
 * 只用到很少的 DOM 接口，Node 测试里用假元素即可。
 */

/** 用到的元素接口（HTMLElement 的子集） */
export interface SplashElement {
  textContent: string | null
  style: { display: string; width: string }
  classList: { add(name: string): void; remove(name: string): void }
  querySelector(selector: string): SplashElement | null
}

/** 进度文字：progress 小于 0 或不是数（未知）时不显示百分比 */
export function splashLabel(progress: number, text: string): { percent: number | null; label: string } {
  const known = typeof progress === 'number' && progress >= 0
  const percent = known ? Math.round(Math.min(1, progress) * 100) : null
  const t = text || '加载中'
  return { percent, label: percent === null ? t : `${percent}%  ${t}` }
}

export class Splash {
  private bar: SplashElement | null
  private fill: SplashElement | null
  private text: SplashElement | null
  private failed = false

  constructor(private el: SplashElement | null) {
    this.bar = el?.querySelector('.pot-bar') ?? null
    this.fill = this.bar?.querySelector('i') ?? null
    this.text = el?.querySelector('.pot-text') ?? null
  }

  /** 显示进度；没有进度条的元素（自写页面）只写文字 */
  progress(progress: number, text: string) {
    const el = this.el
    if (!el || this.failed) return
    el.style.display = ''
    const { percent, label } = splashLabel(progress, text)
    if (!this.bar || !this.fill || !this.text) {
      el.textContent = label
      return
    }
    if (percent === null) {
      this.bar.classList.add('pot-indeterminate')
      this.fill.style.width = ''
    } else {
      this.bar.classList.remove('pot-indeterminate')
      this.fill.style.width = `${Math.min(1, progress) * 100}%`
    }
    this.text.textContent = label
  }

  /** 报错：整个元素换成错误文字（CSS 的 .pot-error 放到左上角）；元素不存在时打到控制台 */
  error(text: string) {
    const el = this.el
    if (!el) {
      console.error(text)
      return
    }
    this.failed = true
    el.style.display = ''
    el.classList.add('pot-error')
    el.textContent = text
  }

  hide() {
    if (this.el && !this.failed) this.el.style.display = 'none'
  }
}
