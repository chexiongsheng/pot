/**
 * 内置后处理（004 第 21.6 节）：scene.post 的调色、bloom、暗角、色差、颗粒、FXAA 用 gfx 后处理链实现一次，所有平台共用。
 * 照 URP 14 的 PostProcessPass、UberPost、LutBuilderHdr、Bloom、FinalPost（原 web/post.ts）：
 * - bloom：半分辨率 13 抽头预滤波 + 软膝阈值，6 级金字塔（9 抽头横向、5 次采样纵向高斯），B 样条双三次上采样按 scatter 混合；
 * - 调色 LUT：用 gfx.bake 把调色（白平衡、对比度、滤色、阴影中间调高光、饱和度、色调映射）烘焙成 1024×32 的 2D 条带（32³，输入为 LogC），
 *   调色参数变化时重烘；
 * - Uber：色差 → bloom → 暗角 → 曝光 → LUT → 颗粒，输出夹到 0..1 的线性颜色（宿主最后转 sRGB）；
 * - FXAA：antialias 为 1 或 2（SMAA 按 FXAA 处理）时 Uber 先写 __pot_uber，再由 FXAA 写 screen；否则 Uber 直接写 screen。
 * 与 URP 的差异：颗粒用哈希噪声代替 Thin1 贴图。
 */
import type { Context } from 'cordis'
import type { PostChain, PostChainOptions, PostPass, Shader } from '../gfx'
import type { Texture, UniformValue } from '../scene'
import { has, srgbToLinear } from './util'

type V3 = [number, number, number]
type C4 = [number, number, number, number]

// ---------------- 配置 ----------------

export interface PostConfig {
  enabled: boolean
  /** 0 无、1 Neutral、2 ACES */
  tonemap: number
  /** 0 无、1 FXAA、2 SMAA（按 FXAA 处理） */
  antialias: number
  exposure: number
  contrast: number
  saturation: number
  filter: C4
  temperature: number
  tint: number
  shadows: C4
  highlights: C4
  bloom: number
  bloomThreshold: number
  bloomScatter: number
  bloomTint: C4
  vignette: number
  vignetteSmooth: number
  vignetteColor: C4
  grain: number
  chromatic: number
}

/** URP Volume 组件的缺省值（未 Override 时的取值） */
export function defaultPost(): PostConfig {
  return {
    enabled: false, tonemap: 0, antialias: 0,
    exposure: 0, contrast: 0, saturation: 0, filter: [1, 1, 1, 1],
    temperature: 0, tint: 0, shadows: [1, 1, 1, 0], highlights: [1, 1, 1, 0],
    bloom: 0, bloomThreshold: 0.9, bloomScatter: 0.7, bloomTint: [1, 1, 1, 1],
    vignette: 0, vignetteSmooth: 0.2, vignetteColor: [0, 0, 0, 1],
    grain: 0, chromatic: 0,
  }
}

/** scene.post 解析后的参数：enabled 为 1/0，tonemap、antialias 为 0/1/2，颜色为 rgba 数组 */
export interface PostInput {
  enabled?: number
  tonemap?: number
  antialias?: number
  exposure?: number
  contrast?: number
  saturation?: number
  temperature?: number
  tint?: number
  filter?: number[]
  shadows?: number[]
  highlights?: number[]
  bloom?: number
  bloomThreshold?: number
  bloomScatter?: number
  bloomTint?: number[]
  vignette?: number
  vignetteSmooth?: number
  vignetteColor?: number[]
  grain?: number
  chromatic?: number
}

const NUMBERS = ['exposure', 'contrast', 'saturation', 'temperature', 'tint', 'bloom', 'bloomThreshold', 'bloomScatter', 'vignette', 'vignetteSmooth', 'grain', 'chromatic'] as const

/** PotRender.Col：少于 3 个分量时用 fallback */
function col(a: number[] | undefined, fallback: C4): C4 {
  if (!a || a.length < 3) return fallback
  return [a[0], a[1], a[2], a.length > 3 ? a[3] : 1]
}

const v4 = (a: number[]): C4 => [a[0] ?? 0, a[1] ?? 0, a[2] ?? 0, a.length > 3 ? a[3] : 0]

