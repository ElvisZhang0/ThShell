import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type {
  ConfigResult,
  DockerInstallProbe,
  DockerInstallSource
} from '../types'
import type { ExecFn } from './metrics'
import { InstallCanceled, isInstallCanceled, type StreamExecFn } from './install-cancel'
import { makeDownloadReporter, settleDownloads, uploadPercent, withProgress } from './download-progress'
import { parseDockerLatest } from './version-catalog'
import { privileged } from './syscfg'

/**
 * 内网离线一键安装 Docker + Compose。
 *
 * 和宝塔那类面板的区别：服务器不用装 agent、不用出外网。内置官方静态二进制
 * （Go 静态编译，不依赖系统动态库），走已有的 SFTP 上传，远端校验 sha256 后
 * 解压到 /usr/local/bin、按服务器的 init 写服务定义（systemd / OpenRC / SysV / 后台直跑）、
 * 起服务，最后用 docker version 自证。
 *
 * 三条铁律（沿用 data-root 那套）：
 * 1. 装之前必预检：内核/架构/权限/空间/是否已装，缺什么直接说清楚，不让用户点一半才失败；
 * 2. 写系统文件前留备份，失败能回滚（停服务、删二进制、删 unit、还原 daemon.json）；
 * 3. 远端临时目录随机生成，finally 必删；文件名全是内置常量，不接受用户输入拼命令。
 *
 * 注意：这里不打包 hello-world 镜像 —— 自证用 docker version / info，能证明引擎可用，
 * 真正"能起容器"还得看内核（overlay2 / cgroup），预检里给出提示，不假装打包能解决一切。
 */

const BIN_DIR = '/usr/local/bin'
const PLUGIN_DIR = '/usr/local/lib/docker/cli-plugins'
const UNIT_DIR = '/etc/systemd/system'
const DAEMON_JSON = '/etc/docker/daemon.json'
const MIN_KERNEL_MAJOR = 3
const MIN_KERNEL_MINOR = 10
/** 覆盖安装前把 /usr/local/bin 里的旧二进制挪到这里，失败时能还原 */
const OLD_BIN_DIR = '/usr/local/bin/.thshell-prev'
/** 内置包解压安装后至少要留这么多空间（镜像/容器运行时用） */
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024

/**
 * 内置包覆盖的架构。每个架构的版本**各写各的**（见 manifest.json 的 archs）：
 * 老架构（ppc64le / s390x / riscv64）官方只发了 29.x，x86 系留在 27.5.1 是因为
 * Docker 28+ 对 cgroup v1 的支持收窄，CentOS 7 / 麒麟 V10 那批老服务器还得靠 27.x。
 */
export type ArchKey = 'x64' | 'arm64' | 'armhf' | 'armel' | 'ppc64le' | 's390x' | 'riscv64'

/** 归一后的架构 → 界面上给人看的写法 */
const ARCH_LABEL: Record<string, string> = {
  x64: 'x86_64',
  arm64: 'aarch64',
  armhf: 'armv7l（32 位 ARM）',
  armel: 'armv6l（软浮点 ARM）',
  ppc64le: 'ppc64le（POWER8+）',
  s390x: 's390x（IBM Z）',
  riscv64: 'riscv64'
}

/**
 * 服务器用什么托管后台服务。systemd 只是最常见的一种：
 * - openrc：Alpine、Gentoo；
 * - sysvinit：CentOS 6、Debian 老版本、大量定制工控 Linux；
 * - none：容器里、精简到没有 init 的系统，只能 nohup 直接拉起 dockerd。
 */
export type InitSystem = 'systemd' | 'openrc' | 'sysvinit' | 'none'

const INIT_LABEL: Record<InitSystem, string> = {
  systemd: 'systemd',
  openrc: 'OpenRC',
  sysvinit: 'SysV init',
  none: '无 init（后台直跑）'
}

/** init 探测：同一段 shell 里定义函数，后面几段共用，避免多次往返 */
const INIT_PROBE_SH = [
  `__init_sys() { if [ -d /run/systemd/system ]; then echo systemd; ` +
    `elif command -v rc-service >/dev/null 2>&1 || [ -d /run/openrc ]; then echo openrc; ` +
    `elif [ -d /etc/init.d ]; then echo sysvinit; else echo none; fi; }`,
  `__docker_running() { if command -v pidof >/dev/null 2>&1 && pidof dockerd >/dev/null 2>&1; then echo active; return; fi; ` +
    `if command -v pgrep >/dev/null 2>&1 && pgrep -x dockerd >/dev/null 2>&1; then echo active; return; fi; ` +
    `if [ -f /var/run/docker.pid ] && kill -0 "$(cat /var/run/docker.pid)" 2>/dev/null; then echo active; else echo -; fi; }`,
  `I=$(__init_sys)`
].join('\n')

/** OpenRC 服务脚本：command_background 由 openrc-run 负责守护与 pidfile */
const OPENRC_SCRIPT = `#!/sbin/openrc-run
name="docker"
description="Docker Application Container Engine"

command="${BIN_DIR}/dockerd"
pidfile="/run/\${RC_SVCNAME}.pid"
command_background="yes"
output_log="/var/log/dockerd.log"
error_log="/var/log/dockerd.log"

depend() {
  need net
  after firewall
}
`

/**
 * SysV init 脚本（LSB 头，chkconfig / update-rc.d 都认）。
 * 用 dockerd 自己写的 /var/run/docker.pid 判断存活，不依赖 start-stop-daemon ——
 * CentOS 6 与 Debian 的组件集不一样，只用 POSIX 工具最稳。
 */
const SYSV_SCRIPT = `#!/bin/sh
### BEGIN INIT INFO
# Provides:          docker
# Required-Start:    $network $remote_fs
# Required-Stop:     $network $remote_fs
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: Docker Application Container Engine
### END INIT INFO

DAEMON=${BIN_DIR}/dockerd
PIDFILE=/var/run/docker.pid
LOG=/var/log/dockerd.log

running() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

case "$1" in
  start)
    if running; then echo "docker already running"; exit 0; fi
    mkdir -p /var/log
    nohup "$DAEMON" >>"$LOG" 2>&1 </dev/null &
    sleep 1
    if running; then echo "docker started"; else echo "docker failed to start, see $LOG"; exit 1; fi
    ;;
  stop)
    if running; then
      PID=$(cat "$PIDFILE")
      kill "$PID" 2>/dev/null
      i=0
      while [ $i -lt 10 ]; do kill -0 "$PID" 2>/dev/null || break; sleep 1; i=$((i+1)); done
      kill -0 "$PID" 2>/dev/null && kill -9 "$PID" 2>/dev/null
    fi
    echo "docker stopped"
    ;;
  restart)
    "$0" stop
    "$0" start
    ;;
  status)
    if running; then echo "docker is running"; exit 0; else echo "docker is stopped"; exit 3; fi
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status}"
    exit 2
    ;;
esac
exit 0
`

/** Docker 官方静态 tgz 解出来的可执行文件，全部装到 /usr/local/bin */
const DOCKER_BINS = [
  'docker',
  'dockerd',
  'containerd',
  'containerd-shim-runc-v2',
  'ctr',
  'runc',
  'docker-init',
  'docker-proxy'
]

/** 单引号包裹，内部单引号按 POSIX 规则断开转义 */
function sq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 内置包所在目录。
 * - 开发态：项目根/resources/docker-bin（__dirname 是 dist-electron）
 * - 打包态：process.resourcesPath/docker-bin（extraResources 复制过去，不在 asar 里）
 */
export function bundledBinDir(): string {
  // 打包后 extraResources 落在 process.resourcesPath/docker-bin（不在 asar 里）。
  // 开发/独立验证脚本里没有 app，用 __dirname 回退到项目根。
  try {
    const electron = require('electron') as { app?: { isPackaged: boolean } }
    if (electron.app?.isPackaged) {
      return path.join((process as NodeJS.Process & { resourcesPath: string }).resourcesPath, 'docker-bin')
    }
  } catch {
    /* 不在 Electron 进程里，走开发路径 */
  }
  // 开发态主进程是 dist-electron/main.js，上一级才是项目根；
  // 真机验证脚本编译到 .tmp-installer/modules/，要再上一层。两个都试，按 manifest 认门。
  const candidates = [
    path.join(__dirname, '..', 'resources', 'docker-bin'),
    path.join(__dirname, '..', '..', 'resources', 'docker-bin')
  ]
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir
  }
  return candidates[0]
}

