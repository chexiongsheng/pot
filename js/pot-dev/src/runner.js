/**
 * Runner 自动下载、公共缓存与启动管理（`pot-dev run`）。
 * - 默认按当前 pot-dev 自身版本号（package.json version）从 GitHub Releases 下载同版本预编译 Runner；
 * - 缓存到用户公共目录（默认 ~/.pot/runners/<version>/，可用 POT_RUNNER_CACHE 覆盖），所有游戏共享，首次下载后直接复用；
 * - 启动时默认自动拉起/复用后台 Dev Server，并以非阻塞方式启动 Runner、等待连上 Dev Server 后立即返回 JSON。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')
const { extractZip } = require('./zip')
const { client } = require('./client')
const { startDaemon, probeServer } = require('./daemon')
const { resolveKitsDir, hasAnyKit } = require('./paths')
const {
  POT_DEV_VERSION,
  normalizeReleaseVersion,
  releaseTagPage,
  copyDirSync,
  buildReleaseAssetUrl,
  fetchReleaseZipFile,
} = require('./release-asset')

const META_FILE = '.pot-runner-meta.json'

function detectRunnerPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    return {
      id: 'win64',
      platform,
      arch,
      assetName: (ver) => `PotRunner-${ver}-win64.zip`,
      assetRe: /^PotRunner-.*-win64\.zip$/i,
      execRel: 'PotRunner.exe',
      appRel: null,
    }
  }
  if (platform === 'darwin') {
    return {
      id: 'macos',
      platform,
      arch,
      assetName: (ver) => `PotRunner-${ver}-macos.zip`,
      assetRe: /^PotRunner-.*-macos\.zip$/i,
      execRel: path.join('PotRunner.app', 'Contents', 'MacOS', 'PotRunner'),
      appRel: 'PotRunner.app',
    }
  }
  return null
}

function resolveRunnerCacheRoot(cacheDir) {
  const raw = cacheDir || process.env.POT_RUNNER_CACHE || path.join(os.homedir(), '.pot', 'runners')
  return path.resolve(raw)
}

function resolveRunnerVersionDir({ version = POT_DEV_VERSION, cacheDir } = {}) {
  const { ver } = normalizeReleaseVersion(version)
  return path.join(resolveRunnerCacheRoot(cacheDir), ver)
}

function buildRunnerAssetUrl(version = POT_DEV_VERSION, releasesBase, platform = process.platform, arch = process.arch) {
  const plat = detectRunnerPlatform(platform, arch)
  if (!plat) throw new Error(`当前平台（${platform}/${arch}）暂无预编译 Runner`)
  return buildReleaseAssetUrl((ver) => plat.assetName(ver), version, releasesBase)
}

function getRunnerExecPath(versionDir, plat) {
  return path.join(versionDir, plat.execRel)
}

function readRunnerMeta(versionDir) {
  const file = path.join(versionDir, META_FILE)
  if (!fs.existsSync(file)) return null
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function resolveCustomRunnerPath(inputPath, plat) {
  const abs = path.resolve(inputPath)
  if (!fs.existsSync(abs)) {
    throw new Error(`指定的 Runner 路径不存在：${abs}`)
  }
  const stat = fs.statSync(abs)
  if (stat.isFile()) {
    return { executable: abs, dir: path.dirname(abs) }
  }
  // 支持传入 macOS .app 包目录或包含可执行文件的解压目录
  const macInsideApp = path.join(abs, 'Contents', 'MacOS', 'PotRunner')
  if (fs.existsSync(macInsideApp) && fs.statSync(macInsideApp).isFile()) {
    return { executable: macInsideApp, dir: path.dirname(abs) }
  }
  if (plat) {
    const insideDir = getRunnerExecPath(abs, plat)
    if (fs.existsSync(insideDir) && fs.statSync(insideDir).isFile()) {
      return { executable: insideDir, dir: abs }
    }
  }
  throw new Error(`在指定目录中未找到 Runner 可执行文件：${abs}`)
}

/** 跨平台解压 Runner 压缩包（macOS 用 ditto 保留 .app 符号链接与权限；Windows 优先 tar -xf，失败回退内置 zip） */
function extractRunnerArchive(zipFile, destDir, plat) {
  fs.mkdirSync(destDir, { recursive: true })
  if (plat.id === 'macos') {
    const r = spawnSync('ditto', ['-x', '-k', zipFile, destDir], { encoding: 'utf8' })
    if (r.status !== 0) {
      throw new Error(`ditto 解压 Runner 失败：${(r.stderr || r.stdout || r.error?.message || '').trim()}`)
    }
    const appPath = path.join(destDir, plat.appRel)
    if (fs.existsSync(appPath)) {
      spawnSync('xattr', ['-dr', 'com.apple.quarantine', appPath], { stdio: 'ignore' })
    }
    const execPath = getRunnerExecPath(destDir, plat)
    if (fs.existsSync(execPath)) {
      try { fs.chmodSync(execPath, 0o755) } catch {}
    }
    return
  }

  const tar = spawnSync('tar', ['-xf', zipFile, '-C', destDir], { encoding: 'utf8' })
  if (tar.status === 0 && fs.existsSync(getRunnerExecPath(destDir, plat))) {
    return
  }
  extractZip(fs.readFileSync(zipFile), destDir)
}

