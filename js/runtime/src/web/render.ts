/**
 * 渲染配置（004 第 20.3 节 web-3，照 PotRender.Configure）：post / sky / fog / weather / reflection / quality / refresh。
 * JSON 按 JsonUtility.FromJsonOverwrite 语义局部覆盖：缺省字段（数值为 NaN、开关为 -1、数组为 null）保持原值。
 * 本文件只保存状态并给出与着色器一致的 CPU 版天空辐射（环境光球谐用），不碰 WebGL；绘制在 gl.ts。
 * 颜色约定：材质颜色属性（天空各色、云色、雨色、雾色）按 sRGB 存，上传时转线性；sky.sun 照 Lin(Col(...)) 存线性 HDR。
 */
import { hdrColorToLinear, hdrToLinear, srgbToLinear, V3 } from './math'

export type C4 = [number, number, number, number]

export interface SkyConfig {
  zenith: C4
  horizon: C4
  horizonAway: C4
  ground: C4
  cloudColor: C4
  /** 线性 HDR（已转换） */
  sun: V3
  sunSize: number
  sunGlow: number
  clouds: number
  cloudSpeed: number
  horizonFog: number
  exposure: number
}

/** PotSky.shader 的属性缺省值 */
export function defaultSky(): SkyConfig {
  return {
    zenith: [0.26, 0.32, 0.4, 1],
    horizon: [0.98, 0.76, 0.56, 1],
    horizonAway: [0.44, 0.51, 0.58, 1],
    ground: [0.2, 0.2, 0.2, 1],
    cloudColor: [0.6, 0.6, 0.65, 1],
    sun: [hdrToLinear(4), hdrToLinear(3), hdrToLinear(2)],
    sunSize: 0.02,
    sunGlow: 1,
    clouds: 0.5,
    cloudSpeed: 0.01,
    horizonFog: 0.6,
    exposure: 1,
  }
}

/**
 * render('post') 在 Web 宿主只剩 SSAO 参数（004 第 21.6 节）：调色、bloom、暗角、抗锯齿等由运行时用 gfx 后处理链实现，
 * 运行时发来的 enabled 恒为 0，其余字段忽略。Web 目前没有 SSAO，只保存状态。
 */
export interface PostConfig {
  ao: number
  aoRadius: number
  aoDirect: number
}

/** URP SSAO 特性缺省：强度 1.6（Clear 时设回）、半径 0.035、直接光 0.25 */
export function defaultPost(): PostConfig {
  return { ao: 1.6, aoRadius: 0.035, aoDirect: 0.25 }
}

export interface QualityConfig {
  renderScale: number
  shadowDistance: number
  msaa: number
  hdr: boolean
  cascades: number
  shadowResolution: number
}

/** 缺省值同 PotPipeline 配置的 URP 资产：阴影 140 米、4 级级联、主光阴影图 4096 */
export function defaultQuality(): QualityConfig {
  return { renderScale: 1, shadowDistance: 140, msaa: 1, hdr: true, cascades: 4, shadowResolution: 4096 }
}

export interface PlanarConfig {
  /** 镜像相机存在（PotRender.planarCam != null） */
  enabled: boolean
  height: number
  scale: number
  /** 不进反射的层掩码 */
  exclude: number
  shadows: boolean
}

/**
 * 移动端画质上限（照 PotRender.MobileCaps，006 第 6.4、6.5、6.8、6.13 节）：画质档位照常下发，宿主在使用时再夹一道。
 * Web 本来就没有 SSAO，像素比上限由 boot 的 maxPixelRatio 负责，这里只管级联、MSAA 与平面反射。
 */
