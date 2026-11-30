/**
 * Web 宿主的运行时着色器（004 第 20.2 节 web-3）：web/gfx.ts 的源码改写、输入解析、flags、实例布局、选灯与剔除，
 * 以及绑定表语义（用空实现的 WebGL 上下文，只验证 JS 侧行为）。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadWebPot } = require('./helpers')

const web = () => loadWebPot().web
const near = (a, b, eps = 1e-5) => Math.abs(a - b) <= eps

/** 空实现的 WebGL2：常量为 0，方法返回 {}（编译、链接都“成功”，没有活动 uniform） */
function fakeGL() {
  return new Proxy({}, {
    get(target, key) {
      if (key in target) return target[key]
      if (typeof key === 'string' && /^[A-Z][A-Z0-9_]*$/.test(key)) return 0
      if (key === 'getProgramParameter') return (_p, k) => (k === 0 ? true : 0)
      if (key === 'getActiveUniform') return () => null
      if (key === 'checkFramebufferStatus') return () => 0
      if (key === 'getParameter') return () => 8
      return () => ({})
    },
  })
}

function fakeCtx() {
  return { font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, textAlign: 'left', textBaseline: 'top', globalAlpha: 1,
    measureText: (t) => ({ width: t.length * 8 }), fillText() {}, fillRect() {}, strokeRect() {}, clearRect() {}, drawImage() {},
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, setTransform() {} }
}

function makeGfx() {
  const W = web()
  const gfx = new W.WebGfx(fakeGL(), { texture: () => null, white: {}, black: {} })
  return { W, gfx }
}

