/**
 * pot-dev release：无需预先 clone pot 仓库，按当前 pot-dev 自身版本号（tag v<version>）
 * 自动下载并缓存同版本 pot 仓库到用户公共目录（默认 ~/.pot/repos/<version>/），
 * 准备好仓库内未入库的依赖（js/node_modules、third_party/puerts、可选中文字体），
 * 再转发调用该仓库的 js/devserver/cli.js release 完成 Unity -batchmode 多平台出包。
 *
 * 优势：
 * - 单一事实来源：player/、packages/com.pot.build、native/pot_gfx 与 js/devserver/release.js 均来自同一 tag，严格版本对齐；
 * - pot-dev 保持轻量，不重复维护出包脚本与 subset-font 等重依赖；
 * - 公共缓存跨游戏共享，首次下载与准备完成后后续出包直接复用；也支持 --repo / POT_REPO_DIR 指定本地已有仓库。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')
const { extractZip } = require('./zip')
const {
  POT_DEV_VERSION,
  RELEASES_BASE,
  normalizeReleaseVersion,
  downloadFile,
} = require('./release-asset')

const META_FILE = '.pot-repo-meta.json'
const DEFAULT_PUERTS_VERSION = '3.0.5'
const DEFAULT_PUERTS_BASE = 'https://github.com/Tencent/puerts/releases/download'
const DEFAULT_FONT_URL = 'https://github.com/notofonts/noto-cjk/raw/main/Sans/SubsetOTF/SC/NotoSansSC-Regular.otf'

const PLATFORM_ALIAS = {
  win64: 'win64',
  windows: 'win64',
  win: 'win64',
  android: 'android',
  apk: 'android',
  webgl: 'webgl',
  web: 'webgl',
  macos: 'macos',
  mac: 'macos',
  osx: 'macos',
  darwin: 'macos',
  ios: 'ios',
  iphone: 'ios',
  ipad: 'ios',
}

function defaultReleasePlatform(hostPlatform = process.platform) {
  return hostPlatform === 'darwin' ? 'macos' : 'win64'
}

function normalizeReleasePlatform(name) {
  const key = String(name ?? '').trim().toLowerCase()
  const platform = PLATFORM_ALIAS[key]
  if (!platform) throw new Error(`不支持的平台：${name}（可选 win64 | android | webgl | macos | ios）`)
  return platform
}

function parseReleasePlatforms(input, hostPlatform = process.platform) {
  const raw = input && input !== true ? String(input) : defaultReleasePlatform(hostPlatform)
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (!list.length) throw new Error('平台列表不能为空（可选 win64 | android | webgl | macos | ios）')
  return [...new Set(list.map(normalizeReleasePlatform))]
}

function resolveRepoCacheRoot(cacheDir) {
  const raw = cacheDir || process.env.POT_REPO_CACHE || path.join(os.homedir(), '.pot', 'repos')
  return path.resolve(raw)
}

function resolveRepoVersionDir({ version = POT_DEV_VERSION, cacheDir } = {}) {
  const { ver } = normalizeReleaseVersion(version)
  return path.join(resolveRepoCacheRoot(cacheDir), ver)
}

function resolveFontCacheFile(fontCacheDir) {
  const root = fontCacheDir || process.env.POT_FONT_CACHE || path.join(os.homedir(), '.pot', 'fonts')
  return path.join(path.resolve(root), 'NotoSansSC-Regular.otf')
}

/** 构造同版本 tag 的 GitHub 源码归档直链（不走匿名 api.github.com，避免限流） */
function buildRepoArchiveUrl(version = POT_DEV_VERSION, releasesBase = process.env.POT_RELEASES_BASE || RELEASES_BASE) {
  const { tag } = normalizeReleaseVersion(version)
  const base = releasesBase.replace(/\/+$/, '')
  return {
    version: tag,
    url: `${base}/archive/refs/tags/${encodeURIComponent(tag)}.zip`,
  }
}

function isValidPotRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false
  return (
    fs.existsSync(path.join(dir, 'js/devserver/cli.js')) &&
    fs.existsSync(path.join(dir, 'player/Packages/manifest.json'))
  )
}

