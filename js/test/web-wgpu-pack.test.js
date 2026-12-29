/**
 * 纯 TS WebGPU 核心数学、缓冲打包与渲染提交流程单测（009 M9.3）：
 * - perspectiveReversedZ：near -> 1、far -> 0、+Y 向上及单调深度精度
 * - obliqueProjectionReversedZ：水平反射面精确落到 z_ndc = 1，水面以上在 [0, 1]，水面以下 > 1 被裁剪
 * - convertShadowSetupToWebGpu：级联阴影 [0, 1] 深度范围与左上原点图集 UV 对齐
 * - boundsVisibleZeroToOne：[0, w] 裁剪空间视锥剔除与阴影 pancaking 掩码
 * - packObjectInstance / interleaveMeshVertices：192 字节对象槽位、法线矩阵、标志位与骨骼起始下标打包
 * - WebGpuRenderer（模拟 GPUDevice）：完整单帧录制（天空探针、阴影级联、平面反射、前向、Blit 提交）与释放
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadWebPot } = require('./helpers')

const near = (a, b, eps = 1e-5) => Math.abs(a - b) <= eps

function projectPoint(m, x, y, z) {
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12]
  const cy = m[1] * x + m[5] * y + m[9] * z + m[13]
  const cz = m[2] * x + m[6] * y + m[10] * z + m[14]
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15]
  return [cx / cw, cy / cw, cz / cw, cw]
}

function createFakeGpuDevice() {
  const stats = {
    shaderModules: [],
    renderPasses: 0,
    computePasses: 0,
    bundleEncodes: 0,
    bundleExecs: 0,
    draws: 0,
    indexedDraws: [],
    bufferWrites: 0,
    submits: 0,
  }
  const makeView = () => ({ __view: true })
  const makeTex = () => ({ createView: makeView, destroy() {} })
  return {
    stats,
    device: {
      lost: new Promise(() => {}),
      createShaderModule(desc) {
        stats.shaderModules.push(desc.label)
        return { label: desc.label }
      },
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({}),
      createComputePipeline: () => ({}),
      createBindGroup: () => ({}),
      createSampler: () => ({}),
      createBuffer: (desc) => ({ size: desc.size, destroy() {} }),
      createTexture: makeTex,
      createRenderBundleEncoder() {
        stats.bundleEncodes++
        const cmds = []
        return {
          setPipeline() {},
          setBindGroup() {},
          setVertexBuffer() {},
          setIndexBuffer() {},
          drawIndexed(count, inst, firstIdx, baseVert, firstInst) {
            cmds.push({ count, inst, firstInst })
          },
          finish() { return { cmds } },
        }
      },
      createCommandEncoder() {
        return {
          beginRenderPass() {
            stats.renderPasses++
            return {
              setPipeline() {},
              setBindGroup() {},
              setViewport() {},
              setScissorRect() {},
              setVertexBuffer() {},
              setIndexBuffer() {},
              executeBundles(bundles) {
                stats.bundleExecs += bundles.length
              },
              draw(count) { stats.draws += count },
              drawIndexed(count, inst, firstIdx, baseVert, firstInst) {
                stats.indexedDraws.push({ count, inst, firstInst })
              },
              end() {},
            }
          },
          beginComputePass() {
            stats.computePasses++
            return {
              setPipeline() {},
              setBindGroup() {},
              dispatchWorkgroups() {},
              end() {},
            }
          },
          copyTextureToTexture() {},
          finish() { return {} },
        }
      },
      queue: {
        writeBuffer() { stats.bufferWrites++ },
        writeTexture() {},
        submit(cmds) { stats.submits += cmds.length },
      },
    },
    canvas: {
      width: 800,
      height: 600,
      getContext(kind) {
        if (kind !== 'webgpu') return null
        return {
          configure() {},
          getCurrentTexture: () => ({ createView: makeView }),
        }
      },
    },
  }
}

test('perspectiveReversedZ：near 映射到 1.0，far 映射到 0.0，视空间 +Y 保持 NDC +Y', () => {
  const W = loadWebPot().web
  const p = W.perspectiveReversedZ(60, 16 / 9, 0.3, 1000)
  // 右手视空间中相机看向 -Z：near 在 z = -0.3，far 在 z = -1000
  const atNear = projectPoint(p, 0, 0, -0.3)
  const atMid = projectPoint(p, 0, 0, -10)
  const atFar = projectPoint(p, 0, 0, -1000)
  assert.ok(near(atNear[2], 1.0, 1e-6), `near z_ndc=${atNear[2]}`)
  assert.ok(near(atFar[2], 0.0, 1e-6), `far z_ndc=${atFar[2]}`)
  assert.ok(atMid[2] > 0 && atMid[2] < 1, `mid z_ndc=${atMid[2]}`)
  assert.ok(projectPoint(p, 0, 1, -5)[1] > 0, '+Y 保持向上')
})

test('obliqueProjectionReversedZ：反射平面精确位于 z_ndc = 1，水面上方可见、下方 > 1 被近平面裁剪', () => {
  const W = loadWebPot().web
  const camWorld = W.composeTRS([0, 4, -10], W.eulerToQuaternion(15, 0, 0), [1, 1, 1])
  const mw = W.mirrorCamera(camWorld, 0)
  const view = W.viewFromCamera(mw)
  const proj = W.perspectiveReversedZ(60, 1.5, 0.3, 500)
  const plane = W.viewPlaneY(view, 0)
  const obProj = W.obliqueProjectionReversedZ(proj, plane)
  const vp = W.multiply(obProj, view)

  // 水面上的点 y = 0 应精确落在近裁剪面 z_ndc = 1.0
  const onPlaneA = projectPoint(vp, 0, 0, 5)
  const onPlaneB = projectPoint(vp, 3, 0, 20)
  assert.ok(near(onPlaneA[2], 1.0, 1e-4), `水面点 A z_ndc=${onPlaneA[2]}`)
  assert.ok(near(onPlaneB[2], 1.0, 1e-4), `水面点 B z_ndc=${onPlaneB[2]}`)

  // 水面上方 y = 3（可见侧）应在 [0, 1) 内
  const above = projectPoint(vp, 0, 3, 10)
  assert.ok(above[2] >= 0 && above[2] < 1.0, `水面上方 z_ndc=${above[2]}`)

  // 水面下方 y = -2（不可见侧）应 > 1.0 被 Reversed-Z 近平面裁掉
  const below = projectPoint(vp, 0, -2, 10)
  assert.ok(below[2] > 1.0, `水面下方 z_ndc=${below[2]}`)
})

test('convertShadowSetupToWebGpu 与 boundsVisibleZeroToOne：[0, 1] 阴影深度与左上原点图集 UV 一致', () => {
  const W = loadWebPot().web
  const camWorld = W.composeTRS([0, 2, -10], [0, 0, 0, 1], [1, 1, 1])
  const q = W.eulerToQuaternion(45, -30, 0)
  const setup = W.computeShadows({
    camWorld, fov: 60, aspect: 16 / 9, near: 0.3, far: 200,
    right: W.rotateVector(q, [1, 0, 0]),
    up: W.rotateVector(q, [0, 1, 0]),
    forward: W.rotateVector(q, [0, 0, 1]),
    shadowDistance: 100, cascades: 4, resolution: 2048, soft: true,
  })
  assert.ok(setup)
  const { viewProj, matrices } = W.convertShadowSetupToWebGpu(setup)
  for (let c = 0; c < setup.count; c++) {
    const cx = setup.spheres[c * 4], cy = setup.spheres[c * 4 + 1], cz = setup.spheres[c * 4 + 2]
    const clip = projectPoint(viewProj.subarray(c * 16, c * 16 + 16), cx, cy, cz)
    assert.ok(clip[2] >= 0 && clip[2] <= 1, `级联 ${c} 球心深度应在 [0, 1]：${clip[2]}`)

    const uvz = projectPoint(matrices.subarray(c * 16, c * 16 + 16), cx, cy, cz)
    const vx = setup.viewports[c * 4], vy = setup.viewports[c * 4 + 1]
    assert.ok(uvz[0] * setup.atlasWidth >= vx && uvz[0] * setup.atlasWidth <= vx + setup.tile)
    assert.ok(uvz[1] * setup.atlasHeight >= vy && uvz[1] * setup.atlasHeight <= vy + setup.tile)
    assert.ok(near(uvz[2], clip[2], 1e-5))
  }

  // [0, w] 视锥剔除校验
  const view = W.viewFromCamera(camWorld)
  const rvp = W.multiply(W.perspectiveReversedZ(60, 1, 0.3, 100), view)
  assert.equal(W.boundsVisibleZeroToOne(rvp, [-1, 1, -1], [1, 3, 1]), true)
  // 超出远平面（z > 95，距离相机 > 105 > far=100，Reversed-Z 下 cz < 0）
  assert.equal(W.boundsVisibleZeroToOne(rvp, [-1, 1, 95], [1, 3, 98]), false)
  // 相机背后（z < -15）
  assert.equal(W.boundsVisibleZeroToOne(rvp, [-1, 1, -25], [1, 3, -15]), false)
})

test('packObjectInstance 与 WebGpuRenderer：对象 192B 打包及完整单帧录制（阴影 + 倒影 + 探针 + GTAO + 上屏）', () => {
  const W = loadWebPot().web
  const scene = new W.WebScene()
  scene.render.configure('sky', JSON.stringify({ reflection: 1, reflectionSize: 32, ambient: 1 }))
  scene.render.configure('reflection', JSON.stringify({ enabled: 1, height: 0, scale: 0.5 }))
  scene.render.configure('post', JSON.stringify({ ao: 1.2, aoRadius: 0.04 }))

  const sun = scene.spawn('empty', 'sun', 0)
  scene.light(sun, 'directional', 1.2, 1, 0.95, 0.9, 10)
  scene.setVec(sun, 'rotation', 45, -30, 0)

  const pt = scene.spawn('empty', 'pt', 0)
  scene.light(pt, 'point', 2.0, 0.4, 0.8, 1.0, 15)
  scene.setVec(pt, 'position', 2, 3, 0)

  const box = scene.spawn('cube', 'box', 0)
  scene.setVec(box, 'position', 0, 1, 0)
  scene.setVec(box, 'scale', -2, 1, 1) // 负缩放翻转绕序
  scene.setColor(box, 0.5, 0.25, 0.1, 1)
  scene.surface(box, 0.7, 0.8)
  scene.emission(box, 2, 1, 0)

  const glass = scene.spawn('sphere', 'glass', 0)
  scene.setVec(glass, 'position', 1, 1, -2)
  scene.material(glass, 'lit-fade', 0, -1)
  scene.setColor(glass, 0.8, 0.9, 1.0, 0.4)

  const buf = new Float32Array(W.OBJECT_INSTANCE_FLOATS)
  const packed = W.packObjectInstance(scene, scene.get(box), buf, 0, false, 7)
  assert.ok(packed.det < 0, '单轴负缩放行列式应为负')
  assert.ok(near(buf[19], 2) && near(buf[23], 1) && near(buf[27], 1), '法线矩阵列 w 存缩放模长')
  assert.ok(near(buf[35], 0.7) && near(buf[40], 0.8), '金属度与光滑度写入槽位')
  const flags = new Uint32Array(buf.buffer)[46]
  const boneBase = new Uint32Array(buf.buffer)[47]
  assert.equal(flags & 1, 1, 'lit 位应为 1')
  assert.equal((flags & 512) !== 0, true, 'oddNeg 位应为 1')
  assert.equal(boneBase, 7)

  const { device, canvas, stats } = createFakeGpuDevice()
  const renderer = new W.WebGpuRenderer(device, canvas, 'bgra8unorm')
  stats.submits = 0
  renderer.render(scene, 800, 600, 0.5)

  assert.equal(stats.submits, 1, '整帧单次 queue.submit')
  assert.equal(stats.computePasses, 1, '显式开启 AO 时应执行半分辨率 GTAO Compute Pass')
  assert.ok(stats.indexedDraws.length >= 3, '阴影 + 倒影 + 主相机应发出按 firstInstance 寻址的 drawIndexed')
  const extra = renderer.extraStats()
  assert.ok(extra.dynamicDraws > 0)
  assert.ok(extra.uboUploadBytes > 0)

  renderer.dispose()
})

test('WebGpuGfx：消费预编译 __potShaders 完成自定义着色器绑定、实例缓冲、MRT 烘焙与后处理链录制', () => {
  const W = loadWebPot().web
  const { transpileGlslPairToWgsl } = require('../pot-dev/src/wgsl-cook')

  const vs = `#version 310 es
precision highp float;
uniform mat4 pot_Model;
uniform mat4 pot_ViewProj;
layout(location = 0) in vec3 pot_Position;
layout(location = 2) in vec2 pot_UV;
layout(location = 5) in vec4 aInst; // pot:instance
out vec2 vUv;
void main() {
  vUv = pot_UV;
  gl_Position = pot_ViewProj * (pot_Model * vec4(pot_Position + aInst.xyz, 1.0));
}
`
  const fs = `#version 310 es
precision highp float;
uniform vec4 uTint;
in vec2 vUv;
out vec4 fragColor;
void main() {
  fragColor = vec4(vUv, 0.5, 1.0) * uTint;
}
`
  const bakeVs = `#version 310 es
precision highp float;
layout(location = 0) in vec3 pot_Position;
layout(location = 2) in vec2 pot_UV;
out vec2 vUv;
void main() { vUv = pot_UV; gl_Position = vec4(pot_Position.xy, 0.0, 1.0); }
`
  const bakeFs = `#version 310 es
precision highp float;
uniform float uSeed;
in vec2 vUv;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() { o0 = vec4(vUv, uSeed, 1.0); o1 = vec4(1.0); }
`

  const shaders = {
    [W.computeWgslShaderKey(vs, fs)]: transpileGlslPairToWgsl(vs, fs),
    [W.computeWgslShaderKey(bakeVs, bakeFs)]: transpileGlslPairToWgsl(bakeVs, bakeFs),
  }

  const { device, canvas, stats } = createFakeGpuDevice()
  const scene = new W.WebScene()
  const renderer = new W.WebGpuRenderer(device, canvas, 'bgra8unorm', shaders)
  renderer.gfx.attach(scene)

  assert.equal(renderer.gfx.program('instProg', vs, fs), '')
  assert.equal(renderer.gfx.program('bakeProg', bakeVs, bakeFs), '')
  assert.match(renderer.gfx.program('missingProg', 'void main(){}', 'void main(){}'), /缺少预编译 WGSL/)

  // MRT 2 目标烘焙
  const bh = renderer.gfx.bakeBegin()
  renderer.gfx.uniform(bh, 'uSeed', 1, 0.75, 0, 0, 0)
  const bakedIds = renderer.gfx.bake(bh, 'bakeProg', 64, 64, 'rgba8,1,1,2,4;rgba16f,0,1,1,1', 0).split(',').map(Number)
  assert.equal(bakedIds.length, 2)
  assert.ok(scene.textures.get(bakedIds[0])?.gpu)

  // 实例对象绑定与后处理链
  const id = scene.spawn('quad', 'particles', 0)
  renderer.gfx.bind(id, 'instProg', 4, 0, 0)
  renderer.gfx.uniform(id, 'uTint', 4, 1, 0.5, 0.2, 1)
  assert.equal(renderer.gfx.instances(id, 3, 'aInst:4', new Float32Array(12).buffer), '')
  assert.equal(renderer.gfx.post(JSON.stringify({
    targets: [{ name: 'tmp', scale: 0.5 }],
    passes: [{ program: 'instProg', output: 'screen', inputs: [] }],
  })), '')

  stats.submits = 0
  stats.indexedDraws.length = 0
  renderer.render(scene, 640, 360, 1.0)
  assert.equal(stats.submits, 1)
  assert.ok(stats.indexedDraws.some((d) => d.inst === 3), '应执行 3 实例的自定义着色器绘制')

  const insp = JSON.parse(renderer.gfx.inspect())
  assert.equal(insp.backend, 'webgpu')
  assert.equal(insp.programs, 2)
  assert.equal(insp.baked, 2)
  assert.equal(insp.postPasses, 1)

  renderer.dispose()
})

test('GPURenderBundle 静态槽池：连续静止满 3 帧自动入池预录重放，颜色局部更新不重录，移动或增删触发拓扑失效', () => {
  const W = loadWebPot().web
  const { device, canvas, stats } = createFakeGpuDevice()
  const scene = new W.WebScene()
  const renderer = new W.WebGpuRenderer(device, canvas, 'bgra8unorm')

  const s1 = scene.spawn('cube', 'static1', 0)
  const s2 = scene.spawn('sphere', 'static2', 0)
  const dyn = scene.spawn('cube', 'mover', 0)
  scene.setVec(s1, 'position', -2, 0, 0)
  scene.setVec(s2, 'position', 2, 0, 0)

  // 前 3 帧尚未达到静止阈值，第 4 帧起 s1、s2 进入静态池并录制 GPURenderBundle；dyn 每帧移动保持动态
  for (let f = 0; f < 4; f++) {
    scene.setVec(dyn, 'position', 0, f * 0.5, 0)
    renderer.render(scene, 640, 360, f * 0.016)
  }
  assert.equal(stats.bundleEncodes, 1, '第 4 帧首次录制静态 GPURenderBundle')
  assert.equal(renderer.extraStats().bundleHits, 2, '2 个静态物体命中 RenderBundle')

  // 第 5 帧：相机移动且 s1 仅修改颜色标量 -> 局部更新 192B 槽位，不重录 GPURenderBundle！
  scene.setVec(W.CAMERA_ID, 'position', 1, 2, -9)
  scene.setColor(s1, 0.2, 0.8, 0.4, 1)
  scene.setVec(dyn, 'position', 0, 3, 0)
  const encBefore = stats.bundleEncodes
  renderer.render(scene, 640, 360, 0.08)
  assert.equal(stats.bundleEncodes, encBefore, '相机移动与颜色标量局部更新不应重录 GPURenderBundle')
  assert.equal(renderer.extraStats().bundleHits, 2)

  // 第 6 帧：s2 发生位姿移动 -> 退出静态槽池，触发 staticSceneVersion 递增并重录只含 s1 的 Bundle
  scene.setVec(s2, 'position', 5, 0, 0)
  renderer.render(scene, 640, 360, 0.1)
  assert.equal(stats.bundleEncodes, encBefore + 1, '静态物体移动应触发拓扑失效重录')
  assert.equal(renderer.extraStats().bundleHits, 1, '仅剩 s1 留在静态 Bundle 中')

  renderer.dispose()
})


