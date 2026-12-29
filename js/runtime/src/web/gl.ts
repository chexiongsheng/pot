/**
 * WebGL2 场景渲染（004 第 20.3 节，web-1 档）。
 * 光照照 PotLit 前向通道：URP BRDF（主光 + 最多 8 盏附加光）+ 平坦或三色环境光 + 发光 + exp2 雾，线性空间计算，输出线性颜色到离屏目标（色调映射等由运行时的 gfx 后处理链完成，post.ts 只负责离屏与最后转 sRGB，混合在线性空间进行）。
 * 材质模式：lit / lit-twosided / lit-cutout / lit-fade / unlit / unlit-fade / additive。
 * 网格：图元（geometry.ts）与 mesh:/skin: 自定义网格（mesh.ts，按 WebMesh.version 重建缓冲）；顶点属性 0 位置、1 法线、2 UV、3 顶点色（线性）、4 切线。
 * 材质贴图照 PotLit 的 PotSample：_MainTex/_BumpMap/_MaskMap 占单元 0/1/2，_Tiling、_UVMode（网格 UV、世界或物体三平面）、_Rest、_BumpScale、_Occlusion（只作用于间接光）。
 */
import { hdrColorToLinear, M4, mirrorCamera, multiply, multiplyAt, obliqueProjection, perspective, rotateVector, rotateVectorInto, srgbToLinear, viewFromCamera, viewPlaneY } from './math'
import { primitiveMesh } from './geometry'
import type { MeshSkinData } from './mesh'
import type { WebTexture } from './texture'
import { WebObject, WebScene } from './scene'
import { SkyConfig, SkyInputs, skySH } from './render'
import { WebPost } from './post'
import { computeShadows, shadowFade, ShadowSetup } from './shadow'
import type { WebRenderBackend } from './backend'
import { boundsVisible, GfxPass, WebGfx, worldBounds } from './gfx'

const MAX_LIGHTS = 8
/** rotateVector 用的复向量（模块级，避免每帧 new） */
const FORWARD_Z: [number, number, number] = [0, 0, 1]
const RIGHT_X: [number, number, number] = [1, 0, 0]
const UP_Y: [number, number, number] = [0, 1, 0]
/** 材质贴图单元：0 _MainTex、1 _BumpMap、2 _MaskMap */
const UNIT_MAIN = 0
const UNIT_BUMP = 1
const UNIT_MASK = 2
/** 环境反射立方体（sky 的实时反射探针） */
const UNIT_ENV = 3
/** 平面反射贴图（_PotPlanarTex） */
const UNIT_PLANAR = 4
/** 主光阴影图集（深度，texelFetch 手动比较） */
const UNIT_SHADOW = 5
/** 骨骼矩阵贴图占用的纹理单元（0 起留给材质贴图） */
const BONE_UNIT = 7

/**
 * 片元着色器公共部分（PotCommon.hlsl）：全局雾（颜色为线性，exp2 雾、高度衰减、太阳散射）、噪声与 sRGB 输出。
 * 放在 precision 声明之后。
 */
const COMMON = `
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uFogHeight;
uniform float uFogBase;
uniform float uFogSun;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
float potHash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float potNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = potHash(i);
  float b = potHash(i + vec2(1.0, 0.0));
  float c = potHash(i + vec2(0.0, 1.0));
  float d = potHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float potFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * potNoise(p);
    p = p * 2.03 + 17.1;
    a *= 0.5;
  }
  return v / 0.9375;
}
vec3 potFogColorFor(vec3 v) {
  float s = pow(clamp(dot(v, uSunDir), 0.0, 1.0), 8.0);
  return uFogColor + uSunColor * (uFogSun * s);
}
float potFogTransmittance(vec3 pos, vec3 cam) {
  if (uFogDensity <= 0.0) return 1.0;
  vec3 d = pos - cam;
  float od = uFogDensity * length(d);
  if (uFogHeight > 0.0) {
    float k = uFogHeight;
    float f = exp(-k * max(cam.y - uFogBase, -20.0));
    float kdy = k * d.y;
    float t = abs(kdy) > 1e-3 ? (1.0 - exp(-kdy)) / kdy : 1.0;
    od *= f * t;
  }
  return exp(-od * od);
}
vec3 potApplyFog(vec3 color, vec3 pos, vec3 cam) {
  float t = potFogTransmittance(pos, cam);
  if (t >= 1.0) return color;
  return mix(potFogColorFor(normalize(pos - cam)), color, t);
}
`

/** 全屏三角形（不需要顶点缓冲） */
const FULLSCREEN_VS = `#version 300 es
out vec2 vNdc;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  vNdc = p;
  gl_Position = vec4(p, 1.0, 1.0);
}`

/** PotSky.shader：方向 = uFwd + ndc.x·uRight + ndc.y·uUp；uRaw 为 1 时输出线性 HDR（拍反射立方体） */
const SKY_FS = `#version 300 es
precision highp float;
${COMMON}
in vec2 vNdc;
uniform vec3 uFwd;
uniform vec3 uRight;
uniform vec3 uUp;
uniform float uTime;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uHorizonAway;
uniform vec3 uGround;
uniform vec3 uSkySun;
uniform float uSunSize;
uniform float uSunGlow;
uniform float uClouds;
uniform vec3 uCloudColor;
uniform float uCloudSpeed;
uniform float uHorizonFog;
uniform float uExposure;
out vec4 outColor;
float cloudFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * potNoise(p);
    p = p * 2.07 + vec2(13.7, 7.3);
    a *= 0.5;
  }
  return v;
}
void main() {
  vec3 d = normalize(uFwd + vNdc.x * uRight + vNdc.y * uUp);
  vec3 s = normalize(uSunDir + vec3(0.0, 1e-4, 0.0));
  float h = d.y;
  vec2 dh = normalize(d.xz + 1e-5);
  vec2 sh = normalize(s.xz + 1e-5);
  float towards = dot(dh, sh) * 0.5 + 0.5;
  vec3 horizon = mix(uHorizonAway, uHorizon, smoothstep(0.2, 1.0, towards));
  float up = clamp(h, 0.0, 1.0);
  vec3 col = mix(horizon, uZenith, pow(up, 0.45));
  col = mix(col, uGround, clamp(-h * 5.0, 0.0, 1.0));
  float mu = dot(d, s);
  float smu = clamp(mu, 0.0, 1.0);
  float glow = 0.18 * pow(smu, 4.0) + 0.45 * pow(smu, 32.0) + 1.2 * pow(smu, 400.0);
  col += uSkySun * glow * uSunGlow * (0.4 + 0.6 * clamp(1.0 - h * 2.0, 0.0, 1.0));
  float disc = smoothstep(cos(uSunSize * 1.25), cos(uSunSize), mu);
  if (uClouds > 0.001 && h > -0.02) {
    vec2 cp = d.xz / (max(h, 0.0) + 0.12) * 0.9 + uTime * uCloudSpeed * vec2(1.0, 0.35);
    float c = cloudFbm(cp);
    float cov = smoothstep(1.0 - uClouds, 1.0 - uClouds + 0.3, c) * smoothstep(-0.02, 0.15, h);
    float thick = smoothstep(1.0 - uClouds, 1.1, c);
    vec3 lit = uCloudColor * (0.7 + 0.3 * up) + uSkySun * 0.12 * pow(smu, 3.0);
    vec3 dark = uCloudColor * 0.55;
    vec3 cc = mix(lit, dark, thick * 0.7);
    cc += uSkySun * 0.35 * pow(smu, 12.0) * (1.0 - thick);
    col = mix(col, cc, cov * 0.92);
    disc *= 1.0 - clamp(cov * 1.5, 0.0, 1.0);
  }
  col += uSkySun * disc * 25.0;
  float fogAmt = exp(-max(h, 0.0) * 9.0) * uHorizonFog;
  col = mix(col, potFogColorFor(d), clamp(fogAmt, 0.0, 1.0) * step(0.0001, uFogDensity));
  col *= uExposure;
  outColor = vec4(col, 1.0);
}`

/** 立方体贴图各面（GL 约定）：前向、s 轴、t 轴 */
const CUBE_FACES: [number[], number[], number[]][] = [
  [[1, 0, 0], [0, 0, -1], [0, -1, 0]],
  [[-1, 0, 0], [0, 0, 1], [0, -1, 0]],
  [[0, 1, 0], [1, 0, 0], [0, 0, 1]],
  [[0, -1, 0], [1, 0, 0], [0, 0, -1]],
  [[0, 0, 1], [1, 0, 0], [0, -1, 0]],
  [[0, 0, -1], [-1, 0, 0], [0, -1, 0]],
]

const VS = `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUV;
layout(location = 3) in vec4 aColor;
layout(location = 4) in vec4 aTangent;
layout(location = 12) in uvec4 aBones;
layout(location = 13) in vec4 aWeights;
uniform mat4 uModel;
uniform mat3 uNormalMat;
uniform mat4 uViewProj;
uniform int uSkinned;
uniform highp sampler2D uBones;
/** 阴影投射：uShadowLight 指向光源；uShadowBias x 深度偏移、y 法线偏移、z 1 = 投射 pass */
uniform vec3 uShadowLight;
uniform vec3 uShadowBias;
out vec3 vWorld;
out vec3 vNormal;
out vec2 vUV;
out vec4 vColor;
out vec4 vTangent;
out vec3 vPosOS;
out vec3 vNormOS;
out vec3 vRestT;
mat4 boneMatrix(uint i) {
  int y = int(i);
  return mat4(texelFetch(uBones, ivec2(0, y), 0), texelFetch(uBones, ivec2(1, y), 0), texelFetch(uBones, ivec2(2, y), 0), texelFetch(uBones, ivec2(3, y), 0));
}
void main() {
  vec4 w;
  if (uSkinned == 1) {
    // 骨骼矩阵 = 骨骼世界矩阵 × bindPose，蒙皮结果直接在世界空间（同 SkinnedMeshRenderer）
    mat4 s = boneMatrix(aBones.x) * aWeights.x + boneMatrix(aBones.y) * aWeights.y + boneMatrix(aBones.z) * aWeights.z + boneMatrix(aBones.w) * aWeights.w;
    w = s * vec4(aPos, 1.0);
    vNormal = mat3(s) * aNormal;
    vTangent = vec4(mat3(s) * aTangent.xyz, aTangent.w);
  } else {
    w = uModel * vec4(aPos, 1.0);
    vNormal = uNormalMat * aNormal;
    vTangent = vec4(mat3(uModel) * aTangent.xyz, aTangent.w);
  }
  vWorld = w.xyz;
  vUV = aUV;
  vColor = aColor;
  // 物体空间位置与法线：蒙皮网格的顶点数据本身就是静止姿态（PotLit 的 restPos、restN）
  vPosOS = aPos;
  vNormOS = aNormal;
  vRestT = aTangent.xyz;
  if (uShadowBias.z > 0.5) {
    // ShadowCaster：URP ApplyShadowBias（偏移为负：背离光源、沿法线向内），近平面之前的投射体压到近平面
    vec3 nn = normalize(vNormal);
    float inv = 1.0 - clamp(dot(uShadowLight, nn), 0.0, 1.0);
    w.xyz += uShadowLight * uShadowBias.x + nn * (inv * uShadowBias.y);
    gl_Position = uViewProj * w;
    gl_Position.z = max(gl_Position.z, -gl_Position.w);
  } else gl_Position = uViewProj * w;
}`