/** 状态语义同原 Web 宿主 setPost（PotRender.Post）：第一次调用把 tonemap 设为 ACES，enabled 缺省为真，其余字段局部覆盖 */
export function applyPost(p: PostConfig, o: PostInput, first: boolean): void {
  if (first) p.tonemap = 2
  p.enabled = has(o.enabled) ? o.enabled > 0 : true
  const level = (v: number) => (v <= 0 ? 0 : v === 1 ? 1 : 2)
  if (has(o.antialias) && o.antialias >= 0) p.antialias = level(Math.trunc(o.antialias))
  if (has(o.tonemap) && o.tonemap >= 0) p.tonemap = level(Math.trunc(o.tonemap))
  for (const k of NUMBERS) {
    const v = o[k]
    if (typeof v === 'number' && isFinite(v)) p[k] = v
  }
  if (Array.isArray(o.filter)) p.filter = col(o.filter, [1, 1, 1, 1])
  if (Array.isArray(o.bloomTint)) p.bloomTint = col(o.bloomTint, [1, 1, 1, 1])
  if (Array.isArray(o.vignetteColor)) p.vignetteColor = col(o.vignetteColor, [0, 0, 0, 1])
  if (Array.isArray(o.shadows)) p.shadows = v4(o.shadows)
  if (Array.isArray(o.highlights)) p.highlights = v4(o.highlights)
}

// ---------------- 参数换算（ColorUtils、PostProcessPass） ----------------

const REC709_Y: V3 = [0.2126729, 0.7151522, 0.072175]

/** ColorUtils.ColorBalanceToLMSCoeffs：色温与色调 → LMS 空间的乘数 */
export function colorBalance(temperature: number, tint: number): V3 {
  const t1 = temperature / 65
  const t2 = tint / 65
  const x = 0.31271 - t1 * (t1 < 0 ? 0.1 : 0.05)
  const y = 2.87 * x - 3 * x * x - 0.27509507 + t2 * 0.05
  const X = x / y
  const Y = 1
  const Z = (1 - x - y) / y
  const L = 0.7328 * X + 0.4296 * Y - 0.1624 * Z
  const M = -0.7036 * X + 1.6975 * Y + 0.0061 * Z
  const S = 0.003 * X + 0.0136 * Y + 0.9834 * Z
  return [0.949237 / L, 1.03542 / M, 1.08728 / S]
}

/** ColorUtils.PrepareShadowsMidtonesHighlights 的单个分量：xyz 转线性，w 为偏移（负值 × 1，正值 × 4） */
export function smhParam(v: ArrayLike<number>): V3 {
  const w = v[3] ?? 0
  const off = w * (w < 0 ? 1 : 4)
  return [Math.max(srgbToLinear(v[0]) + off, 0), Math.max(srgbToLinear(v[1]) + off, 0), Math.max(srgbToLinear(v[2]) + off, 0)]
}

export interface GradeParams {
  /** 0 无、1 Neutral、2 ACES */
  tonemap: number
  balance: V3
  /** contrast / 100 + 1 */
  contrast: number
  /** saturation / 100 + 1 */
  saturation: number
  /** colorFilter.linear */
  filter: V3
  shadows: V3
  midtones: V3
  highlights: V3
}

export function gradeParams(p: PostConfig): GradeParams {
  return {
    tonemap: p.tonemap,
    balance: colorBalance(p.temperature, p.tint),
    contrast: p.contrast / 100 + 1,
    saturation: p.saturation / 100 + 1,
    filter: [srgbToLinear(p.filter[0]), srgbToLinear(p.filter[1]), srgbToLinear(p.filter[2])],
    shadows: smhParam(p.shadows),
    // 中间调没有接口，取 URP 缺省 (1, 1, 1, 0)
    midtones: [1, 1, 1],
    highlights: smhParam(p.highlights),
  }
}

/** LUT 烘焙程序的 uniform */
export function gradeUniforms(g: GradeParams): Record<string, UniformValue> {
  return {
    uTonemap: g.tonemap,
    uBalance: g.balance,
    uContrast: g.contrast,
    uSaturation: g.saturation,
    uFilter: g.filter,
    uShadows: g.shadows,
    uMidtones: g.midtones,
    uHighlights: g.highlights,
  }
}

export interface BloomParams {
  intensity: number
  threshold: number
  knee: number
  scatter: number
  tint: V3
}

/** PostProcessPass.SetupBloom：阈值转线性、软膝 = 阈值 × 0.5、scatter 映射到 [0.05, 0.95]、tint 转线性后除以亮度 */
export function bloomParams(p: PostConfig): BloomParams {
  const threshold = srgbToLinear(p.bloomThreshold)
  const t: V3 = [srgbToLinear(p.bloomTint[0]), srgbToLinear(p.bloomTint[1]), srgbToLinear(p.bloomTint[2])]
  const l = t[0] * REC709_Y[0] + t[1] * REC709_Y[1] + t[2] * REC709_Y[2]
  return {
    intensity: p.bloom,
    threshold,
    knee: threshold * 0.5,
    scatter: 0.05 + (0.95 - 0.05) * p.bloomScatter,
    tint: l > 0 ? [t[0] / l, t[1] / l, t[2] / l] : [1, 1, 1],
  }
}