export interface MobileCaps {
  /** 总开关；关闭时下面各项都不生效 */
  enabled: boolean
  /** 阴影级联上限（1..4） */
  cascades: number
  /** MSAA 上限（1 表示关闭，只留游戏后处理链里的 SMAA/FXAA） */
  msaa: number
  /** 平面反射缩放上限（0 表示移动端不开平面反射） */
  planarScale: number
  /** 平面反射刷新间隔（每 N 帧画一次镜像相机，1..8） */
  planarEvery: number
  /** 主光阴影图边长上限（0 表示不限）；缺省 0，与 App 一致不另设上限，可用 potMobileShadowRes 调试 */
  shadowResolution: number
  /** 3D 画布像素比上限（0 表示不限）；缺省 2，与 App 的 MaxPixelRatio 一致 */
  pixelRatio: number
  /** 运行时降载下限：帧率持续偏低时最多把画质降到这一档（0 表示不允许运行时降载）；缺省 0，App 没有运行时降载，画质与 App 保持一致 */
  degradeFloor: number
  /** 帧率上限（0 表示不限）；移动端默认 30，与 App（Unity iOS 缺省 targetFrameRate 30）一致，不影响画质（006 第 6.16 节） */
  fps: number
}

/** 移动端缺省上限：级联 2、MSAA 1、倒影 0.25、倒影隔帧、像素比 2、限 30 帧（与 App 一致）；不另限阴影图、不做运行时降载 */
export function mobileCaps(enabled: boolean): MobileCaps {
  return {
    enabled, cascades: 2, msaa: 1, planarScale: 0.25, planarEvery: 2,
    shadowResolution: 0, pixelRatio: 2, degradeFloor: 0, fps: 30,
  }
}

/** 按 UA 判断是否移动设备：iPhone/iPad/iPod/Android/移动版浏览器，以及伪装成 Mac 的 iPadOS（有多点触控） */
export function isMobileDevice(userAgent: string, maxTouchPoints = 0): boolean {
  if (/iPhone|iPad|iPod|Android|Mobile|HarmonyOS|OpenHarmony/i.test(userAgent)) return true
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1
}

/**
 * 读取移动端上限：缺省按设备判断，URL 参数可覆盖（与 Runner 命令行同名，便于在 Mac 浏览器上验证移动端行为）：
 * potMobileCaps=0/1、potMobileCascades=N、potMobileMsaa=N、potMobilePlanar=缩放（0 关）、potMobilePlanarEvery=N
 */
export function readMobileCaps(search: string, mobile: boolean): MobileCaps {
  let q: URLSearchParams
  try {
    q = new URLSearchParams(search || '')
  } catch {
    q = new URLSearchParams()
  }
  const flag = q.get('potMobileCaps')
  const enabled = flag === null ? mobile : !(flag === '0' || flag.toLowerCase() === 'false')
  const caps = mobileCaps(enabled)
  const n = (k: string, lo: number, hi: number, int: boolean, fallback: number) => {
    const s = q.get(k)
    if (s === null || s === '') return fallback
    const v = Number(s)
    if (!isFinite(v)) return fallback
    return Math.max(lo, Math.min(hi, int ? Math.trunc(v) : v))
  }
  caps.cascades = n('potMobileCascades', 1, 4, true, caps.cascades)
  caps.msaa = n('potMobileMsaa', 1, 8, true, caps.msaa)
  caps.planarScale = n('potMobilePlanar', 0, 1, false, caps.planarScale)
  caps.planarEvery = n('potMobilePlanarEvery', 1, 8, true, caps.planarEvery)
  caps.shadowResolution = n('potMobileShadowRes', 0, 4096, true, caps.shadowResolution)
  caps.pixelRatio = n('potMobilePixelRatio', 0, 4, false, caps.pixelRatio)
  caps.degradeFloor = n('potDegrade', 0, 3, true, caps.degradeFloor)
  caps.fps = n('potMobileFps', 0, 240, false, caps.fps)
  return caps
}

type Json = Record<string, unknown>

function num(o: Json, k: string): number {
  const v = o[k]
  return typeof v === 'number' && isFinite(v) ? v : NaN
}

/** int 字段：缺省 -1；布尔按 0/1 */
function int(o: Json, k: string): number {
  const v = o[k]
  if (typeof v === 'boolean') return v ? 1 : 0
  return typeof v === 'number' && isFinite(v) ? Math.trunc(v) : -1
}

