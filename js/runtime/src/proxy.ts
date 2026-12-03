/**
 * 追踪代理与原对象（004 第 22.5 节）。
 *
 * cordis 4 里经 ctx 拿到的服务是追踪代理：每访问一次方法或 getter 都要 ctx.extend 一个 shadow 再包一层 Proxy
 * （约 10µs）。纯绘制的热点每帧几百次调用，jitless 下这一项能占到 JS 时间的四分之一。
 *
 * 只对不看调用方 ctx 的方法解包：ui、input 的绘制与读取不依赖 this.ctx，解包安全；
 * world 的 on、mount 等要随调用单元回收，仍走代理。
 */

/** cordis 4 追踪代理上取原对象的键（symbols.original） */
export const ORIGINAL = Symbol.for('cordis.original')

/** 追踪代理取回原对象；普通对象、null、undefined 原样返回 */
export const raw = <T>(o: T): T => (o as any)?.[ORIGINAL] ?? o