/** Uber 的 uniform（色差、bloom、暗角、曝光、颗粒） */
export function uberUniforms(p: PostConfig): Record<string, UniformValue> {
  const b = bloomParams(p)
  return {
    uChroma: p.chromatic > 0 ? p.chromatic * 0.05 : 0,
    uBloomIntensity: p.bloom > 0 ? b.intensity : 0,
    uBloomTint: b.tint,
    uVignette: p.vignette > 0 ? p.vignette * 3 : 0,
    uVSmooth: p.vignetteSmooth * 5,
    uVColor: [p.vignetteColor[0], p.vignetteColor[1], p.vignetteColor[2]],
    uExposure: Math.pow(2, p.exposure),
    uGrain: Math.max(0, p.grain),
  }
}

// ---------------- 着色器 ----------------

export const LUT_WIDTH = 1024
export const LUT_HEIGHT = 32

/** 调色（LutBuilderHdr）：矩阵按行主序写进 mat3 构造（得到转置），用 v * M 等于原矩阵乘列向量 */
const GRADE = `const mat3 LIN_2_LMS = mat3(0.390405, 0.549941, 0.00892632, 0.0708416, 0.963172, 0.00135775, 0.0231082, 0.128021, 0.936245);
const mat3 LMS_2_LIN = mat3(2.85847, -1.62879, -0.024891, -0.210182, 1.1582, 0.000324281, -0.041812, -0.118169, 1.06867);
const mat3 SRGB_2_AP0 = mat3(0.439701, 0.382978, 0.177335, 0.0897923, 0.813423, 0.0967616, 0.017544, 0.111544, 0.870704);
const mat3 AP0_2_AP1 = mat3(1.4514393161, -0.2365107469, -0.2149285693, -0.0765537734, 1.1762296998, -0.0996759264, 0.0083161484, -0.0060324498, 0.9977163014);
const mat3 AP1_2_AP0 = mat3(0.6954522414, 0.1406786965, 0.1638690622, 0.0447945634, 0.8596711185, 0.0955343182, -0.0055258826, 0.0040252103, 1.0015006723);
const mat3 AP1_2_XYZ = mat3(0.6624541811, 0.1340042065, 0.156187687, 0.2722287168, 0.6740817658, 0.0536895174, -0.0055746495, 0.0040607335, 1.0103391003);
const mat3 XYZ_2_AP1 = mat3(1.6410233797, -0.3248032942, -0.2364246952, -0.6636628587, 1.6153315917, 0.0167563477, 0.0117218943, -0.008284442, 0.9883948585);
const mat3 D60_2_D65 = mat3(0.987224, -0.00611327, 0.0159533, -0.00759836, 1.00186, 0.0053302, 0.00307257, -0.00509595, 1.08168);
const mat3 XYZ_2_REC709 = mat3(3.2409699419, -1.5373831776, -0.4986107603, -0.9692436363, 1.8759675015, 0.0415550574, 0.0556300797, -0.2039769589, 1.0569715142);
const vec3 AP1_RGB2Y = vec3(0.2722287168, 0.6740817658, 0.0536895174);
const vec3 REC709_Y = vec3(0.2126729, 0.7151522, 0.072175);
const float HALF_MAX = 65504.0;
const float ACESCC_MIDGRAY = 0.4135884;

uniform float uTonemap;
uniform vec3 uBalance;
uniform float uContrast;
uniform float uSaturation;
uniform vec3 uFilter;
uniform vec3 uShadows;
uniform vec3 uMidtones;
uniform vec3 uHighlights;

// LogC（ALEXA LogC EI 1000）
float linearToLogC(float x) {
  return x > 0.011361 ? 0.244161 * log2(5.555556 * x + 0.047996) * 0.30102999566 + 0.386036 : 5.301883 * x + 0.092819;
}
float logCToLinear(float x) {
  return x > 5.301883 * 0.011361 + 0.092819 ? (exp2((x - 0.386036) / 0.244161 * 3.32192809489) - 0.047996) / 5.555556 : (x - 0.092819) / 5.301883;
}
float acesToAcescc(float v) {
  float x = clamp(v, 0.0, HALF_MAX);
  return x < 0.00003051757 ? (log2(0.00001525878 + x * 0.5) + 9.72) / 17.52 : (log2(x) + 9.72) / 17.52;
}
float acesccToAces(float x) {
  if (x < -0.301369863) return (exp2(x * 17.52 - 9.72) - 0.00001525878) * 2.0;
  if (x < (log2(HALF_MAX) + 9.72) / 17.52) return exp2(x * 17.52 - 9.72);
  return HALF_MAX;
}

// URP NeutralTonemap（whiteLevel 5.3，whiteClip 1）
float neutralCurve(float x) {
  return (x * (0.2 * x + 0.24 * 0.29) + 0.272 * 0.02) / (x * (0.2 * x + 0.29) + 0.272 * 0.3) - 0.02 / 0.3;
}
vec3 neutralTonemap(vec3 c) {
  float ws = 1.0 / neutralCurve(5.3);
  return vec3(neutralCurve(c.r * ws), neutralCurve(c.g * ws), neutralCurve(c.b * ws)) * ws;
}

// URP AcesTonemap 的快速版本（输入 ACES2065-1，输出线性 Rec.709）
float rgbToSaturation(vec3 c) {
  float mi = min(c.r, min(c.g, c.b));
  float ma = max(c.r, max(c.g, c.b));
  return (max(ma, 1e-4) - max(mi, 1e-4)) / max(ma, 1e-2);
}
float rgbToYc(vec3 c) {
  float k = max(0.0, c.b * (c.b - c.g) + c.g * (c.g - c.r) + c.r * (c.r - c.b));
  return (c.b + c.g + c.r + 1.75 * sqrt(k)) / 3.0;
}
float sigmoidShaper(float x) {
  float t = max(1.0 - abs(x / 2.0), 0.0);
  return (1.0 + sign(x) * (1.0 - t * t)) / 2.0;
}
float glowFwd(float yc, float gain, float mid) {
  if (yc <= (2.0 / 3.0) * mid) return gain;
  if (yc >= 2.0 * mid) return 0.0;
  return gain * (mid / yc - 0.5);
}
float rgbToHue(vec3 c) {
  if (c.r == c.g && c.g == c.b) return 0.0;
  float h = 57.295779513 * atan(1.7320508076 * (c.g - c.b), 2.0 * c.r - c.g - c.b);
  return h < 0.0 ? h + 360.0 : h;
}
float acesCurve(float x) {
  return (x * (2.785085 * x + 0.107772)) / (x * (2.936045 * x + 0.887122) + 0.806889);
}
vec3 acesTonemap(vec3 aces) {
  float sat = rgbToSaturation(aces);
  float yc = rgbToYc(aces);
  float s = sigmoidShaper((sat - 0.4) / 0.2);
  aces *= 1.0 + glowFwd(yc, 0.05 * s, 0.08);
  float hue = rgbToHue(aces);
  if (hue > 180.0) hue -= 360.0;
  float hw = smoothstep(0.0, 1.0, 1.0 - abs(2.0 * hue / 135.0));
  hw *= hw;
  aces.r += hw * sat * (0.03 - aces.r) * (1.0 - 0.82);
  vec3 cg = max(aces * AP0_2_AP1, 0.0);
  cg = mix(vec3(dot(cg, AP1_RGB2Y)), cg, 0.96);
  vec3 cv = vec3(acesCurve(cg.r), acesCurve(cg.g), acesCurve(cg.b));
  vec3 xyz = cv * AP1_2_XYZ;
  float d = max(xyz.x + xyz.y + xyz.z, 1e-4);
  float xx = xyz.x / d;
  float yy = xyz.y / d;
  float lum = pow(clamp(xyz.y, 0.0, HALF_MAX), 0.9811);
  float m = lum / max(yy, 1e-4);
  cv = vec3(xx * m, lum, (1.0 - xx - yy) * m) * XYZ_2_AP1;
  cv = mix(vec3(dot(cv, AP1_RGB2Y)), cv, 0.93);
  return ((cv * AP1_2_XYZ) * D60_2_D65) * XYZ_2_REC709;
}

// 输入线性 sRGB，输出色调映射后的线性值
vec3 grade(vec3 c) {
  bool aces = uTonemap > 1.5;
  vec3 lin = ((c * LIN_2_LMS) * uBalance) * LMS_2_LIN;
  if (aces) {
    vec3 ap0 = lin * SRGB_2_AP0;
    vec3 cc = (vec3(acesToAcescc(ap0.r), acesToAcescc(ap0.g), acesToAcescc(ap0.b)) - ACESCC_MIDGRAY) * uContrast + ACESCC_MIDGRAY;
    lin = vec3(acesccToAces(cc.r), acesccToAces(cc.g), acesccToAces(cc.b)) * AP0_2_AP1;
  } else {
    vec3 lc = (vec3(linearToLogC(lin.r), linearToLogC(lin.g), linearToLogC(lin.b)) - ACESCC_MIDGRAY) * uContrast + ACESCC_MIDGRAY;
    lin = vec3(logCToLinear(lc.r), logCToLinear(lc.g), logCToLinear(lc.b));
  }
  lin = max(lin * uFilter, 0.0);
  vec3 weights = aces ? AP1_RGB2Y : REC709_Y;
  float luma = dot(lin, weights);
  float sf = 1.0 - smoothstep(0.0, 0.3, luma);
  float hf = smoothstep(0.55, 1.0, luma);
  float mf = 1.0 - sf - hf;
  lin *= uShadows * sf + uMidtones * mf + uHighlights * hf;
  luma = dot(lin, weights);
  lin = max(mix(vec3(luma), lin, uSaturation), 0.0);
  if (aces) return acesTonemap(lin * AP1_2_AP0);
  if (uTonemap > 0.5) return neutralTonemap(lin);
  return lin;
}
`

