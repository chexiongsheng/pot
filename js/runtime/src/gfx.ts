/**
 * gfx：运行时着色器。游戏在 data/ 里写 GLSL ES（与 WebGL2 / three.js ShaderMaterial 相同的语言），
 * Runner 的原生插件 pot_gfx 在运行时编译并在 URP 场景里绘制，改着色器、加材质都不需要重建 Runner。
 *
 *   const water = ctx.gfx.shader({ fragment: 'shaders/water.frag' })
 *   scene.spawn({ shape: 'plane' }).shader(water, { uniforms: { uDeep: '#0a3a5a' }, queue: 'transparent', blend: 'alpha' })
 *
 * - 预置代码：#version、精度、内置 uniform（pot_*）、顶点属性（顶点阶段）
 * - #include <pot/lit>（光照工具）、<pot/varyings>（默认顶点着色器的输出），#include "相对路径"（data/ 下）
 * - 套件里的着色器（004 第 19.3 节 A）：vertex/fragment 写 '@pot/kit/<名字>/<路径>'；其中的相对 #include 留在套件里，
 *   #include "@pot/kit/<名字>/<路径>" 可以从游戏或别的套件引用
 * - 不给 vertex 时用内置的 <pot/standard.vert>
 * - 改文件触发热重载；编译出错时保留旧程序，错误按原文件行号报告
 */
import { Context, Service } from 'cordis'
import type {} from './clock'
import type {} from './data'
import type { Host } from './host'
import { applyUniforms, Texture } from './scene'
import type { ShaderBinding, UniformValue } from './scene'
import { buildStandard, resolveUniforms, threeInclude, threePrefix } from './three'
import type { Defines, StandardMaterialOptions, ThreeUniform } from './three'

export type { Defines, StandardMaterialOptions, ThreeShaderObject, ThreeUniform } from './three'
/** three.js 的 ShaderChunk（原文，只读）；onBeforeCompile 补丁里 ShaderChunk.xxx.replace(...) 的等价物 */
export { threeChunks } from './three'

declare module 'cordis' {
  interface Context {
    gfx: GfxService
  }
}

export interface ShaderOptions {
  /** data/ 下的片元着色器路径 */
  fragment?: string
  /** data/ 下的顶点着色器路径；省略时用 <pot/standard.vert> */
  vertex?: string
  /** 内联源码（与路径二选一，适合很短的着色器） */
  fragmentSource?: string
  vertexSource?: string
  /** 程序名；默认由路径或源码生成。同名程序全局共享 */
  name?: string
  /** 全屏程序（给 gfx.bake 用）：省略 vertex 时用 <pot/fullscreen.vert>，片元着色器读 in vec2 vUv */
  fullscreen?: boolean
  /**
   * 着色器方言。'three'：源码按 three.js（r180）ShaderMaterial 写法解释，可 #include three 的全部 ShaderChunk，
   * 内置 modelMatrix / viewMatrix / projectionMatrix / position / normal / uv 等；光照与雾接到 pot 场景。
   * 此时必须同时给出顶点与片元着色器
   */
  dialect?: 'three'
  /** 预置的宏（true → #define K；false 省略；其他 → #define K 值） */
  defines?: Defines
  /**
   * 自定义顶点属性：名字 → 类型。顶点阶段预置 `in 类型 名字;`，读的是 scene.mesh 的 attributes 里同名的数据；
   * 网格没有这个属性时读到 0。与 instanced 合计最多 11 个
   */
  attributes?: Record<string, VertexInputType>
  /**
   * 实例属性：名字 → 类型。顶点阶段预置 `in 类型 名字;`，每个实例读一份，数据由 entity.instances() 提供；
   * 没给实例数据时只画一份、读到 0
   */
  instanced?: Record<string, VertexInputType>
}

export type VertexInputType = 'float' | 'vec2' | 'vec3' | 'vec4'

/** 自定义 / 实例属性占用的 location 范围：5 到 15（0-4 为内置） */
export const MAX_VERTEX_INPUTS = 11

/** 生成自定义 / 实例属性声明（C# PotGfx.ParseInputs 按这个格式解析 location 与名字） */
export function vertexInputs(attributes?: Record<string, VertexInputType>, instanced?: Record<string, VertexInputType>): string {
  const lines: string[] = []
  const seen = new Set<string>()
  const add = (group: Record<string, VertexInputType> | undefined, instance: boolean) => {
    for (const [name, type] of Object.entries(group ?? {})) {
      if (!/^[A-Za-z_]\w*$/.test(name) || name.startsWith('pot_') || name.startsWith('gl_')) throw new Error(`gfx.shader：顶点属性名 ${name} 不合法`)
      if (seen.has(name)) throw new Error(`gfx.shader：顶点属性 ${name} 重复声明`)
      if (!['float', 'vec2', 'vec3', 'vec4'].includes(type)) throw new Error(`gfx.shader：顶点属性 ${name} 的类型须为 float / vec2 / vec3 / vec4`)
      seen.add(name)
      lines.push(`layout(location = ${5 + lines.length}) in ${type} ${name};${instance ? ' // pot:instance' : ''}`)
    }
  }
  add(attributes, false)
  add(instanced, true)
  if (lines.length > MAX_VERTEX_INPUTS) throw new Error(`gfx.shader：自定义与实例属性合计最多 ${MAX_VERTEX_INPUTS} 个，给了 ${lines.length} 个`)
  return lines.join('\n')
}

export interface BakeTarget {
  /** rgba8（默认，线性数据）、srgb（颜色，写入时自动转 sRGB）、rgba16f、rgba32f、r8、rg8 */
  format?: 'rgba8' | 'srgb' | 'rgba16f' | 'rgba32f' | 'r8' | 'rg8'
  /** 生成 mipmap（默认 true） */
  mipmaps?: boolean
  wrap?: 'repeat' | 'clamp'
  filter?: 'point' | 'bilinear' | 'trilinear'
  /** 各向异性等级，默认 8 */
  aniso?: number
}

export interface BakeOptions {
  width: number
  /** 默认等于 width */
  height?: number
  /** 输出目标（MRT，片元着色器用 layout(location = i) out 输出）；默认一个 rgba8 */
  targets?: BakeTarget[]
  uniforms?: Record<string, UniformValue>
  /** 与目标原有内容（透明黑）的混合方式，默认 none */
  blend?: 'none' | 'alpha' | 'add' | 'premultiplied'
}

