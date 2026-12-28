/* eslint-disable no-console -- 打包脚本：进度、产物路径与错误必须打到终端。 */
/**
 * 桌面端二次打包（2.7.78）：把 scripts/build-desktop.mjs 的暂存目录打成各平台分发包。
 *
 * 用法：node scripts/package-desktop.mjs [--stage <dir>] [--out <dir>] [--formats <list>]
 *                                      [--tools-dir <dir>] [--emit-metadata <dir>]
 *
 *   --stage <dir>          暂存目录（默认 <out>/<app>-desktop-<version>-<平台>）
 *   --out <dir>            产物目录（默认 <仓库>/desktop-dist）
 *   --formats <a,b,c>      要产出的格式（默认按当前主机）：
 *                            linux   deb, rpm, pkg.tar.zst
 *                            windows exe（NSIS 安装包）
 *                            macos   pkg（pkgbuild 组件包）
 *   --tools-dir <dir>      额外工具目录，排在 PATH 之前找 dpkg-deb / rpmbuild / makensis / pkgbuild
 *   --rpm-rcfile <file>    rpmbuild 的 --rcfile（非标准安装的工具链用，例如解压到临时目录的 rpm）
 *   --rpm-macros <files>   rpmbuild 的 --macros，冒号分隔（同样是给非标准工具链兜底）
 *   --rpm-config-dir <dir> rpmbuild 的 _rpmconfigdir（非标准工具链下 fileattrs / macros 都在这里）
 *   --emit-metadata <dir>  只生成各格式的元数据文件（control / spec / .PKGINFO / .nsi /
 *                          Component.plist）到该目录，不调用任何打包工具
 *   -h, --help             显示用法
 *
 * 产物（文件名按各包管理器的惯例，不与 tar.gz / zip 冲突）：
 *   deepseek-unrestricted-desktop_<version>_amd64.deb
 *   deepseek-unrestricted-desktop-<version>-1.x86_64.rpm
 *   deepseek-unrestricted-desktop-<version>-1-x86_64.pkg.tar.zst
 *   deepseek-unrestricted-desktop-<version>-windows-x64-setup.exe
 *   deepseek-unrestricted-desktop-<version>-macos-arm64.pkg
 *
 * Linux 包的安装布局（deb / rpm / pkg.tar.zst 一致）：
 *   /opt/deepseek-unrestricted-desktop/   可执行文件 + web/ + README.txt
 *   /usr/bin/deepseek-unrestricted-desktop → 指向上面那个可执行文件的符号链接
 *   /usr/share/applications/deepseek-unrestricted-desktop.desktop
 *   /usr/share/icons/hicolor/<N>x<N>/apps/deepseek-unrestricted-desktop.png  （16–512 共 7 档）
 * 入口用符号链接而不是包装脚本：宿主用 std.sys.Process.self_path() 解析 Web 资源根，
 * Linux 上它取 /proc/self/exe（已解析符号链接），因此 <真实 exe 目录>/web 一定找得到。
 *
 * 不做的事：不改版本号、不重新构建宿主、不碰 dist/；只读暂存目录并产出包。
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const desktopDir = join(root, 'desktop')
const isWindows = process.platform === 'win32'

/** 包名 / 展示名 / 维护者：三个包管理器共用，改一处即可。 */
const PACKAGE_NAME = 'deepseek-unrestricted-desktop'
const DISPLAY_NAME = 'DeepSeek Unrestricted'
const BUNDLE_ID = 'com.xiaohuangbo.deepseekunrestricted'
const HOMEPAGE = 'https://github.com/xiaohuangbo/chat-demo-unrestricted'
const MAINTAINER = 'xiaohuangbo <xiaohuangbo@users.noreply.github.com>'
const LICENSE = 'AGPL-3.0-only OR MITNC-1.0'
const SUMMARY = 'DeepSeek Unrestricted 桌面端（系统原生窗口 + 系统 WebView）'

