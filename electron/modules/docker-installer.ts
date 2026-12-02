import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type {
  ConfigResult,
  DockerInstallProbe
} from '../types'
import type { ExecFn } from './metrics'
import { privileged } from './syscfg'

/**
 * 内网离线一键安装 Docker + Compose。
 *
 * 和宝塔那类面板的区别：服务器不用装 agent、不用出外网。内置官方静态二进制
 * （Go 静态编译，不依赖系统动态库），走已有的 SFTP 上传，远端校验 sha256 后
 * 解压到 /usr/local/bin、写 systemd unit、起服务，最后用 docker version 自证。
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
/** 内置的 Docker 版本，用来和服务器上已有版本比新旧 */
const BUNDLED_DOCKER_VERSION = '27.5.1'
/** 覆盖安装前把 /usr/local/bin 里的旧二进制挪到这里，失败时能还原 */
const OLD_BIN_DIR = '/usr/local/bin/.thshell-prev'
/** 内置包解压安装后至少要留这么多空间（镜像/容器运行时用） */
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024

/** 归一后的架构 → 界面上给人看的写法 */
const ARCH_LABEL: Record<string, string> = {
  x64: 'x86_64',
  arm64: 'aarch64',
  armhf: 'armv7l（32 位 ARM）'
}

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
export function bundleArchDir(arch: 'x64' | 'arm64' | 'armhf'): string {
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
 * 只收这三种是查过 Docker 官方 static 目录的：x86_64 / aarch64 / armhf(32 位 ARM)。
 * ppc64le、s390x 的目录虽然还在，但里面已经没有可用版本；龙芯 loong64 从来没有过，
 * 这几种只能走发行版仓库，不能靠内置包。
 */
export function normalizeArch(machine: string): 'x64' | 'arm64' | 'armhf' | 'unknown' {
  const m = machine.trim().toLowerCase()
  if (m === 'x86_64' || m === 'amd64') return 'x64'
  if (m === 'aarch64' || m === 'arm64') return 'arm64'
  // 32 位 ARM 在不同系统上叫法不一样：armv7l / armv6l / armv8l（64 位芯片跑 32 位系统）
  if (m === 'armv7l' || m === 'armv7' || m === 'armv6l' || m === 'armhf' || m === 'armv8l') return 'armhf'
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
    // xfs 必须 ftype=1，否则 dockerd 会拒绝用 overlay2 启动
    const ftype = await exec('xfs_info /var/lib 2>/dev/null | grep -c "ftype=1"')
    if (!/[1-9]/.test(ftype.stdout)) return { ok: false, reason: 'xfs 卷 ftype=0（overlay2 要求 ftype=1）' }
  }
  return { ok: true, reason: '' }
}

/** 内置包清单：每个架构两个文件，带 sha256 与大小，防止下载半截被当成完整包 */
interface BundleManifest {
  version: string
  files: Record<string, { size: number; sha256: string }>
}

function loadManifest(): BundleManifest | null {
  try {
    const raw = fs.readFileSync(path.join(bundledBinDir(), 'manifest.json'), 'utf8')
    const m = JSON.parse(raw) as BundleManifest
    return m && typeof m.files === 'object' ? m : null
  } catch {
    return null
  }
}

/** 内置包是否齐全：文件在、大小对、sha256 对，三个都满足才算 ready */
function bundleStatus(arch: 'x64' | 'arm64' | 'armhf' | 'unknown'): { ready: boolean; arch: string } {
  if (arch === 'unknown') return { ready: false, arch: '' }
  const dir = bundleArchDir(arch)
  const manifest = loadManifest()
  const keys = [`${arch}/docker.tgz`, `${arch}/docker-compose`]
  let ok = !!manifest
  if (ok && manifest) {
    for (const key of keys) {
      const meta = manifest.files[key]
      const file = path.join(bundledBinDir(), key)
      if (!meta || !fs.existsSync(file) || fs.statSync(file).size !== meta.size) {
        ok = false
        break
      }
      if (sha256File(file) !== meta.sha256.toLowerCase()) {
        ok = false
        break
      }
    }
  }
  return { ready: ok, arch: dir }
}

