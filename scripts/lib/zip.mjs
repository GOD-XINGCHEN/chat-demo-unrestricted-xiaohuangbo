/**
 * 最小 zip 写入器（2.7.78）：把暂存目录压成 Windows 用户能直接双击打开的 .zip。
 *
 * 为什么不直接用系统工具：Windows PowerShell 5.1 的 `Compress-Archive` 与 `Expand-Archive`
 * 都有长路径（MAX_PATH）问题——同一类坑已经在解包那一步踩过一次（那里改用 scripts/lib/unzip.mjs
 * 自读 zip）。归档也自研，Windows 上就不再依赖任何 PowerShell 归档工具，
 * 而且这条路径能在 Linux 上完整验证（用 unzip / python zipfile 复核）。
 *
 * 特性：deflate 压缩、UTF-8 文件名标志位、正确的 CRC32。
 * 不做 zip64：单个包在数百 MB 量级，32 位偏移足够。
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const UTF8_FLAG = 1 << 11

/** CRC32 查表（IEEE 802.3，多项式 0xEDB88320）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/**
 * 把目录树写成 zip，zip 内顶层为 `prefix/`（与 tar.gz 的层级一致）。
 *
 * @param {string} outPath  输出 zip 路径
 * @param {string} rootDir  要打进去的目录
 * @param {string} prefix   zip 内顶层目录名
 * @returns {number} 打入的文件数
 */
export function writeZipDir(outPath, rootDir, prefix) {
  const files = []
  collect(rootDir, '', files)
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const localParts = []
  const centralParts = []
  let offset = 0

  for (const file of files) {
    const nameBuf = Buffer.from(`${prefix}/${file.name}`, 'utf8')
    const raw = readFileSync(file.full)
    const deflated = deflateRawSync(raw)
    // deflate 反而更大时退回 stored（小文件常见）
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    const crc = crc32(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(SIG_LOCAL, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(UTF8_FLAG, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(SIG_CENTRAL, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(UTF8_FLAG, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)

    localParts.push(local, nameBuf, body)
    centralParts.push(central, nameBuf)
    offset += local.length + nameBuf.length + body.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(SIG_EOCD, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  writeFileSync(outPath, Buffer.concat([...localParts, centralBuf, eocd]))
  return files.length
}

/** 递归收集普通文件；符号链接跳过（打出去会是坏链）。 */
function collect(dir, rel, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const nextRel = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      collect(full, nextRel, out)
    } else if (entry.isFile()) {
      out.push({ name: nextRel, full })
    }
  }
}

/** 目录树的总字节数与文件数（打 zip 前给个规模提示，避免误操作）。 */
export function measureDir(dir) {
  let bytes = 0
  let files = 0
  const list = []
  collect(dir, '', list)
  for (const file of list) {
    bytes += statSync(file.full).size
    files += 1
  }
  return { bytes, files }
}