/** Linux 包的安装路径（相对包根去掉前导 / 即暂存目录里的相对路径）。 */
const INSTALL_ROOT = '/opt/deepseek-unrestricted-desktop'
const BIN_LINK = '/usr/bin/deepseek-unrestricted-desktop'
const DESKTOP_ENTRY = '/usr/share/applications/deepseek-unrestricted-desktop.desktop'
const ICON_THEME_DIR = '/usr/share/icons/hicolor'
const ICON_NAME = 'deepseek-unrestricted-desktop'

/** 格式 → 允许的宿主平台与别名；别名只是让命令行好写，产物扩展名不变。 */
const FORMAT_SPECS = {
  deb: { host: 'linux', aliases: ['deb', 'debian'] },
  rpm: { host: 'linux', aliases: ['rpm'] },
  'pkg.tar.zst': { host: 'linux', aliases: ['pkg.tar.zst', 'pacman', 'arch'] },
  exe: { host: 'win32', aliases: ['exe', 'nsis', 'setup.exe'] },
  pkg: { host: 'darwin', aliases: ['pkg', 'pkgbuild'] },
}
const DEFAULT_FORMATS = {
  linux: ['deb', 'rpm', 'pkg.tar.zst'],
  win32: ['exe'],
  darwin: ['pkg'],
}

/** 打印错误并以退出码 1 结束：打包失败必须让 CI 变红，不能悄悄产出半个包。 */
function fail(message) {
  console.error(`✖ ${message}`)
  process.exit(1)
}

function printHelp() {
  console.log('用法：node scripts/package-desktop.mjs [--stage <dir>] [--out <dir>] [--formats <list>]')
  console.log('                                        [--tools-dir <dir>] [--emit-metadata <dir>]')
  console.log('')
  console.log('  --stage <dir>          暂存目录（默认 <out>/<app>-desktop-<version>-<平台>）')
  console.log('  --out <dir>            产物目录（默认 <仓库>/desktop-dist）')
  console.log('  --formats <a,b,c>      格式；linux → deb,rpm,pkg.tar.zst；windows → exe；macos → pkg')
  console.log('  --tools-dir <dir>      额外工具目录（排在 PATH 之前）')
  console.log('  --rpm-rcfile <file>    rpmbuild 的 --rcfile（非标准安装的工具链用）')
  console.log('  --rpm-macros <files>   rpmbuild 的 --macros（冒号分隔）')
  console.log('  --rpm-config-dir <dir> rpmbuild 的 _rpmconfigdir（非标准工具链用）')
  console.log('  --emit-metadata <dir>  只生成元数据文件，不调用打包工具')
  console.log('  -h, --help             显示本用法')
}

function parseArgs(argv) {
  const options = {
    stage: '',
    out: join(root, 'desktop-dist'),
    formats: [],
    toolsDir: '',
    rpmRcfile: '',
    rpmMacros: '',
    rpmConfigDir: '',
    emitMetadata: '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const takeValue = (flag) => {
      if (arg === flag) {
        const value = argv[i + 1]
        i += 1
        if (value === undefined || value === '' || value.startsWith('-')) {
          fail(`${flag} 需要一个参数，例如 ${flag} desktop-dist`)
        }
        return value
      }
      return arg.slice(flag.length + 1)
    }
    if (arg === '--stage' || arg.startsWith('--stage=')) {
      options.stage = resolve(process.cwd(), takeValue('--stage'))
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      options.out = resolve(process.cwd(), takeValue('--out'))
    } else if (arg === '--tools-dir' || arg.startsWith('--tools-dir=')) {
      options.toolsDir = resolve(process.cwd(), takeValue('--tools-dir'))
    } else if (arg === '--rpm-rcfile' || arg.startsWith('--rpm-rcfile=')) {
      options.rpmRcfile = resolve(process.cwd(), takeValue('--rpm-rcfile'))
    } else if (arg === '--rpm-macros' || arg.startsWith('--rpm-macros=')) {
      // 冒号分隔的多个宏文件：统一解析成绝对路径，免得 rpmbuild 拿到相对路径。
      options.rpmMacros = takeValue('--rpm-macros')
        .split(':')
        .filter((item) => item !== '')
        .map((item) => resolve(process.cwd(), item))
        .join(':')
    } else if (arg === '--rpm-config-dir' || arg.startsWith('--rpm-config-dir=')) {
      options.rpmConfigDir = resolve(process.cwd(), takeValue('--rpm-config-dir'))
    } else if (arg === '--emit-metadata' || arg.startsWith('--emit-metadata=')) {
      options.emitMetadata = resolve(process.cwd(), takeValue('--emit-metadata'))
    } else if (arg === '--formats' || arg.startsWith('--formats=')) {
      const raw = takeValue('--formats')
      options.formats = raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '')
    } else if (arg === '-h' || arg === '--help') {
      printHelp()
      process.exit(0)
    } else {
      fail(`未知参数：${arg}（-h 看用法）`)
    }
  }
  return options
}

