import type {
  ComposeAction,
  DockerComposeProject,
  DockerContainer,
  DockerContainerDetail,
  DockerDfRow,
  DockerImage,
  DockerNetwork,
  DockerOverview,
  DockerProbe,
  DockerStats,
  DockerVolume
} from '../types'
import type { ExecFn } from './metrics'

/**
 * Docker 管理（容器页）。
 *
 * 设计取舍：
 * 1. 全部走 `docker ... --format '{{json .}}'`，一行一个 JSON —— 比解析表格稳定得多，
 *    表格的列宽会随内容变，IMAGE/COMMAND 里还可能带空格。
 * 2. 不做 docker API（/var/run/docker.sock）直连：那需要另开一条 socket 通道，
 *    而 SSH 已经在手边，exec 一条命令的成本可以忽略。远程开了 TLS 或 socket 权限特殊时也不用管。
 * 3. 所有用户输入（容器 id / 镜像名 / 卷名）必须过 `sh()` 单引号转义，避免命令注入。
 */

/** POSIX 单引号转义：' -> '\'' ，这是 sh 里唯一可靠的写法 */
function sh(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 容器/镜像标识白名单：id、名称、repo:tag、sha256:… 都落在这个范围内 */
function safeRef(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/.test(value)) {
    throw new Error(`非法的 Docker 标识：${value}`)
  }
  return value
}

function jsonLines<T>(raw: string): T[] {
  const out: T[] = []
  for (const line of raw.split('\n')) {
    const text = line.trim()
    if (!text.startsWith('{')) continue
    try {
      out.push(JSON.parse(text) as T)
    } catch {
      /* 被截断的行（大输出时 ssh 分片）直接丢，下一次轮询会补上 */
    }
  }
  return out
}

/**
 * 探测：一次 exec 拿 docker 是否可用 + 版本 + compose。
 * 不可用时把 stderr 原样带回，界面据此区分「没装」和「没权限」——
 * 这两种在运维现场是完全不同的处理方式。
 */
export async function probeDocker(exec: ExecFn): Promise<DockerProbe> {
  const script = [
    'export LC_ALL=C',
    'echo @@BIN@@; (command -v docker 2>/dev/null || echo NONE)',
    'echo @@VER@@; (docker --version 2>&1 || echo NONE)',
    'echo @@COMPOSE@@; (docker compose version --short 2>/dev/null || docker-compose version --short 2>/dev/null || echo NONE)',
    "echo @@INFO@@; (docker info --format '{{json .}}' 2>&1 || echo FAILED)"
  ].join('; ')

  const result = await exec(script)
  const segments = result.stdout.split('@@')
  const pick = (tag: string): string => {
    const idx = segments.indexOf(tag)
    return idx >= 0 ? (segments[idx + 1] ?? '').trim() : ''
  }

  const bin = pick('BIN')
  const version = pick('VER').replace(/^NONE$/, '')
  if (!bin || bin === 'NONE') {
    return { available: false, version: '', compose: '', serverVersion: '', error: '' }
  }

  const infoRaw = pick('INFO')
  let serverVersion = ''
  let error = ''
  if (infoRaw && infoRaw !== 'FAILED' && infoRaw.startsWith('{')) {
    try {
      serverVersion = String(JSON.parse(infoRaw).ServerVersion ?? '')
    } catch {
      /* 解析不了就当没拿到，下面的 error 分支会兜 */
    }
  } else {
    // 典型两种：permission denied（不在 docker 组）、Cannot connect（daemon 没起）
    error = infoRaw.replace(/^FAILED$/, '').split('\n').slice(0, 3).join(' ').trim()
  }

  return {
    available: true,
    version,
    compose: pick('COMPOSE').replace(/^NONE$/, ''),
    serverVersion,
    error
  }
}