/** 把一次探测所需信息拼成一条命令，用分隔符切段，避免多次 exec 往返 */
function probeCommand(): string {
  return [
    `echo '@@ARCH@@'; uname -m 2>/dev/null || true`,
    `echo '@@KERNEL@@'; uname -r 2>/dev/null || true`,
    `echo '@@OS@@'; . /etc/os-release 2>/dev/null && echo "$PRETTY_NAME" || cat /etc/redhat-release 2>/dev/null || true`,
    `echo '@@DISK@@'; df -PB1 /usr 2>/dev/null | tail -1 || df -PB1 / 2>/dev/null | tail -1 || true`,
    `echo '@@DOCKER@@'; command -v docker >/dev/null 2>&1 && docker --version 2>/dev/null || true`,
    // 旧引擎是怎么装的 + 当前状态，覆盖安装时决定怎么停、怎么回滚
    `echo '@@OLD@@'; ` +
      `P=$(command -v docker 2>/dev/null || true); ` +
      `if [ -n "$P" ]; then ` +
      `R=$(readlink -f "$P" 2>/dev/null || echo "$P"); ` +
      `if command -v rpm >/dev/null 2>&1 && rpm -qf "$R" >/dev/null 2>&1; then K=rpm; ` +
      `elif command -v dpkg >/dev/null 2>&1 && dpkg -S "$R" >/dev/null 2>&1; then K=deb; ` +
      `else K=static; fi; ` +
      `echo "$K|$(systemctl is-enabled docker 2>/dev/null || echo -)|$(systemctl is-active docker 2>/dev/null || echo -)"; ` +
      `else echo 'none|-|-'; fi`,
    `echo '@@IPTABLES@@'; command -v iptables >/dev/null 2>&1 && echo YES || echo NO`,
    `echo '@@SYSTEMD@@'; [ -d /run/systemd/system ] && echo YES || echo NO`
  ].join('\n')
}

function splitSection(raw: string, tag: string, next: string | null): string {
  const start = raw.indexOf(tag)
  if (start < 0) return ''
  const from = start + tag.length
  const end = next ? raw.indexOf(next, from) : -1
  return (end < 0 ? raw.slice(from) : raw.slice(from, end)).trim()
}

/** 取版本号前几段数字：'27.5.1, build 9f9e405' → [27,5,1] */
function versionParts(raw: string): number[] {
  const m = raw.trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?/)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : []
}

/** 前者是否比后者新；任一方认不出来就返回 false（不轻易判成降级） */
function versionNewer(a: string, b: string): boolean {
  const x = versionParts(a)
  const y = versionParts(b)
  if (x.length < 2 || y.length < 2) return false
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i]
  }
  return false
}