/** 按架构取内置包目录；外界只传固定枚举，杜绝路径穿越 */
export function bundleArchDir(arch: ArchKey): string {
  return path.join(bundledBinDir(), arch)
}

/** 本地文件 sha256，用来跟远端 sha256sum 对比，确保传完整没损坏 */
function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** 解析 uname -r：3.10.0-693.el7.x86_64 → [3,10] */
function parseKernel(raw: string): { major: number; minor: number } | null {
  const m = raw.trim().match(/^(\d+)\.(\d+)/)
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null
}

function kernelTooOld(k: { major: number; minor: number }): boolean {
  return (
    k.major < MIN_KERNEL_MAJOR ||
    (k.major === MIN_KERNEL_MAJOR && k.minor < MIN_KERNEL_MINOR)
  )
}

/**
 * 架构归一：uname -m → 内置目录名。
 * 依据是 Docker 官方 static 目录的实际内容（2026-12 核实）：
 * x86_64 / aarch64 / armhf / armel / ppc64le / s390x / riscv64 有包，
 * mips64le / loong64 / i386 从来没有，只能走发行版仓库。
 */
export function normalizeArch(machine: string): ArchKey | 'unknown' {
  const m = machine.trim().toLowerCase()
  if (m === 'x86_64' || m === 'amd64') return 'x64'
  if (m === 'aarch64' || m === 'arm64') return 'arm64'
  // 32 位 ARM 分两种：armv7l 系（硬浮点）用 armhf 包；armv6l 是树莓派 1/Zero 那批
  // 软浮点芯片，跑不了 armv7 指令，必须用 armel 包。
  if (m === 'armv6l' || m === 'armv6' || m === 'armel') return 'armel'
  if (m === 'armv7l' || m === 'armv7' || m === 'armv8l' || m === 'armhf') return 'armhf'
  if (m === 'ppc64le') return 'ppc64le'
  if (m === 's390x') return 's390x'
  if (m === 'riscv64') return 'riscv64'
  return 'unknown'
}

/**
 * overlay2 能不能用必须实测，不能按内核版本猜。
 * RHEL/CentOS 7 的 3.10 内核是回移过 overlay2 的（7.2+ 官方支持），
 * 反过来 4.x 上也有 xfs 卷 ftype=0 导致 overlay2 起不来。
 * 判错的代价很大：overlay2 可用却降级 vfs，镜像每层都是全量拷贝，磁盘会迅速被吃光。
 */
export async function overlay2Usable(exec: ExecFn): Promise<{ ok: boolean; reason: string }> {
  const fsCheck = await exec(
    'modprobe overlay 2>/dev/null; grep -qw overlay /proc/filesystems >/dev/null 2>&1 && echo YES || echo NO'
  )
  if (!/YES/.test(fsCheck.stdout)) return { ok: false, reason: '内核未提供 overlay 文件系统' }

  // 数据目录可能还没建，退到它所在的挂载点判断
  const typeRaw = await exec(
    'stat -f -c %T /var/lib/docker 2>/dev/null || stat -f -c %T /var/lib 2>/dev/null || echo unknown'
  )
  const fstype = typeRaw.stdout.trim().split('\n').pop() || 'unknown'
  if (fstype === 'xfs') {
    /**
     * xfs 必须 ftype=1，否则 dockerd 会拒绝用 overlay2 启动。
     * 但 `xfs_info` 来自 xfsprogs，精简系统上常常没装 —— 那种情况下我们**判断不了**，
     * 不能当成 ftype=0 直接降级 vfs（性能差一个量级，而机器其实是好的）。
     * 所以：只有明确读到 ftype=0 才降级。
     */
    const ftype = await exec(
      'if command -v xfs_info >/dev/null 2>&1; then xfs_info /var/lib 2>/dev/null | grep -o "ftype=[01]" | head -1; else echo unknown; fi'
    )
    if (/ftype=0/.test(ftype.stdout)) {
      return { ok: false, reason: 'xfs 卷 ftype=0（overlay2 要求 ftype=1）' }
    }
  }
  return { ok: true, reason: '' }
}

/** 一个架构里的一类包（docker.tgz 或 docker-compose），带 sha256 与大小，防止下载半截被当成完整包 */
interface BundlePart {
  /** 版本号，界面上要显示"装哪个" */
  version: string
  size: number
  sha256: string
  /** 下载地址，只有 fetch 脚本用；运行时读不到也不影响安装 */
  url?: string
  mirror?: string
}

interface BundleArch {
  label?: string
  /** core = 默认随安装包一起发；extra = 冷门架构，需要 `pnpm fetch:docker-bin --all` 才下 */
  tier?: 'core' | 'extra'
  docker: BundlePart
  /** 官方不发 compose 的架构写 null：只装引擎，插件安装整段跳过 */
  compose?: BundlePart | null
}

/**
 * 内置包清单。**版本按架构分开写**：官方对 ppc64le / s390x / riscv64 只发了 29.x，
 * 而 x86 系留在 27.5.1（Docker 28+ 收窄了 cgroup v1 支持，CentOS 7 / 麒麟 V10 那批
 * 老服务器靠 27.x 才装得上），所以不能用一个全局版本号糊过去。
 */
interface BundleManifest {
  schemaVersion?: number
  /** 默认随安装包发的架构，dist 打包只强制要求这一批 */
  default?: string[]
  archs: Record<string, BundleArch>
}

function loadManifest(): BundleManifest | null {
  try {
    const raw = fs.readFileSync(path.join(bundledBinDir(), 'manifest.json'), 'utf8')
    const m = JSON.parse(raw) as BundleManifest
    return m && m.archs && typeof m.archs === 'object' ? m : null
  } catch {
    return null
  }
}

/** 某架构的内置包定义；manifest 里没有这个架构就是 undefined */
export function archBundle(arch: ArchKey): BundleArch | undefined {
  const entry = loadManifest()?.archs?.[arch]
  return entry && entry.docker ? entry : undefined
}

/** 该架构内置的 Docker 版本；没有内置包时返回空串 */
export function bundledDockerVersion(arch: ArchKey | 'unknown'): string {
  if (arch === 'unknown') return ''
  return archBundle(arch)?.docker?.version || ''
}

/** 安装版本只接受 x.y.z；版本目录拿到的号先过这一关再拼 URL，防止拼出奇怪路径 */
export function normalizeInstallVersion(v?: string): string {
  return v && /^\d+\.\d+\.\d+$/.test(v) ? v : ''
}

/** 国内镜像站的静态包根目录；只作为下载通道，版本和校验值仍取 manifest 里的官方数据 */
const DOCKER_MIRROR_BASE: Record<'tuna' | 'ustc' | 'aliyun', string> = {
  tuna: 'https://mirrors.tuna.tsinghua.edu.cn/docker-ce/linux/static/stable',
  ustc: 'https://mirrors.ustc.edu.cn/docker-ce/linux/static/stable',
  aliyun: 'https://mirrors.aliyun.com/docker-ce/linux/static/stable'
}
/** 查询「当前来源最新版本」时四个来源共用一个静态包根目录表 */
const DOCKER_SOURCE_BASE: Record<Exclude<DockerInstallSource, 'bundled'>, string> = {
  official: 'https://download.docker.com/linux/static/stable',
  ...DOCKER_MIRROR_BASE
}

/**
 * 在目标机上查当前下载来源目录里最新可下载的 Docker 版本。
 * 下载发生在服务器侧，所以版本号也必须从服务器侧看——本机能访问的站未必和它一致。
 */