function readRepoMeta(dir) {
  const file = path.join(dir, META_FILE)
  if (!fs.existsSync(file)) return null
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function hasJsDeps(repoDir) {
  return (
    fs.existsSync(path.join(repoDir, 'js/node_modules/esbuild/package.json')) &&
    fs.existsSync(path.join(repoDir, 'js/node_modules/subset-font/package.json'))
  )
}

function hasRuntimeDist(repoDir) {
  return (
    fs.existsSync(path.join(repoDir, 'packages/com.pot.core/Runtime/Resources/pot/core.cjs')) &&
    fs.existsSync(path.join(repoDir, 'packages/com.pot.core/Runtime/Resources/pot/kits.json'))
  )
}

function hasPuerts(repoDir) {
  const root = path.join(repoDir, 'third_party/puerts')
  for (const name of ['core', 'v8', 'webgl']) {
    if (!fs.existsSync(path.join(root, name, 'package.json'))) return false
  }
  const webglCliPkg = path.join(root, 'webgl/Cli/Javascripts~/package.json')
  if (fs.existsSync(webglCliPkg) && !fs.existsSync(path.join(root, 'webgl/Cli/Javascripts~/node_modules/glob/package.json'))) {
    return false
  }
  return true
}

/** 从缓存仓库的 .github/workflows/ci.yml 读取对应的 PUERTS_VERSION，读不到则回退默认值 */
function detectPuertsVersion(repoDir, explicit) {
  const given = explicit || process.env.POT_PUERTS_VERSION
  if (given) return String(given).trim().replace(/^v/i, '')
  const ciFile = path.join(repoDir, '.github/workflows/ci.yml')
  if (fs.existsSync(ciFile)) {
    try {
      const m = /^\s*PUERTS_VERSION:\s*([^\s#]+)/m.exec(fs.readFileSync(ciFile, 'utf8'))
      if (m?.[1]) return m[1].trim().replace(/^['"]|['"]$/g, '')
    } catch {}
  }
  return DEFAULT_PUERTS_VERSION
}

function inspectRepo(repoDir) {
  const repo = isValidPotRepo(repoDir)
  const jsDeps = repo && hasJsDeps(repoDir)
  const runtimeDist = repo && hasRuntimeDist(repoDir)
  const puerts = repo && hasPuerts(repoDir)
  return {
    repo,
    jsDeps,
    runtimeDist,
    puerts,
    prepared: repo && jsDeps && runtimeDist && puerts,
  }
}

function spawnNpmSync(args, options = {}) {
  if (process.platform === 'win32') {
    const cmd = process.env.ComSpec || 'cmd.exe'
    return spawnSync(cmd, ['/d', '/s', '/c', 'npm.cmd', ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: options.stdio ?? 'inherit',
      windowsHide: true,
    })
  }
  return spawnSync('npm', args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: options.stdio ?? 'inherit',
  })
}

function extractArchive(archiveFile, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  const lower = archiveFile.toLowerCase()
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const r = spawnSync('tar', ['-xzf', archiveFile, '-C', destDir], { encoding: 'utf8', windowsHide: true })
    if (r.status !== 0) {
      throw new Error(`tar 解压失败：${(r.stderr || r.stdout || r.error?.message || '').trim()}`)
    }
    return
  }
  if (process.platform === 'darwin') {
    const r = spawnSync('ditto', ['-x', '-k', archiveFile, destDir], { encoding: 'utf8' })
    if (r.status === 0) return
  }
  const tar = spawnSync('tar', ['-xf', archiveFile, '-C', destDir], { encoding: 'utf8', windowsHide: true })
  if (tar.status === 0 && fs.readdirSync(destDir).length > 0) return
  extractZip(fs.readFileSync(archiveFile), destDir)
}

/** GitHub archive 通常含一层顶目录（如 pot-0.5.4/），剥离该层并返回真正的仓库根 */
function findExtractedRepoRoot(extractDir) {
  if (isValidPotRepo(extractDir)) return extractDir
  const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('__MACOSX'))
  for (const e of entries) {
    const sub = path.join(extractDir, e.name)
    if (isValidPotRepo(sub)) return sub
  }
  return null
}

/**
 * 确保当前锁定版本的 pot 仓库已在本地缓存就绪（只管源码下载与缓存，不含依赖安装）。
 */
async function ensurePotRepo(options = {}) {
  const targetVersion = options.version ?? POT_DEV_VERSION
  const { ver, tag } = normalizeReleaseVersion(targetVersion)

  const customRepo = options.repo || process.env.POT_REPO_DIR
  if (customRepo) {
    const abs = path.resolve(customRepo)
    if (!isValidPotRepo(abs)) {
      return { ok: false, error: `指定的 pot 仓库无效（缺少 js/devserver/cli.js 或 player/Packages/manifest.json）：${abs}` }
    }
    return {
      ok: true,
      dir: abs,
      version: tag,
      source: 'custom',
      cached: true,
      meta: readRepoMeta(abs),
    }
  }

  const cacheRoot = resolveRepoCacheRoot(options.cacheDir)
  const versionDir = path.join(cacheRoot, ver)
  const existingMeta = readRepoMeta(versionDir)

  if (!options.force && isValidPotRepo(versionDir)) {
    return {
      ok: true,
      dir: versionDir,
      version: existingMeta?.version ?? tag,
      source: 'cache',
      cached: true,
      meta: existingMeta,
    }
  }

  const archiveInfo = options.repoUrl
    ? { version: 'custom', url: options.repoUrl }
    : buildRepoArchiveUrl(targetVersion, options.releasesBase)

  fs.mkdirSync(cacheRoot, { recursive: true })
  const stageRoot = fs.mkdtempSync(path.join(cacheRoot, `.tmp-${ver}-`))
  const ext = /\.(tar\.gz|tgz)$/i.test(archiveInfo.url) ? '.tar.gz' : '.zip'
  const archiveFile = path.join(stageRoot, `pot${ext}`)
  const extractDir = path.join(stageRoot, 'extract')

  try {
    if (!options.quiet) {
      process.stderr.write(`[pot-dev] 正在下载 pot 仓库 ${tag}（${archiveInfo.url}）到公共缓存 ${versionDir} ...\n`)
    }
    await downloadFile(archiveInfo.url, archiveFile, options.downloadTimeoutMs ?? options.timeoutMs ?? 300000)
    extractArchive(archiveFile, extractDir)
    const repoRoot = findExtractedRepoRoot(extractDir)
    if (!repoRoot) {
      throw new Error('解压后的仓库归档中未找到 js/devserver/cli.js 或 player/Packages/manifest.json')
    }

    const meta = {
      source: options.repoUrl ? 'custom-url' : 'tag-archive',
      version: archiveInfo.version,
      url: archiveInfo.url,
      downloadedAt: new Date().toISOString(),
    }
    fs.writeFileSync(path.join(repoRoot, META_FILE), JSON.stringify(meta, null, 2) + '\n', 'utf8')

    fs.rmSync(versionDir, { recursive: true, force: true })
    try {
      fs.renameSync(repoRoot, versionDir)
    } catch {
      fs.cpSync(repoRoot, versionDir, { recursive: true })
    }

    return {
      ok: true,
      dir: versionDir,
      version: archiveInfo.version,
      source: meta.source,
      url: archiveInfo.url,
      cached: false,
      meta,
    }
  } catch (err) {
    return {
      ok: false,
      dir: versionDir,
      error: `下载或解压 pot 仓库 ${tag} 失败（${archiveInfo.url}）：${err?.message ?? err}`,
    }
  } finally {
    try { fs.rmSync(stageRoot, { recursive: true, force: true }) } catch {}
  }
}

/** 从本地目录或 Puerts GitHub Releases 安装 core / v8 / webgl 到 <repoDir>/third_party/puerts/ */
async function ensurePuerts(repoDir, options = {}) {
  if (!options.force && hasPuerts(repoDir)) {
    return { ok: true, skipped: true, version: detectPuertsVersion(repoDir, options.puertsVersion) }
  }
  const say = options.quiet ? () => {} : (msg) => process.stderr.write(`${msg}\n`)
  const puertsVersion = detectPuertsVersion(repoDir, options.puertsVersion)
  const destRoot = path.join(repoDir, 'third_party/puerts')
  const localSrc = options.puertsDir || process.env.POT_PUERTS_DIR

  let srcRoot = localSrc ? path.resolve(localSrc) : null
  let tempRoot = null

  try {
    if (!srcRoot) {
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `pot-puerts-${puertsVersion}-`))
      const extractDir = path.join(tempRoot, 'src')
      fs.mkdirSync(extractDir, { recursive: true })
      const base = String(options.puertsBase || process.env.POT_PUERTS_BASE || DEFAULT_PUERTS_BASE).replace(/\/+$/, '')
      for (const name of ['Core', 'V8', 'Webgl']) {
        const url = `${base}/Unity_v${puertsVersion}/PuerTS_${name}_${puertsVersion}.tar.gz`
        const file = path.join(tempRoot, `PuerTS_${name}_${puertsVersion}.tar.gz`)
        say(`[pot-dev] 正在下载 PuerTS_${name} ${puertsVersion} (${url}) ...`)
        await downloadFile(url, file, options.downloadTimeoutMs ?? 300000)
        extractArchive(file, extractDir)
      }
      srcRoot = extractDir
    }

    for (const name of ['core', 'v8', 'webgl']) {
      if (!fs.existsSync(path.join(srcRoot, name, 'package.json'))) {
        throw new Error(`Puerts 源目录缺少 ${name}/package.json（${srcRoot}）`)
      }
    }

    fs.mkdirSync(destRoot, { recursive: true })
    for (const name of ['core', 'v8', 'webgl']) {
      const target = path.join(destRoot, name)
      fs.rmSync(target, { recursive: true, force: true })
      fs.cpSync(path.join(srcRoot, name), target, { recursive: true })
    }

    const webglCliDir = path.join(destRoot, 'webgl/Cli/Javascripts~')
    if (fs.existsSync(path.join(webglCliDir, 'package.json')) && !fs.existsSync(path.join(webglCliDir, 'node_modules/glob/package.json'))) {
      say('[pot-dev] 正在安装 Puerts WebGL 后处理工具依赖 ...')
      const res = spawnNpmSync(['install', '--no-audit', '--no-fund'], {
        cwd: webglCliDir,
        stdio: options.quiet ? 'pipe' : 'inherit',
      })
      if (res.status !== 0) {
        throw new Error(`安装 Puerts WebGL CLI 依赖失败（exit ${res.status}）`)
      }
    }

    return { ok: true, skipped: false, version: puertsVersion, dest: destRoot }
  } finally {
    if (tempRoot) {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
    }
  }
}

