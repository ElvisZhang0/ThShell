/**
 * Docker Compose 项目导出。
 *
 * 为什么不是「把 yml 拷走」这么简单：
 *   一份能落到另一台机器上直接起来的项目，至少要有 compose 文件、同目录的 .env、
 *   以及项目当前用到的镜像。前两者几十 KB，后者动辄十几 GB —— 两者做法完全不同，
 *   所以导出分成「项目定义」和「连同镜像」两档，由用户选。
 *
 * 为什么不落远程 /tmp 大文件：镜像导出早就改成 stdout 直连本地（见 image-stream.ts），
 * 这里也一样 —— 只有勾了「带镜像」才会在 /tmp 落一份 images.tar（docker save 必须
 * 有个落点），打包成 tar.gz 的字节直接走 stdout 到本地，所以临时占用只有镜像那一份，
 * 结束后无条件 rm -rf。
 */
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ExecFn } from './metrics'

export interface ComposeExportTarget {
  name: string
  /** docker compose ls 给的 ConfigFiles，可能是逗号分隔的多个文件 */
  configFiles: string
  status?: string
}

export interface ComposeBundleOptions {
  includeImages: boolean
  /** 打包阶段回调：界面用它把底部进度条的文字从「收集文件」换到「保存镜像」 */
  onStep?: (step: 'collect' | 'files' | 'save' | 'pack', message: string) => void
}

export interface ComposeBundlePlan {
  /** 远程临时目录（打包完成后必须 cleanup） */
  dir: string
  /** 边压边传的兜底命令（/tmp 放不下整包时用），交给 exportImageStream */
  streamCommand: string
  /** 无条件清理：临时目录 + 可能落下的 tar.gz */
  cleanup: string
  /** 归档里 files/ 下的文件名，恢复脚本按这个顺序 -f */
  files: string[]
  /** 服务器上不存在的原始配置文件（docker context 从别的机器部署时会这样） */
  missingFiles: string[]
  /** 没有可用配置文件，compose 是从运行中的容器反推的 */
  generated: boolean
  images: string[]
  /** 镜像原始大小之和：/tmp 预检与「保存镜像」文案用它 */
  estimatedBytes: number
}

/*
 * 归档体积不猜，先打包再传。
 *
 * 曾经按 0.35 估 gzip 后的包（依据是 landrevive 项目 412 MB → 133 MB），
 * 实测一群镜像之后发现根本没有统一系数：
 *   hello-world   26 KB → 7 KB   （0.47）
 *   mariadb:11    99 MB → 98 MB  （0.99，数据页压不动）
 *   mongo:7      287 MB → 286 MB （1.00）
 * 而 gzip 与传输是重叠进行的，压缩后的字节数只有传完那一刻才知道。
 *
 * 现在改成两步：先在服务器 `tar -czf` 落一份完整包、`wc -c` 拿到真实字节，
 * 再按这个分母下载 —— 进度条是真实百分比，剩余时间也是准的。
 * 代价是 /tmp 期间多占一份包；放不下时 packComposeBundle 返回 null，
 * 调用方退回边压边传（无百分比），而不是让导出直接失败。
 */

export interface ComposePackResult {
  /** 远端 tar.gz 的绝对路径（下载完由 plan.cleanup 一起删） */
  archive: string
  /** 归档的真实字节数，直接当下载进度的分母 */
  bytes: number
}

export interface ComposeProjectInfo {
  images: string[]
  totalBytes: number
  missingFiles: string[]
  /** 配置文件一个都读不到，导出时会从容器反推 */
  willGenerate: boolean
}

/** POSIX 单引号转义 */
function sq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 镜像 / 路径白名单：compose 项目里的 ref 与文件路径都落在这个范围内 */
function safeRef(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/.test(value)) {
    throw new Error(`非法的 Docker 标识：${value}`)
  }
  return value
}

/**
 * compose 项目名会进 docker 命令的 label 过滤和恢复脚本，只接受 compose 自己的命名规则。
 * 带分号、空格、$ 的一律拒绝，比事后转义可靠。
 */
export function safeComposeProjectName(name: string): string {
  const v = (name || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v)) {
    throw new Error(`非法的 Compose 项目名：${name}`)
  }
  return v
}

/**
 * ConfigFiles 是逗号分隔的路径，但**不一定是服务器上的绝对路径**：
 * 从 Windows 用 docker context 部署的项目，这里存的是 `D:\proj\docker-compose.yml`。
 * 所以全部保留，交给 inspectComposeFiles 判断存在性（非 / 开头的一律算缺失），
 * 一个都不剩才报「读取不到」。换行 / NUL 必须丢掉 —— 它们能把一条 cp 变成两条命令。
 */
