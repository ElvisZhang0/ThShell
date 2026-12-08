/**
 * Compose 配置文件里的 `restart:` 定位与改写（纯逻辑，不碰 IO）。
 *
 * 为什么不用 YAML 库：
 * 1. 解析后重写会丢注释、锚点、键顺序 —— 用户的 docker-compose.yml 里全是
 *    `# 端口必须是 8080，网关按这个转` 这种话，丢一次就没人敢再用这个功能了。
 * 2. 这里要改的只是「某个 service 块下的一行」，行级操作足够，出错也容易回滚。
 * 代价是必须自己认缩进 —— 所以下面所有判断都只看**非空非注释行**的缩进，
 * 注释行不参与块边界计算（否则块里一条顶格注释就能把块截断）。
 *
 * 已知边界（调用方要负责提示用户，这里不猜）：
 * - `extends:` / YAML 锚点继承来的 restart 不在本文件里，改本文件无效。
 * - 模板生成的文件（如 *.generated.yml）改了会被下次生成覆盖。
 */

export interface RestartHit {
  /** 0-based 行号 */
  line: number
  indent: number
  /** `restart:` 后面的值，已去引号 */
  value: string
  /** 行尾注释原文（含 `#`），替换值时原样保留 */
  comment: string
}

export interface DeployPolicyHit {
  /** `restart_policy:` 所在行（0-based） */
  line: number
  indent: number
  /** 该子块的结束行（exclusive） */
  end: number
  condition: string
  maxAttempts: string
}

export interface ServiceScan {
  found: boolean
  /** service 键所在行；没找到时为 -1 */
  line: number
  /** service 块的结束行（exclusive） */
  end: number
  /** 子键缩进（块内第一个非空非注释行的缩进）；空块时为 -1 */
  keyIndent: number
  restart: RestartHit | null
  deploy: DeployPolicyHit | null
}

const EMPTY_SCAN: ServiceScan = {
  found: false,
  line: -1,
  end: -1,
  keyIndent: -1,
  restart: null,
  deploy: null
}

function isBlankOrComment(line: string): boolean {
  const t = line.trim()
  return !t || t.startsWith('#')
}

function indentOf(line: string): number {
  let n = 0
  while (n < line.length && line[n] === ' ') n++
  return n
}

/** 从 start 的下一行开始，找到第一个缩进 <= indent 的实义行 —— 那就是块外面了 */
function blockEnd(lines: string[], start: number, indent: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    if (isBlankOrComment(lines[i])) continue
    if (indentOf(lines[i]) <= indent) return i
  }
  return lines.length
}

/** 取 `key:` 的键名，支持引号写法；不是键行返回空串 */
function keyOf(line: string): string {
  const m = /^(\s*)(?:"([^"]+)"|'([^']+)'|([^\s#][^:]*?))\s*:/.exec(line)
  if (!m) return ''
  return (m[2] ?? m[3] ?? m[4] ?? '').trim()
}

/**
 * `restart: always   # 别动` → { value:'always', comment:'# 别动' }。
 * 不能直接 split('#')：值里可能有 URL 片段或引号包着的 #。
 */
function splitValueComment(rest: string): { value: string; comment: string } {
  let quote = ''
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    // YAML 里 `#` 只有在行首或前面是空白时才是注释
    if (ch === '#' && (i === 0 || /\s/.test(rest[i - 1]))) {
      return { value: rest.slice(0, i).trim(), comment: rest.slice(i).trim() }
    }
  }
  return { value: rest.trim(), comment: '' }
}

function unquote(value: string): string {
  const v = value.trim()
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) {
    return v.slice(1, -1)
  }
  return v
}

/** 在 `lines[start, end)` 里按缩进找直接子键 */
function findChildKey(lines: string[], start: number, end: number, key: string): number {
  for (let i = start; i < end; i++) {
    if (isBlankOrComment(lines[i])) continue
    if (keyOf(lines[i]) === key) return i
  }
  return -1
}