function arr(o: Json, k: string): number[] | null {
  const v = o[k]
  if (!Array.isArray(v)) return null
  return v.map((x) => (typeof x === 'number' && isFinite(x) ? x : 0))
}

const has = (v: number) => !Number.isNaN(v)
const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

/** PotRender.Col：少于 3 个分量时用 fallback */
function col(a: number[] | null, fallback: C4): C4 {
  if (!a || a.length < 3) return fallback
  return [a[0], a[1], a[2], a.length > 3 ? a[3] : 1]
}

/** Unity ClosestPowerOfTwo */
export function closestPowerOfTwo(v: number): number {
  if (v <= 1) return 1
  const lo = Math.pow(2, Math.floor(Math.log2(v)))
  const hi = lo * 2
  return v - lo < hi - v ? lo : hi
}

export class WebRenderConfig {
  /** 已设置的程序化天空（null 表示没设置，清屏用背景色） */
  sky: SkyConfig | null = null
  /** sky.ambient：环境光取自天空（球谐） */
  skyAmbient = false
  /** sky.reflection：实时反射探针（只拍天空）作为环境反射；null 表示探针不存在 */
  probe: { size: number } | null = null
  /** 高度雾与太阳散射（颜色与密度在 scene.env.fog） */
  fog = { height: 0, base: 0, sun: 0 }
  wetness = 0
  puddles = 0
  /** 全局 _PotRain（波纹）；雨丝由运行时用 gfx 绘制（004 第 21.4 节） */
  rain = 0
  planar: PlanarConfig = { enabled: false, height: 0, scale: 0.5, exclude: 0, shadows: false }
  quality: QualityConfig = defaultQuality()
  post: PostConfig = defaultPost()
  /** 游戏是否显式通过 render('post', { ao }) 配置过环境光遮蔽（WebGPU GTAO 据此按需开启） */
  aoExplicit = false
  /** 移动端画质上限（boot 按设备与 URL 参数设置；缺省关闭，测试与桌面不受影响） */
  caps: MobileCaps = mobileCaps(false)
  /**
   * 运行时降载等级（0 关闭）：帧率持续偏低时逐级降画质，持续达标后再逐级升回。
   * 1 关平面反射、2 级联减半、3 阴影距离与渲染缩放一起降。由 boot 的 RenderGovernor 驱动；缺省关闭，potDegrade=1..3 打开。
   */
  degrade = 0
  /** 降载发生的次数（stats 观察用） */
  degradeCount = 0
  /** reflection 配置版本：重新配置后渲染器下一帧必须画倒影 */
  planarVersion = 0
  /** 镜像相机累计实际渲染与跳过的帧数（stats 观察用） */
  planarRendered = 0
  planarSkipped = 0
  private eq: QualityConfig = defaultQuality()

  /** 实际生效的画质（quality → 移动端上限 → 运行时降载）；返回复用对象，调用方不要保存 */
  effectiveQuality(): QualityConfig {
    const q = this.quality, e = this.eq, c = this.caps, d = this.degrade
    e.renderScale = d >= 3 ? q.renderScale * 0.75 : q.renderScale
    e.hdr = q.hdr
    const maxCascades = c.enabled ? Math.min(q.cascades, c.cascades) : q.cascades
    e.cascades = d >= 2 ? Math.max(1, Math.ceil(maxCascades / 2)) : maxCascades
    e.msaa = c.enabled ? Math.min(q.msaa, c.msaa) : q.msaa
    e.shadowDistance = d >= 3 ? q.shadowDistance * 0.7 : q.shadowDistance
    const maxRes = c.enabled && c.shadowResolution > 0 ? Math.min(q.shadowResolution, c.shadowResolution) : q.shadowResolution
    e.shadowResolution = d >= 2 ? Math.max(256, maxRes / 2) : maxRes
    return e
  }