/** 从 desktop/version.blood 读 APP_NAME（宿主可执行文件名由它决定）。 */
function readAppName() {
  const text = readFileSync(join(desktopDir, 'version.blood'), 'utf8')
  const match = /pub\s+const\s+APP_NAME\s*:\s*str\s*=\s*"([^"]+)"/.exec(text)
  if (match === null) {
    fail('读不到 desktop/version.blood 里的 APP_NAME（文件格式变了？脚本要跟着改）')
  }
  return match[1]
}

/** 平台标签必须与 scripts/build-desktop.mjs 一致，否则默认找不到暂存目录。 */
function resolvePlatform() {
  if (process.platform === 'linux' && process.arch === 'x64') {
    return 'linux-x64'
  }
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    return 'macos-arm64'
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    return 'windows-x64'
  }
  return fail(
    `不支持的平台 ${process.platform}-${process.arch}（只支持 linux-x64 / macos-arm64 / windows-x64）`,
  )
}

/** 把别名解析成规范格式名；未知别名直接失败（别猜）。 */
function normalizeFormat(name) {
  for (const [canonical, spec] of Object.entries(FORMAT_SPECS)) {
    if (spec.aliases.includes(name)) {
      return canonical
    }
  }
  return fail(`未知格式：${name}（可选：${Object.keys(FORMAT_SPECS).join(' / ')}）`)
}

/** Windows 上 pnpm / blood 可能是 .cmd 包装：整条命令拼成字符串交给 cmd 解析，参数统一加引号。 */
function quoteForShell(value) {
  const text = String(value)
  if (text !== '' && !/[\s"]/.test(text)) {
    return text
  }
  return `"${text.replaceAll('"', '\\"')}"`
}

function spawn(command, commandArgs, options = {}) {
  return isWindows
    ? spawnSync([command, ...commandArgs.map(quoteForShell)].join(' '), {
        stdio: 'inherit',
        shell: true,
        ...options,
      })
    : spawnSync(command, commandArgs, { stdio: 'inherit', ...options })
}

function run(command, commandArgs, options = {}) {
  const result = spawn(command, commandArgs, options)
  if (result.error) {
    fail(`执行 ${command} 失败：${result.error.message}`)
  }
  if (result.status !== 0) {
    const detail =
      result.status === null ? `被信号 ${result.signal ?? '未知'} 终止` : `退出码 ${result.status}`
    fail(`${command} ${commandArgs.join(' ')} 失败：${detail}`)
  }
}

/** 只探测不执行：工具在不在（--tools-dir 优先，其次 PATH，最后平台默认安装位置）。 */
function findTool(name, fallbackPath = '') {
  const dirs = []
  if (options.toolsDir !== '') {
    dirs.push(options.toolsDir)
  }
  dirs.push(...(process.env.PATH ?? '').split(delimiter).filter((dir) => dir !== ''))
  const names = isWindows ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name] : [name]
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = join(dir, candidate)
      if (existsSync(full)) {
        return full
      }
    }
  }
  if (fallbackPath !== '' && existsSync(fallbackPath)) {
    return fallbackPath
  }
  return fail(`找不到 ${name}：装上它（或用 --tools-dir 指向它所在目录）再重跑`)
}

