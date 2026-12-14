/**
 * Web 宿主的渲染配置（004 第 20.3 节 web-3）：web/render.ts 照 PotRender.Configure 的分发、局部覆盖与缺省值，
 * 以及天空球谐（CPU 版天空辐射）。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadWebPot } = require('./helpers')

const web = () => loadWebPot().web
const near = (a, b, eps = 1e-5) => Math.abs(a - b) <= eps

test('configure：未知 kind、JSON 解析失败、refresh', () => {
  const r = new (web().WebRenderConfig)()
  assert.equal(r.configure('what', '{}'), '未知的渲染配置：what')
  assert.match(r.configure('sky', '{oops'), /^JSON 解析失败：/)
  assert.equal(r.sky, null)
  const v = r.envVersion
  assert.equal(r.configure('refresh', ''), '')
  assert.equal(r.envVersion, v + 1)
})

test('sky：首次用 PotSky 缺省值，缺省字段保持，颜色不足 3 个分量用回退色', () => {
  const W = web()
  const r = new W.WebRenderConfig()
  r.configure('sky', '{}')
  assert.deepEqual(r.sky, W.defaultSky())
  // 缺省 reflection（-1）也建探针，大小 128
  assert.deepEqual(r.probe, { size: 128 })
  r.configure('sky', JSON.stringify({ zenith: [0.1, 0.2, 0.3], clouds: 0.2 }))
  assert.deepEqual(r.sky.zenith, [0.1, 0.2, 0.3, 1])
  assert.equal(r.sky.clouds, 0.2)
  assert.equal(r.sky.sunSize, 0.02)
  r.configure('sky', JSON.stringify({ zenith: [1], horizon: [], ground: [0], cloudColor: [0, 0], horizonAway: [1, 2] }))
  assert.deepEqual(r.sky.zenith, [0, 0, 1, 1])
  assert.deepEqual(r.sky.horizon, [1, 1, 1, 1])
  assert.deepEqual(r.sky.horizonAway, [1, 1, 1, 1])
  assert.deepEqual(r.sky.ground, [0.5, 0.5, 0.5, 1])
  assert.deepEqual(r.sky.cloudColor, [0.5, 0.5, 0.5, 1])
  // sun 存成线性 HDR（PotScene.HdrToLinear）：最大分量 m > 1 时除以 m 解码再乘回 m
  r.configure('sky', JSON.stringify({ sun: [2, 1, 0] }))
  assert.ok(near(r.sky.sun[0], 2) && near(r.sky.sun[1], 2 * W.srgbToLinear(0.5)) && r.sky.sun[2] === 0)
  r.configure('sky', JSON.stringify({ sun: [22, 22 * 0.82, 22 * 0.6] }))
  assert.ok(near(r.sky.sun[0], 22) && near(r.sky.sun[1], 22 * W.srgbToLinear(0.82)) && near(r.sky.sun[2], 22 * W.srgbToLinear(0.6)))
  // 不大于 1 时逐分量 sRGB 解码；缺省值是着色器属性，按 Color.linear（大于 1 走 2.2 次幂）
  assert.deepEqual(W.hdrColorToLinear(1, 0.5, 0), [1, W.srgbToLinear(0.5), 0])
  assert.ok(near(W.defaultSky().sun[0], Math.pow(4, 2.2)))
})

test('sky：探针尺寸取 2 的幂并夹到 16..1024，reflection 0 销毁；ambient 与反射强度', () => {
  const W = web()
  const r = new W.WebRenderConfig()
  let amb = 0
  let ri = -1
  r.onSkyAmbient = () => amb++
  r.onReflectionIntensity = (v) => (ri = v)
  r.configure('sky', JSON.stringify({ reflectionSize: 100 }))
  assert.deepEqual(r.probe, { size: 128 })
  r.configure('sky', JSON.stringify({ reflectionSize: 5000 }))
  assert.deepEqual(r.probe, { size: 1024 })
  r.configure('sky', JSON.stringify({ reflectionSize: 3 }))
  assert.deepEqual(r.probe, { size: 16 })
  r.configure('sky', JSON.stringify({ reflection: 0 }))
  assert.equal(r.probe, null)
  assert.equal(amb, 0)
  r.configure('sky', JSON.stringify({ ambient: 1, reflectionIntensity: 3 }))
  assert.equal(amb, 1)
  assert.equal(ri, 1)
  assert.ok(r.skyAmbient)
  // ambient 保持：下次 sky 仍设环境光
  r.configure('sky', '{}')
  assert.equal(amb, 2)
  assert.equal(W.closestPowerOfTwo(48), 64)
  assert.equal(W.closestPowerOfTwo(40), 32)
})

test('fog：颜色与密度写进 scene.env.fog（与 scene.fog 共用），高度、基准、太阳散射留在 render.fog', () => {
  const s = new (web().WebScene)()
  assert.equal(s.render.configure('fog', JSON.stringify({ color: [0.2, 0.3, 0.4], density: 0.05, height: 0.3, base: 2, sun: 0.5 })), '')
  assert.deepEqual([...s.env.fog.color].slice(0, 3), [0.2, 0.3, 0.4])
  assert.equal(s.env.fog.density, 0.05)
  assert.deepEqual(s.render.fog, { height: 0.3, base: 2, sun: 0.5 })
  s.render.configure('fog', JSON.stringify({ density: -1, height: -2 }))
  assert.deepEqual([...s.env.fog.color].slice(0, 3), [0.2, 0.3, 0.4])
  assert.equal(s.env.fog.density, 0)
  assert.equal(s.render.fog.height, 0)
  assert.equal(s.render.fog.base, 2)
})

test('sky：ambient 把环境光改为天空，reflectionIntensity 写入 env.ambient.reflection', () => {
  const s = new (web().WebScene)()
  s.render.configure('sky', JSON.stringify({ ambient: 1, reflectionIntensity: 0.4 }))
  assert.equal(s.env.ambient.mode, 'sky')
  assert.equal(s.env.ambient.reflection, 0.4)
})

test('weather：只记湿润、积水、波纹（夹到 0..1），雨丝参数由运行时绘制、宿主忽略', () => {
  const r = new (web().WebRenderConfig)()
  r.configure('weather', JSON.stringify({ wetness: 2, puddles: -1 }))
  assert.equal(r.wetness, 1)
  assert.equal(r.puddles, 0)
  r.configure('weather', JSON.stringify({ rain: 0.5, wind: [3, 1], speed: 20, drops: 10 }))
  assert.equal(r.rain, 0.5)
  assert.equal(r.rainCfg, undefined)
  r.configure('weather', JSON.stringify({ wetness: 0.2 }))
  assert.equal(r.rain, 0.5, '没给 rain 不变')
  r.configure('weather', JSON.stringify({ rain: 3 }))
  assert.equal(r.rain, 1)
})

test('reflection：启用、局部覆盖、scale 夹取与禁用', () => {
  const r = new (web().WebRenderConfig)()
  r.configure('reflection', JSON.stringify({ height: 0.1, shadows: 1 }))
  assert.deepEqual(r.planar, { enabled: true, height: 0.1, scale: 0.5, exclude: 0, shadows: true })
  r.configure('reflection', JSON.stringify({ scale: 5, exclude: 4 }))
  assert.deepEqual(r.planar, { enabled: true, height: 0.1, scale: 1, exclude: 4, shadows: true })
  r.configure('reflection', JSON.stringify({ enabled: 0 }))
  assert.equal(r.planar.enabled, false)
  assert.equal(r.planar.shadows, false)
  // 重新启用时 shadows 缺省 false
  r.configure('reflection', '{}')
  assert.equal(r.planar.enabled, true)
  assert.equal(r.planar.shadows, false)
  r.configure('reflection', JSON.stringify({ scale: 0 }))
  assert.equal(r.planar.enabled, false)
})

test('quality：夹取，冷重启不复位', () => {
  const r = new (web().WebRenderConfig)()
  r.configure('quality', JSON.stringify({ renderScale: 9, msaa: 3, cascades: 7, shadowResolution: 1000, hdr: 0, shadowDistance: -5 }))
  assert.deepEqual(r.quality, { renderScale: 2, shadowDistance: 0, msaa: 2, hdr: false, cascades: 4, shadowResolution: 1024 })
  r.configure('quality', JSON.stringify({ renderScale: 0.1, msaa: 16 }))
  assert.equal(r.quality.renderScale, 0.25)
  assert.equal(r.quality.msaa, 8)
  r.reset()
  assert.equal(r.quality.msaa, 8)
})

test('post：Web 宿主只保存 SSAO 参数（调色等由运行时 gfx 链实现），冷重启后复位', () => {
  const r = new (web().WebRenderConfig)()
  assert.deepEqual(r.post, { ao: 1.6, aoRadius: 0.035, aoDirect: 0.25 })
  r.configure('post', JSON.stringify({ enabled: 0, exposure: 0.5, ao: 0.5, aoRadius: 0.1 }))
  assert.deepEqual(r.post, { ao: 0.5, aoRadius: 0.1, aoDirect: 0.25 })
  r.configure('post', JSON.stringify({ ao: -1, aoDirect: 0.5 }))
  assert.equal(r.post.ao, 0)
  assert.equal(r.post.aoRadius, 0.1)
  assert.equal(r.post.aoDirect, 0.5)
  r.reset()
  assert.deepEqual(r.post, { ao: 1.6, aoRadius: 0.035, aoDirect: 0.25 })
})

test('reset：天空、探针、天气、平面反射复位，envVersion 加一', () => {
  const r = new (web().WebRenderConfig)()
  r.configure('sky', JSON.stringify({ ambient: 1 }))
  r.configure('fog', JSON.stringify({ height: 1 }))
  r.configure('weather', JSON.stringify({ rain: 1, wetness: 1 }))
  r.configure('reflection', '{}')
  const v = r.envVersion
  r.reset()
  assert.equal(r.sky, null)
  assert.equal(r.probe, null)
  assert.equal(r.skyAmbient, false)
  assert.equal(r.fog.height, 0)
  assert.equal(r.wetness, 0)
  assert.equal(r.rain, 0)
  assert.equal(r.planar.enabled, false)
  assert.equal(r.envVersion, v + 1)
})

test('skySH：常量天空的球谐环境光等于该常量，evalSH 各方向一致', () => {
  const W = web()
  const sky = W.defaultSky()
  const c = [0.5, 0.5, 0.5, 1]
  sky.zenith = c
  sky.horizon = c
  sky.horizonAway = c
  sky.ground = c
  sky.clouds = 0
  sky.sunGlow = 0
  sky.sun = [0, 0, 0]
  const inp = { sky, sunDir: [0, 1, 0], fogColor: [0, 0, 0], fogDensity: 0, fogSun: 0, sunColor: [0, 0, 0], time: 0 }
  const L = W.srgbToLinear(0.5)
  const one = W.skyRadiance(inp, 0.3, 0.5, -0.2)
  assert.ok(near(one[0], L, 1e-6), String(one))
  const sh = W.skySH(inp)
  for (const d of [[0, 1, 0], [0, -1, 0], [1, 0, 0], [0, 0, -1], [0.6, 0.0, 0.8]]) {
    const e = W.evalSH(sh, d[0], d[1], d[2])
    for (let i = 0; i < 3; i++) assert.ok(near(e[i], L, 2e-3), `${d} → ${e}`)
  }
})

test('skySH：天顶亮、地面暗时向上的环境光更亮', () => {
  const W = web()
  const sky = W.defaultSky()
  sky.zenith = [1, 1, 1, 1]
  sky.horizon = sky.horizonAway = [0.5, 0.5, 0.5, 1]
  sky.ground = [0, 0, 0, 1]
  sky.clouds = 0
  const inp = { sky, sunDir: [0, 1, 0], fogColor: [0, 0, 0], fogDensity: 0, fogSun: 0, sunColor: [0, 0, 0], time: 0 }
  const sh = W.skySH(inp)
  assert.ok(W.evalSH(sh, 0, 1, 0)[0] > W.evalSH(sh, 0, -1, 0)[0] + 0.2)
})

test('web 宿主：engine.render 交给 scene.render，冷重启复位', () => {
  const W = web()
  const host = W.createWebHost({
    files: { 'manifest.json': '{"id":"t"}' },
    ui: { submit() {}, measure: () => [0, 0] },
    platform: { screen: () => [1, 1], focused: () => true, cursor() {}, cursorLocked: () => false },
  })
  assert.equal(host.engine.render('sky', '{"clouds":0.1}'), '')
  assert.equal(host.scene.render.sky.clouds, 0.1)
  assert.equal(host.engine.render('nope', '{}'), '未知的渲染配置：nope')
  assert.equal(host.unsupported.has('render'), false)
  host.scene.clear()
  assert.equal(host.scene.render.sky, null)
})

test('平面反射：镜像相机（位置关于 y = h 镜像、正常旋转、左右翻转）与斜裁剪近平面', () => {
  const W = web()
  // 相机在 (1, 3, 2)，绕 X 轴俯 30°（Unity：forward = (0, −sin, cos)）
  const a = Math.PI / 6, c = Math.cos(a), s = Math.sin(a)
  const world = new Float32Array([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 1, 3, 2, 1])
  const m = W.mirrorCamera(world, 0.5)
  assert.deepEqual([m[12], m[13], m[14]], [1, -2, 2])
  // forward、up 的 y 取反，右轴 = −镜像右轴
  assert.ok(near(m[8], 0) && near(m[9], s) && near(m[10], c))
  assert.ok(near(m[4], 0) && near(m[5], -c) && near(m[6], s))
  assert.ok(near(m[0], -1) && near(m[1], 0) && near(m[2], 0))
  // 行列式为 +1（正常旋转）
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5])
  assert.ok(near(det, 1))

  const view = W.viewFromCamera(m)
  const plane = W.viewPlaneY(view, 0.5)
  const proj = W.perspective(60, 16 / 9, 0.1, 500)
  const ob = W.obliqueProjection(proj, plane)
  const clip = (p) => {
    const v = [0, 1, 2, 3].map((r) => view[r] * p[0] + view[4 + r] * p[1] + view[8 + r] * p[2] + view[12 + r])
    const q = [0, 1, 2, 3].map((r) => ob[r] * v[0] + ob[4 + r] * v[1] + ob[8 + r] * v[2] + ob[12 + r] * v[3])
    return q[2] / q[3]
  }
  // 平面上、相机前方的点落在近平面（ndc z = −1）；平面上方可见，下方被裁掉
  assert.ok(near(clip([1, 0.5, 8]), -1, 1e-3), String(clip([1, 0.5, 8])))
  const above = clip([1, 1.5, 8])
  assert.ok(above > -1 && above < 1, String(above))
  assert.ok(clip([1, 0.2, 8]) < -1)
  // 相机在平面负侧
  assert.ok(plane[3] < 0)
})

test('移动端上限：设备判断、URL 覆盖、生效画质与平面反射', () => {
  const W = web()
  assert.equal(W.isMobileDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), true)
  assert.equal(W.isMobileDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8)'), true)
  assert.equal(W.isMobileDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0), false)
  // iPadOS 伪装成 Mac，靠多点触控区分
  assert.equal(W.isMobileDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5), true)
  assert.equal(W.isMobileDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), false)

  assert.deepEqual(W.readMobileCaps('', true), {
    enabled: true, cascades: 2, msaa: 1, planarScale: 0.25, planarEvery: 2,
    shadowResolution: 0, pixelRatio: 2, degradeFloor: 0, fps: 30,
  })
  assert.equal(W.readMobileCaps('', false).enabled, false)
  assert.equal(W.readMobileCaps('?potMobileCaps=1', false).enabled, true)
  assert.equal(W.readMobileCaps('?potMobileCaps=0', true).enabled, false)
  const o = W.readMobileCaps('?potMobileCascades=9&potMobileMsaa=4&potMobilePlanar=0&potMobilePlanarEvery=x', true)
  assert.deepEqual([o.cascades, o.msaa, o.planarScale, o.planarEvery], [4, 4, 0, 2])
  const o2 = W.readMobileCaps('?potMobileShadowRes=4096&potMobilePixelRatio=3&potDegrade=0', true)
  assert.deepEqual([o2.shadowResolution, o2.pixelRatio, o2.degradeFloor], [4096, 3, 0])
  // 上限不能超过合理范围
  const o3 = W.readMobileCaps('?potMobileShadowRes=99999&potMobilePixelRatio=-1&potDegrade=9', true)
  assert.deepEqual([o3.shadowResolution, o3.pixelRatio, o3.degradeFloor], [4096, 0, 3])
  // 帧率上限：缺省 30，potMobileFps=0 不限
  assert.equal(W.readMobileCaps('?potMobileFps=0', true).fps, 0)
  assert.equal(W.readMobileCaps('?potMobileFps=60', true).fps, 60)

  // 桌面：画质与倒影原样
  const r = new W.WebRenderConfig()
  r.configure('quality', JSON.stringify({ msaa: 4, cascades: 4 }))
  r.configure('reflection', JSON.stringify({ height: 0, scale: 0.5, shadows: 1 }))
  let e = r.effectiveQuality()
  assert.deepEqual([e.cascades, e.msaa, r.planarScale, r.planarShadows, r.planarEvery], [4, 4, 0.5, true, 1])
  // 桌面没有像素比与阴影分辨率上限
  assert.equal(r.pixelRatioCap, Infinity)
  assert.equal(e.shadowResolution, 4096)
  // 移动端：级联 2、MSAA 1、倒影 0.25、不画阴影、隔帧、像素比 2（与 App 一致）；阴影图不另限；quality 本身不改
  r.caps = W.mobileCaps(true)
  e = r.effectiveQuality()
  assert.deepEqual([e.cascades, e.msaa, r.planarScale, r.planarShadows, r.planarEvery], [2, 1, 0.25, false, 2])
  assert.equal(e.shadowResolution, 4096)
  assert.equal(r.pixelRatioCap, 2)
  // 以下验证降载分级本身（缺省关闭，用 potMobileShadowRes / potDegrade 打开）
  r.caps.shadowResolution = 1024
  assert.equal(r.quality.msaa, 4)
  assert.equal(r.quality.cascades, 4)
  assert.equal(r.quality.shadowResolution, 4096)
  // 降载 1 级：先关倒影
  r.degrade = 1
  assert.equal(r.planarScale, 0)
  assert.equal(r.effectiveQuality().cascades, 2)
  // 降载 2 级：级联减半、阴影图减半
  r.degrade = 2
  e = r.effectiveQuality()
  assert.deepEqual([e.cascades, e.shadowResolution], [1, 512])
  assert.equal(r.pixelRatioCap, 2)
  // 降载 3 级：阴影距离、渲染缩放一起降
  r.degrade = 3
  e = r.effectiveQuality()
  assert.equal(e.renderScale, 0.75)
  assert.equal(e.shadowDistance, 140 * 0.7)
  r.degrade = 0
  // 档位比上限低时取档位
  r.configure('quality', JSON.stringify({ cascades: 1 }))
  assert.equal(r.effectiveQuality().cascades, 1)
  const st = JSON.parse(r.stats())
  assert.equal(st.mobileCaps, true)
  assert.equal(st.msaa, 1)
  // 移动端倒影上限为 0：直接关掉平面反射
  const v = r.planarVersion
  r.caps.planarScale = 0
  r.configure('reflection', JSON.stringify({ scale: 0.5 }))
  assert.equal(r.planar.enabled, false)
  assert.equal(r.planarVersion, v + 1)
})

test('运行时降载：帧率持续偏低逐级降画质，持续达标再升回', () => {
  const W = web()
  const r = new W.WebRenderConfig()
  r.caps = W.mobileCaps(true)
  r.caps.degradeFloor = 3
  const g = new W.RenderGovernor(r)
  // 60 帧稳定：不动
  for (let i = 0; i < 400; i++) assert.equal(g.update(1 / 60), false)
  assert.equal(r.degrade, 0)
  assert.equal(Math.round(g.fps), 60)
  // 掉到 10 帧：持续偏低后开始降载，且逐级降（不跳级）
  let changed = 0
  let last = 0
  for (let i = 0; i < 40; i++) {
    if (g.update(0.1)) {
      changed++
      assert.equal(r.degrade, last + 1, '每次只降一级')
      last = r.degrade
    }
  }
  assert.ok(changed >= 1, '帧率过低应降载')
  assert.equal(r.degrade, 1)
  // 继续卡在 10 帧：降到下限后不再继续
  for (let i = 0; i < 3000; i++) g.update(0.1)
  assert.equal(r.degrade, 3)
  assert.equal(r.planarScale, 0)
  // 回到 60 帧：需要 3 个观察窗口才升一级，且缓升
  const before = r.degrade
  let up = 0
  for (let i = 0; i < 1000; i++) if (g.update(1 / 60)) up++
  assert.ok(up >= 1, '帧率恢复后应升回')
  assert.ok(r.degrade < before)
  // potDegrade=0：完全关闭运行时降载
  const r2 = new W.WebRenderConfig()
  r2.caps = W.mobileCaps(true)
  r2.caps.degradeFloor = 0
  const g2 = new W.RenderGovernor(r2)
  for (let i = 0; i < 3000; i++) g2.update(0.2)
  assert.equal(r2.degrade, 0)
  // 无效帧时间不计入
  const g3 = new W.RenderGovernor(r)
  assert.equal(g3.update(0), false)
  assert.equal(g3.update(-1), false)
  assert.equal(g3.update(5), false)
})

test('运行时降载：限 30 帧时稳在 30 帧也能升回；升了又掉会拉长下次升级的等待', () => {
  const W = web()
  const r = new W.WebRenderConfig()
  r.caps = W.mobileCaps(true)
  r.caps.degradeFloor = 3
  const g = new W.RenderGovernor(r)
  for (let i = 0; i < 400; i++) g.update(1 / 16)
  assert.ok(r.degrade >= 2)
  const lv = r.degrade
  // 30 帧（上限）持续 4.5 秒以上：升一级
  let t = 0, upAt = -1
  for (let i = 0; i < 30 * 8 && upAt < 0; i++) {
    t += 1 / 30
    if (g.update(1 / 30)) upAt = t
  }
  assert.equal(r.degrade, lv - 1, '限帧下也能升回')
  // 升上去马上又掉：降回来，下一次升级要等两倍时间
  for (let i = 0; i < 400 && r.degrade < lv; i++) g.update(1 / 16)
  assert.equal(r.degrade, lv)
  let n = 0
  while (!g.update(1 / 30) && n < 30 * 60) n++
  assert.ok(n / 30 > 8, `第二次升级等了 ${(n / 30).toFixed(1)} 秒，应约 9 秒`)
})