  /** 实际生效的平面反射缩放：桌面取配置值，移动端再夹到上限，运行时降载到 1 级后关闭（≤0 表示不画） */
  get planarScale(): number {
    if (this.degrade >= 1) return 0
    return this.caps.enabled ? Math.min(this.planar.scale, this.caps.planarScale) : this.planar.scale
  }

  /** 倒影里是否画阴影：移动端不画（倒影贴图只有 1/16 像素，阴影几乎看不出） */
  get planarShadows(): boolean {
    return this.planar.shadows && !this.caps.enabled
  }

  /** 平面反射刷新间隔：桌面每帧，移动端取上限 */
  get planarEvery(): number {
    return this.caps.enabled ? Math.max(1, this.caps.planarEvery | 0) : 1
  }

  /** 3D 画布的像素比上限（boot 的 resize 用） */
  get pixelRatioCap(): number {
    return this.caps.enabled && this.caps.pixelRatio > 0 ? this.caps.pixelRatio : Infinity
  }

  /** 当前渲染配置的只读快照（照 PotRender.RenderStats），浏览器控制台可用 __potApp.renderStats() 查看 */
  stats(): string {
    const e = this.effectiveQuality()
    return JSON.stringify({
      mobileCaps: this.caps.enabled, fpsCap: this.caps.enabled ? this.caps.fps : 0, ssao: false, renderScale: e.renderScale, shadowCascades: e.cascades, msaa: e.msaa,
      shadowResolution: e.shadowResolution, degrade: this.degrade, degradeCount: this.degradeCount,
      planarScale: this.planarScale, planarEvery: this.planarEvery, planarRendered: this.planarRendered, planarSkipped: this.planarSkipped,
    })
  }
  /** sky 或 refresh 后加一：渲染器据此重新捕捉环境反射与环境光 */
  envVersion = 0
  /** 天空配置版本（天空材质参数变化） */
  skyVersion = 0
  /** 设置环境光模式（sky.ambient 时改为天空；由 host 接到 scene.env.ambient） */
  onSkyAmbient: () => void = () => {}
  /** fog 配置里的颜色、密度写进 scene.env.fog（与 scene.fog 共用 _PotFogColor、_PotFogDensity） */
  onFog: (color: C4 | null, density: number) => void = () => {}
  /** sky.reflectionIntensity → RenderSettings.reflectionIntensity */
  onReflectionIntensity: (v: number) => void = () => {}

  configure(kind: string, json: string): string {
    let o: Json
    try {
      const v = JSON.parse(json || '{}')
      o = v && typeof v === 'object' && !Array.isArray(v) ? v : {}
    } catch (e: any) {
      return `JSON 解析失败：${e?.message ?? e}`
    }
    switch (kind) {
      case 'post': this.setPost(o); break
      case 'sky': this.setSky(o); break
      case 'fog': this.setFog(o); break
      case 'weather': this.setWeather(o); break
      case 'reflection': this.setReflection(o); break
      case 'quality': this.setQuality(o); break
      case 'refresh': this.envVersion++; break
      default: return '未知的渲染配置：' + kind
    }
    return ''
  }

  private setPost(o: Json): void {
    const p = this.post
    // SSAO：intensity 0 关闭
    const ao = num(o, 'ao')
    if (has(ao)) {
      p.ao = ao > 0 ? ao : 0
      this.aoExplicit = p.ao > 0
    }
    const r = num(o, 'aoRadius')
    if (has(r)) p.aoRadius = r
    const d = num(o, 'aoDirect')
    if (has(d)) p.aoDirect = d
  }