/** 只读预检：不下发任何写操作 */
export async function probeInstall(exec: ExecFn): Promise<DockerInstallProbe> {
  const raw = (await exec(probeCommand())).stdout
  const machine = splitSection(raw, '@@ARCH@@', '@@KERNEL@@')
  const arch = normalizeArch(machine)
  const kernel = splitSection(raw, '@@KERNEL@@', '@@OS@@')
  const os = splitSection(raw, '@@OS@@', '@@DISK@@')
  const diskLine = splitSection(raw, '@@DISK@@', '@@DOCKER@@')
  const dockerOut = splitSection(raw, '@@DOCKER@@', '@@OLD@@')
  const oldRaw = splitSection(raw, '@@OLD@@', '@@IPTABLES@@')
  const iptables = splitSection(raw, '@@IPTABLES@@', '@@SYSTEMD@@')
  const systemd = splitSection(raw, '@@SYSTEMD@@', null)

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
      `架构 ${machine || '未知'} 没有 Docker 官方静态包（内置包覆盖 x86_64 / aarch64 / armv7l）；` +
        'ppc64le、s390x、龙芯请改用发行版仓库（yum / apt）安装 docker-ce'
    )
  }
  if (!kernelOk) blockers.push(`内核 ${kernel || '未知'} 过低，Docker 最低要求 ${MIN_KERNEL_MAJOR}.${MIN_KERNEL_MINOR}`)
  if (!perm.ok) blockers.push(perm.why)
  if (!spaceOk) blockers.push(`剩余空间不足 ${(MIN_FREE_BYTES / 1024 ** 3).toFixed(0)}GB（当前约 ${(avail / 1024 ** 3).toFixed(1)}GB）`)
  if (!bundle.ready) blockers.push(`内置安装包缺失或不完整（${arch === 'unknown' ? '未知架构' : arch}），请检查应用安装是否完整`)
  if (systemd !== 'YES') blockers.push('未检测到 systemd，本安装流程需要 systemd 托管 docker 服务')
  if (iptables !== 'YES') warnings.push('未检测到 iptables，容器端口映射（-p）可能不可用；容器本身仍可运行')

  // 已装旧版不再当作阻断：改成让用户选"覆盖 / 不装"。但降级要单独提醒一次。
  const installedNewer = installed && versionNewer(installedVersion, BUNDLED_DOCKER_VERSION)
  if (installed) {
    warnings.push(
      installedNewer
        ? `现有 Docker ${installedVersion} 比内置的 ${BUNDLED_DOCKER_VERSION} 还新，覆盖等于降级，Docker 不支持降级，可能起不来`
        : `将覆盖现有 Docker ${installedVersion}（保留 /var/lib/docker 里的镜像、容器、卷）`
    )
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
    installedNewer,
    bundledVersion: BUNDLED_DOCKER_VERSION,
    bundleReady: bundle.ready,
    bundleArch: bundle.arch,
    blockers,
    warnings
  }
}

/** 上传回调：由 main.ts 注入，复用 SFTP 进度与取消注册表 */
export type InstallUpload = (
  localPath: string,
  remotePath: string,
  transferId: string
) => Promise<void>

/**
 * 生成 systemd unit。用 dockerd 的 fd:// 需要 docker.socket 配合，这里直接用
 * 默认 unix socket，少一个单元文件、少一处启动顺序坑；containerd 显式指定地址，
 * 避免老系统 cgroup v1 下自发现失败。
 */