export function parseComposeConfigFiles(raw: string): string[] {
  return (raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => !!s && !/[\n\r\0]/.test(s))
}

/** 项目当前用到的镜像：按 label 找容器（含已停止），去重排序 */
export function composeImagesCommand(name: string): string {
  return `docker ps -a --filter ${sq(`label=com.docker.compose.project=${name}`)} --format '{{.Image}}' 2>/dev/null | sort -u`
}

export function composeImageSizesCommand(refs: string[]): string {
  if (!refs.length) return 'true'
  return `docker image inspect --format '{{.Size}}' ${refs
    .map((r) => sq(safeRef(r)))
    .join(' ')} 2>/dev/null || true`
}

/** 解析 `docker image inspect --format '{{.Size}}'` 的多行输出（字节） */
export function parseImageSizes(raw: string): number {
  let sum = 0
  for (const line of raw.split('\n')) {
    const n = Number(line.trim())
    if (Number.isFinite(n) && n > 0) sum += n
  }
  return sum
}

export async function collectComposeImages(exec: ExecFn, name: string): Promise<string[]> {
  const project = safeComposeProjectName(name)
  const { stdout } = await exec(composeImagesCommand(project))
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of stdout.split('\n')) {
    const ref = line.trim()
    if (!ref || ref.includes('<none>') || seen.has(ref)) continue
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/.test(ref)) continue
    seen.add(ref)
    out.push(ref)
  }
  return out
}

/** 项目镜像总大小；逐个查，某个镜像被删了不影响其它镜像的统计 */
export async function composeImagesTotalBytes(exec: ExecFn, refs: string[]): Promise<number> {
  let sum = 0
  for (const ref of refs) {
    try {
      const { stdout } = await exec(composeImageSizesCommand([ref]))
      sum += parseImageSizes(stdout)
    } catch {
      /* 拿不到就当 0，只影响进度分母，不挡导出 */
    }
  }
  return sum
}

/** 远程文本写入：内容走 base64，避免引号 / 中文 / 换行被 shell 吃掉 */
async function writeRemoteText(
  exec: ExecFn,
  remote: string,
  content: string,
  mode = '0644'
): Promise<void> {
  const b64 = Buffer.from(content, 'utf8').toString('base64')
  await exec(
    [
      'TMP=$(mktemp)',
      `printf '%s' ${sq(b64)} | base64 -d > "$TMP"`,
      `chmod ${mode} "$TMP"`,
      `mv -f "$TMP" ${sq(remote)}`
    ].join('\n')
  )
}

/** 逐个探测配置文件在服务器上是否存在（docker context 从别的机器部署时，路径是客户机的） */
export async function inspectComposeFiles(
  exec: ExecFn,
  sources: string[]
): Promise<{ existing: string[]; missing: string[] }> {
  const existing: string[] = []
  const missing: string[] = []
  for (const f of sources) {
    // 非 / 开头的（Windows 路径、相对路径）一律算缺失：在服务器上 test -f 也没意义
    if (!f.startsWith('/')) {
      missing.push(f)
      continue
    }
    const r = await exec(`test -f ${sq(f)} && echo YES || echo NO`)
    if (r.stdout.trim() === 'YES') existing.push(f)
    else missing.push(f)
  }
  return { existing, missing }
}

export function composeContainersInspectCommand(name: string): string {
  return `docker inspect $(docker ps -aq --filter ${sq(
    `label=com.docker.compose.project=${name}`
  )}) 2>/dev/null || echo '[]'`
}

/** 导出前探测：镜像体积 + 哪些配置文件根本不在服务器上 */
export async function composeProjectInfo(
  exec: ExecFn,
  name: string,
  configFiles: string
): Promise<ComposeProjectInfo> {
  const sources = parseComposeConfigFiles(configFiles)
  const { existing, missing } = await inspectComposeFiles(exec, sources)
  const images = await collectComposeImages(exec, name)
  const totalBytes = await composeImagesTotalBytes(exec, images)
  return {
    images,
    totalBytes,
    missingFiles: missing,
    willGenerate: existing.length === 0
  }
}

/* ---------------- 从运行中的容器反推 compose ---------------- */

