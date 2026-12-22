/**
 * 日志行的词法着色 —— 纯函数，不碰 DOM，也不依赖 CodeMirror。
 *
 * 两个日志查看器共用这一份：
 * - 文件日志（CodeEditor，只读）→ 由 `cm-log.ts` 转成 CodeMirror 装饰
 * - 容器日志（DockerPanel 里的 <pre>）→ 转成带 span 的 HTML
 * 拆成两层是因为两份渲染方式差得远，但"哪段是时间、哪段是级别"必须一致，
 * 否则同一个容器名在两个窗口里颜色不同，看着像两个应用的。
 *
 * 设计原则：**认不出来就不着色**。错误的高亮比没有高亮更碍事 ——
 * 和 `CodeEditor.languageFor()` 里那条注释是同一个立场。
 */

export type LogFormat = 'docker' | 'syslog' | 'nginx' | 'jsonl' | 'logback' | 'plain'

/** 一段带样式的文字。cls 为空表示不着色 */
export interface LogPart {
  text: string
  cls?: LogCls
}

export type LogCls =
  | 'ts' // 时间戳
  | 'lvl lvl-err'
  | 'lvl lvl-warn'
  | 'lvl lvl-info'
  | 'lvl lvl-debug'
  | 'host' // 主机名 / 线程名 / 进程名
  | 'pid' // [1234]
  | 'dim' // 主机名这种"每行都有、但不用看"的坐标
  | 'ip'
  | 'num'
  | 'str'
  | 'key'
  | 'url'
  | 'stack' // 堆栈行 / at xxx(Yyy.java:12)
  | 'kw' // json 的 true / false / null

/** 整行该用什么底色。只有 error / warn 值得整行标出来，其余保持素净 */
export type LogRow = '' | 'row-err' | 'row-warn'

const LEVEL_ERR = /^(ERROR|ERR|FATAL|SEVERE|CRIT|CRITICAL|PANIC|ALERT|EMERG)$/
const LEVEL_WARN = /^(WARN|WARNING)$/
const LEVEL_DEBUG = /^(TRACE|DEBUG|VERBOSE)$/

function levelCls(word: string): LogCls {
  const w = word.toUpperCase()
  if (LEVEL_ERR.test(w)) return 'lvl lvl-err'
  if (LEVEL_WARN.test(w)) return 'lvl lvl-warn'
  if (LEVEL_DEBUG.test(w)) return 'lvl lvl-debug'
  return 'lvl lvl-info'
}

/* ------------------------------------------------------------------ *
 * 行首的定型部分：时间、主机、进程、级别
 * ------------------------------------------------------------------ */

/** RFC3339 带 T：`2026-12-07T06:53:42.459120384Z`（docker logs --timestamps 的默认形态） */
const RE_RFC3339 = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)(?=\s|$)/
/** syslog：`Dec  7 15:39:01 web-01 sshd[1234]: ...` */
const RE_SYSLOG = /^([A-Z][a-z]{2}\s{1,2}\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+(\S+)\s+([\w./@-]+)(?:\[(\d+)\])?(:)?\s*/
/** nginx access：`1.2.3.4 - - [07/Dec/2026:15:39:01 +0800] "GET / HTTP/1.1" 200 123` */
const RE_NGINX = /^(\S+)\s+(\S+)\s+(\S+)\s+\[([^\]]+)\]\s+"([^"]*)"\s+(\S+)\s+(\S+)/
/** logback / log4j2：`2026-12-07 15:39:01.123 [main] INFO  c.x.Y - msg` */
const RE_LOGBACK = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,3})?)\s+(?:\[([^\]]*)\]\s+)?([A-Z][A-Z]{2,8})(?=[\s:]|$)\s*/

/** 行内通用：URL / 堆栈帧 / 引号串 / IPv4[:port] / 带单位数量 / 数字 */
const RE_BODY =
  /(https?:\/\/[^\s"'<>)\]]+)|(\bat\s+[\w$.<>]+\([^)\s]*\))|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b)|(\b\d+(?:\.\d+)?(?:ms|µs|us|ns|TB|GB|MB|KB|KiB|MiB|GiB|B|%)\b)|(\b\d+\.\d+\b|\b\d+\b)/g

/** JSON 行：`{"level":"error","msg":"...","n":3}` */
const RE_JSON = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g

/** 消息体里出现的级别词也着色（`... INFO  started` 这种把级别写在正文里的） */
const RE_LEVEL_WORD =
  /\b(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|SEVERE|CRITICAL|CRIT|PANIC|VERBOSE)\b/g

/** 把一段纯文本按行内规则切碎 */
function bodyParts(text: string): LogPart[] {
  if (!text) return []
  const parts: LogPart[] = []
  let last = 0
  RE_BODY.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = RE_BODY.exec(text))) {
    if (m[0].length === 0) {
      RE_BODY.lastIndex += 1
      continue
    }
    if (m.index > last) parts.push({ text: text.slice(last, m.index) })
    const cls: LogCls = m[1] ? 'url' : m[2] ? 'stack' : m[3] ? 'str' : m[4] ? 'ip' : 'num'
    parts.push({ text: m[0], cls })
    last = m.index + m[0].length
  }
  if (last < text.length) parts.push({ text: text.slice(last) })
  return parts
}