export interface PostTarget {
  /** 固定尺寸（像素）；省略时按 scale 跟随屏幕 */
  width?: number
  height?: number
  /** 相对屏幕的比例，默认 1 */
  scale?: number
  /** 默认 rgba16f */
  format?: 'rgba8' | 'srgb' | 'rgba16f' | 'rgba32f' | 'r8' | 'rg8'
  /** 默认 bilinear */
  filter?: 'point' | 'bilinear'
  /** 双缓冲：pass 读到的是上一帧的结果、写入本帧结果（用于自动曝光、时域累积）；新建时为透明黑 */
  history?: boolean
}

export interface PostPass {
  /** 全屏程序（shader({ fullscreen: true })，片元着色器 #include <pot/post>） */
  shader: Shader | string
  /** 目标名，或 'screen'（写回相机画面，通常是最后一个 pass） */
  output: string
  /** uniform 名 → 'scene'（本帧画面的 HDR 拷贝）| 'depth'（相机深度，原始值）| 目标名 | Texture */
  inputs?: Record<string, string | Texture>
  uniforms?: Record<string, UniformValue>
  blend?: 'none' | 'alpha' | 'add' | 'premultiplied'
  /** 名字，供 chain.enable('名字') 成组开关 */
  name?: string
  /** 初始是否开启，默认 true */
  enabled?: boolean
}

export interface PostChainOptions {
  targets?: Record<string, PostTarget>
  passes: PostPass[]
  /** 所有 pass 共享的 uniform（可用 PostChain.set 每帧更新） */
  uniforms?: Record<string, UniformValue>
  /**
   * 挂点，默认 'scene'：
   * - 'scene'：URP 后处理之前执行，并关闭 URP 后处理（色调映射、bloom、景深等由链自己实现；SSAO 这类渲染特性不受影响）。
   *   'scene' 输入是 HDR 线性画面；写 'screen' 的 pass 应输出已色调映射的线性颜色（最终 blit 负责转 sRGB）。
   * - 'urp'：URP 后处理（含 scene.post 的景深、bloom、色调映射等）之后执行，二者共存。
   *   此时 'scene' 是已色调映射的 LDR 线性画面（0..1），适合描边、扫描线、UI 前的叠加特效。
   */
  after?: 'scene' | 'urp'
}

/** @internal 内置链与 after: 'urp' 游戏链拼接时的中间目标（内置链的 screen 输出写这里，游戏链的 scene 输入读这里） */
export const BUILTIN_LDR = '__pot_ldr'

/** @internal 链发给宿主的结构（不含绑定 id，绑定在每次发送时重建） */
export interface PostChainSpec {
  stage: number
  targets: { name: string; width: number; height: number; scale: number; format: string; filter: number; history: number }[]
  passes: { program: string; output: string; inputs: string[]; blend: number }[]
}

/** 每帧后处理链句柄（同一时刻只有一条游戏链生效，后建的替换先建的） */
export class PostChain {
  /** @internal */ _shared = 0
  /** @internal */ _binds: number[] = []
  /** @internal */ _active = false
  /** @internal 共享 uniform 与各 pass uniform 的当前值：宿主每次换链都会释放旧绑定，重发时按它们重建 */
  _sharedValues: Record<string, UniformValue> = {}
  /** @internal */ _passValues: Record<string, UniformValue>[] = []
  /** @internal */ _spec?: PostChainSpec
  constructor(private _apply: (id: number, values: Record<string, UniformValue>) => void, private _dispose?: () => any) {}
  /** 当前是否生效 */
  get active() {
    return this._active
  }
  /** 更新共享 uniform */
  set(values: Record<string, UniformValue>) {
    Object.assign(this._sharedValues, values)
    if (this._active) this._apply(this._shared, values)
    return this
  }
  /** 更新第 index 个 pass 的 uniform */
  setPass(index: number, values: Record<string, UniformValue>) {
    if (this._passValues[index]) Object.assign(this._passValues[index], values)
    if (this._active && this._binds[index] !== undefined) this._apply(this._binds[index], values)
    return this
  }
  /** @internal */ _names: (string | undefined)[] = []
  /** @internal */ _disabled = new Set<number>()
  /** @internal */ _send?: (index: number, on: boolean) => void
  /** @internal */
  _resolve(which: number | string | (number | string)[]): number[] {
    const list = Array.isArray(which) ? which : [which]
    const out: number[] = []
    for (const w of list) {
      if (typeof w === 'number') {
        if (!Number.isInteger(w) || w < 0 || w >= this._names.length) throw new Error(`PostChain：pass 下标越界：${w}`)
        out.push(w)
      } else {
        const hit = this._names.flatMap((n, i) => (n === w ? [i] : []))
        if (!hit.length) throw new Error(`PostChain：没有名为 ${w} 的 pass`)
        out.push(...hit)
      }
    }
    return out
  }
  /**
   * 开关 pass：下标、pass 的 name（同名的一组一起开关，如 'bloom'）或它们的数组。
   * 关闭的 pass 不执行；它写的普通目标被清成透明黑（下游读到 0），history 目标保留上次结果，写 screen 的则画面保持上一步。
   * 也可以在 gfx.post 的 pass 上写 enabled: false 作为初始状态。
   */
  enable(which: number | string | (number | string)[], on = true) {
    for (const i of this._resolve(which)) {
      if (on === !this._disabled.has(i)) continue
      if (on) this._disabled.delete(i)
      else this._disabled.add(i)
      if (this._active) this._send?.(i, on)
    }
    return this
  }
  /** pass 是否开启（同名多个时全部开启才为 true） */
  enabled(which: number | string) {
    return this._resolve(which).every((i) => !this._disabled.has(i))
  }
  destroy() {
    return this._dispose?.()
  }
}

/** 着色器程序句柄（随创建它的插件卸载而释放） */
export class Shader {
  constructor(readonly name: string, readonly error: string, private _dispose?: () => any) {}
  /** 本次编译是否成功（失败时若有同名旧程序，画面仍用旧程序） */
  get ok() {
    return !this.error
  }
  destroy() {
    return this._dispose?.()
  }
}

/** gfx.standard 的结果：程序 + three 形式的 uniform（{ value }，可在外部共享和修改）+ 绘制状态 */
export class StandardMaterial {
  constructor(readonly shader: Shader, readonly uniforms: Record<string, ThreeUniform>, readonly state: ShaderBinding) {}
  get ok() {
    return this.shader.ok
  }
  /** 取 uniform 当前值生成绑定；extra 覆盖默认状态（如 frustumCull、queue） */
  binding(extra: ShaderBinding = {}): ShaderBinding {
    return { ...this.state, ...extra, uniforms: { ...resolveUniforms(this.uniforms), ...extra.uniforms } }
  }
  /** 当前 uniform 值（用于 entity.uniforms 刷新共享 uniform，如 uRain） */
  values(...names: string[]): Record<string, UniformValue> {
    const all = resolveUniforms(this.uniforms)
    if (!names.length) return all
    const out: Record<string, UniformValue> = {}
    for (const n of names) if (n in all) out[n] = all[n]
    return out
  }
  destroy() {
    return this.shader.destroy()
  }
}