/**
 * 准备缓存 pot 仓库中未入库的出包依赖：
 * 1. js/node_modules（esbuild、subset-font 等）
 * 2. packages/com.pot.core/Runtime/Resources/pot/core.cjs & kits.json（缺时才编）
 * 3. third_party/puerts/{core,v8,webgl}（含 webgl CLI 依赖）
 */
async function preparePotRepo(options = {}) {
  const ensured = await ensurePotRepo(options)
  if (!ensured.ok) return ensured

  const repoDir = ensured.dir
  const say = options.quiet ? () => {} : (msg) => process.stderr.write(`${msg}\n`)
  const steps = []

  try {
    if (options.force || !hasJsDeps(repoDir)) {
      const jsDir = path.join(repoDir, 'js')
      const hasLock = fs.existsSync(path.join(jsDir, 'package-lock.json'))
      const npmCmd = hasLock ? 'ci' : 'install'
      say(`[pot-dev] 正在安装 pot 仓库 JS 依赖（js/: npm ${npmCmd}）...`)
      const res = spawnNpmSync([npmCmd, '--no-audit', '--no-fund'], {
        cwd: jsDir,
        stdio: options.quiet ? 'pipe' : 'inherit',
      })
      if (res.status !== 0) {
        throw new Error(`pot 仓库 js/ 依赖安装失败（npm ${npmCmd} exit ${res.status}）`)
      }
      steps.push('jsDeps')
    }

    if (options.force || !hasRuntimeDist(repoDir)) {
      const buildScript = path.join(repoDir, 'js/scripts/build.js')
      if (!fs.existsSync(buildScript)) throw new Error(`找不到运行时构建脚本：${buildScript}`)
      say('[pot-dev] 正在构建 pot JS 运行时产物（js/scripts/build.js）...')
      const res = spawnSync(process.execPath, [buildScript], {
        cwd: path.join(repoDir, 'js'),
        stdio: options.quiet ? 'pipe' : 'inherit',
        windowsHide: true,
      })
      if (res.status !== 0) {
        throw new Error(`构建 pot JS 运行时失败（exit ${res.status}）`)
      }
      steps.push('runtimeDist')
    }

    if (!options.skipPuerts) {
      const puerts = await ensurePuerts(repoDir, options)
      if (!puerts.skipped) steps.push('puerts')
    }

    return {
      ok: true,
      dir: repoDir,
      version: ensured.version,
      source: ensured.source,
      cached: ensured.cached,
      steps,
      checks: inspectRepo(repoDir),
      puertsVersion: detectPuertsVersion(repoDir, options.puertsVersion),
    }
  } catch (err) {
    return {
      ok: false,
      dir: repoDir,
      version: ensured.version,
      error: err?.message ?? String(err),
      checks: inspectRepo(repoDir),
    }
  }
}

