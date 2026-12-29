/**
 * 纯 TS WebGPU 后端内置 WGSL 着色器模块（009 第 1、4 节）：
 * - SKY_WGSL：程序化天空盒（Reversed-Z 远平面 z=0 与环境反射 Cubemap 6 面捕捉）
 * - SHADOW_WGSL：主光级联阴影投射（[0, 1] 深度、pancaking、双面写深度、Alpha Cutout）
 * - LIT_WGSL：PotLit / PotUnlit 统一前向渲染（三层 BindGroup + potObjects/potBones StorageBuffer 合批）
 * - MIP_WGSL：通用 2D / Cubemap 层级 mipmap 生成
 * - GTAO_COMPUTE_WGSL：桌面端半分辨率屏幕空间环境光遮蔽（scene.render.post.ao > 0）
 * - BLIT_WGSL：原样拷贝与最终线性 → sRGB 上屏
 */

export const MAX_WGPU_LIGHTS = 8

const WGSL_COMMON = /* wgsl */ `
struct FrameUniforms {
  view: mat4x4<f32>,
  proj: mat4x4<f32>,
  viewProj: mat4x4<f32>,
  planarVP: mat4x4<f32>,
  shadowMat: array<mat4x4<f32>, 4>,
  shadowSph: array<vec4<f32>, 4>,
  // x: strength, y: cascadeCount, z: fadeScale, w: fadeBias
  shadowParams: vec4<f32>,
  // xyz: camPos, w: time
  camPosTime: vec4<f32>,
  // x: screenW, y: screenH, z: planarHeight, w: bitcast<f32>(flags: bit0=planarOn, bit1=planarLag, bit2=shadowSoft, bit3=aoOn)
  screenPlanar: vec4<f32>,
  // xyz: fogColor (linear), w: fogDensity
  fogColorDensity: vec4<f32>,
  // x: fogHeight, y: fogBase, z: fogSun, w: ambMode (0=trilight/flat, 1=skySH)
  fogParams: vec4<f32>,
  // xyz: sunDir, w: envOn
  sunDirEnv: vec4<f32>,
  // xyz: sunColor, w: reflection
  sunColorRefl: vec4<f32>,
  // xyz: mainDir, w: lightCount
  mainDirCount: vec4<f32>,
  // xyz: mainColor, w: wetness
  mainColorWet: vec4<f32>,
  // xyz: ambSky, w: puddles
  ambSkyPuddles: vec4<f32>,
  // xyz: ambEquator, w: rainFx
  ambEqRain: vec4<f32>,
  // xyz: ambGround, w: aoIntensity
  ambGndAo: vec4<f32>,
  sh: array<vec4<f32>, 9>,
  lightPos: array<vec4<f32>, ${MAX_WGPU_LIGHTS}>,
  lightColor: array<vec4<f32>, ${MAX_WGPU_LIGHTS}>,
  lightDir: array<vec4<f32>, ${MAX_WGPU_LIGHTS}>,
  lightSpot: array<vec4<f32>, ${MAX_WGPU_LIGHTS}>,
};

fn potHash(p_in: vec2<f32>) -> f32 {
  var p = fract(p_in * vec2<f32>(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

fn potNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  var f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  let a = potHash(i);
  let b = potHash(i + vec2<f32>(1.0, 0.0));
  let c = potHash(i + vec2<f32>(0.0, 1.0));
  let d = potHash(i + vec2<f32>(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

fn potFbm(p_in: vec2<f32>) -> f32 {
  var p = p_in;
  var v = 0.0;
  var a = 0.5;
  for (var i = 0; i < 4; i = i + 1) {
    v += a * potNoise(p);
    p = p * 2.03 + 17.1;
    a *= 0.5;
  }
  return v / 0.9375;
}

fn potFogColorFor(v: vec3<f32>, fogColor: vec3<f32>, sunDir: vec3<f32>, sunColor: vec3<f32>, fogSun: f32) -> vec3<f32> {
  let c = clamp(dot(v, sunDir), 0.0, 1.0);
  let c2 = c * c;
  let c4 = c2 * c2;
  let s = c4 * c4;
  return fogColor + sunColor * (fogSun * s);
}

fn potFogTransmittance(pos: vec3<f32>, cam: vec3<f32>, density: f32, fogHeight: f32, fogBase: f32) -> f32 {
  if (density <= 0.0) {
    return 1.0;
  }
  let d = pos - cam;
  var od = density * length(d);
  if (fogHeight > 0.0) {
    let k = fogHeight;
    let f = exp(-k * max(cam.y - fogBase, -20.0));
    let kdy = k * d.y;
    let t = select(1.0, (1.0 - exp(-kdy)) / kdy, abs(kdy) > 1e-3);
    od *= f * t;
  }
  return exp(-od * od);
}

fn potApplyFog(color: vec3<f32>, pos: vec3<f32>, cam: vec3<f32>, fogColor: vec3<f32>, density: f32, fogHeight: f32, fogBase: f32, fogSun: f32, sunDir: vec3<f32>, sunColor: vec3<f32>) -> vec3<f32> {
  let t = potFogTransmittance(pos, cam, density, fogHeight, fogBase);
  if (t >= 1.0) {
    return color;
  }
  let v = normalize(pos - cam);
  return mix(potFogColorFor(v, fogColor, sunDir, sunColor, fogSun), color, t);
}
`

