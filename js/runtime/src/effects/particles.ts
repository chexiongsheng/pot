/**
 * 粒子迸发（004 第 21.5 节）：模拟移植自原 web/particles.ts 与 Unity PotRender.Burst（两者均已删除，这里是唯一实现），绘制用 gfx 实例。
 * 每种 kind 一个粒子池（spark 火花 / glow 光点 / smoke 烟尘），上限各 4000，世界空间模拟，满了丢弃新粒子（ParticleSystem.Emit 同）。
 * 颜色：HDR 规则转线性后除以 max(1, 最大分量)，alpha 保留；再乘生命周期渐变。
 * spark 的世界碰撞用射线近似（bounce 0.3、dampen 0.5、lifetimeLoss 0.2）；smoke 的速度阻尼 0.08 按 30 帧每秒换算成与帧率无关。
 * 绘制：每种一个 quad 实体，实例为 iPos（位置 + 尺寸）、iVel（速度）、iColor；半轴在顶点着色器里按相机算。
 */
import type { Context } from 'cordis'
import type { Shader } from '../gfx'
import type { RaycastResult } from '../host'
import type { Entity } from '../scene'
import { hdrColorToLinear } from './util'

export type ParticleKind = 'spark' | 'glow' | 'smoke'

/** 建实体（也是绘制）的顺序 */
export const PARTICLE_KINDS: ParticleKind[] = ['smoke', 'spark', 'glow']
export const MAX_PARTICLES = 4000
const GRAVITY = -9.81

export interface KindStyle {
  gravity: number
  /** add 为 (SrcAlpha, One)，alpha 为 (SrcAlpha, OneMinusSrcAlpha) */
  blend: 'add' | 'alpha'
  /** PotUnlit 的 _FogMode：1 混向雾色，2 乘透过率 */
  fog: number
  /** 沿速度拉伸（ParticleSystemRenderMode.Stretch，velocityScale） */
  stretch: number
  collide: boolean
  /** limitVelocityOverLifetime.dampen（limit 0） */
  dampen: number
}

export const KIND_STYLES: Record<ParticleKind, KindStyle> = {
  spark: { gravity: 1, blend: 'add', fog: 2, stretch: 0.035, collide: true, dampen: 0 },
  glow: { gravity: 0, blend: 'add', fog: 2, stretch: 0, collide: false, dampen: 0 },
  smoke: { gravity: -0.04, blend: 'alpha', fog: 1, stretch: 0, collide: false, dampen: 0.08 },
}

/** 生命周期曲线：t 为 age/life（0 到 1），写入 out = [r, g, b, a, sizeMul] */
export function kindCurve(kind: ParticleKind, t: number, out: number[]): number[] {
  t = t < 0 ? 0 : t > 1 ? 1 : t
  switch (kind) {
    case 'smoke':
      out[0] = 1; out[1] = 1; out[2] = 1
      out[3] = t < 0.12 ? t / 0.12 : 1 - (t - 0.12) / 0.88
      out[4] = 0.5 + 1.1 * t
      break
    case 'glow':
      out[0] = 1; out[1] = 1; out[2] = 1
      out[3] = 1 - t
      out[4] = 1 - 0.7 * t
      break
    default:
      out[0] = 1; out[1] = 1 - 0.45 * t; out[2] = 1 - 0.7 * t
      out[3] = t < 0.5 ? 1 : 1 - (t - 0.5) / 0.5
      out[4] = 1
  }
  return out
}

export class ParticlePool {
  readonly style: KindStyle
  count = 0
  readonly pos = new Float32Array(MAX_PARTICLES * 3)
  readonly vel = new Float32Array(MAX_PARTICLES * 3)
  /** 起始颜色（线性 rgb + alpha） */
  readonly color = new Float32Array(MAX_PARTICLES * 4)
  readonly size = new Float32Array(MAX_PARTICLES)
  readonly age = new Float32Array(MAX_PARTICLES)
  readonly life = new Float32Array(MAX_PARTICLES)

  constructor(readonly kind: ParticleKind) {
    this.style = KIND_STYLES[kind]
  }

  /** 删除第 i 个（末尾挪过来） */
  remove(i: number): void {
    const j = --this.count
    if (i === j) return
    this.pos.copyWithin(i * 3, j * 3, j * 3 + 3)
    this.vel.copyWithin(i * 3, j * 3, j * 3 + 3)
    this.color.copyWithin(i * 4, j * 4, j * 4 + 4)
    this.size[i] = this.size[j]
    this.age[i] = this.age[j]
    this.life[i] = this.life[j]
  }
}

export type ParticleRaycast = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDistance: number) => RaycastResult | null