/**
 * 确保当前版本 Runner 在公共缓存中就绪；不存在或指定 force 时按锁定版本号从 Release 下载。
 */
async function ensureRunner(options = {}) {
  const targetVersion = options.version ?? POT_DEV_VERSION
  const { ver, tag } = normalizeReleaseVersion(targetVersion)
  const plat = detectRunnerPlatform(options.platform, options.arch)

  const customPath = options.runnerPath || process.env.POT_RUNNER_PATH
  if (customPath) {
    try {
      const resolved = resolveCustomRunnerPath(customPath, plat)
      return {
        ok: true,
        executable: resolved.executable,
        dir: resolved.dir,
        version: tag,
        platform: plat?.id ?? process.platform,
        source: 'custom',
        cached: true,
      }
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) }
    }
  }

  if (!plat) {
    return {
      ok: false,
      error: `当前平台（${options.platform ?? process.platform}/${options.arch ?? process.arch}）暂无预编译 Runner，请使用 --runner-path 或环境变量 POT_RUNNER_PATH 指定本地 Runner 路径`,
    }
  }

  const cacheRoot = resolveRunnerCacheRoot(options.cacheDir)
  const versionDir = path.join(cacheRoot, ver)
  const executable = getRunnerExecPath(versionDir, plat)
  const existingMeta = readRunnerMeta(versionDir)

  if (!options.force && fs.existsSync(executable)) {
    return {
      ok: true,
      executable,
      dir: versionDir,
      version: existingMeta?.version ?? tag,
      platform: plat.id,
      source: 'cache',
      cached: true,
      meta: existingMeta,
    }
  }

  const tagPage = releaseTagPage(targetVersion, options.releasesBase)
  fs.mkdirSync(cacheRoot, { recursive: true })
  const stageRoot = fs.mkdtempSync(path.join(cacheRoot, `.tmp-${ver}-`))
  const zipFile = path.join(stageRoot, 'runner.zip')
  const extractDir = path.join(stageRoot, 'extract')

  try {
    if (!options.quiet) {
      process.stderr.write(`[pot-dev] 首次运行，正在下载 PotRunner ${tag}（${plat.id}）到公共缓存 ${versionDir} ...\n`)
    }
    const fetched = await fetchReleaseZipFile({
      customUrl: options.runnerUrl,
      version: targetVersion,
      releasesBase: options.releasesBase,
      apiUrl: options.apiUrl,
      assetNameForVer: (v) => plat.assetName(v),
      assetRe: plat.assetRe,
      label: plat.assetName('*'),
      destFile: zipFile,
      timeoutMs: options.downloadTimeoutMs ?? options.timeoutMs ?? 300000,
    })

    extractRunnerArchive(zipFile, extractDir, plat)
    const extractedExec = getRunnerExecPath(extractDir, plat)
    if (!fs.existsSync(extractedExec)) {
      throw new Error(`解压后的压缩包中未找到 ${plat.execRel}`)
    }

    const meta = {
      source: options.runnerUrl ? 'custom-url' : 'release',
      version: fetched.version,
      platform: plat.id,
      url: fetched.url,
      downloadedAt: new Date().toISOString(),
    }
    fs.writeFileSync(path.join(extractDir, META_FILE), JSON.stringify(meta, null, 2) + '\n', 'utf8')

    try {
      fs.rmSync(versionDir, { recursive: true, force: true })
    } catch (err) {
      throw new Error(`无法清理旧缓存 ${versionDir}（${err?.message ?? err}），请先执行 pot-dev run stop 关闭运行中的 Runner 后重试`)
    }

    try {
      fs.renameSync(extractDir, versionDir)
    } catch {
      copyDirSync(extractDir, versionDir)
    }

    return {
      ok: true,
      executable,
      dir: versionDir,
      version: fetched.version,
      platform: plat.id,
      source: meta.source,
      url: fetched.url,
      cached: false,
      meta,
    }
  } catch (err) {
    return {
      ok: false,
      dir: versionDir,
      error: `从 ${tagPage} 下载或解压 Runner 失败：${err?.message ?? err}`,
    }
  } finally {
    try { fs.rmSync(stageRoot, { recursive: true, force: true }) } catch {}
  }
}

