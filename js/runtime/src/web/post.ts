/**
 * 离屏目标与画面输出（004 第 20.3 节 web-3、第 21.6 节）。
 *
 * 场景画到离屏目标（quality.hdr 且有 EXT_color_buffer_float 时 RGBA16F，否则 SRGB8_ALPHA8；尺寸 = 画布 × renderScale，
 * msaa > 1 时先画多重采样渲染缓冲再解析）。之后执行 gfx 后处理链（内置后处理由运行时用 gfx 链实现：bloom、调色 LUT、
 * Uber、FXAA；游戏的 gfx.post 与它拼在同一条链里），最后夹到 [0, 1] 转 sRGB 拷到画布。
 * 本文件不做任何调色，只负责离屏、解析、深度拷贝与最后的输出。
 */
import type { QualityConfig } from './render'

/** 渲染缩放后的离屏尺寸 */
export function scaledSize(width: number, height: number, q: QualityConfig): [number, number] {
  return [Math.max(1, Math.round(width * q.renderScale)), Math.max(1, Math.round(height * q.renderScale))]
}

// ---------------- 着色器 ----------------

const VS = `#version 300 es
out vec2 vUV;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUV = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

const HEAD = `#version 300 es
precision highp float;
in vec2 vUV;
out vec4 outColor;
`

/** 输出到画布：夹取后转 sRGB */
const COPY_FS = `${HEAD}
uniform sampler2D uSource;
vec3 toSRGB(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}
void main() { outColor = vec4(toSRGB(texture(uSource, vUV).rgb), 1.0); }`

/** 原样拷贝（gfx.post 的 scene 输入） */
const RAW_FS = `${HEAD}
uniform sampler2D uSource;
void main() { outColor = texture(uSource, vUV); }`

// ---------------- GPU 部分 ----------------

export interface Target {
  fbo: WebGLFramebuffer
  tex: WebGLTexture
  w: number
  h: number
}

type Prog = { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> }

/**
 * 离屏目标与画面输出。begin 绑定场景目标并返回渲染尺寸，end 执行后处理链并把结果画到画布（默认帧缓冲）。
 * 占用纹理单元 0；end 之后该单元的绑定已改变。
 */
export class WebPost {
  private gl: WebGL2RenderingContext
  private colorFloat: boolean
  private vao: WebGLVertexArrayObject
  private copy: Prog
  private raw: Prog
  /** 本帧已解析多重采样 */
  private resolved = false
  /** 场景深度拷贝（pot_SceneDepth 与 gfx.post 的 depth） */
  private depthCopy: { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number } | null = null
  /** 场景目标：解析后的颜色贴图 + 深度（单采样时）；多重采样时另有 msFbo */
  private scene: (Target & { depth: WebGLRenderbuffer | null; ms: WebGLFramebuffer | null; msColor: WebGLRenderbuffer | null; msDepth: WebGLRenderbuffer | null; samples: number; hdr: boolean }) | null = null
  /** 实际使用的采样数（MSAA）与离屏是否为 HDR 格式 */
  samples = 1
  hdr = false

  constructor(gl: WebGL2RenderingContext, colorFloat: boolean) {
    this.gl = gl
    this.colorFloat = colorFloat
    this.vao = gl.createVertexArray()!
    const mk = (fs: string): Prog => {
      const p = link(gl, VS, fs)
      const u = { uSource: gl.getUniformLocation(p, 'uSource') }
      gl.useProgram(p)
      gl.uniform1i(u.uSource, 0)
      return { p, u }
    }
    this.copy = mk(COPY_FS)
    this.raw = mk(RAW_FS)
  }

  /** 绑定场景离屏目标（按画布尺寸、renderScale、msaa、hdr 重建），返回渲染尺寸 */
  begin(width: number, height: number, q: QualityConfig): [number, number] {
    const gl = this.gl
    const [w, h] = scaledSize(width, height, q)
    const hdr = q.hdr && this.colorFloat
    const fmt = hdr ? gl.RGBA16F : gl.SRGB8_ALPHA8
    let samples = 1
    if (q.msaa > 1) {
      const avail = gl.getInternalformatParameter(gl.RENDERBUFFER, fmt, gl.SAMPLES) as Int32Array | null
      if (avail) for (const s of avail) if (s <= q.msaa) { samples = s; break }
    }
    const s = this.scene
    if (!s || s.w !== w || s.h !== h || s.samples !== samples || s.hdr !== hdr) {
      this.freeScene()
      const t = this.target(w, h, fmt)
      let depth: WebGLRenderbuffer | null = null
      let ms: WebGLFramebuffer | null = null
      let msColor: WebGLRenderbuffer | null = null
      let msDepth: WebGLRenderbuffer | null = null
      if (samples > 1) {
        ms = gl.createFramebuffer()!
        gl.bindFramebuffer(gl.FRAMEBUFFER, ms)
        msColor = gl.createRenderbuffer()!
        gl.bindRenderbuffer(gl.RENDERBUFFER, msColor)
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, fmt, w, h)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, msColor)
        msDepth = gl.createRenderbuffer()!
        gl.bindRenderbuffer(gl.RENDERBUFFER, msDepth)
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, w, h)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, msDepth)
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo)
        depth = gl.createRenderbuffer()!
        gl.bindRenderbuffer(gl.RENDERBUFFER, depth)
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth)
      }
      gl.bindRenderbuffer(gl.RENDERBUFFER, null)
      this.scene = { ...t, depth, ms, msColor, msDepth, samples, hdr }
    }
    this.samples = samples
    this.hdr = hdr
    this.resolved = false
    const sc = this.scene!
    gl.bindFramebuffer(gl.FRAMEBUFFER, sc.ms ?? sc.fbo)
    gl.viewport(0, 0, w, h)
    return [w, h]
  }

  /** 解析多重采样（每帧一次），返回场景颜色目标；gfx.post 读写它 */
  resolve(): Target | null {
    const gl = this.gl
    const sc = this.scene
    if (!sc) return null
    if (sc.ms && !this.resolved) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sc.ms)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sc.fbo)
      gl.blitFramebuffer(0, 0, sc.w, sc.h, 0, 0, sc.w, sc.h, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    }
    this.resolved = true
    return sc
  }

  /** 原样拷贝 src 到 dst（全屏三角形，不混合） */
  copyTo(src: { tex: WebGLTexture }, dst: { fbo: WebGLFramebuffer; w: number; h: number }): void {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo)
    gl.viewport(0, 0, dst.w, dst.h)
    this.prepare()
    this.use(this.raw, src.tex)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindVertexArray(null)
    gl.depthMask(true)
  }

  /**
   * 把场景当前深度拷到深度贴图（DEPTH_COMPONENT24，点采样），之后重新绑回场景目标。
   * 只用纹理单元 8 建贴图，不扰动 gl.ts 的 0-2 号单元缓存。返回贴图与它的帧缓冲（深度预渲染画进去）。
   */
  copyDepth(): { tex: WebGLTexture; fbo: WebGLFramebuffer } | null {
    const gl = this.gl
    const sc = this.scene
    if (!sc) return null
    let d = this.depthCopy
    if (!d || d.w !== sc.w || d.h !== sc.h) {
      this.freeDepth()
      const tex = gl.createTexture()!
      gl.activeTexture(gl.TEXTURE8)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, sc.w, sc.h)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.bindTexture(gl.TEXTURE_2D, null)
      gl.activeTexture(gl.TEXTURE0)
      const fbo = gl.createFramebuffer()!
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tex, 0)
      d = this.depthCopy = { tex, fbo, w: sc.w, h: sc.h }
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sc.ms ?? sc.fbo)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, d.fbo)
    gl.blitFramebuffer(0, 0, sc.w, sc.h, 0, 0, sc.w, sc.h, gl.DEPTH_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    this.bindScene()
    return d
  }

  /** 重新绑定场景离屏目标与视口 */
  bindScene(): void {
    const sc = this.scene
    if (!sc) return
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, sc.ms ?? sc.fbo)
    this.gl.viewport(0, 0, sc.w, sc.h)
  }

  private freeDepth(): void {
    const d = this.depthCopy
    if (!d) return
    this.gl.deleteFramebuffer(d.fbo)
    this.gl.deleteTexture(d.tex)
    this.depthCopy = null
  }

  /**
   * 解析多重采样；chain 给出时（有 gfx 后处理链）调用它读写场景目标；最后夹取转 sRGB 拷到画布（width、height 为画布像素尺寸）。
   */
  end(width: number, height: number, chain?: (t: Target) => void): void {
    const gl = this.gl
    const sc = this.resolve()
    if (!sc) return
    if (chain) chain(sc)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, width, height)
    this.prepare()
    this.use(this.copy, sc.tex)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindVertexArray(null)
    gl.depthMask(true)
  }

  private prepare(): void {
    const gl = this.gl
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.BLEND)
    gl.disable(gl.CULL_FACE)
    gl.depthMask(false)
    gl.bindVertexArray(this.vao)
  }

  private use(prog: Prog, src: WebGLTexture): void {
    const gl = this.gl
    gl.useProgram(prog.p)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, src)
  }

  private target(w: number, h: number, fmt: number): Target {
    const gl = this.gl
    const tex = gl.createTexture()!
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, w, h)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const fbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return { fbo, tex, w, h }
  }

  private freeTarget(t: Target): void {
    this.gl.deleteFramebuffer(t.fbo)
    this.gl.deleteTexture(t.tex)
  }

  private freeScene(): void {
    const s = this.scene
    if (!s) return
    const gl = this.gl
    this.freeTarget(s)
    if (s.depth) gl.deleteRenderbuffer(s.depth)
    if (s.ms) gl.deleteFramebuffer(s.ms)
    if (s.msColor) gl.deleteRenderbuffer(s.msColor)
    if (s.msDepth) gl.deleteRenderbuffer(s.msDepth)
    this.scene = null
  }

  dispose(): void {
    const gl = this.gl
    this.freeScene()
    this.freeDepth()
    for (const p of [this.copy, this.raw]) gl.deleteProgram(p.p)
    gl.deleteVertexArray(this.vao)
  }
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('pot web: 后处理着色器编译失败\n' + gl.getShaderInfoLog(s))
    return s
  }
  const p = gl.createProgram()!
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs))
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs))
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('pot web: 后处理着色器链接失败\n' + gl.getProgramInfoLog(p))
  return p
}
