/**
 * 内置效果（004 第 21 节）：雨丝、粒子迸发、内置后处理用 gfx 在运行时实现一次，所有平台共用。
 * 宿主只需提供 gfx 等基础能力；gfx 不可用时 scene 回退到宿主旧的 render('weather')、burst 等接口。
 * 资源建在本服务自己的 ctx 里，属于运行时，不随调用方插件卸载（与原来宿主状态的语义一致）。
 */
import { Context, Service } from 'cordis'
import type {} from '../clock'
import type {} from '../data'
import type { Host } from '../host'
import { Particles } from './particles'
import { BuiltinPost } from './post'
import { Rain } from './rain'

declare module 'cordis' {
  interface Context {
    effects: EffectsService
  }
}

export class EffectsService extends Service {
  static inject = ['scene', 'gfx', 'clock', 'data']

  readonly rain: Rain
  readonly particles: Particles
  readonly post: BuiltinPost
  private readonly _own: Context

  constructor(ctx: Context, private _host: Host) {
    super(ctx, 'effects')
    this._own = ctx
    this.rain = new Rain(ctx)
    this.post = new BuiltinPost(ctx)
    const engine = _host.engine
    // spark 的世界碰撞：所有层（同原 Web 宿主与 Unity 粒子的 collidesWith）
    this.particles = new Particles(ctx, (ox, oy, oz, dx, dy, dz, max) => engine.raycast(ox, oy, oz, dx, dy, dz, max, -1))
    ctx.on('update', (dt: number) => this.particles.update(dt))
    const scene = ctx.scene
    scene.effects = this
    ctx.effect(() => () => {
      if (scene.effects === this) scene.effects = undefined
    })
  }

  /** gfx 与实例绘制都可用时由运行时绘制内置效果，否则交给宿主 */
  get available(): boolean {
    return this._own.gfx.supported && !!this._host.engine.gfxInstances
  }
}

export { Rain } from './rain'
export { Particles, ParticleSim } from './particles'
export { BuiltinPost } from './post'