/** 检测本机是否已安装开源 Noto Sans SC / 思源黑体（与 js/devserver/font.js 保持一致） */
function hasSystemCjkFont() {
  const names = [
    'NotoSansSC-Regular.otf', 'NotoSansSC-Regular.ttf', 'Noto Sans SC (TrueType).otf', 'Noto Sans SC.otf',
    'NotoSansCJKsc-Regular.otf', 'NotoSansCJK-Regular.ttc',
    'SourceHanSansSC-Regular.otf', 'SourceHanSansCN-Regular.otf', 'SourceHanSansCN-Normal.ttf', 'SourceHanSansCN-Normal.otf',
  ]
  const dirs = []
  if (process.platform === 'win32') {
    dirs.push(path.join(process.env.WINDIR ?? 'C:/Windows', 'Fonts'))
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft/Windows/Fonts'))
  } else if (process.platform === 'darwin') {
    dirs.push('/Library/Fonts', path.join(os.homedir(), 'Library/Fonts'))
  } else {
    dirs.push('/usr/share/fonts/opentype/noto', '/usr/share/fonts/noto-cjk', '/usr/share/fonts/truetype', path.join(os.homedir(), '.fonts'))
  }
  for (const d of dirs) {
    for (const n of names) {
      if (fs.existsSync(path.join(d, n))) return true
    }
  }
  return false
}