/** 概览：docker info 全量 + docker system df（镜像/容器/卷/构建缓存的占用与可回收量） */
export async function dockerOverview(exec: ExecFn): Promise<DockerOverview> {
  const script = [
    'export LC_ALL=C',
    "echo @@INFO@@; docker info --format '{{json .}}' 2>&1",
    "echo @@DF@@; docker system df --format '{{json .}}' 2>&1"
  ].join('; ')

  const { stdout } = await exec(script)
  const segments = stdout.split('@@')
  const pick = (tag: string): string => {
    const idx = segments.indexOf(tag)
    return idx >= 0 ? (segments[idx + 1] ?? '').trim() : ''
  }

  const infoRaw = pick('INFO')
  let info: Record<string, unknown> = {}
  if (infoRaw.startsWith('{')) {
    try {
      info = JSON.parse(infoRaw) as Record<string, unknown>
    } catch {
      info = {}
    }
  }

  const str = (key: string): string => String(info[key] ?? '')
  const int = (key: string): number => {
    const n = Number(info[key])
    return Number.isFinite(n) ? n : 0
  }

  const df = jsonLines<Record<string, string>>(pick('DF')).map<DockerDfRow>((row) => ({
    type: row.Type ?? '',
    total: Number(row.TotalCount ?? 0) || 0,
    active: Number(row.Active ?? 0) || 0,
    size: row.Size ?? '',
    reclaimable: row.Reclaimable ?? ''
  }))

  return {
    info: {
      name: str('Name'),
      serverVersion: str('ServerVersion'),
      operatingSystem: str('OperatingSystem'),
      kernelVersion: str('KernelVersion'),
      architecture: str('Architecture'),
      driver: str('Driver'),
      rootDir: str('DockerRootDir'),
      cpus: int('NCPU'),
      memoryTotal: int('MemTotal'),
      containers: int('Containers'),
      running: int('ContainersRunning'),
      paused: int('ContainersPaused'),
      stopped: int('ContainersStopped'),
      images: int('Images'),
      // Swarm 在 info JSON 里是字符串（inactive / active / locked），不是对象
      swarm: str('Swarm') === 'active',
      warnings: Array.isArray(info['Warnings']) ? (info['Warnings'] as string[]).join('; ') : ''
    },
    df
  }
}

/** `docker ps --format json` 的一行 → 容器对象（项目内服务列表也复用它） */
function toContainer(row: Record<string, string>): DockerContainer {
  return {
    id: row.ID ?? '',
    name: row.Names ?? '',
    image: row.Image ?? '',
    command: row.Command ?? '',
    state: (row.State ?? '').toLowerCase(),
    status: row.Status ?? '',
    ports: row.Ports ?? '',
    created: row.CreatedAt ?? '',
    runningFor: row.RunningFor ?? '',
    networks: row.Networks ?? '',
    mounts: row.Mounts ?? '',
    labels: row.Labels ?? ''
  }
}

/** 容器列表（含已停止的）。字段名来自 `docker ps --format json` 的 Go 模板输出 */
export async function dockerContainers(exec: ExecFn): Promise<DockerContainer[]> {
  const { stdout, stderr, code } = await exec(
    `export LC_ALL=C; docker ps -a --format '{{json .}}' 2>&1`
  )
  if (code !== 0 && !stdout.includes('{')) throw new Error(stderr || stdout || '容器列表获取失败')
  return jsonLines<Record<string, string>>(stdout).map(toContainer)
}

export type ContainerAction = 'start' | 'stop' | 'restart' | 'pause' | 'unpause' | 'kill' | 'remove'

export async function dockerContainerAction(
  exec: ExecFn,
  id: string,
  action: ContainerAction,
  force = false
): Promise<string> {
  const ref = sh(safeRef(id))
  const cmd =
    action === 'remove'
      ? `docker rm ${force ? '-f ' : ''}${ref}`
      : `docker ${action} ${ref}`
  const { stdout, stderr, code } = await exec(`${cmd} 2>&1`)
  if (code !== 0) throw new Error((stderr || stdout).trim() || `docker ${action} 失败`)
  return (stdout || stderr).trim()
}