/** LUT 烘焙：1024×32 条带，x = b × 32 + r，y = g；格点 i / 31 为 LogC 编码 */
export const LUT_FS = `#include <pot/post>
${GRADE}
out vec4 fragColor;
void main() {
  vec2 px = floor(vUv * vec2(${LUT_WIDTH}.0, ${LUT_HEIGHT}.0));
  vec3 g = vec3(mod(px.x, 32.0), px.y, floor(px.x / 32.0)) / 31.0;
  fragColor = vec4(grade(vec3(logCToLinear(g.r), logCToLinear(g.g), logCToLinear(g.b))), 1.0);
}
`

/** Bloom.shader FragPrefilter（_BLOOM_HQ：13 抽头） */
export const PREFILTER_FS = `#include <pot/post>
uniform sampler2D uSource;
uniform float uThreshold;
uniform float uKnee;
out vec4 fragColor;
vec3 tap(vec2 texel, vec2 o) { return texture(uSource, vUv + texel * o).rgb; }
void main() {
  vec2 t = 1.0 / vec2(textureSize(uSource, 0));
  vec3 A = tap(t, vec2(-1.0, -1.0)), B = tap(t, vec2(0.0, -1.0)), C = tap(t, vec2(1.0, -1.0));
  vec3 D = tap(t, vec2(-0.5, -0.5)), E = tap(t, vec2(0.5, -0.5));
  vec3 F = tap(t, vec2(-1.0, 0.0)), G = tap(t, vec2(0.0)), H = tap(t, vec2(1.0, 0.0));
  vec3 I = tap(t, vec2(-0.5, 0.5)), J = tap(t, vec2(0.5, 0.5));
  vec3 K = tap(t, vec2(-1.0, 1.0)), L = tap(t, vec2(0.0, 1.0)), M = tap(t, vec2(1.0, 1.0));
  vec2 w = 0.25 * vec2(0.5, 0.125);
  vec3 c = (D + E + I + J) * w.x + (A + B + G + F) * w.y + (B + C + H + G) * w.y + (F + G + L + K) * w.y + (G + H + M + L) * w.y;
  c = min(c, vec3(65472.0));
  float br = max(c.r, max(c.g, c.b));
  float soft = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
  soft = soft * soft / (4.0 * uKnee + 1e-4);
  c *= max(br - uThreshold, soft) / max(br, 1e-4);
  fragColor = vec4(max(c, vec3(0.0)), 1.0);
}
`