  private setSky(o: Json): void {
    const s = (this.sky ??= defaultSky())
    const c = (k: string, fallback: C4) => {
      const a = arr(o, k)
      return a ? col(a, fallback) : null
    }
    const zenith = c('zenith', [0, 0, 1, 1])
    if (zenith) s.zenith = zenith
    const horizon = c('horizon', [1, 1, 1, 1])
    if (horizon) s.horizon = horizon
    const away = c('horizonAway', [1, 1, 1, 1])
    if (away) s.horizonAway = away
    const ground = c('ground', [0.5, 0.5, 0.5, 1])
    if (ground) s.ground = ground
    const cloud = c('cloudColor', [0.5, 0.5, 0.5, 1])
    if (cloud) s.cloudColor = cloud
    const sun = c('sun', [1, 1, 1, 1])
    if (sun) s.sun = hdrColorToLinear(sun[0], sun[1], sun[2])
    for (const k of ['sunSize', 'sunGlow', 'clouds', 'cloudSpeed', 'horizonFog', 'exposure'] as const) {
      const v = num(o, k)
      if (has(v)) s[k] = v
    }
    const ambient = int(o, 'ambient')
    if (ambient >= 0) this.skyAmbient = ambient > 0
    if (this.skyAmbient) this.onSkyAmbient()
    const ri = num(o, 'reflectionIntensity')
    if (has(ri)) this.onReflectionIntensity(clamp01(ri))
    const reflection = int(o, 'reflection')
    if (reflection !== 0) {
      this.probe ??= { size: 128 }
      const size = int(o, 'reflectionSize')
      if (size > 0) this.probe.size = closestPowerOfTwo(Math.max(16, Math.min(1024, size)))
    } else this.probe = null
    this.skyVersion++
    this.envVersion++
  }

  private setFog(o: Json): void {
    const color = arr(o, 'color')
    const density = num(o, 'density')
    if (color || has(density)) this.onFog(color ? col(color, [0.5, 0.5, 0.5, 1]) : null, has(density) ? Math.max(0, density) : NaN)
    const height = num(o, 'height')
    if (has(height)) this.fog.height = Math.max(0, height)
    const base = num(o, 'base')
    if (has(base)) this.fog.base = base
    const sun = num(o, 'sun')
    if (has(sun)) this.fog.sun = Math.max(0, sun)
  }

  /** 只有材质读的全局量；雨丝（drops、rainColor 等）由运行时用 gfx 绘制，宿主忽略（004 第 21.4 节） */
  private setWeather(o: Json): void {
    const wetness = num(o, 'wetness')
    if (has(wetness)) this.wetness = clamp01(wetness)
    const puddles = num(o, 'puddles')
    if (has(puddles)) this.puddles = clamp01(puddles)
    const rain = num(o, 'rain')
    if (has(rain)) this.rain = clamp01(rain)
  }

  private setReflection(o: Json): void {
    const p = this.planar
    this.planarVersion++
    const height = num(o, 'height')
    if (has(height)) p.height = height
    const scale = num(o, 'scale')
    if (has(scale)) p.scale = Math.max(0.1, Math.min(1, scale))
    const exclude = int(o, 'exclude')
    if (exclude >= 0) p.exclude = exclude
    if (int(o, 'enabled') === 0 || (has(scale) && scale <= 0) || this.planarScale <= 0) {
      p.enabled = false
      p.shadows = false
      return
    }
    if (!p.enabled) {
      p.enabled = true
      p.shadows = false
    }
    const shadows = int(o, 'shadows')
    if (shadows >= 0) p.shadows = shadows > 0
  }

  private setQuality(o: Json): void {
    const q = this.quality
    const rs = num(o, 'renderScale')
    if (has(rs)) q.renderScale = Math.max(0.25, Math.min(2, rs))
    const sd = num(o, 'shadowDistance')
    if (has(sd)) q.shadowDistance = Math.max(0, sd)
    const msaa = int(o, 'msaa')
    if (msaa >= 0) q.msaa = msaa >= 8 ? 8 : msaa >= 4 ? 4 : msaa >= 2 ? 2 : 1
    const hdr = int(o, 'hdr')
    if (hdr >= 0) q.hdr = hdr > 0
    const cascades = int(o, 'cascades')
    if (cascades > 0) q.cascades = Math.max(1, Math.min(4, cascades))
    const res = int(o, 'shadowResolution')
    if (res > 0) q.shadowResolution = closestPowerOfTwo(res)
  }