/** 迸发参数（scene.burst 已把颜色解析为 sRGB rgba × intensity）；字段缺省同原 PotRender.Burst */
export interface BurstInput {
  kind?: string
  pos?: ArrayLike<number>
  dir?: ArrayLike<number>
  color?: ArrayLike<number>
  count?: number
  speed?: number
  speedJitter?: number
  spread?: number
  size?: number
  sizeJitter?: number
  life?: number
  lifeJitter?: number
}

const num = (v: unknown, d: number) => (typeof v === 'number' && isFinite(v) ? v : d)

/** 纯模拟（不碰 gfx），测试可单独用 */
export class ParticleSim {
  readonly pools = new Map<ParticleKind, ParticlePool>()

  constructor(public raycast: ParticleRaycast | null = null, public rand: () => number = Math.random) {}

  pool(kind: ParticleKind): ParticlePool {
    let p = this.pools.get(kind)
    if (!p) {
      p = new ParticlePool(kind)
      this.pools.set(kind, p)
    }
    return p
  }

  /** 当前存活粒子总数 */
  get alive(): number {
    let n = 0
    for (const p of this.pools.values()) n += p.count
    return n
  }

  /** Unity Random.onUnitSphere */
  private onUnitSphere(): [number, number, number] {
    const z = this.rand() * 2 - 1
    const a = this.rand() * Math.PI * 2
    const r = Math.sqrt(Math.max(0, 1 - z * z))
    return [r * Math.cos(a), r * Math.sin(a), z]
  }

  /** 发射；没有 pos 时忽略。返回所用的 kind（忽略时为 null） */
  burst(raw: BurstInput): ParticleKind | null {
    const pos = raw.pos
    if (!pos || pos.length < 3) return null
    // 不认识的 kind 走 spark 外观（PotRender.Particles 的 default 分支）
    const kind: ParticleKind = raw.kind === 'glow' || raw.kind === 'smoke' ? raw.kind : 'spark'
    const pool = this.pool(kind)
    const speed0 = num(raw.speed, 4), speedJitter = num(raw.speedJitter, 0.5)
    const size0 = num(raw.size, 0.05), sizeJitter = num(raw.sizeJitter, 0.5)
    const life0 = num(raw.life, 0.4), lifeJitter = num(raw.lifeJitter, 0.3)
    const spreadRaw = num(raw.spread, 0.5)
    let dx = 0, dy = 1, dz = 0
    const dir = raw.dir
    if (dir && dir.length >= 3) {
      dx = +dir[0] || 0; dy = +dir[1] || 0; dz = +dir[2] || 0
      const l2 = dx * dx + dy * dy + dz * dz
      if (l2 < 1e-6) { dx = 0; dy = 1; dz = 0 }
      else { const l = Math.sqrt(l2); dx /= l; dy /= l; dz /= l }
    }
    const col = raw.color
    const c = col && col.length >= 3 ? [+col[0] || 0, +col[1] || 0, +col[2] || 0, col.length > 3 ? +col[3] : 1] : [1, 1, 1, 1]
    const [lr, lg, lb] = hdrColorToLinear(c[0], c[1], c[2])
    const m = Math.max(1, lr, lg, lb)
    const count = Math.max(1, Math.min(500, Math.trunc(num(raw.count, 8))))
    const spread = Math.max(0, Math.min(1, spreadRaw))
    const px = +pos[0] || 0, py = +pos[1] || 0, pz = +pos[2] || 0
    for (let n = 0; n < count; n++) {
      const r = this.onUnitSphere()
      let v = slerp(dx, dy, dz, r[0], r[1], r[2], spread)
      const d = v[0] * dx + v[1] * dy + v[2] * dz
      if (d < 0 && spreadRaw < 1) v = [v[0] - 2 * d * dx, v[1] - 2 * d * dy, v[2] - 2 * d * dz]
      const vl = Math.hypot(v[0], v[1], v[2]) || 1
      const speed = speed0 * (1 + (this.rand() * 2 - 1) * speedJitter)
      const size = size0 * (1 + (this.rand() * 2 - 1) * sizeJitter)
      const life = Math.max(0.02, life0 * (1 + (this.rand() * 2 - 1) * lifeJitter))
      this.rand() // rotation：圆点旋转对称，只消耗随机数保持序列
      if (pool.count >= MAX_PARTICLES) continue
      const i = pool.count++
      pool.pos[i * 3] = px
      pool.pos[i * 3 + 1] = py
      pool.pos[i * 3 + 2] = pz
      pool.vel[i * 3] = (v[0] / vl) * speed
      pool.vel[i * 3 + 1] = (v[1] / vl) * speed
      pool.vel[i * 3 + 2] = (v[2] / vl) * speed
      pool.color[i * 4] = lr / m
      pool.color[i * 4 + 1] = lg / m
      pool.color[i * 4 + 2] = lb / m
      pool.color[i * 4 + 3] = c[3]
      pool.size[i] = size
      pool.age[i] = 0
      pool.life[i] = life
    }
    return kind
  }

