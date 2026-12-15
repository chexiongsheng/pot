/**
 * 最小 zip 读写器（无第三方依赖）：deflate 压缩/解压，UTF-8 文件名。
 * - createZip：用于 pot-dev pack 生成 .potg 游戏包；Runner 端用 System.IO.Compression.ZipArchive 读取。
 * - extractZip：用于解压从 GitHub Releases 下载的 pot-kits-*.zip 与 pot-types-*.zip。
 */
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

function dosTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

/**
 * entries: Array<{ name: string, data: Buffer | string }>，name 为 / 分隔的相对路径
 * 返回 zip 的 Buffer
 */
function createZip(entries, date = new Date()) {
  const { time, day } = dosTime(date)
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8')
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const crc = zlib.crc32(raw) >>> 0
    const deflated = zlib.deflateRawSync(raw, { level: 9 })
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 文件名
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(day, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(day, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + body.length
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, end])
}

/** 解析 zip Buffer 为 Array<{ name: string, data: Buffer, isDir: boolean }> */
function readZip(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  // 从末尾向前查找 End of Central Directory (0x06054b50)
  const minPos = Math.max(0, buf.length - 65557)
  let eocd = -1
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('无效的 zip 文件（找不到 EOCD 头）')
  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const entries = []
  let pos = cdOffset
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('无效的 zip 文件（Central Directory 损坏）')
    }
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8').replace(/\\/g, '/')
    pos += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) {
      entries.push({ name, data: Buffer.alloc(0), isDir: true })
      continue
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`无效的 zip 文件（Local Header 损坏：${name}）`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = buf.subarray(dataStart, dataStart + compSize)
    let data
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = zlib.inflateRawSync(compressed)
    else throw new Error(`不支持的 zip 压缩方式 ${method}（${name}）`)
    entries.push({ name, data, isDir: false })
  }
  return entries
}

/**
 * 将 zip Buffer 解压到 destDir，返回写出的相对路径列表。
 * options.stripPrefix: 可选前缀（如 'kits/'），命中时剥离。
 */
function extractZip(buffer, destDir, options = {}) {
  const root = path.resolve(destDir)
  fs.mkdirSync(root, { recursive: true })
  const strip = options.stripPrefix ? options.stripPrefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') + '/' : null
  const written = []
  for (const entry of readZip(buffer)) {
    let rel = entry.name.replace(/^\/+/, '')
    if (strip && rel.startsWith(strip)) rel = rel.slice(strip.length)
    if (!rel || entry.isDir) continue
    const target = path.resolve(root, rel)
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`zip 包含非法路径：${entry.name}`)
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, entry.data)
    written.push(rel)
  }
  return written
}

module.exports = { createZip, readZip, extractZip }