export async function latestVersionFromSource(
  exec: ExecFn,
  source: DockerInstallSource
): Promise<{ version: string; arch: string; url: string; reason: string }> {
  if (source === 'bundled') return { version: '', arch: '', url: '', reason: '' }
  const uname = await exec('uname -m 2>/dev/null || true')
  const arch = normalizeArch(uname.stdout.trim())
  const bundle = arch === 'unknown' ? undefined : archBundle(arch)
  if (!bundle?.docker.url) {
    return { version: '', arch, url: '', reason: '这个架构没有 Docker 静态包的目录信息' }
  }
  let dir = ''
  try {
    const parts = new URL(bundle.docker.url).pathname.split('/').filter(Boolean)
    dir = parts[parts.length - 2] || ''
  } catch {
    /* 清单里的地址异常，下面统一回落 */
  }
  const base = DOCKER_SOURCE_BASE[source as Exclude<DockerInstallSource, 'bundled'>]
  if (!dir || !base) {
    return { version: '', arch, url: '', reason: '这个架构在当前来源没有对应目录' }
  }
  const url = `${base}/${dir}/`
  // 退出码和 HTTP 状态一起带回来：界面要能区分「连不上」和「目录里没版本」
  const probe = await exec(
    `curl -sSL --connect-timeout 8 -m 20 -w '\\n__THSHELL_HTTP__%{http_code}\\n' ${sq(url)} 2>/dev/null; ` +
      `printf '\\n__THSHELL_EXIT__%s\\n' "$?"`
  )
  const out = probe.stdout || ''
  const codeMatch = out.match(/__THSHELL_EXIT__(-?\d+)/)
  const httpMatch = out.match(/__THSHELL_HTTP__(\d{3})/)
  const code = codeMatch ? Number(codeMatch[1]) : -1
  const status = httpMatch ? Number(httpMatch[1]) : 0
  const version = parseDockerLatest(out, dir)
  return {
    version,
    arch,
    url,
    reason: version ? '' : sourceFailureReason(code, status, url)
  }
}

/** 查询失败的具体原因，直接显示在安装弹窗的版本说明区 */
function sourceFailureReason(code: number, status: number, url: string): string {
  let host = url
  try {
    host = new URL(url).host
  } catch {
    /* 地址拼得不对就原样显示 */
  }
  if (code === 5) return `连不上：代理地址无法解析（${host}）`
  if (code === 6) return `连不上：域名解析失败（${host}），检查 DNS 或网络`
  if (code === 7) return `连不上：连接被拒绝或主机不可达（${host}）`
  if (code === 28) return `连不上：连接或读取超时（${host}）`
  if ([35, 51, 58, 60, 77].includes(code)) return `连不上：HTTPS 证书校验失败（${host}）`
  if (code === 56) return `连不上：网络读取失败（${host}）`
  if (code !== 0) return `连不上：请求失败（${host}，curl 退出码 ${code}）`
  if (status === 404) return `当前来源没有这个目录（HTTP 404：${url}）`
  if (status >= 400) return `当前来源拒绝访问（HTTP ${status}：${url}）`
  if (!status) return `当前来源没有返回目录内容（${url}）`
  return `当前来源目录里没有可解析的版本（${url}）`
}

/** Compose 在 GitHub 发布，国内没有官方镜像，走通用加速前缀 */
const COMPOSE_PROXY = 'https://ghfast.top/'

/** 按来源算出两个下载地址；manifest 没记官方地址时返回 null（只能离线装） */
export function downloadUrls(
  bundle: BundleArch,
  source: DockerInstallSource,
  version?: string
): { tgz: string; compose: string } | null {
  const official = bundle.docker.url
  if (!official) return null
  const want = normalizeInstallVersion(version)
  let tgz = official
  // 用户选了最新版：官方/镜像站都按版本号拼地址，不再用 manifest 里那条内置版本地址
  if (want && want !== bundle.docker.version) {
    try {
      const u = new URL(official)
      const oldName = `docker-${bundle.docker.version}.tgz`
      const newName = `docker-${want}.tgz`
      if (!u.pathname.endsWith(oldName)) return null
      u.pathname = u.pathname.slice(0, -oldName.length) + newName
      tgz = u.toString()
    } catch {
      return null
    }
  }
  if (source === 'official') {
    return { tgz, compose: bundle.compose?.url || '' }
  }
  const base = DOCKER_MIRROR_BASE[source as 'tuna' | 'ustc' | 'aliyun']
  if (!base) return null
  let tail: string
  try {
    tail = new URL(tgz).pathname.replace(/^\/linux\/static\/stable/, '')
  } catch {
    return null
  }
  const compose = bundle.compose?.url ? `${COMPOSE_PROXY}${bundle.compose.url}` : ''
  return { tgz: `${base}${tail}`, compose }
}

/** 界面文案用：这个来源叫什么 */
export function sourceLabel(source: DockerInstallSource): string {
  return (
    {
      bundled: '离线内置包',
      official: 'Docker 官方站点',
      tuna: '清华镜像站',
      ustc: '中科大镜像站',
      aliyun: '阿里云镜像站'
    }[source] || '离线内置包'
  )
}

/** 单个文件是否就位：存在、大小对、sha256 对 */
function partReady(rel: string, meta: BundlePart | null | undefined): boolean {
  if (!meta || !meta.sha256 || typeof meta.size !== 'number') return false
  const file = path.join(bundledBinDir(), rel)
  if (!fs.existsSync(file) || fs.statSync(file).size !== meta.size) return false
  return sha256File(file) === meta.sha256.toLowerCase()
}

export interface BundleState {
  ready: boolean
  arch: string
  dockerVersion: string
  composeVersion: string
  /** 该架构有没有 compose 插件包（官方没发时为 false，安装只装引擎） */
  hasCompose: boolean
  /** ready=false 时说明卡在哪，直接进 blocker 文案 */
  reason: string
}

/** 内置包是否齐全：文件在、大小对、sha256 对，三个都满足才算 ready */
function bundleStatus(arch: ArchKey | 'unknown'): BundleState {
  const empty = { ready: false, arch: '', dockerVersion: '', composeVersion: '', hasCompose: false }
  if (arch === 'unknown') return { ...empty, reason: '架构无法识别' }
  const dir = bundleArchDir(arch)
  const b = archBundle(arch)
  if (!b) return { ...empty, reason: `manifest 里没有 ${arch} 的包` }
  const state = {
    arch: dir,
    dockerVersion: b.docker.version || '',
    composeVersion: b.compose?.version || '',
    hasCompose: !!b.compose
  }
  if (!partReady(`${arch}/docker.tgz`, b.docker)) {
    return { ...empty, ...state, ready: false, reason: `${arch}/docker.tgz 缺失或校验不通过` }
  }
  if (b.compose && !partReady(`${arch}/docker-compose`, b.compose)) {
    return { ...empty, ...state, ready: false, reason: `${arch}/docker-compose 缺失或校验不通过` }
  }
  return { ...empty, ...state, ready: true, reason: '' }
}