interface InspectLike {
  Name?: string
  Config?: {
    Image?: string
    Cmd?: string[] | null
    Entrypoint?: string[] | null
    Env?: string[] | null
    WorkingDir?: string
    User?: string
    Labels?: Record<string, string>
  }
  HostConfig?: {
    RestartPolicy?: { Name?: string }
    PortBindings?: Record<string, { HostIp?: string; HostPort?: string }[]>
    Privileged?: boolean
    CapAdd?: string[]
  }
  Mounts?: { Type?: string; Name?: string; Source?: string; Destination?: string; RW?: boolean }[]
  NetworkSettings?: { Networks?: Record<string, unknown> }
}

/** compose 会对整份文件做 $ 变量替换，反推出来的原值必须把 $ 转义成 $$ */
function escDollar(s: string): string {
  return s.replace(/\$/g, () => '$$')
}

/** JSON 字符串就是合法的 YAML 双引号标量，省掉一堆转义判断 */
function yq(value: string): string {
  return JSON.stringify(escDollar(String(value)))
}

function flow(values: string[]): string {
  return `[${values.map((v) => yq(v)).join(', ')}]`
}

function portSpecs(item: InspectLike): string[] {
  const out: string[] = []
  const bindings = item.HostConfig?.PortBindings || {}
  for (const [key, list] of Object.entries(bindings)) {
    const [port, proto = 'tcp'] = key.split('/')
    for (const b of list || []) {
      const hostIp = b.HostIp && b.HostIp !== '0.0.0.0' && b.HostIp !== '::' ? `${b.HostIp}:` : ''
      const host = b.HostPort ? `${hostIp}${b.HostPort}:` : ''
      out.push(`${host}${port}${proto === 'tcp' ? '' : `/${proto}`}`)
    }
  }
  return out
}

/**
 * 镜像自带的 ENV（PATH、LANG、GPG_KEY 这类）不必写进 compose ——
 * 写了等于把基础镜像的元数据固化进项目，换基础镜像时反而变成覆盖。
 * 拿不到（本地镜像被删）就不过滤，宁可多写也不丢用户自己的变量。
 */
export async function imageEnvMap(
  exec: ExecFn,
  refs: string[]
): Promise<Map<string, Set<string>>> {
  const map = new Map<string, Set<string>>()
  for (const ref of refs) {
    try {
      const r = await exec(
        `docker image inspect --format '{{json .Config.Env}}' ${sq(safeRef(ref))} 2>/dev/null || true`
      )
      const raw = r.stdout.trim().split('\n')[0]
      if (!raw || !raw.startsWith('[')) continue
      const arr = JSON.parse(raw) as unknown
      if (Array.isArray(arr)) map.set(ref, new Set(arr.filter((e) => typeof e === 'string')))
    } catch {
      /* 解析失败就当没有，不影响导出 */
    }
  }
  return map
}

/** 把 `docker inspect` 的结果反推成一份 compose 文件。
 *
 * 只搬能可靠还原的字段（镜像、端口、挂载、环境变量、网络、重启策略），
 * depends_on / healthcheck / build 这些在运行态里查不到，宁可不写也不猜错。
 * 服务名优先取 compose 自己打的 label，容器被改过名也能对上。
 */
