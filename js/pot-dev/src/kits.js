/**
 * 从 GitHub Releases 按当前 pot-dev 版本号下载对应版本的官方套件（pot-kits-<version>.zip）并解压到目标目录（如 <游戏目录>/.pot/kits）。
 * - 默认锁定到 pot-dev 自身版本对应的 tag（v<version>），直接下载直链避免 api.github.com 匿名限流；
 * - 若直连失败，再尝试对应 tag 的 GitHub Releases API（存在 GITHUB_TOKEN / GH_TOKEN 时自动附带鉴权）；
 * - 网络不可用或该版本 Release 尚未包含 kits 压缩包时，可自动回退复制本地兜底套件（仓库 kits/ 或随包发布的 assets/kits/）。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { extractZip } = require('./zip')
const { resolveFallbackKitsDir, hasAnyKit } = require('./paths')
const {
  POT_DEV_VERSION,
  releaseTagPage,
  copyDirSync,
  buildReleaseAssetUrl,
  resolveReleaseAssetFromApi,
  fetchReleaseZip,
} = require('./release-asset')

const KITS_ASSET_RE = /^pot-kits-.*\.zip$/i

const buildKitsAssetUrl = (version = POT_DEV_VERSION, releasesBase) =>
  buildReleaseAssetUrl((ver) => `pot-kits-${ver}.zip`, version, releasesBase)

const resolveKitsAssetFromApi = (version = POT_DEV_VERSION, apiUrl, timeoutMs = 20000) =>
  resolveReleaseAssetFromApi(KITS_ASSET_RE, 'pot-kits-*.zip', version, apiUrl, timeoutMs)

/**
 * 下载并解压与当前 pot-dev 版本匹配的官方 kits 到 destDir。
 * options:
 *   version?: string      覆盖目标版本号（默认 pot-dev/package.json 的 version）
 *   kitsUrl?: string      指定 zip 的 URL 或本地路径（跳过 GitHub 下载）
 *   releasesBase?: string 覆盖 GitHub 仓库根 URL（测试用）
 *   apiUrl?: string       覆盖对应 tag 的 GitHub Releases API 地址
 *   fallback?: boolean    下载失败时是否回退本地内置 kits（默认 true）
 *   timeoutMs?: number    网络超时（默认 20000）
 */
async function downloadKits(destDir, options = {}) {
  const target = path.resolve(destDir)
  const allowFallback = options.fallback !== false
  const targetVersion = options.version ?? POT_DEV_VERSION
  const tagPage = releaseTagPage(targetVersion, options.releasesBase)
  let downloadError = null

  try {
    const { version, url, zipBuf } = await fetchReleaseZip({
      customUrl: options.kitsUrl,
      version: targetVersion,
      releasesBase: options.releasesBase,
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
        warning: `从 ${tagPage} 下载 kits 失败（${downloadError}），已回退使用内置套件副本`,
      }
    }
  }

  return {
    ok: false,
    dir: target,
    error: `从 ${tagPage} 下载 kits 失败：${downloadError}`,
  }
}

module.exports = {
  POT_DEV_VERSION,
  KITS_ASSET_RE,
  buildKitsAssetUrl,
  resolveKitsAssetFromApi,
  downloadKits,
}