/** 若未配置字体且本机无开源中文字体，尝试自动缓存一份 NotoSansSC-Regular.otf 供 release 裁切子集（失败不阻断） */
async function ensureReleaseFont(gameDir, options = {}) {
  if (options.skipFont || process.env.POT_FONT) return process.env.POT_FONT || null
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(gameDir, 'manifest.json'), 'utf8'))
    if (manifest?.release?.font) return null
  } catch {}
  if (hasSystemCjkFont()) return null

  const cacheFile = resolveFontCacheFile(options.fontCacheDir)
  if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0) return cacheFile

  const url = options.fontUrl || process.env.POT_FONT_URL || DEFAULT_FONT_URL
  try {
    if (!options.quiet) {
      process.stderr.write(`[pot-dev] 本机未检测到 Noto Sans SC 字体，正在下载缓存到 ${cacheFile} ...\n`)
    }
    await downloadFile(url, cacheFile, options.downloadTimeoutMs ?? 120000)
    return cacheFile
  } catch (err) {
    if (!options.quiet) {
      process.stderr.write(`[pot-dev] 警告：自动下载 Noto Sans SC 字体失败（${err?.message ?? err}），将由 Unity 出包逻辑自行回退\n`)
    }
    return null
  }
}

function releaseStatus(options = {}) {
  const targetVersion = options.version ?? POT_DEV_VERSION
  const { tag } = normalizeReleaseVersion(targetVersion)
  const customRepo = options.repo || process.env.POT_REPO_DIR
  const cacheDir = resolveRepoCacheRoot(options.cacheDir)
  const repoDir = customRepo ? path.resolve(customRepo) : resolveRepoVersionDir({ version: targetVersion, cacheDir })
  const checks = inspectRepo(repoDir)
  const archive = buildRepoArchiveUrl(targetVersion, options.releasesBase)
  return {
    ok: true,
    version: tag,
    source: customRepo ? 'custom' : 'cache',
    cacheDir,
    repoDir,
    cached: checks.repo,
    prepared: checks.prepared,
    checks,
    puertsVersion: checks.repo ? detectPuertsVersion(repoDir, options.puertsVersion) : DEFAULT_PUERTS_VERSION,
    archiveUrl: archive.url,
    meta: readRepoMeta(repoDir),
  }
}