  /** 推进 dt 秒：重力、阻尼、碰撞、寿命 */
  update(dt: number): void {
    if (!(dt > 0)) return
    for (const pool of this.pools.values()) {
      const st = pool.style
      const g = GRAVITY * st.gravity * dt
      const damp = st.dampen > 0 ? Math.pow(1 - st.dampen, dt * 30) : 1
      const P = pool.pos, V = pool.vel
      for (let i = pool.count - 1; i >= 0; i--) {
        pool.age[i] += dt
        if (pool.age[i] >= pool.life[i]) {
          pool.remove(i)
          continue
        }
        const k = i * 3
        V[k + 1] += g
        if (damp !== 1) {
          V[k] *= damp; V[k + 1] *= damp; V[k + 2] *= damp
        }
        let mx = V[k] * dt, my = V[k + 1] * dt, mz = V[k + 2] * dt
        if (st.collide && this.raycast) {
          const len = Math.hypot(mx, my, mz)
          const hit = len > 1e-6 ? this.raycast(P[k], P[k + 1], P[k + 2], mx, my, mz, len) : null
          if (hit) {
            const [nx, ny, nz] = hit.normal
            const vn = V[k] * nx + V[k + 1] * ny + V[k + 2] * nz
            if (vn < 0) {
              // 法向分量反弹并乘 bounce 0.3，整体乘 (1 − dampen 0.5)，寿命扣起始寿命的 0.2
              const f = 1 + 0.3
              V[k] = (V[k] - f * vn * nx) * 0.5
              V[k + 1] = (V[k + 1] - f * vn * ny) * 0.5
              V[k + 2] = (V[k + 2] - f * vn * nz) * 0.5
              pool.age[i] += pool.life[i] * 0.2
              P[k] = hit.point[0] + nx * 1e-3
              P[k + 1] = hit.point[1] + ny * 1e-3
              P[k + 2] = hit.point[2] + nz * 1e-3
              mx = my = mz = 0
            }
          }
        }
        P[k] += mx; P[k + 1] += my; P[k + 2] += mz
      }
    }
  }

  clear(): void {
    for (const p of this.pools.values()) p.count = 0
  }
}

/** Unity Vector3.Slerp（两个单位向量） */
function slerp(ax: number, ay: number, az: number, bx: number, by: number, bz: number, t: number): [number, number, number] {
  const d = Math.max(-1, Math.min(1, ax * bx + ay * by + az * bz))
  const theta = Math.acos(d)
  if (theta < 1e-5) return [ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t]
  const s = Math.sin(theta)
  if (s < 1e-5) {
    // 反向：绕任一垂直轴转 t·π
    let px = -ay, py = ax, pz = 0
    if (px * px + py * py < 1e-6) { px = 0; py = -az; pz = ay }
    const pl = Math.hypot(px, py, pz)
    px /= pl; py /= pl; pz /= pl
    const a = t * Math.PI
    return [ax * Math.cos(a) + px * Math.sin(a), ay * Math.cos(a) + py * Math.sin(a), az * Math.cos(a) + pz * Math.sin(a)]
  }
  const wa = Math.sin((1 - t) * theta) / s
  const wb = Math.sin(t * theta) / s
  return [ax * wa + bx * wb, ay * wa + by * wb, az * wa + bz * wb]
}

export const PARTICLE_VERTEX = `uniform float uStretch;
out vec3 vWorld;
out vec2 vDotUv;
out vec4 vColor;
void main() {
  vec3 p = iPos.xyz;
  float size = iPos.w;
  float s = size * 0.5;
  // 相机右、上轴（视图矩阵的前两行）
  vec3 right = vec3(pot_View[0][0], pot_View[1][0], pot_View[2][0]);
  vec3 up = vec3(pot_View[0][1], pot_View[1][1], pot_View[2][1]);
  vec3 a = right * s;
  vec3 b = up * s;
  if (uStretch > 0.0) {
    vec3 v = iVel.xyz;
    float speed = length(v);
    vec3 w = p - pot_CameraPos.xyz;
    float wl = length(w);
    w = wl > 0.0 ? w / wl : vec3(0.0, 0.0, 1.0);
    vec3 t = v - dot(v, w) * w;
    float tl = length(t);
    if (speed > 1e-4 && tl > 1e-6) {
      t /= tl;
      b = t * ((size + speed * uStretch) * 0.5);
      vec3 n = cross(t, w);
      float nl = length(n);
      a = (nl > 0.0 ? n / nl : n) * s;
    }
  }
  vec2 c = pot_UV * 2.0 - 1.0;
  vec3 wp = p + a * c.x + b * c.y;
  vWorld = wp;
  vDotUv = pot_UV;
  vColor = iColor;
  gl_Position = pot_ViewProj * vec4(wp, 1.0);
}
`

