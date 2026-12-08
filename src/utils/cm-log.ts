import type { Extension, Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { clsToClass, detectLogFormat, logRowLevel, tokenizeLogLine, type LogFormat } from './log-format'

/**
 * 日志高亮：把 `log-format.ts` 切出来的分段变成 CodeMirror 的装饰。
 *
 * 不用 `StreamLanguage` 的原因：那套要走 token 名 → tag 的映射表，
 * 想加一个"整行标红"还是得回到装饰层；既然装饰层必须写，就别维护两套映射。
 *
 * 性能：只处理 `view.visibleRanges`。日志上限 5000 行，但屏幕里永远只有几十行，
 * 所以每次滚动重建装饰的代价是几十行切词，不是 5000 行。
 */

/** 超长单行（被打成一行的大 JSON）不值得切：正则跑一遍几十万字符，画面也不会有变化 */
const MAX_LINE = 20000

const decoCache = new Map<string, Decoration>()
function markFor(cls: string): Decoration {
  let d = decoCache.get(cls)
  if (!d) {
    d = Decoration.mark({ class: clsToClass(cls) })
    decoCache.set(cls, d)
  }
  return d
}

const rowDeco = {
  'row-err': Decoration.line({ class: 'lg-row lg-row-err' }),
  'row-warn': Decoration.line({ class: 'lg-row lg-row-warn' })
}

/** 格式按整篇判断一次即可；但要跟着文档变（自动刷新会整段换内容） */
function formatOf(view: EditorView): LogFormat {
  const doc = view.state.doc
  const total = doc.lines
  const tail: string[] = []
  for (let i = total; i >= 1 && tail.length < 12; i -= 1) {
    const text = doc.line(i).text
    if (text.trim()) tail.push(text)
  }
  return detectLogFormat(tail)
}

function buildSet(view: EditorView): DecorationSet {
  const { doc } = view.state
  const format = formatOf(view)
  const out: Range<Decoration>[] = []

  for (const range of view.visibleRanges) {
    const first = doc.lineAt(range.from).number
    const last = doc.lineAt(Math.min(range.to, doc.length)).number
    for (let n = first; n <= last; n += 1) {
      const line = doc.line(n)
      const text = line.text
      const row = logRowLevel(text)
      if (row) out.push(rowDeco[row].range(line.from))

      if (!text || text.length > MAX_LINE) continue
      let pos = line.from
      for (const part of tokenizeLogLine(text, format)) {
        const end = pos + part.text.length
        // 零宽分段会让 RangeSet 报错（同位置空区间），一律跳过
        if (part.cls && end > pos) out.push(markFor(part.cls).range(pos, end))
        pos = end
      }
    }
  }
  // 第二个参数 sort：行装饰(空区间)和行内装饰(区间)混在一起，
  // 手工保证顺序太脆（同一 from 上有两种），交给 RangeSet 自己排
  return Decoration.set(out, true)
}

class LogHighlight {
  decorations: DecorationSet
  constructor(view: EditorView) {
    this.decorations = buildSet(view)
  }
  update(update: ViewUpdate): void {
    if (update.docChanged || update.viewportChanged) {
      this.decorations = buildSet(update.view)
    }
  }
}

export function logHighlight(): Extension {
  return ViewPlugin.fromClass(LogHighlight, {
    decorations: (v: LogHighlight) => v.decorations
  })
}