/** 递归统计目录字节数与文件数（包元数据里的 Installed-Size / size 用）。 */
function measureDir(dir) {
  let bytes = 0
  let files = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      // 符号链接按自身（路径长度）计，不跟随，避免把 1.4 MB 的宿主数两遍。
      bytes += lstatSync(full).size
      files += 1
    } else if (entry.isDirectory()) {
      const inner = measureDir(full)
      bytes += inner.bytes
      files += inner.files
    } else if (entry.isFile()) {
      bytes += statSync(full).size
      files += 1
    }
  }
  return { bytes, files }
}

// ---------------------------------------------------------------------------
// 元数据（纯文本，不依赖任何外部工具；--emit-metadata 会把它们写出来供人工核对）
// ---------------------------------------------------------------------------

function debControl({ version, installedSizeKb }) {
  return `Package: ${PACKAGE_NAME}
Version: ${version}
Section: utils
Priority: optional
Architecture: amd64
Installed-Size: ${installedSizeKb}
Maintainer: ${MAINTAINER}
Homepage: ${HOMEPAGE}
Depends: libwebkit2gtk-4.1-0, libgtk-3-0
Description: ${SUMMARY}
 桌面端宿主用 Blood 写的原生可执行文件：把 Web 端起在 127.0.0.1 的本机只读静态服务上，
 再打开系统原生窗口（GTK3 窗口 + WebKitGTK 4.1 WebView）加载它——不是浏览器，
 没有地址栏和标签页。窗口关闭后宿主退出。
 .
 数据目录默认在 $XDG_DATA_HOME/deepseek-unrestricted/webview，与浏览器版隔离。
`
}

function rpmSpec({ version, release, hasIcon }) {
  // 整棵 hicolor 主题树一起进包（16–512 共 7 档），不逐档列举。
  const iconLine = hasIcon ? `${ICON_THEME_DIR}\n` : ''
  return `Name:           ${PACKAGE_NAME}
Version:        ${version}
Release:        ${release}
Summary:        ${SUMMARY}
License:        ${LICENSE}
URL:            ${HOMEPAGE}
Packager:       ${MAINTAINER}
BuildArch:      x86_64
# 宿主的动态依赖（libwebkit2gtk-4.1.so.0 / libgtk-3.so.0）在目标机上是发行版包提供的，
# 这里按发行版包名显式声明，不让 rpm 自己扫 ELF 生成 lib*.so 依赖。
AutoReqProv:    no
Requires:       webkit2gtk4.1
Requires:       gtk3
# 只做「把现成目录打进包」，没有 %prep / %build / %install；--buildroot 直接指定根。
%global debug_package %{nil}

%description
桌面端宿主用 Blood 写的原生可执行文件：把 Web 端起在 127.0.0.1 的本机只读静态服务上，
再打开系统原生窗口（GTK3 窗口 + WebKitGTK 4.1 WebView）加载它——不是浏览器，
没有地址栏和标签页。窗口关闭后宿主退出。
数据目录默认在 $XDG_DATA_HOME/deepseek-unrestricted/webview，与浏览器版隔离。

# 路径一律写字面值，不依赖基础宏：精简或非标准安装的 rpm 工具链可能没加载平台宏文件，
# 宏不展开会让 %files 匹配不到任何文件（报 No file attributes configured）。
%files
%defattr(-,root,root,-)
${INSTALL_ROOT}
${BIN_LINK}
/usr/share/applications/${PACKAGE_NAME}.desktop
${iconLine}`
}

function pacmanPkgInfo({ version, release, installedSize, buildDate }) {
  // pacman 的 .PKGINFO 里没有 pkgrel 键：makepkg 把 release 并进 pkgver（写成 2.7.78-1）。
  // 单独写 pkgrel 会被判成未知键，而且 pkgver 与文件名里的 -1 对不上会直接「版本号无效」。
  return `# Generated by scripts/package-desktop.mjs
pkgname = ${PACKAGE_NAME}
pkgbase = ${PACKAGE_NAME}
pkgver = ${version}-${release}
pkgdesc = ${SUMMARY}
url = ${HOMEPAGE}
builddate = ${buildDate}
packager = ${MAINTAINER}
arch = x86_64
size = ${installedSize}
license = AGPL-3.0-only
license = MITNC-1.0
depend = webkit2gtk-4.1
depend = gtk3
`
}

