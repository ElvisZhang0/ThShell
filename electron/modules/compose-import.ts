/**
 * Docker Compose 项目导入。
 *
 * 对应「导出 Compose 项目」产出的 tar.gz：files/ + MANIFEST.json + restore.sh（+ images.tar）。
 * 这里做的事和 restore.sh 一样，只是不需要用户登服务器：
 *   上传归档 → 解包读清单 → 还原到目标目录 → docker load 镜像 → docker compose up -d → 查容器
 *
 * 几个刻意的选择：
 *   - 归档必须落到远端 /tmp 才能解（tar 要随机访问），所以先做空间预检，
 *     让「/tmp 太小」在传十个 GB 之前就报出来，而不是传到一半 ENOSPC。
 *   - 目标目录优先沿用 MANIFEST 里记录的原路径（bind 挂载的路径往往就是按那个写的），
 *     用户没指定、包里也没有时才退到 /opt/<项目名>。
 *   - 不写 external 网络/卷（导出侧已改成 name:），导入只管 up，缺的让 compose 自己建。
 *   - 失败不回滚已还原的文件：项目目录是用户自己的东西，删掉比留着危险。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ExecFn } from './metrics'
import { formatBytes, safeComposeProjectName, tmpAvailableBytes } from './compose-export'

/** 步骤条上的六格，顺序即执行顺序 */
export type ComposeImportStep = 'upload' | 'unpack' | 'files' | 'images' | 'start' | 'verify'

export interface ComposeImportOptions {
  /** 用户指定的目标目录；留空按包内记录决定 */
  targetDir?: string
  onStep?: (step: ComposeImportStep, message: string) => void
  /** 主进程注入：本地归档 → 远端路径（走 SFTP，失败抛 TransferCanceled 走取消分支） */
  upload: (localPath: string, remotePath: string) => Promise<void>
}

export interface ComposeImportResult {
  ok: boolean
  /** 最终用的项目名（决定容器名前缀） */
  project: string
  /** 项目文件落在哪 */
  dir: string
  /** 该项目的容器数（含已退出） */
  containers: number
  log: string
}

/** 顶层系统目录：只允许在它们下面建子目录，不能直接往里铺 compose 文件 */
const BLOCKED_DIRS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib32',
  '/lib64',
  '/media',
  '/mnt',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/tmp',
  '/usr',
  '/var'
])

