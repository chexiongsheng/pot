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
const {
  DEFAULT_RELEASES_API,
  RELEASES_PAGE,
  copyDirSync,
  resolveLatestAssetFromWeb,
  resolveLatestAssetFromApi,
  fetchLatestReleaseZip,
} = require('./release-asset')

const KITS_ASSET_RE = /^pot-kits-.*\.zip$/i

const resolveLatestTagFromWeb = (releasesPage = RELEASES_PAGE, timeoutMs = 20000) =>
  resolveLatestAssetFromWeb((ver) => `pot-kits-${ver}.zip`, releasesPage, timeoutMs)

const resolveLatestKitsAssetFromApi = (apiUrl, timeoutMs = 20000) =>
  resolveLatestAssetFromApi(KITS_ASSET_RE, 'pot-kits-*.zip', apiUrl, timeoutMs)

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
    const { version, url, zipBuf } = await fetchLatestReleaseZip({
      customUrl: options.kitsUrl,
      apiUrl: options.apiUrl,
      assetNameForVer: (ver) => `pot-kits-${ver}.zip`,
      assetRe: KITS_ASSET_RE,
      label: 'pot-kits-*.zip',
      timeoutMs: options.timeoutMs ?? 20000,
    })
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