/** FragBlurH：在下采样源上 9 抽头高斯（步长为源纹素 × 2） */
export const BLUR_H_FS = `#include <pot/post>
uniform sampler2D uSource;
out vec4 fragColor;
void main() {
  float t = 2.0 / float(textureSize(uSource, 0).x);
  vec3 c = texture(uSource, vUv - vec2(t * 4.0, 0.0)).rgb * 0.01621622
    + texture(uSource, vUv - vec2(t * 3.0, 0.0)).rgb * 0.05405405
    + texture(uSource, vUv - vec2(t * 2.0, 0.0)).rgb * 0.12162162
    + texture(uSource, vUv - vec2(t, 0.0)).rgb * 0.19459459
    + texture(uSource, vUv).rgb * 0.22702703
    + texture(uSource, vUv + vec2(t, 0.0)).rgb * 0.19459459
    + texture(uSource, vUv + vec2(t * 2.0, 0.0)).rgb * 0.12162162
    + texture(uSource, vUv + vec2(t * 3.0, 0.0)).rgb * 0.05405405
    + texture(uSource, vUv + vec2(t * 4.0, 0.0)).rgb * 0.01621622;
  fragColor = vec4(c, 1.0);
}
`

/** FragBlurV：同尺寸源上 5 次双线性采样（等效 9 抽头） */
export const BLUR_V_FS = `#include <pot/post>
uniform sampler2D uSource;
out vec4 fragColor;
void main() {
  float t = 1.0 / float(textureSize(uSource, 0).y);
  vec3 c = texture(uSource, vUv - vec2(0.0, t * 3.23076923)).rgb * 0.07027027
    + texture(uSource, vUv - vec2(0.0, t * 1.38461538)).rgb * 0.31621622
    + texture(uSource, vUv).rgb * 0.22702703
    + texture(uSource, vUv + vec2(0.0, t * 1.38461538)).rgb * 0.31621622
    + texture(uSource, vUv + vec2(0.0, t * 3.23076923)).rgb * 0.07027027;
  fragColor = vec4(c, 1.0);
}
`