/** 把一次探测所需信息拼成一条命令，用分隔符切段，避免多次 exec 往返 */
function probeCommand(): string {
  return [
    // 先定义 init / 存活探测函数并算出 $I，后面几段直接复用
    INIT_PROBE_SH,
    `echo '@@ARCH@@'; uname -m 2>/dev/null || true`,
    `echo '@@KERNEL@@'; uname -r 2>/dev/null || true`,
    `echo '@@OS@@'; . /etc/os-release 2>/dev/null && echo "$PRETTY_NAME" || cat /etc/redhat-release 2>/dev/null || true`,
    `echo '@@DISK@@'; df -PB1 /usr 2>/dev/null | tail -1 || df -PB1 / 2>/dev/null | tail -1 || true`,
    `echo '@@DOCKER@@'; command -v docker >/dev/null 2>&1 && docker --version 2>/dev/null || true`,
    `echo '@@INIT@@'; echo "$I"`,
    // 旧引擎是怎么装的 + 当前状态，覆盖安装时决定怎么停、怎么回滚
    `echo '@@OLD@@'; ` +
      `P=$(command -v docker 2>/dev/null || true); ` +
      `if [ -n "$P" ]; then ` +
      `R=$(readlink -f "$P" 2>/dev/null || echo "$P"); ` +
      `if command -v rpm >/dev/null 2>&1 && rpm -qf "$R" >/dev/null 2>&1; then K=rpm; ` +
      `elif command -v dpkg >/dev/null 2>&1 && dpkg -S "$R" >/dev/null 2>&1; then K=deb; ` +
      `else K=static; fi; ` +
      `case "$I" in ` +
      `systemd) E=$(systemctl is-enabled docker 2>/dev/null || echo -); A=$(systemctl is-active docker 2>/dev/null || echo -);; ` +
      `openrc) if rc-update show default 2>/dev/null | grep -q '^[[:space:]]*docker'; then E=enabled; else E=-; fi; ` +
      `A=$(rc-service docker status >/dev/null 2>&1 && echo active || echo -);; ` +
      `sysvinit) if command -v chkconfig >/dev/null 2>&1; then ` +
      `chkconfig --list docker 2>/dev/null | grep -q '3:on' && E=enabled || E=-; ` +
      `elif ls /etc/rc3.d/S*docker >/dev/null 2>&1; then E=enabled; else E=-; fi; A=$(__docker_running);; ` +
      `*) E=-; A=$(__docker_running);; ` +
      `esac; echo "$K|$E|$A"; ` +
      `else echo 'none|-|-'; fi`,
    `echo '@@IPTABLES@@'; command -v iptables >/dev/null 2>&1 && echo YES || echo NO`
  ].join('\n')
}

function splitSection(raw: string, tag: string, next: string | null): string {
  const start = raw.indexOf(tag)
  if (start < 0) return ''
  const from = start + tag.length
  const end = next ? raw.indexOf(next, from) : -1
  return (end < 0 ? raw.slice(from) : raw.slice(from, end)).trim()
}

/** 只读预检：不下发任何写操作 */
export async function probeInstall(
  exec: ExecFn,
  source: DockerInstallSource = 'bundled'
): Promise<DockerInstallProbe> {
  const raw = (await exec(probeCommand())).stdout
  const machine = splitSection(raw, '@@ARCH@@', '@@KERNEL@@')
  const arch = normalizeArch(machine)
  const kernel = splitSection(raw, '@@KERNEL@@', '@@OS@@')
  const os = splitSection(raw, '@@OS@@', '@@DISK@@')
  const diskLine = splitSection(raw, '@@DISK@@', '@@DOCKER@@')
  const dockerOut = splitSection(raw, '@@DOCKER@@', '@@INIT@@')
  const initRaw = splitSection(raw, '@@INIT@@', '@@OLD@@')
  const oldRaw = splitSection(raw, '@@OLD@@', '@@IPTABLES@@')
  const iptables = splitSection(raw, '@@IPTABLES@@', null)
  const initSystem: InitSystem = (['systemd', 'openrc', 'sysvinit', 'none'] as const).includes(
    initRaw as InitSystem
  )
    ? (initRaw as InitSystem)
    : 'none'

  const [kindRaw = '', enabledRaw = '', activeRaw = ''] = oldRaw.split('|').map((s) => s.trim())
  const installedKind = (
    kindRaw === 'rpm' || kindRaw === 'deb' || kindRaw === 'static' ? kindRaw : 'none'
  ) as 'rpm' | 'deb' | 'static' | 'none'

  const k = parseKernel(kernel)
  const kernelOk = !!k && !kernelTooOld(k)
  const perm = await privileged(exec)

  // df -PB1 输出：Filesystem 1B-blocks Used Available Use% Mounted on
  const avail = Number(diskLine.split(/\s+/).slice(-3)[0]) || 0
  const spaceOk = avail >= MIN_FREE_BYTES

  // 'Docker version 27.5.1, build 9f9e405' → '27.5.1'，界面和版本比较都只认号
  const installedVersion = dockerOut.replace(/^Docker version\s*/i, '').split(/[,\s]/)[0].trim()
  const installed = !!installedVersion || installedKind !== 'none'
  const bundle = bundleStatus(arch)

  const blockers: string[] = []
  const warnings: string[] = []
  if (arch === 'unknown') {
    blockers.push(
      `架构 ${machine || '未知'} 没有 Docker 官方静态包（内置包覆盖 x86_64 / aarch64 / armv7l / armv6l / ` +
        `ppc64le / s390x / riscv64）；龙芯 loong64、mips64le、i386 请改用发行版仓库（yum / apt）安装 docker-ce`
    )
  }
  if (!kernelOk) blockers.push(`内核 ${kernel || '未知'} 过低，Docker 最低要求 ${MIN_KERNEL_MAJOR}.${MIN_KERNEL_MINOR}`)
  if (!perm.ok) blockers.push(perm.why)
  if (!spaceOk) blockers.push(`剩余空间不足 ${(MIN_FREE_BYTES / 1024 ** 3).toFixed(0)}GB（当前约 ${(avail / 1024 ** 3).toFixed(1)}GB）`)
  // 联网模式不依赖内置包，缺内置包不该挡住安装
  if (arch !== 'unknown' && !bundle.ready && source === 'bundled') {
    blockers.push(
      `内置安装包缺失或不完整（${arch}：${bundle.reason}）。` +
        `冷门架构默认不随安装包分发，出包机器上执行 \`pnpm fetch:docker-bin --arch ${arch}\` 后重新打包即可支持`
    )
  }
  if (source !== 'bundled' && arch !== 'unknown') {
    warnings.push(
      `会从${sourceLabel(source)}下载 Docker ${bundle.dockerVersion || '（版本未知）'}，` +
        '下载后验证安装包，失败自动回滚；这台机器需要能访问该站点'
    )
  }
  if (iptables !== 'YES') warnings.push('未检测到 iptables，容器端口映射（-p）可能不可用；容器本身仍可运行')

  // 没有 systemd 不再是阻断：openrc / sysvinit / 无 init 各有各的托管方式
  if (initSystem === 'none') {
    warnings.push(
      '未检测到 init 系统（容器内部或精简系统）：将以 nohup 后台启动 dockerd，服务器重启后需要重新执行安装'
    )
  } else if (initSystem !== 'systemd') {
    warnings.push(
      `用 ${INIT_LABEL[initSystem]} 托管服务（非 systemd）：会写 /etc/init.d/docker 并注册开机自启，containerd 由 dockerd 自己拉起`
    )
  }

  // 已装旧版不再当作阻断：改成让用户选"覆盖 / 不装"。
  // 是不是降级这里不判 —— 本次装哪个版本由界面上的来源+版本选择决定（可能正好等于或高于现有版本），
  // 预检阶段只能看到一个固定的内置版本，拿它比会得出错误的「降级」结论。
  if (installed) {
    warnings.push(`将覆盖现有 Docker ${installedVersion}（保留 /var/lib/docker 里的镜像、容器、卷）`)
  }
  if (bundle.ready && !bundle.hasCompose) {
    warnings.push('该架构官方没有 Compose 插件包：只装 Docker 引擎，`docker compose` 命令不可用')
  }

  return {
    arch,
    archLabel: ARCH_LABEL[arch] || machine || '未知',
    kernel,
    os: os || '未知系统',
    kernelOk,
    privileged: perm.ok,
    freeBytes: avail,
    spaceOk,
    installedVersion,
    installed,
    installedKind,
    installedActive: activeRaw === 'active',
    installedEnabled: enabledRaw === 'enabled',
    bundledVersion: bundle.dockerVersion,
    bundledComposeVersion: bundle.composeVersion,
    bundleCompose: bundle.hasCompose,
    bundleReady: bundle.ready,
    bundleArch: bundle.arch,
    initSystem,
    initLabel: INIT_LABEL[initSystem],
    blockers,
    warnings
  }
}