/** 扫描某个 service 块：定位块范围、restart 行、deploy.restart_policy */
export function scanComposeService(text: string, service: string): ServiceScan {
  const lines = text.replace(/^\uFEFF/, '').split('\n')
  const servicesLine = lines.findIndex((l) => indentOf(l) === 0 && keyOf(l) === 'services')
  if (servicesLine < 0) return { ...EMPTY_SCAN }

  const servicesEnd = blockEnd(lines, servicesLine, 0)
  // services 下第一层键的缩进，来自第一条实义行
  let childIndent = -1
  for (let i = servicesLine + 1; i < servicesEnd; i++) {
    if (isBlankOrComment(lines[i])) continue
    childIndent = indentOf(lines[i])
    break
  }
  if (childIndent < 0) return { ...EMPTY_SCAN }

  let svcLine = -1
  for (let i = servicesLine + 1; i < servicesEnd; i++) {
    if (isBlankOrComment(lines[i])) continue
    if (indentOf(lines[i]) !== childIndent) continue
    if (keyOf(lines[i]) === service) {
      svcLine = i
      break
    }
  }
  if (svcLine < 0) return { ...EMPTY_SCAN }

  const svcIndent = indentOf(lines[svcLine])
  const svcEnd = blockEnd(lines, svcLine, svcIndent)

  // 子键缩进取块内第一条实义行；空块（`web:` 后面什么都没有）时 -1
  let keyIndent = -1
  for (let i = svcLine + 1; i < svcEnd; i++) {
    if (isBlankOrComment(lines[i])) continue
    keyIndent = indentOf(lines[i])
    break
  }

  const scan: ServiceScan = { found: true, line: svcLine, end: svcEnd, keyIndent, restart: null, deploy: null }
  if (keyIndent < 0) return scan

  // restart 必须是 service 的**直接**子键：缩进相等的嵌套同名键（比如某个 label 里叫 restart）不算
  for (let i = svcLine + 1; i < svcEnd; i++) {
    if (isBlankOrComment(lines[i])) continue
    if (indentOf(lines[i]) !== keyIndent) continue
    if (keyOf(lines[i]) !== 'restart') continue
    const rest = lines[i].slice(lines[i].indexOf(':') + 1)
    const { value, comment } = splitValueComment(rest)
    scan.restart = { line: i, indent: keyIndent, value: unquote(value), comment }
    break
  }

  const deployLine = findChildKey(lines, svcLine + 1, svcEnd, 'deploy')
  if (deployLine >= 0) {
    const deployIndent = indentOf(lines[deployLine])
    const deployEnd = blockEnd(lines, deployLine, deployIndent)
    const polLine = findChildKey(lines, deployLine + 1, deployEnd, 'restart_policy')
    if (polLine >= 0) {
      const polIndent = indentOf(lines[polLine])
      const polEnd = blockEnd(lines, polLine, polIndent)
      const condition = findChildKey(lines, polLine + 1, polEnd, 'condition')
      const maxAttempts = findChildKey(lines, polLine + 1, polEnd, 'max_attempts')
      scan.deploy = {
        line: polLine,
        indent: polIndent,
        end: polEnd,
        condition: condition >= 0 ? unquote(lines[condition].slice(lines[condition].indexOf(':') + 1)) : '',
        maxAttempts:
          maxAttempts >= 0 ? unquote(lines[maxAttempts].slice(lines[maxAttempts].indexOf(':') + 1)) : ''
      }
    }
  }
  return scan
}

export interface WriteResult {
  text: string
  action: 'replaced' | 'inserted'
  /** 改动落点（0-based）；插入时是插入位置的上一行 */
  line: number
  /** 是否顺带注释掉了 deploy.restart_policy（两者同时存在时行为不确定，注释掉最明确） */
  deployCommented: boolean
}