/** 双三次 B 样条采样（Core RP SampleTexture2DBicubic，4 次双线性） */
const BICUBIC = `vec3 bicubic(sampler2D t, vec2 uv) {
  vec2 size = vec2(textureSize(t, 0));
  vec2 xy = uv * size - 0.5;
  vec2 ic = floor(xy);
  vec2 f = xy - ic;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = (1.0 / 6.0) * (-f3 + 3.0 * f2 - 3.0 * f + 1.0);
  vec2 w1 = (1.0 / 6.0) * (3.0 * f3 - 6.0 * f2 + 4.0);
  vec2 w2 = (1.0 / 6.0) * (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0);
  vec2 w3 = (1.0 / 6.0) * f3;
  vec2 g0 = w0 + w1;
  vec2 g1 = w2 + w3;
  vec2 h0 = (ic - 1.0 + w1 / g0 + 0.5) / size;
  vec2 h1 = (ic + 1.0 + w3 / g1 + 0.5) / size;
  return g0.y * (g0.x * texture(t, vec2(h0.x, h0.y)).rgb + g1.x * texture(t, vec2(h1.x, h0.y)).rgb)
    + g1.y * (g0.x * texture(t, vec2(h0.x, h1.y)).rgb + g1.x * texture(t, vec2(h1.x, h1.y)).rgb);
}
`

/** FragUpsample：lerp(高层, 低层双三次, scatter) */
export const UPSAMPLE_FS = `#include <pot/post>
uniform sampler2D uSource;
uniform sampler2D uLow;
uniform float uScatter;
out vec4 fragColor;
${BICUBIC}
void main() {
  fragColor = vec4(mix(texture(uSource, vUv).rgb, bicubic(uLow, vUv), uScatter), 1.0);
}
`

/** UberPost.shader：色差 → bloom → 暗角 → 曝光 + 调色 LUT（ApplyLut2D）→ 颗粒；输出夹到 0..1 的线性颜色 */
export const UBER_FS = `#include <pot/post>
uniform sampler2D uSource;
uniform sampler2D uBloom;
uniform sampler2D uLut;
uniform float uChroma;
uniform float uBloomIntensity;
uniform vec3 uBloomTint;
uniform float uVignette;
uniform float uVSmooth;
uniform vec3 uVColor;
uniform float uExposure;
uniform float uGrain;
out vec4 fragColor;
${BICUBIC}
float logC(float x) {
  return x > 0.011361 ? 0.244161 * log2(5.555556 * x + 0.047996) * 0.30102999566 + 0.386036 : 5.301883 * x + 0.092819;
}
// URP ApplyLut2D：scaleOffset = (1 / 宽, 1 / 高, 高 - 1)
vec3 applyLut(vec3 uvw) {
  vec3 so = vec3(1.0 / ${LUT_WIDTH}.0, 1.0 / ${LUT_HEIGHT}.0, ${LUT_HEIGHT - 1}.0);
  uvw.z *= so.z;
  float shift = floor(uvw.z);
  vec2 uv = uvw.xy * so.z * so.xy + so.xy * 0.5;
  uv.x += shift * so.y;
  return mix(textureLod(uLut, uv, 0.0).rgb, textureLod(uLut, uv + vec2(so.y, 0.0), 0.0).rgb, uvw.z - shift);
}
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
void main() {
  vec2 uv = vUv;
  vec3 color;
  if (uChroma > 0.0) {
    vec2 coords = 2.0 * uv - 1.0;
    vec2 end = uv - coords * dot(coords, coords) * uChroma;
    vec2 delta = (end - uv) / 3.0;
    color = vec3(texture(uSource, uv).r, texture(uSource, uv + delta).g, texture(uSource, uv + delta * 2.0).b);
  } else color = texture(uSource, uv).rgb;
  if (uBloomIntensity > 0.0) color += bicubic(uBloom, uv) * uBloomIntensity * uBloomTint;
  if (uVignette > 0.0) {
    vec2 d = abs(uv - 0.5) * uVignette;
    float vf = pow(clamp(1.0 - dot(d, d), 0.0, 1.0), uVSmooth);
    color *= mix(uVColor, vec3(1.0), vf);
  }
  color *= uExposure;
  color = applyLut(clamp(vec3(logC(color.r), logC(color.g), logC(color.b)), 0.0, 1.0));
  if (uGrain > 0.0) {
    // 每帧换一次噪声（60 帧每秒）；60491 = 251 × 241，取模后偏移不变且不丢精度
    float s = mod(floor(pot_Time.x * 60.0), 60491.0);
    vec2 offset = vec2(mod(s * 37.0, 251.0), mod(s * 91.0, 241.0));
    float g = (hash(floor(uv * pot_ScreenSize.xy) + offset) - 0.5) * 2.0;
    float lum = 1.0 - sqrt(max(dot(clamp(color, 0.0, 1.0), vec3(0.2126729, 0.7151522, 0.072175)), 0.0));
    lum = mix(1.0, lum, 0.8);
    color += color * g * uGrain * lum;
  }
  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`