/** 预置给两个阶段的内置 uniform（C# PotGfx.FrameBuiltins / ObjectBuiltins 填充） */
export const BUILTIN_UNIFORMS = `uniform mat4 pot_Model;
uniform mat4 pot_ModelInv;
uniform mat3 pot_NormalMatrix;
uniform mat4 pot_View;
uniform mat4 pot_Proj;
uniform mat4 pot_ViewProj;
uniform vec4 pot_CameraPos;
uniform vec4 pot_Time;
uniform vec4 pot_ScreenSize;
uniform vec4 pot_SunDir;
uniform vec4 pot_SunColor;
uniform vec4 pot_AmbientSky;
uniform vec4 pot_AmbientEquator;
uniform vec4 pot_AmbientGround;
uniform vec4 pot_Fog;
uniform vec4 pot_Env;
uniform mat4 pot_ShadowMatrix[4];
uniform vec4 pot_ShadowSpheres[4];
uniform vec4 pot_ShadowParams;
uniform vec4 pot_FogParams;
uniform vec4 pot_Planar;
uniform mat4 pot_PlanarVP;
uniform vec4 pot_LightPos[16];
uniform vec4 pot_LightColor[16];
uniform vec4 pot_LightSpot[16];
uniform vec4 pot_LightAtten[16];
uniform vec4 pot_LightCount;
uniform mat4 pot_ScreenVP;
uniform mat4 pot_ScreenInvVP;
uniform vec4 pot_DepthParams;
uniform vec4 pot_Camera;
uniform vec4 pot_Resolution;
`

const HEADER = `#version 310 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp samplerCube;
`

const VERTEX_INPUTS = `layout(location = 0) in vec3 pot_Position;
layout(location = 1) in vec3 pot_Normal;
layout(location = 2) in vec2 pot_UV;
layout(location = 3) in vec4 pot_VertexColor;
layout(location = 4) in vec4 pot_Tangent;
`