test('toGles300：去掉开头的 #version，换成 300 es 头、精度声明与 #line 1', () => {
  const W = web()
  const out = W.toGles300('#version 310 es\nprecision highp float;\nvoid main() {}\n')
  assert.ok(out.startsWith('#version 300 es\n'))
  assert.equal((out.match(/#version/g) || []).length, 1)
  assert.ok(out.includes('precision highp sampler2DArray;'))
  assert.ok(out.includes('precision highp samplerCubeShadow;'))
  assert.ok(out.includes('#line 1\nprecision highp float;\nvoid main() {}'))
  // 前面有空白也算开头；没有 #version 时直接加头
  assert.equal((W.toGles300('\n  #version 310 es\nx').match(/#version/g) || []).length, 1)
  assert.ok(W.toGles300('void main() {}').endsWith('#line 1\nvoid main() {}'))
})

test('parseInputs：只取 location 5-15，行尾 // pot:instance 为实例属性', () => {
  const W = web()
  const vs = [
    'layout(location = 0) in vec3 pot_Position;',
    'layout(location = 5) in vec4 aWave;',
    'layout( location=7 ) in vec2 aOffset; // pot:instance',
    'layout(location = 15) in float aLast;   //pot:instance',
    'layout(location = 16) in float aTooFar;',
  ].join('\n')
  const r = W.parseInputs(vs)
  assert.equal(r.names[0], undefined)
  assert.equal(r.names[5], 'aWave')
  assert.equal(r.instanced[5], false)
  assert.equal(r.names[7], 'aOffset')
  assert.equal(r.instanced[7], true)
  assert.equal(r.names[15], 'aLast')
  assert.equal(r.instanced[15], true)
  assert.equal(r.names.length, 16)
})

test('parseFlags：剔除、写深度、混合、关深度测试与带符号的多边形偏移', () => {
  const W = web()
  const f = W.parseFlags(2 | 4 | (3 << 3) | 128 | 256 | 512 | ((-2 & 0xff) << 16) | ((-1 & 0xff) << 24))
  assert.equal(f.cull, 2)
  assert.equal(f.depthWrite, true)
  assert.equal(f.blend, 3)
  assert.equal(f.noDepthTest, true)
  assert.equal(f.noFrustumCull, true)
  assert.equal(f.sceneDepth, true)
  assert.equal(f.offsetFactor, -2)
  assert.equal(f.offsetUnits, -1)
  const g = W.parseFlags(4 | (1 << 3) | (5 << 16) | (3 << 24))
  assert.equal(g.cull, 0)
  assert.equal(g.blend, 1)
  assert.equal(g.offsetFactor, 5)
  assert.equal(g.offsetUnits, 3)
  // 帧标志不在调用方掩码里
  assert.equal(W.USER_MASK & (W.F_FRONT_CCW | W.F_REVERSED_Z | W.F_NO_FRUSTUM_CULL | W.F_SCENE_DEPTH), 0)
  assert.equal((W.USER_MASK & 0xffff0000) >>> 0, 0xffff0000)
})

test('parseInstanceLayout：偏移按 float 累加，项数与分量越界报错', () => {
  const W = web()
  const l = W.parseInstanceLayout('aPos:3; aColor:4;aScale:1;')
  assert.deepEqual(l.items.map((i) => [i.name, i.comps, i.offset]), [['aPos', 3, 0], ['aColor', 4, 3], ['aScale', 1, 7]])
  assert.equal(l.floats, 8)
  assert.match(W.parseInstanceLayout('aPos:5'), /实例布局项无效：aPos:5/)
  assert.match(W.parseInstanceLayout('aPos'), /实例布局项无效/)
  assert.match(W.parseInstanceLayout(''), /实例布局应有 1 到 11 项/)
  assert.match(W.parseInstanceLayout(Array.from({ length: 12 }, (_, i) => `a${i}:1`).join(';')), /应有 1 到 11 项/)
})

test('frameLights 与 pickLights：去掉主光与暗灯，按包围盒距离过滤、按 lum/(d²+1) 排序并截断', () => {
  const W = web()
  const s = new W.WebScene()
  const sun = s.spawn('empty', 'sun', 0)
  s.light(sun, 'directional', 1, 1, 1, 1, 10)
  const a = s.spawn('empty', 'a', 0)
  s.light(a, 'point', 1, 1, 1, 1, 5)
  s.setVec(a, 'position', 3, 0, 0)
  const b = s.spawn('empty', 'b', 0)
  s.light(b, 'point', 4, 1, 0, 0, 20)
  s.setVec(b, 'position', 10, 0, 0)
  const dark = s.spawn('empty', 'dark', 0)
  s.light(dark, 'point', 0, 1, 1, 1, 5)
  const sp = s.spawn('empty', 'spot', 0)
  s.light(sp, 'spot', 1, 1, 1, 1, 8)
  s.lightOptions(sp, 60, 0)
  s.setVec(sp, 'position', 0, 5, 0)
  s.setVec(sp, 'rotation', 90, 0, 0)
  const lights = W.frameLights(s)
  assert.equal(lights.length, 3)
  const spot = lights.find((l) => l.pos[1] === 5)
  // forward 朝下，spot = −forward 朝上
  assert.ok(near(spot.spot[1], 1, 1e-4))
  const cosOuter = Math.cos((30 * Math.PI) / 180)
  const cosInner = Math.cos((24 * Math.PI) / 180)
  const inv = 1 / (cosInner - cosOuter)
  assert.ok(near(spot.atten[0], inv, 1e-3))
  assert.ok(near(spot.atten[1], -cosOuter * inv, 1e-3))
  const pa = lights.find((l) => l.pos[0] === 3)
  assert.deepEqual(pa.spot, [0, 0, 1])
  assert.deepEqual(pa.atten, [0, 1])
  // 单位立方体在原点：a 距 2.5（<5）、b 距 9.5（<20）、spot 距 4.5（<8）
  const picked = W.pickLights(lights, [-0.5, -0.5, -0.5], [0.5, 0.5, 0.5])
  assert.equal(picked.length, 3)
  // a：lum 1/(6.25+1)；spot：1/(20.25+1)；b：0.2126·4/(90.25+1)
  assert.equal(lights[picked[0]].pos[0], 3)
  assert.equal(lights[picked[2]].pos[0], 10)
  // 远处的盒子只剩 b
  const far = W.pickLights(lights, [14, -0.5, -0.5], [15, 0.5, 0.5])
  assert.deepEqual(far.map((i) => lights[i].pos[0]), [10])
  assert.equal(W.pickLights(lights, [-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], 2).length, 2)
})

test('worldBounds 与 boundsVisible：旋转缩放后的包围盒，视锥外整体剔除', () => {
  const W = web()
  const m = W.composeTRS([10, 0, 0], W.eulerToQuaternion(0, 90, 0), [2, 1, 1])
  const min = [0, 0, 0], max = [0, 0, 0]
  W.worldBounds(m, [-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], min, max)
  assert.ok(near(min[0], 9.5) && near(max[0], 10.5))
  assert.ok(near(min[2], -1) && near(max[2], 1))
  const view = W.viewFromCamera(W.composeTRS([0, 0, -10], [0, 0, 0, 1], [1, 1, 1]))
  const vp = W.multiply(W.perspective(60, 1, 0.3, 100), view)
  assert.equal(W.boundsVisible(vp, [-1, -1, -1], [1, 1, 1]), true)
  assert.equal(W.boundsVisible(vp, [-1, -1, -30], [1, 1, -20]), false)
  assert.equal(W.boundsVisible(vp, [200, -1, -1], [201, 1, 1]), false)
  // 跨越近平面的大盒子仍可见
  assert.equal(W.boundsVisible(vp, [-50, -50, -50], [50, 50, 50]), true)
})

test('WebGfx 绑定表：Bind 保留 uniform 与贴图，空程序解除；实例的错误信息；bound/casts', () => {
  const { gfx } = makeGfx()
  assert.equal(gfx.instances(5, 1, 'a:1', new Float32Array(1).buffer), '实体没有绑定运行时着色器，先调用 shader()')
  gfx.uniform(5, 'uX', 1, 1, 0, 0, 0) // 没绑定时忽略
  assert.equal(gfx.bound(5), false)
  gfx.bind(5, 'water', 4, 0, 1)
  gfx.uniform(5, 'uColor', 4, 0.1, 0.2, 0.3, 1)
  gfx.uniformArray(5, 'uWaves', new Float32Array([1, 2, 3, 4, 5, 6]).buffer)
  gfx.texture(5, 'uNoise', 7)
  gfx.bind(5, 'water2', 4 | (1 << 3), 1, 1)
  const b = gfx.find(5)
  assert.equal(b.program, 'water2')
  assert.equal(b.queue, 1)
  assert.deepEqual([...b.uniforms.get('uColor')].map((v) => Math.round(v * 10) / 10), [0.1, 0.2, 0.3, 1])
  assert.deepEqual([...b.uniforms.get('uWaves')], [1, 2, 3, 4, 5, 6])
  assert.equal(b.textures.get('uNoise'), 7)
  gfx.texture(5, 'uNoise', 0)
  assert.equal(b.textures.has('uNoise'), false)
  assert.equal(gfx.bound(5), true)
  assert.equal(gfx.casts(5), true)

  assert.match(gfx.instances(5, 2, 'aPos:3;aBad:9', new Float32Array(8).buffer), /实例布局项无效：aBad:9/)
  assert.equal(gfx.instances(5, 2, 'aPos:3;aScale:1', new Float32Array(7).buffer), '实例数据长度不足：需要 8 个 float')
  assert.equal(gfx.instances(5, 2, 'aPos:3;aScale:1', new Float32Array(8).buffer), '')
  assert.equal(b.inst.count, 2)
  assert.equal(b.inst.layout.floats, 4)
  // 有实例时不投射阴影
  assert.equal(gfx.casts(5), false)
  assert.equal(gfx.instances(5, 0, '', new ArrayBuffer(0)), '')
  assert.equal(b.inst, null)
  assert.equal(gfx.casts(5), true)
  gfx.bind(5, 'water2', 4, 0, 0)
  assert.equal(gfx.casts(5), false)

  gfx.bind(5, '', 0, 0, 0)
  assert.equal(gfx.bound(5), false)
})

test('WebGfx.program：同源码复用；编译失败带 [vertex]/[fragment] 前缀', () => {
  const { gfx } = makeGfx()
  assert.equal(gfx.program('p', 'void main(){}', 'void main(){}'), '')
  assert.equal(gfx.program('p', 'void main(){}', 'void main(){}'), '')
  const W = web()
  const gl = fakeGL()
  const bad = new Proxy(gl, {
    get(t, k) {
      if (k === 'getShaderParameter') return () => false
      if (k === 'getShaderInfoLog') return () => "ERROR: 2:3: 'x' : undeclared identifier\n"
      return t[k]
    },
  })
  const g2 = new W.WebGfx(bad, { texture: () => null, white: {}, black: {} })
  const err = g2.program('q', 'v', 'f')
  assert.equal(err, "[vertex] ERROR: 2:3: 'x' : undeclared identifier\n[fragment] ERROR: 2:3: 'x' : undeclared identifier")
})

test('Web 宿主：传入 gfx 时 gfxBackend 为 webgl2，调用转给 WebGfx；不传时为空串', () => {
  const W = web()
  const ui = new W.WebUI(fakeCtx())
  const platform = { screen: () => [800, 600], focused: () => true, cursor() {}, cursorLocked: () => false }
  const plain = W.createWebHost({ files: {}, ui, platform, log() {} })
  assert.equal(plain.engine.gfxBackend(), '')
  assert.match(plain.engine.gfxUnsupported(), /WebGL2/)
  const { gfx } = makeGfx()
  const host = W.createWebHost({ files: {}, ui, platform, log() {}, gfx })
  const e = host.engine
  assert.equal(e.gfxBackend(), 'webgl2')
  assert.equal(e.gfxUnsupported(), '')
  assert.equal(gfx.scene, host.scene)
  const id = e.spawn('cube', 'c', 0)
  e.gfxBind(id, 'p', 4, 0, 1)
  e.gfxUniform(id, 'u', 1, 2, 0, 0, 0)
  assert.equal(gfx.find(id).uniforms.get('u')[0], 2)
  assert.equal(e.gfxProgram('p', 'void main(){}', 'void main(){}'), '')
  assert.equal(e.gfxInstances(id, 1, 'a:2', new Float32Array(2).buffer), '')
  const bk = e.gfxBakeBegin()
  assert.ok(bk < 0)
  assert.match(e.gfxBake(bk, 'p', 2, 2, 'rgba8', 0), /^\d+$/)
  assert.equal(host.unsupported.size, 0)
  // 粒子由运行时用 gfx 实例绘制（004 第 21.5 节），宿主不再实现 burst
  assert.equal(host.particles, undefined)
  e.burst('{"pos":[0,0,0]}')
  assert.deepEqual([...host.unsupported], ['burst'])
})

test('parseTargets：格式、mip、wrap、filter、aniso 的缺省与退化（同 PotGfx.Bake）', () => {
  const W = web()
  assert.deepEqual(W.parseTargets('rgba8,1,0,2,8'), [{ format: 'rgba8', mip: true, clamp: false, filter: 2, aniso: 8 }])
  // 空项忽略；格式去空白；filter 缺省为三线性，没有 mip 时退成双线性；aniso 缺省 1
  assert.deepEqual(W.parseTargets(' srgb ,0,1;;r8'), [
    { format: 'srgb', mip: false, clamp: true, filter: 1, aniso: 1 },
    { format: 'r8', mip: false, clamp: false, filter: 1, aniso: 1 },
  ])
  assert.deepEqual(W.parseTargets('rgba16f,1,0,1,x')[0], { format: 'rgba16f', mip: true, clamp: false, filter: 1, aniso: 1 })
  assert.equal(W.parseTargets('rgba8,1,0,0')[0].filter, 0)
  assert.equal(W.parseTargets('rgba8,1,0,2, 4 ')[0].aniso, 4)
  assert.equal(W.parseTargets(''), '目标数应为 1 到 8')
  assert.equal(W.parseTargets(Array(9).fill('rgba8').join(';')), '目标数应为 1 到 8')
})

test('WebGfx.bake：句柄、程序、尺寸、目标数校验；成功时登记 GPU 贴图，销毁后下一帧回收', () => {
  const W = web()
  const deleted = []
  const gl = new Proxy(fakeGL(), { get: (t, k) => (k === 'deleteTexture' ? (x) => deleted.push(x) : t[k]) })
  const gfx = new W.WebGfx(gl, { texture: () => null, white: {}, black: {} })
  const scene = new W.WebScene()
  gfx.attach(scene)
  assert.equal(gfx.bake(-99, 'p', 4, 4, 'rgba8', 0), '!无效的烘焙句柄')
  let id = gfx.bakeBegin()
  assert.equal(id, -1)
  assert.equal(gfx.bake(id, 'nope', 4, 4, 'rgba8', 0), '!程序不存在：nope')
  // 句柄用过即失效（出错也一样）
  assert.equal(gfx.bake(id, 'nope', 4, 4, 'rgba8', 0), '!无效的烘焙句柄')
  assert.equal(gfx.program('p', 'void main(){}', 'void main(){}'), '')
  assert.equal(gfx.bake(gfx.bakeBegin(), 'p', 0, 4, 'rgba8', 0), '!尺寸无效：0x4')
  assert.equal(gfx.bake(gfx.bakeBegin(), 'p', 4, 9000, 'rgba8', 0), '!尺寸无效：4x9000')
  assert.equal(gfx.bake(gfx.bakeBegin(), 'p', 4, 4, ';', 0), '!目标数应为 1 到 8')
  id = gfx.bakeBegin()
  assert.equal(id, -5)
  gfx.uniform(id, 'uK', 1, 2, 0, 0, 0)
  const ids = gfx.bake(id, 'p', 8, 4, 'rgba16f,1,1,2,4;r8,0,0,0', 0).split(',').map(Number)
  assert.equal(ids.length, 2)
  assert.equal(gfx.find(id), undefined)
  const t0 = scene.textures.get(ids[0])
  assert.ok(t0.gpu)
  assert.deepEqual([t0.width, t0.height, t0.mipmaps, t0.wrap, t0.filter, t0.aniso], [8, 4, true, 1, 2, 4])
  const t1 = scene.textures.get(ids[1])
  assert.deepEqual([t1.mipmaps, t1.wrap, t1.filter], [false, 0, 0])
  scene.textures.destroy(ids[0])
  gfx.beginFrame(0)
  assert.deepEqual(deleted, [t0.gpu])
  gfx.beginFrame(0.1)
  assert.equal(deleted.length, 1)
})

test('parsePost：缺省值与错误文字（同 PotGfx.Post）', () => {
  const W = web()
  const r = W.parsePost(JSON.stringify({
    targets: [{ name: 'a' }, { name: 'h', width: 64, height: 32.7, history: 1, format: 'rgba8', filter: 0 }],
    passes: [{ program: 'p', output: 'a', inputs: ['uScene=scene', 'uDepth=depth'] }, { program: 'q', output: 'screen', inputs: ['uA=a', 'uH=h'], bind: 3, blend: 1 }],
    shared: 7, stage: 1,
  }))
  assert.deepEqual(r.cfg.targets[0], { name: 'a', width: 0, height: 0, scale: 1, format: 'rgba16f', filter: 1, history: 0 })
  assert.deepEqual(r.cfg.targets[1], { name: 'h', width: 64, height: 32, scale: 1, format: 'rgba8', filter: 0, history: 1 })
  assert.deepEqual(r.cfg.passes[0], { program: 'p', output: 'a', inputs: ['uScene=scene', 'uDepth=depth'], bind: 0, blend: 0 })
  assert.deepEqual([r.cfg.passes[1].bind, r.cfg.passes[1].blend, r.cfg.shared, r.cfg.stage], [3, 1, 7, 1])
  assert.deepEqual(r.inputs, [[['uScene', 'scene'], ['uDepth', 'depth']], [['uA', 'a'], ['uH', 'h']]])
  assert.equal(W.parsePost('{"passes":[{"output":"screen"}]}').cfg.stage, 0)

  assert.match(W.parsePost('{'), /^后处理链 JSON 无效：/)
  assert.equal(W.parsePost('{}'), '后处理链没有 pass')
  assert.equal(W.parsePost('{"passes":[]}'), '后处理链没有 pass')
  for (const n of ['', 'scene', 'depth', 'screen']) {
    assert.equal(W.parsePost(JSON.stringify({ targets: [{ name: n }], passes: [{ output: 'screen' }] })), '目标名无效：' + n)
  }
  assert.equal(W.parsePost('{"passes":[{"output":"screen"},{"output":"x"}]}'), 'pass 1 的输出目标不存在：x')
  assert.equal(W.parsePost('{"passes":[{"output":"screen","inputs":["=scene"]}]}'), 'pass 0 的输入格式应为 uniform=目标：=scene')
  assert.equal(W.parsePost('{"passes":[{"output":"screen","inputs":["uX"]}]}'), 'pass 0 的输入格式应为 uniform=目标：uX')
  assert.equal(W.parsePost('{"passes":[{"output":"screen","inputs":["uX=nope"]}]}'), 'pass 0 的输入目标不存在：nope')
})

test('postTargetSize：定值优先，否则按 scale 四舍五入且至少 1', () => {
  const W = web()
  const t = (width, height, scale) => ({ name: 't', width, height, scale, format: 'rgba8', filter: 1, history: 0 })
  assert.deepEqual(W.postTargetSize(t(0, 0, 1), 800, 600), [800, 600])
  assert.deepEqual(W.postTargetSize(t(0, 0, 0.5), 801, 601), [401, 301])
  assert.deepEqual(W.postTargetSize(t(128, 0, 0.25), 800, 600), [128, 150])
  assert.deepEqual(W.postTargetSize(t(0, 0, 0), 800, 600), [1, 1])
})

test('WebGfx.post：替换与空串关闭、postStage、postEnable 越界与 fresh、wantsDepth', () => {
  const { gfx } = makeGfx()
  assert.equal(gfx.postStage(), -1)
  assert.equal(gfx.postEnable(0, false), '当前没有后处理链')
  assert.equal(gfx.post('{"passes":[]}'), '后处理链没有 pass')
  assert.equal(gfx.postStage(), -1)
  const json = JSON.stringify({
    targets: [{ name: 'a' }, { name: 'h', history: 1 }],
    passes: [{ program: 'p', output: 'a', inputs: ['uD=depth'] }, { program: 'p', output: 'h' }, { program: 'p', output: 'screen', inputs: ['uA=a'] }],
  })
  assert.equal(gfx.post(json), '')
  assert.equal(gfx.postStage(), 0)
  const c = gfx.chain
  assert.equal(c.targets.get('a').fresh, true)
  c.targets.get('a').fresh = false
  c.targets.get('h').fresh = false
  assert.equal(gfx.postEnable(3, false), 'pass 下标越界：3')
  assert.equal(gfx.postEnable(-1, false), 'pass 下标越界：-1')
  assert.equal(gfx.wantsDepth(), true)
  // 关闭写普通目标的 pass：目标重新清成透明黑；history 目标保留
  assert.equal(gfx.postEnable(0, false), '')
  assert.equal(c.targets.get('a').fresh, true)
  assert.equal(gfx.wantsDepth(), false)
  assert.equal(gfx.postEnable(1, false), '')
  assert.equal(c.targets.get('h').fresh, false)
  assert.equal(gfx.postEnable(0, true), '')
  assert.deepEqual(c.disabled, [false, true, false])
  assert.equal(gfx.post('{"stage":1,"passes":[{"output":"screen"}]}'), '')
  assert.equal(gfx.postStage(), 1)
  assert.equal(gfx.wantsDepth(), false)
  assert.equal(gfx.post(''), '')
  assert.equal(gfx.postStage(), -1)
  assert.equal(gfx.chain, null)

  // 透明队列的程序采样 pot_SceneDepth 时也要深度拷贝；不透明队列与烘焙句柄不算
  assert.equal(gfx.program('w', 'void main(){}', 'void main(){}'), '')
  gfx.programs.get('w').samplers.push({ name: 'pot_SceneDepth' })
  gfx.bind(9, 'w', 4, 0, 0)
  assert.equal(gfx.wantsDepth(), false)
  gfx.bind(9, 'w', 4, 1, 0)
  assert.equal(gfx.wantsDepth(), true)
  gfx.bind(9, '', 0, 0, 0)
  assert.equal(gfx.wantsDepth(), false)
})

test('Web 宿主：gfxPost / gfxPostEnable 转给 WebGfx', () => {
  const W = web()
  const ui = new W.WebUI(fakeCtx())
  const platform = { screen: () => [800, 600], focused: () => true, cursor() {}, cursorLocked: () => false }
  const { gfx } = makeGfx()
  const e = W.createWebHost({ files: {}, ui, platform, log() {}, gfx }).engine
  assert.equal(e.gfxPostEnable(0, true), '当前没有后处理链')
  assert.equal(e.gfxPost('{"passes":[{"output":"screen"}]}'), '')
  assert.equal(gfx.postStage(), 0)
  assert.equal(e.gfxPostEnable(0, 0), '')
  assert.deepEqual(gfx.chain.disabled, [true])
  assert.equal(e.gfxPost(''), '')
  assert.equal(gfx.postStage(), -1)
})