function runnerPidFileOf(key) {
  return path.join(os.tmpdir(), `pot-runner-${key}.pid`)
}

function readRunnerPidMeta(key) {
  const file = runnerPidFileOf(key)
  if (!fs.existsSync(file)) return null
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function writeRunnerPidMeta(key, meta) {
  fs.writeFileSync(runnerPidFileOf(key), JSON.stringify(meta) + '\n', 'utf8')
}

function removeRunnerPidMeta(key) {
  try { fs.unlinkSync(runnerPidFileOf(key)) } catch {}
}

function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number') return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function terminateProcess(pid) {
  if (!isProcessAlive(pid)) return true
  if (process.platform === 'win32') {
    const tk = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    if (tk.status !== 0) {
      try { process.kill(pid) } catch {}
    }
  } else {
    try { process.kill(pid, 'SIGTERM') } catch {}
    const deadline = Date.now() + 1500
    while (Date.now() < deadline) {
      if (!isProcessAlive(pid)) return true
      await sleep(100)
    }
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await sleep(100)
  }
  return !isProcessAlive(pid)
}

function resolveSpawnSpec(executable, runnerArgs) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/c', executable, ...runnerArgs],
    }
  }
  return { command: executable, args: runnerArgs }
}

function normalizeTarget(rawTarget, cwd = process.cwd()) {
  if (rawTarget) {
    return /^https?:\/\//i.test(rawTarget) ? rawTarget : path.resolve(cwd, rawTarget)
  }
  // 未传参数时，若当前目录就是游戏目录（含 manifest.json），默认打开当前目录；否则启动 Runner 首页
  const absCwd = path.resolve(cwd)
  if (fs.existsSync(path.join(absCwd, 'manifest.json'))) return absCwd
  return null
}

/**
 * 启动 Runner（首次自动下载到公共缓存；默认自动拉起/复用后台 Dev Server 并等待连接就绪后立即返回）。
 */