/** 内置库（#include <pot/...>） */
export const LIBRARY: Record<string, string> = {
  'pot/varyings': `#ifndef POT_VARYINGS
#define POT_VARYINGS
#ifdef POT_VERTEX
out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUV;
out vec4 vColor;
out vec4 vTangent;
#else
in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUV;
in vec4 vColor;
in vec4 vTangent;
#endif
#endif
`,
  'pot/standard.vert': `#include <pot/varyings>
void main() {
  vec4 world = pot_Model * vec4(pot_Position, 1.0);
  vWorldPos = world.xyz;
  vNormal = normalize(pot_NormalMatrix * pot_Normal);
  vUV = pot_UV;
  vColor = pot_VertexColor;
  vTangent = vec4(normalize(mat3(pot_Model) * pot_Tangent.xyz), pot_Tangent.w);
  gl_Position = pot_ViewProj * world;
}
`,
  'pot/fullscreen.vert': `// gfx.bake 用：网格是裁剪空间的全屏四边形，UV 0..1（v=0 对应采样时的 v=0，已处理平台差异）
out vec2 vUv;
void main() {
  vUv = pot_UV;
  gl_Position = vec4(pot_Position.xy, 0.0, 1.0);
}
`,
  'pot/post': `#ifndef POT_POST
#define POT_POST
// 后处理 pass 用（gfx.post）：vUv 原点在左下，与 NDC 一致（ndc = vUv * 2 - 1）
// pot_ScreenSize 为本 pass 输出目标的 (宽, 高, 1/宽, 1/高)
in vec2 vUv;
// 深度纹理（inputs 里 'depth'）的原始值 → 0（近）..1（远），已处理 reversed Z
float pot_Depth01(float raw) {
  return pot_DepthParams.z > 0.5 ? 1.0 - raw : raw;
}
// 视空间距离（沿视线方向的深度，米）
float pot_EyeDepth(float raw) {
  float n = pot_DepthParams.x, f = pot_DepthParams.y;
  return n * f / (f - pot_Depth01(raw) * (f - n));
}
bool pot_IsSky(float raw) {
  return pot_Depth01(raw) >= 0.99999;
}
vec3 pot_WorldPos(vec2 uv, float raw) {
  vec4 p = pot_ScreenInvVP * vec4(uv * 2.0 - 1.0, pot_Depth01(raw) * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}
// 从相机指向该像素的世界方向
vec3 pot_ViewDir(vec2 uv) {
  return normalize(pot_WorldPos(uv, 0.5) - pot_CameraPos.xyz);
}
// 世界坐标 → 屏幕 uv（z = 裁剪空间 w，<= 0 表示在相机后方）
vec3 pot_WorldToUv(vec3 p) {
  vec4 c = pot_ScreenVP * vec4(p, 1.0);
  return vec3(c.xy / max(abs(c.w), 1e-6) * 0.5 + 0.5, c.w);
}
#endif
`,
  'pot/depth': `#ifndef POT_DEPTH
#define POT_DEPTH
// 普通网格读场景深度（pot_SceneDepth = 不透明物体写出的 _CameraDepthTexture）
// 只在透明队列（shader 选项 queue: 'transparent'）可用；不透明队列与无深度纹理时读到"无限远"
// 世界坐标 → 屏幕 uv（与深度纹理同约定，已处理平台差异）
vec2 pot_SceneUv(vec3 worldPos) {
  vec4 c = pot_ScreenVP * vec4(worldPos, 1.0);
  return c.xy / max(abs(c.w), 1e-6) * 0.5 + 0.5;
}
// 原始深度 → 0（近）..1（远）
float pot_SceneDepth01(vec2 uv) {
  float raw = textureLod(pot_SceneDepth, uv, 0.0).r;
  return pot_DepthParams.z > 0.5 ? 1.0 - raw : raw;
}
// 该屏幕位置上不透明场景的视空间距离（米，透视相机）
float pot_SceneEyeDepth(vec2 uv) {
  float n = pot_DepthParams.x, f = pot_DepthParams.y;
  return n * f / (f - pot_SceneDepth01(uv) * (f - n));
}
// 世界坐标自身的视空间距离（米）
float pot_EyeDepthOf(vec3 worldPos) {
  return (pot_ScreenVP * vec4(worldPos, 1.0)).w;
}
// 软粒子：片元距背后不透明表面越近越透明，distance 为完全不透明所需的距离（米）
float pot_SoftFade(vec3 worldPos, float distance) {
  float d = pot_SceneEyeDepth(pot_SceneUv(worldPos)) - pot_EyeDepthOf(worldPos);
  return clamp(d / max(distance, 1e-4), 0.0, 1.0);
}
#endif
`,
  'pot/shadow': `#ifndef POT_SHADOW
#define POT_SHADOW
// 主光阴影（普通网格与 gfx.post 后处理均可用；后处理里配合 pot/post 的 pot_WorldPos 重建世界坐标）
// pot_ShadowParams: x 强度（0 表示本帧无阴影），y 级联数，z 最大距离，w 1 = reversed Z
float pot_ShadowCmp(ivec2 p, float z) {
  float d = texelFetch(pot_ShadowMap, p, 0).r;
  return pot_ShadowParams.w > 0.5 ? step(d, z) : step(z, d);
}

// 按级联包围球选级联；返回 -1 表示不在任何级联内（或本帧无阴影）
int pot_ShadowCascade(vec3 worldPos) {
  if (pot_ShadowParams.x <= 0.0) return -1;
  int count = int(pot_ShadowParams.y + 0.5);
  for (int i = 0; i < 4; i++) {
    if (i >= count) break;
    vec3 dv = worldPos - pot_ShadowSpheres[i].xyz;
    if (dot(dv, dv) < pot_ShadowSpheres[i].w * pot_ShadowSpheres[i].w) return i;
  }
  return -1;
}

// 1 = 全亮，0 = 全影。3x3 双线性 PCF，超出阴影距离淡出，已乘阴影强度
float pot_Shadow(vec3 worldPos) {
  int ci = pot_ShadowCascade(worldPos);
  if (ci < 0) return 1.0;
  vec4 sc = pot_ShadowMatrix[ci] * vec4(worldPos, 1.0);
  sc.xyz /= sc.w;
  ivec2 size = textureSize(pot_ShadowMap, 0);
  vec2 tc = sc.xy * vec2(size) - 0.5;
  ivec2 base = ivec2(floor(tc)) - 1;
  vec2 f = fract(tc);
  float sum = 0.0;
  for (int j = 0; j < 4; j++) {
    float wy = j == 0 ? 1.0 - f.y : (j == 3 ? f.y : 1.0);
    for (int i = 0; i < 4; i++) {
      float wx = i == 0 ? 1.0 - f.x : (i == 3 ? f.x : 1.0);
      ivec2 p = clamp(base + ivec2(i, j), ivec2(0), size - 1);
      sum += wx * wy * pot_ShadowCmp(p, sc.z);
    }
  }
  float lit = sum / 9.0;
  float dist = length(worldPos - pot_CameraPos.xyz);
  float fade = clamp((dist - pot_ShadowParams.z * 0.9) / max(pot_ShadowParams.z * 0.1, 1e-3), 0.0, 1.0);
  return mix(1.0, mix(1.0, lit, pot_ShadowParams.x), 1.0 - fade);
}

// 单次采样的太阳可见度（体积光 raymarch 用，开销低）：1 = 被照亮，0 = 在阴影中
// 不在级联内、超出最大阴影距离或本帧无阴影时返回 1；不乘阴影强度
float pot_SunVisibility(vec3 worldPos) {
  int ci = pot_ShadowCascade(worldPos);
  if (ci < 0) return 1.0;
  if (length(worldPos - pot_CameraPos.xyz) > pot_ShadowParams.z) return 1.0;
  vec4 sc = pot_ShadowMatrix[ci] * vec4(worldPos, 1.0);
  sc.xyz /= sc.w;
  ivec2 size = textureSize(pot_ShadowMap, 0);
  ivec2 p = clamp(ivec2(sc.xy * vec2(size)), ivec2(0), size - 1);
  return pot_ShadowCmp(p, sc.z);
}
#endif
`,
  'pot/lit': `#ifndef POT_LIT
#define POT_LIT
// 输出到 HDR 线性缓冲（后处理负责色调映射）；颜色常量多为 sRGB，用 pot_ToLinear 转换
struct PotSurface {
  vec3 albedo;     // 线性
  float metallic;
  float roughness;
  vec3 normal;     // 世界空间，已归一化
  vec3 emission;   // 线性，HDR
  float ao;
  float alpha;
  float planar;    // 平面反射权重 0..1（需 scene.reflection 启用；只对接近反射平面、朝上的表面有意义）
  float specular;  // 直射高光倍率（太阳与附加光，默认 1；如海面闪光按方位调制）
  float specularMax; // 直射高光上限（每个光源，线性 HDR；默认 1e4 即不限）
  vec2 planarOffset; // 平面反射采样的屏幕 uv 偏移（涟漪、风浪让倒影晃动；默认 0）
};

PotSurface pot_DefaultSurface(vec3 normal) {
  PotSurface s;
  s.albedo = vec3(0.8);
  s.metallic = 0.0;
  s.roughness = 0.5;
  s.normal = normal;
  s.emission = vec3(0.0);
  s.ao = 1.0;
  s.alpha = 1.0;
  s.planar = 0.0;
  s.specular = 1.0;
  s.specularMax = 1e4;
  s.planarOffset = vec2(0.0);
  return s;
}

vec3 pot_ToLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}

vec3 pot_ToSrgb(vec3 c) {
  c = max(c, vec3(0.0));
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

const float POT_PI = 3.14159265359;

vec3 pot_Hemisphere(vec3 n) {
  float y = n.y;
  vec3 up = mix(pot_AmbientEquator.rgb, pot_AmbientSky.rgb, clamp(y, 0.0, 1.0));
  return mix(up, pot_AmbientGround.rgb, clamp(-y, 0.0, 1.0));
}

vec3 pot_EnvReflection(vec3 r, float roughness) {
  vec3 env = textureLod(pot_EnvMap, r, roughness * 6.0).rgb;
  return mix(pot_Hemisphere(r), env, pot_Env.y) * pot_Env.x;
}

// 雾（与 PotCommon.hlsl 一致）：pot_Fog = (线性颜色, 密度)，pot_FogParams = (高度衰减, 基准高度, 太阳散射, 0)
float pot_FogFactor(vec3 worldPos) {
  if (pot_Fog.w <= 0.0) return 1.0;
  vec3 c = pot_CameraPos.xyz;
  vec3 d = worldPos - c;
  float od = pot_Fog.w * length(d);
  if (pot_FogParams.x > 0.0) {
    float k = pot_FogParams.x;
    float f = exp(-k * max(c.y - pot_FogParams.y, -20.0));
    float kdy = k * d.y;
    float t = abs(kdy) > 1e-3 ? (1.0 - exp(-kdy)) / kdy : 1.0;
    od *= f * t;
  }
  return exp(-od * od);
}

vec3 pot_FogColor(vec3 viewDir) {
  float s = pow(clamp(dot(viewDir, normalize(pot_SunDir.xyz)), 0.0, 1.0), 8.0);
  return pot_Fog.rgb + pot_SunColor.rgb * (pot_FogParams.z * s);
}

vec3 pot_ApplyFog(vec3 color, vec3 worldPos) {
  return mix(pot_FogColor(normalize(worldPos - pot_CameraPos.xyz)), color, pot_FogFactor(worldPos));
}

// 平面反射（scene.reflection）：rgb = 镜像相机画面，a = 可用权重（未启用或远离反射平面时为 0）
// n 用于扰动采样位置（涟漪、法线贴图会让倒影晃动）；offset 为额外的屏幕 uv 偏移（量级 0.01..0.1）
vec4 pot_PlanarReflection(vec3 worldPos, vec3 n, float roughness, vec2 offset) {
  if (pot_Planar.x < 0.5) return vec4(0.0);
  float near = clamp(1.0 - abs(worldPos.y - pot_Planar.y) * 3.0, 0.0, 1.0);
  if (near <= 0.0) return vec4(0.0);
  float dist = length(worldPos - pot_CameraPos.xyz);
  vec3 p = worldPos + vec3(n.x, 0.0, n.z) * (0.05 * dist);
  vec4 c = pot_PlanarVP * vec4(p, 1.0);
  vec2 uv = clamp(c.xy / max(c.w, 1e-4) * 0.5 + 0.5 + offset, vec2(0.001), vec2(0.999));
  return vec4(textureLod(pot_PlanarMap, uv, roughness * 7.0).rgb, near);
}

vec4 pot_PlanarReflection(vec3 worldPos, vec3 n, float roughness) {
  return pot_PlanarReflection(worldPos, n, roughness, vec2(0.0));
}

#include <pot/shadow>

// 单个光源的直射项（GGX + Lambert，与 URP LightingPhysicallyBased 同量纲：乘 π 后对应 Unity 光强）
vec3 pot_BRDF(PotSurface s, vec3 n, vec3 v, vec3 l, vec3 f0) {
  vec3 h = normalize(l + v);
  float nl = max(dot(n, l), 0.0);
  float nv = max(dot(n, v), 1e-4);
  float nh = max(dot(n, h), 0.0);
  float vh = max(dot(v, h), 0.0);
  float a = max(s.roughness * s.roughness, 2e-3);
  float a2 = a * a;
  float dd = nh * nh * (a2 - 1.0) + 1.0;
  float D = a2 / (POT_PI * dd * dd);
  float k = (s.roughness + 1.0) * (s.roughness + 1.0) / 8.0;
  float G = (nl / (nl * (1.0 - k) + k)) * (nv / (nv * (1.0 - k) + k));
  vec3 F = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
  vec3 spec = D * G * F / max(4.0 * nl * nv, 1e-4);
  vec3 kd = (1.0 - F) * (1.0 - s.metallic);
  return (kd * s.albedo / POT_PI + spec * s.specular) * nl * POT_PI;
}

// 同 pot_BRDF，但把直射高光（乘光色后）截到 s.specularMax 以内（three.js 常见的 directSpecular 钳制）
vec3 pot_BRDFLight(PotSurface s, vec3 n, vec3 v, vec3 l, vec3 f0, vec3 lightColor) {
  if (s.specularMax >= 1e4) return pot_BRDF(s, n, v, l, f0) * lightColor;
  PotSurface d = s; d.specular = 0.0;
  vec3 diff = pot_BRDF(d, n, v, l, f0) * lightColor;
  PotSurface p = s; p.albedo = vec3(0.0); p.metallic = 1.0;
  // metallic=1、albedo=0 时 kd=0，但 f0 由调用方给出，只剩高光项
  vec3 spec = pot_BRDF(p, n, v, l, f0) * lightColor;
  return diff + min(spec, vec3(s.specularMax * s.specular));
}

// 附加光（场景里的点光、聚光；Runner 每个物体挑最多 16 个），衰减与 URP 相同
vec3 pot_AdditionalLights(PotSurface s, vec3 n, vec3 v, vec3 f0, vec3 worldPos) {
  vec3 sum = vec3(0.0);
  int count = int(pot_LightCount.x + 0.5);
  for (int i = 0; i < 16; i++) {
    if (i >= count) break;
    vec3 dl = pot_LightPos[i].xyz - worldPos;
    float d2 = max(dot(dl, dl), 1e-4);
    vec3 l = dl * inversesqrt(d2);
    float f = d2 * pot_LightPos[i].w;
    float sm = clamp(1.0 - f * f, 0.0, 1.0);
    float sp = clamp(dot(pot_LightSpot[i].xyz, l) * pot_LightAtten[i].x + pot_LightAtten[i].y, 0.0, 1.0);
    float att = sm * sm / d2 * sp * sp;
    if (att <= 0.0) continue;
    sum += pot_BRDFLight(s, n, v, l, f0, pot_LightColor[i].rgb) * att;
  }
  return sum;
}

// GGX 太阳光（含阴影）+ 点光/聚光 + 半球环境光 + 环境反射（可混入平面反射），不含雾
// 需要在雾之前叠加效果（如远处雾霭）时用它，最后自行 pot_ApplyFog
vec3 pot_LitColor(PotSurface s, vec3 worldPos) {
  vec3 n = normalize(s.normal);
  float r0 = s.roughness;
  // 镜面抗锯齿：法线在像素内的变化折算为粗糙度（同 three.js geometryRoughness），避免细碎法线在高光里闪烁
  vec3 dxy = max(abs(dFdx(n)), abs(dFdy(n)));
  s.roughness = min(max(s.roughness, 0.0525) + max(max(dxy.x, dxy.y), dxy.z), 1.0);
  vec3 v = normalize(pot_CameraPos.xyz - worldPos);
  vec3 f0 = mix(vec3(0.04), s.albedo, s.metallic);
  float nv = max(dot(n, v), 1e-4);
  vec3 direct = pot_BRDFLight(s, n, v, normalize(pot_SunDir.xyz), f0, pot_SunColor.rgb) * pot_Shadow(worldPos);
  direct += pot_AdditionalLights(s, n, v, f0, worldPos);
  vec3 fenv = f0 + (max(vec3(1.0 - s.roughness), f0) - f0) * pow(1.0 - nv, 5.0);
  vec3 ambient = (1.0 - s.metallic) * s.albedo * pot_Hemisphere(n) * s.ao;
  vec3 env = pot_EnvReflection(reflect(-v, n), s.roughness);
  if (s.planar > 0.0) {
    // 倒影用原始粗糙度：抗锯齿项会把涟漪处的 mip 拉高，倒影糊成一片
    vec4 pr = pot_PlanarReflection(worldPos, n, r0, s.planarOffset);
    env = mix(env, pr.rgb, clamp(s.planar * pr.a, 0.0, 1.0));
  }
  vec3 refl = env * fenv * s.ao;
  return direct + ambient + refl + s.emission;
}

// pot_LitColor + 雾
vec4 pot_Lit(PotSurface s, vec3 worldPos) {
  return vec4(pot_ApplyFog(pot_LitColor(s, worldPos), worldPos), s.alpha);
}
#endif
`,
}

