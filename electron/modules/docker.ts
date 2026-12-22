import type {
  ComposeAction,
  ComposeRestartEntry,
  ComposeRestartOrigin,
  DockerComposeProject,
  DockerContainer,
  DockerContainerDetail,
  DockerDfRow,
  DockerImage,
  DockerNetwork,
  DockerOverview,
  DockerProbe,
  DockerStats,
  DockerVolume,
  RestartApplyResult
} from '../types'
import type { ExecFn } from './metrics'
import { readComposeServiceState, writeComposeRestart } from './compose-restart'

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

const SIZE_UNIT: Record<string, number> = {
  B: 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  PB: 1e15
}
function sizeToBytes(text: string): number {
  const m = /([\d.]+)\s*([KMGTP]?B)/i.exec(text)
  if (!m) return 0
  return Number(m[1]) * (SIZE_UNIT[m[2].toUpperCase()] ?? 1)
}
function bytesToSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)}GB`
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)}MB`
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(0)}KB`
  return `${Math.round(bytes)}B`
}

/**
 * 镜像行的「可回收」按 prune 口径重算，不用 docker system df 的值。
 *
 * df 的 Images.Reclaimable 是理论值：按 SIZE 算，跟共享层无关 —— 实测本机 11 个镜像
 * 全有容器引用、Shared Size 全是 0B，它却报 6.881GB (100%)；而 image prune -a
 * 只删 CONTAINERS=0 的镜像，一个都删不掉，界面于是出现「统计有可回收、清理说没有」。
 * 这里只累加 CONTAINERS=0 镜像的 UNIQUE SIZE（删它真正能释放的独占层）。
 *
 * 构建缓存行 docker 自己就是按 prune 口径算的，保持原值。
 * 解析按行尾倒数取列（CONTAINERS / UNIQUE / SHARED / SIZE），跟 CREATED 的 token 数无关。
 */
function imageReclaimFromDfv(dfv: string): number | null {
  const lines = dfv.split('\n')
  const start = lines.findIndex((l) => l.startsWith('Images space usage'))
  if (start < 0) return null
  const end = lines.findIndex((l, i) => i > start && /usage:/.test(l))
  let bytes = 0
  for (const line of lines.slice(start + 1, end < 0 ? undefined : end)) {
    const p = line.trim().split(/\s+/)
    if (p.length < 4) continue
    const containers = p[p.length - 1]
    if (!/^\d+$/.test(containers) || Number(containers) !== 0) continue
    bytes += sizeToBytes(p[p.length - 2])
  }
  return bytes
}

/**
 * 卷行的「可回收」同样按 prune 口径重算：只累加「匿名 + 无容器引用」的卷。
 *
 * df 的 Local Volumes.Reclaimable 统计所有 LINKS=0 的卷，包含命名卷；但
 * `docker volume prune -f`（不带 -a）只删匿名卷。本机实测：df 报 1.662GB，
 * 其中 849MB 的 thshell-linux-node_modules、73MB 的 planning-eval_eval-pgdata
 * 等命名卷根本不会被清 —— 点清理却只释放 597MB， again 变成「统计有、清理没有」。
 *
 * 不能把 prune 改成 -a 去迁就显示：命名卷里可能装着数据库，删了就找不回来。
 * 匿名卷名是 64 位十六进制（Docker 约定），据此把命名卷排除掉。
 * 下一节标题是「Build cache usage:」而不是「... space usage:」，所以按 /usage:/ 找结尾。
 */
function volumeReclaimFromDfv(dfv: string): number | null {
  const lines = dfv.split('\n')
  const start = lines.findIndex((l) => l.startsWith('Local Volumes space usage'))
  if (start < 0) return null
  const end = lines.findIndex((l, i) => i > start && /usage:/.test(l))
  let bytes = 0
  for (const line of lines.slice(start + 1, end < 0 ? undefined : end)) {
    const p = line.trim().split(/\s+/)
    if (p.length < 3) continue
    const links = p[p.length - 2]
    const name = p.slice(0, -2).join(' ')
    if (links !== '0' || !/^[0-9a-f]{64}$/i.test(name)) continue
    bytes += sizeToBytes(p[p.length - 1])
  }
  return bytes
}

/** 概览：docker info 全量 + docker system df（镜像/容器/卷/构建缓存的占用与可回收量） */
export async function dockerOverview(exec: ExecFn): Promise<DockerOverview> {
  const script = [
    'export LC_ALL=C',
    "echo @@INFO@@; docker info --format '{{json .}}' 2>&1",
    "echo @@DF@@; docker system df --format '{{json .}}' 2>&1",
    "echo @@DFV@@; docker system df -v 2>&1"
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

  // 镜像/卷行按 prune 口径重算；df -v 拿不到时保留 docker 原值（宁可显示理论值，也别显示错的 0）
  const dfv = pick('DFV')
  const imageReclaim = imageReclaimFromDfv(dfv)
  const volumeReclaim = volumeReclaimFromDfv(dfv)
  const df = jsonLines<Record<string, string>>(pick('DF')).map<DockerDfRow>((row) => {
    let reclaimable = row.Reclaimable ?? ''
    const reclaimed =
      (row.Type ?? '') === 'Images'
        ? imageReclaim
        : (row.Type ?? '') === 'Local Volumes'
          ? volumeReclaim
          : null
    if (reclaimed !== null) {
      const bytes = reclaimed
      const totalBytes = sizeToBytes(row.Size ?? '')
      const pct = totalBytes > 0 ? Math.round((bytes / totalBytes) * 100) : 0
      reclaimable = `${bytesToSize(bytes)} (${pct}%)`
    }
    return {
      type: row.Type ?? '',
      total: Number(row.TotalCount ?? 0) || 0,
      active: Number(row.Active ?? 0) || 0,
      size: row.Size ?? '',
      reclaimable
    }
  })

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

/** 短 ID → 重启策略。`docker ps --format` 的模板里没有这个字段，只能 inspect 取 */
type PolicyMap = Map<string, { name: string; retries: number }>

/** `docker inspect --format '{{.Id}}|{{.RestartPolicy.Name}}|...'` 的输出 → 策略表 */
function parsePolicies(raw: string): PolicyMap {
  const map: PolicyMap = new Map()
  for (const line of raw.split('\n')) {
    const [fullId, name, retries] = line.split('|')
    // 少一段就跳过：宁可这一行显示「未知」，也不能把半行数据当策略
    if (!fullId || !name) continue
    map.set(fullId.slice(0, 12), { name, retries: Number(retries) || 0 })
  }
  return map
}

/** 拼在列表查询末尾的 inspect 段：一次 ssh 往返里把策略也捞回来
 *  注意层级：容器 inspect 的顶层**没有** RestartPolicy，它在 HostConfig 下面。
 *  写成 `{{.RestartPolicy.Name}}` 不会报错，只是每行都渲染成空 —— 界面全是「—」 */
const POLICY_PROBE =
  `echo @@POL@@; docker inspect --format '{{.Id}}|{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.RestartPolicy.MaximumRetryCount}}' $(docker ps -aq) 2>/dev/null || true`

/** `docker ps --format json` 的一行 → 容器对象（项目内服务列表也复用它） */
function toContainer(row: Record<string, string>, policies?: PolicyMap): DockerContainer {
  const pol = policies?.get((row.ID ?? '').slice(0, 12))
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
    labels: row.Labels ?? '',
    restart: pol?.name ?? '',
    restartRetries: pol?.retries ?? 0
  }
}

/**
 * 容器列表（含已停止的）。字段名来自 `docker ps --format json` 的 Go 模板输出。
 *
 * 重启策略另起一段 inspect 取：`docker ps` 的模板变量里没有 RestartPolicy，
 * 每行单独 inspect 就是 N 次往返，所以和列表挤在同一条命令里（`@@POL@@` 分段）。
 * 段解析失败不影响列表 —— 策略留空，界面显示「未知」，不会当成 no。
 */
export async function dockerContainers(exec: ExecFn): Promise<DockerContainer[]> {
  const { stdout, stderr, code } = await exec(
    `export LC_ALL=C; echo @@PS@@; docker ps -a --format '{{json .}}' 2>&1; ${POLICY_PROBE}`
  )
  const segments = stdout.split('@@')
  const pick = (tag: string): string => {
    const idx = segments.indexOf(tag)
    return idx >= 0 ? (segments[idx + 1] ?? '').trim() : ''
  }
  const psText = pick('PS')
  if (code !== 0 && !psText.includes('{')) throw new Error(stderr || psText || '容器列表获取失败')
  const policies = parsePolicies(pick('POL'))
  return jsonLines<Record<string, string>>(psText).map((row) => toContainer(row, policies))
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

export type RestartPolicyName = 'no' | 'always' | 'unless-stopped' | 'on-failure'

/**
 * 改容器重启策略（`docker update --restart=`）。
 *
 * 只改「以后的启动行为」，不动当前运行状态 —— 界面上的确认文案也是这么写的。
 * retries 只对 on-failure 有意义：<=0 表示不限次数。
 *
 * 两个已知边界：
 * - Compose 管的容器，下次 `docker compose up` 会按 yml 里的 `restart:` 覆盖回去，
 *   调用方要负责提示（这里看不到 compose 配置，不猜）。
 * - 老版本 docker 的 update 对某些策略支持不一致，失败时把 docker 原文抛出去，
 *   不要把 stderr 吞成一句「修改失败」—— 原文里通常写着是权限还是参数问题。
 */
export async function dockerUpdateRestart(
  exec: ExecFn,
  id: string,
  policy: RestartPolicyName,
  retries = 0
): Promise<string> {
  const allowed: RestartPolicyName[] = ['no', 'always', 'unless-stopped', 'on-failure']
  if (!allowed.includes(policy)) throw new Error(`不支持的重启策略：${policy}`)
  const n = Math.min(Math.max(Math.trunc(retries) || 0, 0), 100)
  const spec = policy === 'on-failure' && n > 0 ? `on-failure:${n}` : policy
  const ref = sh(safeRef(id))
  const { stdout, stderr, code } = await exec(`docker update --restart=${sh(spec)} ${ref} 2>&1`)
  if (code !== 0) throw new Error((stderr || stdout).trim() || '修改重启策略失败')
  return (stdout || stderr).trim()
}

/* ---------------- Compose 配置文件里的重启策略 ---------------- */

/** 一个配置文件读回来的原文与可写性 */
export interface ComposeFileText {
  file: string
  exists: boolean
  writable: boolean
  text: string
}

/**
 * 一次 exec 把所有配置文件读回来。
 *
 * 为什么用分段标记而不是一次 `cat a b`：要分清哪段属于哪个文件，还要知道
 * 每个文件是否可写（不可写时界面上得提前说，不能让用户点完保存才发现）。
 * 文件内容里出现 `@@F:` / `@@E` 的概率可以忽略；真出现也只是显示错位，不会写坏。
 */
export async function readComposeFiles(
  exec: ExecFn,
  files: string[]
): Promise<ComposeFileText[]> {
  if (!files.length) return []
  const parts = ['export LC_ALL=C']
  for (const f of files) {
    const p = sh(f)
    parts.push(
      `printf '%s\\n' ${sh(`@@F:${f}`)}`,
      `if [ -r ${p} ]; then printf '%s\\n' '@@R:1'; ` +
        `if [ -w ${p} ]; then printf '%s\\n' '@@W:1'; else printf '%s\\n' '@@W:0'; fi; ` +
        `cat ${p}; printf '\\n'; else printf '%s\\n' '@@R:0'; printf '%s\\n' '@@W:0'; fi`,
      `printf '%s\\n' '@@E'`
    )
  }
  const { stdout } = await exec(parts.join('\n'))

  const out: ComposeFileText[] = []
  let cur: { file: string; exists: boolean; writable: boolean; body: string[] } | null = null
  for (const line of stdout.split('\n')) {
    if (line.startsWith('@@F:')) {
      cur = { file: line.slice(4), exists: false, writable: false, body: [] }
      out.push({ file: cur.file, exists: false, writable: false, text: '' })
      continue
    }
    if (!cur) continue
    if (line === '@@R:1') {
      cur.exists = true
      continue
    }
    if (line === '@@W:1') {
      cur.writable = true
      continue
    }
    if (line === '@@R:0' || line === '@@W:0') continue
    if (line === '@@E') {
      // 最后一个是 cat 之后补的那个换行，去掉它才是原文
      cur.body.pop()
      const item = out.at(-1)
      if (item) Object.assign(item, { exists: cur.exists, writable: cur.writable, text: cur.body.join('\n') })
      cur = null
      continue
    }
    cur.body.push(line)
  }
  return out
}

/** 容器标签里的 compose 来源。非 compose 容器返回空值，不报错 */
async function readComposeLabels(
  exec: ExecFn,
  id: string
): Promise<{ project: string; service: string; files: string[]; workingDir: string }> {
  const fmt =
    '{{index .Config.Labels "com.docker.compose.project"}}|' +
    '{{index .Config.Labels "com.docker.compose.service"}}|' +
    '{{index .Config.Labels "com.docker.compose.project.config_files"}}|' +
    '{{index .Config.Labels "com.docker.compose.project.working_dir"}}'
  const { stdout, stderr, code } = await exec(`docker inspect --format '${fmt}' ${sh(safeRef(id))} 2>&1`)
  if (code !== 0) throw new Error((stderr || stdout).trim() || '读取容器信息失败')
  const [project = '', service = '', files = '', workingDir = ''] = stdout.trim().split('|')
  // 多文件是逗号分隔。相对路径按工作目录拼成绝对路径 —— compose 允许 `-f docker-compose.yml`，
  // 这时 label 里记的就是相对路径，不拼的话在 home 目录下读不到。
  // Windows 客户端部署的容器（D:\proj\docker-compose.yml）保持原样：那台机器上的路径，
  // 在当前服务器上一定读不到，界面据此提示「文件不在这台机器上」。
  const list = files
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((f) => {
      if (f.startsWith('/') || /^[A-Za-z]:[\\/]/.test(f)) return f
      return workingDir ? `${workingDir.replace(/\/+$/, '')}/${f}` : f
    })
  return { project, service, workingDir, files: list }
}

/**
 * 这个容器是从哪份 compose 配置来的、那份配置里现在写的是什么。
 *
 * 只读：不写文件、不改容器。界面上「改运行时会被覆盖」这句话得落到具体文件与具体值，
 * 否则用户只能去服务器上翻。
 */
export async function dockerComposeOrigin(exec: ExecFn, id: string): Promise<ComposeRestartOrigin> {
  const labels = await readComposeLabels(exec, id)
  if (!labels.project && !labels.service) {
    return {
      compose: false,
      project: '',
      service: '',
      workingDir: '',
      files: [],
      entries: [],
      effectiveRestart: '',
      target: '',
      writable: false,
      notes: []
    }
  }

  const raws = await readComposeFiles(exec, labels.files)
  const entries: ComposeRestartEntry[] = []
  let effectiveRestart = ''
  let effectiveDeploy = ''
  let target = ''
  let targetWritable = false
  const notes: string[] = []

  for (const raw of raws) {
    const state = raw.exists
      ? readComposeServiceState(raw.text, labels.service)
      : { found: false, restart: '', deployCondition: '', deployMaxAttempts: '', hasDeployPolicy: false }
    entries.push({
      file: raw.file,
      exists: raw.exists,
      writable: raw.writable,
      definesService: state.found,
      restart: state.restart,
      deployCondition: state.deployCondition
    })
    // 合并语义：后面文件里的键覆盖前面的
    if (state.restart) effectiveRestart = state.restart
    if (state.deployCondition) effectiveDeploy = state.deployCondition
    if (state.found) {
      target = raw.file
      targetWritable = raw.writable
    }
  }

  if (!labels.files.length) {
    notes.push('这个容器带着 Compose 标签，但读不到项目配置文件的位置 —— 可能是从别的机器部署过来的，只能在当前服务器上改运行时策略。')
  } else if (entries.length && entries.every((e) => !e.exists)) {
    // 最常见的一种：容器是人家在自己电脑上用 Docker Desktop 起的，label 里记的是那台机器的路径
    notes.push(
      '项目配置文件不在当前服务器上（这个容器是从别的机器部署过来的），这里只能改运行时策略；下次从原项目启动时会按那边的配置改回去。'
    )
  } else if (!target) {
    notes.push(
      `项目配置里找不到 service「${labels.service}」的声明 —— 可能用了 extends 继承或配置已被改写，无法自动修改。`
    )
  }
  if (target && !targetWritable) {
    notes.push(`当前账号没有写 ${target} 的权限，只能改运行时策略（重启后仍按旧配置）。`)
  }
  if (effectiveDeploy) {
    notes.push(
      `这个服务还用 deploy.restart_policy（condition: ${effectiveDeploy}）声明了重启行为。两处同时存在时以哪处为准不好预期，保存时会把它注释掉。`
    )
  }
  if (target && !entries.some((e) => e.restart)) {
    notes.push('配置文件里现在没有 restart 这一行，保存时会新增（不影响其他字段）。')
  }

  return {
    compose: true,
    project: labels.project,
    service: labels.service,
    workingDir: labels.workingDir,
    files: labels.files,
    entries,
    effectiveRestart,
    target,
    writable: !!target && targetWritable,
    notes
  }
}

/** base64 写文件：YAML 里有引号、$、反引号，走 shell 重定向一定会被转义毁掉 */
function base64Of(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

/**
 * 改重启策略：运行时用 `docker update`，配置文件用行级改写，重建由调用方决定。
 *
 * 顺序是「先改运行时，再改配置文件」：
 * - update 几乎不会失败，失败了立刻抛出，不留半截状态；
 * - 配置文件要备份 + 校验，失败会回滚并把 compose 的原文带回界面。
 *
 * 配置文件写入不做语法推断 —— 写完必须 `docker compose config -q` 过一遍，
 * 不过就还原。宁可这次没改成，也不能把生产环境的 compose 文件写坏。
 */
export async function dockerApplyRestart(
  exec: ExecFn,
  id: string,
  policy: RestartPolicyName,
  retries = 0,
  opts: { writeConfig?: boolean; recreate?: boolean } = {}
): Promise<RestartApplyResult> {
  const notes: string[] = []
  const spec = policy === 'on-failure' && retries > 0 ? `on-failure:${Math.min(Math.max(retries, 0), 100)}` : policy
  const runtime = await dockerUpdateRestart(exec, id, policy, retries)

  let ymlResult: RestartApplyResult['yml'] = null

  if (opts.writeConfig) {
    const origin = await dockerComposeOrigin(exec, id)
    if (!origin.compose) throw new Error('这个容器不是用 Compose 起的，没有配置文件可改')
    if (!origin.target) throw new Error(origin.notes[0] || '找不到这个服务对应的配置文件')
    if (!origin.writable) throw new Error(`当前账号没有写 ${origin.target} 的权限，请在服务器上手动修改`)

    const raws = await readComposeFiles(exec, [origin.target])
    const raw = raws[0]
    if (!raw?.exists) throw new Error(`配置文件 ${origin.target} 读不到`)

    const written = writeComposeRestart(raw.text, origin.service, spec)
    if (written.text === raw.text) {
      // 值本来就一样：不写文件，也不留备份
      ymlResult = { file: origin.target, action: written.action, backup: '', deployCommented: written.deployCommented }
      notes.push('配置文件里已经是这个值，没有改动文件。')
    } else {
      const stamp =
        (await exec('date +%Y%m%d-%H%M%S')).stdout.trim().replace(/[^0-9-]/g, '') || String(Date.now())
      const backup = `${origin.target}.thshell-${stamp}.bak`
      const put = await exec(
        `cp -p ${sh(origin.target)} ${sh(backup)} && ` +
          `printf '%s' ${sh(base64Of(written.text))} | base64 -d > ${sh(origin.target)} && echo @@WROTE@@`
      )
      if (!put.stdout.includes('@@WROTE@@')) {
        const msg = (put.stderr || put.stdout).trim()
        throw new Error(`写入 ${origin.target} 失败${msg ? `：${msg.split('\n').slice(-3).join(' ')}` : ''}`)
      }

      const check = await runCompose(exec, origin, ['config', '-q'])
      if (check.code !== 0) {
        // 还原：备份在，就一定有退路
        await exec(`cp -p ${sh(backup)} ${sh(origin.target)} 2>&1`)
        throw new Error(
          `改完之后配置文件校验不通过，已经还原成改动前的内容。\n${check.output.split('\n').slice(-6).join('\n')}`
        )
      }
      ymlResult = { file: origin.target, action: written.action, backup, deployCommented: written.deployCommented }
    }
  }

  let recreated = false
  if (opts.recreate) {
    const origin = await dockerComposeOrigin(exec, id)
    if (!origin.compose) throw new Error('这个容器不是用 Compose 起的，无法重建')
    if (!origin.service) throw new Error('读不到这个容器的服务名，无法重建')
    if (!origin.project) throw new Error('读不到 Compose 项目名，无法重建')
    if (!origin.files.length) throw new Error('读不到项目配置文件的位置，无法重建')

    const up = await runCompose(exec, origin, ['up', '-d', '--no-deps', origin.service])
    if (up.code !== 0) {
      throw new Error(
        `重启策略已经改好，但重建容器失败，新配置还没生效。\n${up.output.split('\n').slice(-6).join('\n')}`
      )
    }
    recreated = true
    notes.push(`容器 ${origin.service} 已按新配置重建。`)
  }

  return { runtime, yml: ymlResult, recreated, notes }
}

/**
 * 在项目工作目录里跑一条 compose 子命令。
 *
 * 必须先 cd 到 working_dir：配置文件里可能有相对的 build context / env_file，
 * 在当前目录下解析会指向别的地方。工作目录不存在时也照样执行（绝对路径仍然可用）。
 */
async function runCompose(
  exec: ExecFn,
  origin: ComposeRestartOrigin,
  args: string[]
): Promise<{ code: number; output: string }> {
  const files = composeFileArgs(origin.files)
  if (!files) throw new Error('没有可用的配置文件路径')
  const cd = origin.workingDir ? `cd ${sh(origin.workingDir)} 2>/dev/null; ` : ''
  const { stdout } = await exec(
    [
      'export LC_ALL=C',
      'if docker compose version >/dev/null 2>&1; then DC="docker compose"; else DC="docker-compose"; fi',
      `${cd}$DC -p ${sh(composeName(origin.project))} ${files} ${args.join(' ')} 2>&1; echo "rc=$?"`
    ].join('\n')
  )
  const rc = Number(/rc=(\d+)/.exec(stdout)?.[1] ?? '1')
  return { code: rc, output: stdout.replace(/rc=\d+\s*$/, '').trim() }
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
  const filter = sh(`label=com.docker.compose.project=${name}`)
  const { stdout, stderr, code } = await exec(
    `export LC_ALL=C; echo @@PS@@; docker ps -a --filter ${filter} --format '{{json .}}' 2>&1; ` +
      `echo @@POL@@; docker inspect --format '{{.Id}}|{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.RestartPolicy.MaximumRetryCount}}' $(docker ps -aq --filter ${filter}) 2>/dev/null || true`
  )
  const segments = stdout.split('@@')
  const pick = (tag: string): string => {
    const idx = segments.indexOf(tag)
    return idx >= 0 ? (segments[idx + 1] ?? '').trim() : ''
  }
  const psText = pick('PS')
  if (code !== 0 && !psText.includes('{')) throw new Error(stderr || psText || '项目容器获取失败')
  const policies = parsePolicies(pick('POL'))
  return jsonLines<Record<string, string>>(psText).map((row) => toContainer(row, policies))
}