/**
 * 上传回调：由 main.ts 注入，复用 SFTP 进度与取消注册表。
 * onProgress 把底层 SFTP 的字节进度回传进来，让安装弹窗的日志行也能画出进度条 ——
 * 没有它的话上传只有底部「传输」面板有进度，弹窗里干等一行死文字。
 */
export type InstallUpload = (
  localPath: string,
  remotePath: string,
  transferId: string,
  onProgress?: (sent: number, total: number) => void
) => Promise<void>

/**
 * 原子写一个系统文件：mktemp → 写入 → chmod → mv。
 * 直接 `cat > /etc/init.d/docker` 会在写一半时被 init 读到，mv 是原子的。
 */
function writeFileCmd(px: string, dest: string, body: string, mode = '0644'): string {
  return [
    'TMP=$(mktemp)',
    `cat > "$TMP" <<'__THSHELL_FILE__'`,
    body.trim(),
    '__THSHELL_FILE__',
    `chmod ${mode} "$TMP"`,
    `${px}mv -f "$TMP" ${sq(dest)}`
  ].join('\n')
}

/**
 * 生成 systemd unit。用 dockerd 的 fd:// 需要 docker.socket 配合，这里直接用
 * 默认 unix socket，少一个单元文件、少一处启动顺序坑；containerd 显式指定地址，
 * 避免老系统 cgroup v1 下自发现失败。
 */
function dockerUnit(px: string, unitDir: string, name: string, body: string): string {
  return writeFileCmd(px, `${unitDir}/${name}`, body)
}

const CONTAINERD_UNIT = `
[Unit]
Description=containerd container runtime
Documentation=https://containerd.io
After=network.target

[Service]
ExecStart=${BIN_DIR}/containerd
Restart=always
RestartSec=5
LimitNOFILE=1048576
LimitNPROC=infinity
LimitCORE=infinity
TasksMax=infinity
Delegate=yes
KillMode=process

[Install]
WantedBy=multi-user.target
`

const DOCKER_UNIT = `
[Unit]
Description=Docker Application Container Engine
Documentation=https://docs.docker.com
After=network.target containerd.service
Requires=containerd.service

[Service]
Type=notify
ExecStart=${BIN_DIR}/dockerd --containerd=/run/containerd/containerd.sock
ExecReload=/bin/kill -s HUP $MAINPID
TimeoutSec=0
RestartSec=2
Restart=always
LimitNOFILE=1048576
LimitNPROC=infinity
LimitCORE=infinity
TasksMax=infinity
Delegate=yes
KillMode=process

[Install]
WantedBy=multi-user.target
`

/**
 * 按 init 系统写服务定义。
 * 非 systemd 的两种都只托管 dockerd 一个进程 —— dockerd 会自己在
 * /var/run/docker/containerd 拉起 containerd 子进程，少一个守护进程少一处顺序坑。
 */
export function serviceDefine(px: string, init: InitSystem): string {
  if (init === 'systemd') {
    return [
      dockerUnit(px, UNIT_DIR, 'containerd.service', CONTAINERD_UNIT),
      dockerUnit(px, UNIT_DIR, 'docker.service', DOCKER_UNIT),
      `${px}systemctl daemon-reload`
    ].join('\n')
  }
  if (init === 'none') {
    return `${px}mkdir -p /var/log && ${px}touch /var/log/dockerd.log && ${px}chmod 0644 /var/log/dockerd.log`
  }
  return writeFileCmd(px, '/etc/init.d/docker', init === 'openrc' ? OPENRC_SCRIPT : SYSV_SCRIPT, '0755')
}

/** 注册开机自启并启动；systemd 需要先起 containerd */
export function serviceStart(px: string, init: InitSystem): string[] {
  switch (init) {
    case 'systemd':
      return [
        `${px}systemctl enable containerd.service docker.service 2>&1 || true`,
        `${px}systemctl start containerd.service`,
        `${px}systemctl start docker.service`
      ]
    case 'openrc':
      return [
        `${px}mkdir -p /var/log && ${px}touch /var/log/dockerd.log`,
        `${px}rc-update add docker default 2>&1 || true`,
        `${px}rc-service docker start`
      ]
    case 'sysvinit':
      return [
        `${px}mkdir -p /var/log && ${px}touch /var/log/dockerd.log`,
        // RHEL/CentOS 用 chkconfig，Debian/Ubuntu 用 update-rc.d，谁在就用谁
        `${px}sh -c 'command -v chkconfig >/dev/null 2>&1 && chkconfig --add docker' 2>&1 || true`,
        `${px}sh -c 'command -v update-rc.d >/dev/null 2>&1 && update-rc.d docker defaults' 2>&1 || true`,
        `${px}/etc/init.d/docker start`
      ]
    case 'none':
      return [
        `${px}mkdir -p /var/log && ${px}touch /var/log/dockerd.log`,
        // </dev/null + nohup：SSH 通道关掉时不能被 SIGHUP 带走；日志落文件，别留管道
        `${px}sh -c 'nohup ${BIN_DIR}/dockerd >>/var/log/dockerd.log 2>&1 </dev/null &'`,
        'sleep 2'
      ]
  }
}

/** 停止并取消自启。覆盖安装前、回滚时都用它 */
export function serviceStop(px: string, init: InitSystem): string[] {
  switch (init) {
    case 'systemd':
      return [
        `${px}systemctl stop docker.socket docker.service containerd.service 2>/dev/null || true`,
        `${px}systemctl disable docker.socket docker.service containerd.service 2>/dev/null || true`
      ]
    case 'openrc':
      return [
        `${px}rc-service docker stop 2>/dev/null || true`,
        `${px}rc-update del docker default 2>/dev/null || true`
      ]
    case 'sysvinit':
      return [
        `${px}/etc/init.d/docker stop 2>/dev/null || true`,
        `${px}sh -c 'command -v chkconfig >/dev/null 2>&1 && chkconfig --del docker' 2>/dev/null || true`,
        `${px}sh -c 'command -v update-rc.d >/dev/null 2>&1 && update-rc.d -f docker remove' 2>/dev/null || true`
      ]
    case 'none':
      return [
        `${px}sh -c 'if [ -f /var/run/docker.pid ]; then kill "$(cat /var/run/docker.pid)" 2>/dev/null; fi' 2>/dev/null || true`,
        'sleep 1'
      ]
  }
}

/** 删掉本次写的服务定义（回滚/卸载） */
export function serviceRemove(px: string, init: InitSystem): string[] {
  if (init === 'systemd') {
    return [
      `${px}rm -f ${sq(`${UNIT_DIR}/docker.service`)} ${sq(`${UNIT_DIR}/containerd.service`)}`,
      `${px}systemctl daemon-reload 2>/dev/null || true`
    ]
  }
  if (init === 'none') return []
  return [`${px}rm -f /etc/init.d/docker`]
}

/** 只恢复开机自启（覆盖失败时把旧引擎的状态还原） */
export function serviceEnableOne(px: string, init: InitSystem): string[] {
  switch (init) {
    case 'systemd':
      return [`${px}systemctl enable docker.service 2>/dev/null || true`]
    case 'openrc':
      return [`${px}rc-update add docker default 2>/dev/null || true`]
    case 'sysvinit':
      return [
        `${px}sh -c 'command -v chkconfig >/dev/null 2>&1 && chkconfig --add docker' 2>/dev/null || true`,
        `${px}sh -c 'command -v update-rc.d >/dev/null 2>&1 && update-rc.d docker defaults' 2>/dev/null || true`
      ]
    case 'none':
      return []
  }
}

/** 只把旧引擎拉起来 */
export function serviceStartOne(px: string, init: InitSystem): string[] {
  switch (init) {
    case 'systemd':
      return [`${px}systemctl start docker.service 2>/dev/null || true`]
    case 'openrc':
      return [`${px}rc-service docker start 2>/dev/null || true`]
    case 'sysvinit':
      return [`${px}/etc/init.d/docker start 2>/dev/null || true`]
    case 'none':
      return [
        `${px}sh -c 'nohup ${BIN_DIR}/dockerd >>/var/log/dockerd.log 2>&1 </dev/null &' 2>/dev/null || true`
      ]
  }
}

