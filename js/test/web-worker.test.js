/**
 * OffscreenCanvas 单 Worker 协议与运行时单测（009 第 2 节、M9.2）：
 * 在 Node 模拟主线程 ↔ Worker 双端消息通道，验证：
 * - readWebMode 参数解析（potWebBackend / potWebWorker）
 * - WorkerAudioProxy 同步句柄分配 + AudioReplayer 主线程重放 + 监听者位姿同步
 * - extractStorageSnapshot 与 StorageSnapshotProxy 同步读内存表 + 异步 storage-set 落盘
 * - 指针锁状态机与浏览器按 Esc 解锁自动补发 escape 边沿
 * - 输入批处理（键鼠、触屏、滚轮、失焦）与 stats-req 异步统计回执
 * - hello-tsx 在 WorkerSession 内完整启动并推进模拟步与 UI 绘制
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const vm = require('vm')
const { loadWebPot } = require('./helpers')

const HELLO_TSX = path.resolve(__dirname, '../../games/hello-tsx')

function fakeCtx2D() {
  const noop = () => {}
  const ctx = {
    font: '10px sans-serif', fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'butt',
    textAlign: 'left', textBaseline: 'top', globalAlpha: 1,
  }
  for (const k of ['save', 'restore', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'arc', 'arcTo', 'rect', 'fill', 'stroke', 'clip', 'fillRect', 'clearRect', 'fillText', 'drawImage', 'setTransform']) {
    ctx[k] = noop
  }
  ctx.measureText = (s) => ({ width: String(s).length * 6 })
  ctx.createLinearGradient = () => ({ addColorStop: noop })
  return ctx
}

function fakeCanvas(ctx2d = null) {
  return {
    width: 300,
    height: 150,
    getContext(kind) {
      if (kind === '2d') return ctx2d ?? fakeCtx2D()
      return null
    },
  }
}

function fakeBackend(kind = 'webgl2') {
  const rendered = []
  const binds = new Map()
  const gfx = {
    backendName: kind,
    attach() {},
    program() { return '' },
    destroyProgram() {},
    bind(id, program, flags, queue, shadows) {
      if (!program) binds.delete(id)
      else binds.set(id, { program, flags, queue, shadows })
    },
    uniform() {},
    uniformArray() {},
    texture() {},
    instances() { return '' },
    bakeBegin() { return -1 },
    bake() { return '1' },
    post() { return '' },
    postEnable() { return '' },
    inspect: () => JSON.stringify({ backend: kind, binds: binds.size }),
  }
  return {
    kind,
    gfx,
    rendered,
    disposed: false,
    render(scene, width, height, timeSec) {
      rendered.push({ count: scene.count(), width, height, timeSec })
    },
    extraStats: () => ({ bundleHits: 12, dynamicDraws: 5, uboUploadBytes: 512 }),
    dispose() {
      this.disposed = true
    },
  }
}

function fakeAudioContext() {
  const listener = {
    positionX: { value: 0 }, positionY: { value: 0 }, positionZ: { value: 0 },
    forwardX: { value: 0 }, forwardY: { value: 0 }, forwardZ: { value: -1 },
    upX: { value: 0 }, upY: { value: 1 }, upZ: { value: 0 },
  }
  const sources = []
  return {
    state: 'running',
    destination: {},
    listener,
    sources,
    createBuffer(channels, frames, rate) {
      const ch = Array.from({ length: channels }, () => new Float32Array(frames))
      return { channels, frames, rate, getChannelData: (i) => ch[i] }
    },
    createBufferSource() {
      const s = {
        buffer: null, loop: false, playbackRate: { value: 1 }, onended: null, started: false, stopped: false,
        connect() {}, disconnect() {},
        start() { this.started = true },
        stop() { this.stopped = true },
      }
      sources.push(s)
      return s
    },
    createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
    createPanner: () => ({
      panningModel: 'equalpower', distanceModel: 'linear', refDistance: 2, maxDistance: 70, rolloffFactor: 1,
      positionX: { value: 0 }, positionY: { value: 0 }, positionZ: { value: 0 },
      connect() {}, disconnect() {},
    }),
    resume: () => Promise.resolve(),
    suspend: () => Promise.resolve(),
  }
}

test('readWebMode：正确解析 potWebBackend 与 potWebWorker 查询参数', () => {
  const W = loadWebPot().web
  assert.deepEqual(W.readWebMode(''), { backend: 'auto', worker: 'auto' })
  assert.deepEqual(W.readWebMode('?potWebBackend=webgpu&potWebWorker=0'), { backend: 'webgpu', worker: 'off' })
  assert.deepEqual(W.readWebMode('?potWebBackend=WEBGL2&potWebWorker=1'), { backend: 'webgl2', worker: 'on' })
  assert.deepEqual(W.readWebMode('?potWebBackend=unknown&potWebWorker=false'), { backend: 'auto', worker: 'off' })
})

test('WorkerAudioProxy 与 AudioReplayer：同步返回句柄与片段状态，帧末批量重放到真实 WebAudio', () => {
  const W = loadWebPot().web
  const proxy = new W.WorkerAudioProxy()
  const actx = fakeAudioContext()
  const mainAudio = new W.WebAudio(() => actx)
  const replayer = new W.AudioReplayer(mainAudio)

  // 4 帧单声道 16-bit PCM
  const pcmBuf = Buffer.alloc(8)
  pcmBuf.writeInt16LE(16384, 0)
  const b64 = pcmBuf.toString('base64')

  assert.equal(proxy.has('beep'), false)
  assert.equal(proxy.loop('beep', 1, 1), 0)
  assert.equal(proxy.clip('empty', 44100, 1, ''), false)
  assert.equal(proxy.clip('beep', 44100, 1, b64), true)
  assert.equal(proxy.has('beep'), true)

  proxy.play('beep', 0.8, 1.1, 3, 4, 5, true)
  const h1 = proxy.loop('beep', 0.5, 1.0)
  assert.equal(h1, 1)
  proxy.setLoop(h1, 0.7, 1.25, 1, 2, 3, true)
  proxy.setVolume(0.6)

  const ops1 = proxy.flush()
  assert.equal(ops1.length, 5)
  assert.deepEqual(proxy.flush(), [])

  replayer.apply(ops1, [10, 20, 30, 0, 0, 1, 0, 1, 0])
  assert.equal(mainAudio.has('beep'), true)
  assert.equal(mainAudio.oneshots.length, 1)
  assert.equal(mainAudio.loops.size, 1)
  assert.ok(Math.abs(mainAudio.volume - 0.6) < 1e-6)
  // Unity 左手系 z=30 → WebAudio 右手系 z=-30
  assert.equal(actx.listener.positionX.value, 10)
  assert.equal(actx.listener.positionZ.value, -30)

  proxy.stop(h1)
  proxy.pause(true)
  replayer.apply(proxy.flush())
  assert.equal(mainAudio.loops.size, 0)
  assert.equal(mainAudio.paused, true)
})

test('extractStorageSnapshot 与 StorageSnapshotProxy：只快照本游戏前缀，同步读内存并异步通知主线程', () => {
  const W = loadWebPot().web
  const raw = {
    'pot:demo:save/slot1': '{"lv":3}',
    'pot:other:save/slot1': '{"lv":99}',
    unrelated: 'abc',
  }
  const snap = W.extractStorageSnapshot(raw, { 'manifest.json': '{"id":"demo"}' })
  assert.deepEqual(snap, { 'pot:demo:save/slot1': '{"lv":3}' })

  const writes = []
  const sp = new W.StorageSnapshotProxy(snap, (k, v) => writes.push([k, v]))
  assert.equal(sp.getItem('pot:demo:save/slot1'), '{"lv":3}')
  assert.equal(sp.getItem('pot:other:save/slot1'), null)
  sp.setItem('pot:demo:save/slot2', '{"lv":4}')
  assert.equal(sp.getItem('pot:demo:save/slot2'), '{"lv":4}')
  assert.deepEqual(writes, [['pot:demo:save/slot2', '{"lv":4}']])
})

test('WorkerSession 双端联调：启动 hello-tsx、输入事件、存储读写、指针锁 Esc 解锁与 stats-req', async () => {
  const pot = loadWebPot()
  const W = pot.web
  const { buildWeb } = require('../pot-dev/src/web')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-worker-test-'))
  try {
    await buildWeb(HELLO_TSX, tmpDir)
    const sandbox = { console, setTimeout, clearTimeout }
    vm.createContext(sandbox)
    vm.runInContext(fs.readFileSync(path.join(tmpDir, 'game.js'), 'utf8'), sandbox, { filename: 'game.js' })
    const files = sandbox.__potFiles
    const bundleSource = Function.prototype.toString.call(sandbox.__potBundle)
    delete globalThis.__potBundle

    const toMain = []
    const mainStorage = new Map([['pot:pot.hello-tsx:cfg/vol', '0.8']])
    const backend = fakeBackend('webgpu')
    let nowMs = 1000

    const session = new W.WorkerSession(
      (msg) => {
        toMain.push(msg)
        if (msg.type === 'storage-set') mainStorage.set(msg.key, msg.value)
      },
      {
        autoLoop: false,
        now: () => nowMs,
        createBackend: async () => backend,
      },
    )

    const c3d = fakeCanvas()
    const cui = fakeCanvas()
    await session.handleMessage({
      type: 'init',
      canvas3d: c3d,
      canvasUi: cui,
      files,
      bundleSource,
      storageSnapshot: W.extractStorageSnapshot({ map: mainStorage }, files),
      viewport: { cssW: 800, cssH: 600, dpr: 1.5, maxRatio: 2, focused: true },
      search: '?potDiag=1&potWebBackend=webgpu',
      userAgent: 'Mozilla/5.0 Chrome/130.0',
      maxTouchPoints: 0,
    })

    // 推进若干帧直到 loading.pump 完成并触发 ready
    for (let i = 0; i < 40 && !toMain.some((m) => m.type === 'ready'); i++) {
      nowMs += 1000 / 60
      session.stepFrame(nowMs)
      await new Promise((r) => setImmediate(r))
    }

    const ready = toMain.find((m) => m.type === 'ready')
    assert.ok(ready, '应收到 ready 消息')
    assert.equal(ready.backend, 'webgpu')
    nowMs += 1000 / 60
    session.stepFrame(nowMs)
    assert.equal(c3d.width, 1200)
    assert.equal(c3d.height, 900)
    assert.ok(backend.rendered.length >= 1)
    assert.ok(session.host.ui.commands.length > 0, '标题页 UI 已生成')

    // 验证存储同步读与异步写回主线程
    assert.equal(session.host.cacheRead('cfg', 'vol'), '0.8')
    session.host.cacheWrite('cfg', 'lang', 'zh')
    assert.equal(session.host.cacheRead('cfg', 'lang'), 'zh')
    assert.equal(mainStorage.get('pot:pot.hello-tsx:cfg/lang'), 'zh')

    // 验证指针锁请求与浏览器 Esc 解锁补发 escape 边沿
    session.host.engine.cursor(true)
    assert.ok(toMain.some((m) => m.type === 'pointer-lock' && m.want === true))
    await session.handleMessage({ type: 'viewport', cssW: 800, cssH: 600, dpr: 1.5, focused: true, pointerLocked: true })
    assert.equal(session.host.engine.cursorLocked(), true)
    await session.handleMessage({ type: 'viewport', cssW: 800, cssH: 600, dpr: 1.5, focused: true, pointerLocked: false })
    assert.equal(session.host.engine.cursorLocked(), false)
    assert.equal(session.host.engine.key('escape', 1), true, '浏览器解除指针锁应补发 escape 按下边沿')

    // 验证输入事件流与诊断条输出（超过 0.5 秒窗口产生 [wgpu·W] 前缀）
    await session.handleMessage({
      type: 'input',
      events: [
        { k: 'key', code: 'KeyD', down: true },
        { k: 'move', x: 120, y: 80, dx: 10, dy: -5 },
      ],
    })
    assert.equal(session.host.engine.axis('move')[0], 1)
    assert.deepEqual(session.host.engine.mouse(), [120, 80])

    for (let i = 0; i < 35; i++) {
      nowMs += 1000 / 60
      session.stepFrame(nowMs)
    }
    const diagFrame = toMain.find((m) => m.type === 'frame' && m.diagText)
    assert.ok(diagFrame && diagFrame.diagText.startsWith('[wgpu·W] '), `诊断条前缀异常：${diagFrame?.diagText}`)

    // 验证 stats-req 异步查询
    await session.handleMessage({ type: 'stats-req', reqId: 42 })
    const sres = toMain.find((m) => m.type === 'stats-res' && m.reqId === 42)
    assert.ok(sres)
    const parsedStats = JSON.parse(sres.json)
    assert.equal(parsedStats.backend, 'webgpu')
    assert.equal(parsedStats.worker, true)
    assert.equal(parsedStats.bundleHits, 12)

    await session.handleMessage({ type: 'stop' })
    assert.equal(backend.disposed, true)
  } finally {
    delete globalThis.__potBundle
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('dist/web.js Worker 自举：self.__POT_WORKER__ === true 时自动挂载 onmessage 并响应消息', async () => {
  const webJsPath = path.resolve(__dirname, '../dist/web.js')
  const posted = []
  const workerScope = {
    __POT_WORKER__: true,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    performance,
    TextEncoder,
    TextDecoder,
    URL,
    postMessage(msg) {
      posted.push(msg)
    },
    onmessage: null,
  }
  workerScope.self = workerScope
  workerScope.globalThis = workerScope
  vm.createContext(workerScope)
  vm.runInContext(fs.readFileSync(webJsPath, 'utf8'), workerScope, { filename: 'pot-web.js' })
  assert.equal(typeof workerScope.onmessage, 'function', 'Worker 入口应自动挂载 onmessage')

  workerScope.onmessage({ data: { type: 'stats-req', reqId: 7 } })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ type: 'stats-res', reqId: 7, json: '{}' }])
})