function desktopEntry() {
  return `[Desktop Entry]
Type=Application
Name=${DISPLAY_NAME}
GenericName=AI Chat
Comment=${SUMMARY}
Exec=${BIN_LINK}
Icon=${ICON_NAME}
Terminal=false
Categories=Network;Chat;
StartupWMClass=deepseek-unrestricted
`
}

function nsisScript({ version, exeName, stageDir, outPath }) {
  // NSIS 字符串里反斜杠是转义符：路径与注册表键统一写成 \\（下面的 \\\\\\ 就是它）。
  const esc = (value) => value.replaceAll('\\', '\\\\')
  const iconPath = esc(join(desktopDir, 'icon.ico'))
  return `; 由 scripts/package-desktop.mjs 生成（${PACKAGE_NAME} ${version}）
!define APPNAME "${DISPLAY_NAME}"
!define APPVERSION "${version}"
!define APPEXE "${exeName}"
!define UNINSTKEY "Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall\\\\DeepSeekUnrestricted"

Name "\${APPNAME} \${APPVERSION}"
OutFile "${esc(outPath)}"
Icon "${iconPath}"
UninstallIcon "${iconPath}"
InstallDir "$PROGRAMFILES64\\\\${DISPLAY_NAME}"
InstallDirRegKey HKLM "\${UNINSTKEY}" "InstallLocation"
RequestExecutionLevel admin
ShowInstDetails show
SetCompressor /SOLID lzma

Section "主程序" SecMain
  SetOutPath "$INSTDIR"
  File "${esc(join(stageDir, exeName))}"
  File /r "${esc(join(stageDir, 'web'))}"
  File "${esc(join(stageDir, 'README.txt'))}"

  CreateDirectory "$SMPROGRAMS\\\\${DISPLAY_NAME}"
  CreateShortcut "$SMPROGRAMS\\\\${DISPLAY_NAME}\\\\${DISPLAY_NAME}.lnk" "$INSTDIR\\\\\${APPEXE}"
  CreateShortcut "$DESKTOP\\\\${DISPLAY_NAME}.lnk" "$INSTDIR\\\\\${APPEXE}"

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
  Delete "$SMPROGRAMS\\\\${DISPLAY_NAME}\\\\${DISPLAY_NAME}.lnk"
  RMDir "$SMPROGRAMS\\\\${DISPLAY_NAME}"
  Delete "$DESKTOP\\\\${DISPLAY_NAME}.lnk"
  DeleteRegKey HKLM "\${UNINSTKEY}"
  RMDir "$INSTDIR"
SectionEnd
`
}

function componentPlist(appBundleName) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<array>
  <dict>
    <key>BundlerIsVersionChecked</key>
    <true/>
    <key>BundleIsRelocatable</key>
    <false/>
    <key>BundleHasStrictIdentifier</key>
    <true/>
    <key>BundleOverwriteAction</key>
    <string>upgrade</string>
    <key>RootRelativeBundlePath</key>
    <string>${appBundleName}</string>
  </dict>