/** 程序化天空（PotSky）：全屏三角形在 Reversed-Z 远平面 z=0 绘制 */
export const SKY_WGSL = /* wgsl */ `
${WGSL_COMMON}

struct SkyUniforms {
  fwdTime: vec4<f32>,
  rightSunSize: vec4<f32>,
  upSunGlow: vec4<f32>,
  zenithClouds: vec4<f32>,
  horizonSpeed: vec4<f32>,
  horizonAwayFog: vec4<f32>,
  groundExposure: vec4<f32>,
  cloudColor: vec4<f32>,
  skySun: vec4<f32>,
  fogColorDensity: vec4<f32>,
  sunDirFogSun: vec4<f32>,
  sunColor: vec4<f32>,
};

@group(0) @binding(0) var<uniform> sky: SkyUniforms;

struct SkyOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) ndc: vec2<f32>,
};

@vertex
fn vsSky(@builtin(vertex_index) vid: u32) -> SkyOut {
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vid & 2u) * 2.0 - 1.0;
  var out: SkyOut;
  // Reversed-Z 远平面为 z = 0.0
  out.pos = vec4<f32>(x, y, 0.0, 1.0);
  out.ndc = vec2<f32>(x, y);
  return out;
}

fn cloudFbm(p_in: vec2<f32>) -> f32 {
  var p = p_in;
  var v = 0.0;
  var a = 0.5;
  for (var i = 0; i < 5; i = i + 1) {
    v += a * potNoise(p);
    p = p * 2.07 + vec2<f32>(13.7, 7.3);
    a *= 0.5;
  }
  return v;
}

@fragment
fn fsSky(in: SkyOut) -> @location(0) vec4<f32> {
  let d = normalize(sky.fwdTime.xyz + in.ndc.x * sky.rightSunSize.xyz + in.ndc.y * sky.upSunGlow.xyz);
  let sunDir = sky.sunDirFogSun.xyz;
  let s = normalize(sunDir + vec3<f32>(0.0, 1e-4, 0.0));
  let h = d.y;
  let dh = normalize(d.xz + vec2<f32>(1e-5));
  let sh = normalize(s.xz + vec2<f32>(1e-5));
  let towards = dot(dh, sh) * 0.5 + 0.5;
  let horizon = mix(sky.horizonAwayFog.xyz, sky.horizonSpeed.xyz, smoothstep(0.2, 1.0, towards));
  let up = clamp(h, 0.0, 1.0);
  var col = mix(horizon, sky.zenithClouds.xyz, pow(max(up, 1e-6), 0.45));
  col = mix(col, sky.groundExposure.xyz, clamp(-h * 5.0, 0.0, 1.0));
  let mu = dot(d, s);
  let smu = clamp(mu, 0.0, 1.0);
  let smu2 = smu * smu;
  let smu4 = smu2 * smu2;
  let smu8 = smu4 * smu4;
  let smu32 = smu8 * smu8 * smu8 * smu8;
  let glow = 0.18 * smu4 + 0.45 * smu32 + 1.2 * pow(max(smu, 1e-5), 400.0);
  let skySun = sky.skySun.xyz;
  col += skySun * glow * sky.upSunGlow.w * (0.4 + 0.6 * clamp(1.0 - h * 2.0, 0.0, 1.0));
  let sunSize = sky.rightSunSize.w;
  var disc = smoothstep(cos(sunSize * 1.25), cos(sunSize), mu);
  let clouds = sky.zenithClouds.w;
  if (clouds > 0.001 && h > -0.02) {
    let cp = d.xz / (max(h, 0.0) + 0.12) * 0.9 + sky.fwdTime.w * sky.horizonSpeed.w * vec2<f32>(1.0, 0.35);
    let c = cloudFbm(cp);
    let cov = smoothstep(1.0 - clouds, 1.0 - clouds + 0.3, c) * smoothstep(-0.02, 0.15, h);
    let thick = smoothstep(1.0 - clouds, 1.1, c);
    let cloudCol = sky.cloudColor.xyz;
    let smu3 = smu2 * smu;
    let smu12 = smu8 * smu4;
    let lit = cloudCol * (0.7 + 0.3 * up) + skySun * (0.12 * smu3);
    let dark = cloudCol * 0.55;
    var cc = mix(lit, dark, thick * 0.7);
    cc += skySun * (0.35 * smu12 * (1.0 - thick));
    col = mix(col, cc, cov * 0.92);
    disc *= 1.0 - clamp(cov * 1.5, 0.0, 1.0);
  }
  col += skySun * (disc * 25.0);
  let fogAmt = exp(-max(h, 0.0) * 9.0) * sky.horizonAwayFog.w;
  let fogDensity = sky.fogColorDensity.w;
  let fogCol = potFogColorFor(d, sky.fogColorDensity.xyz, sunDir, sky.sunColor.xyz, sky.sunDirFogSun.w);
  col = mix(col, fogCol, clamp(fogAmt, 0.0, 1.0) * select(0.0, 1.0, fogDensity >= 0.0001));
  col *= sky.groundExposure.w;
  return vec4<f32>(col, 1.0);
}
`

const OBJECT_STORAGE_WGSL = /* wgsl */ `
struct ObjectInstance {
  model: mat4x4<f32>,
  norm0: vec4<f32>,
  norm1: vec4<f32>,
  norm2: vec4<f32>,
  color: vec4<f32>,
  emissionMetallic: vec4<f32>,
  tiling: vec4<f32>,
  // x: smoothness, y: cutoff, z: bumpScale, w: occlusion
  surfA: vec4<f32>,
  // x: wet, y: planar, z: bitcast<f32>(packedFlags), w: bitcast<f32>(boneBase)
  surfB: vec4<f32>,
};
`