/** 预置代码之后的源码编号：0 预置，1.. 各文件 */
interface Source {
  code: string
  files: string[]
}

function normalize(path: string) {
  const parts: string[] = []
  for (const p of path.replace(/\\/g, '/').replace(/^data\//, '').split('/')) {
    if (!p || p === '.') continue
    if (p === '..') parts.pop()
    else parts.push(p)
  }
  return parts.join('/')
}

function dirname(path: string) {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i + 1)
}

/**
 * 展开 #include，并用 #line 把行号映射回原文件。
 * read(path) 读取 data/ 下的文件（会登记依赖，文件变化时触发热重载）。
 */
export function preprocess(stage: 'vertex' | 'fragment', entry: { path?: string; source?: string; library?: string }, read: (path: string) => string, options: { dialect?: 'three'; defines?: Defines; inputs?: string } = {}): Source {
  const files: string[] = ['(预置)']
  const once = new Set<string>()
  const three = options.dialect === 'three'
  const out: string[] = [HEADER.trimEnd()]
  out.push(`#define ${stage === 'vertex' ? 'POT_VERTEX' : 'POT_FRAGMENT'} 1`)
  for (const [k, v] of Object.entries(options.defines ?? {})) {
    if (!/^[A-Za-z_]\w*$/.test(k)) throw new Error(`defines：非法的宏名 ${k}`)
    if (v === false) continue
    out.push(v === true ? `#define ${k}` : `#define ${k} ${v}`)
  }
  out.push(BUILTIN_UNIFORMS.trimEnd())
  if (stage === 'vertex') {
    if (!three) out.push(VERTEX_INPUTS.trimEnd())
    if (options.inputs) out.push(options.inputs)
  } else out.push('uniform samplerCube pot_EnvMap;\nuniform highp sampler2D pot_ShadowMap;\nuniform sampler2D pot_PlanarMap;\nuniform highp sampler2D pot_SceneDepth;')

  const expand = (name: string, text: string, depth: number, stack: string[]) => {
    if (depth > 16) throw new Error(`#include 嵌套过深：${stack.join(' → ')}`)
    const index = files.length
    files.push(name)
    out.push(`#line 1 ${index}`)
    const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/^\s*#\s*version\b/.test(line)) {
        out.push('')
        continue
      }
      const m = /^\s*#\s*include\s+(?:<([^>]+)>|"([^"]+)")/.exec(line)
      if (!m) {
        out.push(line)
        continue
      }
      let target: string
      let body: string
      // three 的 chunk 可以重复包含（如提前 return 前的 tonemapping_fragment），不去重
      let repeatable = false
      if (m[1]) {
        target = `<${m[1]}>`
        const chunk = three && !m[1].startsWith('pot/') ? threeInclude(m[1]) : undefined
        if (chunk !== undefined) {
          body = chunk
          repeatable = true
        } else {
          const lib = LIBRARY[m[1]]
          if (lib === undefined) throw new Error(`${name}:${i + 1}: 未知的内置库 <${m[1]}>（可用：${Object.keys(LIBRARY).join('、')}${three ? '，以及 three 的 ShaderChunk' : ''}）`)
          body = lib
        }
      } else {
        target = m[2].startsWith('@pot/kit/') ? normalize(m[2]) : normalize(dirname(name.startsWith('<') || name.startsWith('(') ? '' : name) + m[2])
        if (stack.includes(target)) throw new Error(`${name}:${i + 1}: #include 循环：${[...stack, target].join(' → ')}`)
        body = read(target)
      }
      if (!repeatable && once.has(target) && m[1]) {
        out.push('')
        continue
      }
      once.add(target)
      expand(target, body, depth + 1, [...stack, target])
      out.push(`#line ${i + 2} ${index}`)
    }
  }

  if (three) expand('(three 前缀)', threePrefix(stage), 0, [])
  if (entry.path !== undefined) {
    const path = normalize(entry.path)
    expand(path, read(path), 0, [path])
  } else if (entry.source !== undefined) {
    expand(stage === 'vertex' ? '(内联顶点着色器)' : '(内联片元着色器)', entry.source, 0, [])
  } else {
    const lib = entry.library ?? 'pot/standard.vert'
    expand(`<${lib}>`, LIBRARY[lib], 0, [])
  }
  return { code: out.join('\n') + '\n', files }
}