async function runRunner(options = {}) {
  const port = Number(options.port ?? 7788)
  const noDev = !!options.noDev
  const reset = !!options.reset
  const wait = !!options.wait
  const cwd = options.cwd ?? process.cwd()
  const target = normalizeTarget(options.target, cwd)
  const kitsBase = target && !/^https?:\/\//i.test(target) && fs.existsSync(target) && fs.statSync(target).isDirectory()
    ? target
    : path.resolve(cwd)
  const resolvedKits = options.kitsDir ? path.resolve(cwd, options.kitsDir) : resolveKitsDir(kitsBase)
  const kitsDir = resolvedKits && hasAnyKit(resolvedKits) ? resolvedKits : null

  const ensured = await ensureRunner({
    version: options.version,
    cacheDir: options.cacheDir,
    runnerUrl: options.runnerUrl,
    runnerPath: options.runnerPath,
    force: !!options.force,
    releasesBase: options.releasesBase,
    apiUrl: options.apiUrl,
    downloadTimeoutMs: options.downloadTimeoutMs,
    quiet: !!options.quiet,
  })
  if (!ensured.ok) return ensured

  let devInfo = null
  if (!noDev) {
    const devRoot = options.root
      ? path.resolve(cwd, options.root)
      : (target && !/^https?:\/\//i.test(target) && fs.existsSync(target) && fs.statSync(target).isDirectory() ? target : path.resolve(cwd))
    devInfo = await startDaemon({
      cliPath: options.cliPath ?? path.resolve(__dirname, '../cli.js'),
      port,
      root: devRoot,
    })
    if (!devInfo.ok) {
      return { ok: false, error: `启动后台 Dev Server 失败：${devInfo.error}`, devServer: devInfo }
    }

    // 若该端口上已有 Runner 在线，直接复用并打开目标游戏（避免触发 4409 双连拒绝或弹出多余窗口）
    if (!options.newWindow) {
      const existingStatus = await probeServer(port, 800)
      if (existingStatus?.runner?.connected) {
        const pidMeta = readRunnerPidMeta(port)
        let openResult = null
        if (target) {
          if (kitsDir && existingStatus.game?.status === 'Running') {
            try {
              await client(port).eval(`if (typeof CS !== 'undefined' && CS.Pot && CS.Pot.GameFS) CS.Pot.GameFS.KitRoot = ${JSON.stringify(kitsDir)}`)
            } catch {}
          }
          openResult = await client(port).open(target, { reset })
          if (!openResult?.ok) {
            return {
              ok: false,
              reusedRunner: true,
              port,
              target,
              runnerPath: ensured.executable,
              error: openResult?.error ?? '通过已连接的 Runner 打开游戏失败',
              open: openResult,
            }
          }
        }
        const latest = await probeServer(port, 800)
        return {
          ok: true,
          reusedRunner: true,
          connected: true,
          pid: pidMeta && isProcessAlive(pidMeta.pid) ? pidMeta.pid : null,
          port,
          target,
          kitsDir,
          cached: ensured.cached,
          downloaded: !ensured.cached,
          version: ensured.version,
          runnerPath: ensured.executable,
          cacheDir: ensured.dir,
          open: openResult,
          status: latest ?? existingStatus,
        }
      }
    }
  }

  const runnerArgs = []
  if (!noDev) runnerArgs.push(`-potServer=ws://127.0.0.1:${port}/runner`)
  if (kitsDir) runnerArgs.push(`-potKits=${kitsDir}`)
  const openViaCliArg = !!target && (noDev || !reset)
  if (openViaCliArg) runnerArgs.push(`-potOpen=${target}`)
  if (options.jsDebug !== undefined && options.jsDebug !== false && options.jsDebug !== null) {
    const dbgPort = options.jsDebug === true ? 9229 : Number(options.jsDebug)
    if (Number.isFinite(dbgPort) && dbgPort > 0) runnerArgs.push(`-potJsDebug=${dbgPort}`)
  }

  const spec = resolveSpawnSpec(ensured.executable, runnerArgs)
  const pidKey = noDev ? 'standalone' : port

  if (wait) {
    return await new Promise((resolve) => {
      const child = spawn(spec.command, spec.args, { stdio: 'inherit' })
      child.on('error', (err) => resolve({ ok: false, error: `启动 Runner 失败：${err.message}`, runnerPath: ensured.executable }))
      child.on('exit', (code, signal) => resolve({
        ok: code === 0,
        exitCode: code,
        signal,
        port: noDev ? null : port,
        target,
        cached: ensured.cached,
        downloaded: !ensured.cached,
        runnerPath: ensured.executable,
      }))
    })
  }

  let child
  let exited = null
  try {
    child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: 'ignore',
    })
  } catch (err) {
    return { ok: false, error: `启动 Runner 失败：${err?.message ?? err}`, runnerPath: ensured.executable }
  }
  child.on('exit', (code, signal) => { exited = { code, signal } })
  child.unref()

  writeRunnerPidMeta(pidKey, {
    pid: child.pid,
    port: noDev ? null : port,
    target,
    executable: ensured.executable,
    version: ensured.version,
    startedAt: Date.now(),
  })

  if (noDev) {
    return {
      ok: true,
      standalone: true,
      pid: child.pid,
      target,
      cached: ensured.cached,
      downloaded: !ensured.cached,
      version: ensured.version,
      runnerPath: ensured.executable,
      cacheDir: ensured.dir,
    }
  }

  const connectTimeoutMs = Number(options.timeoutMs ?? 30000)
  const deadline = Date.now() + connectTimeoutMs
  let connectedStatus = null
  while (Date.now() < deadline) {
    const status = await probeServer(port, 500)
    if (status?.runner?.connected) {
      connectedStatus = status
      break
    }
    if (exited) break
    await sleep(150)
  }

  if (!connectedStatus) {
    if (exited) removeRunnerPidMeta(pidKey)
    return {
      ok: false,
      pid: child.pid,
      port,
      target,
      cached: ensured.cached,
      downloaded: !ensured.cached,
      runnerPath: ensured.executable,
      error: exited
        ? `Runner 启动后提前退出（退出码 ${exited.code}${exited.signal ? `，信号 ${exited.signal}` : ''}）`
        : `Runner（PID ${child.pid}）已启动，但在 ${Math.round(connectTimeoutMs / 1000)} 秒内未连接到 Dev Server（端口 ${port}）`,
    }
  }

  let openResult = null
  if (target && reset) {
    openResult = await client(port).open(target, { reset: true })
    if (!openResult?.ok) {
      return {
        ok: false,
        pid: child.pid,
        port,
        target,
        connected: true,
        runnerPath: ensured.executable,
        error: openResult?.error ?? 'Runner 已连接，但 --reset 打开游戏失败',
        open: openResult,
      }
    }
  } else if (target && (!connectedStatus.game || connectedStatus.game.status === 'Booting')) {
    // 等待游戏完成冷启动预热（Booting → Running），避免紧跟的 eval / screenshot 撞上启动阶段
    const gameDeadline = Date.now() + 8000
    while (Date.now() < gameDeadline) {
      const s = await probeServer(port, 400)
      if (s?.game && s.game.status !== 'Booting') {
        connectedStatus = s
        break
      }
      await sleep(150)
    }
  }

  const finalStatus = (await probeServer(port, 500)) ?? connectedStatus
  return {
    ok: true,
    pid: child.pid,
    port,
    target,
    kitsDir,
    cached: ensured.cached,
    downloaded: !ensured.cached,
    version: ensured.version,
    runnerPath: ensured.executable,
    cacheDir: ensured.dir,
    devServer: {
      port,
      pid: devInfo.pid ?? null,
      alreadyRunning: !!devInfo.alreadyRunning,
    },
    ...(openResult ? { open: openResult } : {}),
    connected: true,
    status: finalStatus,
  }
}

