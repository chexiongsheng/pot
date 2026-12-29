/**
 * 构建期 GLSL ES → WGSL 预转译与反射单测（009 M9.4）：
 * - 验证 std140 UBO 对齐偏移、数组 16B 步长、mat3 48B 步长、采样器成对拆分与自定义顶点/实例属性解析
 * - 验证 games/shaders 全部着色器离线转译、缓存命中与 game.js __potShaders 生成
 * - 验证 saltline（含 kits/realistic、kits/harbor、kits/mech、Three.js 物理材质、MRT 烘焙、后处理链）70+ 着色器 100% 转译零错误
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const vm = require('vm')
const { computeShaderKey, compileWebShaders, transpileGlslPairToWgsl } = require('../pot-dev/src/wgsl-cook')
const { buildWeb } = require('../pot-dev/src/web')

const REPO = path.resolve(__dirname, '../..')
const SHADERS_GAME = path.join(REPO, 'games/shaders')
const SALTLINE_GAME = path.join(REPO, 'games/saltline')

test('transpileGlslPairToWgsl：std140 对齐偏移、采样器拆分、实例属性与 MRT 多目标输出准确', () => {
  const vs = `#version 310 es
precision highp float;
uniform mat4 uMvp;
uniform mat3 uNormalMat;
uniform vec3 uSunCol, uFlashDir;
uniform float uScale;
uniform float uWeights[3];
layout(location = 0) in vec3 pot_Position;
layout(location = 5) in vec2 aPhase;
layout(location = 6) in vec4 aInst; // pot:instance
out vec2 vUv;
void main() {
  vUv = aPhase * uScale + uWeights[1];
  vec3 n = uNormalMat * pot_Position + aInst.xyz;
  gl_Position = uMvp * vec4(n, 1.0);
}
`
  const fs = `#version 310 es
precision highp float;
uniform vec3 uSunCol, uFlashDir;
uniform float uScale;
uniform sampler2D uNoise;
uniform samplerCube uEnv;
uniform highp sampler2D pot_ShadowMap;
in vec2 vUv;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
void main() {
  if (uScale < 0.0) discard;
  vec4 n = texture(uNoise, vUv);
  vec3 e = textureLod(uEnv, normalize(uSunCol + uFlashDir), 1.0).rgb;
  float sh = texelFetch(pot_ShadowMap, ivec2(0, 0), 0).r;
  o0 = vec4(n.rgb * e * sh, 1.0);
  o1 = vec4(mod(vUv, 0.5), 0.0, 1.0);
}
`
  const r = transpileGlslPairToWgsl(vs, fs)
  assert.equal(r.outputs, 2)
  assert.deepEqual(r.inputs, {
    5: ['aPhase', 2, false],
    6: ['aInst', 4, true],
  })

  // 验证 std140 精确字节偏移：
  // uMvp (mat4): offset 0, size 64
  // uNormalMat (mat3): offset 64, size 48 (end 112)
  // uSunCol (vec3): align 16 -> offset 112, size 12 (end 124)
  // uFlashDir (vec3): align 16 -> offset 128, size 12 (end 140)
  // uScale (float): align 4 -> offset 140, size 4 (end 144)
  // uWeights[3] (float[3]): align 16 -> offset 144, size 48 (end 192)
  assert.equal(r.uniforms.uMvp[0], 0)
  assert.equal(r.uniforms.uNormalMat[0], 64)
  assert.equal(r.uniforms.uSunCol[0], 112)
  assert.equal(r.uniforms.uFlashDir[0], 128)
  assert.equal(r.uniforms.uScale[0], 140)
  assert.equal(r.uniforms.uWeights[0], 144)
  assert.equal(r.uniforms.uWeights[3], 3)
  assert.equal(r.uniforms.uWeights[4], 16)
  assert.equal(r.ubSize, 192)

  // 验证采样器拆分与类型标记
  assert.deepEqual(r.samplers, [
    ['uNoise', 1, 2, '2d'],
    ['uEnv', 3, 4, 'cube'],
    ['pot_ShadowMap', 5, 6, 'depth2d'],
  ])
  assert.match(r.vs, /@vertex fn main/)
  assert.match(r.fs, /@fragment fn main/)
  assert.match(r.fs, /if \(_pot_discarded\) \{ discard; \}/)
})

test('compileWebShaders 与 buildWeb：games/shaders 转译、二次缓存 0 重编与 game.js __potShaders 注入', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-wgsl-shaders-'))
  try {
    const cacheDir = path.join(tmpRoot, 'cache')
    const c1 = await compileWebShaders(SHADERS_GAME, null, '', { cacheDir })
    assert.deepEqual(c1.errors, [])
    assert.ok(c1.compiled >= 4, `games/shaders 至少应转译 4 个着色器，实际 ${c1.compiled}`)
    assert.equal(c1.cached, 0)

    // 二次构建全部走磁盘缓存
    const c2 = await compileWebShaders(SHADERS_GAME, null, '', { cacheDir })
    assert.deepEqual(c2.errors, [])
    assert.equal(c2.compiled, 0)
    assert.equal(c2.cached, c1.compiled)

    // buildWeb 输出三文件并在 game.js 中携带 __potShaders
    const siteDir = path.join(tmpRoot, 'site')
    const webRes = await buildWeb(SHADERS_GAME, siteDir)
    assert.deepEqual(fs.readdirSync(siteDir).sort(), ['game.js', 'index.html', 'pot-web.js'])
    assert.ok(webRes.shaders >= 4)

    const sandbox = { console, setTimeout, clearTimeout }
    vm.createContext(sandbox)
    vm.runInContext(fs.readFileSync(path.join(siteDir, 'game.js'), 'utf8'), sandbox)
    const keys = Object.keys(sandbox.__potShaders || {})
    assert.ok(keys.length >= 4)
    for (const k of keys) {
      assert.equal(k.length, 16)
      assert.ok(sandbox.__potShaders[k].vs.includes('@vertex'))
      assert.ok(sandbox.__potShaders[k].fs.includes('@fragment'))
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('compileWebShaders：saltline 与 kits/realistic、harbor、mech 全部着色器（含 Three 方言与 MRT 烘焙）零报错转译', async () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-wgsl-saltline-'))
  try {
    const res = await compileWebShaders(SALTLINE_GAME, null, 'weather() burst() post()', { cacheDir: tmpCache })
    assert.deepEqual(res.errors, [], `存在转译报错：${JSON.stringify(res.errors)}`)
    assert.ok(res.compiled >= 60, `应覆盖全部套件、预制件与内置效果着色器，实际 ${res.compiled}`)

    const entries = Object.values(res.shaders)
    // 至少包含 MRT 3 输出烘焙着色器（kits/realistic/sl-shaders.ts）
    assert.ok(entries.some((e) => e.outputs === 3), '应包含 realistic 套件的 3 目标 MRT 材质烘焙着色器')
    // 至少包含实例属性着色器（雨丝 / 粒子 / 海鸥等）
    assert.ok(entries.some((e) => Object.values(e.inputs).some((inp) => inp[2] === true)), '应包含带实例属性的着色器')
    // computeShaderKey 幂等且规整换行符
    assert.equal(computeShaderKey('a\r\nb', 'c'), computeShaderKey('\uFEFFa\nb', 'c'))
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true })
  }
})
