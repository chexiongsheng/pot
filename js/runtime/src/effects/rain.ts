/**
 * 雨丝（004 第 21.4 节）：一个 quad 实体，每滴一个实例，顶点着色器按时间下落、在相机周围的盒子里循环，
 * 沿速度方向拉伸成雨丝并面向相机，迎着太阳更亮。预乘 alpha，不写深度、不剔除。
 * 着色器移植自原 Unity PotRain.shader 与 web/rain.ts（两者均已删除，这里是唯一实现）；随机数用 mulberry32(1234)。
 */
import type { Context } from 'cordis'
import type { Shader } from '../gfx'
import type { Entity } from '../scene'
import { clamp01, has, mulberry32, srgbToLinear } from './util'

export interface RainInput {
  rain?: number
  /** sRGB rgba（scene.weather 已解析） */
  rainColor?: number[]
  wind?: number[]
  box?: number[]
  speed?: number
  length?: number
  width?: number
  drops?: number
}

export interface RainConfig {
  /** sRGB rgb + alpha */
  color: [number, number, number, number]
  box: [number, number, number]
  speed: number
  wind: [number, number]
  length: number
  width: number
  intensity: number
  drops: number
}

/** 雨丝参数缺省值（同原 PotRain.shader） */
export function defaultRain(): RainConfig {
  return { color: [0.7, 0.75, 0.8, 0.35], box: [28, 18, 28], speed: 11, wind: [1.2, 0.4], length: 0.9, width: 0.012, intensity: 1, drops: 8000 }
}

export const RAIN_VERTEX = `uniform vec4 uRainColor;
uniform vec3 uBox;
uniform float uSpeed;
uniform vec2 uWind;
uniform float uLen;
uniform float uWidth;
uniform float uIntensity;
out vec2 vRainUv;
out vec4 vTint;
void main() {
  vec3 cam = pot_CameraPos.xyz;
  vec3 box = uBox;
  float speed = uSpeed * (0.85 + 0.3 * aRnd.w);
  vec3 vel = vec3(uWind.x, -speed, uWind.y);
  vec3 p = aRnd.xyz * box + vel * pot_Time.x;
  p = cam + (fract((p - cam) / box + 0.5) - 0.5) * box;
  vec3 dir = normalize(vel);
  vec3 toCam = cam - p;
  float dist = length(toCam);
  vec3 V = toCam / max(dist, 1e-3);
  vec3 right = normalize(cross(dir, V) + 1e-5);
  float len = uLen * (0.7 + 0.6 * aRnd.y);
  vec3 wp = p + right * (pot_UV.x - 0.5) * uWidth * (1.0 + dist * 0.06) + dir * (pot_UV.y * len);
  gl_Position = pot_ViewProj * vec4(wp, 1.0);
  if (aRnd.w > uIntensity) gl_Position = vec4(0.0, 0.0, -1.0, 1.0);
  vRainUv = pot_UV;
  float fade = clamp((dist - 0.6) / 1.5, 0.0, 1.0) * clamp(1.0 - dist / (box.x * 0.5), 0.0, 1.0);
  float glow = pow(clamp(dot(-V, pot_SunDir.xyz), 0.0, 1.0), 5.0);
  vec3 c = uRainColor.rgb * (pot_Fog.rgb * 0.8 + 0.25) + pot_SunColor.rgb * glow * 0.5;
  vTint = vec4(c, uRainColor.a * fade * (0.6 + 0.4 * glow));
}
`

export const RAIN_FRAGMENT = `in vec2 vRainUv;
in vec4 vTint;
out vec4 fragColor;
void main() {
  float across = 1.0 - abs(vRainUv.x * 2.0 - 1.0);
  float along = sin(vRainUv.y * 3.14159);
  float a = vTint.a * across * along;
  fragColor = vec4(vTint.rgb * a, a);
}
`

/** 每滴 4 个随机数（aRnd.xyzw），依次取自 mulberry32(seed) */
export function rainInstances(drops: number, seed = 1234): Float32Array {
  const rnd = mulberry32(seed)
  const data = new Float32Array(drops * 4)
  for (let i = 0; i < data.length; i++) data[i] = rnd()
  return data
}

const clampDrops = (n: number) => Math.max(100, Math.min(60000, n))

export class Rain {
  readonly cfg = defaultRain()
  /** 是否建过（drops 首次确定） */
  created = false
  /** 当前是否显示 */
  active = false
  private _entity?: Entity
  private _shader?: Shader
  private _uploaded = 0

  constructor(private _own: Context) {}

  /**
   * 状态语义：给了 rain 时按 rain > 0 开关；没给时保持当前开关，只改参数。
   * drops 给了就用（0 或负数表示不画雨丝，例如地图自己画雨；其余夹到 100..60000），没给时首次为 8000、之后不变。
   * 其余字段局部覆盖。
   */
  apply(o: RainInput) {
    const cfg = this.cfg
    if (has(o.rain)) {
      const rain = clamp01(o.rain)
      if (rain <= 0) {
        this.active = false
        this._sync()
        return
      }
      this.active = true
      cfg.intensity = rain
    } else if (!this.created) return
    if (has(o.drops)) {
      const d = Math.trunc(o.drops)
      cfg.drops = d > 0 ? clampDrops(d) : 0
    } else if (!this.created) cfg.drops = 8000
    this.created = true
    const c = o.rainColor
    if (c) cfg.color = [c[0] ?? 1, c[1] ?? 1, c[2] ?? 1, c[3] ?? 1]
    if (o.wind && o.wind.length >= 2) cfg.wind = [o.wind[0], o.wind[1]]
    if (o.box && o.box.length >= 3) cfg.box = [o.box[0], o.box[1], o.box[2]]
    if (has(o.speed)) cfg.speed = o.speed
    if (has(o.length)) cfg.length = o.length
    if (has(o.width)) cfg.width = o.width
    this._sync()
  }

  /** 实体（测试与调试用） */
  get entity() {
    return this._entity
  }

  private _sync() {
    if (!this.active || this.cfg.drops <= 0) {
      this._entity?.visible(false)
      return
    }
    if (!this._entity) {
      const own = this._own
      this._shader ??= own.gfx.shader({ name: 'pot:rain', vertexSource: RAIN_VERTEX, fragmentSource: RAIN_FRAGMENT, instanced: { aRnd: 'vec4' } })
      if (this._shader.error) return
      this._entity = own.scene.spawn({ shape: 'quad', name: 'pot:rain', collider: false })
      this._entity.shader(this._shader, { blend: 'premultiplied', queue: 'transparent', cull: 'none', depthWrite: false, frustumCull: false, shadows: false, sceneDepth: false })
      this._uploaded = 0
    }
    const cfg = this.cfg
    const e = this._entity
    if (this._uploaded !== cfg.drops) {
      e.instances({ aRnd: 4 }, rainInstances(cfg.drops), cfg.drops)
      this._uploaded = cfg.drops
    }
    const [r, g, b, a] = cfg.color
    e.uniforms({
      uRainColor: [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b), a],
      uBox: cfg.box,
      uSpeed: cfg.speed,
      uWind: cfg.wind,
      uLen: cfg.length,
      uWidth: cfg.width,
      uIntensity: cfg.intensity,
    })
    e.visible(true)
  }
}