/**
 * 日志：--timestamps 让「什么时候炸的」能直接看出来；tail 由界面给（默认 300 行）。
 *
 * since 给了就只取该时刻之后的日志（实时跟随用增量拉，避免整屏重排把用户
 * 正在看的位置拽走）。since 必须是 docker 认的 RFC3339 时间戳，白名单过滤防注入。
 */
export async function dockerContainerLogs(
  exec: ExecFn,
  id: string,
  tail = 300,
  since = ''
): Promise<string> {
  const n = Math.min(Math.max(Math.trunc(tail) || 300, 1), 5000)
  const ref = sh(safeRef(id))
  const pick = /^[\dT:.Z+-]+$/.test(since) ? `--since ${sh(since)}` : `--tail ${n}`
  const { stdout } = await exec(`docker logs ${pick} --timestamps ${ref} 2>&1`)
  // 2>&1 已经把报错合并进 stdout；增量模式下空输出就是「这一轮没有新日志」
  return stdout || (since ? '' : '（没有输出）')
}

/**
 * docker logs -f 长连接命令（配合 SshManager.execFollow 用）。
 *
 * ref 传容器【名】而不是 ID：容器被 recreate（compose up --force-recreate 等）后 ID 会变，
 * 按名字重连自动命中新容器 —— 这正是「重启后日志跟丢」场景的解法。
 * tail=0 用于断线重连：历史已经在屏幕上，只要接续新输出。
 */
export function dockerLogsFollowCommand(ref: string, tail = 300): string {
  const n = Math.min(Math.max(Math.trunc(tail) || 0, 0), 5000)
  return `docker logs -f --timestamps --tail ${n} ${sh(safeRef(ref))} 2>&1`
}

/** 详情：inspect 原文（JSON）+ 一次 stats 快照（CPU/内存/网络/磁盘） */
export async function dockerContainerDetail(
  exec: ExecFn,
  id: string
): Promise<DockerContainerDetail> {
  const ref = sh(safeRef(id))
  const { stdout } = await exec(
    `export LC_ALL=C; echo @@INSPECT@@; docker inspect ${ref} 2>&1; echo @@STATS@@; docker stats --no-stream --format '{{json .}}' ${ref} 2>/dev/null || true`
  )
  const segments = stdout.split('@@')
  const pick = (tag: string): string => {
    const idx = segments.indexOf(tag)
    return idx >= 0 ? (segments[idx + 1] ?? '').trim() : ''
  }

  let inspect: unknown = null
  const inspectRaw = pick('INSPECT')
  if (inspectRaw.startsWith('[')) {
    try {
      const arr = JSON.parse(inspectRaw) as unknown[]
      inspect = arr[0] ?? null
    } catch {
      inspect = null
    }
  }

  const statsRows = jsonLines<Record<string, string>>(pick('STATS'))
  const row = statsRows[0]
  const stats: DockerStats | null = row
    ? {
        cpu: row['CPUPerc'] ?? '',
        mem: row['MemUsage'] ?? '',
        memPerc: row['MemPerc'] ?? '',
        netIO: row['NetIO'] ?? '',
        blockIO: row['BlockIO'] ?? '',
        pids: row['PIDs'] ?? ''
      }
    : null

  return { inspect, stats, raw: inspectRaw }
}

export async function dockerImages(exec: ExecFn): Promise<DockerImage[]> {
  const { stdout } = await exec(`export LC_ALL=C; docker images --format '{{json .}}' 2>&1`)
  return jsonLines<Record<string, string>>(stdout).map((row) => ({
    id: row.ID ?? '',
    repository: row.Repository ?? '',
    tag: row.Tag ?? '',
    created: row.CreatedSince ?? row.CreatedAt ?? '',
    size: row.Size ?? '',
    digest: row.Digest ?? ''
  }))
}

