/**
 * Windows NSIS 安装脚本生成（2.7.78）。
 *
 * 单独成模块是为了能**在 Linux / macOS 上单测它**：NSIS 的转义层级（JS 模板 → .nsi 文本 →
 * makensis 解析）很容易写错，而 makensis 只有 Windows runner 上有。
 *
 * 转义规则（两层，别搞混）：
 *   1. JS 模板字符串里 `\\` → 输出一个 `\`；
 *   2. .nsi 里 `\` 是转义符，要表示一个反斜杠得写 `\\`。
 * 所以路径要先经 `escapePath()` 把 `\` 写成 `\\`，再放进模板。
 * `!define` 之后引用用 `${NAME}`（NSIS 预处理器变量）。
 */
import { join } from 'node:path'

/** 把一个文件系统路径转成 .nsi 里的字面量（反斜杠双写）。 */
export function escapePath(value) {
  return String(value).replaceAll('\\', '\\\\')
}

/**
 * 生成 installer.nsi 的正文。
 *
 * @param {object} options
 * @param {string} options.displayName 应用显示名
 * @param {string} options.packageName 包名（写进生成注释，便于排错）
 * @param {string} options.version     版本号
 * @param {string} options.exeName     主程序文件名（含 .exe）
 * @param {string} options.stageDir    暂存目录（里面有 exe、web/、README.txt）
 * @param {string} options.outPath     安装包输出路径
 * @param {string} options.iconPath    icon.ico 路径
 * @returns {string} installer.nsi 内容
 */
export function nsisScript({ displayName, packageName, version, exeName, stageDir, outPath, iconPath }) {
  const esc = escapePath
  return `; 由 scripts/package-desktop.mjs 生成（${packageName} ${version}）
!define APPNAME "${displayName}"
!define APPVERSION "${version}"
!define APPEXE "${exeName}"
; 注册表键里的反斜杠同样要双写，否则 makensis 会把它当转义吃错误忧
!define UNINSTKEY "Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall\\\\DeepSeekUnrestricted"

Name "\${APPNAME} \${APPVERSION}"
OutFile "${esc(outPath)}"
Icon "${esc(iconPath)}"
UninstallIcon "${esc(iconPath)}"
InstallDir "$PROGRAMFILES64\\\\${displayName}"
InstallDirRegKey HKLM "\${UNINSTKEY}" "InstallLocation"
RequestExecutionLevel admin
ShowInstDetails show
SetCompressor /SOLID lzma

Section "主程序" SecMain
  SetOutPath "$INSTDIR"
  File "${esc(join(stageDir, exeName))}"
  File /r "${esc(join(stageDir, 'web'))}"
  File "${esc(join(stageDir, 'README.txt'))}"

  CreateDirectory "$SMPROGRAMS\\\\${displayName}"
  CreateShortcut "$SMPROGRAMS\\\\${displayName}\\\\${displayName}.lnk" "$INSTDIR\\\\\${APPEXE}"
  CreateShortcut "$DESKTOP\\\\${displayName}.lnk" "$INSTDIR\\\\\${APPEXE}"

  WriteUninstaller "$INSTDIR\\\\Uninstall.exe"
  WriteRegStr HKLM "\${UNINSTKEY}" "DisplayName" "\${APPNAME}"
  WriteRegStr HKLM "\${UNINSTKEY}" "DisplayVersion" "\${APPVERSION}"
  WriteRegStr HKLM "\${UNINSTKEY}" "Publisher" "xiaohuangbo"
  WriteRegStr HKLM "\${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "\${UNINSTKEY}" "UninstallString" "$INSTDIR\\\\Uninstall.exe"
  WriteRegDWORD HKLM "\${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKLM "\${UNINSTKEY}" "NoRepair" 1
SectionEnd

; 卸载段必须叫 Uninstall：NSIS 只把名字为 Uninstall 的段编进卸载程序。
Section "Uninstall"
  Delete "$INSTDIR\\\\\${APPEXE}"
  Delete "$INSTDIR\\\\README.txt"
  Delete "$INSTDIR\\\\Uninstall.exe"
  RMDir /r "$INSTDIR\\\\web"
  Delete "$SMPROGRAMS\\\\${displayName}\\\\${displayName}.lnk"
  RMDir "$SMPROGRAMS\\\\${displayName}"
  Delete "$DESKTOP\\\\${displayName}.lnk"
  DeleteRegKey HKLM "\${UNINSTKEY}"
  RMDir "$INSTDIR"
SectionEnd
`
}