/** ShadowCaster 片元：只做 alpha 裁剪（UV 模式 0 的 _MainTex） */
const SHADOW_FS = `#version 300 es
precision highp float;
in vec2 vUV;
in vec4 vColor;
uniform sampler2D uMainTex;
uniform vec4 uTiling;
uniform vec4 uColor;
uniform float uCutoff;
uniform float uVColor;
void main() {
  if (uCutoff > 0.0) {
    float a = texture(uMainTex, vUV * uTiling.xy + uTiling.zw).a * uColor.a;
    if (uVColor > 0.5) a *= vColor.a;
    if (a < uCutoff) discard;
  }
}`

const FS = `#version 300 es
precision highp float;
${COMMON}
in vec3 vWorld;
in vec3 vNormal;
in vec2 vUV;
in vec4 vColor;
in vec4 vTangent;
in vec3 vPosOS;
in vec3 vNormOS;
in vec3 vRestT;
uniform mat4 uModel;
uniform sampler2D uMainTex;
uniform sampler2D uBumpMap;
uniform sampler2D uMaskMap;
uniform vec4 uTiling;
uniform float uUVMode;
uniform float uHasBump;
uniform float uHasMask;
uniform float uBumpScale;
uniform float uOcclusion;
uniform float uRest;
uniform float uOddNeg;
uniform vec3 uObjScale;
uniform vec4 uColor;
uniform float uVColor;
uniform vec3 uEmission;
uniform float uMetallic;
uniform float uSmooth;
uniform int uLit;
uniform int uFogMode;
uniform float uCutoff;
uniform vec3 uCamPos;
uniform vec3 uMainDir;
uniform vec3 uMainColor;
uniform int uLightCount;
uniform vec4 uLightPos[${MAX_LIGHTS}];
uniform vec3 uLightColor[${MAX_LIGHTS}];
uniform vec4 uLightDir[${MAX_LIGHTS}];
uniform vec2 uLightSpot[${MAX_LIGHTS}];
uniform vec3 uAmbSky;
uniform vec3 uAmbEquator;
uniform vec3 uAmbGround;
uniform int uAmbMode;
uniform vec3 uSH[9];
uniform float uReflection;
uniform int uEnvOn;
uniform samplerCube uEnvMap;
// 天气（PotCommon _PotWetness / _PotPuddles / _PotRain）与材质响应（PotLit _Wet / _Planar）
uniform float uWetness;
uniform float uPuddles;
uniform float uRainFx;
uniform float uTime;
uniform float uWet;
uniform float uPlanar;
// 平面反射（_PotPlanarOn / _PotPlanarHeight / _PotPlanarTex）；uScreen 为当前渲染目标像素尺寸
uniform int uPlanarOn;
uniform float uPlanarHeight;
uniform sampler2D uPlanarTex;
uniform vec2 uScreen;
// 倒影降刷新（移动端，_PotPlanarLag / _PotPlanarVP）：倒影不是本帧画的，按倒影那一帧的镜像 VP 投影采样
uniform int uPlanarLag;
uniform mat4 uPlanarVP;
// 主光级联阴影（与 pot_gfx 的 pot_ShadowMatrix、pot_ShadowSpheres 同约定）
uniform highp sampler2D uShadowMap;
uniform mat4 uShadowMat[4];
uniform vec4 uShadowSph[4];
// x 强度（0 = 无阴影）、y 级联数、z、w 淡出 scale、bias（按距离平方）
uniform vec4 uShadowParams;
uniform int uShadowSoft;
out vec4 outColor;

float potShadowTap(ivec2 p, ivec2 size, float z) {
  p = clamp(p, ivec2(0), size - 1);
  return step(z, texelFetch(uShadowMap, p, 0).r);
}

// 1 = 全亮；软阴影 5×5 双线性 PCF（近似 URP 高质量 7×7 tent），硬阴影 2×2 双线性
float potMainShadow(vec3 wp) {
  if (uShadowParams.x <= 0.0) return 1.0;
  int count = int(uShadowParams.y + 0.5);
  int ci = -1;
  for (int i = 0; i < 4; i++) {
    if (i >= count) break;
    vec3 dv = wp - uShadowSph[i].xyz;
    if (dot(dv, dv) < uShadowSph[i].w * uShadowSph[i].w) { ci = i; break; }
  }
  if (ci < 0) return 1.0;
  vec4 sc = uShadowMat[ci] * vec4(wp, 1.0);
  if (sc.z >= 1.0) return 1.0;
  ivec2 size = textureSize(uShadowMap, 0);
  vec2 tc = sc.xy * vec2(size) - 0.5;
  vec2 f = fract(tc);
  float lit;
  if (uShadowSoft == 1) {
    ivec2 base = ivec2(floor(tc)) - 2;
    float sum = 0.0;
    for (int j = 0; j < 6; j++) {
      float wy = j == 0 ? 1.0 - f.y : (j == 5 ? f.y : 1.0);
      for (int i = 0; i < 6; i++) {
        float wx = i == 0 ? 1.0 - f.x : (i == 5 ? f.x : 1.0);
        sum += wx * wy * potShadowTap(base + ivec2(i, j), size, sc.z);
      }
    }
    lit = sum / 25.0;
  } else {
    ivec2 base = ivec2(floor(tc));
    float a = potShadowTap(base, size, sc.z), b = potShadowTap(base + ivec2(1, 0), size, sc.z);
    float c = potShadowTap(base + ivec2(0, 1), size, sc.z), d = potShadowTap(base + ivec2(1, 1), size, sc.z);
    lit = mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }
  float atten = mix(1.0, lit, uShadowParams.x);
  vec3 cv = wp - uCamPos;
  float fade = clamp(dot(cv, cv) * uShadowParams.z + uShadowParams.w, 0.0, 1.0);
  return mix(atten, 1.0, fade);
}

// PotCommon.hlsl 的雨滴波纹（potHash / potFbm 在 COMMON 中）
vec2 potRipples(vec2 p, float t) {
  vec2 g = vec2(0.0);
  for (int layer = 0; layer < 3; layer++) {
    float fl = float(layer);
    vec2 q = p * (2.2 + fl * 0.9) + fl * vec2(7.7, 3.3);
    vec2 cell = floor(q);
    vec2 c = cell + 0.3 + 0.4 * vec2(potHash(cell), potHash(cell + 3.1));
    float ph = fract(t * (0.8 + 0.15 * fl) + potHash(cell + 11.7));
    vec2 v = q - c;
    float d = length(v) + 1e-4;
    float x = d - ph * 0.42;
    float env = clamp(1.0 - abs(x) / 0.07, 0.0, 1.0);
    float amp = (1.0 - ph) * (1.0 - ph);
    float dh = cos(x * 60.0) * env * env * amp;
    g += dh * v / d;
  }
  return g;
}

vec3 ambientFor(vec3 n) {
  if (uAmbMode == 1) {
    // 天空球谐（render.ts skySH 的系数）
    vec3 c = uSH[0] + uSH[1] * n.y + uSH[2] * n.z + uSH[3] * n.x + uSH[4] * (n.x * n.y) + uSH[5] * (n.y * n.z)
      + uSH[6] * (3.0 * n.z * n.z - 1.0) + uSH[7] * (n.x * n.z) + uSH[8] * (n.x * n.x - n.y * n.y);
    return max(c, vec3(0.0));
  }
  float y = clamp(n.y, -1.0, 1.0);
  return y >= 0.0 ? mix(uAmbEquator, uAmbSky, y) : mix(uAmbEquator, uAmbGround, -y);
}

/** URP GlossyEnvironmentReflection：有反射探针时按粗糙度取 mip（PerceptualRoughnessToMipmapLevel，6 级） */
vec3 envReflection(vec3 r, float perceptualRoughness) {
  if (uEnvOn == 1) return textureLod(uEnvMap, r, perceptualRoughness * (1.7 - 0.7 * perceptualRoughness) * 6.0).rgb;
  return ambientFor(r) * uReflection;
}

vec3 directBRDF(vec3 diffuse, vec3 specular, float r2, float normTerm, vec3 n, vec3 v, vec3 L, vec3 radiance) {
  vec3 h = L + v;
  h *= inversesqrt(max(dot(h, h), 1e-12));
  float NoH = clamp(dot(n, h), 0.0, 1.0);
  float LoH = clamp(dot(L, h), 0.0, 1.0);
  float d = NoH * NoH * (r2 - 1.0) + 1.00001;
  float specTerm = r2 / ((d * d) * max(0.1, LoH * LoH) * normTerm);
  return (diffuse + specular * specTerm) * radiance;
}

vec3 potUnpack(vec4 t) {
  vec3 n = t.xyz * 2.0 - 1.0;
  n.xy *= uBumpScale;
  n.z = sqrt(clamp(1.0 - dot(n.xy, n.xy), 0.0, 1.0));
  return n;
}

// 照 PotLit.shader 的 PotSample：基础色、遮罩、世界空间法线
void potSample(vec3 geomN, out vec4 base, out vec4 mask, out vec3 nWS) {
  mask = vec4(1.0);
  nWS = geomN;
  if (uUVMode < 0.5) {
    vec2 uv = vUV * uTiling.xy + uTiling.zw;
    base = texture(uMainTex, uv);
    if (uHasMask > 0.5) mask = texture(uMaskMap, uv);
    if (uHasBump > 0.5) {
      vec3 tn = potUnpack(texture(uBumpMap, uv));
      vec3 T = normalize(vTangent.xyz - geomN * dot(vTangent.xyz, geomN));
      vec3 B = cross(geomN, T) * (vTangent.w > 0.0 ? 1.0 : -1.0) * uOddNeg;
      nWS = normalize(tn.x * T + tn.y * B + tn.z * geomN);
    }
    return;
  }
  vec3 p;
  vec3 n;
  vec3 s = vec3(1.0);
  if (uUVMode < 1.5) {
    p = vWorld;
    n = geomN;
  } else {
    if (uRest < 0.5) s = uObjScale;
    p = vPosOS * s;
    n = normalize(vNormOS / s);
  }
  vec3 bw = pow(abs(n), vec3(6.0));
  bw /= (bw.x + bw.y + bw.z);
  vec3 sg = vec3(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0, n.z >= 0.0 ? 1.0 : -1.0);
  vec2 uvX = p.zy; uvX.x *= sg.x;
  vec2 uvY = p.xz; uvY.x *= sg.y;
  vec2 uvZ = p.xy; uvZ.x *= -sg.z;
  uvX = uvX * uTiling.xy + uTiling.zw;
  uvY = uvY * uTiling.xy + uTiling.zw;
  uvZ = uvZ * uTiling.xy + uTiling.zw;
  base = texture(uMainTex, uvX) * bw.x + texture(uMainTex, uvY) * bw.y + texture(uMainTex, uvZ) * bw.z;
  if (uHasMask > 0.5) mask = texture(uMaskMap, uvX) * bw.x + texture(uMaskMap, uvY) * bw.y + texture(uMaskMap, uvZ) * bw.z;
  if (uHasBump > 0.5) {
    vec3 tx = potUnpack(texture(uBumpMap, uvX));
    vec3 ty = potUnpack(texture(uBumpMap, uvY));
    vec3 tz = potUnpack(texture(uBumpMap, uvZ));
    tx.x *= sg.x; ty.x *= sg.y; tz.x *= -sg.z;
    tx = vec3(tx.xy + n.zy, abs(tx.z) * n.x);
    ty = vec3(ty.xy + n.xz, abs(ty.z) * n.y);
    tz = vec3(tz.xy + n.xy, abs(tz.z) * n.z);
    vec3 nb = normalize(tx.zyx * bw.x + ty.xzy * bw.y + tz.xyz * bw.z);
    if (uUVMode < 1.5) nWS = nb;
    else if (uRest > 0.5) {
      // 静止标架（rT、rB、n）到蒙皮后的世界标架（T、B、geomN）
      vec3 rT = normalize(vRestT - n * dot(vRestT, n));
      vec3 rB = cross(n, rT);
      vec3 T = normalize(vTangent.xyz - geomN * dot(vTangent.xyz, geomN));
      vec3 B = cross(geomN, T);
      nWS = normalize(dot(nb, rT) * T + dot(nb, rB) * B + dot(nb, n) * geomN);
    } else nWS = normalize(mat3(uModel) * (nb / s));
  }
}

void main() {
  vec4 base;
  vec3 color;
  if (uLit == 1) {
    vec3 geomN = normalize(vNormal);
    if (!gl_FrontFacing) geomN = -geomN;
    vec4 mask;
    vec3 n;
    potSample(geomN, base, mask, n);
    base *= uColor;
    if (uVColor > 0.5) base *= vColor;
    if (uCutoff > 0.0 && base.a < uCutoff) discard;
    float metallic = uMetallic;
    float smoothness = uSmooth;
    float occ = 1.0;
    if (uHasMask > 0.5) {
      metallic *= mask.r;
      occ = mix(1.0, mask.g, uOcclusion);
      smoothness *= mask.a;
    }
    // ---- 天气：湿润、积水、波纹（PotLit.shader） ----
    float wet = clamp(uWetness * uWet, 0.0, 1.0);
    float pm = 0.0;
    if (wet > 0.001) {
      float up = clamp((geomN.y - 0.7) / 0.25, 0.0, 1.0);
      vec2 xz = vWorld.xz;
      float h = uHasMask > 0.5 ? mask.b : 0.5;
      float field = 1.0 - (potFbm(xz * 0.19) * 0.82 + h * 0.18);
      float th = 1.0 - 0.62 * clamp(uPuddles, 0.0, 1.0) * wet;
      float puddle = up * smoothstep(th, th + 0.04, field);
      float soak = up * smoothstep(th - 0.14, th, field) * wet;
      float porous = 1.0 - metallic;
      base.rgb *= mix(1.0, mix(0.92, 0.5, porous), wet);
      smoothness = max(smoothness, mix(smoothness, 0.66, wet));
      smoothness = mix(smoothness, 0.86, soak);
      smoothness = mix(smoothness, 0.965, puddle);
      base.rgb *= mix(1.0, 0.72, puddle);
      occ = mix(occ, 1.0, puddle);
      n = normalize(mix(n, geomN, clamp(puddle + soak * 0.5, 0.0, 1.0)));
      if (uRainFx > 0.01) {
        vec2 g = potRipples(xz, uTime) * uRainFx * (0.18 + 0.82 * puddle) * up;
        n = normalize(n + vec3(-g.x, 0.0, -g.y) * 0.35);
      }
      pm = clamp(puddle + soak * 0.6 + wet * 0.25, 0.0, 1.0);
    }
    if (uPlanarOn == 1 && uPlanar > 0.0) {
      float near = clamp(1.0 - abs(vWorld.y - uPlanarHeight) * 3.0, 0.0, 1.0);
      pm = clamp(max(pm, 0.35) * uPlanar * near * clamp((geomN.y - 0.9) * 10.0, 0.0, 1.0), 0.0, 1.0);
    } else pm = 0.0;
    vec3 v = normalize(uCamPos - vWorld);
    float oneMinusRefl = 0.96 * (1.0 - metallic);
    vec3 diffuse = base.rgb * oneMinusRefl;
    vec3 specular = mix(vec3(0.04), base.rgb, metallic);
    float pr = 1.0 - smoothness;
    float roughness = max(pr * pr, 0.0078125);
    float r2 = max(roughness * roughness, 6.103515625e-5);
    float normTerm = roughness * 4.0 + 2.0;
    float grazing = clamp(smoothness + (1.0 - oneMinusRefl), 0.0, 1.0);
    float NoV = clamp(dot(n, v), 0.0, 1.0);
    float x = 1.0 - NoV;
    float fres = x * x * x * x;
    vec3 refl = envReflection(reflect(-v, n), pr);
    if (pm > 0.001) {
      // 镜像相机画面左右翻转（PotRender.UpdatePlanar 的 LookRotation），故 x 取 1 − x
      vec2 suv = gl_FragCoord.xy / uScreen;
      vec2 puv = vec2(1.0 - suv.x, suv.y);
      if (uPlanarLag == 1) {
        vec4 pc = uPlanarVP * vec4(vWorld, 1.0);
        puv = pc.xy / max(pc.w, 1e-4) * 0.5 + 0.5;
      }
      puv += (n.xz - geomN.xz) * vec2(-0.12, 0.12);
      refl = mix(refl, textureLod(uPlanarTex, puv, pr * 7.0).rgb, pm);
    }
    // 遮罩 AO 只作用于间接光（URP indirectAmbientOcclusion）
    color = (ambientFor(n) * diffuse + refl * (1.0 / (r2 + 1.0)) * mix(specular, vec3(grazing), fres)) * occ;
    color += directBRDF(diffuse, specular, r2, normTerm, n, v, uMainDir, uMainColor * (clamp(dot(n, uMainDir), 0.0, 1.0) * potMainShadow(vWorld)));
    for (int i = 0; i < ${MAX_LIGHTS}; i++) {
      if (i >= uLightCount) break;
      vec4 lp = uLightPos[i];
      vec3 L;
      float atten = 1.0;
      if (lp.w < 0.5) {
        L = uLightDir[i].xyz;
      } else {
        vec3 d = lp.xyz - vWorld;
        float dist2 = max(dot(d, d), 1e-4);
        L = d * inversesqrt(dist2);
        float f = dist2 * uLightDir[i].w;
        float s = clamp(1.0 - f * f, 0.0, 1.0);
        atten = s * s / dist2;
        if (lp.w > 1.5) {
          float sa = clamp(dot(-L, uLightDir[i].xyz) * uLightSpot[i].x + uLightSpot[i].y, 0.0, 1.0);
          atten *= sa * sa;
        }
      }
      color += directBRDF(diffuse, specular, r2, normTerm, n, v, L, uLightColor[i] * (atten * clamp(dot(n, L), 0.0, 1.0)));
    }
    color += uEmission;
  } else {
    base = texture(uMainTex, vUV * uTiling.xy + uTiling.zw) * uColor;
    if (uVColor > 0.5) base *= vColor;
    if (uCutoff > 0.0 && base.a < uCutoff) discard;
    color = base.rgb + uEmission;
  }
  if (uFogMode == 2) color *= potFogTransmittance(vWorld, uCamPos);
  else if (uFogMode == 1) color = potApplyFog(color, vWorld, uCamPos);
  outColor = vec4(color, base.a);
}`

