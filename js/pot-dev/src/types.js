/**
 * 从 GitHub Releases 下载最新版本的 Runner API 类型声明（pot-types-*.zip）并解压到目标目录（如 <游戏目录>/.pot/types）。
 * - 与 kits.js 一致：优先通过 https://github.com/chexiongsheng/pot/releases/latest 的重定向直连下载，避免 API 匿名限流；
 * - 若直连失败，再尝试 GitHub Releases API（存在 GITHUB_TOKEN / GH_TOKEN 时自动附带鉴权）；
 * - 若处于 pot 仓库内运行且允许回退，网络失败时可回退使用仓库内的 js/runtime/src 源码作为类型来源；
 *   独立 npm 包中不再内置 .d.ts，下载失败时会给出清晰提示（也支持 --types-url 离线指定）。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { extractZip } = require('./zip')
const { hasCoreTypes, resolveFallbackTypesDir } = require('./paths')
const {
  DEFAULT_RELEASES_API,
  RELEASES_PAGE,
  copyDirSync,
  resolveLatestAssetFromWeb,
  resolveLatestAssetFromApi,
  fetchLatestReleaseZip,
} = require('./release-asset')

const TYPES_ASSET_RE = /^pot-types-.*\.zip$/i

const resolveLatestTypesFromWeb = (releasesPage = RELEASES_PAGE, timeoutMs = 20000) =>
  resolveLatestAssetFromWeb((ver) => `pot-types-${ver}.zip`, releasesPage, timeoutMs)

const resolveLatestTypesAssetFromApi = (apiUrl, timeoutMs = 20000) =>
  resolveLatestAssetFromApi(TYPES_ASSET_RE, 'pot-types-*.zip', apiUrl, timeoutMs)

/**
 * 下载并解压 Runner API .d.ts 声明到 destDir。
 * options:
 *   typesUrl?: string     指定 zip 的 URL 或本地路径（跳过 GitHub 查询）
 *   apiUrl?: string       覆盖 releases/latest API 地址
 *   fallback?: boolean    在仓库内运行且下载失败时是否回退仓库 runtime/src（默认 true）
 *   timeoutMs?: number    网络超时（默认 20000）
 */
async function downloadTypes(destDir, options = {}) {
  const target = path.resolve(destDir)
  const allowFallback = options.fallback !== false
  let downloadError = null

  try {
    const { version, url, zipBuf } = await fetchLatestReleaseZip({
      customUrl: options.typesUrl,
      apiUrl: options.apiUrl,
      assetNameForVer: (ver) => `pot-types-${ver}.zip`,
      assetRe: TYPES_ASSET_RE,
      label: 'pot-types-*.zip',
      timeoutMs: options.timeoutMs ?? 20000,
    })
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-types-'))
    try {
      const files = extractZip(zipBuf, tmp, { stripPrefix: 'types' })
      if (!hasCoreTypes(tmp)) throw new Error('下载的 types 压缩包中缺少入口声明（index.d.ts / jsx-runtime.d.ts / jsx-dev-runtime.d.ts）')
      fs.rmSync(target, { recursive: true, force: true })
      fs.mkdirSync(path.dirname(target), { recursive: true })
      copyDirSync(tmp, target)
      const meta = { source: 'release', version, url, downloadedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(target, '.pot-types-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
      return { ok: true, dir: target, source: 'release', version, url, files: files.length }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  } catch (err) {
    downloadError = err?.message ?? String(err)
  }

  if (allowFallback) {
    const fallbackDir = resolveFallbackTypesDir()
    if (fallbackDir) {
      return {
        ok: true,
        dir: fallbackDir,
        source: 'fallback',
        fallback: true,
        warning: `从 ${RELEASES_PAGE} 下载 Runner API 类型声明（pot-types-*.zip）失败（${downloadError}），已回退使用本地源码类型`,
      }
    }
  }

  return {
    ok: false,
    dir: target,
    error: `从 ${RELEASES_PAGE} 下载 Runner API 类型声明（pot-types-*.zip）失败：${downloadError}`,
  }
}

module.exports = {
  DEFAULT_RELEASES_API,
  RELEASES_PAGE,
  TYPES_ASSET_RE,
  resolveLatestTypesFromWeb,
  resolveLatestTypesAssetFromApi,
  downloadTypes,
}