</array>
</plist>
`
}

// ---------------------------------------------------------------------------
// 打包
// ---------------------------------------------------------------------------

/** 组装 Linux 包根：/opt 装本体、/usr/bin 放入口符号链接、/usr/share 放 .desktop 与图标。 */
function buildLinuxRoot(stageDir, exeName, workDir) {
  const rootDir = join(workDir, 'root')
  rmSync(rootDir, { recursive: true, force: true })

  const appDir = join(rootDir, INSTALL_ROOT.slice(1))
  mkdirSync(appDir, { recursive: true })
  copyFileSync(join(stageDir, exeName), join(appDir, exeName))
  chmodSync(join(appDir, exeName), 0o755)
  cpSync(join(stageDir, 'web'), join(appDir, 'web'), { recursive: true })
  if (existsSync(join(stageDir, 'README.txt'))) {
    copyFileSync(join(stageDir, 'README.txt'), join(appDir, 'README.txt'))
  }

  const binDir = join(rootDir, dirname(BIN_LINK.slice(1)))
  mkdirSync(binDir, { recursive: true })
  symlinkSync(join(INSTALL_ROOT, exeName), join(rootDir, BIN_LINK.slice(1)))

  const entryDir = join(rootDir, dirname(DESKTOP_ENTRY.slice(1)))
  mkdirSync(entryDir, { recursive: true })
  writeFileSync(join(rootDir, DESKTOP_ENTRY.slice(1)), desktopEntry(), 'utf8')

  // 图标：整棵 hicolor 主题树（16–512 共 7 档），由 scripts/build-icons.py 从 logo.png 生成。
  const iconSrcDir = join(desktopDir, 'icons', 'hicolor')
  const hasIcon = existsSync(iconSrcDir)
  if (hasIcon) {
    cpSync(iconSrcDir, join(rootDir, ICON_THEME_DIR.slice(1)), { recursive: true })
  } else {
    console.log('==> desktop/icons/hicolor 不存在：包里不带图标（先跑 python3 scripts/build-icons.py）')
  }
  return { rootDir, hasIcon }
}

function packDeb({ rootDir, outPath, version }) {
  const measured = measureDir(rootDir)
  const debianDir = join(rootDir, 'DEBIAN')
  mkdirSync(debianDir, { recursive: true })
  writeFileSync(
    join(debianDir, 'control'),
    debControl({ version, installedSizeKb: Math.max(1, Math.round(measured.bytes / 1024)) }),
    'utf8',
  )
  const tool = findTool('dpkg-deb')
  rmSync(outPath, { force: true })
  console.log(`==> dpkg-deb → ${outPath}`)
  // --root-owner-group 需要 dpkg ≥ 1.19；老版本回退成普通 --build（属主由调用者决定）。
  const withRootOwner = spawn(tool, ['--root-owner-group', '--build', rootDir, outPath])
  if (withRootOwner.error || withRootOwner.status !== 0) {
    console.log('==> --root-owner-group 不可用或失败，回退到 dpkg-deb --build')
    run(tool, ['--build', rootDir, outPath])
  }
  // DEBIAN/ 只属于 deb，不能留在根里给 rpm / pacman 用。
  rmSync(debianDir, { recursive: true, force: true })
}

function packRpm({ rootDir, outDir, outName, version, release, hasIcon, workDir }) {
  const topDir = join(workDir, 'rpm')
  for (const sub of ['BUILD', 'RPMS', 'SOURCES', 'SPECS', 'SRPMS']) {
    mkdirSync(join(topDir, sub), { recursive: true })
  }
  // rpmbuild 要一个可写的 rpm 数据库与临时目录：CI 镜像（Ubuntu 装 rpm）通常没有 /var/lib/rpm，
  // 用系统默认路径会直接报 cannot open Packages database。全部指到工作目录里，不碰系统状态。
  const dbPath = join(workDir, 'rpmdb')
  const tmpPath = join(workDir, 'rpmtmp')
  mkdirSync(dbPath, { recursive: true })
  mkdirSync(tmpPath, { recursive: true })
  const specPath = join(workDir, `${PACKAGE_NAME}.spec`)
  writeFileSync(specPath, rpmSpec({ version, release, hasIcon }), 'utf8')
  const tool = findTool('rpmbuild')
  const outPath = join(outDir, outName)
  rmSync(outPath, { force: true })
  console.log(`==> rpmbuild → ${outPath}`)
  // rpm 按参数顺序生效：--rcfile / --macros 必须排在其它选项之前，否则会被忽略
  // （排在 --define 之后时 rpmbuild 会回去读默认的 /usr/lib/rpm/rpmrc 并直接报错）。
  const buildArgs = []
  if (options.rpmRcfile !== '') {
    buildArgs.push('--rcfile', options.rpmRcfile)
  }
  if (options.rpmMacros !== '') {
    buildArgs.push('--macros', options.rpmMacros)
  }
  buildArgs.push(
    '-bb',
    '--buildroot',
    rootDir,
    '--define',
    `_topdir ${topDir}`,
    '--define',
    `_rpmdir ${outDir}`,
    '--define',
    `_rpmfilename ${outName}`,
    '--define',
    `_dbpath ${dbPath}`,
    '--define',
    `_tmppath ${tmpPath}`,
  )
  if (options.rpmConfigDir !== '') {
    // 没有它 rpm 找不到 fileattrs 目录，会在处理 %files 时报 No file attributes configured。
    buildArgs.push('--define', `_rpmconfigdir ${options.rpmConfigDir}`)
  }
  buildArgs.push(specPath)
  run(tool, buildArgs)
  if (!existsSync(outPath)) {
    fail(`rpmbuild 没有产出 ${outPath}`)
  }
}

function packPacman({ rootDir, outPath, version, release }) {
  const measured = measureDir(rootDir)
  const infoPath = join(rootDir, '.PKGINFO')
  writeFileSync(
    infoPath,
    pacmanPkgInfo({
      version,
      release,
      installedSize: measured.bytes,
      buildDate: Math.floor(Date.now() / 1000),
    }),
    'utf8',
  )
  findTool('tar')
  findTool('zstd')
  rmSync(outPath, { force: true })
  console.log(`==> tar --zstd → ${outPath}`)
  // .PKGINFO 必须是归档里的第一个条目；属主统一 root:root，避免把构建机 uid 带进包。
  run('tar', [
    '--zstd',
    '-cf',
    outPath,
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '-C',
    rootDir,
    '.PKGINFO',
    'opt',
    'usr',
  ])
  rmSync(infoPath, { force: true })
}

function packNsis({ stageDir, outPath, version, exeName, workDir }) {
  const scriptPath = join(workDir, 'installer.nsi')
  writeFileSync(scriptPath, nsisScript({ version, exeName, stageDir, outPath }), 'utf8')
  const tool = findTool('makensis', 'C:\\Program Files (x86)\\NSIS\\makensis.exe')
  rmSync(outPath, { force: true })
  console.log(`==> makensis → ${outPath}`)
  run(tool, ['/V2', scriptPath])
  if (!existsSync(outPath)) {
    fail(`makensis 没有产出 ${outPath}`)
  }
}

function packPkg({ stageDir, outPath, version, workDir }) {
  const appBundle = `${DISPLAY_NAME}.app`
  if (!existsSync(join(stageDir, appBundle))) {
    fail(`暂存目录里没有 ${appBundle}：先跑 node scripts/build-desktop.mjs --archive`)
  }
  const plistPath = join(workDir, 'Component.plist')
  writeFileSync(plistPath, componentPlist(appBundle), 'utf8')
  const tool = findTool('pkgbuild')
  rmSync(outPath, { force: true })
  console.log(`==> pkgbuild → ${outPath}`)
  run(tool, [
    '--root',
    stageDir,
    '--component-plist',
    plistPath,
    '--identifier',
    BUNDLE_ID,
    '--version',
    version,
    '--install-location',
    '/Applications',
    outPath,
  ])
  if (!existsSync(outPath)) {
    fail(`pkgbuild 没有产出 ${outPath}`)
  }
}

function emitMetadata(dir, { version, release, exeName, stageDir, outDir }) {
  const write = (relative, content) => {
    const full = join(dir, relative)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
    console.log(`  ${full}`)
  }
  console.log(`==> 元数据 → ${dir}`)
  write('deb/control', debControl({ version, installedSizeKb: 1 }))
  write('rpm/deepseek-unrestricted-desktop.spec', rpmSpec({ version, release, hasIcon: true }))
  write(
    'pacman/.PKGINFO',
    pacmanPkgInfo({ version, release, installedSize: 0, buildDate: Math.floor(Date.now() / 1000) }),
  )
  write('linux/deepseek-unrestricted-desktop.desktop', desktopEntry())
  write(
    'nsis/installer.nsi',
    nsisScript({
      version,
      exeName,
      stageDir,
      outPath: join(outDir, `${PACKAGE_NAME}-${version}-windows-x64-setup.exe`),
    }),
  )
  write('macos/Component.plist', componentPlist(`${DISPLAY_NAME}.app`))
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const options = parseArgs(process.argv.slice(2))
const appName = readAppName()
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const platform = resolvePlatform()
const exeName = platform === 'windows-x64' ? `${appName}.exe` : appName
const release = '1'

const requested = options.formats.length > 0 ? options.formats : DEFAULT_FORMATS[process.platform] ?? []
if (requested.length === 0) {
  fail(`当前平台 ${process.platform} 没有默认格式，用 --formats 指定`)
}
const formats = [...new Set(requested.map(normalizeFormat))]
for (const format of formats) {
  const spec = FORMAT_SPECS[format]
  if (spec.host !== process.platform) {
    fail(`格式 ${format} 只能在 ${spec.host} 上产出（当前 ${process.platform}）；换机器或改 --formats`)
  }
}

const stageDir = options.stage !== '' ? options.stage : join(options.out, `${appName}-desktop-${version}-${platform}`)
if (!existsSync(stageDir)) {
  fail(`暂存目录不存在：${stageDir}（先跑 node scripts/build-desktop.mjs --archive，或用 --stage 指定）`)
}
if (!existsSync(join(stageDir, exeName))) {
  fail(`暂存目录里没有可执行文件 ${exeName}：${stageDir}`)
}
if (platform !== 'macos-arm64' && !existsSync(join(stageDir, 'web', 'index.html'))) {
  fail(`暂存目录里没有 web/index.html：${stageDir}`)
}

mkdirSync(options.out, { recursive: true })
console.log(`==> 二次打包 ${PACKAGE_NAME} ${version}（${platform}）`)
console.log(`==> 暂存目录：${stageDir}`)
console.log(`==> 格式：${formats.join(', ')}`)

if (options.emitMetadata !== '') {
  emitMetadata(options.emitMetadata, { version, release, exeName, stageDir, outDir: options.out })
  console.log('')
  console.log('==> 只生成元数据，未打包（--emit-metadata）')
  process.exit(0)
}

const workDir = join(tmpdir(), `package-desktop-${process.pid}`)
rmSync(workDir, { recursive: true, force: true })
mkdirSync(workDir, { recursive: true })

const artifacts = []
const linuxFormats = formats.filter((format) => FORMAT_SPECS[format].host === 'linux')
let linuxRoot = null
if (linuxFormats.length > 0) {
  linuxRoot = buildLinuxRoot(stageDir, exeName, workDir)
  const { rootDir, hasIcon } = linuxRoot
  for (const format of linuxFormats) {
    if (format === 'deb') {
      const outPath = join(options.out, `${PACKAGE_NAME}_${version}_amd64.deb`)
      packDeb({ rootDir, outPath, version })
      artifacts.push(outPath)
    } else if (format === 'rpm') {
      const outName = `${PACKAGE_NAME}-${version}-${release}.x86_64.rpm`
      packRpm({ rootDir, outDir: options.out, outName, version, release, hasIcon, workDir })
      artifacts.push(join(options.out, outName))
    } else if (format === 'pkg.tar.zst') {
      const outPath = join(options.out, `${PACKAGE_NAME}-${version}-${release}-x86_64.pkg.tar.zst`)
      packPacman({ rootDir, outPath, version, release })
      artifacts.push(outPath)
    }
  }
  rmSync(rootDir, { recursive: true, force: true })
}

for (const format of formats.filter((item) => FORMAT_SPECS[item].host !== 'linux')) {
  if (format === 'exe') {
    const outPath = join(options.out, `${PACKAGE_NAME}-${version}-windows-x64-setup.exe`)
    packNsis({ stageDir, outPath, version, exeName, workDir })
    artifacts.push(outPath)
  } else if (format === 'pkg') {
    const outPath = join(options.out, `${PACKAGE_NAME}-${version}-macos-arm64.pkg`)
    packPkg({ stageDir, outPath, version, workDir })
    artifacts.push(outPath)
  }
}

rmSync(workDir, { recursive: true, force: true })

console.log('')
console.log('==> 产物')
for (const artifact of artifacts) {
  if (!existsSync(artifact)) {
    fail(`产物缺失：${artifact}`)
  }
  console.log(`  ${artifact}（${statSync(artifact).size} 字节）`)
}