/** FinalPost 的 FXAA（Common.hlsl ApplyFXAA）；邻点按纹素偏移采样，与平台的纹理行序无关 */
export const FXAA_FS = `#include <pot/post>
uniform sampler2D uSource;
out vec4 fragColor;
float lumi(vec3 c) { return dot(c, vec3(0.2126729, 0.7151522, 0.072175)); }
vec3 fetch(vec2 o) { return clamp(texture(uSource, vUv + o).rgb, 0.0, 1.0); }
void main() {
  vec2 texel = 1.0 / vec2(textureSize(uSource, 0));
  vec3 color = fetch(vec2(0.0));
  vec3 nw = fetch(vec2(-1.0, -1.0) * texel), ne = fetch(vec2(1.0, -1.0) * texel);
  vec3 sw = fetch(vec2(-1.0, 1.0) * texel), se = fetch(vec2(1.0, 1.0) * texel);
  float lNW = lumi(nw), lNE = lumi(ne), lSW = lumi(sw), lSE = lumi(se), lM = lumi(color);
  vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
  float reduce = max((lNW + lNE + lSW + lSE) * (0.25 * (1.0 / 8.0)), 1.0 / 128.0);
  float rcpMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + reduce);
  dir = clamp(dir * rcpMin, vec2(-8.0), vec2(8.0)) * texel;
  vec3 a = 0.5 * (fetch(dir * (1.0 / 3.0 - 0.5)) + fetch(dir * (2.0 / 3.0 - 0.5)));
  vec3 b = a * 0.5 + 0.25 * (fetch(dir * -0.5) + fetch(dir * 0.5));
  float lB = lumi(b);
  float lMin = min(lM, min(lNW, min(lNE, min(lSW, lSE))));
  float lMax = max(lM, max(lNW, max(lNE, max(lSW, lSE))));
  fragColor = vec4((lB < lMin || lB > lMax) ? a : b, 1.0);
}
`

// ---------------- 链 ----------------

/** bloom 金字塔层数（URP maxIterations） */
export const BLOOM_LEVELS = 6
const down = (i: number) => `__pot_bloom_d${i}`
const up = (i: number) => `__pot_bloom_u${i}`
export const UBER_TARGET = '__pot_uber'

type Programs = Record<'lut' | 'prefilter' | 'blurH' | 'blurV' | 'upsample' | 'uber' | 'fxaa', Shader>

const SOURCES: Record<keyof Programs, string> = {
  lut: LUT_FS,
  prefilter: PREFILTER_FS,
  blurH: BLUR_H_FS,
  blurV: BLUR_V_FS,
  upsample: UPSAMPLE_FS,
  uber: UBER_FS,
  fxaa: FXAA_FS,
}

/**
 * 内置链（19 个 pass）：
 * 0 预滤波（scene → d0）；1..10 对 i = 1..5 依次横向（d(i-1) → u(i)）、纵向（u(i) → d(i)）模糊；
 * 11..15 对 i = 4..0 上采样（d(i) 与低一级 → u(i)）；以上名为 bloom。
 * 16 Uber 直接写 screen（名为 final，无抗锯齿时开）；17 Uber 写 __pot_uber、18 FXAA 写 screen（都名为 fxaa，抗锯齿时开）。
 */