/** COMMON 里的全局量（每个程序都要设） */
const GLOBAL_UNIFORMS = ['uFogColor', 'uFogDensity', 'uFogHeight', 'uFogBase', 'uFogSun', 'uSunDir', 'uSunColor']

interface GpuMesh {
  vao: WebGLVertexArrayObject
  count: number
  buffers: WebGLBuffer[]
  /** 自定义网格的数据版本（WebMesh.version） */
  version: number
  /** 局部包围盒（由顶点位置算出，视锥与阴影剔除用） */
  min: number[]
  max: number[]
}

interface ModeInfo {
  lit: boolean
  blend: 'none' | 'alpha' | 'add'
  cull: 'none' | 'front' | 'back'
  cutoff: number
  fog: number
}

const MODES: Record<string, ModeInfo> = {
  'lit-fade': { lit: true, blend: 'alpha', cull: 'back', cutoff: 0, fog: 1 },
  'lit-cutout': { lit: true, blend: 'none', cull: 'back', cutoff: 0.5, fog: 1 },
  'lit-twosided': { lit: true, blend: 'none', cull: 'none', cutoff: 0, fog: 1 },
  'unlit': { lit: false, blend: 'none', cull: 'back', cutoff: 0, fog: 1 },
  'unlit-fade': { lit: false, blend: 'alpha', cull: 'back', cutoff: 0, fog: 1 },
  'additive': { lit: false, blend: 'add', cull: 'back', cutoff: 0, fog: 2 },
}
const MODE_DEFAULT: ModeInfo = { lit: true, blend: 'none', cull: 'back', cutoff: 0, fog: 1 }

/** 材质模式的固定参数（返回共享的常量对象，不要改） */
function modeInfo(mode: string): ModeInfo {
  return (Object.prototype.hasOwnProperty.call(MODES, mode) ? MODES[mode] : undefined) ?? MODE_DEFAULT
}

function lin3(c: ArrayLike<number>, k = 1, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  out[0] = srgbToLinear(c[0]) * k
  out[1] = srgbToLinear(c[1]) * k
  out[2] = srgbToLinear(c[2]) * k
  return out
}

/** 发光颜色（可大于 1）转线性：PotScene.SetEmission 走 HdrToLinear（大于 1 的部分作亮度倍数，保持线性） */
function linHdr(c: ArrayLike<number>, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  const v = hdrColorToLinear(c[0], c[1], c[2])
  out[0] = v[0]
  out[1] = v[1]
  out[2] = v[2]
  return out
}

/** 模型矩阵左上 3×3 的逆转置，返回行列式（负值表示镜像缩放，需翻转正面绕序） */
function normalMatrix(m: ArrayLike<number>, out: Float32Array): number {
  const a00 = m[0], a01 = m[1], a02 = m[2]
  const a10 = m[4], a11 = m[5], a12 = m[6]
  const a20 = m[8], a21 = m[9], a22 = m[10]
  const b01 = a22 * a11 - a12 * a21
  const b11 = -a22 * a10 + a12 * a20
  const b21 = a21 * a10 - a11 * a20
  const det = a00 * b01 + a01 * b11 + a02 * b21
  const id = Math.abs(det) < 1e-20 ? 0 : 1 / det
  // 逆矩阵的转置（列主序）
  out[0] = b01 * id
  out[3] = (-a22 * a01 + a02 * a21) * id
  out[6] = (a12 * a01 - a02 * a11) * id
  out[1] = b11 * id
  out[4] = (a22 * a00 - a02 * a20) * id
  out[7] = (-a12 * a00 + a02 * a10) * id
  out[2] = b21 * id
  out[5] = (-a21 * a00 + a01 * a20) * id
  out[8] = (a11 * a00 - a01 * a10) * id
  return det
}

