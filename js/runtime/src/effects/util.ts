/**
 * 内置效果用的颜色换算（与 PotScene.HdrToLinear、web/math.ts 相同）。
 */

export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

export function hdrToLinear(x: number): number {
  return x <= 0 ? 0 : x <= 1 ? srgbToLinear(x) : Math.pow(x, 2.2)
}

/** 最大分量 m ≤ 1 时逐分量解码；m > 1 时视为“颜色 × 亮度倍数”，先除以 m 解码再乘回 */
export function hdrColorToLinear(r: number, g: number, b: number): [number, number, number] {
  const m = Math.max(r, g, b)
  if (m <= 1) return [hdrToLinear(r), hdrToLinear(g), hdrToLinear(b)]
  return [srgbToLinear(Math.max(0, r / m)) * m, srgbToLinear(Math.max(0, g / m)) * m, srgbToLinear(Math.max(0, b / m)) * m]
}

/** mulberry32：确定性的 [0, 1) 随机数 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const clamp01 = (v: number) => Math.max(0, Math.min(1, v))
export const has = (v: unknown): v is number => typeof v === 'number' && !Number.isNaN(v)