async function stopRunner({ port = 7788, standalone = false } = {}) {
  const keys = standalone ? ['standalone'] : [port, 'standalone']
  const stopped = []
  for (const key of keys) {
    const meta = readRunnerPidMeta(key)
    if (!meta?.pid) continue
    if (!isProcessAlive(meta.pid)) {
      removeRunnerPidMeta(key)
      continue
    }
    const ok = await terminateProcess(meta.pid)
    if (!ok) {
      return {
        ok: false,
        stopped: false,
        stillRunning: true,
        pid: meta.pid,
        port: meta.port,
        error: `无法终止 Runner 进程（PID ${meta.pid}），请手动关闭`,
      }
    }
    removeRunnerPidMeta(key)
    stopped.push({ pid: meta.pid, port: meta.port })
    if (!standalone) break
  }

  if (stopped.length) {
    return { ok: true, stopped: true, pid: stopped[0].pid, port: stopped[0].port }
  }
  return { ok: true, stopped: false, port, message: `没有记录到由 pot-dev run 启动的运行中 Runner（端口 ${port}）` }
}

async function runnerStatus({ port = 7788, version = POT_DEV_VERSION, cacheDir, platform, arch } = {}) {
  const plat = detectRunnerPlatform(platform, arch)
  const { ver, tag } = normalizeReleaseVersion(version)
  const versionDir = resolveRunnerVersionDir({ version, cacheDir })
  const executable = plat ? getRunnerExecPath(versionDir, plat) : null
  const installed = !!(executable && fs.existsSync(executable))
  const meta = installed ? readRunnerMeta(versionDir) : null
  const pidMeta = readRunnerPidMeta(port) ?? readRunnerPidMeta('standalone')
  const processAlive = !!(pidMeta?.pid && isProcessAlive(pidMeta.pid))
  const devStatus = await probeServer(port, 500)

  return {
    ok: true,
    version: tag,
    platform: plat?.id ?? `${platform ?? process.platform}/${arch ?? process.arch}`,
    installed,
    cacheDir: versionDir,
    runnerPath: executable,
    meta,
    process: processAlive ? { running: true, pid: pidMeta.pid, port: pidMeta.port, target: pidMeta.target } : { running: false },
    devServer: devStatus ? { running: true, port, runnerConnected: !!devStatus.runner?.connected, game: devStatus.game ?? null } : { running: false, port },
  }
}

module.exports = {
  POT_DEV_VERSION,
  META_FILE,
  detectRunnerPlatform,
  resolveRunnerCacheRoot,
  resolveRunnerVersionDir,
  buildRunnerAssetUrl,
  getRunnerExecPath,
  readRunnerMeta,
  ensureRunner,
  runRunner,
  stopRunner,
  runnerStatus,
  runnerPidFileOf,
}