/** 主光级联阴影投射着色器（[0, 1] 正交深度，支持非蒙皮与蒙皮双入口） */
export const SHADOW_WGSL = /* wgsl */ `
${OBJECT_STORAGE_WGSL}

struct ShadowPassUniforms {
  viewProj: mat4x4<f32>,
  // xyz: shadowLight (-forward), w: depthBias
  lightBiasX: vec4<f32>,
  // x: normalBias, yzw: unused
  biasY: vec4<f32>,
};

@group(0) @binding(0) var<uniform> shPass: ShadowPassUniforms;
@group(1) @binding(0) var uMainTex: texture_2d<f32>;
@group(1) @binding(1) var uMainSmp: sampler;
@group(2) @binding(0) var<storage, read> potObjects: array<ObjectInstance>;
@group(2) @binding(1) var<storage, read> potBones: array<mat4x4<f32>>;

struct ShadowVaryings {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) vColor: vec4<f32>,
  @location(2) @interpolate(flat) objIdx: u32,
};

fn finishShadowPos(worldPos: vec3<f32>, worldNrm: vec3<f32>) -> vec4<f32> {
  let nn = normalize(worldNrm);
  let L = shPass.lightBiasX.xyz;
  let inv = 1.0 - clamp(dot(L, nn), 0.0, 1.0);
  let wp = worldPos + L * shPass.lightBiasX.w + nn * (inv * shPass.biasY.x);
  var clip = shPass.viewProj * vec4<f32>(wp, 1.0);
  // WebGPU [0, 1] 深度范围下的近平面 pancaking
  clip.z = max(clip.z, 0.0);
  return clip;
}

@vertex
fn vsShadow(
  @location(0) aPos: vec3<f32>,
  @location(1) aNormal: vec3<f32>,
  @location(2) aUV: vec2<f32>,
  @location(3) aColor: vec4<f32>,
  @location(4) _aTangent: vec4<f32>,
  @builtin(instance_index) instIdx: u32,
) -> ShadowVaryings {
  let obj = potObjects[instIdx];
  let w = obj.model * vec4<f32>(aPos, 1.0);
  let nmat = mat3x3<f32>(obj.norm0.xyz, obj.norm1.xyz, obj.norm2.xyz);
  let wn = nmat * aNormal;
  var out: ShadowVaryings;
  out.pos = finishShadowPos(w.xyz, wn);
  out.uv = aUV;
  out.vColor = aColor;
  out.objIdx = instIdx;
  return out;
}

@vertex
fn vsShadowSkinned(
  @location(0) aPos: vec3<f32>,
  @location(1) aNormal: vec3<f32>,
  @location(2) aUV: vec2<f32>,
  @location(3) aColor: vec4<f32>,
  @location(4) _aTangent: vec4<f32>,
  @location(5) aBones: vec4<u32>,
  @location(6) aWeights: vec4<f32>,
  @builtin(instance_index) instIdx: u32,
) -> ShadowVaryings {
  let obj = potObjects[instIdx];
  let base = bitcast<u32>(obj.surfB.w);
  let s = potBones[base + aBones.x] * aWeights.x
        + potBones[base + aBones.y] * aWeights.y
        + potBones[base + aBones.z] * aWeights.z
        + potBones[base + aBones.w] * aWeights.w;
  let w = s * vec4<f32>(aPos, 1.0);
  let s3 = mat3x3<f32>(s[0].xyz, s[1].xyz, s[2].xyz);
  let wn = s3 * aNormal;
  var out: ShadowVaryings;
  out.pos = finishShadowPos(w.xyz, wn);
  out.uv = aUV;
  out.vColor = aColor;
  out.objIdx = instIdx;
  return out;
}

@fragment
fn fsShadow(in: ShadowVaryings) {
  let ddx = dpdx(in.uv);
  let ddy = dpdy(in.uv);
  let obj = potObjects[in.objIdx];
  let cutoff = obj.surfA.y;
  if (cutoff > 0.0) {
    let flags = bitcast<u32>(obj.surfB.z);
    let uv = in.uv * obj.tiling.xy + obj.tiling.zw;
    var a = textureSampleGrad(uMainTex, uMainSmp, uv, ddx * obj.tiling.xy, ddy * obj.tiling.xy).a * obj.color.a;
    if ((flags & 32u) != 0u) {
      a *= in.vColor.a;
    }
    if (a < cutoff) {
      discard;
    }
  }
}
`