/**
 * 非 systemd 环境下把 daemon.json 的 fd:// 换成 unix socket。
 * fd:// 靠 systemd 把监听好的 fd 传进来，直接跑 dockerd 时这个值会让它启动失败。
 * 返回 null 表示不用改（systemd、没有 hosts、或本来就没有 fd://）。
 */
export function normalizeDaemonHosts(
  cfg: Record<string, unknown>,
  init: InitSystem
): { hosts: string[] | null; changed: boolean } {
  if (init === 'systemd' || !Array.isArray(cfg.hosts)) return { hosts: null, changed: false }
  const hosts = (cfg.hosts as unknown[]).filter((h): h is string => typeof h === 'string')
  if (!hosts.some((h) => h.startsWith('fd://'))) return { hosts: null, changed: false }
  const next = hosts
    .map((h) => (h.startsWith('fd://') ? 'unix:///var/run/docker.sock' : h))
    .filter((h, i, arr) => arr.indexOf(h) === i)
  return next.length ? { hosts: next, changed: true } : { hosts: null, changed: false }
}

export interface InstallOptions {
  /**
   * 服务器上已有 Docker 时，必须显式传 true 才继续。
   * 覆盖做的事：停旧服务并取消自启 → 备份 /usr/local/bin 里的旧二进制 →
   * 换成内置版本（/etc/systemd/system 的 unit 优先级高于发行版自带的 /usr/lib）→ 起服务自证。
   * 数据目录 /var/lib/docker 一律不动。失败回滚会把旧二进制放回去并尽量拉旧服务。
   */
  allowReplace?: boolean
  /** 安装包来源：离线内置 / 官方站点 / 国内镜像站，默认离线 */
  source?: DockerInstallSource
  /**
   * 联网安装的 Docker 版本（x.y.z）。与内置版本不同时按版本号拼下载地址，
   * 且因没有权威校验文件，只做「能解压」检查；失败照常回滚并回传具体原因。
   */
  version?: string
  /** 取消信号：主进程掐断当前 exec 通道，安装器在每步之间也能主动停下 */
  signal?: AbortSignal
  /**
   * 收到取消后回调，让主进程换一条不带 signal 的 exec 给回滚用。
   * 不换的话回滚命令会被同一个已 abort 的 signal 立刻掐断，半装状态留一地。
   */
  onCanceled?: () => void
  /** 流式执行，用于把 curl 的下载进度实时回传；不传则退化为普通 exec 无进度 */
  execStream?: StreamExecFn
}

/**
 * 执行安装。onStep 回执每一步，UI 实时显示；失败时走回滚（尽最大努力恢复原状）。
 */
