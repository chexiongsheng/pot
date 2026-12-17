/**
 * 从 GitHub Releases 按当前 pot-dev 自身版本号下载对应版本 zip 产物的共用实现：
 * - 默认锁定到 pot-dev/package.json 的 version（对应 Release tag v<version>），保证 pot-dev、kits、.d.ts、Runner 版本严格一致；
 * - 优先直接请求 https://github.com/chexiongsheng/pot/releases/download/v<ver>/<asset>，无需调用 api.github.com，避免匿名限流；
 * - 若直连失败或配置了 apiUrl / POT_RELEASES_API，再回退查询对应 tag 的 GitHub Releases API（/releases/tags/v<ver>，同样锁定版本）；
 * - 支持传入自定义 URL 或本地文件路径，便于离线与测试。
 */
const fs = require('fs')
const path = require('path')
const { Readable } = require('stream')
const { pipeline } = require('stream/promises')

const POT_DEV_VERSION = require('../package.json').version
const RELEASES_BASE = 'https://github.com/chexiongsheng/pot'
const RELEASES_API_BASE = 'https://api.github.com/repos/chexiongsheng/pot/releases/tags'

function normalizeReleaseVersion(version = POT_DEV_VERSION) {
  const raw = String(version ?? '').trim()
  if (!raw) throw new Error('Release 版本号不能为空')
  const ver = raw.replace(/^v/i, '')
  const tag = `v${ver}`
  return { ver, tag }
}

function releaseTagPage(version = POT_DEV_VERSION, releasesBase = process.env.POT_RELEASES_BASE || RELEASES_BASE) {
  const { tag } = normalizeReleaseVersion(version)
  return `${releasesBase.replace(/\/+$/, '')}/releases/tag/${encodeURIComponent(tag)}`
}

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
      headers: { 'User-Agent': `pot-dev/${POT_DEV_VERSION}`, ...headers },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} (${url})`)
    return res
  } finally {
    clearTimeout(timer)
  }
}

/** 根据锁定版本号直接拼出 GitHub Release 资产直链（无 API 限流） */
function buildReleaseAssetUrl(assetNameForVer, version = POT_DEV_VERSION, releasesBase = process.env.POT_RELEASES_BASE || RELEASES_BASE) {
  const { ver, tag } = normalizeReleaseVersion(version)
  const base = releasesBase.replace(/\/+$/, '')
  const name = assetNameForVer(ver, tag)
  return {
    version: tag,
    name,
    url: `${base}/releases/download/${encodeURIComponent(tag)}/${name}`,
  }
}

/** 通过指定 tag 的 GitHub Releases API 查找匹配 assetRe 的 zip 资产 */
async function resolveReleaseAssetFromApi(assetRe, label, version = POT_DEV_VERSION, apiUrl, timeoutMs = 20000) {
  const { tag } = normalizeReleaseVersion(version)
  const targetApi = apiUrl || process.env.POT_RELEASES_API || `${RELEASES_API_BASE}/${encodeURIComponent(tag)}`
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  const headers = { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
  const res = await fetchWithTimeout(targetApi, headers, timeoutMs)
  const data = await res.json()
  const assets = Array.isArray(data?.assets) ? data.assets : []
  const asset = assets.find((a) => assetRe.test(String(a?.name ?? '')))
  if (!asset || !asset.browser_download_url) {
    throw new Error(`Release ${data?.tag_name ?? tag} 中未找到 ${label} 产物`)
  }
  return {
    version: String(data.tag_name ?? tag),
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

async function downloadFile(urlOrFile, destFile, timeoutMs = 300000) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true })
  if (/^https?:\/\//i.test(urlOrFile)) {
    const res = await fetchWithTimeout(urlOrFile, {}, timeoutMs)
    try {
      if (res.body) {
        await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destFile))
      } else {
        fs.writeFileSync(destFile, Buffer.from(await res.arrayBuffer()))
      }
      return destFile
    } catch (err) {
      try { fs.rmSync(destFile, { force: true }) } catch {}
      throw err
    }
  }
  const filePath = urlOrFile.startsWith('file://') ? new URL(urlOrFile) : path.resolve(urlOrFile)
  fs.copyFileSync(filePath, destFile)
  return destFile
}

/** 解析并下载对应版本 Release zip Buffer（优先 customUrl → 指定版本直链 → 指定 tag API） */
async function fetchReleaseZip({ customUrl, version = POT_DEV_VERSION, releasesBase, apiUrl, assetNameForVer, assetRe, label, timeoutMs = 20000 }) {
  if (customUrl) {
    return { version: 'custom', url: customUrl, zipBuf: await readZipSource(customUrl, Math.max(timeoutMs, 30000)) }
  }
  const errors = []
  if (!apiUrl && !process.env.POT_RELEASES_API) {
    try {
      const direct = buildReleaseAssetUrl(assetNameForVer, version, releasesBase)
      const zipBuf = await readZipSource(direct.url, Math.max(timeoutMs, 30000))
      return { version: direct.version, url: direct.url, zipBuf }
    } catch (err) {
      errors.push(err?.message ?? String(err))
    }
  }
  try {
    const api = await resolveReleaseAssetFromApi(assetRe, label, version, apiUrl, timeoutMs)
    const zipBuf = await readZipSource(api.url, Math.max(timeoutMs, 30000))
    return { version: api.version, url: api.url, zipBuf }
  } catch (err) {
    errors.push(err?.message ?? String(err))
  }
  throw new Error(errors.join('；'))
}

/** 解析并流式下载对应版本 Release zip 到磁盘文件（适合较大的 Runner 压缩包） */
async function fetchReleaseZipFile({ customUrl, version = POT_DEV_VERSION, releasesBase, apiUrl, assetNameForVer, assetRe, label, destFile, timeoutMs = 300000 }) {
  if (customUrl) {
    await downloadFile(customUrl, destFile, timeoutMs)
    return { version: 'custom', url: customUrl, file: destFile }
  }
  const errors = []
  if (!apiUrl && !process.env.POT_RELEASES_API) {
    try {
      const direct = buildReleaseAssetUrl(assetNameForVer, version, releasesBase)
      await downloadFile(direct.url, destFile, timeoutMs)
      return { version: direct.version, url: direct.url, file: destFile }
    } catch (err) {
      errors.push(err?.message ?? String(err))
    }
  }
  try {
    const api = await resolveReleaseAssetFromApi(assetRe, label, version, apiUrl, Math.min(timeoutMs, 30000))
    await downloadFile(api.url, destFile, timeoutMs)
    return { version: api.version, url: api.url, file: destFile }
  } catch (err) {
    errors.push(err?.message ?? String(err))
  }
  throw new Error(errors.join('；'))
}

module.exports = {
  POT_DEV_VERSION,
  RELEASES_BASE,
  RELEASES_API_BASE,
  normalizeReleaseVersion,
  releaseTagPage,
  copyDirSync,
  fetchWithTimeout,
  buildReleaseAssetUrl,
  resolveReleaseAssetFromApi,
  readZipSource,
  downloadFile,
  fetchReleaseZip,
  fetchReleaseZipFile,
}