/** 空的 GfxPass（drawWorld 每帧逐字段覆盖复用） */
function blankPass(): GfxPass {
  const z = new Float32Array(16)
  return {
    view: z, proj: z, viewProj: z, camPos: [0, 0, 0],
    screenW: 1, screenH: 1, resW: 1, resH: 1, fov: 60, aspect: 1, near: 0.3, far: 1000, exclude: 0,
    reflecting: false, planarTex: null, planarVP: null, planarHeight: 0,
    shadow: null, shadowTex: null, envCube: null, sh: null, globals: null as any, sceneDepth: null,
  }
}

/** 取相机矩阵第 i 列方向，单位化后乘 k，写入 out */
function axisInto(m: ArrayLike<number>, i: number, k: number, out: number[]): number[] {
  const x = m[i], y = m[i + 1], z = m[i + 2]
  const l = Math.sqrt(x * x + y * y + z * z) || 1
  out[0] = (x / l) * k; out[1] = (y / l) * k; out[2] = (z / l) * k
  return out
}

export class WebRenderer implements WebRenderBackend {
  readonly kind = 'webgl2' as const
  readonly gl: WebGL2RenderingContext
  private lastDraws = 0
  private program: WebGLProgram
  private loc: Record<string, WebGLUniformLocation | null> = {}
  private prims = new Map<string, GpuMesh | null>()
  private custom = new Map<string, GpuMesh>()
  private view: M4 = new Float32Array(16)
  private proj: M4 = new Float32Array(16)
  private viewProj: M4 = new Float32Array(16)
  private nmat = new Float32Array(9)
  private boneTex: WebGLTexture
  private boneRows = 1
  private boneData = new Float32Array(16)
  private tmp: M4 = new Float32Array(16)
  /** 贴图缓存：按 WebTexture 对象身份失效（id 不复用，destroy 或 clear 后对象不再存在） */
  private texs = new Map<number, { src: WebTexture; tex: WebGLTexture }>()
  private white: WebGLTexture
  private flatBump: WebGLTexture
  private bound: (WebGLTexture | null)[] = [null, null, null]
  private anisoExt: any
  private maxAniso = 1
  private skyProgram: WebGLProgram
  private sLoc: Record<string, WebGLUniformLocation | null> = {}
  private emptyVao: WebGLVertexArrayObject
  /** EXT_color_buffer_float：可渲染到 RGBA16F（反射立方体保留 HDR） */
  private colorFloat: boolean
  /** 离屏目标与后处理链（场景先画线性颜色到离屏，post 未启用时只转 sRGB） */
  private post: WebPost
  private envCube: WebGLTexture | null = null
  private envCubeSize = 0
  private envFbo: WebGLFramebuffer | null = null
  private envSeen = -1
  /** 平面反射（PotRender planarRT）：HDR、带 mipmap、深度 24，尺寸为画布 × scale（不小于 64） */
  private planarTex: WebGLTexture | null = null
  private planarDepth: WebGLRenderbuffer | null = null
  private planarFbo: WebGLFramebuffer | null = null
  private planarW = 0
  private planarH = 0
  /** 倒影贴图是否生成 mipmap（移动端关闭，见 render 里的说明） */
  private planarMips = false
  /** 主光阴影：ShadowCaster 程序（同 VS + 只做 alpha 裁剪的片元）、深度图集与本帧级联 */
  private shadowProgram: WebGLProgram
  private shadowLoc: Record<string, WebGLUniformLocation | null> = {}
  private shadowTex: WebGLTexture | null = null
  private shadowFbo: WebGLFramebuffer | null = null
  private shadowW = 0
  private shadowH = 0
  private shadow: ShadowSetup | null = null
  private shadowSoft = false
  /** 天空球谐（27 个数）；null 表示环境光不取天空 */
  private sh: Float32Array | null = null
  /** 本帧的全局量（PotCommon.hlsl 的 _PotFog*、_PotSun*，以及 _Time.y） */
  private frame = {
    fogColor: [0, 0, 0] as [number, number, number],
    fogDensity: 0, fogHeight: 0, fogBase: 0, fogSun: 0,
    sunDir: [0, 1, 0] as [number, number, number],
    sunColor: [0, 0, 0] as [number, number, number],
    time: 0,
  }
  private static readonly IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  private static readonly IDENTITY3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
  private static readonly TILING = [1, 1, 0, 0]
  /** 最近一帧的视投影矩阵与视口尺寸（worldToScreen / 拾取用） */
  lastViewProj: M4 = new Float32Array(16)
  lastWidth = 1
  lastHeight = 1
  /** 运行时着色器（engine.gfx*，宿主经 WebHostOptions.gfx 接入） */
  readonly gfx: WebGfx
  private black: WebGLTexture
  /** 正在画平面反射（gfx 的 pot_Planar 与 pot_PlanarMap 据此关闭） */
  private reflecting = false
  /** 本帧主相机的场景深度拷贝（gfx.post 的 depth 输入；没有拷贝时为 null） */
  private depthTex: WebGLTexture | null = null
  /** 倒影相机的视投影（斜裁剪后），pot_PlanarVP */
  private planarVP: M4 = new Float32Array(16)
  /** 倒影降刷新：帧计数与上次见到的 reflection 配置版本（重新配置后下一帧必须画） */
  private planarFrame = 0
  private planarSeen = -1
  /** 当前 pass 的相机像素尺寸（pot_ScreenSize） */
  private screenW = 1
  private screenH = 1
  /** 本帧可渲染物体（render 开头取一次，阴影、倒影与主相机共用）与世界包围盒；objCull[i] 为 0 表示不剔除（蒙皮、gfx 不剔除、没网格） */
  private objs: WebObject[] = []
  private objMin: number[][] = []
  private objMax: number[][] = []
  private objCull = new Uint8Array(64)
  /** 本帧灯光列表（复用，避免每帧 new 数组） */
  private lightList: WebObject[] = []
  private casterIdx: number[] = []
  private padMin = [0, 0, 0]
  private padMax = [0, 0, 0]
  /** 灯光上传缓冲（复用，避免每帧 new Float32Array；见 uploadEnvironment） */
  private lightPos = new Float32Array(MAX_LIGHTS * 4)
  private lightCol = new Float32Array(MAX_LIGHTS * 3)
  private lightDir = new Float32Array(MAX_LIGHTS * 4)
  private lightSpot = new Float32Array(MAX_LIGHTS * 2)
  /** drawWorld 复用的 pass 与临时向量（006 第 6.15 节：逐帧零分配） */
  private passMain: GfxPass = blankPass()
  private passRefl: GfxPass = blankPass()
  private skyFwd = [0, 0, 0]
  private skyRight = [0, 0, 0]
  private skyUp = [0, 0, 0]
  private fadeDist = NaN
  private fadeS = 0
  private fadeB = 0
  /** 每帧的不透明/透明队列（复用；透明项按下标排序，避免每帧 new 对象） */
  private queueOpaque: WebObject[] = []
  private queueTrans: WebObject[] = []
  private queueDist: number[] = []
  private queueOrder: number[] = []
  /** 逐物体上传用的临时颜色（复用） */
  private tmpC: [number, number, number] = [0, 0, 0]
  private tmpE: [number, number, number] = [0, 0, 0]
  private tmpCam: [number, number, number] = [0, 0, 0]
  /** 阴影级联的基向量（每帧复用，避免 rotateVector 新建数组） */
  private shFwd: [number, number, number] = [0, 0, 1]
  private shRight: [number, number, number] = [1, 0, 0]
  private shUp: [number, number, number] = [0, 1, 0]
  /** 剔除面与正面绕序的状态缓存（-1 未知；gfx 绘制等外部改动后重置） */
  private curCull = -1
  private curFront = -1
  private curSkinned = -1
  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl
    this.program = this.link(VS, FS)
    const names = [
      'uModel', 'uNormalMat', 'uViewProj', 'uColor', 'uEmission', 'uMetallic', 'uSmooth', 'uLit', 'uFogMode', 'uCutoff', 'uCamPos',
      'uMainDir', 'uMainColor', 'uLightCount', 'uLightPos', 'uLightColor', 'uLightDir', 'uLightSpot',
      'uAmbSky', 'uAmbEquator', 'uAmbGround', 'uReflection', 'uFogColor', 'uFogDensity', 'uVColor', 'uSkinned', 'uBones',
      'uMainTex', 'uBumpMap', 'uMaskMap', 'uTiling', 'uUVMode', 'uHasBump', 'uHasMask', 'uBumpScale', 'uOcclusion', 'uRest',
      'uOddNeg', 'uObjScale',
      'uFogHeight', 'uFogBase', 'uFogSun', 'uSunDir', 'uSunColor', 'uAmbMode', 'uSH', 'uEnvOn', 'uEnvMap',
      'uWetness', 'uPuddles', 'uRainFx', 'uTime', 'uWet', 'uPlanar', 'uPlanarOn', 'uPlanarHeight', 'uPlanarTex', 'uScreen', 'uPlanarLag', 'uPlanarVP',
      'uShadowLight', 'uShadowBias', 'uShadowMap', 'uShadowMat', 'uShadowSph', 'uShadowParams', 'uShadowSoft',
    ]
    for (const n of names) this.loc[n] = gl.getUniformLocation(this.program, n)
    this.shadowProgram = this.link(VS, SHADOW_FS)
    for (const n of names) this.shadowLoc[n] = gl.getUniformLocation(this.shadowProgram, n)
    gl.useProgram(this.shadowProgram)
    gl.uniform1i(this.shadowLoc.uBones, BONE_UNIT)
    gl.uniform1i(this.shadowLoc.uMainTex, UNIT_MAIN)
    // 未启用的顶点属性取常量：没 UV 为 0，没顶点色为白，没切线为 +X，没蒙皮为骨骼 0 权重 1
    gl.vertexAttrib2f(2, 0, 0)
    gl.vertexAttrib4f(3, 1, 1, 1, 1)
    gl.vertexAttrib4f(4, 1, 0, 0, 1)
    gl.vertexAttribI4ui(12, 0, 0, 0, 0)
    gl.vertexAttrib4f(13, 1, 0, 0, 0)
    gl.useProgram(this.program)
    gl.uniform1i(this.loc.uBones, BONE_UNIT)
    this.boneTex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0 + BONE_UNIT)
    gl.bindTexture(gl.TEXTURE_2D, this.boneTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 4, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(16))
    gl.activeTexture(gl.TEXTURE0)
    gl.uniform1i(this.loc.uMainTex, UNIT_MAIN)
    gl.uniform1i(this.loc.uBumpMap, UNIT_BUMP)
    gl.uniform1i(this.loc.uMaskMap, UNIT_MASK)
    gl.uniform1i(this.loc.uEnvMap, UNIT_ENV)
    gl.uniform1i(this.loc.uPlanarTex, UNIT_PLANAR)
    gl.uniform1i(this.loc.uShadowMap, UNIT_SHADOW)
    this.white = this.solid(255, 255, 255, 255)
    this.black = this.solid(0, 0, 0, 255)
    this.gfx = new WebGfx(gl, {
      texture: (scene, id) => {
        const t = scene.textures.get(id)
        return t ? this.gpuTexture(t) : null
      },
      white: this.white,
      black: this.black,
    })
    this.flatBump = this.solid(128, 128, 255, 255)
    this.anisoExt = gl.getExtension('EXT_texture_filter_anisotropic')
    if (this.anisoExt) this.maxAniso = gl.getParameter(this.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1

    // ---- 天空 ----
    this.skyProgram = this.link(FULLSCREEN_VS, SKY_FS)
    for (const n of ['uFwd', 'uRight', 'uUp', 'uTime', 'uZenith', 'uHorizon', 'uHorizonAway', 'uGround', 'uSkySun', 'uSunSize', 'uSunGlow',
      'uClouds', 'uCloudColor', 'uCloudSpeed', 'uHorizonFog', 'uExposure', ...GLOBAL_UNIFORMS]) this.sLoc[n] = gl.getUniformLocation(this.skyProgram, n)
    this.emptyVao = gl.createVertexArray()!
    this.colorFloat = !!gl.getExtension('EXT_color_buffer_float')
    this.post = new WebPost(gl, this.colorFloat)
    gl.useProgram(this.program)
  }

  /** 1×1 纯色贴图（缺省 _MainTex 为白，缺省 _BumpMap 为平坦法线） */
  private solid(r: number, g: number, b: number, a: number): WebGLTexture {
    const gl = this.gl
    const t = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([r, g, b, a]))
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.bindTexture(gl.TEXTURE_2D, null)
    return t
  }

  /** WebTexture → GPU 贴图（首次使用时上传）；颜色贴图用 SRGB8_ALPHA8，采样即得线性值 */
  private gpuTexture(t: WebTexture): WebGLTexture {
    if (t.gpu) return t.gpu as WebGLTexture
    const hit = this.texs.get(t.id)
    if (hit && hit.src === t) return hit.tex
    const gl = this.gl
    if (hit) gl.deleteTexture(hit.tex)
    const tex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0 + UNIT_MAIN)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    this.bound[UNIT_MAIN] = tex
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(gl.TEXTURE_2D, 0, t.linear ? gl.RGBA8 : gl.SRGB8_ALPHA8, t.width, t.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, t.data)
    if (t.mipmaps) gl.generateMipmap(gl.TEXTURE_2D)
    const wrap = t.wrap === 1 ? gl.CLAMP_TO_EDGE : gl.REPEAT
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap)
    const mag = t.filter === 0 ? gl.NEAREST : gl.LINEAR
    const min = !t.mipmaps ? mag : t.filter === 0 ? gl.NEAREST_MIPMAP_NEAREST : t.filter === 1 ? gl.LINEAR_MIPMAP_NEAREST : gl.LINEAR_MIPMAP_LINEAR
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mag)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min)
    if (this.anisoExt && t.aniso > 1 && t.filter > 0) {
      gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(t.aniso, this.maxAniso))
    }
    this.texs.set(t.id, { src: t, tex })
    return tex
  }

  /** 释放已销毁贴图的 GPU 资源 */
  private sweepTextures(scene: WebScene): void {
    for (const [id, e] of this.texs) {
      if (scene.textures.get(id) !== e.src) {
        this.gl.deleteTexture(e.tex)
        this.texs.delete(id)
        for (let u = 0; u < this.bound.length; u++) if (this.bound[u] === e.tex) this.bound[u] = null
      }
    }
  }

  private bindUnit(unit: number, tex: WebGLTexture): void {
    if (this.bound[unit] === tex) return
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    this.bound[unit] = tex
  }

  /** 对象的材质贴图槽（o.ext.textures）→ 绑定到单元；不存在的贴图回到缺省 */
  private bindMaterialTextures(scene: WebScene, o: WebObject): void {
    const slots: Record<string, number> | undefined = o.ext.textures
    const pick = (slot: string, fallback: WebGLTexture) => {
      const t = slots && slots[slot] ? scene.textures.get(slots[slot]) : undefined
      return t ? this.gpuTexture(t) : fallback
    }
    const main = pick('map', this.white)
    const bump = pick('normal', this.flatBump)
    const mask = pick('mask', this.white)
    this.bindUnit(UNIT_MAIN, main)
    this.bindUnit(UNIT_BUMP, bump)
    this.bindUnit(UNIT_MASK, mask)
  }

  /** 蒙皮对象：把骨骼矩阵（骨骼世界矩阵 × bindPose）写进骨骼贴图；不是蒙皮或还没绑骨骼返回 false */
  private uploadBones(scene: WebScene, o: WebObject): boolean {
    const bones: number[] | undefined = o.ext.bones
    if (!bones || !o.shape.startsWith('skin:')) return false
    const skin = scene.meshes.get(o.shape.slice(5))?.skin
    if (!skin) return false
    const n = skin.bindPoses.length / 16
    if (this.boneData.length < n * 16) this.boneData = new Float32Array(n * 16)
    const bd = this.boneData
    for (let i = 0; i < n; i++) {
      const b = scene.get(bones[i])
      if (b) multiplyAt(scene.worldMatrix(b), skin.bindPoses, i * 16, this.tmp)
      else this.tmp.set(skin.bindPoses.subarray(i * 16, i * 16 + 16))
      bd.set(this.tmp, i * 16)
    }
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE0 + BONE_UNIT)
    gl.bindTexture(gl.TEXTURE_2D, this.boneTex)
    if (this.boneRows !== n) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 4, n, 0, gl.RGBA, gl.FLOAT, bd, 0)
      this.boneRows = n
    } else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, n, gl.RGBA, gl.FLOAT, bd, 0)
    gl.activeTexture(gl.TEXTURE0)
    return true
  }

  private link(vs: string, fs: string): WebGLProgram {
    const gl = this.gl
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('pot web: 着色器编译失败\n' + gl.getShaderInfoLog(s))
      return s
    }
    const p = gl.createProgram()!
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs))
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs))
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('pot web: 着色器链接失败\n' + gl.getProgramInfoLog(p))
    return p
  }

  private mesh(scene: WebScene, shape: string): GpuMesh | null {
    if (shape.startsWith('mesh:') || shape.startsWith('skin:')) {
      const name = shape.slice(5)
      const data = scene.meshes.get(name)
      let g = this.custom.get(name)
      if (g && (!data || g.version !== data.version)) {
        this.free(g)
        this.custom.delete(name)
        g = undefined
      }
      if (!data || data.vertexCount === 0 || data.indices.length === 0) return null
      if (!g) {
        g = this.upload(data.positions, data.normals, data.uvs, data.colors, data.tangents, data.indices, data.skin)
        g.version = data.version
        this.custom.set(name, g)
      }
      return g
    }
    if (this.prims.has(shape)) return this.prims.get(shape)!
    const data = primitiveMesh(shape)
    const m = data ? this.upload(data.positions, data.normals, data.uvs, null, null, data.indices) : null
    this.prims.set(shape, m)
    return m
  }

  private upload(positions: Float32Array, normals: Float32Array, uvs: Float32Array | null, colors: Float32Array | null,
    tangents: Float32Array | null, indices: Uint32Array, skin: MeshSkinData | null = null): GpuMesh {
    const gl = this.gl
    const vao = gl.createVertexArray()!
    const buffers: WebGLBuffer[] = []
    gl.bindVertexArray(vao)
    const attrib = (loc: number, arr: Float32Array | Uint32Array, size: number) => {
      const buf = gl.createBuffer()!
      buffers.push(buf)
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW)
      gl.enableVertexAttribArray(loc)
      if (arr instanceof Uint32Array) gl.vertexAttribIPointer(loc, size, gl.UNSIGNED_INT, 0, 0)
      else gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0)
    }
    attrib(0, positions, 3)
    attrib(1, normals, 3)
    if (uvs) attrib(2, uvs, 2)
    if (colors) attrib(3, colors, 4)
    if (tangents) attrib(4, tangents, 4)
    if (skin) {
      attrib(12, skin.bones, 4)
      attrib(13, skin.weights, 4)
    }
    const ib = gl.createBuffer()!
    buffers.push(ib)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
    gl.bindVertexArray(null)
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i + 2 < positions.length; i += 3)
      for (let k = 0; k < 3; k++) {
        const v = positions[i + k]
        if (v < min[k]) min[k] = v
        if (v > max[k]) max[k] = v
      }
    if (!(min[0] <= max[0])) {
      min.fill(0)
      max.fill(0)
    }
    return { vao, count: indices.length, buffers, version: 0, min, max }
  }

  private free(m: GpuMesh): void {
    const gl = this.gl
    gl.deleteVertexArray(m.vao)
    for (const b of m.buffers) gl.deleteBuffer(b)
  }

  /** 画一帧到画布（默认帧缓冲）；width、height 为绘图缓冲像素尺寸，time 为秒（_Time.y） */
  render(scene: WebScene, width: number, height: number, time = 0): void {
    const env = scene.env
    width = Math.max(1, width | 0)
    height = Math.max(1, height | 0)
    this.lastDraws = 0
    this.updateFrame(scene, time)
    this.gfx.beginFrame(time)
    this.captureEnvironment(scene)
    this.prepareObjects(scene)
    const camWorld = scene.worldMatrix(scene.camera)
    const aspect = width / height
    this.renderShadows(scene, camWorld, aspect)

    // 平面反射：镜像相机先画到 planarRT（不做后处理、不画平面反射本身，剔除 exclude 层）
    const rc = scene.render
    const planar = rc.planar
    const pscale = rc.planarScale
    if (planar.enabled && pscale > 0) {
      const pw = Math.max(64, Math.trunc(width * pscale))
      const ph = Math.max(64, Math.trunc(height * pscale))
      // 移动端降刷新（006 第 6.8 节）：每 N 帧画一次，其余帧沿用上一张倒影；新贴图或重新配置后必须画
      const every = rc.planarEvery
      const fresh = !this.planarTex || this.planarW !== pw || this.planarH !== ph || this.planarSeen !== rc.planarVersion
      if (fresh) this.planarFrame = 0
      this.planarSeen = rc.planarVersion
      if (every > 1 && this.planarFrame++ % every !== 0) rc.planarSkipped++
      else {
        rc.planarRendered++
        const gl = this.gl
        this.ensurePlanar(pw, ph, true)
        const mw = mirrorCamera(camWorld, planar.height)
        viewFromCamera(mw, this.view)
        perspective(env.fov, aspect, env.near, env.far, this.proj)
        obliqueProjection(this.proj, viewPlaneY(this.view, planar.height + 0.02), this.proj)
        multiply(this.proj, this.view, this.viewProj)
        this.planarVP.set(this.viewProj)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.planarFbo)
        gl.viewport(0, 0, pw, ph)
        this.reflecting = true
        this.screenW = pw
        this.screenH = ph
        this.drawWorld(scene, mw, aspect, planar.exclude, false, pw, ph, rc.planarShadows)
        this.reflecting = false
        // 与 App 的 planarRT（useMipMap + autoGenerateMips）一致：每次画完倒影都生成 mipmap，粗糙表面按 mip 取
        if (this.planarMips) {
          gl.activeTexture(gl.TEXTURE0 + UNIT_PLANAR)
          gl.bindTexture(gl.TEXTURE_2D, this.planarTex)
          gl.generateMipmap(gl.TEXTURE_2D)
        }
        gl.activeTexture(gl.TEXTURE0)
      }
    } else if (this.planarTex) this.freePlanar()

    const [w, h] = this.post.begin(width, height, rc.effectiveQuality())
    viewFromCamera(camWorld, this.view)
    perspective(env.fov, aspect, env.near, env.far, this.proj)
    multiply(this.proj, this.view, this.viewProj)
    this.lastViewProj.set(this.viewProj)
    this.lastWidth = width
    this.lastHeight = height
    this.screenW = width
    this.screenH = height
    this.depthTex = null
    this.drawWorld(scene, camWorld, aspect, 0, !!this.planarTex, w, h, true)
    // 后处理全部是 gfx 链（内置后处理由运行时发送，游戏链与它拼在一起，004 第 21.6 节）：链读写解析后的场景目标，之后转 sRGB 拷到画布
    if (this.gfx.postStage() >= 0) this.post.end(width, height, (t) => this.gfx.runPost(t, (dst) => this.post.copyTo(t, dst), this.depthTex))
    else this.post.end(width, height)
    // 后处理占用了单元 0、1、2
    this.bound = [null, null, null]
  }

  /**
   * 本帧可渲染物体与世界包围盒（阴影各级联、倒影与主相机共用，只取一次）。
   * 不剔除：蒙皮（骨骼会把顶点移出静止姿态包围盒）、gfx 标了 F_NO_FRUSTUM_CULL、没有网格；有 gfx 绑定且不投影的物体 gl.ts 不画，不算包围盒
   */
  private prepareObjects(scene: WebScene): void {
    const objs = scene.renderables(this.objs)
    if (this.objCull.length < objs.length) this.objCull = new Uint8Array(objs.length * 2)
    for (let i = 0; i < objs.length; i++) {
      const o = objs[i]
      let cull = 0
      const g = this.gfx.bound(o.id)
      if (!o.shape.startsWith('skin:') && !(g && (!this.gfx.casts(o.id) || this.gfx.noCull(o.id)))) {
        const m = this.mesh(scene, o.shape)
        if (m) {
          const mn = (this.objMin[i] ??= [0, 0, 0]), mx = (this.objMax[i] ??= [0, 0, 0])
          worldBounds(scene.worldMatrix(o), m.min, m.max, mn, mx)
          cull = 1
        }
      }
      this.objCull[i] = cull
    }
  }

  /** 剔除面与正面绕序（det < 0 为镜像缩放，翻转绕序），与上次相同则跳过 */
  private setCull(cull: string, det: number): void {
    const gl = this.gl
    const c = cull === 'none' ? 0 : cull === 'front' ? 1 : 2
    if (c !== this.curCull) {
      if (c === 0) gl.disable(gl.CULL_FACE)
      else {
        if (this.curCull <= 0) gl.enable(gl.CULL_FACE)
        gl.cullFace(c === 1 ? gl.FRONT : gl.BACK)
      }
      this.curCull = c
    }
    const f = det < 0 ? 1 : 0
    if (f !== this.curFront) {
      gl.frontFace(f ? gl.CCW : gl.CW)
      this.curFront = f
    }
  }

  /**
   * 用 this.viewProj 把天空、不透明与透明画到当前帧缓冲（视口已设好）。
   * exclude 为剔除的层掩码（ext.layer）；planarOn 决定是否采样平面反射；w、h 为目标像素尺寸。
   */
  private drawWorld(scene: WebScene, camWorld: ArrayLike<number>, aspect: number, exclude: number, planarOn: boolean, w: number, h: number, shadowsOn: boolean): void {
    const gl = this.gl
    const env = scene.env
    const bg = lin3(env.background, 1, this.tmpC)
    gl.clearColor(bg[0], bg[1], bg[2], 1)
    gl.depthMask(true)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    // 反射 pass 与主 pass 各用一套复用缓冲（gfx.lastPass 会持有主 pass，不能被反射 pass 覆盖）
    const slot = this.reflecting ? this.passRefl : this.passMain
    const camPos = slot.camPos as number[]
    camPos[0] = camWorld[12]; camPos[1] = camWorld[13]; camPos[2] = camWorld[14]

    const sky = scene.render.sky
    if (sky) {
      // 天空盒：方向 = 前 + ndc.x·右·tan(fov/2)·aspect + ndc.y·上·tan(fov/2)
      const ty = Math.tan((env.fov * Math.PI) / 360)
      const tx = ty * aspect
      this.drawSky(sky, axisInto(camWorld, 8, 1, this.skyFwd), axisInto(camWorld, 0, tx, this.skyRight), axisInto(camWorld, 4, ty, this.skyUp))
    }

    gl.useProgram(this.program)
    if (this.texs.size) this.sweepTextures(scene)
    const L = this.loc
    gl.uniformMatrix4fv(L.uViewProj, false, this.viewProj)
    gl.uniform3f(L.uCamPos, camPos[0], camPos[1], camPos[2])
    this.uploadEnvironment(scene)
    gl.uniform1i(L.uPlanarOn, planarOn ? 1 : 0)
    const lag = planarOn && scene.render.planarEvery > 1
    gl.uniform1i(L.uPlanarLag, lag ? 1 : 0)
    if (lag) gl.uniformMatrix4fv(L.uPlanarVP, false, this.planarVP)
    gl.uniform2f(L.uScreen, w, h)
    // 画 planarRT 时单元 4 不能绑着它（反馈环）
    gl.activeTexture(gl.TEXTURE0 + UNIT_PLANAR)
    gl.bindTexture(gl.TEXTURE_2D, planarOn ? this.planarTex : null)
    const sh = shadowsOn ? this.shadow : null
    gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW)
    gl.bindTexture(gl.TEXTURE_2D, sh ? this.shadowTex : null)
    gl.activeTexture(gl.TEXTURE0)
    if (sh) {
      if (sh.distance !== this.fadeDist) {
        const f = shadowFade(sh.distance)
        this.fadeDist = sh.distance
        this.fadeS = f[0]
        this.fadeB = f[1]
      }
      gl.uniform4f(L.uShadowParams, 1, sh.count, this.fadeS, this.fadeB)
      gl.uniformMatrix4fv(L.uShadowMat, false, sh.matrices)
      gl.uniform4fv(L.uShadowSph, sh.spheres)
      gl.uniform1i(L.uShadowSoft, this.shadowSoft ? 1 : 0)
    } else gl.uniform4f(L.uShadowParams, 0, 0, 0, 0)

    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)

    const opaque = this.queueOpaque
    const list = this.queueTrans
    const dist = this.queueDist
    opaque.length = 0
    list.length = 0
    dist.length = 0
    const objs = this.objs
    for (let i = 0; i < objs.length; i++) {
      const o = objs[i]
      if (this.gfx.bound(o.id)) continue
      if (exclude && (exclude & (1 << ((o.ext.layer as number | undefined) ?? 0))) !== 0) continue
      if (this.objCull[i] && !boundsVisible(this.viewProj, this.objMin[i], this.objMax[i])) continue
      const mi = modeInfo(o.mat.mode)
      if (mi.blend === 'none') opaque.push(o)
      else {
        const wm = scene.worldMatrix(o)
        const dx = wm[12] - camPos[0], dy = wm[13] - camPos[1], dz = wm[14] - camPos[2]
        dist.push(dx * dx + dy * dy + dz * dz)
        list.push(o)
      }
    }
    // 远到近：按距离索引排序后再按顺序取物体（索引数组可复用，不建临时对象）
    const order = this.queueOrder
    order.length = list.length
    for (let i = 0; i < order.length; i++) order[i] = i
    order.sort((a, b) => dist[b] - dist[a])

    gl.disable(gl.BLEND)
    gl.depthMask(true)
    this.curCull = this.curFront = -1
    for (const o of opaque) this.draw(scene, o)
    // gfx 不透明队列（PotGfx：普通不透明之后）
    // 复用 pass 对象（每帧逐字段覆盖，不新建）
    const pass = slot
    pass.view = this.view; pass.proj = this.proj; pass.viewProj = this.viewProj
    pass.screenW = this.screenW; pass.screenH = this.screenH; pass.resW = w; pass.resH = h
    pass.fov = env.fov; pass.aspect = aspect; pass.near = env.near; pass.far = env.far; pass.exclude = exclude
    pass.reflecting = this.reflecting; pass.planarTex = this.planarTex; pass.planarVP = this.planarVP; pass.planarHeight = scene.render.planar.height
    pass.shadow = sh; pass.shadowTex = this.shadowTex; pass.envCube = this.envCube; pass.sh = this.sh; pass.globals = this.frame; pass.sceneDepth = null
    if (!this.reflecting) this.gfx.framePass(pass)
    if (!this.reflecting && this.gfx.wantsDepth()) {
      // 场景深度拷贝（URP 的 _CameraDepthTexture）：普通不透明与带 sceneDepth 的 gfx 不透明之后拷贝，
      // 透明队列里带 sceneDepth 的网格再补画进拷贝（深度预渲染）；不带 sceneDepth 的 gfx 不透明在拷贝之后画
      this.gfx.draw(scene, 0, pass, true)
      const d = this.post.copyDepth()
      if (d) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, d.fbo)
        gl.viewport(0, 0, w, h)
        this.gfx.drawDepth(scene, pass)
        this.post.bindScene()
        pass.sceneDepth = d.tex
        this.depthTex = d.tex
      }
      this.gfx.draw(scene, 0, pass, false)
      gl.useProgram(this.program)
    } else if (this.gfx.draw(scene, 0, pass)) gl.useProgram(this.program)
    gl.enable(gl.BLEND)
    gl.depthMask(false)
    this.curCull = this.curFront = -1
    for (let i = 0; i < order.length; i++) this.draw(scene, list[order[i]])
    // gfx 透明队列（普通透明之后；运行时的雨丝 pot:rain 与粒子 pot:particles:* 也在这里，004 第 21.4、21.5 节）
    if (this.gfx.draw(scene, 1, pass)) {
      gl.useProgram(this.program)
      gl.enable(gl.BLEND)
      gl.depthMask(false)
    }
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  /** 建或重建平面反射目标（尺寸变化时） */
  private ensurePlanar(w: number, h: number, mips = false): void {
    if (this.planarTex && this.planarW === w && this.planarH === h && this.planarMips === mips) return
    this.freePlanar()
    const gl = this.gl
    this.planarW = w
    this.planarH = h
    this.planarMips = mips
    this.planarTex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0 + UNIT_PLANAR)
    gl.bindTexture(gl.TEXTURE_2D, this.planarTex)
    const levels = mips ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1
    gl.texStorage2D(gl.TEXTURE_2D, levels, this.colorFloat ? gl.RGBA16F : gl.RGBA8, w, h)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.activeTexture(gl.TEXTURE0)
    this.planarDepth = gl.createRenderbuffer()!
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.planarDepth)
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h)
    this.planarFbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.planarFbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.planarTex, 0)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.planarDepth)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  private freePlanar(): void {
    const gl = this.gl
    if (this.planarTex) gl.deleteTexture(this.planarTex)
    if (this.planarDepth) gl.deleteRenderbuffer(this.planarDepth)
    if (this.planarFbo) gl.deleteFramebuffer(this.planarFbo)
    this.planarTex = null
    this.planarDepth = null
    this.planarFbo = null
    this.planarW = 0
    this.planarH = 0
    this.planarMips = false
  }

  /**
   * 主光阴影（MainLightShadowCasterPass）：主光是平行光且 shadows > 0、阴影距离 > 0 时，
   * 按级联把 castShadows 的物体画进深度图集；结果留在 this.shadow 给本帧各 pass 采样。
   */
  private renderShadows(scene: WebScene, camWorld: ArrayLike<number>, aspect: number): void {
    this.shadow = null
    const gl = this.gl
    // 上一帧的阴影图可能还绑在单元 5 上，画之前解绑（反馈环）
    gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.activeTexture(gl.TEXTURE0)
    const q = scene.render.effectiveQuality()
    const main = scene.mainLight()
    const l = main?.light
    if (!main || !l || l.type !== 'directional' || l.shadows <= 0 || q.shadowDistance <= 0) {
      if (this.shadowTex) this.freeShadow()
      return
    }
    const rot = scene.worldRotation(main)
    const fwd = rotateVectorInto(rot, FORWARD_Z, this.shFwd)
    const env = scene.env
    const setup = computeShadows({
      camWorld, fov: env.fov, aspect, near: env.near, far: env.far,
      right: rotateVectorInto(rot, RIGHT_X, this.shRight), up: rotateVectorInto(rot, UP_Y, this.shUp), forward: fwd,
      shadowDistance: q.shadowDistance, cascades: q.cascades, resolution: q.shadowResolution, soft: l.shadows >= 2,
    })
    if (!setup) return
    this.ensureShadow(setup.atlasWidth, setup.atlasHeight)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
    gl.viewport(0, 0, setup.atlasWidth, setup.atlasHeight)
    gl.depthMask(true)
    gl.clearDepth(1)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.disable(gl.BLEND)
    gl.useProgram(this.shadowProgram)
    if (this.texs.size) this.sweepTextures(scene)
    const L = this.shadowLoc
    gl.uniform3f(L.uShadowLight, -fwd[0], -fwd[1], -fwd[2])
    const casters = this.casterIdx
    casters.length = 0
    const objs = this.objs
    // 有 gfx 绑定的对象：shadows 为真且没有实例时用原网格投射（不看 castShadows，同 PotGfx）
    for (let i = 0; i < objs.length; i++) {
      const o = objs[i]
      const cast = this.gfx.bound(o.id) ? this.gfx.casts(o.id) && !o.shape.startsWith('skin:') : o.mat.castShadows
      if (cast) casters.push(i)
    }
    gl.enable(gl.SCISSOR_TEST)
    this.curCull = this.curFront = this.curSkinned = -1
    const pmin = this.padMin, pmax = this.padMax
    for (let c = 0; c < setup.count; c++) {
      const v = setup.viewports
      gl.viewport(v[c * 4], v[c * 4 + 1], v[c * 4 + 2], v[c * 4 + 3])
      gl.scissor(v[c * 4], v[c * 4 + 1], v[c * 4 + 2], v[c * 4 + 3])
      const vp = setup.viewProj.subarray(c * 16, c * 16 + 16)
      gl.uniformMatrix4fv(L.uViewProj, false, vp)
      gl.uniform3f(L.uShadowBias, setup.bias[c * 2], setup.bias[c * 2 + 1], 1)
      // 逐级联剔除：VS 把近平面之前的投射体压平（pancaking），近平面不参与判断；包围盒按阴影偏移量外扩
      const pad = Math.abs(setup.bias[c * 2]) + Math.abs(setup.bias[c * 2 + 1])
      for (const i of casters) {
        if (this.objCull[i]) {
          const mn = this.objMin[i], mx = this.objMax[i]
          for (let k = 0; k < 3; k++) {
            pmin[k] = mn[k] - pad
            pmax[k] = mx[k] + pad
          }
          if (!boundsVisible(vp, pmin, pmax, 0x2f)) continue
        }
        this.drawCaster(scene, objs[i], L)
      }
    }
    gl.disable(gl.SCISSOR_TEST)
    gl.bindVertexArray(null)
    this.shadow = setup
    this.shadowSoft = l.shadows >= 2
  }

  /** 建或重建阴影深度图集（DEPTH_COMPONENT32F，最近点采样、不开比较模式，同 pot_gfx 的 texelFetch 约定） */
  private ensureShadow(w: number, h: number): void {
    if (this.shadowTex && this.shadowW === w && this.shadowH === h) return
    this.freeShadow()
    const gl = this.gl
    this.shadowW = w
    this.shadowH = h
    this.shadowTex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0 + UNIT_SHADOW)
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT32F, w, h)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.activeTexture(gl.TEXTURE0)
    this.shadowFbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTex, 0)
    gl.drawBuffers([gl.NONE])
    gl.readBuffer(gl.NONE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  private freeShadow(): void {
    const gl = this.gl
    if (this.shadowTex) gl.deleteTexture(this.shadowTex)
    if (this.shadowFbo) gl.deleteFramebuffer(this.shadowFbo)
    this.shadowTex = null
    this.shadowFbo = null
    this.shadowW = 0
    this.shadowH = 0
    this.shadow = null
  }

  /**
   * 本帧全局量：雾色（scene.env.fog，sRGB 转线性）、密度、高度雾（scene.render.fog）；
   * 太阳照 PotRender.SyncSun：主方向光的 −forward 与线性颜色 × 强度，没有时为 (0,1,0) 与黑。
   */
  private updateFrame(scene: WebScene, time: number): void {
    const f = this.frame
    const env = scene.env
    f.fogColor = lin3(env.fog.color)
    f.fogDensity = env.fog.density
    f.fogHeight = scene.render.fog.height
    f.fogBase = scene.render.fog.base
    f.fogSun = scene.render.fog.sun
    f.time = time
    const main = scene.mainLight()
    if (main?.light && main.light.type === 'directional') {
      const d = rotateVector(scene.worldRotation(main), [0, 0, 1])
      f.sunDir = [-d[0], -d[1], -d[2]]
      f.sunColor = lin3(main.light.color, main.light.intensity)
    } else {
      f.sunDir = [0, 1, 0]
      f.sunColor = [0, 0, 0]
    }
  }

  /** 把本帧全局量设到当前程序 */
  private globals(L: Record<string, WebGLUniformLocation | null>): void {
    const gl = this.gl
    const f = this.frame
    gl.uniform3fv(L.uFogColor, f.fogColor)
    gl.uniform1f(L.uFogDensity, f.fogDensity)
    gl.uniform1f(L.uFogHeight, f.fogHeight)
    gl.uniform1f(L.uFogBase, f.fogBase)
    gl.uniform1f(L.uFogSun, f.fogSun)
    gl.uniform3fv(L.uSunDir, f.sunDir)
    gl.uniform3fv(L.uSunColor, f.sunColor)
  }

  /** 全屏画程序化天空（PotSky.shader），输出线性 HDR */
  private drawSky(sky: SkyConfig, fwd: number[], right: number[], up: number[]): void {
    const gl = this.gl
    const L = this.sLoc
    gl.useProgram(this.skyProgram)
    this.globals(L)
    gl.uniform3fv(L.uFwd, fwd)
    gl.uniform3fv(L.uRight, right)
    gl.uniform3fv(L.uUp, up)
    gl.uniform1f(L.uTime, this.frame.time)
    gl.uniform3fv(L.uZenith, lin3(sky.zenith))
    gl.uniform3fv(L.uHorizon, lin3(sky.horizon))
    gl.uniform3fv(L.uHorizonAway, lin3(sky.horizonAway))
    gl.uniform3fv(L.uGround, lin3(sky.ground))
    gl.uniform3fv(L.uCloudColor, lin3(sky.cloudColor))
    gl.uniform3fv(L.uSkySun, sky.sun)
    gl.uniform1f(L.uSunSize, sky.sunSize)
    gl.uniform1f(L.uSunGlow, sky.sunGlow)
    gl.uniform1f(L.uClouds, sky.clouds)
    gl.uniform1f(L.uCloudSpeed, sky.cloudSpeed)
    gl.uniform1f(L.uHorizonFog, sky.horizonFog)
    gl.uniform1f(L.uExposure, sky.exposure)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.BLEND)
    gl.disable(gl.CULL_FACE)
    gl.depthMask(false)
    gl.bindVertexArray(this.emptyVao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindVertexArray(null)
  }

  /**
   * sky / refresh 之后（envVersion 变化）重新捕捉：环境光球谐（DynamicGI.UpdateEnvironment）与
   * 反射探针立方体（只拍天空，6 面各画一次天空后 generateMipmap；粗糙反射按 mip 取，没有 GGX 预滤波）。
   */
  private captureEnvironment(scene: WebScene): void {
    const r = scene.render
    if (r.envVersion === this.envSeen) return
    this.envSeen = r.envVersion
    const gl = this.gl
    const sky = r.sky
    const f = this.frame
    if (sky && r.skyAmbient) {
      const inp: SkyInputs = {
        sky, sunDir: f.sunDir, fogColor: f.fogColor, fogDensity: f.fogDensity, fogSun: f.fogSun, sunColor: f.sunColor, time: f.time,
      }
      this.sh = skySH(inp)
    } else this.sh = null

    if (!sky || !r.probe) {
      if (this.envCube) gl.deleteTexture(this.envCube)
      this.envCube = null
      this.envCubeSize = 0
      return
    }
    const size = r.probe.size
    gl.activeTexture(gl.TEXTURE0 + UNIT_ENV)
    if (!this.envCube || this.envCubeSize !== size) {
      if (this.envCube) gl.deleteTexture(this.envCube)
      this.envCube = gl.createTexture()!
      this.envCubeSize = size
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.envCube)
      const levels = Math.floor(Math.log2(size)) + 1
      gl.texStorage2D(gl.TEXTURE_CUBE_MAP, levels, this.colorFloat ? gl.RGBA16F : gl.RGBA8, size, size)
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    }
    this.envFbo ??= gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.envFbo)
    gl.viewport(0, 0, size, size)
    for (let i = 0; i < 6; i++) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + i, this.envCube, 0)
      const [fwd, s, t] = CUBE_FACES[i]
      this.drawSky(sky, fwd, s, t)
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.activeTexture(gl.TEXTURE0 + UNIT_ENV)
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.envCube)
    gl.generateMipmap(gl.TEXTURE_CUBE_MAP)
    gl.activeTexture(gl.TEXTURE0)
  }

  private uploadEnvironment(scene: WebScene): void {
    const gl = this.gl
    const L = this.loc
    const env = scene.env
    const a = env.ambient
    if (a.mode === 'trilight') {
      gl.uniform3fv(L.uAmbSky, lin3(a.sky))
      gl.uniform3fv(L.uAmbEquator, lin3(a.equator))
      gl.uniform3fv(L.uAmbGround, lin3(a.ground))
    } else {
      const c = lin3(a.color)
      gl.uniform3fv(L.uAmbSky, c)
      gl.uniform3fv(L.uAmbEquator, c)
      gl.uniform3fv(L.uAmbGround, c)
    }
    gl.uniform1f(L.uReflection, a.reflection)
    this.globals(L)
    const r = scene.render
    gl.uniform1f(L.uWetness, r.wetness)
    gl.uniform1f(L.uPuddles, r.puddles)
    gl.uniform1f(L.uRainFx, r.rain)
    gl.uniform1f(L.uTime, this.frame.time)
    gl.uniform1f(L.uPlanarHeight, r.planar.height)
    if (a.mode === 'sky' && this.sh) {
      gl.uniform1i(L.uAmbMode, 1)
      gl.uniform3fv(L.uSH, this.sh)
    } else gl.uniform1i(L.uAmbMode, 0)
    gl.uniform1i(L.uEnvOn, this.envCube ? 1 : 0)
    if (this.envCube) {
      gl.activeTexture(gl.TEXTURE0 + UNIT_ENV)
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.envCube)
      gl.activeTexture(gl.TEXTURE0)
    }

    const main = scene.mainLight()
    if (main?.light) {
      const f = rotateVector(scene.worldRotation(main), [0, 0, 1])
      gl.uniform3f(L.uMainDir, -f[0], -f[1], -f[2])
      gl.uniform3fv(L.uMainColor, lin3(main.light.color, main.light.intensity))
    } else {
      gl.uniform3f(L.uMainDir, 0, 1, 0)
      gl.uniform3f(L.uMainColor, 0, 0, 0)
    }

    const pos = this.lightPos
    const col = this.lightCol
    const dir = this.lightDir
    const spot = this.lightSpot
    let n = 0
    for (const o of scene.lights(this.lightList)) {
      if (o === main || !o.light || n >= MAX_LIGHTS) continue
      const l = o.light
      const w = scene.worldMatrix(o)
      const f = rotateVector(scene.worldRotation(o), [0, 0, 1])
      const type = l.type === 'directional' ? 0 : l.type === 'point' ? 1 : 2
      const i4 = n * 4, i3 = n * 3, i2 = n * 2
      pos[i4] = w[12]; pos[i4 + 1] = w[13]; pos[i4 + 2] = w[14]; pos[i4 + 3] = type
      const lc = lin3(l.color, l.intensity)
      col[i3] = lc[0]; col[i3 + 1] = lc[1]; col[i3 + 2] = lc[2]
      const invR2 = 1 / Math.max(1e-4, l.range * l.range)
      const s = type === 0 ? -1 : 1
      dir[i4] = f[0] * s; dir[i4 + 1] = f[1] * s; dir[i4 + 2] = f[2] * s; dir[i4 + 3] = invR2
      if (type === 2) {
        // URP：外角为 spotAngle，内角缺省 2·atan(tan(外半角)·46/64)
        const half = (l.spotAngle * Math.PI) / 360
        const cosOuter = Math.cos(half)
        const cosInner = Math.cos(Math.atan(Math.tan(half) * (46 / 64)))
        const k = 1 / Math.max(0.001, cosInner - cosOuter)
        spot[i2] = k; spot[i2 + 1] = -cosOuter * k
      }
      n++
    }
    gl.uniform1i(L.uLightCount, n)
    gl.uniform4fv(L.uLightPos, pos)
    gl.uniform3fv(L.uLightColor, col)
    gl.uniform4fv(L.uLightDir, dir)
    gl.uniform2fv(L.uLightSpot, spot)
  }

  private draw(scene: WebScene, o: WebObject, L: Record<string, WebGLUniformLocation | null> = this.loc): void {
    const m = this.mesh(scene, o.shape)
    if (!m) return
    const gl = this.gl
    const mi = modeInfo(o.mat.mode)
    const skinned = this.uploadBones(scene, o)
    let det = 1
    let sx = 1, sy = 1, sz = 1
    if (skinned) {
      gl.uniformMatrix4fv(L.uModel, false, WebRenderer.IDENTITY)
      gl.uniformMatrix3fv(L.uNormalMat, false, WebRenderer.IDENTITY3)
    } else {
      const model = scene.worldMatrix(o)
      det = normalMatrix(model, this.nmat)
      gl.uniformMatrix4fv(L.uModel, false, model)
      gl.uniformMatrix3fv(L.uNormalMat, false, this.nmat)
      sx = Math.hypot(model[0], model[1], model[2])
      sy = Math.hypot(model[4], model[5], model[6])
      sz = Math.hypot(model[8], model[9], model[10])
    }
    gl.uniform1i(L.uSkinned, skinned ? 1 : 0)
    gl.uniform1f(L.uOddNeg, det < 0 ? -1 : 1)
    gl.uniform3f(L.uObjScale, sx, sy, sz)

    this.setCull(o.mat.cull ?? mi.cull, det)

    if (mi.blend === 'add') gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
    else if (mi.blend === 'alpha') gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

    const floats: Record<string, number> = o.ext.floats ?? {}
    const cutoff = floats._Cutoff ?? mi.cutoff
    const c = lin3(o.color, 1, this.tmpC)
    gl.uniform4f(L.uColor, c[0], c[1], c[2], mi.blend === 'none' && cutoff <= 0 ? 1 : o.color[3])
    gl.uniform3fv(L.uEmission, linHdr(o.mat.emission, this.tmpE))
    gl.uniform1f(L.uMetallic, o.mat.metallic)
    gl.uniform1f(L.uSmooth, o.mat.smoothness)
    gl.uniform1i(L.uLit, mi.lit ? 1 : 0)
    gl.uniform1i(L.uFogMode, mi.lit ? mi.fog : Math.round(floats._FogMode ?? mi.fog))
    gl.uniform1f(L.uCutoff, cutoff)
    gl.uniform1f(L.uVColor, floats._VColor ?? 0)
    const tiling: number[] = o.ext.vectors?._Tiling ?? WebRenderer.TILING
    gl.uniform4f(L.uTiling, tiling[0], tiling[1], tiling[2], tiling[3])
    gl.uniform1f(L.uUVMode, floats._UVMode ?? 0)
    gl.uniform1f(L.uHasBump, floats._HasBump ?? 0)
    gl.uniform1f(L.uHasMask, floats._HasMask ?? 0)
    gl.uniform1f(L.uBumpScale, floats._BumpScale ?? 1)
    gl.uniform1f(L.uOcclusion, floats._Occlusion ?? 1)
    gl.uniform1f(L.uRest, floats._Rest ?? 0)
    gl.uniform1f(L.uWet, floats._Wet ?? 1)
    gl.uniform1f(L.uPlanar, floats._Planar ?? 0)
    this.bindMaterialTextures(scene, o)

    gl.bindVertexArray(m.vao)
    gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0)
    this.lastDraws++
  }

  /**
   * 阴影投射体（ShadowCaster 程序）：只设它用到的量——模型与法线矩阵、蒙皮、剔除面；
   * alpha 裁剪（cutoff > 0）时再设 uColor.a、uVColor、uTiling 与主贴图
   */
  private drawCaster(scene: WebScene, o: WebObject, L: Record<string, WebGLUniformLocation | null>): void {
    const m = this.mesh(scene, o.shape)
    if (!m) return
    const gl = this.gl
    const mi = modeInfo(o.mat.mode)
    const skinned = this.uploadBones(scene, o)
    let det = 1
    if (skinned) {
      gl.uniformMatrix4fv(L.uModel, false, WebRenderer.IDENTITY)
      gl.uniformMatrix3fv(L.uNormalMat, false, WebRenderer.IDENTITY3)
    } else {
      const model = scene.worldMatrix(o)
      det = normalMatrix(model, this.nmat)
      gl.uniformMatrix4fv(L.uModel, false, model)
      gl.uniformMatrix3fv(L.uNormalMat, false, this.nmat)
    }
    const sk = skinned ? 1 : 0
    if (sk !== this.curSkinned) {
      gl.uniform1i(L.uSkinned, sk)
      this.curSkinned = sk
    }
    this.setCull(o.mat.cull ?? mi.cull, det)
    const floats: Record<string, number> | undefined = o.ext.floats
    const cutoff = floats?._Cutoff ?? mi.cutoff
    gl.uniform1f(L.uCutoff, cutoff)
    if (cutoff > 0) {
      gl.uniform4f(L.uColor, 1, 1, 1, o.color[3])
      gl.uniform1f(L.uVColor, floats?._VColor ?? 0)
      const tiling: number[] = o.ext.vectors?._Tiling ?? WebRenderer.TILING
      gl.uniform4f(L.uTiling, tiling[0], tiling[1], tiling[2], tiling[3])
      const slots: Record<string, number> | undefined = o.ext.textures
      const t = slots && slots.map ? scene.textures.get(slots.map) : undefined
      this.bindUnit(UNIT_MAIN, t ? this.gpuTexture(t) : this.white)
    }
    gl.bindVertexArray(m.vao)
    gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0)
    this.lastDraws++
  }

  extraStats(): Record<string, number | string | boolean> {
    return {
      bundleHits: 0,
      dynamicDraws: this.lastDraws + this.gfx.lastDraws,
      uboUploadBytes: this.gfx.lastUboBytes,
    }
  }

  dispose(): void {
    const gl = this.gl
    for (const m of this.prims.values()) if (m) this.free(m)
    for (const m of this.custom.values()) this.free(m)
    this.prims.clear()
    this.custom.clear()
    gl.deleteTexture(this.boneTex)
    for (const e of this.texs.values()) gl.deleteTexture(e.tex)
    this.texs.clear()
    this.gfx.dispose()
    gl.deleteTexture(this.white)
    gl.deleteTexture(this.black)
    gl.deleteTexture(this.flatBump)
    gl.deleteProgram(this.skyProgram)
    gl.deleteVertexArray(this.emptyVao)
    if (this.envCube) gl.deleteTexture(this.envCube)
    if (this.envFbo) gl.deleteFramebuffer(this.envFbo)
    this.envCube = null
    this.envFbo = null
    this.freePlanar()
    this.freeShadow()
    gl.deleteProgram(this.shadowProgram)
    this.post.dispose()
    gl.deleteProgram(this.program)
  }
}
