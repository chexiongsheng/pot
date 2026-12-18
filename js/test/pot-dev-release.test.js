const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const { createZip } = require('../pot-dev/src/zip')
const { POT_DEV_VERSION } = require('../pot-dev/src/release-asset')
const {
  buildRepoArchiveUrl,
  defaultReleasePlatform,
  parseReleasePlatforms,
  buildForwardReleaseArgs,
  ensurePotRepo,
  preparePotRepo,
  releaseStatus,
  releaseGameWithPotRepo,
} = require('../pot-dev/src/release')

const CLI = path.resolve(__dirname, '../pot-dev/cli.js')

function runCliAsync(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('exit', (status) => resolve({ status: status ?? 1, stdout, stderr }))
  })
}

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-dev-release-test-'))
  return Promise.resolve().then(() => fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }))
}

function createFakeRepoZip(version, { puertsVersion = '3.0.5', cliScript } = {}) {
  const prefix = `pot-${version}`
  const defaultCli = [
    'const fs = require("fs")',
    'const path = require("path")',
    'const out = process.env.POT_TEST_CAPTURE_FILE',
    'const payload = { cwd: process.cwd(), argv: process.argv.slice(2), font: process.env.POT_FONT || null }',
    'if (out) fs.writeFileSync(out, JSON.stringify(payload, null, 2))',
    'console.log(JSON.stringify({ ok: true, forwarded: payload }))',
    'process.exit(Number(process.env.POT_TEST_EXIT_CODE || 0))',
  ].join('\n')

  return createZip([
    { name: `${prefix}/.github/workflows/ci.yml`, data: `env:\n  PUERTS_VERSION: ${puertsVersion}\n` },
    { name: `${prefix}/js/devserver/cli.js`, data: cliScript ?? defaultCli },
    { name: `${prefix}/js/package.json`, data: JSON.stringify({ name: 'pot-js', private: true }) },
    { name: `${prefix}/js/node_modules/esbuild/package.json`, data: '{"name":"esbuild"}' },
    { name: `${prefix}/js/node_modules/subset-font/package.json`, data: '{"name":"subset-font"}' },
    { name: `${prefix}/player/Packages/manifest.json`, data: '{"dependencies":{}}' },
    { name: `${prefix}/packages/com.pot.core/Runtime/Resources/pot/core.cjs`, data: '// core\n' },
    { name: `${prefix}/packages/com.pot.core/Runtime/Resources/pot/kits.json`, data: '{"files":{}}\n' },
  ])
}

function createFakePuertsDir(root, version = '3.0.5') {
  for (const name of ['core', 'v8', 'webgl']) {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `com.tencent.puerts.${name}`, version }))
  }
  const webglCli = path.join(root, 'webgl/Cli/Javascripts~')
  fs.mkdirSync(path.join(webglCli, 'node_modules/glob'), { recursive: true })
  fs.writeFileSync(path.join(webglCli, 'package.json'), '{"name":"puerts-webgl-cli"}')
  fs.writeFileSync(path.join(webglCli, 'node_modules/glob/package.json'), '{"name":"glob"}')
  return root
}

