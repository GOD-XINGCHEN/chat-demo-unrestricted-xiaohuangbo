// 2.7.78 回归锁：zip 写入器（Windows 打包用）与读取器互为闭环
//
// 背景：Windows 上的 Compress-Archive / Expand-Archive 都有长路径问题（已在 CI 踩过一次），
// 所以归档与解包都自研。这里用「写 → 自己读回来」的闭环验证：CRC、中文内容、二进制、
// 顶层目录前缀、以及与 tar.gz 一致的分层。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { crc32, measureDir, writeZipDir } from '../scripts/lib/zip.mjs'
import { extractZipEntries } from '../scripts/lib/unzip.mjs'

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'zip-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('CRC32 与标准值一致', () => {
  // 标准向量（与 zlib.crc32 / RFC 1952 一致）：
  //   123456789 → 0xCBF43926（CRC-32 的经典自检值）
  //   IETF      → 0xF061FB75
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
  assert.equal(crc32(Buffer.from('IETF')), 0xf061fb75)
  assert.equal(crc32(Buffer.alloc(0)), 0)
})

test('写出的 zip 能被自己的读取器完整还原（闭环）', () => {
  withTempDir((dir) => {
    const stage = join(dir, 'stage')
    mkdirSync(join(stage, 'web', 'sub'), { recursive: true })
    const textFile = join(stage, 'README.txt')
    const htmlFile = join(stage, 'web', 'index.html')
    const binFile = join(stage, 'web', 'sub', 'data.bin')
    writeFileSync(textFile, '说明文本 hello\n')
    writeFileSync(htmlFile, '<html>中文内容</html>')
    writeFileSync(binFile, Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]))

    const zipPath = join(dir, 'out.zip')
    const count = writeZipDir(zipPath, stage, 'stage-top')
    assert.equal(count, 3, '要打进 3 个文件')

    const names = extractZipEntries(zipPath, {
      'stage-top/README.txt': join(dir, 'out/README.txt'),
      'stage-top/web/index.html': join(dir, 'out/index.html'),
      'stage-top/web/sub/data.bin': join(dir, 'out/data.bin'),
    })
    assert.deepEqual(names.sort(), [
      'stage-top/README.txt',
      'stage-top/web/index.html',
      'stage-top/web/sub/data.bin',
    ])
    assert.equal(readFileSync(join(dir, 'out/README.txt'), 'utf8'), '说明文本 hello\n')
    assert.equal(readFileSync(join(dir, 'out/index.html'), 'utf8'), '<html>中文内容</html>')
    assert.deepEqual(
      [...readFileSync(join(dir, 'out/data.bin'))],
      [0, 1, 2, 3, 250, 251, 252, 253],
    )
  })
})

test('measureDir 统计正确（打包前给规模提示）', () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, 'a', 'b'), { recursive: true })
    writeFileSync(join(dir, 'a', 'one.txt'), '12345')
    writeFileSync(join(dir, 'a', 'b', 'two.txt'), '1234567890')
    const m = measureDir(join(dir, 'a'))
    assert.equal(m.files, 2)
    assert.equal(m.bytes, 15)
  })
})
