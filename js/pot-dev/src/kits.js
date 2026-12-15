/**
 * 从 GitHub Releases 下载最新版本的官方套件（pot-kits-*.zip）并解压到目标目录（如 <游戏目录>/.pot/kits）。
 * - 优先通过 https://github.com/chexiongsheng/pot/releases/latest 的重定向直接定位最新 tag 与下载链接，避免触发 api.github.com 匿名限流；
 * - 若直连失败，再尝试 GitHub Releases API（若存在 GITHUB_TOKEN / GH_TOKEN 自动附带鉴权）；
 * - 网络不可用或最新 Release 尚未包含 kits 压缩包时，可自动回退复制本地兜底套件（仓库 kits/ 或随包发布的 assets/kits/）。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { extractZip } = require('./zip')
const { resolveFallbackKitsDir, hasAnyKit } = require('./paths')

const DEFAULT_RELEASES_API = 'https://api.github.com/repos/chexiongsheng/pot/releases/latest'
const RELEASES_PAGE = 'https://github.com/chexiongsheng/pot/releases/latest'
const KITS_ASSET_RE = /^pot-kits-.*\.zip$/i

function copyDirSync(src, dst) {
  let count = 0
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) count += copyDirSync(s, d)
    else if (entry.isFile()) {
      fs.copyFileSync(s, d)
      count++
    }
  }
  return count
}

async function fetchWithTimeout(url, headers = {}, timeoutMs = 20000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'pot-dev', ...headers },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} (${url})`)
    return res
  } finally {
    clearTimeout(timer)
  }
}

/** 通过 github.com/.../releases/latest 重定向获取最新 tag，无 API 限流 */
async function resolveLatestTagFromWeb(releasesPage = RELEASES_PAGE, timeoutMs = 20000) {
  const res = await fetchWithTimeout(releasesPage, {}, timeoutMs)
  const finalUrl = res.url || ''
  const m = /\/releases\/tag\/([^/?#]+)$/.exec(finalUrl)
  if (!m) throw new Error(`无法从 ${finalUrl || releasesPage} 解析最新 Release 标签`)
  const tag = decodeURIComponent(m[1])
  const ver = tag.replace(/^v/i, '')
  const base = finalUrl.replace(/\/releases\/tag\/[^/?#]+$/, '')
  return {
    version: tag,
    name: `pot-kits-${ver}.zip`,
    url: `${base}/releases/download/${encodeURIComponent(tag)}/pot-kits-${ver}.zip`,
  }
}

/** 通过 GitHub Releases API 查找最新 Release 中的 pot-kits-*.zip 资产 */
async function resolveLatestKitsAssetFromApi(apiUrl = process.env.POT_RELEASES_API || DEFAULT_RELEASES_API, timeoutMs = 20000) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  const headers = { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
  const res = await fetchWithTimeout(apiUrl, headers, timeoutMs)
  const data = await res.json()
  const assets = Array.isArray(data?.assets) ? data.assets : []
  const asset = assets.find((a) => KITS_ASSET_RE.test(String(a?.name ?? '')))
  if (!asset || !asset.browser_download_url) {
    throw new Error(`最新 Release（${data?.tag_name ?? 'unknown'}）中未找到 pot-kits-*.zip 产物`)
  }
  return {
    version: String(data.tag_name ?? 'latest'),
    name: String(asset.name),
    url: String(asset.browser_download_url),
  }
}

async function readZipSource(urlOrFile, timeoutMs = 30000) {
  if (/^https?:\/\//i.test(urlOrFile)) {
    const res = await fetchWithTimeout(urlOrFile, {}, timeoutMs)
    return Buffer.from(await res.arrayBuffer())
  }
  const filePath = urlOrFile.startsWith('file://') ? new URL(urlOrFile) : path.resolve(urlOrFile)
  return fs.readFileSync(filePath)
}

/** 解析并下载最新 kits zip Buffer */
async function fetchLatestKitsZip(options = {}) {
  const timeoutMs = options.timeoutMs ?? 20000
  if (options.kitsUrl) {
    return { version: 'custom', url: options.kitsUrl, zipBuf: await readZipSource(options.kitsUrl, Math.max(timeoutMs, 30000)) }
  }
  const errors = []
  if (!options.apiUrl && !process.env.POT_RELEASES_API) {
    try {
      const web = await resolveLatestTagFromWeb(RELEASES_PAGE, timeoutMs)
      const zipBuf = await readZipSource(web.url, Math.max(timeoutMs, 30000))
      return { version: web.version, url: web.url, zipBuf }
    } catch (err) {
      errors.push(err?.message ?? String(err))
    }
  }
  try {
    const api = await resolveLatestKitsAssetFromApi(options.apiUrl, timeoutMs)
    const zipBuf = await readZipSource(api.url, Math.max(timeoutMs, 30000))
    return { version: api.version, url: api.url, zipBuf }
  } catch (err) {
    errors.push(err?.message ?? String(err))
  }
  throw new Error(errors.join('；'))
}

/**
 * 下载并解压官方 kits 到 destDir。
 * options:
 *   kitsUrl?: string      指定 zip 的 URL 或本地路径（跳过 GitHub 查询）
 *   apiUrl?: string       覆盖 releases/latest API 地址
 *   fallback?: boolean    下载失败时是否回退本地内置 kits（默认 true）
 *   timeoutMs?: number    网络超时（默认 20000）
 */
async function downloadKits(destDir, options = {}) {
  const target = path.resolve(destDir)
  const allowFallback = options.fallback !== false
  let downloadError = null

  try {
    const { version, url, zipBuf } = await fetchLatestKitsZip(options)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-kits-'))
    try {
      const files = extractZip(zipBuf, tmp, { stripPrefix: 'kits' })
      if (!hasAnyKit(tmp)) throw new Error('下载的 kits 压缩包中未发现有效套件目录（缺少 <kit>/index.ts）')
      fs.rmSync(target, { recursive: true, force: true })
      fs.mkdirSync(path.dirname(target), { recursive: true })
      copyDirSync(tmp, target)
      const meta = { source: 'release', version, url, downloadedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(target, '.pot-kits-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
      return { ok: true, dir: target, source: 'release', version, url, files: files.length }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  } catch (err) {
    downloadError = err?.message ?? String(err)
  }

  if (allowFallback) {
    const fallbackDir = resolveFallbackKitsDir()
    if (fallbackDir) {
      fs.rmSync(target, { recursive: true, force: true })
      const files = copyDirSync(fallbackDir, target)
      const meta = { source: 'fallback', from: fallbackDir, downloadedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(target, '.pot-kits-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
      return {
        ok: true,
        dir: target,
        source: 'fallback',
        fallback: true,
        files,
        warning: `从 ${RELEASES_PAGE} 下载 kits 失败（${downloadError}），已回退使用内置套件副本`,
      }
    }
  }

  return {
    ok: false,
    dir: target,
    error: `从 ${RELEASES_PAGE} 下载 kits 失败：${downloadError}`,
  }
}

module.exports = {
  DEFAULT_RELEASES_API,
  RELEASES_PAGE,
  KITS_ASSET_RE,
  resolveLatestTagFromWeb,
  resolveLatestKitsAssetFromApi,
  downloadKits,
}
