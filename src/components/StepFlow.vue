<script lang="ts">
/** 数据目录迁移、仓库配置、安装/重装三个流程共用同一条步骤条，口径必须一致 */
export interface FlowStep {
  key: string
  label: string
}

/** 日志行：普通行直接给字符串；下载行带 fileKey + percent，进度贴在文件名后面 */
export interface FlowLogLine {
  message: string
  fileKey?: string
  percent?: number
  /** 已传 / 总量（字节）。大文件光看百分比不够，行尾要能写出「96 / 404 MB」 */
  bytes?: { sent: number; total: number }
  /** 失败行整行标红：安装日志里唯一必须一眼看到的就是它，不再单独开一块失败提示 */
  error?: boolean
}

/**
 * 把逐条回执压成日志行。同一个 fileKey 的多条进度更新覆盖同一行，
 * 否则每个百分比都会新起一行，把下载记录刷成几十条。
 * 一条回执都没发（预检就挂）时退回主进程的完整日志。
 */
export function mergeStepLog(
  steps: Array<{
    message: string
    fileKey?: string
    percent?: number
    bytes?: { sent: number; total: number }
    error?: boolean
  }>,
  fallback?: string
): FlowLogLine[] {
  if (!steps.length) {
    return fallback ? fallback.split('\n').filter(Boolean).map((message) => ({ message })) : []
  }
  const lines: FlowLogLine[] = []
  const byFile = new Map<string, number>()
  for (const s of steps) {
    const line: FlowLogLine = {
      message: s.message,
      fileKey: s.fileKey,
      percent: s.percent,
      bytes: s.bytes,
      error: s.error
    }
    if (s.fileKey) {
      const at = byFile.get(s.fileKey)
      if (at !== undefined) {
        lines[at] = line
        continue
      }
      byFile.set(s.fileKey, lines.length)
    }
    lines.push(line)
  }
  return lines
}

/**
 * installer 的失败原因统一是 `${行动}失败${detail ? '：'+detail : ''}`（见 docker-installer.ts 的 run / downloadWithProgress）。
 * 用「失败」紧跟冒号来认它，正好避开「安装失败，开始回滚…」这种过程说明 ——
 * 后者只是告诉你进入收尾，不是又出了一个新错，不该跟真正的失败原因一起标红。
 */
const FAILURE_REASON = /失败[:：]/

/**
 * 把一次流程的最终结果并进日志：失败原因作为最后几行、整行标红。
 *
 * 曾经是日志下面单开一块「安装失败：xxx」的红框，两块内容说的是一件事，
 * 还得上下对着看。现在失败就长在日志里。
 * 主进程返回的完整日志里，去掉步骤日志已经出现过的行，剩下的就是
 * 「xx失败：原因」「回滚：已恢复原状」这类失败上下文。
 */
export function finishStepLog(
  lines: FlowLogLine[],
  result: { ok: boolean; canceled?: boolean; log?: string } | null | undefined,
  canceledText = '已取消'
): FlowLogLine[] {
  if (!result) return lines
  if (result.canceled) return [...lines, { message: canceledText }]
  if (result.ok) return lines
  // result.log 是主进程的完整日志，形如：
  //   `[upload] 上传正式包 100%`      ← emit() 的步骤回执，已经通过 onStep 到 lines 了
  //   `启动…失败：Job for docker.service failed…`  ← 失败/回滚上下文，lines 里没有，要补
  // 步骤回执带 `[step]` 前缀，文本还会随进度更新（界面那行已是「上传正式包…已完成 100%」，
  // 日志里存的是最初 0% 那句），按内容比对永远对不上，会把旧步骤又红着追加一遍。
  // 所以：带前缀的一律跳过，只补不带前缀的失败原因 / 回滚结果 / 预检说明。
  const seen = new Set(lines.map((l) => l.message.trim()))
  const extra: FlowLogLine[] = []
  for (const raw of (result.log || '').split('\n')) {
    const s = raw.trim()
    if (!s || /^\[[^\]]*\]/.test(s)) continue
    if (!seen.has(s)) {
      // 只有「xx失败：原因」这种才标红；「安装失败，开始回滚…」「已移除本次新建的
      // daemon.json」是回滚收尾记录，不是新的失败，跟着一起红会淹没真正的原因行。
      extra.push({ message: s, error: FAILURE_REASON.test(s) })
      seen.add(s) // result.log 自身可能有重复行，只留第一条
    }
  }
  // 失败原因行来自 onStep，早在 lines 里了，得在这里补上标红，不能只靠 result.log 那几行
  return [
    ...lines.map((l) => (FAILURE_REASON.test(l.message) ? { ...l, error: true } : l)),
    ...extra
  ]
}
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    steps: FlowStep[]
    /** 当前（或最后完成）的一步；不在 steps 里时退回第一步，避免主进程补发的 done/rollback 把进度打回去 */
    current: string
    /** '' = 进行中，'ok' = 全绿，'error' = 失败的那一步标红 */
    state: '' | 'ok' | 'error'
    /** 被跳过的步骤 key：灰显 + 标注「已跳过」 */
    skipped?: string[]
    /** 日志行。传 FlowLogLine[] 时下载进度贴在该行文件名后；传 string[] 是普通日志 */
    log?: (string | FlowLogLine)[]
    logHeight?: number
  }>(),
  { skipped: () => [], log: () => [], logHeight: 150 }
)

