/**
 * 最小的 zip 读取器（2.7.78）：只从包里挑需要的条目解出来。
 *
 * 为什么不直接用系统工具：Windows PowerShell 5.1 的 `Expand-Archive` 在长路径上会报
 * `Cannot find an overload for "ExtractToDirectory"`，而 GitHub runner 的默认 shell 正是它；
 * `tar` 在 Windows 上是 bsdtar、在部分精简镜像里又可能缺失。自己读 zip 只有几十行，
 * 行为确定、无外部依赖，还能只解需要的几个文件（WebView2 SDK 的 nupkg 有 9 MB 多）。
 *
 * 支持 stored（method 0）与 deflate（method 8）—— 正好覆盖 WebView2 SDK 的 nupkg。
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { inflateRawSync } from 'node:zlib'

const SIG_EOCD = 0x06054b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50

/**
 * 从 `zipPath` 里把 `wanted` 的条目解到各自目标路径。
 *
 * @param {string} zipPath zip 文件路径
 * @param {Record<string, string>} wanted 包内路径 → 落盘路径
 * @returns {string[]} 包内全部条目名（排错用）
 */
export function extractZipEntries(zipPath, wanted) {
  const buf = readFileSync(zipPath)
  let eocd = -1
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) {
    throw new Error('不是有效的 zip（找不到 End of Central Directory）')
  }
  const count = buf.readUInt16LE(eocd + 10)
  let offset = buf.readUInt32LE(eocd + 16)
  const names = []
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(offset) !== SIG_CENTRAL) {
      throw new Error('zip 中央目录损坏（签名不匹配）')
    }
    const method = buf.readUInt16LE(offset + 10)
    const compSize = buf.readUInt32LE(offset + 20)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    names.push(name)
    if (Object.hasOwn(wanted, name)) {
      if (buf.readUInt32LE(localOffset) !== SIG_LOCAL) {
        throw new Error(`zip 本地头损坏：${name}`)
      }
      const localNameLen = buf.readUInt16LE(localOffset + 26)
      const localExtraLen = buf.readUInt16LE(localOffset + 28)
      const dataStart = localOffset + 30 + localNameLen + localExtraLen
      const raw = buf.subarray(dataStart, dataStart + compSize)
      let data
      if (method === 0) {
        data = raw
      } else if (method === 8) {
        data = inflateRawSync(raw)
      } else {
        throw new Error(`zip 条目 ${name} 用了不支持的压缩方法 ${method}`)
      }
      const dest = wanted[name]
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, data)
    }
    offset += 46 + nameLen + extraLen + commentLen
  }
  return names
}