/** PotLit / PotUnlit 主前向着色器 */
export const LIT_WGSL = /* wgsl */ `
${WGSL_COMMON}
${OBJECT_STORAGE_WGSL}

@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(0) @binding(1) var uShadowMap: texture_depth_2d;
@group(0) @binding(2) var uShadowSmp: sampler_comparison;
@group(0) @binding(3) var uEnvMap: texture_cube<f32>;
@group(0) @binding(4) var uLinearSmp: sampler;
@group(0) @binding(5) var uPlanarTex: texture_2d<f32>;
@group(0) @binding(6) var uAoTex: texture_2d<f32>;

@group(1) @binding(0) var uMainTex: texture_2d<f32>;
@group(1) @binding(1) var uMainSmp: sampler;
@group(1) @binding(2) var uBumpMap: texture_2d<f32>;
@group(1) @binding(3) var uBumpSmp: sampler;
@group(1) @binding(4) var uMaskMap: texture_2d<f32>;
@group(1) @binding(5) var uMaskSmp: sampler;

@group(2) @binding(0) var<storage, read> potObjects: array<ObjectInstance>;
@group(2) @binding(1) var<storage, read> potBones: array<mat4x4<f32>>;

struct Varyings {
  @builtin(position) pos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) worldNormal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) vColor: vec4<f32>,
  @location(4) vTangent: vec4<f32>,
  @location(5) posOS: vec3<f32>,
  @location(6) normOS: vec3<f32>,
  @location(7) restT: vec3<f32>,
  @location(8) @interpolate(flat) objIdx: u32,
};

@vertex
fn vsMain(
  @location(0) aPos: vec3<f32>,
  @location(1) aNormal: vec3<f32>,
  @location(2) aUV: vec2<f32>,
  @location(3) aColor: vec4<f32>,
  @location(4) aTangent: vec4<f32>,
  @builtin(instance_index) instIdx: u32,
) -> Varyings {
  let obj = potObjects[instIdx];
  let w = obj.model * vec4<f32>(aPos, 1.0);
  let nmat = mat3x3<f32>(obj.norm0.xyz, obj.norm1.xyz, obj.norm2.xyz);
  let m3 = mat3x3<f32>(obj.model[0].xyz, obj.model[1].xyz, obj.model[2].xyz);
  var out: Varyings;
  out.pos = frame.viewProj * w;
  out.worldPos = w.xyz;
  out.worldNormal = nmat * aNormal;
  out.uv = aUV;
  out.vColor = aColor;
  out.vTangent = vec4<f32>(m3 * aTangent.xyz, aTangent.w);
  out.posOS = aPos;
  out.normOS = aNormal;
  out.restT = aTangent.xyz;
  out.objIdx = instIdx;
  return out;
}

@vertex
fn vsMainSkinned(
  @location(0) aPos: vec3<f32>,
  @location(1) aNormal: vec3<f32>,
  @location(2) aUV: vec2<f32>,
  @location(3) aColor: vec4<f32>,
  @location(4) aTangent: vec4<f32>,
  @location(5) aBones: vec4<u32>,
  @location(6) aWeights: vec4<f32>,
  @builtin(instance_index) instIdx: u32,
) -> Varyings {
  let obj = potObjects[instIdx];
  let base = bitcast<u32>(obj.surfB.w);
  let s = potBones[base + aBones.x] * aWeights.x
        + potBones[base + aBones.y] * aWeights.y
        + potBones[base + aBones.z] * aWeights.z
        + potBones[base + aBones.w] * aWeights.w;
  let w = s * vec4<f32>(aPos, 1.0);
  let s3 = mat3x3<f32>(s[0].xyz, s[1].xyz, s[2].xyz);
  var out: Varyings;
  out.pos = frame.viewProj * w;
  out.worldPos = w.xyz;
  out.worldNormal = s3 * aNormal;
  out.uv = aUV;
  out.vColor = aColor;
  out.vTangent = vec4<f32>(s3 * aTangent.xyz, aTangent.w);
  out.posOS = aPos;
  out.normOS = aNormal;
  out.restT = aTangent.xyz;
  out.objIdx = instIdx;
  return out;
}

fn potShadowTap(p_in: vec2<i32>, size: vec2<i32>, z: f32) -> f32 {
  let p = clamp(p_in, vec2<i32>(0), size - vec2<i32>(1));
  let d = textureLoad(uShadowMap, p, 0);
  return select(0.0, 1.0, z <= d);
}

fn potMainShadow(wp: vec3<f32>, soft: bool) -> f32 {
  if (frame.shadowParams.x <= 0.0) {
    return 1.0;
  }
  let count = i32(frame.shadowParams.y + 0.5);
  var ci = -1;
  for (var i = 0; i < 4; i = i + 1) {
    if (i >= count) {
      break;
    }
    let dv = wp - frame.shadowSph[i].xyz;
    let r = frame.shadowSph[i].w;
    if (dot(dv, dv) < r * r) {
      ci = i;
      break;
    }
  }
  if (ci < 0) {
    return 1.0;
  }
  let sc = frame.shadowMat[ci] * vec4<f32>(wp, 1.0);
  if (sc.z >= 1.0 || sc.z <= 0.0) {
    return 1.0;
  }
  let dims = vec2<i32>(textureDimensions(uShadowMap, 0));
  let tc = sc.xy * vec2<f32>(dims) - 0.5;
  let f = fract(tc);
  var lit = 1.0;
  if (soft) {
    let base = vec2<i32>(floor(tc)) - vec2<i32>(2);
    var sum = 0.0;
    for (var j = 0; j < 6; j = j + 1) {
      let wy = select(select(1.0, f.y, j == 5), 1.0 - f.y, j == 0);
      for (var i = 0; i < 6; i = i + 1) {
        let wx = select(select(1.0, f.x, i == 5), 1.0 - f.x, i == 0);
        sum += wx * wy * potShadowTap(base + vec2<i32>(i, j), dims, sc.z);
      }
    }
    lit = sum / 25.0;
  } else {
    let base = vec2<i32>(floor(tc));
    let a = potShadowTap(base, dims, sc.z);
    let b = potShadowTap(base + vec2<i32>(1, 0), dims, sc.z);
    let c = potShadowTap(base + vec2<i32>(0, 1), dims, sc.z);
    let d = potShadowTap(base + vec2<i32>(1, 1), dims, sc.z);
    lit = mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }
  let atten = mix(1.0, lit, frame.shadowParams.x);
  let cv = wp - frame.camPosTime.xyz;
  let fade = clamp(dot(cv, cv) * frame.shadowParams.z + frame.shadowParams.w, 0.0, 1.0);
  return mix(atten, 1.0, fade);
}

fn potRipples(p: vec2<f32>, t: f32) -> vec2<f32> {
  var g = vec2<f32>(0.0);
  for (var layer = 0; layer < 3; layer = layer + 1) {
    let fl = f32(layer);
    let q = p * (2.2 + fl * 0.9) + fl * vec2<f32>(7.7, 3.3);
    let cell = floor(q);
    let c = cell + 0.3 + 0.4 * vec2<f32>(potHash(cell), potHash(cell + 3.1));
    let ph = fract(t * (0.8 + 0.15 * fl) + potHash(cell + 11.7));
    let v = q - c;
    let d = length(v) + 1e-4;
    let x = d - ph * 0.42;
    let env = clamp(1.0 - abs(x) / 0.07, 0.0, 1.0);
    let amp = (1.0 - ph) * (1.0 - ph);
    let dh = cos(x * 60.0) * env * env * amp;
    g += dh * v / d;
  }
  return g;
}

fn ambientFor(n: vec3<f32>) -> vec3<f32> {
  if (frame.fogParams.w > 0.5) {
    let c = frame.sh[0].xyz
          + frame.sh[1].xyz * n.y
          + frame.sh[2].xyz * n.z
          + frame.sh[3].xyz * n.x
          + frame.sh[4].xyz * (n.x * n.y)
          + frame.sh[5].xyz * (n.y * n.z)
          + frame.sh[6].xyz * (3.0 * n.z * n.z - 1.0)
          + frame.sh[7].xyz * (n.x * n.z)
          + frame.sh[8].xyz * (n.x * n.x - n.y * n.y);
    return max(c, vec3<f32>(0.0));
  }
  let y = clamp(n.y, -1.0, 1.0);
  return select(mix(frame.ambEqRain.xyz, frame.ambGndAo.xyz, -y), mix(frame.ambEqRain.xyz, frame.ambSkyPuddles.xyz, y), y >= 0.0);
}

fn envReflection(r: vec3<f32>, perceptualRoughness: f32) -> vec3<f32> {
  if (frame.sunDirEnv.w > 0.5) {
    let mip = perceptualRoughness * (1.7 - 0.7 * perceptualRoughness) * 6.0;
    return textureSampleLevel(uEnvMap, uLinearSmp, r, mip).rgb;
  }
  return ambientFor(r) * frame.sunColorRefl.w;
}

fn directBRDF(diffuse: vec3<f32>, specular: vec3<f32>, r2: f32, normTerm: f32, n: vec3<f32>, v: vec3<f32>, L: vec3<f32>, radiance: vec3<f32>) -> vec3<f32> {
  let hs = L + v;
  let h = hs * inverseSqrt(max(dot(hs, hs), 1e-12));
  let NoH = clamp(dot(n, h), 0.0, 1.0);
  let LoH = clamp(dot(L, h), 0.0, 1.0);
  let d = NoH * NoH * (r2 - 1.0) + 1.00001;
  let specTerm = r2 / ((d * d) * max(0.1, LoH * LoH) * normTerm);
  return (diffuse + specular * specTerm) * radiance;
}

fn potUnpack(t: vec4<f32>, bumpScale: f32) -> vec3<f32> {
  var n = t.xyz * 2.0 - 1.0;
  n = vec3<f32>(n.xy * bumpScale, 0.0);
  n.z = sqrt(clamp(1.0 - dot(n.xy, n.xy), 0.0, 1.0));
  return n;
}

@fragment
fn fsMain(in: Varyings, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4<f32> {
  // 在统一控制流顶部先计算导数，确保所有分支内的 textureSampleGrad 满足 WGSL uniformity 规则
  let dUvX = dpdx(in.uv);
  let dUvY = dpdy(in.uv);
  let dWorldX = dpdx(in.worldPos);
  let dWorldY = dpdy(in.worldPos);
  let dOsX = dpdx(in.posOS);
  let dOsY = dpdy(in.posOS);

  let obj = potObjects[in.objIdx];
  let flags = bitcast<u32>(obj.surfB.z);
  let lit = (flags & 1u) != 0u;
  let fogMode = (flags >> 1u) & 3u;
  let uvMode = (flags >> 3u) & 3u;
  let useVColor = (flags & 32u) != 0u;
  let hasBump = (flags & 64u) != 0u;
  let hasMask = (flags & 128u) != 0u;
  let useRest = (flags & 256u) != 0u;
  let oddNeg = select(1.0, -1.0, (flags & 512u) != 0u);

  let tiling = obj.tiling;
  let cutoff = obj.surfA.y;
  let bumpScale = obj.surfA.z;
  let occlusion = obj.surfA.w;
  let frameFlags = bitcast<u32>(frame.screenPlanar.w);

  var base = vec4<f32>(1.0);
  var color = vec3<f32>(0.0);

  if (lit) {
    var geomN = normalize(in.worldNormal);
    if (!frontFacing) {
      geomN = -geomN;
    }
    var mask = vec4<f32>(1.0);
    var n = geomN;

    if (uvMode == 0u) {
      let uv = in.uv * tiling.xy + tiling.zw;
      let gx = dUvX * tiling.xy;
      let gy = dUvY * tiling.xy;
      base = textureSampleGrad(uMainTex, uMainSmp, uv, gx, gy);
      if (hasMask) {
        mask = textureSampleGrad(uMaskMap, uMaskSmp, uv, gx, gy);
      }
      if (hasBump) {
        let tn = potUnpack(textureSampleGrad(uBumpMap, uBumpSmp, uv, gx, gy), bumpScale);
        let T = normalize(in.vTangent.xyz - geomN * dot(in.vTangent.xyz, geomN));
        let B = cross(geomN, T) * select(-1.0, 1.0, in.vTangent.w > 0.0) * oddNeg;
        n = normalize(tn.x * T + tn.y * B + tn.z * geomN);
      }
    } else {
      let objScale = max(vec3<f32>(obj.norm0.w, obj.norm1.w, obj.norm2.w), vec3<f32>(1e-5));
      var p = in.worldPos;
      var dpX = dWorldX;
      var dpY = dWorldY;
      var tnBase = geomN;
      var s = vec3<f32>(1.0);
      if (uvMode >= 2u) {
        if (!useRest) {
          s = objScale;
        }
        p = in.posOS * s;
        dpX = dOsX * s;
        dpY = dOsY * s;
        tnBase = normalize(in.normOS / s);
      }
      let an2 = tnBase * tnBase;
      var bw = an2 * an2 * an2;
      bw /= max(bw.x + bw.y + bw.z, 1e-12);
      let sg = vec3<f32>(select(-1.0, 1.0, tnBase.x >= 0.0), select(-1.0, 1.0, tnBase.y >= 0.0), select(-1.0, 1.0, tnBase.z >= 0.0));

      let uvX = vec2<f32>(p.z * sg.x, p.y) * tiling.xy + tiling.zw;
      let uvY = vec2<f32>(p.x * sg.y, p.z) * tiling.xy + tiling.zw;
      let uvZ = vec2<f32>(-p.x * sg.z, p.y) * tiling.xy + tiling.zw;

      let gxX = vec2<f32>(dpX.z * sg.x, dpX.y) * tiling.xy;
      let gyX = vec2<f32>(dpY.z * sg.x, dpY.y) * tiling.xy;
      let gxY = vec2<f32>(dpX.x * sg.y, dpX.z) * tiling.xy;
      let gyY = vec2<f32>(dpY.x * sg.y, dpY.z) * tiling.xy;
      let gxZ = vec2<f32>(-dpX.x * sg.z, dpX.y) * tiling.xy;
      let gyZ = vec2<f32>(-dpY.x * sg.z, dpY.y) * tiling.xy;

      base = textureSampleGrad(uMainTex, uMainSmp, uvX, gxX, gyX) * bw.x
           + textureSampleGrad(uMainTex, uMainSmp, uvY, gxY, gyY) * bw.y
           + textureSampleGrad(uMainTex, uMainSmp, uvZ, gxZ, gyZ) * bw.z;
      if (hasMask) {
        mask = textureSampleGrad(uMaskMap, uMaskSmp, uvX, gxX, gyX) * bw.x
             + textureSampleGrad(uMaskMap, uMaskSmp, uvY, gxY, gyY) * bw.y
             + textureSampleGrad(uMaskMap, uMaskSmp, uvZ, gxZ, gyZ) * bw.z;
      }
      if (hasBump) {
        var tx = potUnpack(textureSampleGrad(uBumpMap, uBumpSmp, uvX, gxX, gyX), bumpScale);
        var ty = potUnpack(textureSampleGrad(uBumpMap, uBumpSmp, uvY, gxY, gyY), bumpScale);
        var tz = potUnpack(textureSampleGrad(uBumpMap, uBumpSmp, uvZ, gxZ, gyZ), bumpScale);
        tx.x *= sg.x;
        ty.x *= sg.y;
        tz.x *= -sg.z;
        tx = vec3<f32>(tx.xy + tnBase.zy, abs(tx.z) * tnBase.x);
        ty = vec3<f32>(ty.xy + tnBase.xz, abs(ty.z) * tnBase.y);
        tz = vec3<f32>(tz.xy + tnBase.xy, abs(tz.z) * tnBase.z);
        let nb = normalize(tx.zyx * bw.x + ty.xzy * bw.y + tz.xyz * bw.z);
        if (uvMode == 1u) {
          n = nb;
        } else if (useRest) {
          let rT = normalize(in.restT - tnBase * dot(in.restT, tnBase));
          let rB = cross(tnBase, rT);
          let T = normalize(in.vTangent.xyz - geomN * dot(in.vTangent.xyz, geomN));
          let B = cross(geomN, T);
          n = normalize(dot(nb, rT) * T + dot(nb, rB) * B + dot(nb, tnBase) * geomN);
        } else {
          let m3 = mat3x3<f32>(obj.model[0].xyz, obj.model[1].xyz, obj.model[2].xyz);
          n = normalize(m3 * (nb / s));
        }
      }
    }

    base *= obj.color;
    if (useVColor) {
      base *= in.vColor;
    }
    if (cutoff > 0.0 && base.a < cutoff) {
      discard;
    }

    var metallic = obj.emissionMetallic.w;
    var smoothness = obj.surfA.x;
    var occ = 1.0;
    if (hasMask) {
      metallic *= mask.r;
      occ = mix(1.0, mask.g, occlusion);
      smoothness *= mask.a;
    }

    let wet = clamp(frame.mainColorWet.w * obj.surfB.x, 0.0, 1.0);
    var pm = 0.0;
    if (wet > 0.001) {
      let up = clamp((geomN.y - 0.7) / 0.25, 0.0, 1.0);
      let xz = in.worldPos.xz;
      let h = select(0.5, mask.b, hasMask);
      let field = 1.0 - (potFbm(xz * 0.19) * 0.82 + h * 0.18);
      let th = 1.0 - 0.62 * clamp(frame.ambSkyPuddles.w, 0.0, 1.0) * wet;
      let puddle = up * smoothstep(th, th + 0.04, field);
      let soak = up * smoothstep(th - 0.14, th, field) * wet;
      let porous = 1.0 - metallic;
      let baseRgb = base.rgb * mix(1.0, mix(0.92, 0.5, porous), wet) * mix(1.0, 0.72, puddle);
      base = vec4<f32>(baseRgb, base.a);
      smoothness = max(smoothness, mix(smoothness, 0.66, wet));
      smoothness = mix(smoothness, 0.86, soak);
      smoothness = mix(smoothness, 0.965, puddle);
      occ = mix(occ, 1.0, puddle);
      n = normalize(mix(n, geomN, clamp(puddle + soak * 0.5, 0.0, 1.0)));
      let rainFx = frame.ambEqRain.w;
      if (rainFx > 0.01) {
        let g = potRipples(xz, frame.camPosTime.w) * rainFx * (0.18 + 0.82 * puddle) * up;
        n = normalize(n + vec3<f32>(-g.x, 0.0, -g.y) * 0.35);
      }
      pm = clamp(puddle + soak * 0.6 + wet * 0.25, 0.0, 1.0);
    }

    let planarOn = (frameFlags & 1u) != 0u;
    let planarAmt = obj.surfB.y;
    if (planarOn && planarAmt > 0.0) {
      let near = clamp(1.0 - abs(in.worldPos.y - frame.screenPlanar.z) * 3.0, 0.0, 1.0);
      pm = clamp(max(pm, 0.35) * planarAmt * near * clamp((geomN.y - 0.9) * 10.0, 0.0, 1.0), 0.0, 1.0);
    } else {
      pm = 0.0;
    }

    let camPos = frame.camPosTime.xyz;
    let v = normalize(camPos - in.worldPos);
    let oneMinusRefl = 0.96 * (1.0 - metallic);
    let diffuse = base.rgb * oneMinusRefl;
    let specular = mix(vec3<f32>(0.04), base.rgb, metallic);
    let pr = 1.0 - smoothness;
    let roughness = max(pr * pr, 0.0078125);
    let r2 = max(roughness * roughness, 6.103515625e-5);
    let normTerm = roughness * 4.0 + 2.0;
    let grazing = clamp(smoothness + (1.0 - oneMinusRefl), 0.0, 1.0);
    let NoV = clamp(dot(n, v), 0.0, 1.0);
    let x = 1.0 - NoV;
    let fres = x * x * x * x;
    var refl = envReflection(reflect(-v, n), pr);

    if (pm > 0.001) {
      let suv = in.pos.xy / max(frame.screenPlanar.xy, vec2<f32>(1.0));
      var puv = vec2<f32>(1.0 - suv.x, suv.y);
      if ((frameFlags & 2u) != 0u) {
        let pc = frame.planarVP * vec4<f32>(in.worldPos, 1.0);
        puv = pc.xy / max(pc.w, 1e-4) * 0.5 + 0.5;
      }
      // WebGPU 纹理 V 轴向下，Z 分量扰动符号与 WebGL 对齐
      puv += (n.xz - geomN.xz) * vec2<f32>(-0.12, -0.12);
      refl = mix(refl, textureSampleLevel(uPlanarTex, uLinearSmp, clamp(puv, vec2<f32>(0.001), vec2<f32>(0.999)), pr * 7.0).rgb, pm);
    }

    if ((frameFlags & 8u) != 0u) {
      let suv = clamp(in.pos.xy / max(frame.screenPlanar.xy, vec2<f32>(1.0)), vec2<f32>(0.0), vec2<f32>(1.0));
      let ssao = textureSampleLevel(uAoTex, uLinearSmp, suv, 0.0).r;
      occ *= mix(1.0, ssao, clamp(frame.ambGndAo.w * 0.5, 0.0, 1.0));
    }

    color = (ambientFor(n) * diffuse + refl * (1.0 / (r2 + 1.0)) * mix(specular, vec3<f32>(grazing), fres)) * occ;

    let mainDir = frame.mainDirCount.xyz;
    let shadowSoft = (frameFlags & 4u) != 0u;
    let shadowAtten = potMainShadow(in.worldPos, shadowSoft);
    color += directBRDF(diffuse, specular, r2, normTerm, n, v, mainDir, frame.mainColorWet.xyz * (clamp(dot(n, mainDir), 0.0, 1.0) * shadowAtten));

    let lightCount = i32(frame.mainDirCount.w + 0.5);
    for (var i = 0; i < ${MAX_WGPU_LIGHTS}; i = i + 1) {
      if (i >= lightCount) {
        break;
      }
      let lp = frame.lightPos[i];
      var L = frame.lightDir[i].xyz;
      var atten = 1.0;
      if (lp.w >= 0.5) {
        let d = lp.xyz - in.worldPos;
        let dist2 = max(dot(d, d), 1e-4);
        L = d * inverseSqrt(dist2);
        let f = dist2 * frame.lightDir[i].w;
        let s = clamp(1.0 - f * f, 0.0, 1.0);
        atten = (s * s) / dist2;
        if (lp.w > 1.5) {
          let sa = clamp(dot(-L, frame.lightDir[i].xyz) * frame.lightSpot[i].x + frame.lightSpot[i].y, 0.0, 1.0);
          atten *= sa * sa;
        }
      }
      color += directBRDF(diffuse, specular, r2, normTerm, n, v, L, frame.lightColor[i].xyz * (atten * clamp(dot(n, L), 0.0, 1.0)));
    }
    color += obj.emissionMetallic.xyz;
  } else {
    let uv = in.uv * tiling.xy + tiling.zw;
    base = textureSampleGrad(uMainTex, uMainSmp, uv, dUvX * tiling.xy, dUvY * tiling.xy) * obj.color;
    if (useVColor) {
      base *= in.vColor;
    }
    if (cutoff > 0.0 && base.a < cutoff) {
      discard;
    }
    color = base.rgb + obj.emissionMetallic.xyz;
  }

  let camPos = frame.camPosTime.xyz;
  let fogDensity = frame.fogColorDensity.w;
  if (fogMode == 2u) {
    color *= potFogTransmittance(in.worldPos, camPos, fogDensity, frame.fogParams.x, frame.fogParams.y);
  } else if (fogMode == 1u) {
    color = potApplyFog(
      color, in.worldPos, camPos,
      frame.fogColorDensity.xyz, fogDensity, frame.fogParams.x, frame.fogParams.y,
      frame.fogParams.z, frame.sunDirEnv.xyz, frame.sunColorRefl.xyz,
    );
  }
  return vec4<f32>(color, base.a);
}
`

