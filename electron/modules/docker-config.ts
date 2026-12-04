import type {
  ConfigResult,
  DockerRegistryConfig,
  DockerRegistryConfigRequest,
  DockerRegistryConfigStep
} from '../types'
import type { ExecFn } from './metrics'
import { privileged } from './syscfg'

/**
 * 改 Docker data-root。这不是普通配置：要停服务、搬数据、写 daemon.json、再起服务。
 *
 * 三条铁律（和 syscfg 里改网络那套一致）：
 * 1. 写配置前必留 .bak，失败能回滚；
 * 2. 旧目录一律不删 —— 万一新目录有问题，还能手工切回去；
 * 3. 用户传的路径只走 sq() 转义后拼进命令，不接受任何 shell 元字符。
 */

const DAEMON_JSON = '/etc/docker/daemon.json'

export interface DockerDataRootRequest {
  newRoot: string
  /** 是否把旧目录里的数据搬到新目录；关掉就等于换一个空数据目录 */
  migrate: boolean
}

export interface DockerDataRootStep {
  sessionId: string
  step: string
  message: string
}

/** 单引号包裹，内部单引号按 POSIX 规则断开转义 */
function sq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Docker 服务的停 / 起 / 重启，按远端 init 系统分支。
 *
 * 之前这三处都写死 `systemctl`：Alpine（OpenRC）、Gentoo、CentOS 6（SysV）上
 * 「改仓库地址」「迁 data-root」直接失败 —— 而这两页本来在装 Docker 那一步是认
 * openrc/sysvinit 的，到了改配置反而不认，口径不一致。
 *
 * 停服是关键路径（停不下来就不能搬数据），所以认不出 init 时显式 `exit 1`，
 * 让上层把真实原因报出来，而不是继续往下写配置。
 */
function serviceBranch(px: string, op: 'stop' | 'start' | 'restart'): string {
  const systemd =
    op === 'stop'
      ? [`  ${px}systemctl stop docker.socket 2>/dev/null || true`, `  ${px}systemctl stop docker.service`]
      : op === 'start'
        ? [`  ${px}systemctl start docker.service`, `  ${px}systemctl start docker.socket 2>/dev/null || true`]
        : [`  ${px}systemctl restart docker.service`]
  const sysv = `  ${px}/etc/init.d/docker ${op}`
  const openrc = `  ${px}rc-service docker ${op}`
  return [
    'if [ -d /run/systemd/system ]; then',
    ...systemd,
    'elif command -v rc-service >/dev/null 2>&1; then',
    openrc,
    'elif [ -x /etc/init.d/docker ]; then',
    sysv,
    'else',
    '  echo "没有识别到 init 系统（systemd / OpenRC / SysV），无法控制 Docker 服务" >&2',
    '  exit 1',
    'fi'
  ].join('\n')
}

/** 校验新 data-root：绝对路径、仅安全字符、不能带 .. 或就是根目录 */
export function validateDataRoot(input: string): { ok: boolean; why: string } {
  const p = input.trim()
  if (!p) return { ok: false, why: '请填写新的数据目录' }
  if (!p.startsWith('/')) return { ok: false, why: '数据目录必须是绝对路径（以 / 开头）' }
  if (!/^\/[A-Za-z0-9_./-]+$/.test(p)) {
    return { ok: false, why: '路径只能包含字母、数字、_ . - 和 /，不能带空格或 shell 特殊字符' }
  }
  if (p.split('/').filter(Boolean).some((s) => s === '.' || s === '..')) {
    return { ok: false, why: '路径里不能出现 . 或 ..' }
  }
  if (p.replace(/\/+$/, '') === '') {
    return { ok: false, why: '数据目录不能是根目录，请指定一个具体目录，如 /data 或 /data/docker' }
  }
  return { ok: true, why: '' }
}

export function normalizeRoot(root: string): string {
  return root.trim().replace(/\/+$/, '')
}

/** 读当前 daemon.json：文件不存在时静默返回空串，不让 cat 的非零退出码打断后面取 root */
export function readDaemonConfigCommand(prefix = ''): string {
  return `${prefix}cat ${sq(DAEMON_JSON)} 2>/dev/null || true`
}

/** base64 写入：JSON 里有冒号、引号，不能直接拼进 shell 引号 */
export function writeDaemonConfigCommand(content: string, prefix = ''): string {
  const b64 = Buffer.from(content, 'utf8').toString('base64')
  return [
    'TMP=$(mktemp)',
    `printf '%s' ${sq(b64)} | base64 -d > "$TMP"`,
    'chmod 0644 "$TMP"',
    `${prefix}mv -f "$TMP" ${sq(DAEMON_JSON)}`
  ].join('\n')
}