/**
 * 把 `restart:` 写进指定 service 块。
 *
 * - 已有 → 原地换值，保留缩进与行尾注释。
 * - 没有 → 插在该块最后一个实义行之后，缩进沿用兄弟键。
 * - 同时存在 deploy.restart_policy → 注释掉那一段（compose v2 两者都认，冲突时谁生效不好预测）。
 *   若 deploy 块里除了它没别的字段，连 `deploy:` 一起注释，避免留下空映射导致 YAML 解析失败。
 *
 * 不在这里做语法校验 —— 调用方必须用 `docker compose config -q` 兜底并回滚。
 */
export function writeComposeRestart(text: string, service: string, spec: string): WriteResult {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = bom ? text.slice(1) : text
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const lines = body.split(eol)
  const scan = scanComposeService(bom + body, service)
  if (!scan.found) throw new Error(`配置文件里没有 service「${service}」`)

  // YAML 1.1 把裸 `no` 当布尔 false，compose 校验会报 "restart must be a string"
  const value = spec === 'no' ? '"no"' : spec

  let action: WriteResult['action'] = 'inserted'
  let line = scan.line
  let deployCommented = false

  // 先注释 deploy.restart_policy：它会改变后续行号，必须在改 restart 之前做
  if (scan.deploy) {
    const deployLine = findParentDeploy(lines, scan)
    for (let i = scan.deploy.line; i < scan.deploy.end; i++) {
      if (isBlankOrComment(lines[i])) continue
      const ind = indentOf(lines[i])
      lines[i] = lines[i].slice(0, ind) + '# ' + lines[i].slice(ind)
    }
    // deploy 块里还有别的字段就留着，否则连 `deploy:` 一起注释
    if (deployLine >= 0) {
      const rest = lines.slice(deployLine + 1, scan.end).some((l) => !isBlankOrComment(l))
      if (!rest) {
        lines[deployLine] = lines[deployLine].slice(0, indentOf(lines[deployLine])) + '# ' + lines[deployLine].slice(indentOf(lines[deployLine]))
      }
    }
    deployCommented = true
  }

  // 重新扫一遍：上面的注释已经改了行内容，但行号没变（只是加了 `# `），原位替换仍然对得上
  if (scan.restart) {
    const i = scan.restart.line
    const ind = ' '.repeat(scan.restart.indent)
    lines[i] = `${ind}restart: ${value}${scan.restart.comment ? `  ${scan.restart.comment}` : ''}`
    action = 'replaced'
    line = i
  } else {
    // 插在块内最后一个实义行之后；空块就紧跟 service 键
    let at = scan.line
    for (let i = scan.line + 1; i < scan.end; i++) {
      if (!isBlankOrComment(lines[i])) at = i
    }
    const ind = ' '.repeat(scan.keyIndent >= 0 ? scan.keyIndent : indentOf(lines[scan.line]) + 2)
    lines.splice(at + 1, 0, `${ind}restart: ${value}`)
    line = at
  }

  return { text: bom + lines.join(eol), action, line, deployCommented }
}

/** 找 deploy 键本身所在行（writeComposeRestart 里判断要不要连它一起注释） */
function findParentDeploy(lines: string[], scan: ServiceScan): number {
  if (!scan.deploy) return -1
  for (let i = scan.deploy.line; i > scan.line; i--) {
    if (isBlankOrComment(lines[i])) continue
    if (indentOf(lines[i]) < scan.deploy.indent && keyOf(lines[i]) === 'deploy') return i
  }
  return -1
}

/** 配置文件里这份 service 的现状，给界面显示用 */
export interface ComposeServiceState {
  found: boolean
  restart: string
  deployCondition: string
  deployMaxAttempts: string
  /** deploy.restart_policy 也声明了重启行为 —— 两处都写，必须提示 */
  hasDeployPolicy: boolean
}

export function readComposeServiceState(text: string, service: string): ComposeServiceState {
  const scan = scanComposeService(text, service)
  return {
    found: scan.found,
    restart: scan.restart?.value ?? '',
    deployCondition: scan.deploy?.condition ?? '',
    deployMaxAttempts: scan.deploy?.maxAttempts ?? '',
    hasDeployPolicy: !!scan.deploy
  }
}