/** 把 glslang 的 “ERROR: 文件号:行号: ...” 换成 “文件:行号: ...” */
export function mapErrors(message: string, vs: Source, fs: Source) {
  const lines = message.split('\n')
  let current: Source | undefined
  return lines.map((line) => {
    if (/^\[vertex\]/.test(line)) current = vs
    else if (/^\[fragment\]/.test(line)) current = fs
    else if (/^\[link\]|^\[mapIO\]/.test(line)) current = undefined
    return line.replace(/(ERROR|WARNING): (\d+):(\d+):/g, (all, kind, file, row) => {
      const name = current?.files[Number(file)]
      return name ? `${kind}: ${name}:${row}:` : all
    })
  }).join('\n')
}

export class GfxService extends Service {
  static inject = ['data', 'clock']

  /** 程序名 → 引用数（同名程序可被多个插件共享） */
  private _refs = new Map<string, number>()

  constructor(ctx: Context, private _host: Host) {
    super(ctx, 'gfx')
    // 平台缺能力要显式：游戏常按 supported 静默走回退，不提示的话很难发现画面为什么不同
    if (!this.backend) {
      ctx.logger('gfx').warn(`运行时着色器不可用：${this.unsupported || '未知原因'}。自定义着色器、three 材质、烘焙和后处理链不会生效，游戏应走回退画面`)
    }
  }

  /** 运行时着色器不可用的原因；可用时为空串 */
  get unsupported(): string {
    return this.backend ? '' : (this._host.engine.gfxUnsupported?.() ?? '当前平台没有 pot_gfx 后端')
  }

  /** 后端名（d3d11 / metal / gles3）；为空表示当前平台不支持运行时着色器，原因见 unsupported */
  get backend(): string {
    return this._host.engine.gfxBackend()
  }

  get supported() {
    return !!this.backend
  }

