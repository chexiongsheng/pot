/**
 * PotRain 雨丝（004 第 20.3 节 web-3，照 PotRender.BuildRainMesh 与 PotRain.shader）：
 * 每个四边形是一滴雨（4 个顶点共用一组随机数），顶点着色器按时间下落、在相机周围的盒子里循环，
 * 沿速度方向拉伸成雨丝并面向相机；迎着太阳更亮。预乘 alpha（One, OneMinusSrcAlpha），不写深度、不剔除。
 * 与原生的差异：随机数用 mulberry32(1234)，不是 System.Random(1234)，雨滴分布不同但统计一致。
 */
import { srgbToLinear } from './math'
import { RainConfig } from './render'

const RAIN_VS = `#version 300 es
layout(location = 0) in vec2 aUV;
layout(location = 1) in vec4 aRnd;
uniform mat4 uViewProj;
uniform vec3 uCamPos;
uniform float uTime;
uniform vec4 uRainColor;
uniform vec3 uBox;
uniform float uSpeed;
uniform vec2 uWind;
uniform float uLen;
uniform float uWidth;
uniform float uIntensity;
uniform vec3 uFogColor;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
out vec2 vUV;
out vec4 vTint;
void main() {
  vec3 cam = uCamPos;
  vec3 box = uBox;
  float speed = uSpeed * (0.85 + 0.3 * aRnd.w);
  vec3 vel = vec3(uWind.x, -speed, uWind.y);
  vec3 p = aRnd.xyz * box + vel * uTime;
  p = cam + (fract((p - cam) / box + 0.5) - 0.5) * box;
  vec3 dir = normalize(vel);
  vec3 toCam = cam - p;
  float dist = length(toCam);
  vec3 V = toCam / max(dist, 1e-3);
  vec3 right = normalize(cross(dir, V) + 1e-5);
  float len = uLen * (0.7 + 0.6 * aRnd.y);
  vec3 wp = p + right * (aUV.x - 0.5) * uWidth * (1.0 + dist * 0.06) + dir * (aUV.y * len);
  gl_Position = uViewProj * vec4(wp, 1.0);
  if (aRnd.w > uIntensity) gl_Position = vec4(0.0, 0.0, -1.0, 1.0);
  vUV = aUV;
  float fade = clamp((dist - 0.6) / 1.5, 0.0, 1.0) * clamp(1.0 - dist / (box.x * 0.5), 0.0, 1.0);
  float glow = pow(clamp(dot(-V, uSunDir), 0.0, 1.0), 5.0);
  vec3 c = uRainColor.rgb * (uFogColor * 0.8 + 0.25) + uSunColor * glow * 0.5;
  vTint = vec4(c, uRainColor.a * fade * (0.6 + 0.4 * glow));
}`

const RAIN_FS = `#version 300 es
precision highp float;
in vec2 vUV;
in vec4 vTint;
out vec4 outColor;
void main() {
  float across = 1.0 - abs(vUV.x * 2.0 - 1.0);
  float along = sin(vUV.y * 3.14159);
  float a = vTint.a * across * along;
  outColor = vec4(vTint.rgb * a, a);
}`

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

/**
 * BuildRainMesh 的顶点数据：每滴 4 个顶点，每顶点 6 个 float（uv.xy、rnd.xyzw），
 * uv 依次为 (0,0)、(1,0)、(1,1)、(0,1)；索引每滴 (0,1,2)(0,2,3)。
 */
export function rainMesh(drops: number, seed = 1234): { vertices: Float32Array; indices: Uint32Array } {
  const rnd = mulberry32(seed)
  const vertices = new Float32Array(drops * 4 * 6)
  const indices = new Uint32Array(drops * 6)
  const UV = [0, 0, 1, 0, 1, 1, 0, 1]
  for (let i = 0; i < drops; i++) {
    const r = [rnd(), rnd(), rnd(), rnd()]
    for (let k = 0; k < 4; k++) {
      const o = (i * 4 + k) * 6
      vertices[o] = UV[k * 2]
      vertices[o + 1] = UV[k * 2 + 1]
      vertices[o + 2] = r[0]
      vertices[o + 3] = r[1]
      vertices[o + 4] = r[2]
      vertices[o + 5] = r[3]
    }
    const b = i * 4
    indices.set([b, b + 1, b + 2, b, b + 2, b + 3], i * 6)
  }
  return { vertices, indices }
}