/** 把 string 行归一成对象，模板里统一按行取 message / percent / error */
const logLines = computed(() =>
  props.log.map((l) =>
    typeof l === 'string' ? { message: l, percent: undefined, error: undefined } : l
  )
)

/**
 * 字节格式化。传到一半的镜像包按 MB 显示就够（1GB 用 GB，几十 KB 用 KB），
 * 不保留小数以外的精度：进度条本身就是粗粒度的，写 96.37MB 是假精确。
 */
function fmtBytes(n: number): string {
  if (!n) return '0 MB'
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

const index = computed(() => props.steps.findIndex((s) => s.key === props.current))
/** 全部跑完时给 steps.length，最后一步才会变成绿勾（否则它停在「进行中」） */
const active = computed(() => {
  if (props.state === 'ok') return props.steps.length
  return index.value < 0 ? 0 : index.value
})

/**
 * 只有真的走到某一步才标红。一步都没发出去就失败了（比如 IPC 序列化报错），
 * 把第一步打成红叉是误导 —— 那一步压根没执行。
 */
const markError = computed(() => props.state === 'error' && index.value >= 0)

function stepStatus(i: number): 'error' | undefined {
  return markError.value && i === index.value ? 'error' : undefined
}

/**
 * 日志自动跟到底部。
 * 只管「新行进来」这一个动作：不看 reference（调用方是往同一个数组里 push，引用不变），
 * 盯 length 最稳。用户手动往上翻时不再抢滚动条，否则想看前面几行会被立刻拽回去。
 */
const logEl = ref<HTMLElement | null>(null)
const stick = ref(true)

function onLogScroll() {
  const el = logEl.value
  if (!el) return
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}

function scrollToEnd() {
  const el = logEl.value
  if (el) el.scrollTop = el.scrollHeight
}

watch(
  () => props.log.length,
  async (len, prev) => {
    // 换了一轮（清空重跑）时重新贴底
    if (len < prev) stick.value = true
    if (!stick.value) return
    await nextTick()
    scrollToEnd()
  }
)
// 打开时日志可能已经有内容（比如上一轮的结果没清），先贴一次底
onMounted(() => {
  void nextTick(scrollToEnd)
  window.addEventListener('keydown', onKeydown, true)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))

/**
 * 应用菜单被摘掉了（setApplicationMenu(null)），不能指望系统默认键盘行为：
 * - Ctrl+A 默认作用于整个文档，会把侧栏会话名、会话卡片、步骤标题一起选中，
 *   复制出来连界面文案都有（截图里红框那两处「210」就是这么被圈进去的）；
 * - Ctrl+C 也不保证把选区送进剪贴板。
 * 跟 Docker 容器日志 / 服务日志 / 文件日志三个面板保持同一套口径：
 * Ctrl+A 只圈日志区，Ctrl+C 有日志区选区时自己写剪贴板。
 */
function logSelectionActive(): boolean {
  const el = logEl.value
  if (!el) return false
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.toString()) return false
  return (
    (!!sel.anchorNode && el.contains(sel.anchorNode)) ||
    (!!sel.focusNode && el.contains(sel.focusNode))
  )
}