  /** 冷重启（PotRender.Clear + ResetGlobals）；画质是渲染管线资产的设置，不随冷重启复位 */
  reset(): void {
    this.sky = null
    this.skyAmbient = false
    this.probe = null
    this.fog = { height: 0, base: 0, sun: 0 }
    this.wetness = 0
    this.puddles = 0
    this.rain = 0
    this.planar = { enabled: false, height: 0, scale: 0.5, exclude: 0, shadows: false }
    this.post = defaultPost()
    this.aoExplicit = false
    this.skyVersion++
    this.envVersion++
  }
}

/**
 * 运行时降载器（006 第 6.14 节）：按帧时间加权平均判断，持续偏低就升 render.degrade，
 * 持续达标再降回去。这样「进去一会儿掉到个位数」时不是干等着，而是自动退到能跑满 30 帧的画质。
 * 上台阶比下台阶慢（升要多等 3 倍时间），避免在阈值附近来回跳。
 */
export class RenderGovernor {
  /** 加权帧时间（毫秒）与升回所需的连续达标时间（毫秒） */
  private ms = 0
  private good = 0
  private bad = 0
  private samples = 0
  private level = 0
  /** 运行时钟（毫秒，按喂进来的帧时间累加） */
  private clock = 0
  /** 上次升级的时刻；升级后很快又降回来说明升不得，升级所需的达标时间翻倍（最多 16 倍） */
  private upAt = -Infinity
  private upFactor = 1

  constructor(
    private readonly render: WebRenderConfig,
    /** 帧率低于这个值就降载（缺省 26：稳定 30 帧的机器不会被动） */
    readonly lowFps = 26,
    /** 帧率高于这个值才考虑升回（缺省 34；有帧率上限时取 上限 - 1.5） */
    readonly highFps = 34,
    /** 观察多久再决定（毫秒，缺省 1500） */
    readonly window = 1500,
  ) {}

  get current(): number {
    return this.level
  }

  /** 平滑后的帧率（统计与显示用） */
  get fps(): number {
    return this.ms > 0 ? 1000 / this.ms : 0
  }

  /** 每帧给一次实际帧时间（秒，传 requestAnimationFrame 的原始间隔）。返回是否改了降载等级 */
  update(dt: number): boolean {
    if (!(dt > 0) || dt > 0.5) return false
    const ms = dt * 1000
    this.clock += ms
    this.ms = this.samples === 0 ? ms : this.ms * 0.9 + ms * 0.1
    this.samples++
    const floor = this.render.caps.degradeFloor
    if (floor <= 0) return false
    const fps = this.fps
    if (this.samples < 30) return false
    // 限帧时帧率到不了 34，升回的门槛改为贴近上限
    const cap = this.render.caps.enabled ? this.render.caps.fps : 0
    const high = cap > 0 ? Math.min(this.highFps, cap - 1.5) : this.highFps
    if (fps < this.lowFps) {
      this.good = 0
      this.bad += ms
      if (this.bad >= this.window && this.level < floor) {
        this.bad = 0
        this.samples = 0
        this.level++
        this.render.degrade = this.level
        this.render.degradeCount++
        // 刚升上去 20 秒内又掉下来：下次升级要等更久，避免来回跳
        if (this.clock - this.upAt < 20000) this.upFactor = Math.min(16, this.upFactor * 2)
        return true
      }
      return false
    }
    this.bad = 0
    if (fps > high && this.level > 0) {
      this.good += ms
      if (this.good >= this.window * 3 * this.upFactor) {
        this.good = 0
        this.samples = 0
        this.level--
        this.render.degrade = this.level
        this.upAt = this.clock
        return true
      }
    } else this.good = 0
    return false
  }
}