/** 全屏拷贝 / Mipmap 降采样与最终线性 → sRGB 上屏着色器（左上角 UV 为 (0, 0)） */
export const BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var uSrc: texture_2d<f32>;
@group(0) @binding(1) var uSmp: sampler;

struct BlitOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsBlit(@builtin(vertex_index) vid: u32) -> BlitOut {
  let u = f32((vid << 1u) & 2u);
  let v = f32(vid & 2u);
  var out: BlitOut;
  // 左上角 (0, 0) 对应 NDC (-1, +1)
  out.pos = vec4<f32>(u * 2.0 - 1.0, 1.0 - v * 2.0, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}

@fragment
fn fsRaw(in: BlitOut) -> @location(0) vec4<f32> {
  return textureSampleLevel(uSrc, uSmp, in.uv, 0.0);
}

fn toSRGB(c_in: vec3<f32>) -> vec3<f32> {
  let c = clamp(c_in, vec3<f32>(0.0), vec3<f32>(1.0));
  let hi = 1.055 * pow(max(c, vec3<f32>(0.0031308)), vec3<f32>(1.0 / 2.4)) - 0.055;
  let lo = c * 12.92;
  return select(lo, hi, c >= vec3<f32>(0.0031308));
}

@fragment
fn fsSrgb(in: BlitOut) -> @location(0) vec4<f32> {
  let c = textureSampleLevel(uSrc, uSmp, in.uv, 0.0).rgb;
  return vec4<f32>(toSRGB(c), 1.0);
}
`

/** 桌面端半分辨率屏幕空间环境光遮蔽（GTAO Compute Pass，读取 Reversed-Z 深度贴图） */
export const GTAO_COMPUTE_WGSL = /* wgsl */ `
struct AoParams {
  // x: outW, y: outH, z: near, w: far
  sizeDepth: vec4<f32>,
  // x: tanHalfFov * aspect, y: tanHalfFov, z: radius, w: intensity
  projAo: vec4<f32>,
};

@group(0) @binding(0) var<uniform> ao: AoParams;
@group(0) @binding(1) var uDepth: texture_depth_2d;
@group(0) @binding(2) var uOut: texture_storage_2d<rgba8unorm, write>;

fn eyeDepth(raw: f32) -> f32 {
  let d01 = 1.0 - clamp(raw, 0.0, 1.0);
  let n = ao.sizeDepth.z;
  let f = ao.sizeDepth.w;
  return (n * f) / max(f - d01 * (f - n), 1e-5);
}

fn viewPosAt(uv: vec2<f32>, depthDims: vec2<i32>) -> vec3<f32> {
  let p = clamp(vec2<i32>(uv * vec2<f32>(depthDims)), vec2<i32>(0), depthDims - vec2<i32>(1));
  let raw = textureLoad(uDepth, p, 0);
  let z = eyeDepth(raw);
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  return vec3<f32>(ndc.x * ao.projAo.x * z, ndc.y * ao.projAo.y * z, z);
}

@compute @workgroup_size(8, 8, 1)
fn csGtao(@builtin(global_invocation_id) gid: vec3<u32>) {
  let outW = u32(ao.sizeDepth.x);
  let outH = u32(ao.sizeDepth.y);
  if (gid.x >= outW || gid.y >= outH) {
    return;
  }
  let depthDims = vec2<i32>(textureDimensions(uDepth, 0));
  let invOut = 1.0 / vec2<f32>(f32(outW), f32(outH));
  let uv = (vec2<f32>(f32(gid.x), f32(gid.y)) + 0.5) * invOut;
  let pC = clamp(vec2<i32>(uv * vec2<f32>(depthDims)), vec2<i32>(0), depthDims - vec2<i32>(1));
  let rawC = textureLoad(uDepth, pC, 0);
  if (rawC <= 1e-5) {
    textureStore(uOut, vec2<i32>(gid.xy), vec4<f32>(1.0, 0.0, 0.0, 1.0));
    return;
  }
  let posC = viewPosAt(uv, depthDims);
  let posR = viewPosAt(uv + vec2<f32>(invOut.x, 0.0), depthDims);
  let posD = viewPosAt(uv + vec2<f32>(0.0, invOut.y), depthDims);
  let n = normalize(cross(posD - posC, posR - posC));

  let worldRadius = max(ao.projAo.z * 8.0, 0.12);
  let uvRadius = clamp(worldRadius / max(posC.z * ao.projAo.y, 0.1), 0.003, 0.06);
  let noise = fract(52.9829189 * fract(0.06711056 * f32(gid.x) + 0.00583715 * f32(gid.y)));
  var occ = 0.0;
  for (var i = 0; i < 6; i = i + 1) {
    let ang = (f32(i) + noise) * 1.04719755;
    let r = uvRadius * ((f32(i) + 1.0) / 6.0);
    let sampleUv = uv + vec2<f32>(cos(ang), sin(ang)) * r;
    let posS = viewPosAt(sampleUv, depthDims);
    let diff = posS - posC;
    let dist = length(diff) + 1e-4;
    let rangeCheck = smoothstep(worldRadius * 2.0, worldRadius * 0.4, dist);
    let horizon = max(dot(n, diff / dist) - 0.08, 0.0);
    occ += horizon * rangeCheck;
  }
  let v = clamp(1.0 - (occ / 6.0) * ao.projAo.w, 0.0, 1.0);
  textureStore(uOut, vec2<i32>(gid.xy), vec4<f32>(v, 0.0, 0.0, 1.0));
}
`

/** 双边滤波合成 GTAO 到不透明 HDR 目标（以乘法混合写回，天空像素输出 1.0 不受影响） */
export const GTAO_APPLY_WGSL = /* wgsl */ `
@group(0) @binding(0) var uAo: texture_2d<f32>;
@group(0) @binding(1) var uDepth: texture_depth_2d;
@group(0) @binding(2) var uSmp: sampler;

struct AoApplyOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsAoApply(@builtin(vertex_index) vid: u32) -> AoApplyOut {
  let u = f32((vid << 1u) & 2u);
  let v = f32(vid & 2u);
  var out: AoApplyOut;
  out.pos = vec4<f32>(u * 2.0 - 1.0, 1.0 - v * 2.0, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}

@fragment
fn fsAoApply(in: AoApplyOut) -> @location(0) vec4<f32> {
  let dDims = vec2<i32>(textureDimensions(uDepth, 0));
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(dDims)), vec2<i32>(0), dDims - vec2<i32>(1));
  let centerRaw = textureLoad(uDepth, dp, 0);
  if (centerRaw <= 1e-5) {
    return vec4<f32>(1.0);
  }
  let aDims = vec2<f32>(textureDimensions(uAo, 0));
  let texel = 1.0 / max(aDims, vec2<f32>(1.0));
  var sum = 0.0;
  var wsum = 0.0;
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let suv = clamp(in.uv + vec2<f32>(f32(dx), f32(dy)) * texel, vec2<f32>(0.0), vec2<f32>(1.0));
      let sdp = clamp(vec2<i32>(suv * vec2<f32>(dDims)), vec2<i32>(0), dDims - vec2<i32>(1));
      let sRaw = textureLoad(uDepth, sdp, 0);
      let dw = exp(-abs(sRaw - centerRaw) * 200.0);
      let sw = select(1.0, 2.0, dx == 0 && dy == 0) * dw;
      sum += textureSampleLevel(uAo, uSmp, suv, 0.0).r * sw;
      wsum += sw;
    }
  }
  let v = mix(1.0, sum / max(wsum, 1e-4), 0.45);
  return vec4<f32>(v, v, v, 1.0);
}
`

/** 将 depth32float 场景深度快照转为可线性采样的 rgba16float 贴图（供 pot_SceneDepth 与 gfx.post 的 depth 输入采样） */
export const DEPTH_TO_FLOAT_WGSL = /* wgsl */ `
@group(0) @binding(0) var uDepth: texture_depth_2d;

struct DepthBlitOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsDepthBlit(@builtin(vertex_index) vid: u32) -> DepthBlitOut {
  let u = f32((vid << 1u) & 2u);
  let v = f32(vid & 2u);
  var out: DepthBlitOut;
  out.pos = vec4<f32>(u * 2.0 - 1.0, 1.0 - v * 2.0, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}

@fragment
fn fsDepthBlit(in: DepthBlitOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(uDepth, 0));
  let p = clamp(vec2<i32>(in.uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
  let d = textureLoad(uDepth, p, 0);
  return vec4<f32>(d, d, d, 1.0);
}
`