export async function installDocker(
  exec: ExecFn,
  upload: InstallUpload,
  onStep?: (
    step: string,
    message: string,
    percent?: number,
    fileKey?: string,
    bytes?: { sent: number; total: number }
  ) => void,
  opts: InstallOptions = {}
): Promise<ConfigResult> {
  const logs: string[] = []
  const emit = (
    step: string,
    message: string,
    percent?: number,
    fileKey?: string,
    bytes?: { sent: number; total: number }
  ) => {
    logs.push(`[${step}] ${message}${percent === undefined ? '' : ` ${percent}%`}`)
    onStep?.(step, message, percent, fileKey, bytes)
  }
  const run = async (name: string, message: string, cmd: string): Promise<string> => {
    if (opts.signal?.aborted) throw new InstallCanceled()
    emit(name, message)
    const r = await exec(cmd)
    if (r.code !== 0) {
      const detail = (r.stderr || r.stdout).trim().slice(0, 500)
      throw new Error(`${message}失败${detail ? `：${detail}` : ''}`)
    }
    return r.stdout
  }

  /** 下载：带 execStream 时把 curl 的进度条解析成百分比实时回传，否则退化为普通 run */
  /**
   * 单个下载项。fileKey 让界面把同一文件的多条进度归到同一行；
   * 返回失败原因而不是直接抛，交给调用方等所有并行项都收口再统一处理。
   */
  const downloadWithProgress = async (
    message: string,
    cmd: string,
    fileKey: string
  ): Promise<string> => {
    if (opts.signal?.aborted) throw new InstallCanceled()
    try {
      if (!opts.execStream) {
        await run('download', message, cmd)
        return ''
      }
      // 先给 0% 占位：两个下载项一发出就各占一行，界面上能看出是并行的，
      // 而不是等第一块进度回来才冒出一条，另一个看起来像「没在下载」
      emit('download', message, 0, fileKey)
      const report = makeDownloadReporter((p) => emit('download', message, p, fileKey))
      const r = await opts.execStream(withProgress(cmd), report)
      if (r.code !== 0) {
        const detail = (r.stderr || r.stdout).trim().slice(0, 500)
        const hint = /(404|not found)/i.test(detail)
          ? '；该来源没有这个版本或架构的包，换一个来源或改用已校验版本'
          : ''
        return `${message}失败${detail ? `：${detail}` : ''}${hint}`
      }
      emit('download', `${message}已完成`, 100, fileKey)
      return ''
    } catch (err) {
      if (isInstallCanceled(err)) throw err
      return `${message}失败：${err instanceof Error ? err.message : String(err)}`
    }
  }

  const source: DockerInstallSource = opts.source || 'bundled'
  if (opts.version && !normalizeInstallVersion(opts.version)) {
    return { ok: false, log: `安装版本号不合法（${opts.version}），已中止` }
  }

  // 再预检一次：UI 那次只是展示，真正安装前必须确认现在还能装（防止这期间有人装了）
  const probe = await probeInstall(exec, source)
  if (probe.blockers.length) {
    return { ok: false, log: `预检未通过：\n${probe.blockers.map((b) => ` - ${b}`).join('\n')}` }
  }
  if (probe.arch === 'unknown') return { ok: false, log: '架构无法识别，安装中止' }
  // 已装旧版：必须由界面拿到用户"覆盖"这个明确动作，否则一律不碰
  if (probe.installed && !opts.allowReplace) {
    return {
      ok: false,
      log: `服务器上已安装 Docker ${probe.installedVersion || '(版本未知)'}，未确认覆盖，安装已中止`
    }
  }

  const px = probe.privileged ? '' : 'sudo -n '
  const arch = probe.arch as ArchKey
  const bundle = archBundle(arch)
  if (!bundle) return { ok: false, log: `manifest.json 里没有 ${arch} 的内置包定义，安装中止` }
  const want = normalizeInstallVersion(opts.version)
  // 只有「联网 + 与内置不同的合法版本号」才走最新版通道；内置包和同版本联网仍走权威校验
  const onlineVersion = source !== 'bundled' && want && want !== bundle.docker.version ? want : ''
  // 官方不发 compose 的架构（现在没有，留个口子）只装引擎
  const hasCompose = !!bundle.compose
  const dir = bundleArchDir(arch)
  const localTgz = path.join(dir, 'docker.tgz')
  const localCompose = path.join(dir, 'docker-compose')
  if (source === 'bundled' && (!fs.existsSync(localTgz) || (hasCompose && !fs.existsSync(localCompose)))) {
    return { ok: false, log: `本地内置包不完整（${arch}），请重新安装应用或运行 pnpm fetch:docker-bin` }
  }
  // 联网模式至少要拿得到下载地址；装内置同版本时还要有权威校验值（坏包不能靠本地自证）
  const urls = source === 'bundled' ? null : downloadUrls(bundle, source, onlineVersion)
  if (
    source !== 'bundled' &&
    (!urls ||
      (!onlineVersion && !bundle.docker.sha256) ||
      (hasCompose && !bundle.compose?.sha256))
  ) {
    return {
      ok: false,
      log: `${sourceLabel(source)}缺少这个架构的${onlineVersion ? '下载地址' : '下载地址或官方校验值'}，请换一个来源或改用已校验版本`
    }
  }

  // 远端临时目录：随机 token 不经过渲染层，文件名全内置常量
  const token = crypto.randomBytes(12).toString('hex')
  const remoteDir = `/tmp/.thshell-docker-${token}`
  const remoteTgz = `${remoteDir}/docker.tgz`
  const remoteCompose = `${remoteDir}/docker-compose`

  let daemonExisted = false
  let daemonOriginal = ''
  let serviceStarted = false
  let installedBins = false
  let oldBinsBackedUp = false

  const t0 = Date.now()
  try {
    await run('prepare', `准备临时目录 ${remoteDir}…`, `mkdir -p ${sq(remoteDir)} && chmod 700 ${sq(remoteDir)}`)

    if (source === 'bundled') {
      /**
       * 上传也走进度条：底层 SFTP 的字节进度由 onProgress 回传，这里转成
       * percent + bytes 发给弹窗，和下载那两行长得一样。两个包共用一条 SFTP
       * 连接、只能串行传，所以第二个包要等第一个收尾再开始（fileKey 分开，
       * 界面上仍是两行，不会互相覆盖）。
       */
      const uploadWithProgress = async (
        message: string,
        local: string,
        remote: string,
        fileKey: string
      ) => {
        if (opts.signal?.aborted) throw new InstallCanceled()
        emit('upload', message, 0, fileKey, { sent: 0, total: 0 })
        await upload(local, remote, `docker-install-${token}-${fileKey}`, (sent, total) => {
          emit('upload', message, uploadPercent(sent, total), fileKey, { sent, total })
        })
        emit('upload', `${message}已完成`, 100, fileKey)
      }
      await uploadWithProgress('上传安装包…', localTgz, remoteTgz, 'a')
      if (hasCompose) {
        await uploadWithProgress('上传 Docker Compose 插件…', localCompose, remoteCompose, 'b')
      }
    } else {
      const curl = (url: string, dest: string) =>
        `curl -fsSL --retry 2 --connect-timeout 15 -o ${sq(dest)} ${sq(url)}`
      const installVersion = onlineVersion || bundle.docker.version || '安装包'
      if (hasCompose) emit('download', 'Docker 与 Compose 插件并行下载…')
      // 安装包与插件各走一条 SSH 通道同时下载，谁先完成都行；全部收口后统一判失败
      const jobs: Promise<string>[] = [
        downloadWithProgress(`下载 Docker ${installVersion}…`, curl(urls!.tgz, remoteTgz), 'tgz')
      ]
      if (hasCompose) {
        jobs.push(
          downloadWithProgress('下载 Docker Compose 插件…', curl(urls!.compose, remoteCompose), 'compose')
        )
      }
      const failures = await settleDownloads(jobs)
      if (failures) throw new Error(failures)
    }

    // Compose 版本始终来自内置清单，仍按权威 sha256 校验
    if (hasCompose) {
      const expectCompose =
        source === 'bundled' ? sha256File(localCompose) : bundle.compose!.sha256.toLowerCase()
      const sums = await run(
        'verify',
        '校验 Compose 插件的 sha256…',
        `cd ${sq(remoteDir)} && sha256sum docker-compose 2>&1`
      )
      const got = new Map<string, string>()
      for (const line of sums.split('\n')) {
        const m = line.trim().match(/^([a-f0-9]{64})\s+(\S+)$/i)
        if (m) got.set(m[2], m[1].toLowerCase())
      }
      if (got.get('docker-compose') !== expectCompose) {
        throw new Error('Compose 插件 sha256 校验不一致，传输可能损坏，已中止安装')
      }
    }

    if (onlineVersion) {
      // 用户选了最新版：没有权威 sha256 可校，按约定只确认包能解开；
      // 不是有效 tgz（404 页面、HTML 错误页、半截包）在这里就报具体原因并回滚。
      emit('verify', `检查 Docker ${onlineVersion} 安装包是否完整…`)
      const t = await exec(`tar -tzf ${sq(remoteTgz)} >/dev/null 2>&1 && echo OK || echo BAD`)
      if (!t.stdout.includes('OK')) {
        throw new Error(
          `下载的 Docker ${onlineVersion} 安装包无法解压，可能下载不完整或该地址返回的不是安装包；换一个来源或改用已校验版本`
        )
      }
      emit('verify', `Docker ${onlineVersion} 没有官方校验文件，已跳过 sha256；改用可解压性检查`)
    } else {
      // 内置包 / 联网装内置同版本：和 manifest 里记的官方 sha256 比，来源不同不影响权威值
      const expectTgz =
        source === 'bundled' ? sha256File(localTgz) : bundle.docker.sha256.toLowerCase()
      const sums = await run(
        'verify',
        '校验 Docker 安装包的 sha256…',
        `cd ${sq(remoteDir)} && sha256sum docker.tgz 2>&1`
      )
      const got = new Map<string, string>()
      for (const line of sums.split('\n')) {
        const m = line.trim().match(/^([a-f0-9]{64})\s+(\S+)$/i)
        if (m) got.set(m[2], m[1].toLowerCase())
      }
      if (got.get('docker.tgz') !== expectTgz) {
        throw new Error(
          source === 'bundled'
            ? '安装包 sha256 校验不一致，传输可能损坏，已中止安装'
            : '下载内容与官方校验值不一致，已中止安装。可换一个下载源重试'
        )
      }
    }

    // 备份 daemon.json（存在才备，回滚时区分"还原"还是"删除"）
    const daemonRaw = await exec(`cat ${sq(DAEMON_JSON)} 2>/dev/null || true`)
    daemonOriginal = daemonRaw.stdout.trim()
    daemonExisted = !!daemonOriginal

    // 覆盖安装：先停旧引擎、取消自启，再把 /usr/local/bin 里的旧二进制挪到备份目录。
    // 顺序很重要 —— 传输都完成了才动人家的服务，上传失败不该让用户的 Docker 停着。
    if (probe.installed) {
      await run('replace', `停止现有 Docker ${probe.installedVersion || ''} 并取消开机自启…`, [
        ...serviceStop(px, probe.initSystem),
        'true'
      ].join('\n'))

      await run('replace', '备份 /usr/local/bin 里的旧二进制…', [
        `${px}mkdir -p ${sq(OLD_BIN_DIR)}`,
        ...DOCKER_BINS.map(
          (b) => `[ -f ${BIN_DIR}/${b} ] && ${px}cp -p ${BIN_DIR}/${b} ${sq(OLD_BIN_DIR)}/${b} || true`
        )
      ].join('\n'))
      oldBinsBackedUp = true

      if (probe.installedKind === 'rpm' || probe.installedKind === 'deb') {
        emit(
          'replace',
          `现有 Docker 由 ${probe.installedKind === 'rpm' ? 'rpm/yum' : 'deb/apt'} 安装：已停用其服务并取消自启，` +
            '安装包本身保留（下次用包管理器升级会把它装回来，建议之后手工卸载）'
        )
      }
    }

    await run('install', '解压 Docker 二进制到 /usr/local/bin…', [
      `${px}mkdir -p ${sq(BIN_DIR)} ${sq(PLUGIN_DIR)}`,
      `${px}tar -xzf ${sq(remoteTgz)} -C ${sq(remoteDir)}`,
      // 不用 `install -m 0755`：那是 coreutils 的组件，BusyBox（Alpine / 精简镜像）里没有这个 applet，
      // 一执行就 command not found，静态安装会在「解压完」这一步整段失败。
      // rm 先删再 cp：直接覆盖正在运行的二进制会 Text file busy，install 内部也是这么做的。
      ...DOCKER_BINS.map(
        (b) => `${px}rm -f ${sq(`${BIN_DIR}/${b}`)} && ${px}cp -f ${sq(`${remoteDir}/docker/${b}`)} ${sq(`${BIN_DIR}/${b}`)} && ${px}chmod 0755 ${sq(`${BIN_DIR}/${b}`)}`
      )
    ].join('\n'))
    installedBins = true

    if (hasCompose) {
      await run('install', '安装 Compose 插件…', [
        `${px}rm -f ${sq(`${PLUGIN_DIR}/docker-compose`)}`,
        `${px}cp -f ${sq(remoteCompose)} ${sq(`${PLUGIN_DIR}/docker-compose`)}`,
        `${px}chmod 0755 ${sq(`${PLUGIN_DIR}/docker-compose`)}`
      ].join('\n'))
    }

    // 存储驱动：实测 overlay2 是否可用，不可用才明确降 vfs
    emit('detect', '检测存储驱动…')
    const drv = await overlay2Usable(exec)
    emit(
      'detect',
      drv.ok ? '存储驱动：overlay2' : `存储驱动：vfs（overlay2 不可用：${drv.reason}）`
    )
    let cfg: Record<string, unknown> = {}
    if (daemonOriginal) {
      try {
        cfg = JSON.parse(daemonOriginal) as Record<string, unknown>
      } catch {
        throw new Error(`${DAEMON_JSON} 不是合法 JSON，请先手工修好再安装`)
      }
    }
    if (!drv.ok && !cfg['storage-driver']) cfg['storage-driver'] = 'vfs'
    // fd:// 是 systemd socket activation 专用的：非 systemd 直跑 dockerd 会直接起不来。
    // 这类配置只在 systemd 机器上会出现，但覆盖安装时旧配置会被原样带过来，必须掰掉。
    const norm = normalizeDaemonHosts(cfg, probe.initSystem)
    if (norm.hosts) {
      cfg.hosts = norm.hosts
      emit(
        'config',
        'daemon.json 里的 fd:// 依赖 systemd socket activation，已改成 unix:///var/run/docker.sock'
      )
    }
    const content = JSON.stringify(cfg, null, 2) + '\n'
    const b64 = Buffer.from(content, 'utf8').toString('base64')
    await run('config', drv.ok ? '写入 daemon.json…' : '写入 daemon.json（overlay2 不可用，使用 vfs）…', [
      `${px}mkdir -p /etc/docker`,
      'TMP=$(mktemp)',
      `printf '%s' ${sq(b64)} | base64 -d > "$TMP"`,
      'chmod 0644 "$TMP"',
      `${px}mv -f "$TMP" ${sq(DAEMON_JSON)}`
    ].join('\n'))

    const initLabel = INIT_LABEL[probe.initSystem]
    await run(
      'service',
      probe.initSystem === 'systemd'
        ? '写入 containerd / docker systemd 单元…'
        : probe.initSystem === 'none'
          ? '准备 dockerd 日志（当前系统没有 init）…'
          : `写入 /etc/init.d/docker（${initLabel}）…`,
      serviceDefine(px, probe.initSystem)
    )

    await run(
      'start',
      probe.initSystem === 'systemd'
        ? '启动 containerd 与 docker 服务…'
        : probe.initSystem === 'none'
          ? '后台启动 dockerd…'
          : `用 ${initLabel} 注册开机自启并启动 docker…`,
      serviceStart(px, probe.initSystem).join('\n')
    )
    serviceStarted = true

    // 自证：client + server 都响应才算成功，compose 插件能被 docker 识别
    const ver = await run('verify', '验证 docker 引擎…', `${px}docker version --format '{{.Client.Version}} / {{.Server.Version}}' 2>&1`)
    if (!ver.includes('/')) throw new Error(`docker version 输出异常：${ver.trim()}`)
    let composeText = ''
    if (hasCompose) {
      const compose = await run('verify', '验证 compose 插件…', `${px}docker compose version 2>&1`)
      if (!/Docker Compose/i.test(compose)) {
        throw new Error(`验证输出异常：docker=${ver.trim()} compose=${compose.trim()}`)
      }
      composeText = compose.trim().split('\n')[0]
    }

    // 覆盖成功后，旧二进制的备份没必要再留着（几十 MB，小盘机器上很碍事）
    if (oldBinsBackedUp) {
      await exec(`${px}rm -rf ${sq(OLD_BIN_DIR)}`).catch(() => {})
      emit('done', '已清理旧二进制备份（旧引擎无法再回切，如需恢复请重装原版本）')
    }

    emit(
      'done',
      `安装完成：Docker ${ver.trim()}${composeText ? `，${composeText}` : '（该架构无 Compose 包）'}，耗时 ${Math.round((Date.now() - t0) / 1000)}s`
    )
    return { ok: true, log: logs.join('\n') }
  } catch (err) {
    const canceled = isInstallCanceled(err)
    const reason = err instanceof Error ? err.message : String(err)
    // 先把 exec 换成不带 signal 的通道，回滚命令才不会再被掐断
    if (canceled) opts.onCanceled?.()
    // reason 来自 run()：`${message}失败：${detail}`，已经含「哪一步失败」，前面别再拼「失败：」，
    // 否则界面出现「失败：启动…服务…失败：Job for docker.service failed…」这种重复前缀。
    const rollback: string[] = [canceled ? '已取消' : reason]
    // 失败原因立刻 emit 一行，用户不用等回滚命令全部跑完才看到「到底哪一步挂了」。
    // 回滚本身继续往 rollback[] 里攒，最后 result.log 会带上完整前因后果。
    if (!canceled) emit('rollback', reason)
    emit('rollback', canceled ? '已取消，正在回滚已完成的改动…' : '安装失败，开始回滚…')

    // 取消不回滚已装好的系统文件：用户主动取消不应把半装状态留得更乱，
    // 但上传阶段的取消由 uploadLocal 抛 TransferCanceled，走同一条回滚路径更干净。
    try {
      // none 分支的 serviceRemove / serviceEnableOne 是空数组，别下发空命令
      const execIfAny = async (cmds: string[]) => {
        const joined = cmds.join('\n').trim()
        if (joined) await exec(joined)
      }
      if (serviceStarted) {
        await execIfAny(serviceStop(px, probe.initSystem))
        rollback.push(`已停止并取消自启（${INIT_LABEL[probe.initSystem]}）`)
      }
      if (installedBins) {
        const names = [...DOCKER_BINS.map((b) => `${BIN_DIR}/${b}`), `${PLUGIN_DIR}/docker-compose`]
        await exec(`${px}rm -f ${names.map(sq).join(' ')}`)
        await execIfAny(serviceRemove(px, probe.initSystem))
        rollback.push('已移除本次安装的二进制与服务定义')
      }
      // 覆盖安装失败：把旧二进制放回去，能拉起来就拉起来，别让用户的服务停在半路
      if (oldBinsBackedUp) {
        const restore = DOCKER_BINS.map(
          (b) => `[ -f ${sq(OLD_BIN_DIR)}/${b} ] && ${px}cp -p ${sq(OLD_BIN_DIR)}/${b} ${BIN_DIR}/${b} || true`
        )
        await exec([...restore, `${px}rm -rf ${sq(OLD_BIN_DIR)}`].join('\n'))
        rollback.push('已还原 /usr/local/bin 里的旧二进制')
        if (probe.installedEnabled) {
          await execIfAny(serviceEnableOne(px, probe.initSystem))
        }
        if (probe.installedActive) {
          await execIfAny(serviceStartOne(px, probe.initSystem))
          rollback.push('已尝试把原 Docker 服务重新拉起')
        }
      }
      if (daemonExisted) {
        const back = Buffer.from(daemonOriginal, 'utf8').toString('base64')
        await exec([
          'TMP=$(mktemp)',
          `printf '%s' ${sq(back)} | base64 -d > "$TMP"`,
          `${px}mv -f "$TMP" ${sq(DAEMON_JSON)}`
        ].join('\n'))
        rollback.push('已还原原 daemon.json')
      } else {
        await exec(`${px}rm -f ${sq(DAEMON_JSON)}`)
        rollback.push('已移除本次新建的 daemon.json')
      }
    } catch (rbErr) {
      rollback.push(`回滚也失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}，请到服务器上手工处理`)
    }
    return { ok: false, canceled, log: `${logs.join('\n')}\n${rollback.join('\n')}` }
  } finally {
    // 临时目录无论成功失败都清掉，不留 76MB 垃圾
    await exec(`rm -rf ${sq(remoteDir)}`).catch(() => {})
  }
}