export const PARTICLE_FRAGMENT = `#include <pot/lit>
uniform float uFogMode;
in vec3 vWorld;
in vec2 vDotUv;
in vec4 vColor;
out vec4 fragColor;
void main() {
  // 圆点：同原 64×64 圆点贴图（1 − 距中心距离，再 smoothstep）
  float spot = clamp(1.0 - length(vDotUv * 2.0 - 1.0), 0.0, 1.0);
  spot = spot * spot * (3.0 - 2.0 * spot);
  vec3 color = vColor.rgb;
  if (uFogMode > 1.5) color *= pot_FogFactor(vWorld);
  else if (uFogMode > 0.5) color = pot_ApplyFog(color, vWorld);
  fragColor = vec4(color, vColor.a * spot);
}
`

/** 每实例 11 个 float：iPos 4、iVel 3、iColor 4 */
export const PARTICLE_LAYOUT = { iPos: 4, iVel: 3, iColor: 4 }
const STRIDE = 11

/** 把池里活着的粒子写成实例数据，返回个数 */
export function particleInstances(pool: ParticlePool, out: Float32Array): number {
  const curve = [0, 0, 0, 0, 0]
  let o = 0
  for (let i = 0; i < pool.count; i++) {
    kindCurve(pool.kind, pool.age[i] / pool.life[i], curve)
    out[o++] = pool.pos[i * 3]
    out[o++] = pool.pos[i * 3 + 1]
    out[o++] = pool.pos[i * 3 + 2]
    out[o++] = pool.size[i] * curve[4]
    out[o++] = pool.vel[i * 3]
    out[o++] = pool.vel[i * 3 + 1]
    out[o++] = pool.vel[i * 3 + 2]
    out[o++] = pool.color[i * 4] * curve[0]
    out[o++] = pool.color[i * 4 + 1] * curve[1]
    out[o++] = pool.color[i * 4 + 2] * curve[2]
    out[o++] = pool.color[i * 4 + 3] * curve[3]
  }
  return pool.count
}

interface KindDraw {
  entity: Entity
  data: Float32Array
  uploaded: number
}

/** 模拟 + 绘制 */
export class Particles {
  readonly sim: ParticleSim
  private _shader?: Shader
  private _draws = new Map<ParticleKind, KindDraw>()

  constructor(private _own: Context, raycast: ParticleRaycast | null) {
    this.sim = new ParticleSim(raycast)
  }

  burst(o: BurstInput) {
    if (this.sim.burst(o)) this._ensure()
  }

  /** 推进并上传实例 */
  update(dt: number) {
    if (this._draws.size === 0) return
    this.sim.update(dt)
    for (const kind of PARTICLE_KINDS) {
      const d = this._draws.get(kind)
      const pool = this.sim.pools.get(kind)
      if (!d) continue
      const n = pool ? particleInstances(pool, d.data) : 0
      if (n === 0 && d.uploaded === 0) continue
      d.entity.instances(PARTICLE_LAYOUT, d.data, n)
      d.uploaded = n
    }
  }

  /** 某种粒子的实体（测试与调试用） */
  entity(kind: ParticleKind) {
    return this._draws.get(kind)?.entity
  }

  private _ensure() {
    if (this._draws.size) return
    const own = this._own
    this._shader ??= own.gfx.shader({ name: 'pot:particles', vertexSource: PARTICLE_VERTEX, fragmentSource: PARTICLE_FRAGMENT, instanced: { iPos: 'vec4', iVel: 'vec3', iColor: 'vec4' } })
    if (this._shader.error) return
    for (const kind of PARTICLE_KINDS) {
      const st = KIND_STYLES[kind]
      const entity = own.scene.spawn({ shape: 'quad', name: 'pot:particles:' + kind, collider: false })
      entity.shader(this._shader, {
        blend: st.blend,
        queue: 'transparent',
        cull: 'none',
        depthWrite: false,
        frustumCull: false,
        shadows: false,
        sceneDepth: false,
        uniforms: { uStretch: st.stretch, uFogMode: st.fog },
      })
      this._draws.set(kind, { entity, data: new Float32Array(MAX_PARTICLES * STRIDE), uploaded: 0 })
    }
  }
}