function dockerUnit(px: string, unitDir: string, name: string, body: string): string {
  return [
    `TMP=$(mktemp)`,
    `cat > "$TMP" <<'__THSHELL_UNIT__'`,
    body.trim(),
    '__THSHELL_UNIT__',
    `chmod 0644 "$TMP"`,
    `${px}mv -f "$TMP" ${sq(`${unitDir}/${name}`)}`
  ].join('\n')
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

export interface InstallOptions {
  /**
   * 服务器上已有 Docker 时，必须显式传 true 才继续。
   * 覆盖做的事：停旧服务并取消自启 → 备份 /usr/local/bin 里的旧二进制 →
   * 换成内置版本（/etc/systemd/system 的 unit 优先级高于发行版自带的 /usr/lib）→ 起服务自证。
   * 数据目录 /var/lib/docker 一律不动。失败回滚会把旧二进制放回去并尽量拉旧服务。
   */
  allowReplace?: boolean
}

/**
 * 执行安装。onStep 回执每一步，UI 实时显示；失败时走回滚（尽最大努力恢复原状）。
 */
export async function installDocker(
  exec: ExecFn,
  upload: InstallUpload,
  onStep?: (step: string, message: string) => void,
  opts: InstallOptions = {}
): Promise<ConfigResult> {
  const logs: string[] = []
  const emit = (step: string, message: string) => {
    logs.push(`[${step}] ${message}`)
    onStep?.(step, message)
  }
  const run = async (name: string, message: string, cmd: string): Promise<string> => {
    emit(name, message)
    const r = await exec(cmd)
    if (r.code !== 0) {
      const detail = (r.stderr || r.stdout).trim().slice(0, 500)
      throw new Error(`${message}失败${detail ? `：${detail}` : ''}`)
    }
    return r.stdout
  }

  // 再预检一次：UI 那次只是展示，真正安装前必须确认现在还能装（防止这期间有人装了）
  const probe = await probeInstall(exec)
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
  const arch = probe.arch as 'x64' | 'arm64' | 'armhf'
  const dir = bundleArchDir(arch)
  const localTgz = path.join(dir, 'docker.tgz')
  const localCompose = path.join(dir, 'docker-compose')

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

    // 两个包各占一条底部传输进度（uploadLocal 内部会登记/收口）
    emit('upload', '上传 Docker 静态包…')
    await upload(localTgz, remoteTgz, `docker-install-${token}-a`)
    emit('upload', '上传 Docker Compose 插件…')
    await upload(localCompose, remoteCompose, `docker-install-${token}-b`)

    // 远端校验：两个 sha256 必须和本地一致
    const expectTgz = sha256File(localTgz)
    const expectCompose = sha256File(localCompose)
    const sums = await run(
      'verify',
      '校验两个安装包的 sha256…',
      `cd ${sq(remoteDir)} && sha256sum docker.tgz docker-compose 2>&1`
    )
    const got = new Map<string, string>()
    for (const line of sums.split('\n')) {
      const m = line.trim().match(/^([a-f0-9]{64})\s+(\S+)$/i)
      if (m) got.set(m[2], m[1].toLowerCase())
    }
    if (got.get('docker.tgz') !== expectTgz || got.get('docker-compose') !== expectCompose) {
      throw new Error('安装包 sha256 校验不一致，传输可能损坏，已中止安装')
    }

    // 备份 daemon.json（存在才备，回滚时区分"还原"还是"删除"）
    const daemonRaw = await exec(`cat ${sq(DAEMON_JSON)} 2>/dev/null || true`)
    daemonOriginal = daemonRaw.stdout.trim()
    daemonExisted = !!daemonOriginal

    // 覆盖安装：先停旧引擎、取消自启，再把 /usr/local/bin 里的旧二进制挪到备份目录。
    // 顺序很重要 —— 传输都完成了才动人家的服务，上传失败不该让用户的 Docker 停着。
    if (probe.installed) {
      await run('replace', `停止现有 Docker ${probe.installedVersion || ''} 并取消开机自启…`, [
        `${px}systemctl stop docker.socket docker.service containerd.service 2>/dev/null || true`,
        `${px}systemctl disable docker.socket docker.service containerd.service 2>/dev/null || true`,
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
      ...DOCKER_BINS.map((b) => `${px}install -m 0755 ${sq(`${remoteDir}/docker/${b}`)} ${sq(`${BIN_DIR}/${b}`)}`)
    ].join('\n'))
    installedBins = true

    await run('install', '安装 Compose 插件…', [
      `${px}install -m 0755 ${sq(remoteCompose)} ${sq(`${PLUGIN_DIR}/docker-compose`)}`
    ].join('\n'))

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
    const content = JSON.stringify(cfg, null, 2) + '\n'
    const b64 = Buffer.from(content, 'utf8').toString('base64')
    await run('config', drv.ok ? '写入 daemon.json…' : '写入 daemon.json（overlay2 不可用，使用 vfs）…', [
      `${px}mkdir -p /etc/docker`,
      'TMP=$(mktemp)',
      `printf '%s' ${sq(b64)} | base64 -d > "$TMP"`,
      'chmod 0644 "$TMP"',
      `${px}mv -f "$TMP" ${sq(DAEMON_JSON)}`
    ].join('\n'))

    await run('service', '写入 containerd / docker systemd 单元…', [
      dockerUnit(px, UNIT_DIR, 'containerd.service', CONTAINERD_UNIT),
      dockerUnit(px, UNIT_DIR, 'docker.service', DOCKER_UNIT),
      `${px}systemctl daemon-reload`
    ].join('\n'))

    await run('start', '启动 containerd 与 docker 服务…', [
      `${px}systemctl enable containerd.service docker.service 2>&1 || true`,
      `${px}systemctl start containerd.service`,
      `${px}systemctl start docker.service`
    ].join('\n'))
    serviceStarted = true

    // 自证：client + server 都响应才算成功，compose 插件能被 docker 识别
    const ver = await run('verify', '验证 docker 引擎…', `${px}docker version --format '{{.Client.Version}} / {{.Server.Version}}' 2>&1`)
    const compose = await run('verify', '验证 compose 插件…', `${px}docker compose version 2>&1`)
    if (!ver.includes('/') || !/Docker Compose/i.test(compose)) {
      throw new Error(`验证输出异常：docker=${ver.trim()} compose=${compose.trim()}`)
    }

    // 覆盖成功后，旧二进制的备份没必要再留着（几十 MB，小盘机器上很碍事）
    if (oldBinsBackedUp) {
      await exec(`${px}rm -rf ${sq(OLD_BIN_DIR)}`).catch(() => {})
      emit('done', '已清理旧二进制备份（旧引擎无法再回切，如需恢复请重装原版本）')
    }

    emit('done', `安装完成：Docker ${ver.trim()}，${compose.trim().split('\n')[0]}，耗时 ${Math.round((Date.now() - t0) / 1000)}s`)
    return { ok: true, log: logs.join('\n') }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const rollback: string[] = [`失败：${reason}`]
    emit('rollback', '安装失败，开始回滚…')

    // 取消不回滚已装好的系统文件：用户主动取消不应把半装状态留得更乱，
    // 但上传阶段的取消由 uploadLocal 抛 TransferCanceled，走同一条回滚路径更干净。
    try {
      if (serviceStarted) {
        await exec(`${px}systemctl stop docker.service containerd.service 2>/dev/null || true`)
        await exec(`${px}systemctl disable docker.service containerd.service 2>/dev/null || true`)
        rollback.push('已停止并禁用 docker / containerd 服务')
      }
      if (installedBins) {
        const names = [...DOCKER_BINS.map((b) => `${BIN_DIR}/${b}`), `${PLUGIN_DIR}/docker-compose`]
        await exec(`${px}rm -f ${names.map(sq).join(' ')}`)
        await exec(`${px}rm -f ${sq(`${UNIT_DIR}/docker.service`)} ${sq(`${UNIT_DIR}/containerd.service`)}`)
        await exec(`${px}systemctl daemon-reload 2>/dev/null || true`)
        rollback.push('已移除本次安装的二进制与 systemd 单元')
      }
      // 覆盖安装失败：把旧二进制放回去，能拉起来就拉起来，别让用户的服务停在半路
      if (oldBinsBackedUp) {
        const restore = DOCKER_BINS.map(
          (b) => `[ -f ${sq(OLD_BIN_DIR)}/${b} ] && ${px}cp -p ${sq(OLD_BIN_DIR)}/${b} ${BIN_DIR}/${b} || true`
        )
        await exec(
          [...restore, `${px}rm -rf ${sq(OLD_BIN_DIR)}`, `${px}systemctl daemon-reload 2>/dev/null || true`].join('\n')
        )
        rollback.push('已还原 /usr/local/bin 里的旧二进制')
        if (probe.installedEnabled) {
          await exec(`${px}systemctl enable docker.service 2>/dev/null || true`)
        }
        if (probe.installedActive) {
          await exec(`${px}systemctl start docker.service 2>/dev/null || true`)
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
    return { ok: false, log: `${logs.join('\n')}\n${rollback.join('\n')}` }
  } finally {
    // 临时目录无论成功失败都清掉，不留 76MB 垃圾
    await exec(`rm -rf ${sq(remoteDir)}`).catch(() => {})
  }
}