  /** 编译着色器程序。失败不抛错（返回的 Shader.error 为错误信息，并输出日志），以便热重载时保留旧画面 */
  shader(options: ShaderOptions): Shader {
    const ctx = this.ctx
    const read = (path: string) => ctx.data.text(path)
    const vertexEntry = { path: options.vertex, source: options.vertexSource, library: options.fullscreen ? 'pot/fullscreen.vert' : undefined }
    const fragmentEntry = { path: options.fragment, source: options.fragmentSource }
    if (fragmentEntry.path === undefined && fragmentEntry.source === undefined) throw new Error('gfx.shader：需要 fragment 或 fragmentSource')
    if (options.dialect === 'three' && options.vertex === undefined && options.vertexSource === undefined) throw new Error('gfx.shader：three 方言需要 vertex 或 vertexSource')
    const defs = options.defines && Object.keys(options.defines).length ? `|${hash(JSON.stringify(options.defines))}` : ''
    let inputs = ''
    let inputError = ''
    try {
      inputs = vertexInputs(options.attributes, options.instanced)
    } catch (e: any) {
      inputError = String(e?.message ?? e)
    }
    const ins = inputs ? `|in:${hash(inputs)}` : ''
    const name = options.name
      ?? `${options.dialect ? `${options.dialect}:` : ''}${options.vertex ?? (options.vertexSource !== undefined ? `inline:${hash(options.vertexSource)}` : `<${vertexEntry.library ?? 'pot/standard.vert'}>`)}|${options.fragment ?? `inline:${hash(options.fragmentSource!)}`}${defs}${ins}`
    let error = inputError
    let vs: Source | undefined
    let fs: Source | undefined
    if (!error) try {
      const pre = { dialect: options.dialect, defines: options.defines, inputs }
      vs = preprocess('vertex', vertexEntry, read, pre)
      fs = preprocess('fragment', fragmentEntry, read, pre)
    } catch (e: any) {
      error = String(e?.message ?? e)
    }
    const engine = this._host.engine
    const clock = ctx.clock
    const dispose = ctx.effect(() => {
      if (vs && fs) {
        const result = engine.gfxProgram(name, vs.code, fs.code)
        if (result) error = mapErrors(result, vs, fs)
      }
      if (error) ctx.logger('gfx').error('着色器 %s 编译失败：\n%s', name, error)
      this._refs.set(name, (this._refs.get(name) ?? 0) + 1)
      return () => this._release(name, clock)
    }, `gfx.shader(${name})`)
    return new Shader(name, error, dispose)
  }

  /**
   * MeshStandardMaterial 兼容材质：three r180 的 meshphysical 着色器原文（STANDARD），支持 onBeforeCompile 补丁。
   * 光照、阴影、环境、雾来自 pot 场景。返回的 binding() 可直接用于 entity.shader(m.shader, m.binding())。
   *
   *   const m = ctx.gfx.standard({ color: [0.016, 0.016, 0.0165], roughness: 0.5, metalness: 0.7, vertexColors: true,
   *     onBeforeCompile(s) { s.uniforms.uKind = { value: 1 }; s.fragmentShader = s.fragmentShader.replace(...) } })
   */
  standard(options: StandardMaterialOptions = {}): StandardMaterial {
    const { shader, state } = buildStandard(options)
    const vs = shader.vertexShader
    const fs = shader.fragmentShader
    const name = `three:${options.name ?? 'standard'}:${hash(`${vs}\0${fs}\0${JSON.stringify(shader.defines)}`)}`
    const program = this.shader({ name, dialect: 'three', vertexSource: vs, fragmentSource: fs, defines: shader.defines })
    return new StandardMaterial(program, shader.uniforms, state)
  }

  /**
   * 用全屏程序（shader({ fullscreen: true })）一次画到新建的贴图，返回每个目标一张 Texture（随调用方插件卸载销毁）。
   * 用于程序化材质、查找表、法线生成等：结果可当 material 的 map/normalMap/maskMap，也可作为下一次 bake 的输入。
   * 采样坐标与 vUv 一致（vUv.y=0 即贴图 v=0），无需关心平台的 UV 原点差异。
   */
  bake(shader: Shader | string, options: BakeOptions): Texture[] {
    const program = typeof shader === 'string' ? shader : shader.name
    if (typeof shader !== 'string' && shader.error) throw new Error(`gfx.bake：着色器 ${program} 编译失败`)
    const width = Math.round(options.width)
    const height = Math.round(options.height ?? options.width)
    const targets = options.targets?.length ? options.targets : [{}]
    const spec = targets.map((t) => [
      t.format ?? 'rgba8',
      t.mipmaps === false ? 0 : 1,
      t.wrap === 'clamp' ? 1 : 0,
      t.filter === 'point' ? 0 : t.filter === 'bilinear' ? 1 : 2,
      t.aniso ?? 8,
    ].join(',')).join(';')
    const blend = ({ none: 0, alpha: 1, add: 2, premultiplied: 3 } as const)[options.blend ?? 'none']
    const engine = this._host.engine
    let ids: number[] = []
    const dispose = this.ctx.effect(() => {
      const bind = engine.gfxBakeBegin()
      if (options.uniforms) applyUniforms(engine, bind, options.uniforms)
      const result = engine.gfxBake(bind, program, width, height, spec, blend)
      if (result.startsWith('!')) throw new Error(`gfx.bake(${program})：${result.slice(1) || '失败'}`)
      ids = result.split(',').map(Number)
      return () => {
        for (const id of ids) engine.destroyTexture(id)
      }
    }, `gfx.bake(${program})`)
    // 多张贴图共用一个销毁：任何一张 destroy 都会全部释放
    return ids.map((id) => new Texture(id, width, height, dispose))
  }

  /**
   * 设置每帧后处理链：相机画面（HDR 线性）渲染完成后、URP 后处理之前依次执行各 pass（全屏程序）。
   * 链生效期间自动关闭 URP 自带后处理（色调映射、bloom 等由游戏自己实现）；最后一个写 'screen' 的 pass 应输出线性颜色。
   * `after: 'urp'` 时改为挂在 URP 后处理之后，不关闭 URP 后处理（与 scene.post 的景深、bloom 等共存）。
   * 随调用方插件卸载而关闭。
   */
  post(options: PostChainOptions): PostChain {
    return this._chain(options, 'game')
  }

  /**
   * @internal 内置后处理链（effects 用，004 第 21.6 节），与游戏链由本服务统一组装发送：
   * 游戏链 stage 0 时只发游戏链；游戏链 after: 'urp' 时两者拼成一条 stage 0 链（内置链写 screen 的 pass 改写 __pot_ldr，
   * 游戏链的 scene 输入改读它）；只有内置链时按 stage 0 发送。
   */
  builtinPost(options: PostChainOptions): PostChain {
    return this._chain(options, 'builtin')
  }