/** cp -a 保留权限、属主和软链；普通 cp 会把 Docker 的目录结构弄坏 */
export function migrateDataRootCommand(from: string, to: string, prefix = ''): string {
  return `${prefix}mkdir -p ${sq(to)} && ${prefix}cp -a ${sq(from)}/. ${sq(to)}/`
}

/**
 * 仓库地址校验。
 * mirrors 必须是 http(s) 开头的完整 URL（Docker 只认这种）；insecure 是 host[:port]，
 * 允许 CIDR（新版 Docker 支持），但不能带协议和路径。两边都不接受空白与 shell 元字符 ——
 * 虽然写回走 base64 不会有注入面，拦住明显写错的地址能省一次 Docker 重启。
 */
export function validateMirror(input: string): { ok: boolean; why: string } {
  const v = input.trim()
  if (!v) return { ok: false, why: '加速器地址不能为空' }
  if (!/^https?:\/\/[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(v)) {
    return { ok: false, why: '加速器必须是 http:// 或 https:// 开头的 URL，且不含空格' }
  }
  return { ok: true, why: '' }
}

export function validateInsecure(input: string): { ok: boolean; why: string } {
  const v = input.trim()
  if (!v) return { ok: false, why: '仓库地址不能为空' }
  if (/:\/\//.test(v) || /[\s'"`;$|&<>()\\]/.test(v)) {
    return { ok: false, why: '这里只填 host[:port] 或 CIDR，不要带 http:// 或路径' }
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(v)) {
    return { ok: false, why: '地址只能包含字母、数字、_ . - : /（如 172.30.10.211:5000）' }
  }
  // slash 是给 CIDR 留的（172.30.0.0/16）：一旦有 /，后面必须是纯掩码位数，且不能再带端口
  const slash = v.indexOf('/')
  if (slash >= 0 && (!/^\d{1,3}$/.test(v.slice(slash + 1)) || v.includes(':'))) {
    return { ok: false, why: 'CIDR 要写成 172.30.0.0/16 这种形式，且不能带端口或路径' }
  }
  return { ok: true, why: '' }
}

/** 从 daemon.json 里摘出仓库配置；文件不存在/字段缺失时返回空数组，其他字段原样保留在原文里 */
export async function readRegistryConfig(exec: ExecFn): Promise<DockerRegistryConfig> {
  const raw = (await exec(readDaemonConfigCommand())).stdout.trim()
  if (!raw) return { mirrors: [], insecure: [] }
  let cfg: Record<string, unknown>
  try {
    cfg = JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw new Error(`${DAEMON_JSON} 不是合法 JSON，请先在服务器上修好`)
  }
  const asList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  return { mirrors: asList(cfg['registry-mirrors']), insecure: asList(cfg['insecure-registries']) }
}

/**
 * 改仓库地址：只覆写 registry-mirrors / insecure-registries 两个键，data-root 等其他键原样带过去。
 * 和 data-root 一样留备份、失败用原文写回回滚；重启放在写入之后，restart=false 时只写配置。
 */
export async function applyRegistryConfig(
  exec: ExecFn,
  req: DockerRegistryConfigRequest,
  onStep?: (step: string, message: string) => void
): Promise<ConfigResult> {
  for (const m of req.mirrors) {
    const v = validateMirror(m)
    if (!v.ok) return { ok: false, log: `加速器 ${m}：${v.why}` }
  }
  for (const r of req.insecure) {
    const v = validateInsecure(r)
    if (!v.ok) return { ok: false, log: `仓库 ${r}：${v.why}` }
  }

  const perm = await privileged(exec)
  if (!perm.ok) return { ok: false, log: perm.why }
  const px = perm.prefix

  const logs: string[] = []
  const emit = (step: string, message: string) => {
    logs.push(`[${step}] ${message}`)
    onStep?.(step, message)
  }
  const run = async (name: string, message: string, cmd: string): Promise<string> => {
    emit(name, message)
    const r = await exec(cmd)
    if (r.code !== 0) {
      // stderr / stdout 可能是 undefined（连接中断、通道提前关闭），直接 .trim() 会盖掉真实错误
      const detail = String(r.stderr || r.stdout || '').trim().slice(0, 500)
      throw new Error(`${message}失败${detail ? `：${detail}` : ''}`)
    }
    return r.stdout
  }

  let backupCreated = false
  let originalJson = ''
  let hadOriginal = false
  const backup = `${DAEMON_JSON}.bak.${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`

  try {
    emit('check', '读取当前 daemon.json…')
    const raw = (await exec(readDaemonConfigCommand(px))).stdout.trim()
    originalJson = raw
    hadOriginal = !!raw
    let cfg: Record<string, unknown> = {}
    if (raw) {
      try {
        cfg = JSON.parse(raw) as Record<string, unknown>
      } catch {
        return { ok: false, log: `${DAEMON_JSON} 不是合法 JSON，请先手工修好` }
      }
    }

    cfg['registry-mirrors'] = req.mirrors.map((m) => m.trim())
    cfg['insecure-registries'] = req.insecure.map((r) => r.trim())
    const content = JSON.stringify(cfg, null, 2) + '\n'

    backupCreated =
      (
        await run(
          'backup',
          '备份 daemon.json…',
          `if [ -f ${sq(DAEMON_JSON)} ]; then ${px}cp -a ${sq(DAEMON_JSON)} ${sq(backup)} && echo YES; else echo NO; fi`
        )
      ).trim() === 'YES'

    await run('write', '写入仓库配置…', writeDaemonConfigCommand(content, px))

    if (req.restart) {
      await run('restart', '重启 Docker 服务使配置生效…', serviceBranch(px, 'restart'))
    } else {
      emit('restart', '未勾选重启，新配置要重启 Docker 后才生效')
    }

    const verify = await run('verify', '回读 daemon.json 校验…', readDaemonConfigCommand(px))
    let actual: DockerRegistryConfig
    try {
      const parsed = JSON.parse(verify.trim()) as Record<string, unknown>
      const asList = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
      actual = {
        mirrors: asList(parsed['registry-mirrors']),
        insecure: asList(parsed['insecure-registries'])
      }
    } catch {
      throw new Error('写入后 daemon.json 无法解析')
    }
    const expectedM = req.mirrors.map((m) => m.trim())
    const expectedR = req.insecure.map((r) => r.trim())
    if (
      JSON.stringify(actual.mirrors) !== JSON.stringify(expectedM) ||
      JSON.stringify(actual.insecure) !== JSON.stringify(expectedR)
    ) {
      throw new Error('回读的仓库配置与期望不一致')
    }
    emit('done', req.restart ? '完成，Docker 已重启' : '完成，重启 Docker 后生效')
    return { ok: true, log: logs.join('\n') }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const rollback: string[] = [`失败：${reason}`]
    try {
      if (backupCreated) {
        await exec(`${px}cp -a ${sq(backup)} ${sq(DAEMON_JSON)} && echo 已恢复 daemon.json 备份`)
      } else if (hadOriginal) {
        await exec(writeDaemonConfigCommand(originalJson, px))
        rollback.push('已用原文恢复 daemon.json')
      } else {
        await exec(`${px}rm -f ${sq(DAEMON_JSON)} && echo 已移除本次新建的 daemon.json`)
      }
    } catch (rbErr) {
      rollback.push(
        `回滚也失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}，请到服务器上手工处理`
      )
    }
    return { ok: false, log: `${logs.join('\n')}\n${rollback.join('\n')}` }
  }
}

export async function changeDataRoot(
  exec: ExecFn,
  req: DockerDataRootRequest,
  onStep?: (step: string, message: string) => void
): Promise<ConfigResult> {
  const target = normalizeRoot(req.newRoot) || '/'
  const valid = validateDataRoot(target)
  if (!valid.ok) return { ok: false, log: valid.why }

  const perm = await privileged(exec)
  if (!perm.ok) return { ok: false, log: perm.why }
  const px = perm.prefix

  const logs: string[] = []
  const emit = (step: string, message: string) => {
    logs.push(`[${step}] ${message}`)
    onStep?.(step, message)
  }

  let backupCreated = false
  let originalJson = ''
  let hadOriginal = false
  let dockerWasStopped = false
  /** cp 真的开始跑过才提示"目标目录可能有残留"，否则这句会白白吓人一跳 */
  let migrateStarted = false
  const backup = `${DAEMON_JSON}.bak.${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`

  const run = async (name: string, message: string, cmd: string): Promise<string> => {
    emit(name, message)
    const r = await exec(cmd)
    if (r.code !== 0) {
      // stderr / stdout 可能是 undefined（连接中断、通道提前关闭），直接 .trim() 会盖掉真实错误
      const detail = String(r.stderr || r.stdout || '').trim().slice(0, 500)
      throw new Error(`${message}失败${detail ? `：${detail}` : ''}`)
    }
    return r.stdout
  }

  try {
    // 读现状：daemon.json 原文 + docker info 报的当前目录，合并配置和比较新旧都靠它
    emit('check', '检查当前配置与目标路径…')
    const pre = await exec(
      [
        readDaemonConfigCommand(px),
        `echo '@@ROOT@@'`,
        `${px}docker info --format '{{.DockerRootDir}}' 2>/dev/null || true`
      ].join('\n')
    )
    const [rawJson = '', afterRoot = ''] = pre.stdout.split('@@ROOT@@')
    originalJson = rawJson.trim()
    hadOriginal = !!originalJson
    const currentRoot = normalizeRoot(afterRoot)
    if (!currentRoot) {
      return {
        ok: false,
        log: `${logs.join('\n')}\n读不到当前 data-root，请确认 Docker 已安装且当前账号能执行 docker info`
      }
    }
    if (currentRoot === target) {
      return { ok: false, log: `${logs.join('\n')}\n新目录和当前目录相同，无需修改` }
    }

    let cfg: Record<string, unknown> = {}
    if (originalJson) {
      try {
        cfg = JSON.parse(originalJson) as Record<string, unknown>
      } catch {
        return {
          ok: false,
          log: `${logs.join('\n')}\n${DAEMON_JSON} 不是合法 JSON，请先手工修好再改 data-root`
        }
      }
    }

    const state = (
      await exec(
        `if [ -e ${sq(target)} ]; then if [ -d ${sq(target)} ] && [ -z "$(ls -A ${sq(target)} 2>/dev/null)" ]; then echo EMPTY; else echo OCCUPIED; fi; else echo ABSENT; fi`
      )
    ).stdout.trim()
    if (state === 'OCCUPIED') {
      return {
        ok: false,
        log: `${logs.join('\n')}\n目标目录 ${target} 已存在且非空，为避免覆盖数据请换一个空目录`
      }
    }
    const src = await exec(`if [ -d ${sq(currentRoot)} ]; then echo YES; else echo NO; fi`)
    if (src.stdout.trim() !== 'YES') {
      return {
        ok: false,
        log: `${logs.join('\n')}\n当前数据目录 ${currentRoot} 不存在，请先确认 Docker 的实际状态`
      }
    }

    cfg['data-root'] = target
    const content = JSON.stringify(cfg, null, 2) + '\n'

    // 备份原配置，回滚全靠它。
    // run() 返回的就是 stdout 字符串（不是 exec 的结果对象），这里只能 .trim()，
    // 写成 `(await run(...)).stdout.trim()` 会拿到 undefined 直接抛 TypeError
    backupCreated =
      (
        await run(
          'backup',
          '备份 daemon.json…',
          `if [ -f ${sq(DAEMON_JSON)} ]; then ${px}cp -a ${sq(DAEMON_JSON)} ${sq(backup)} && echo YES; else echo NO; fi`
        )
      ).trim() === 'YES'

    // docker.socket 会按需把 docker 拉起来，必须一起停，否则搬数据时还在写
    await run('stop', '停止 Docker 服务与 socket（容器会短暂不可用）…', serviceBranch(px, 'stop'))
    dockerWasStopped = true

    if (req.migrate) {
      migrateStarted = true
      await run(
        'migrate',
        `迁移 ${currentRoot} → ${target}（大目录可能要几分钟）…`,
        migrateDataRootCommand(currentRoot, target, px)
      )
    } else {
      emit('migrate', '未勾选迁移，旧数据不会出现在新目录里')
    }

    await run('write', '写入 daemon.json…', writeDaemonConfigCommand(content, px))
    await run('start', '启动 Docker 服务…', serviceBranch(px, 'start'))
    dockerWasStopped = false

    // 以 docker info 的实际返回为准，不看配置文件自说自话
    const verify = await run(
      'verify',
      '校验 Docker 实际使用的数据目录…',
      `${px}docker info --format '{{.DockerRootDir}}' 2>&1`
    )
    const actual = normalizeRoot(verify)
    if (actual !== target) {
      throw new Error(`Docker 已启动，但实际 data-root 是 ${actual || '（读不到）'}，期望 ${target}`)
    }
    emit('done', `完成，数据目录已改为 ${target}`)
    return { ok: true, log: logs.join('\n') }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const rollback: string[] = [`失败：${reason}`]
    try {
      if (backupCreated) {
        await exec(`${px}cp -a ${sq(backup)} ${sq(DAEMON_JSON)} && echo 已恢复 daemon.json 备份`)
      } else if (hadOriginal) {
        // 备份没做成但原文还在：用读到的内容写回，绝不能直接 rm 掉人家的配置
        await exec(writeDaemonConfigCommand(originalJson, px))
        rollback.push('已用原文恢复 daemon.json')
      } else {
        await exec(`${px}rm -f ${sq(DAEMON_JSON)} && echo 已移除本次新建的 daemon.json`)
      }
      if (dockerWasStopped) {
        await exec(serviceBranch(px, 'start'))
        rollback.push('已重新启动 Docker 服务')
      }
    } catch (rbErr) {
      rollback.push(
        `回滚也失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}，请到服务器上手工处理`
      )
    }
    if (migrateStarted) rollback.push(`注意：目标目录 ${target} 中可能已有部分复制的数据，未自动删除`)
    return { ok: false, log: `${logs.join('\n')}\n${rollback.join('\n')}` }
  }
}