function sq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 命令输出的最后几行：compose / docker load 的报错常常埋在一堆进度行后面 */
function tail(raw: string, lines = 6): string {
  const all = (raw || '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
  return all.slice(-lines).join('\n')
}

function statSize(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/** 归档里以 files/ 开头的条目名 → 目标目录里的文件名 */
function bundleFileName(entry: string): string {
  return path.posix.basename(entry)
}

function isComposeFile(name: string): boolean {
  return /\.ya?ml$/i.test(name)
}

/**
 * 目标目录规范化。
 * 只放行绝对路径（含 ~/ 展开）与白名单字符 —— 它会被拼进 mkdir / cp，
 * 带空格、分号、$ 的路径在这里就挡掉，比事后转义可靠。
 */
export async function resolveTargetDir(exec: ExecFn, raw: string, fallback: string): Promise<string> {
  let dir = (raw || '').trim() || fallback
  if (!dir) throw new Error('没有拿到可用的目标目录，请在弹窗里手工填一个')

  if (dir === '~' || dir.startsWith('~/')) {
    const home = (await exec('printf %s "$HOME"')).stdout.trim()
    if (!home) throw new Error('读不到服务器的 $HOME，请直接填绝对路径')
    dir = dir === '~' ? home : `${home}/${dir.slice(2)}`
  }
  if (!dir.startsWith('/')) {
    throw new Error(`目标目录必须是绝对路径（或以 ~/ 开头）：${dir}`)
  }
  dir = dir.replace(/\/+$/, '') || '/'
  if (dir.includes('..')) throw new Error(`目标目录不能包含 ..：${dir}`)
  if (!/^[A-Za-z0-9._/+-]+$/.test(dir)) {
    throw new Error(`目标目录只支持字母、数字与 . _ / + -：${dir}`)
  }
  if (BLOCKED_DIRS.has(dir)) {
    throw new Error(
      `${dir} 是系统目录，不能把项目文件直接铺在这里。请在下面建子目录，比如 ${dir === '/' ? '' : dir}/compose/<项目名>`
    )
  }
  return dir
}

/** 包内记录的原始路径：可能一个都没有（从容器反推出来的包），也可能是 Windows 路径 */
function manifestSourceDir(manifest: unknown): string {
  const files = (manifest as { files?: unknown })?.files
  if (!Array.isArray(files)) return ''
  for (const f of files) {
    const src = (f as { source?: unknown })?.source
    if (typeof src !== 'string' || !src.startsWith('/')) continue
    const dir = path.posix.dirname(src)
    if (dir && dir !== '/' && dir !== '.') return dir
  }
  return ''
}

function timestamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

/** docker load 的输出里数「Loaded image」；老版本会写 Loaded image ID */
function countLoaded(raw: string): number {
  const m = raw.match(/Loaded image(?: ID)?:/g)
  return m ? m.length : 0
}

/**
 * 远端用哪个 compose 命令。
 *
 * v2 是 docker 的插件（`docker compose`），v1 是独立可执行文件（`docker-compose`，
 * CentOS 7 上 pip 装的那批全是它）。两者 `-p / -f / up -d` 的语法一致，
 * 只认 v2 会把还在跑 v1 的机器整片挡在门外 —— 而启停那边（docker.ts）本来就是双兼容的。
 */
export async function detectComposeCli(exec: ExecFn): Promise<'docker compose' | 'docker-compose' | ''> {
  const probe = (
    await exec(
      'if docker compose version >/dev/null 2>&1; then echo v2; ' +
        'elif command -v docker-compose >/dev/null 2>&1; then echo v1; else echo none; fi'
    )
  ).stdout.trim()
  if (probe === 'v2') return 'docker compose'
  if (probe === 'v1') return 'docker-compose'
  return ''
}

export async function importComposeProject(
  exec: ExecFn,
  localPath: string,
  opts: ComposeImportOptions
): Promise<ComposeImportResult> {
  const log: string[] = []
  const say = (step: ComposeImportStep, message: string) => {
    log.push(message)
    opts.onStep?.(step, message)
  }

  const bundle = path.basename(localPath)
  const work = `/tmp/thshell-compose-import-${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const pkg = `${work}/bundle.tar.gz`
  const src = `${work}/src`

  let project = ''
  let target = ''
  let containers = 0

  try {
    const size = statSize(localPath)
    if (size === 0) {
      throw new Error('归档是空的或已经不存在了，请重新选文件')
    }
    // 上传一份 + 解开一份，两份同时存在；/tmp 常常是 tmpfs，传完才发现不够最难受
    const avail = await tmpAvailableBytes(exec)
    const need = size * 2.2
    if (avail > 0 && avail < need) {
      throw new Error(
        `/tmp 剩余 ${formatBytes(avail)}，导入需要约 ${formatBytes(need)}（上传的包 + 解开的文件各一份）。` +
          '请先清理 /tmp 再试'
      )
    }

    const mkWork = await exec(`mkdir -p ${sq(src)} 2>&1`)
    if (mkWork.code !== 0) {
      throw new Error(`在服务器上创建临时目录失败：${tail(mkWork.stdout) || `退出码 ${mkWork.code}`}`)
    }

    say('upload', `上传归档 ${bundle}（${formatBytes(size)}）`)
    await opts.upload(localPath, pkg)
    const uploaded = Number(
      (await exec(`wc -c < ${sq(pkg)} 2>/dev/null || echo 0`)).stdout.trim()
    )
    if (size > 0 && uploaded > 0 && uploaded < size) {
      throw new Error(`上传只完成 ${formatBytes(uploaded)} / ${formatBytes(size)}，归档不完整`)
    }

    say('unpack', '解压归档')
    /**
     * `--no-same-owner` 是 GNU tar 的选项：以 root 解包时不要把归档里的 uid/gid 套上去
     * （套上去之后文件属主就变成打包那台机器上的 uid 了）。BusyBox tar 不认这个长选项，
     * 会直接报 "unrecognized option" —— 那就在不支持时退回不带选项，属主问题交给 cp/chown 处理。
     */
    let untar = await exec(`tar --no-same-owner -xzf ${sq(pkg)} -C ${sq(src)} 2>&1`)
    if (untar.code !== 0) {
      untar = await exec(`tar -xzf ${sq(pkg)} -C ${sq(src)} 2>&1`)
    }
    if (untar.code !== 0) {
      throw new Error(`解包失败：${tail(untar.stdout) || `tar 退出码 ${untar.code}`}`)
    }
    // 解完就把包删掉：十几 GB 的镜像再留一份没有意义
    await exec(`rm -f ${sq(pkg)}`).catch(() => {})

    const rawManifest = (await exec(`cat ${sq(`${src}/MANIFEST.json`)} 2>/dev/null || true`)).stdout.trim()
    let manifest: unknown = null
    if (rawManifest.startsWith('{')) {
      try {
        manifest = JSON.parse(rawManifest)
      } catch {
        say('unpack', '包内清单读不出来，按目录内容继续')
      }
    }

    // 条目名以 MANIFEST 为准；没有清单（比如手工打包的）就扫 files/
    let entries: string[] = []
    const mfFiles = (manifest as { files?: unknown })?.files
    if (Array.isArray(mfFiles)) {
      entries = mfFiles
        .map((f) => (f as { name?: unknown })?.name)
        .filter((n): n is string => typeof n === 'string' && !!n)
    }
    if (!entries.length) {
      const ls = (await exec(`ls -1 ${sq(`${src}/files`)} 2>/dev/null || true`)).stdout
      entries = ls
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((n) => `files/${n}`)
    }
    const files = entries.filter((e) => e.startsWith('files/'))
    const composeFiles = files.filter((e) => isComposeFile(bundleFileName(e)))
    if (!composeFiles.length) {
      throw new Error(
        '这个归档里没有 compose 文件（*.yml / *.yaml）。' +
          '它可能是 docker save 出来的镜像包 —— 镜像请用「镜像」页签的「导入」按钮。'
      )
    }

    // compose 的 -f 顺序就是 merge 顺序，保持清单里的原始顺序
    say('unpack', `找到 ${composeFiles.length} 个 compose 文件${files.length > composeFiles.length ? '，另有 .env 等配置' : ''}`)

    const manifestName = (manifest as { project?: unknown })?.project
    project =
      typeof manifestName === 'string' && manifestName.trim()
        ? safeComposeProjectName(manifestName)
        : safeComposeProjectName(
            path.posix
              .basename(manifestSourceDir(manifest) || '')
              .replace(/[^A-Za-z0-9_.-]/g, '') || `compose-${timestamp()}`
          )

    target = await resolveTargetDir(exec, opts.targetDir || '', manifestSourceDir(manifest) || `/opt/${project}`)

    const exists = await exec(`test -d ${sq(target)} && echo YES || echo NO`)
    const existed = exists.stdout.trim() === 'YES'
    say('files', existed ? `还原项目文件到 ${target}（目录已存在，同名文件会被覆盖）` : `还原项目文件到 ${target}`)
    const mkTarget = await exec(`mkdir -p ${sq(target)} 2>&1`)
    if (mkTarget.code !== 0) {
      throw new Error(
        `创建目录 ${target} 失败（登录账号没有写权限？）：${tail(mkTarget.stdout) || `退出码 ${mkTarget.code}`}`
      )
    }
    // files/. 连隐藏文件（.env）一起拷；cp -f 覆盖同名文件，不动目录里的其它东西
    const copy = await exec(`cp -af ${sq(`${src}/files/.`)} ${sq(target)}/ 2>&1`)
    if (copy.code !== 0) {
      throw new Error(`复制项目文件到 ${target} 失败：${tail(copy.stdout) || `退出码 ${copy.code}`}`)
    }

    const localFiles = files.map((e) => bundleFileName(e))
    for (const f of localFiles) {
      const ok = await exec(`test -f ${sq(`${target}/${f}`)} && echo YES || echo NO`)
      if (ok.stdout.trim() !== 'YES') throw new Error(`还原后找不到 ${target}/${f}，复制没成功`)
    }

    // 没有镜像就要靠 compose 自己 pull，联网失败会很晚才暴露；提前把 compose 本身确认掉
    const dc = await detectComposeCli(exec)
    if (!dc) {
      throw new Error(
        '服务器上没有 docker compose（v2 插件和独立的 docker-compose 都没找到），无法启动 Compose 项目；' +
          '请先在 Docker 页安装引擎与 compose'
      )
    }

    const hasImages = (await exec(`test -f ${sq(`${src}/images.tar`)} && echo YES || echo NO`)).stdout.trim() === 'YES'
    if (hasImages) {
      const imgSize = Number((await exec(`wc -c < ${sq(`${src}/images.tar`)} 2>/dev/null || echo 0`)).stdout.trim())
      say('images', `导入镜像（${formatBytes(imgSize)}，大包可能要几分钟）`)
      const load = await exec(`docker load -i ${sq(`${src}/images.tar`)} 2>&1`)
      if (load.code !== 0) {
        throw new Error(`导入镜像失败：${tail(load.stdout) || `docker load 退出码 ${load.code}`}`)
      }
      const n = countLoaded(load.stdout)
      say('images', n ? `已导入 ${n} 个镜像` : '镜像已导入')
    } else {
      say('images', '包里没有镜像，启动时按 compose 文件拉取（需要目标机能联网或走镜像加速）')
    }

    const fargs = localFiles
      .filter((f) => isComposeFile(f))
      .map((f) => `-f ${sq(`${target}/${f}`)}`)
      .join(' ')
    const dup = (
      await exec(
        `docker ps -aq --filter ${sq(`label=com.docker.compose.project=${project}`)} 2>/dev/null | head -n 1`
      )
    ).stdout.trim()
    say(
      'start',
      dup
        ? `启动 Compose 项目 ${project}（目标机已有同名项目，会按包内配置重建同名容器，数据卷保留）`
        : `启动 Compose 项目 ${project}`
    )
    const up = await exec(`cd ${sq(target)} && ${dc} -p ${sq(project)} ${fargs} up -d 2>&1`)
    if (up.code !== 0) {
      throw new Error(`启动失败：${tail(up.stdout, 8) || `docker compose 退出码 ${up.code}`}`)
    }

    say('verify', '检查项目容器状态')
    const ps = await exec(
      `docker ps -a --filter ${sq(`label=com.docker.compose.project=${project}`)} --format '{{.Names}}\t{{.State}}\t{{.Status}}' 2>/dev/null || true`
    )
    const rows = ps.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    containers = rows.length
    const running = rows.filter((l) => /(^|\t)running(\t|$)/.test(l)).length
    if (!rows.length) {
      throw new Error('docker compose 已返回成功，但没有找到该项目的容器，请查看 compose 输出')
    }
    if (!running) {
      throw new Error(`项目容器都没有在运行：\n${tail(rows.join('\n'), 6)}`)
    }
    say('verify', `完成：${project} 共 ${containers} 个容器，${running} 个在运行`)

    return { ok: true, project, dir: target, containers, log: log.join('\n') }
  } finally {
    await exec(`rm -rf ${sq(work)}`).catch(() => {})
  }
}
