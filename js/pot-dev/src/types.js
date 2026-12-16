/**
 * 从 GitHub Releases 按当前 pot-dev 版本号下载对应版本的 Runner API 类型声明（pot-types-<version>.zip）并解压到目标目录（如 <游戏目录>/.pot/types）。
 * - 与 kits.js 一致：默认锁定到 pot-dev 自身版本对应的 tag（v<version>），直接请求下载直链避免 API 匿名限流；
 * - 若直连失败，再尝试对应 tag 的 GitHub Releases API（存在 GITHUB_TOKEN / GH_TOKEN 时自动附带鉴权）；
 * - 若处于 pot 仓库内运行且允许回退，网络失败时可回退使用仓库内的 js/runtime/src 源码作为类型来源；
 *   独立 npm 包中不再内置 .d.ts，下载失败时会给出清晰提示（也支持 --types-url 离线指定）。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { extractZip } = require('./zip')
const { hasCoreTypes, resolveFallbackTypesDir } = require('./paths')
const {
  POT_DEV_VERSION,
  releaseTagPage,
  copyDirSync,
  buildReleaseAssetUrl,
  resolveReleaseAssetFromApi,
  fetchReleaseZip,
} = require('./release-asset')

const TYPES_ASSET_RE = /^pot-types-.*\.zip$/i

const buildTypesAssetUrl = (version = POT_DEV_VERSION, releasesBase) =>
  buildReleaseAssetUrl((ver) => `pot-types-${ver}.zip`, version, releasesBase)

const resolveTypesAssetFromApi = (version = POT_DEV_VERSION, apiUrl, timeoutMs = 20000) =>
  resolveReleaseAssetFromApi(TYPES_ASSET_RE, 'pot-types-*.zip', version, apiUrl, timeoutMs)

/**
 * 下载并解压与当前 pot-dev 版本匹配的 Runner API .d.ts 声明到 destDir。
 * options:
 *   version?: string      覆盖目标版本号（默认 pot-dev/package.json 的 version）
 *   typesUrl?: string     指定 zip 的 URL 或本地路径（跳过 GitHub 下载）
 *   releasesBase?: string 覆盖 GitHub 仓库根 URL（测试用）
 *   apiUrl?: string       覆盖对应 tag 的 GitHub Releases API 地址
 *   fallback?: boolean    在仓库内运行且下载失败时是否回退仓库 runtime/src（默认 true）
 *   timeoutMs?: number    网络超时（默认 20000）
 */
async function downloadTypes(destDir, options = {}) {
  const target = path.resolve(destDir)
  const allowFallback = options.fallback !== false
  const targetVersion = options.version ?? POT_DEV_VERSION
  const tagPage = releaseTagPage(targetVersion, options.releasesBase)
  let downloadError = null

  try {
    const { version, url, zipBuf } = await fetchReleaseZip({
      customUrl: options.typesUrl,
      version: targetVersion,
      releasesBase: options.releasesBase,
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
        warning: `从 ${tagPage} 下载 Runner API 类型声明（pot-types-*.zip）失败（${downloadError}），已回退使用本地源码类型`,
      }
    }
  }

  return {
    ok: false,
    dir: target,
    error: `从 ${tagPage} 下载 Runner API 类型声明（pot-types-*.zip）失败：${downloadError}`,
  }
}

module.exports = {
  POT_DEV_VERSION,
  TYPES_ASSET_RE,
  buildTypesAssetUrl,
  resolveTypesAssetFromApi,
  downloadTypes,
}