export function buildComposeFromInspect(
  list: unknown,
  project: string,
  imageEnv?: Map<string, Set<string>>
): string {
  if (!Array.isArray(list) || !list.length) return ''
  const blocks: string[] = []
  const networks = new Set<string>()
  const volumes = new Set<string>()
  const prefix = new RegExp(`^${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[-_]`)

  for (const item of list as InspectLike[]) {
    if (!item || typeof item !== 'object') continue
    const cfg = item.Config || {}
    const labels = cfg.Labels || {}
    const cname = (item.Name || '').replace(/^\//, '')
    const service =
      labels['com.docker.compose.service'] ||
      cname.replace(prefix, '').replace(/[-_]\d+$/, '') ||
      cname
    if (!service) continue

    const lines: string[] = []
    if (cfg.Image) lines.push(`    image: ${yq(cfg.Image)}`)
    if (cname) lines.push(`    container_name: ${yq(cname)}`)
    const restart = item.HostConfig?.RestartPolicy?.Name
    if (restart) lines.push(`    restart: ${yq(restart)}`)
    if (cfg.Entrypoint?.length) lines.push(`    entrypoint: ${flow(cfg.Entrypoint)}`)
    if (cfg.Cmd?.length) lines.push(`    command: ${flow(cfg.Cmd)}`)
    if (cfg.WorkingDir) lines.push(`    working_dir: ${yq(cfg.WorkingDir)}`)
    if (cfg.User) lines.push(`    user: ${yq(cfg.User)}`)
    if (item.HostConfig?.Privileged) lines.push('    privileged: true')
    if (item.HostConfig?.CapAdd?.length) lines.push(`    cap_add: ${flow(item.HostConfig.CapAdd)}`)

    const ports = portSpecs(item)
    if (ports.length) {
      lines.push('    ports:')
      for (const p of ports) lines.push(`      - ${yq(p)}`)
    }

    const baseEnv = imageEnv?.get(cfg.Image || '')
    const env = (cfg.Env || []).filter(
      (e) => typeof e === 'string' && e && !baseEnv?.has(e)
    )
    if (env.length) {
      lines.push('    environment:')
      for (const e of env) lines.push(`      - ${yq(e)}`)
    }

    const vols: string[] = []
    for (const m of item.Mounts || []) {
      if (!m?.Destination) continue
      const ro = m.RW === false ? ':ro' : ''
      if (m.Type === 'volume' && m.Name) {
        volumes.add(m.Name)
        vols.push(`${m.Name}:${m.Destination}${ro}`)
      } else if (m.Type === 'bind' && m.Source) {
        vols.push(`${m.Source}:${m.Destination}${ro}`)
      } else if (m.Type === 'volume') {
        // 匿名卷：原样写目标路径，compose 会新建一个空的，至少路径对得上
        vols.push(`${m.Destination}${ro}`)
      }
    }
    if (vols.length) {
      lines.push('    volumes:')
      for (const v of vols) lines.push(`      - ${yq(v)}`)
    }

    const nets = Object.keys(item.NetworkSettings?.Networks || {})
    if (nets.length) {
      for (const n of nets) networks.add(n)
      lines.push('    networks:')
      for (const n of nets) lines.push(`      - ${yq(n)}`)
    }

    blocks.push(`  ${yq(service)}:\n${lines.join('\n')}`)
  }

  if (!blocks.length) return ''
  const head = [
    '# 由 ThShell 从运行中的容器反推生成',
    `# 项目：${project}`,
    '# 原始 compose 文件不在服务器上（通常是从别的机器用 docker context 部署的），',
    '# 这里只还原了镜像、端口、挂载、环境变量、网络与重启策略；',
    '# depends_on / healthcheck / build 等在运行态里查不到，请人工复核后再用。',
    ''
  ]
  const tail: string[] = []
  /*
   * 网络和命名卷都不写 external，改用 name: 锁定原名，交给 compose 按需创建。
   *
   * 原来一律标 external，结果是从 A 机导出的包在 B 机上 `docker compose up` 直接失败：
   *   network "xxx" declared as external, but could not be found
   * external 的语义是「必须已经存在，我不负责建」，可这个网络恰恰是源机器上 compose
   * 自己建的（<项目>_default），目标机上当然没有。写 name 之后 compose 会在缺的时候
   * 建一个同名网络/卷；已经存在就直接复用，等于两条路都能走通。
   * 代价：命名卷里的数据本来就不在包里（只导镜像），恢复出来是空卷。
   */
  if (networks.size) {
    tail.push('networks:')
    for (const n of [...networks].sort()) {
      tail.push(`  ${yq(n)}:`)
      tail.push(`    name: ${yq(n)}`)
    }
  }
  if (volumes.size) {
    tail.push('volumes:')
    for (const v of [...volumes].sort()) {
      tail.push(`  ${yq(v)}:`)
      tail.push(`    name: ${yq(v)}`)
    }
  }
  return `${head.join('\n')}services:\n${blocks.join('\n')}${tail.length ? '\n' + tail.join('\n') : ''}\n`
}

/** /tmp 剩余空间（字节）；解析失败返回 -1，预检不因为 df 失败而挡路 */export async function tmpAvailableBytes(exec: ExecFn): Promise<number> {
  try {
    const { stdout } = await exec('df -Pk /tmp 2>/dev/null || true')
    const line = stdout.split('\n').find((l) => l.trim() && !/^Filesystem/i.test(l.trim()))
    if (!line) return -1
    const cols = line.trim().split(/\s+/)
    const avail = Number(cols[3])
    return Number.isFinite(avail) && avail >= 0 ? avail * 1024 : -1
  } catch {
    return -1
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`
}

/** 恢复脚本：先 load 镜像（有的话），再按导出的文件顺序起项目，保持原项目名 */
export function buildRestoreScript(name: string, files: string[], withImages: boolean): string {
  const fargs = files.map((f) => `-f ${sq(f)}`).join(' ')
  const lines = [
    '#!/bin/sh',
    `# 由 ThShell 导出：Compose 项目 ${name}`,
    '# 用法：把整个目录拷到目标机器，执行 sh restore.sh',
    'set -e',
    'cd "$(dirname "$0")"'
  ]
  if (withImages) {
    lines.push(
      'if [ -f images.tar ]; then',
      '  echo "==> 导入镜像（docker load）"',
      '  docker load -i images.tar',
      'fi'
    )
  }
  lines.push(
    `echo "==> 启动 Compose 项目 ${name}"`,
    `docker compose -p ${sq(name)} ${fargs} up -d`,
    'echo "==> 完成"'
  )
  return lines.join('\n') + '\n'
}

/**
 * 在远程拼出可下载的归档目录，返回打包命令。
 *
 * 目录结构（tar 里以 ./ 开头）：
 *   files/            原样的 compose 文件 + .env
 *   MANIFEST.json     项目名、来源主机、原始路径、镜像清单
 *   restore.sh        目标机上一条命令恢复
 *   images.tar        仅在勾选「带镜像」时存在
 *
 * 任何一步失败都会把临时目录删掉再抛，不留半个包在 /tmp。
 */
export async function prepareComposeBundle(
  exec: ExecFn,
  target: ComposeExportTarget,
  opts: ComposeBundleOptions
): Promise<ComposeBundlePlan> {
  const name = safeComposeProjectName(target.name)
  const sources = parseComposeConfigFiles(target.configFiles)
  if (!sources.length) {
    throw new Error('这个项目没有可读取的 compose 文件路径（ConfigFiles 为空），无法导出')
  }

  const dir = `/tmp/thshell-compose-${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const fileDir = `${dir}/files`

  try {
    opts.onStep?.('collect', '读取项目信息')
    const host = (await exec('hostname 2>/dev/null || true')).stdout.trim()

    opts.onStep?.('files', '收集 compose 文件')
    await exec(`mkdir -p ${sq(fileDir)}`)

    const { existing, missing } = await inspectComposeFiles(exec, sources)
    const used = new Set<string>()
    const copied: string[] = []
    /** 归档内文件对应的原始路径；反推出来的那份没有原始文件，记 null */
    const fileSources: (string | null)[] = []
    let generated = false

    if (!existing.length) {
      /**
       * 一个配置文件都不在服务器上：多台机器的项目是用 docker context 从别的机器部署的，
       * compose ls 里的 ConfigFiles 其实是客户端路径。这时按运行中的容器反推一份，
       * 镜像/端口/卷/环境变量都还能搬走，比导出一个空包有用。
       */
      opts.onStep?.('files', '从运行容器反推 compose 文件')
      const raw = (await exec(composeContainersInspectCommand(name))).stdout
      let list: unknown = []
      try {
        list = JSON.parse(raw)
      } catch {
        list = []
      }
      const imgs = new Set<string>()
      for (const c of list as InspectLike[]) {
        const img = c?.Config?.Image
        if (img) imgs.add(img)
      }
      const envMap = await imageEnvMap(exec, [...imgs])
      const yaml = buildComposeFromInspect(list, name, envMap)
      if (!yaml) {
        throw new Error(
          '配置文件不在服务器上（项目可能是从别的机器部署的），且项目下没有容器可供反推，无法导出'
        )
      }
      const fname = 'docker-compose.generated.yml'
      await writeRemoteText(exec, `${fileDir}/${fname}`, yaml)
      used.add(fname)
      copied.push(fname)
      fileSources.push(null)
      generated = true
    } else {
      // 同名文件（不同目录下都叫 docker-compose.yml）加序号前缀，否则后一个会盖掉前一个
      for (const src of existing) {
        const base = path.posix.basename(src)
        let renamed = base
        for (let i = 2; used.has(renamed); i++) renamed = `${i}-${base}`
        used.add(renamed)
        await exec(`cp -a ${sq(src)} ${sq(`${fileDir}/${renamed}`)}`)
        copied.push(renamed)
        fileSources.push(src)
      }

      // .env 在 compose 里是隐式加载的（同目录），不带上，目标机起不来同样一份环境
      if (!used.has('.env')) {
        const envPath = `${path.posix.dirname(existing[0])}/.env`
        const probe = await exec(
          `if [ -f ${sq(envPath)} ]; then cp -a ${sq(envPath)} ${sq(`${fileDir}/.env`)} && echo YES; else echo NO; fi`
        )
        if (probe.stdout.trim() === 'YES') used.add('.env')
      }
    }

    let images: string[] = []
    let estimatedBytes = 0
    if (opts.includeImages) {
      opts.onStep?.('save', '统计项目镜像')
      images = await collectComposeImages(exec, name)
      estimatedBytes = await composeImagesTotalBytes(exec, images)
      if (images.length) {
        // docker save 的落点在 /tmp，空间不够会写半个 tar，提前挡掉
        const avail = await tmpAvailableBytes(exec)
        if (avail > 0 && avail < estimatedBytes * 1.02) {
          throw new Error(
            `/tmp 剩余 ${formatBytes(avail)}，保存这些镜像需要约 ${formatBytes(estimatedBytes)}` +
              '（打包时还要再占一份，合计约两倍）；请先清理临时空间，或只导出项目定义'
          )
        }
        opts.onStep?.('save', `保存 ${images.length} 个镜像（${formatBytes(estimatedBytes)}）`)
        await exec(
          `docker save -o ${sq(`${dir}/images.tar`)} ${images.map((r) => sq(safeRef(r))).join(' ')}`
        )
      }
    }

    const manifest = {
      generator: 'ThShell',
      project: name,
      status: target.status || '',
      exportedAt: new Date().toISOString(),
      host,
      // 归档内文件名 → 导出时的原始路径，恢复时对不上可以照着改
      files: copied.map((f, i) => ({ name: `files/${f}`, source: fileSources[i] })),
      /** compose ls 报的路径在服务器上不存在（项目从别的机器部署） */
      missingFiles: missing,
      generatedFromContainers: generated,
      images,
      includesImages: !!(opts.includeImages && images.length)
    }
    await writeRemoteText(exec, `${dir}/MANIFEST.json`, JSON.stringify(manifest, null, 2))
    await writeRemoteText(
      exec,
      `${dir}/restore.sh`,
      buildRestoreScript(name, copied.map((f) => `files/${f}`), !!manifest.includesImages),
      '0755'
    )

    opts.onStep?.('pack', '打包归档')
    return {
      dir,
      streamCommand: `tar -czf - -C ${sq(dir)} .`,
      // 落盘版与流式版的临时文件一起清：两者只会存在其一，但多清一个不会疼
      cleanup: `rm -rf ${sq(dir)} ${sq(`${dir}.tar.gz`)}`,
      files: copied,
      missingFiles: missing,
      generated,
      images,
      estimatedBytes
    }
  } catch (err) {
    await exec(`rm -rf ${sq(dir)}`).catch(() => {})
    throw err
  }
}

/**
 * 把准备好的目录打成一份 tar.gz 落在 /tmp，返回路径与**精确**字节数。
 *
 * 落盘是拿到真实体积的唯一办法：gzip 压完才知道一共多少字节，
 * 而进度条要有真分母就得先知道总量。返回 null 表示 /tmp 放不下，
 * 调用方退回 `tar -czf -` 边压边传（总量未知，但至少能导出来）。
 *
 * @param imagesBytes 目录里 images.tar 的原始大小。预判空间用「最坏不压缩」
 *                    （数据库镜像实测 0.99~1.00），宁可多算也别写到一半炸。
 */
export async function packComposeBundle(
  exec: ExecFn,
  dir: string,
  imagesBytes = 0
): Promise<ComposePackResult | null> {
  const archive = `${dir}.tar.gz`
  const need = Math.max(0, imagesBytes) + 1024 * 1024
  const avail = await tmpAvailableBytes(exec)
  if (avail > 0 && avail < need) return null

  const pack = await exec(`tar -czf ${sq(archive)} -C ${sq(dir)} . 2>&1`)
  if (pack.code !== 0) {
    await exec(`rm -f ${sq(archive)}`).catch(() => {})
    // 空间写满时 tar 也是非 0：这种情况流式反而能成，交回调用方降级，不当作错误
    if (/no space left/i.test(pack.stdout)) return null
    const detail = pack.stdout.trim().split('\n').filter(Boolean).pop() || `退出码 ${pack.code}`
    throw new Error(`打包 Compose 归档失败：${detail}`)
  }

  const wc = await exec(`wc -c < ${sq(archive)}`)
  const bytes = Number((wc.stdout || '').trim())
  if (!Number.isFinite(bytes) || bytes <= 0) {
    await exec(`rm -f ${sq(archive)}`).catch(() => {})
    return null
  }
  return { archive, bytes }
}
