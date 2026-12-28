// 2.7.79 回归锁：Windows 命令引用（cmd 从空格切分，路径必须整体加引号）
//
// 真实事故（job 161825729796）：
//   'C:\Program' is not recognized as an internal or external command
// 原因：package-desktop.mjs 走 shell 时只给「参数」加引号，命令本身
// （C:\Program Files (x86)\NSIS\makensis.exe）没加，被 cmd 从空格处截断。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { buildShellCommand, quoteForShell } from '../scripts/lib/quote.mjs'

test('带空格的路径整体加引号', () => {
  assert.equal(quoteForShell('C:\\Program Files (x86)\\NSIS\\makensis.exe'), '"C:\\Program Files (x86)\\NSIS\\makensis.exe"')
  assert.equal(quoteForShell('C:\\Windows\\system32\\cmd.exe'), 'C:\\Windows\\system32\\cmd.exe', '无空格不加引号')
  assert.equal(quoteForShell(''), '""', '空串也要引号，否则位置会错位')
})

test('含双引号时按 cmd 规则转义', () => {
  assert.equal(quoteForShell('a"b c'), '"a\\"b c"')
})

test('命令本身也会被引用（这次事故的关键）', () => {
  assert.equal(
    buildShellCommand('C:\\Program Files (x86)\\NSIS\\makensis.exe', ['/V2', 'C:\\temp dir\\installer.nsi']),
    '"C:\\Program Files (x86)\\NSIS\\makensis.exe" /V2 "C:\\temp dir\\installer.nsi"',
  )
  // 无空格的工具名保持原样，不引入多余引号
  assert.equal(buildShellCommand('node', ['scripts/x.mjs']), 'node scripts/x.mjs')
})

test('两个构建脚本都不再手写引用逻辑，统一走共享模块', () => {
  for (const file of ['scripts/package-desktop.mjs', 'scripts/build-desktop.mjs']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.ok(text.includes("from './lib/quote.mjs'"), `${file} 应从 lib/quote.mjs 导入`)
    assert.equal(text.includes('function quoteForShell'), false, `${file} 不该再保留内联的引用实现`)
    assert.ok(text.includes('buildShellCommand('), `${file} 要用 buildShellCommand 拼命令`)
  }
})