export async function dockerRemoveImage(exec: ExecFn, ref: string, force = false): Promise<string> {
  const { stdout, stderr, code } = await exec(
    `docker rmi ${force ? '-f ' : ''}${sh(safeRef(ref))} 2>&1`
  )
  if (code !== 0) throw new Error((stderr || stdout).trim() || '删除镜像失败')
  return stdout.trim()
}

export async function dockerPullImage(exec: ExecFn, ref: string): Promise<string> {
  // 拉取可能几十秒，exec 会一直挂着直到 pull 结束（ssh 默认没超时）
  const { stdout, stderr, code } = await exec(`docker pull ${sh(safeRef(ref))} 2>&1`)
  if (code !== 0) throw new Error((stderr || stdout).trim() || '拉取镜像失败')
  const lines = stdout.trim().split('\n')
  return lines.slice(-3).join('\n')
}

/* ---------------- 镜像仓库源 ---------------- */

/**
 * registry 地址白名单：域名/IP[:端口]，允许被误贴进来的 http(s):// 与结尾斜杠。
 * 不放路径、查询串、空格 —— 这些都不该出现在 registry host 里，也是注入面。
 */
export function safeRegistryHost(host: string): string {
  const h = host.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{1,253}$/.test(h)) {
    throw new Error(`非法的仓库地址：${host}`)
  }
  return h
}

