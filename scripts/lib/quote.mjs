/**
 * Windows 上给 cmd 用的参数/命令引用（2.7.79）。
 *
 * 背景：Windows runner 上如果走 `shell: true`，整条命令会被交给 cmd.exe 解析，
 * 而 cmd 从**空格**处切分。makensis 装在 `C:\Program Files (x86)\NSIS\`，
 * 不加引号就会变成 `'C:\Program' is not recognized as an internal or external command`
 * （2026-12-28 CI 真实事故，job 161825729796）。
 *
 * 注意：命令**本身**也要过这个函数，不只是参数——之前只给参数加引号，
 * 于是带空格的 makensis 路径照样被截断。
 */
/** 需要引号时用双引号包住，内部双引号按 cmd 规则转义。 */
export function quoteForShell(value) {
  const text = String(value)
  if (text !== '' && !/[\s"]/.test(text)) {
    return text
  }
  return `"${text.replaceAll('"', '\\"')}"`
}

/** 把命令与参数拼成一行给 cmd 执行的字符串（每一项都引用过）。 */
export function buildShellCommand(command, commandArgs = []) {
  return [command, ...commandArgs].map(quoteForShell).join(' ')
}
