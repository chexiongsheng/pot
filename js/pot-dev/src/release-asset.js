/**
 * 从 GitHub Releases（https://github.com/chexiongsheng/pot/releases/latest）下载 zip 产物的共用实现：
 * - 优先通过 releases/latest 页面重定向直接解析最新 tag 与下载直链，避免触发 api.github.com 匿名限流；
 * - 若直连失败，再回退到 GitHub Releases API（若存在 GITHUB_TOKEN / GH_TOKEN 自动附带鉴权）；
 * - 支持传入自定义 URL 或本地文件路径，便于离线与测试。
 */
const fs = require('fs')
const path = require('path')

const DEFAULT_RELEASES_API = 'https://api.github.com/repos/chexiongsheng/pot/releases/latest'
const RELEASES_PAGE = 'https://github.com/chexiongsheng/pot/releases/latest'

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

/** 通过 github.com/.../releases/latest 重定向获取最新 tag 及拼出的资产直链（无 API 限流） */
async function resolveLatestAssetFromWeb(assetNameForVer, releasesPage = RELEASES_PAGE, timeoutMs = 20000) {
  const res = await fetchWithTimeout(releasesPage, {}, timeoutMs)
  const finalUrl = res.url || ''
  const m = /\/releases\/tag\/([^/?#]+)$/.exec(finalUrl)
  if (!m) throw new Error(`无法从 ${finalUrl || releasesPage} 解析最新 Release 标签`)
  const tag = decodeURIComponent(m[1])
  const ver = tag.replace(/^v/i, '')
  const base = finalUrl.replace(/\/releases\/tag\/[^/?#]+$/, '')
  const name = assetNameForVer(ver, tag)
  return {
    version: tag,
    name,
    url: `${base}/releases/download/${encodeURIComponent(tag)}/${name}`,
  }
}

/** 通过 GitHub Releases API 查找最新 Release 中匹配 assetRe 的 zip 资产 */
async function resolveLatestAssetFromApi(assetRe, label, apiUrl = process.env.POT_RELEASES_API || DEFAULT_RELEASES_API, timeoutMs = 20000) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  const headers = { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
  const res = await fetchWithTimeout(apiUrl, headers, timeoutMs)
  const data = await res.json()
  const assets = Array.isArray(data?.assets) ? data.assets : []
  const asset = assets.find((a) => assetRe.test(String(a?.name ?? '')))
  if (!asset || !asset.browser_download_url) {
    throw new Error(`最新 Release（${data?.tag_name ?? 'unknown'}）中未找到 ${label} 产物`)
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

/** 解析并下载最新 Release zip Buffer（优先 customUrl → web 重定向直链 → API） */
async function fetchLatestReleaseZip({ customUrl, apiUrl, assetNameForVer, assetRe, label, timeoutMs = 20000 }) {
  if (customUrl) {
    return { version: 'custom', url: customUrl, zipBuf: await readZipSource(customUrl, Math.max(timeoutMs, 30000)) }
  }
  const errors = []
  if (!apiUrl && !process.env.POT_RELEASES_API) {
    try {
      const web = await resolveLatestAssetFromWeb(assetNameForVer, RELEASES_PAGE, timeoutMs)
      const zipBuf = await readZipSource(web.url, Math.max(timeoutMs, 30000))
      return { version: web.version, url: web.url, zipBuf }
    } catch (err) {
      errors.push(err?.message ?? String(err))
    }
  }
  try {
    const api = await resolveLatestAssetFromApi(assetRe, label, apiUrl, timeoutMs)
    const zipBuf = await readZipSource(api.url, Math.max(timeoutMs, 30000))
    return { version: api.version, url: api.url, zipBuf }
  } catch (err) {
    errors.push(err?.message ?? String(err))
  }
  throw new Error(errors.join('；'))
}

module.exports = {
  DEFAULT_RELEASES_API,
  RELEASES_PAGE,
  copyDirSync,
  fetchWithTimeout,
  resolveLatestAssetFromWeb,
  resolveLatestAssetFromApi,
  readZipSource,
  fetchLatestReleaseZip,
}
