// 2.7.78 回归锁：最小 zip 读取器（WebView2 SDK 解包用）
//
// 为什么要有它：Windows PowerShell 5.1 的 Expand-Archive 在长路径上会报
// 「Cannot find an overload for ExtractToDirectory」，runner 默认 shell 正是它。
// 这里用真实 zip 字节验证 stored / deflate 两条路径与错误分支。
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { test } from 'node:test'

import { extractZipEntries } from '../scripts/lib/unzip.mjs'

/** 手搓一个最小 zip（不做 CRC 校验，只保证结构合法）。 */
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const data = Buffer.from(entry.data, 'utf8')
    const body = entry.method === 8 ? deflateRawSync(data) : data
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(entry.method, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(entry.method, 10)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBuf, body)
    centrals.push(central, nameBuf)
    offset += local.length + nameBuf.length + body.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'unzip-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('stored 与 deflate 两种条目都能解出', () => {
  withTempDir((dir) => {
    const zipPath = join(dir, 'pkg.nupkg')
    const stored = 'build/native/include/WebView2.h'
    const deflated = 'build/native/x64/WebView2LoaderStatic.lib'
    const payload = 'SDK-PAYLOAD-内容'
    writeFileSync(
      zipPath,
      makeZip([
        { name: stored, data: payload, method: 0 },
        { name: deflated, data: payload.repeat(20), method: 8 },
        { name: 'build/native/arm64/WebView2LoaderStatic.lib', data: 'not-wanted', method: 8 },
      ]),
    )

    const names = extractZipEntries(zipPath, {
      [stored]: join(dir, 'out/include/WebView2.h'),
      [deflated]: join(dir, 'out/lib/x64/WebView2LoaderStatic.lib'),
    })

    assert.equal(names.length, 3, '要报告全部条目名（排错用）')
    assert.equal(readFileSync(join(dir, 'out/include/WebView2.h'), 'utf8'), payload)
    assert.equal(readFileSync(join(dir, 'out/lib/x64/WebView2LoaderStatic.lib'), 'utf8'), payload.repeat(20))
    // 没被点名的条目不该落盘
    assert.equal(existsSync(join(dir, 'out/build')), false)
  })
})

test('不在 wanted 里的条目不会被写出', () => {
  withTempDir((dir) => {
    const zipPath = join(dir, 'pkg.nupkg')
    writeFileSync(
      zipPath,
      makeZip([
        { name: 'other.txt', data: 'x', method: 8 },
        { name: 'wanted.txt', data: 'y', method: 0 },
      ]),
    )
    const names = extractZipEntries(zipPath, { 'wanted.txt': join(dir, 'out/wanted.txt') })
    assert.deepEqual(names.sort(), ['other.txt', 'wanted.txt'])
    assert.equal(readFileSync(join(dir, 'out/wanted.txt'), 'utf8'), 'y')
    assert.equal(existsSync(join(dir, 'out/other.txt')), false)
  })
})

test('无效 zip 与不支持的方法都抛错（不静默产出半个包）', () => {
  withTempDir((dir) => {
    const bad = join(dir, 'bad.zip')
    writeFileSync(bad, Buffer.from('this is not a zip at all, just text'))
    assert.throws(() => extractZipEntries(bad, {}), /End of Central Directory/)

    const zipBuf = makeZip([{ name: 'a.txt', data: 'hello', method: 8 }])
    const central = zipBuf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    zipBuf.writeUInt16LE(99, central + 10)
    const weird = join(dir, 'weird.zip')
    writeFileSync(weird, zipBuf)
    assert.throws(
      () => extractZipEntries(weird, { 'a.txt': join(dir, 'out/a.txt') }),
      /不支持的压缩方法/,
    )
  })
})