export function builtinChain(p: Programs, cfg: PostConfig, lut: Texture): PostChainOptions {
  const targets: PostChainOptions['targets'] = {}
  for (let i = 0; i < BLOOM_LEVELS; i++) {
    targets[down(i)] = { scale: 1 / 2 ** (i + 1) }
    targets[up(i)] = { scale: 1 / 2 ** (i + 1) }
  }
  targets[UBER_TARGET] = { format: 'srgb' }
  const b = bloomParams(cfg)
  const bloomOn = cfg.bloom > 0
  const aa = cfg.antialias > 0
  const passes: PostPass[] = [{ shader: p.prefilter, output: down(0), inputs: { uSource: 'scene' }, uniforms: { uThreshold: b.threshold, uKnee: b.knee }, name: 'bloom', enabled: bloomOn }]
  for (let i = 1; i < BLOOM_LEVELS; i++) {
    passes.push({ shader: p.blurH, output: up(i), inputs: { uSource: down(i - 1) }, name: 'bloom', enabled: bloomOn })
    passes.push({ shader: p.blurV, output: down(i), inputs: { uSource: up(i) }, name: 'bloom', enabled: bloomOn })
  }
  for (let i = BLOOM_LEVELS - 2; i >= 0; i--) {
    const low = i === BLOOM_LEVELS - 2 ? down(i + 1) : up(i + 1)
    passes.push({ shader: p.upsample, output: up(i), inputs: { uSource: down(i), uLow: low }, uniforms: { uScatter: b.scatter }, name: 'bloom', enabled: bloomOn })
  }
  const uber = uberUniforms(cfg)
  const uberInputs = { uSource: 'scene', uBloom: up(0), uLut: lut }
  passes.push({ shader: p.uber, output: 'screen', inputs: uberInputs, uniforms: uber, name: 'final', enabled: !aa })
  passes.push({ shader: p.uber, output: UBER_TARGET, inputs: uberInputs, uniforms: uber, name: 'fxaa', enabled: aa })
  passes.push({ shader: p.fxaa, output: 'screen', inputs: { uSource: UBER_TARGET }, name: 'fxaa', enabled: aa })
  return { targets, passes }
}

/** 链里各类 pass 的下标 */
export const PASS = {
  prefilter: 0,
  upsample: [11, 12, 13, 14, 15],
  uber: [16, 17],
  fxaa: 18,
} as const

export class BuiltinPost {
  readonly cfg = defaultPost()
  private _created = false
  private _programs?: Programs
  private _chain?: PostChain
  private _lut?: Texture
  private _lutKey = ''

  constructor(private _own: Context) {}

  /** 当前的内置链（测试与调试用） */
  get chain() {
    return this._chain
  }

  /** 当前的调色 LUT（测试与调试用） */
  get lut() {
    return this._lut
  }

  apply(o: PostInput) {
    applyPost(this.cfg, o, !this._created)
    this._created = true
    this._sync()
  }

  private _sync() {
    const cfg = this.cfg
    if (!cfg.enabled) {
      this._chain?.destroy()
      this._chain = undefined
      return
    }
    const own = this._own
    const gfx = own.gfx
    const logger = own.logger('effects')
    if (!this._programs) {
      const p = {} as Programs
      for (const [k, src] of Object.entries(SOURCES) as [keyof Programs, string][]) p[k] = gfx.shader({ name: `pot:post:${k}`, fullscreen: true, fragmentSource: src })
      this._programs = p
    }
    const p = this._programs
    // 编译失败已由 gfx.shader 输出日志；不建链，画面保持无后处理
    if (Object.values(p).some((s) => s.error)) return

    const g = gradeParams(cfg)
    const key = JSON.stringify(g)
    const old = this._lut
    if (!old || key !== this._lutKey) {
      try {
        ;[this._lut] = gfx.bake(p.lut, {
          width: LUT_WIDTH,
          height: LUT_HEIGHT,
          targets: [{ format: 'rgba16f', mipmaps: false, wrap: 'clamp', filter: 'bilinear' }],
          uniforms: gradeUniforms(g),
        })
        this._lutKey = key
      } catch (e: any) {
        logger.error('调色 LUT 烘焙失败：%s', e?.message ?? e)
        if (!this._lut) return
      }
    }
    const lut = this._lut!

    if (!this._chain) {
      try {
        this._chain = gfx.builtinPost(builtinChain(p, cfg, lut))
      } catch (e: any) {
        logger.error('内置后处理链创建失败：%s', e?.message ?? e)
      }
    } else {
      const chain = this._chain
      const b = bloomParams(cfg)
      chain.setPass(PASS.prefilter, { uThreshold: b.threshold, uKnee: b.knee })
      for (const i of PASS.upsample) chain.setPass(i, { uScatter: b.scatter })
      const uber = { ...uberUniforms(cfg), uLut: lut }
      for (const i of PASS.uber) chain.setPass(i, uber)
      chain.enable('bloom', cfg.bloom > 0)
      chain.enable('final', cfg.antialias === 0)
      chain.enable('fxaa', cfg.antialias > 0)
    }
    if (old && old !== lut) old.destroy()
  }
}