/** 仓库地址 + 镜像名；镜像名已经带了该前缀就不重复拼，避免 harbor.com/harbor.com/x */
export function withRegistryHost(host: string, image: string): string {
  const h = safeRegistryHost(host)
  const clean = safeRef(image.trim())
  const prefix = `${h}/`
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`
}

/**
 * docker login 不把密码拼进命令行（ps / shell history 都能看到），
 * 用 --password-stdin，密码由主进程写进 exec 通道的 stdin。
 */
export function dockerLoginCommand(host: string, username?: string): string {
  const h = safeRegistryHost(host)
  return `docker login ${sh(h)}${username ? ` -u ${sh(username)}` : ''} --password-stdin`
}

export function dockerTagCommand(source: string, target: string): string {
  return `docker tag ${sh(safeRef(source))} ${sh(safeRef(target))}`
}

export function dockerPushCommand(ref: string): string {
  return `docker push ${sh(safeRef(ref))} 2>&1`
}

export function dockerLogoutCommand(host: string): string {
  return `docker logout ${sh(safeRegistryHost(host))} 2>&1`
}

/**
 * 镜像导入/导出：走 `docker save` / `docker load` 的 tar 包，而不是
 * `docker export` / `docker import`（后者只导容器文件系统，会丢层和标签）。
 *
 * 不再落远程临时文件：save 的 stdout 直接当二进制流写本地，load 直接从 stdin 读。
 * 这样小 /tmp 分区也能导大镜像，且没有失败后残留 tar 要清。
 * 镜像名仍过 safeRef + sh 双保险，渲染层拿不到命令拼装入口。
 */
export function dockerImageSaveStreamCommand(ref: string): string {
  // 绝对不能加 `2>&1`：stderr 一旦并进 stdout，tar 字节流就被警告文本污染了
  return `docker save ${sh(safeRef(ref))}`
}

/** `docker load` 不带 -i 时默认从 stdin 读 tar，比 `-i -` 兼容性更好 */
export function dockerImageLoadStreamCommand(): string {
  return 'docker load'
}

/**
 * 导出前的预估总字节数，只用来让进度条有分母。
 * `docker image inspect` 给的是镜像层大小，tar 实际会略大；拿不到就返回 0，
 * 界面按"未知总量"显示速度和已传字节，不阻塞传输本身。
 */
export async function dockerImageSize(exec: ExecFn, ref: string): Promise<number> {
  try {
    const { stdout, code } = await exec(
      `docker image inspect -f '{{.Size}}' ${sh(safeRef(ref))} 2>/dev/null`
    )
    if (code !== 0) return 0
    const n = Number(stdout.trim().split(/\s+/)[0])
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

export async function dockerNetworks(exec: ExecFn): Promise<DockerNetwork[]> {
  const { stdout } = await exec(`export LC_ALL=C; docker network ls --format '{{json .}}' 2>&1`)
  return jsonLines<Record<string, string>>(stdout).map((row) => ({
    id: row.ID ?? '',
    name: row.Name ?? '',
    driver: row.Driver ?? '',
    scope: row.Scope ?? '',
    internal: String(row.Internal ?? '') === 'true'
  }))
}

export async function dockerVolumes(exec: ExecFn): Promise<DockerVolume[]> {
  const { stdout } = await exec(`export LC_ALL=C; docker volume ls --format '{{json .}}' 2>&1`)
  return jsonLines<Record<string, string>>(stdout).map((row) => ({
    name: row.Name ?? '',
    driver: row.Driver ?? '',
    scope: row.Scope ?? ''
  }))
}

export async function dockerRemoveNetwork(exec: ExecFn, id: string): Promise<string> {
  const { stdout, stderr, code } = await exec(`docker network rm ${sh(safeRef(id))} 2>&1`)
  if (code !== 0) throw new Error((stderr || stdout).trim() || '删除网络失败')
  return stdout.trim()
}

export async function dockerRemoveVolume(exec: ExecFn, name: string): Promise<string> {
  const { stdout, stderr, code } = await exec(`docker volume rm ${sh(safeRef(name))} 2>&1`)
  if (code !== 0) throw new Error((stderr || stdout).trim() || '删除卷失败')
  return stdout.trim()
}

/** compose 项目：docker compose ls 的 JSON 是数组，老版本没有 ls，失败就返回空 */
export async function dockerCompose(exec: ExecFn): Promise<DockerComposeProject[]> {
  const { stdout } = await exec(
    `export LC_ALL=C; docker compose ls --format json 2>/dev/null || docker-compose ls 2>/dev/null || echo '[]'`
  )
  const text = stdout.trim()
  if (!text.startsWith('[')) return []
  try {
    const arr = JSON.parse(text) as Record<string, string>[]
    return arr.map((row) => ({
      name: row.Name ?? '',
      status: row.Status ?? '',
      configFiles: row.ConfigFiles ?? ''
    }))
  } catch {
    return []
  }
}

export type PruneTarget = 'container' | 'image' | 'volume' | 'builder' | 'all'

/**
 * 清理命令一览。
 *
 * image 走 -a（docker image prune -a）：连「有 tag 但没有任何容器在用」的镜像一起删。
 * 只删悬空镜像（不带 -a）时，`docker system df` 里 Images 那行的「可回收」几乎不动 ——
 * 因为那列是按 -a 的口径算的，用户点了清理发现数字没变会以为没生效。
 * all 同样带 -a，跟「清理未用镜像」口径一致；但**不含未使用的卷**（要另加 --volumes），
 * 卷里有数据，不能让「一键清理」顺手删掉，界面上也一直单列成红色按钮。
 */
const PRUNE_CMD: Record<PruneTarget, string> = {
  container: 'docker container prune -f',
  image: 'docker image prune -a -f',
  volume: 'docker volume prune -f',
  builder: 'docker builder prune -f',
  all: 'docker system prune -a -f'
}

/** 清理：容器/镜像/未使用卷/构建缓存；all 走 docker system prune */
export async function dockerPrune(exec: ExecFn, target: PruneTarget): Promise<string> {
  const cmd = PRUNE_CMD[target]
  if (!cmd) throw new Error(`不支持的清理类型：${String(target)}`)
  const { stdout, stderr, code } = await exec(`${cmd} 2>&1`)
  if (code !== 0) throw new Error((stderr || stdout).trim() || '清理失败')
  const lines = (stdout || stderr).trim().split('\n').filter(Boolean)
  return lines.slice(-4).join('\n')
}

/* ============================ Compose 项目操作 ============================ */

const COMPOSE_VERB: Record<ComposeAction, string> = {
  up: '启动',
  down: '停止并移除',
  restart: '重启',
  stop: '停止',
  start: '启动',
  pull: '拉取镜像'
}

/**
 * 项目名直接拼进命令行，必须先过白名单。
 * Docker 自己的项目名规则就是 [a-z0-9][a-z0-9_.-]*，这里放宽到大写也允许
 * （compose ls 里确实会出现大写，尤其是 -p 手动指定的）。
 */
function composeName(value: string): string {
  const name = (value || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw new Error(`非法的 Compose 项目名：${value}`)
  }
  return name
}

/**
 * 配置文件列表 → `-f a -f b`。
 *
 * 只接受绝对路径：相对路径会随工作目录变化，而这里的工作目录不是 compose 文件所在目录；
 * 换行必须拒掉，否则一个参数能变成两条命令。
 */
function composeFileArgs(files: string[]): string {
  const out: string[] = []
  for (const raw of files) {
    const p = (raw || '').trim()
    if (!p) continue
    if (!p.startsWith('/') || /[\r\n]/.test(p)) {
      throw new Error(`非法的 Compose 配置文件路径：${raw}`)
    }
    out.push(`-f ${sh(p)}`)
  }
  return out.join(' ')
}

/**
 * 对一个 compose 项目执行操作。
 *
 * - `down` 只传 `-p`，不带 `-f`：配置文件可能已经从这台机器上删了（项目是别的机器部署过来的），
 *   但容器和网络还是要能收掉。其余动作必须有 -f，否则 compose 找不到项目定义。
 * - 兼容 v1：插件版是 `docker compose`，独立安装的旧版是 `docker-compose`，前缀在远端判一次。
 */
export async function dockerComposeAction(
  exec: ExecFn,
  req: { name: string; configFiles: string[]; action: ComposeAction }
): Promise<string> {
  const name = composeName(req.name)
  const verb = COMPOSE_VERB[req.action]
  if (!verb) throw new Error(`不支持的 Compose 操作：${String(req.action)}`)

  const lines = [
    'export LC_ALL=C',
    'if docker compose version >/dev/null 2>&1; then DC="docker compose"; else DC="docker-compose"; fi'
  ]

  if (req.action === 'down') {
    lines.push(`$DC -p ${sh(name)} down 2>&1; echo "rc=$?"`)
  } else {
    const files = composeFileArgs(req.configFiles || [])
    if (!files) throw new Error('这个项目没有可用的 compose 配置文件，无法执行该操作')
    const sub = req.action === 'up' ? 'up -d' : req.action
    lines.push(`$DC -p ${sh(name)} ${files} ${sub} 2>&1; echo "rc=$?"`)
  }

  const { stdout } = await exec(lines.join('\n'))
  const rc = /rc=(\d+)/.exec(stdout)?.[1]
  const body = stdout.replace(/rc=\d+/, '').trim()
  if (rc !== '0') {
    const hint = /permission denied|Cannot connect to the Docker daemon/i.test(body)
      ? '\n当前账号没有操作 Docker 的权限（不在 docker 组，或需要 sudo）。'
      : ''
    throw new Error(
      `${verb} compose 项目 ${name} 失败${hint}\n${body.split('\n').slice(-6).join('\n')}`
    )
  }
  // compose 成功时输出也很长（up 会列每个容器），界面上只需要能看懂的结果
  return body || `${verb} ${name} 完成`
}

/** 项目下的服务（容器）列表。用 label 过滤而不是 `compose ps`：老版本不支持 --format json */
export async function dockerComposeServices(
  exec: ExecFn,
  project: string
): Promise<DockerContainer[]> {
  const name = composeName(project)
  const { stdout, stderr, code } = await exec(
    `export LC_ALL=C; docker ps -a --filter ${sh(
      `label=com.docker.compose.project=${name}`
    )} --format '{{json .}}' 2>&1`
  )
  if (code !== 0 && !stdout.includes('{')) throw new Error(stderr || stdout || '项目容器获取失败')
  return jsonLines<Record<string, string>>(stdout).map(toContainer)
}