// ---------------- 天空辐射（与 PotSky.shader 同式，CPU 版） ----------------
const fract = (x: number) => x - Math.floor(x)
const sat = (x: number) => Math.max(0, Math.min(1, x))
const smoothstep = (a: number, b: number, x: number) => {
  const t = sat((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}
const mix = (a: number, b: number, t: number) => a + (b - a) * t

/** PotCommon.hlsl 的 PotHash */
export function potHash(x: number, y: number): number {
  let px = fract(x * 123.34)
  let py = fract(y * 456.21)
  const d = px * (px + 45.32) + py * (py + 45.32)
  px += d
  py += d
  return fract(px * py)
}

export function potNoise(x: number, y: number): number {
  const ix = Math.floor(x), iy = Math.floor(y)
  let fx = x - ix, fy = y - iy
  fx = fx * fx * (3 - 2 * fx)
  fy = fy * fy * (3 - 2 * fy)
  const a = potHash(ix, iy)
  const b = potHash(ix + 1, iy)
  const c = potHash(ix, iy + 1)
  const d = potHash(ix + 1, iy + 1)
  return mix(mix(a, b, fx), mix(c, d, fx), fy)
}

function cloudFbm(x: number, y: number): number {
  let v = 0
  let a = 0.5
  for (let i = 0; i < 5; i++) {
    v += a * potNoise(x, y)
    x = x * 2.07 + 13.7
    y = y * 2.07 + 7.3
    a *= 0.5
  }
  return v
}

export interface SkyInputs {
  sky: SkyConfig
  /** 指向太阳（_PotSunDir） */
  sunDir: V3
  /** _PotFogColor（线性）、_PotFogDensity、_PotFogSun、_PotSunColor（线性 × 强度） */
  fogColor: V3
  fogDensity: number
  fogSun: number
  sunColor: V3
  time: number
}

const lin = (c: C4): V3 => [srgbToLinear(c[0]), srgbToLinear(c[1]), srgbToLinear(c[2])]

/** PotSky.shader 的 frag：方向 d（不必归一化）的线性辐射 */
export function skyRadiance(inp: SkyInputs, dx: number, dy: number, dz: number, out: number[] = [0, 0, 0]): number[] {
  const s = inp.sky
  const dl = Math.hypot(dx, dy, dz) || 1
  dx /= dl; dy /= dl; dz /= dl
  let sx = inp.sunDir[0], sy = inp.sunDir[1] + 1e-4, sz = inp.sunDir[2]
  const sl = Math.hypot(sx, sy, sz) || 1
  sx /= sl; sy /= sl; sz /= sl
  const h = dy
  let dhx = dx + 1e-5, dhz = dz + 1e-5
  const dhl = Math.hypot(dhx, dhz) || 1
  dhx /= dhl; dhz /= dhl
  let shx = sx + 1e-5, shz = sz + 1e-5
  const shl = Math.hypot(shx, shz) || 1
  shx /= shl; shz /= shl
  const towards = (dhx * shx + dhz * shz) * 0.5 + 0.5
  const zen = lin(s.zenith), hor = lin(s.horizon), away = lin(s.horizonAway), gnd = lin(s.ground), cloud = lin(s.cloudColor)
  const sun = s.sun
  const kt = smoothstep(0.2, 1, towards)
  const up = sat(h)
  const ku = Math.pow(up, 0.45)
  const kg = sat(-h * 5)
  const mu = dx * sx + dy * sy + dz * sz
  const smu = sat(mu)
  const glow = (0.18 * Math.pow(smu, 4) + 0.45 * Math.pow(smu, 32) + 1.2 * Math.pow(smu, 400)) * s.sunGlow * (0.4 + 0.6 * sat(1 - h * 2))
  let disc = smoothstep(Math.cos(s.sunSize * 1.25), Math.cos(s.sunSize), mu)
  const col = [0, 0, 0]
  for (let i = 0; i < 3; i++) {
    const horizon = mix(away[i], hor[i], kt)
    col[i] = mix(mix(horizon, zen[i], ku), gnd[i], kg) + sun[i] * glow
  }
  if (s.clouds > 0.001 && h > -0.02) {
    const k = (1 / (Math.max(h, 0) + 0.12)) * 0.9
    const t = inp.time * s.cloudSpeed
    const c = cloudFbm(dx * k + t, dz * k + t * 0.35)
    const cov = smoothstep(1 - s.clouds, 1 - s.clouds + 0.3, c) * smoothstep(-0.02, 0.15, h)
    const thick = smoothstep(1 - s.clouds, 1.1, c)
    const m3 = Math.pow(smu, 3), m12 = Math.pow(smu, 12)
    for (let i = 0; i < 3; i++) {
      const lit = cloud[i] * (0.7 + 0.3 * up) + sun[i] * 0.12 * m3
      const dark = cloud[i] * 0.55
      const cc = mix(lit, dark, thick * 0.7) + sun[i] * 0.35 * m12 * (1 - thick)
      col[i] = mix(col[i], cc, cov * 0.92)
    }
    disc *= 1 - sat(cov * 1.5)
  }
  const fogAmt = inp.fogDensity > 0.0001 ? sat(Math.exp(-Math.max(h, 0) * 9) * s.horizonFog) : 0
  const fs = Math.pow(sat(dx * inp.sunDir[0] + dy * inp.sunDir[1] + dz * inp.sunDir[2]), 8) * inp.fogSun
  for (let i = 0; i < 3; i++) {
    const c = col[i] + sun[i] * disc * 25
    out[i] = mix(c, inp.fogColor[i] + inp.sunColor[i] * fs, fogAmt) * s.exposure
  }
  return out
}

/**
 * 天空的二阶球谐环境光（DynamicGI.UpdateEnvironment 后的 SampleSH）：返回 9 个 RGB 系数（27 个数），
 * 已乘余弦卷积与基函数常数，着色器按 [1, y, z, x, xy, yz, 3z²−1, xz, x²−y²] 点乘即得 E/π（常量天空 c 得 c）。
 */
export function skySH(inp: SkyInputs, rows = 32, cols = 64): Float32Array {
  const acc = new Float64Array(27)
  const c = [0, 0, 0]
  let wsum = 0
  for (let r = 0; r < rows; r++) {
    const theta = ((r + 0.5) / rows) * Math.PI
    const st = Math.sin(theta), ct = Math.cos(theta)
    for (let k = 0; k < cols; k++) {
      const phi = ((k + 0.5) / cols) * Math.PI * 2
      const x = st * Math.cos(phi), z = st * Math.sin(phi), y = ct
      skyRadiance(inp, x, y, z, c)
      const w = st
      wsum += w
      const ys = [
        0.282095, 0.488603 * y, 0.488603 * z, 0.488603 * x,
        1.092548 * x * y, 1.092548 * y * z, 0.315392 * (3 * z * z - 1), 1.092548 * x * z, 0.546274 * (x * x - y * y),
      ]
      for (let i = 0; i < 9; i++) for (let j = 0; j < 3; j++) acc[i * 3 + j] += c[j] * ys[i] * w
    }
  }
  // ∫ ≈ 4π · Σ(L·Y·w) / Σw；再乘 A_l/π（1、2/3、1/4）与基函数常数
  const norm = (4 * Math.PI) / wsum
  const band = [1, 2 / 3, 2 / 3, 2 / 3, 0.25, 0.25, 0.25, 0.25, 0.25]
  const basis = [0.282095, 0.488603, 0.488603, 0.488603, 1.092548, 1.092548, 0.315392, 1.092548, 0.546274]
  const out = new Float32Array(27)
  for (let i = 0; i < 9; i++) for (let j = 0; j < 3; j++) out[i * 3 + j] = acc[i * 3 + j] * norm * band[i] * basis[i]
  return out
}

/** 按 skySH 系数求方向 n 的环境光（测试与 CPU 侧用） */
export function evalSH(sh: ArrayLike<number>, x: number, y: number, z: number): V3 {
  const b = [1, y, z, x, x * y, y * z, 3 * z * z - 1, x * z, x * x - y * y]
  const out: V3 = [0, 0, 0]
  for (let i = 0; i < 9; i++) for (let j = 0; j < 3; j++) out[j] += sh[i * 3 + j] * b[i]
  return out
}