/** 在未着色的碎片里再找一遍级别词 */
function levelInBody(parts: LogPart[]): LogPart[] {
  const out: LogPart[] = []
  for (const p of parts) {
    if (p.cls || !p.text) {
      out.push(p)
      continue
    }
    let last = 0
    RE_LEVEL_WORD.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = RE_LEVEL_WORD.exec(p.text))) {
      if (m.index > last) out.push({ text: p.text.slice(last, m.index) })
      out.push({ text: m[0], cls: levelCls(m[0]) })
      last = m.index + m[0].length
    }
    if (last === 0) out.push(p)
    else if (last < p.text.length) out.push({ text: p.text.slice(last) })
  }
  return out
}

function jsonParts(text: string): LogPart[] {
  const parts: LogPart[] = []
  let last = 0
  RE_JSON.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = RE_JSON.exec(text))) {
    if (m[0].length === 0) {
      RE_JSON.lastIndex += 1
      continue
    }
    if (m.index > last) parts.push({ text: text.slice(last, m.index) })
    const cls: LogCls = m[2] ? 'key' : m[1] ? 'str' : m[4] ? 'kw' : 'num'
    parts.push({ text: m[0], cls })
    last = m.index + m[0].length
  }
  if (last < text.length) parts.push({ text: text.slice(last) })
  return parts
}

/**
 * 行首逐段取词：按给定顺序在行里依次定位若干**字面片段**，中间夹的东西原样保留，
 * 返回切好的前缀和"前缀之后剩下的正文"。
 *
 * 用游标而不是 `indexOf` 从头找：`sshd` 这种词在消息体里也会出现，
 * 从头找会把后面那处当成行首的进程名，整行错位。
 */
function splitPrefix(line: string, specs: Array<[string, LogCls?]>): [LogPart[], string] {
  const out: LogPart[] = []
  let i = 0
  for (const [want, cls] of specs) {
    if (!want) continue
    const at = line.indexOf(want, i)
    if (at < 0) break
    if (at > i) out.push({ text: line.slice(i, at) })
    out.push({ text: want, cls })
    i = at + want.length
  }
  return [out, line.slice(i)]
}

/** 正文（时间前缀之后的部分）：JSON 走 json，其余走通用规则 */
function bodyOf(text: string): LogPart[] {
  return text.trimStart().startsWith('{') ? jsonParts(text) : levelInBody(bodyParts(text))
}

/**
 * 猜格式。只读最后十几行：日志格式由"哪台机器上哪个程序写的"决定，不会一行一变；
 * 万一两种进程混写一个文件，按占多数的那种上色，少数派最多不上色。
 */