function onKeydown(event: KeyboardEvent) {
  const el = logEl.value
  // 日志区没渲染（还没开始）或已被隐藏时不接管，交给别的面板
  if (!el || el.getClientRects().length === 0) return
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return
  const key = event.key.toLowerCase()
  if (key !== 'a' && key !== 'c') return
  // 输入框 / 可编辑区里不抢（另有全选语义）
  const target = event.target instanceof HTMLElement ? event.target : null
  if (
    target &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  ) {
    return
  }
  if (key === 'a') {
    event.preventDefault()
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    return
  }
  // Ctrl+C：只接日志区里的选区，别抢弹窗里其它文字（比如告警文案）
  if (!logSelectionActive()) return
  const text = window.getSelection()?.toString() ?? ''
  if (!text) return
  event.preventDefault()
  void window.api.clipboard.write(text).catch(() => {})
}
</script>

<template>
  <div class="flow">
    <el-steps
      class="flow-steps"
      :class="{ 'flow-steps--dense': steps.length > 9 }"
      :active="active"
      :process-status="markError ? 'error' : 'process'"
      finish-status="success"
      align-center
    >
      <el-step
        v-for="(s, i) in steps"
        :key="s.key"
        :title="s.label"
        :status="stepStatus(i)"
        :class="{ 'is-skipped': skipped.includes(s.key) }"
      >
        <!-- 始终给 description 占位：有的步骤有说明有的没有，高度不一致会让图标上下错位 -->
        <template #description>
          <span class="flow-desc">{{ skipped.includes(s.key) ? '已跳过' : '' }}</span>
        </template>
      </el-step>
    </el-steps>

    <div
      v-if="logLines.length"
      ref="logEl"
      class="flow-log mono"
      :style="{ maxHeight: logHeight + 'px' }"
      @scroll="onLogScroll"
    >
      <div v-for="(line, i) in logLines" :key="i" class="log-row" :class="{ 'log-row--error': line.error }">
        <span>{{ line.message }}</span>
        <template v-if="line.percent !== undefined">
          <el-progress
            class="log-bar"
            :percentage="line.percent"
            :stroke-width="6"
            :show-text="false"
          />
          <span v-if="line.bytes" class="log-size">
            {{ fmtBytes(line.bytes.sent) }} / {{ fmtBytes(line.bytes.total) }}
          </span>
          <span class="log-pct">{{ line.percent }}%</span>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.flow {
  margin: 14px 0 12px;
}
/* 步骤多的时候图标和字号都得收一档，否则标题会折行 */
.flow-steps :deep(.el-step__icon) {
  width: 20px;
  height: 20px;
  font-size: 11px;
}
.flow-steps :deep(.el-step__title) {
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
}
/* 10 步以上（如集群安装 14 步）弹窗里每格只有 40px 出头，
   不换行就会互相压字——允许折行并再收一档字号，标题竖排两行 */
.flow-steps--dense :deep(.el-step__icon) {
  width: 18px;
  height: 18px;
  font-size: 10px;
}
.flow-steps--dense :deep(.el-step__title) {
  font-size: 10px;
  line-height: 13px;
  white-space: normal;
  word-break: break-all;
}
.flow-steps :deep(.el-step__line) {
  top: 10px;
}
.flow-steps--dense :deep(.el-step__line) {
  top: 9px;
}
.flow-steps :deep(.el-step__description) {
  min-height: 14px;
  font-size: 10px;
  line-height: 14px;
}
.flow-desc {
  color: var(--text-3);
}
/* 跳过的那一步没执行，别让它跟着变成绿勾：颜色压下去，「已跳过」说明在下面 */
.flow-steps :deep(.is-skipped .el-step__head),
.flow-steps :deep(.is-skipped .el-step__title) {
  opacity: 0.45;
}
.flow-log {
  max-height: 150px;
  margin: 10px 0 0;
  padding: 9px 11px;
  overflow: auto;
  border-radius: 6px;
  background: var(--bg-base);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.6;
  word-break: break-all;
  user-select: text;
}
/* 每个日志项独占一行：下载项的文件名后面紧跟进度条和百分比 */
.log-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 18px;
}
/* 失败行整行标红。不写背景色：日志是滚动的，一块红底会把上下行都推得看不清 */
.log-row--error {
  color: var(--danger);
  font-weight: 600;
}
.log-bar {
  /* 行尾多了「已传 / 总量」两段数字，进度条让出宽度，否则长标题会被挤到换行 */
  flex: 0 0 64px;
  width: 64px;
}
/* 数字等宽：96 → 104 时文字不左右跳，进度条的观感才稳 */
.log-size {
  flex: 0 0 auto;
  min-width: 96px;
  color: var(--text-3);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
}
.log-pct {
  flex: 0 0 30px;
  color: var(--accent, #409eff);
  text-align: right;
}
</style>