/** 本帧全局量（PotCommon 的 _PotFogColor、_PotSunDir、_PotSunColor，都是线性） */
export interface RainGlobals {
  fogColor: ArrayLike<number>
  sunDir: ArrayLike<number>
  sunColor: ArrayLike<number>
  time: number
}

export class WebRain {
  private readonly gl: WebGL2RenderingContext
  private readonly program: WebGLProgram
  private readonly loc: Record<string, WebGLUniformLocation | null> = {}
  private readonly vao: WebGLVertexArrayObject
  private readonly vbo: WebGLBuffer
  private readonly ibo: WebGLBuffer
  private drops = 0

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl
    this.program = link(gl, RAIN_VS, RAIN_FS)
    for (const n of ['uViewProj', 'uCamPos', 'uTime', 'uRainColor', 'uBox', 'uSpeed', 'uWind', 'uLen', 'uWidth', 'uIntensity', 'uFogColor', 'uSunDir', 'uSunColor']) {
      this.loc[n] = gl.getUniformLocation(this.program, n)
    }
    this.vao = gl.createVertexArray()!
    this.vbo = gl.createBuffer()!
    this.ibo = gl.createBuffer()!
  }

  /** 用 viewProj 画雨（调用方负责帧缓冲与视口）；画完恢复不混合、写深度、背面剔除由调用方决定 */
  draw(viewProj: ArrayLike<number>, camPos: ArrayLike<number>, cfg: RainConfig, g: RainGlobals): void {
    const gl = this.gl
    if (cfg.drops !== this.drops) this.upload(cfg.drops)
    const L = this.loc
    gl.useProgram(this.program)
    gl.uniformMatrix4fv(L.uViewProj, false, viewProj as Float32Array)
    gl.uniform3f(L.uCamPos, camPos[0], camPos[1], camPos[2])
    gl.uniform1f(L.uTime, g.time)
    const c = cfg.color
    gl.uniform4f(L.uRainColor, srgbToLinear(c[0]), srgbToLinear(c[1]), srgbToLinear(c[2]), c[3])
    gl.uniform3f(L.uBox, cfg.box[0], cfg.box[1], cfg.box[2])
    gl.uniform1f(L.uSpeed, cfg.speed)
    gl.uniform2f(L.uWind, cfg.wind[0], cfg.wind[1])
    gl.uniform1f(L.uLen, cfg.length)
    gl.uniform1f(L.uWidth, cfg.width)
    gl.uniform1f(L.uIntensity, cfg.intensity)
    gl.uniform3f(L.uFogColor, g.fogColor[0], g.fogColor[1], g.fogColor[2])
    gl.uniform3f(L.uSunDir, g.sunDir[0], g.sunDir[1], g.sunDir[2])
    gl.uniform3f(L.uSunColor, g.sunColor[0], g.sunColor[1], g.sunColor[2])
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthMask(false)
    gl.disable(gl.CULL_FACE)
    gl.bindVertexArray(this.vao)
    gl.drawElements(gl.TRIANGLES, this.drops * 6, gl.UNSIGNED_INT, 0)
    gl.bindVertexArray(null)
  }

  private upload(drops: number): void {
    const gl = this.gl
    const { vertices, indices } = rainMesh(drops)
    gl.bindVertexArray(this.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo)
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
    gl.bindVertexArray(null)
    this.drops = drops
  }

  dispose(): void {
    const gl = this.gl
    gl.deleteVertexArray(this.vao)
    gl.deleteBuffer(this.vbo)
    gl.deleteBuffer(this.ibo)
    gl.deleteProgram(this.program)
  }
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('pot web: 雨丝着色器编译失败\n' + gl.getShaderInfoLog(s))
    return s
  }
  const p = gl.createProgram()!
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs))
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs))
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('pot web: 雨丝着色器链接失败\n' + gl.getProgramInfoLog(p))
  return p
}
