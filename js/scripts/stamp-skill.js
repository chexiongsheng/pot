#!/usr/bin/env node
/**
 * 打包 pot-game-dev skill 时，将 SKILL.md 中的 pot 版本占位符（0.1.0）替换为当前发布的 pot-dev 版本号。
 *
 * 用法：
 *   node js/scripts/stamp-skill.js --out <输出目录> [--version <版本号>] [--src <skills/pot-game-dev>]
 *
 * 默认：
 *   --version 读取 js/pot-dev/package.json 的 version
 *   --src     仓库内的 skills/pot-game-dev
 *   会在 <输出目录>/pot-game-dev 生成替换好版本号的完整副本，不修改工作区原文件。
 */
const fs = require('fs')
const path = require('path')

const REPO_ROOT = path.resolve(__dirname, '../..')
const DEFAULT_SRC = path.join(REPO_ROOT, 'skills/pot-game-dev')
const PLACEHOLDER = '0.1.0'
const SEMVER_RE = /^\d+\.\d+\.\d+([-.+][0-9A-Za-z.-]+)?$/
const PROTECTED_TOKEN = '__POT_GAME_MANIFEST_DEFAULT_VERSION__'

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  let count = 0
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store') continue
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) count += copyDir(s, d)
    else if (entry.isFile()) {
      fs.copyFileSync(s, d)
      count++
    }
  }
  return count
}

/**
 * 将 SKILL.md 中的 pot 工具链版本占位符（0.1.0）替换为目标版本号，
 * 同时保护游戏 manifest 默认参数 `--version 0.1.0` 不被误替换。
 */
function stampSkillContent(content, version) {
  const ver = String(version ?? '').trim().replace(/^v/i, '')
  if (!SEMVER_RE.test(ver)) {
    throw new Error(`版本号格式不对：${version}（应为 1.2.3 或 1.2.3-beta.1）`)
  }

  const protectedText = content.replace(/--version 0\.1\.0/g, PROTECTED_TOKEN)
  let replacements = 0
  const replaced = protectedText.replace(/0\.1\.0/g, () => {
    replacements++
    return ver
  })
  const output = replaced.replaceAll(PROTECTED_TOKEN, '--version 0.1.0')

  if (replacements < 10) {
    throw new Error(`SKILL.md 中替换的版本占位符数量异常（仅 ${replacements} 处），请检查占位符 ${PLACEHOLDER} 是否完整`)
  }
  for (const expected of [
    `pot-dev@${ver}`,
    `releases/tag/v${ver}`,
    `PotRunner-${ver}-win64.zip`,
    `PotRunner-${ver}-macos.zip`,
    '--version 0.1.0',
  ]) {
    if (!output.includes(expected)) {
      throw new Error(`SKILL.md 版本替换后缺少预期内容：${expected}`)
    }
  }

  return { content: output, replacements, version: ver }
}

function stampSkillDir({ srcDir = DEFAULT_SRC, outDir, version }) {
  if (!outDir) throw new Error('必须指定输出目录 outDir')
  const pkgVersion = version ?? require(path.join(REPO_ROOT, 'js/pot-dev/package.json')).version
  const destSkillDir = path.join(path.resolve(outDir), 'pot-game-dev')
  fs.rmSync(destSkillDir, { recursive: true, force: true })
  const files = copyDir(path.resolve(srcDir), destSkillDir)

  const skillMd = path.join(destSkillDir, 'SKILL.md')
  if (!fs.existsSync(skillMd)) throw new Error(`找不到 ${skillMd}`)
  const raw = fs.readFileSync(skillMd, 'utf8')
  const stamped = stampSkillContent(raw, pkgVersion)
  fs.writeFileSync(skillMd, stamped.content, 'utf8')

  return {
    dir: destSkillDir,
    version: stamped.version,
    replacements: stamped.replacements,
    files,
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  const getFlag = (name) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const outDir = getFlag('--out')
  const version = getFlag('--version')
  const srcDir = getFlag('--src') ?? DEFAULT_SRC
  const res = stampSkillDir({ srcDir, outDir, version })
  console.log(`已生成版本 ${res.version} 的 pot-game-dev skill（共 ${res.files} 个文件，替换 ${res.replacements} 处占位符）→ ${res.dir}`)
}

module.exports = { PLACEHOLDER, stampSkillContent, stampSkillDir }