  private _chain(options: PostChainOptions, slot: 'game' | 'builtin'): PostChain {
    const engine = this._host.engine
    if (!options.passes?.length) throw new Error('gfx.post：至少需要一个 pass')
    if (options.after !== undefined && options.after !== 'scene' && options.after !== 'urp') throw new Error(`gfx.post：after 只能是 'scene' 或 'urp'，收到 ${String(options.after)}`)
    const targets = options.targets ?? {}
    for (const name of Object.keys(targets)) {
      if (name === 'scene' || name === 'depth' || name === 'screen' || name === BUILTIN_LDR) throw new Error(`gfx.post：目标名 ${name} 是保留名`)
    }
    const programs = options.passes.map((p, i) => {
      const name = typeof p.shader === 'string' ? p.shader : p.shader.name
      if (typeof p.shader !== 'string' && p.shader.error) throw new Error(`gfx.post：pass ${i} 的着色器 ${name} 编译失败`)
      if (p.output !== 'screen' && !(p.output in targets)) throw new Error(`gfx.post：pass ${i} 的输出目标不存在：${p.output}`)
      for (const [u, t] of Object.entries(p.inputs ?? {})) {
        if (typeof t === 'string' && t !== 'scene' && t !== 'depth' && !(t in targets)) throw new Error(`gfx.post：pass ${i} 的输入 ${u} 指向不存在的目标：${t}`)
      }
      return name
    })
    const apply = (id: number, values: Record<string, UniformValue>) => applyUniforms(engine, id, values)
    const chain: PostChain = new PostChain(apply, () => dispose())
    chain._names = options.passes.map((p) => p.name)
    options.passes.forEach((p, i) => { if (p.enabled === false) chain._disabled.add(i) })
    chain._sharedValues = { ...options.uniforms }
    chain._passValues = options.passes.map((p) => {
      const values: Record<string, UniformValue> = { ...p.uniforms }
      for (const [u, t] of Object.entries(p.inputs ?? {})) if (typeof t !== 'string') values[u] = t
      return values
    })
    chain._spec = {
      stage: options.after === 'urp' ? 1 : 0,
      targets: Object.entries(targets).map(([name, t]) => ({
        name,
        width: Math.round(t.width ?? 0),
        height: Math.round(t.height ?? t.width ?? 0),
        scale: t.scale ?? 1,
        format: t.format ?? 'rgba16f',
        filter: t.filter === 'point' ? 0 : 1,
        history: t.history ? 1 : 0,
      })),
      passes: options.passes.map((p, i) => ({
        program: programs[i],
        output: p.output,
        inputs: Object.entries(p.inputs ?? {}).filter(([, t]) => typeof t === 'string').map(([u, t]) => `${u}=${t}`),
        blend: ({ none: 0, alpha: 1, add: 2, premultiplied: 3 } as const)[p.blend ?? 'none'],
      })),
    }
    const current = () => (slot === 'game' ? this._post : this._builtin)
    const assign = (c: PostChain | undefined) => {
      if (slot === 'game') this._post = c
      else this._builtin = c
    }
    const dispose = this.ctx.effect(() => {
      const prev = current()
      assign(chain)
      const error = this._flush()
      if (error) {
        assign(prev)
        this._flush()
        throw new Error(`gfx.post：${error}`)
      }
      if (prev && prev !== chain) prev._active = false
      return () => {
        if (current() !== chain) return
        chain._active = false
        assign(undefined)
        const error = this._flush()
        if (error) this.ctx.logger('gfx').error('gfx.post：%s', error)
      }
    }, 'gfx.post')
    return chain
  }

  /**
   * 把当前的游戏链与内置链组装成一条发给宿主。宿主每次换链都会释放旧链的目标与绑定，
   * 所以每次都按链记录的 uniform 值重建绑定，发送后补发被关闭的 pass（游戏链下标加上内置链的 pass 数）。
   */
  private _flush(): string {
    const engine = this._host.engine
    const game = this._post
    const base = this._builtin
    if (game) game._active = false
    if (base) base._active = false
    const parts: PostChain[] = game && (!base || game._spec!.stage === 0) ? [game] : game && base ? [base, game] : base ? [base] : []
    if (!parts.length) return engine.gfxPost('')
    const merged = parts.length === 2
    const shared = engine.gfxBakeBegin()
    const targets: PostChainSpec['targets'] = []
    const passes: object[] = []
    const offsets: number[] = []
    for (const chain of parts) {
      const spec = chain._spec!
      const asBase = merged && chain === base
      const asGame = merged && chain === game
      applyUniforms(engine, shared, chain._sharedValues)
      chain._shared = shared
      offsets.push(passes.length)
      targets.push(...spec.targets)
      if (asBase) targets.push({ name: BUILTIN_LDR, width: 0, height: 0, scale: 1, format: 'rgba16f', filter: 1, history: 0 })
      chain._binds = spec.passes.map((p, i) => {
        const bind = engine.gfxBakeBegin()
        applyUniforms(engine, bind, chain._passValues[i])
        passes.push({
          program: p.program,
          output: asBase && p.output === 'screen' ? BUILTIN_LDR : p.output,
          inputs: asGame ? p.inputs.map((s) => (s.endsWith('=scene') ? `${s.slice(0, -5)}${BUILTIN_LDR}` : s)) : p.inputs,
          bind,
          blend: p.blend,
        })
        return bind
      })
    }
    const error = engine.gfxPost(JSON.stringify({ shared, stage: merged ? 0 : parts[0]._spec!.stage, targets, passes }))
    if (error) return error
    parts.forEach((chain, k) => {
      const offset = offsets[k]
      chain._active = true
      chain._send = (i, on) => {
        const e = engine.gfxPostEnable(i + offset, on)
        if (e) throw new Error(`gfx.post：${e}`)
      }
      for (const i of chain._disabled) chain._send(i, false)
    })
    return ''
  }

  private _post?: PostChain
  private _builtin?: PostChain

  /** 引用归零后延迟两帧再释放：热重载时新单元会先重新登记同名程序，旧程序得以平滑替换或在出错时保留 */
  private _release(name: string, clock: { waitFrames(n: number): Promise<void> }) {
    const n = (this._refs.get(name) ?? 1) - 1
    if (n > 0) {
      this._refs.set(name, n)
      return
    }
    this._refs.delete(name)
    clock.waitFrames(2).then(() => {
      if (!this._refs.has(name)) this._host.engine.gfxDestroyProgram(name)
    })
  }
}

function hash(text: string) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}