/**
 * 构建转发给 <repoDir>/js/devserver/cli.js release 的参数。
 * 所有路径均基于调用方 cwd 转为绝对路径，避免子进程以 repoDir 为 cwd 时相对路径错位。
 */
function buildForwardReleaseArgs({ gameDir, platforms, out, unity, project, cwd = process.cwd() }) {
  const absGameDir = path.resolve(cwd, gameDir ?? '.')
  const resolvedOut = out
    ? path.resolve(cwd, out)
    : (platforms.length === 1
      ? path.join(absGameDir, '.pot', 'release', platforms[0])
      : path.join(absGameDir, '.pot', 'release'))

  const cliArgs = ['release', absGameDir, '--platform', platforms.join(','), '--out', resolvedOut]
  if (unity) cliArgs.push('--unity', path.resolve(cwd, unity))
  if (project) cliArgs.push('--project', path.resolve(cwd, project))
  return { absGameDir, resolvedOut, cliArgs }
}

/**
 * pot-dev release 主流程：
 * 1. 先校验游戏目录（manifest.json）与目标平台，避免无效参数白下仓库；
 * 2. 下载并准备好与当前 pot-dev 严格同版本的 pot 仓库（~/.pot/repos/<version>/）及依赖；
 * 3. 转发调用 <repoDir>/js/devserver/cli.js release 完成实际出包。
 */
async function releaseGameWithPotRepo(options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const absGameDir = path.resolve(cwd, options.gameDir ?? '.')
  if (!fs.existsSync(path.join(absGameDir, 'manifest.json'))) {
    return { ok: false, error: `游戏目录下找不到 manifest.json：${absGameDir}` }
  }

  let platforms
  try {
    platforms = parseReleasePlatforms(options.platform, options.hostPlatform)
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) }
  }

  const prepared = await preparePotRepo(options)
  if (!prepared.ok) return prepared

  const repoDir = prepared.dir
  const cliPath = path.join(repoDir, 'js/devserver/cli.js')
  const { resolvedOut, cliArgs } = buildForwardReleaseArgs({
    gameDir: absGameDir,
    platforms,
    out: options.out,
    unity: options.unity,
    project: options.project,
    cwd,
  })

  const env = { ...process.env, ...(options.env ?? {}) }
  const fontFile = await ensureReleaseFont(absGameDir, options)
  if (fontFile && !env.POT_FONT) env.POT_FONT = fontFile

  if (!options.quiet) {
    process.stderr.write(`[pot-dev] 使用 pot 仓库 ${repoDir}（${prepared.version}）执行 release（平台：${platforms.join(', ')}，输出：${resolvedOut}）...\n`)
  }

  const stdio = options.stdio ?? 'inherit'
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...cliArgs], {
      cwd: repoDir,
      env,
      stdio,
    })
    child.on('error', reject)
    child.on('exit', (code) => resolve(code ?? 1))
  })

  return {
    ok: exitCode === 0,
    exitCode,
    repoDir,
    version: prepared.version,
    gameDir: absGameDir,
    platforms,
    out: resolvedOut,
    forwardedArgs: cliArgs,
  }
}

module.exports = {
  META_FILE,
  DEFAULT_PUERTS_VERSION,
  DEFAULT_PUERTS_BASE,
  DEFAULT_FONT_URL,
  defaultReleasePlatform,
  normalizeReleasePlatform,
  parseReleasePlatforms,
  resolveRepoCacheRoot,
  resolveRepoVersionDir,
  resolveFontCacheFile,
  buildRepoArchiveUrl,
  isValidPotRepo,
  inspectRepo,
  detectPuertsVersion,
  ensurePotRepo,
  ensurePuerts,
  preparePotRepo,
  ensureReleaseFont,
  releaseStatus,
  buildForwardReleaseArgs,
  releaseGameWithPotRepo,
}