export function detectLogFormat(lines: string[]): LogFormat {
  // 只取最后 12 个非空行。原来 filter 整个数组再 slice(-12) 是 O(n)：
  // 实时日志每次追加都触发这个 computed，几万行时白白全扫一遍。
  // 从尾部倒着扫，凑够 12 个就停，语义一致但降到 O(12)。
  const sample: string[] = []
  for (let i = lines.length - 1; i >= 0 && sample.length < 12; i--) {
    const l = lines[i]
    if (l && l.trim()) sample.push(l)
  }
  if (!sample.length) return 'plain'
  sample.reverse()
  const vote = { nginx: 0, docker: 0, syslog: 0, logback: 0, jsonl: 0 }
  for (const raw of sample) {
    const t = raw.trim()
    if (RE_NGINX.test(t) && /"[A-Z]+ \S+/.test(t)) vote.nginx += 1
    else if (RE_RFC3339.test(t)) vote.docker += 1
    else if (RE_SYSLOG.test(t)) vote.syslog += 1
    else if (RE_LOGBACK.test(t)) vote.logback += 1
    else if (t.startsWith('{') && t.endsWith('}')) vote.jsonl += 1
  }
  const ranked = (Object.entries(vote) as Array<[LogFormat, number]>).sort((a, b) => b[1] - a[1])
  const [best, count] = ranked[0]
  // 不到一半就认不出：宁可素净，也不要一半红一半黑。
  // 只有一两行时按 1 算 —— 容器日志刚启动就一两行，这时也该上色
  if (count < Math.max(1, Math.ceil(sample.length * 0.5))) return 'plain'
  return best
}

/** 这一行是 ERROR / WARN 吗（只认大写，避免正文里 "error count" 这种被当成错误行） */
export function logRowLevel(line: string): LogRow {
  const head = line.slice(0, 200)
  if (
    /(?:^|[\s[(])(?:ERROR|ERR|FATAL|SEVERE|CRIT|CRITICAL|PANIC|ALERT|EMERG)(?=$|[\s\]:,)])/.test(head)
  ) {
    return 'row-err'
  }
  if (/(?:^|[\s[(])(?:WARN|WARNING)(?=$|[\s\]:,)])/.test(head)) return 'row-warn'
  // JSON 行 / 结构化日志：`"level":"error"`、`severity=critical`
  if (/"(?:level|severity|lvl)"\s*:\s*"(?:error|fatal|crit|critical|panic)"/i.test(head)) return 'row-err'
  if (/"(?:level|severity|lvl)"\s*:\s*"(?:warn|warning)"/i.test(head)) return 'row-warn'
  // 全小写的流行写法：`[error]` / `level=error`
  if (/\[(?:error|fatal|crit)\]|level=(?:error|fatal|crit)/i.test(head)) return 'row-err'
  if (/\[(?:warn|warning)\]|level=(?:warn|warning)/i.test(head)) return 'row-warn'
  return ''
}

/**
 * 把一行日志切成分段。
 * 不变量：`parts.map(p => p.text).join('') === line` —— 着色只加壳，一个字都不能丢。
 */
export function tokenizeLogLine(line: string, format: LogFormat): LogPart[] {
  if (!line) return []
  // 缩进单独留出来：堆栈行的缩进是它的语感，不能被 trim 掉
  const indent = line.slice(0, line.length - line.trimStart().length)
  const head = line.slice(indent.length)
  const lead: LogPart[] = indent ? [{ text: indent }] : []

  if (format === 'nginx') {
    const m = RE_NGINX.exec(head)
    if (m) {
      const code = Number(m[6])
      const statusCls: LogCls = code >= 500 ? 'lvl lvl-err' : code >= 400 ? 'lvl lvl-warn' : 'num'
      const [prefix, rest] = splitPrefix(head, [
        [m[1], 'ip'],
        [`[${m[4]}]`, 'ts'],
        [`"${m[5]}"`, 'url'],
        [m[6], statusCls],
        [m[7], 'num']
      ])
      // 剩下的 referer / UA 是带引号的，交给通用规则（引号串会被着色）
      return lead.concat(prefix, rest ? levelInBody(bodyParts(rest)) : [])
    }
    return lead.concat(levelInBody(bodyParts(head)))
  }

  if (format === 'docker') {
    // docker 只加了个时间前缀，正文可能是 logback / json / 纯文本，再按正文处理一遍
    const m = RE_RFC3339.exec(head)
    if (m) return lead.concat([{ text: m[1], cls: 'ts' }], bodyOf(head.slice(m[1].length)))
    return lead.concat(levelInBody(bodyParts(head)))
  }

  if (format === 'syslog') {
    const m = RE_SYSLOG.exec(head)
    if (m) {
      const specs: Array<[string, LogCls?]> = [
        [m[1], 'ts'],
        [m[2], 'dim'],
        [m[3], 'host']
      ]
      if (m[4]) specs.push([`[${m[4]}]`, 'pid'])
      if (m[5]) specs.push([m[5]])
      const [prefix, rest] = splitPrefix(head, specs)
      return lead.concat(prefix, bodyOf(rest))
    }
    return lead.concat(levelInBody(bodyParts(head)))
  }

  if (format === 'logback') {
    const m = RE_LOGBACK.exec(head)
    if (m) {
      const specs: Array<[string, LogCls?]> = [[m[1], 'ts']]
      if (m[2]) specs.push([`[${m[2]}]`, 'host'])
      specs.push([m[3], levelCls(m[3])])
      const [prefix, rest] = splitPrefix(head, specs)
      return lead.concat(prefix, bodyOf(rest))
    }
    return lead.concat(levelInBody(bodyParts(head)))
  }

  if (format === 'jsonl') {
    return lead.concat(head.trim().startsWith('{') ? jsonParts(head) : levelInBody(bodyParts(head)))
  }

  // plain：只把堆栈行和级别上色，其余一律不动
  if (/^at\s/.test(head)) return lead.concat([{ text: head, cls: 'stack' }])
  return lead.concat(levelInBody(bodyParts(head)))
}

/** 转义。跳过这一步就等于把日志当 HTML 渲染，绝不能省 */
export function escapeLogHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function clsToClass(cls?: string): string {
  return cls ? 'lg-' + cls.replace(/\s+/g, ' lg-') : ''
}

/**
 * 行 → HTML。`wrap` 用来在每段落里再包一层（搜索命中的 <mark>），
 * 这样着色和命中标记能叠在一起，命中不会把颜色冲掉。
 */
export function logLineHtml(
  line: string,
  format: LogFormat,
  wrap?: (text: string, cls?: LogCls) => string
): string {
  const parts = tokenizeLogLine(line, format)
  if (!parts.length) return ''
  return parts
    .map((p) => {
      const inner = wrap ? wrap(p.text, p.cls) : escapeLogHtml(p.text)
      return p.cls ? `<span class="${clsToClass(p.cls)}">${inner}</span>` : inner
    })
    .join('')
}