function startStaticServer(routes) {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push(req.url)
    const body = routes[req.url]
    if (!body) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.end(body)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        hits,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

test('pot-dev release：源码归档地址严格锁定当前 pot-dev 版本 tag', () => {
  const info = buildRepoArchiveUrl()
  assert.equal(info.version, `v${POT_DEV_VERSION}`)
  assert.equal(info.url, `https://github.com/chexiongsheng/pot/archive/refs/tags/v${POT_DEV_VERSION}.zip`)
  assert.equal(info.url.includes('latest'), false)
})

test('pot-dev release：平台解析与转发参数绝对路径构造', () => {
  assert.equal(defaultReleasePlatform('darwin'), 'macos')
  assert.equal(defaultReleasePlatform('win32'), 'win64')
  assert.deepEqual(parseReleasePlatforms('Windows,mac,apk,web,iphone'), ['win64', 'macos', 'android', 'webgl', 'ios'])
  assert.throws(() => parseReleasePlatforms('ps5'), /不支持的平台/)

  const cwd = path.resolve(os.tmpdir(), 'pot-cwd-test')
  const single = buildForwardReleaseArgs({ gameDir: 'my-game', platforms: ['win64'], cwd })
  assert.equal(single.absGameDir, path.join(cwd, 'my-game'))
  assert.equal(single.resolvedOut, path.join(cwd, 'my-game', '.pot', 'release', 'win64'))
  assert.deepEqual(single.cliArgs, [
    'release',
    path.join(cwd, 'my-game'),
    '--platform', 'win64',
    '--out', path.join(cwd, 'my-game', '.pot', 'release', 'win64'),
  ])

  const multi = buildForwardReleaseArgs({
    gameDir: 'my-game',
    platforms: ['win64', 'android'],
    unity: 'tools/Unity.exe',
    cwd,
  })
  assert.equal(multi.resolvedOut, path.join(cwd, 'my-game', '.pot', 'release'))
  assert.deepEqual(multi.cliArgs, [
    'release',
    path.join(cwd, 'my-game'),
    '--platform', 'win64,android',
    '--out', path.join(cwd, 'my-game', '.pot', 'release'),
    '--unity', path.join(cwd, 'tools/Unity.exe'),
  ])
})

test('pot-dev release：按锁定 tag 下载 pot 仓库到公共缓存、剥离顶目录、复用缓存并支持 --force', async () => {
  await withTemp(async (tmp) => {
    const zipBuf = createFakeRepoZip(POT_DEV_VERSION, { puertsVersion: '3.0.9' })
    const srv = await startStaticServer({
      [`/archive/refs/tags/v${POT_DEV_VERSION}.zip`]: zipBuf,
    })
    try {
      const cacheDir = path.join(tmp, 'repo-cache')
      const first = await ensurePotRepo({ cacheDir, releasesBase: srv.baseUrl, quiet: true })
      assert.equal(first.ok, true, JSON.stringify(first))
      assert.equal(first.cached, false)
      assert.equal(first.version, `v${POT_DEV_VERSION}`)
      assert.equal(first.dir, path.join(cacheDir, POT_DEV_VERSION))
      assert.equal(srv.hits.length, 1)

      const second = await ensurePotRepo({ cacheDir, releasesBase: srv.baseUrl, quiet: true })
      assert.equal(second.ok, true)
      assert.equal(second.cached, true)
      assert.equal(srv.hits.length, 1)

      const forced = await ensurePotRepo({ cacheDir, releasesBase: srv.baseUrl, force: true, quiet: true })
      assert.equal(forced.ok, true)
      assert.equal(forced.cached, false)
      assert.equal(srv.hits.length, 2)

      const puertsSrc = createFakePuertsDir(path.join(tmp, 'puerts-src'), '3.0.9')
      const prepared = await preparePotRepo({
        cacheDir,
        releasesBase: srv.baseUrl,
        puertsDir: puertsSrc,
        quiet: true,
      })
      assert.equal(prepared.ok, true, JSON.stringify(prepared))
      assert.equal(prepared.puertsVersion, '3.0.9')
      assert.equal(prepared.checks.prepared, true)
      assert.deepEqual(prepared.steps, ['puerts'])

      const st = releaseStatus({ cacheDir, releasesBase: srv.baseUrl })
      assert.equal(st.ok, true)
      assert.equal(st.cached, true)
      assert.equal(st.prepared, true)
      assert.equal(st.puertsVersion, '3.0.9')
    } finally {
      await srv.close()
    }
  })
})

test('pot-dev release：端到端转发调用缓存仓库 js/devserver/cli.js release 并透传参数与退出码', async () => {
  await withTemp(async (tmp) => {
    const zipBuf = createFakeRepoZip(POT_DEV_VERSION)
    const srv = await startStaticServer({
      [`/archive/refs/tags/v${POT_DEV_VERSION}.zip`]: zipBuf,
    })
    try {
      const cacheDir = path.join(tmp, 'repo-cache')
      const puertsSrc = createFakePuertsDir(path.join(tmp, 'puerts-src'))
      const gameDir = path.join(tmp, 'sample-game')
      fs.mkdirSync(gameDir, { recursive: true })
      fs.writeFileSync(path.join(gameDir, 'manifest.json'), JSON.stringify({ id: 'pot.sample', name: 'Sample', plugins: ['game'] }))

      // 非法目录或非法平台不应触发下载
      const missingManifest = await releaseGameWithPotRepo({
        gameDir: path.join(tmp, 'no-game'),
        cacheDir,
        releasesBase: srv.baseUrl,
        quiet: true,
      })
      assert.equal(missingManifest.ok, false)
      assert.match(missingManifest.error, /manifest\.json/)
      assert.equal(srv.hits.length, 0)

      const badPlatform = await releaseGameWithPotRepo({
        gameDir,
        platform: 'unknown',
        cacheDir,
        releasesBase: srv.baseUrl,
        quiet: true,
      })
      assert.equal(badPlatform.ok, false)
      assert.match(badPlatform.error, /不支持的平台/)
      assert.equal(srv.hits.length, 0)

      // 正常 CLI 转发：相对路径 gameDir 与 --out 自动按调用者 cwd 解析为绝对路径
      const captureFile = path.join(tmp, 'captured.json')
      const cliRun = await runCliAsync(
        ['release', 'sample-game', '--platform', 'win64,webgl', '--out', 'custom-out', '--skip-font', '--cache-dir', cacheDir, '--puerts-dir', puertsSrc, '--quiet'],
        {
          cwd: tmp,
          env: {
            ...process.env,
            POT_RELEASES_BASE: srv.baseUrl,
            POT_TEST_CAPTURE_FILE: captureFile,
          },
        }
      )
      assert.equal(cliRun.status, 0, `${cliRun.stdout}\n${cliRun.stderr}`)
      assert.equal(srv.hits.length, 1)

      const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'))
      assert.equal(captured.cwd, path.join(cacheDir, POT_DEV_VERSION))
      assert.deepEqual(captured.argv, [
        'release',
        gameDir,
        '--platform', 'win64,webgl',
        '--out', path.join(tmp, 'custom-out'),
      ])

      // 转发子进程非零退出码原样透传
      const failRun = await runCliAsync(
        ['release', 'sample-game', '--platform', 'win64', '--skip-font', '--cache-dir', cacheDir, '--puerts-dir', puertsSrc, '--quiet'],
        {
          cwd: tmp,
          env: {
            ...process.env,
            POT_RELEASES_BASE: srv.baseUrl,
            POT_TEST_EXIT_CODE: '2',
          },
        }
      )
      assert.equal(failRun.status, 2)

      // release path / status / --help
      const pathRun = await runCliAsync(['release', 'path', '--cache-dir', cacheDir])
      assert.equal(pathRun.status, 0)
      assert.equal(pathRun.stdout.trim(), path.join(cacheDir, POT_DEV_VERSION))

      const helpRun = await runCliAsync(['release', '--help'])
      assert.equal(helpRun.status, 0)
      assert.match(helpRun.stdout, /pot-dev release/)
      assert.match(helpRun.stdout, /js\/devserver\/cli\.js release/)
    } finally {
      await srv.close()
    }
  })
})
