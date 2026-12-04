<script lang="ts">
/** 数据目录迁移、仓库配置、安装/重装三个流程共用同一条步骤条，口径必须一致 */
export interface FlowStep {
  key: string
  label: string
}
</script>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    steps: FlowStep[]
    /** 当前（或最后完成）的一步；不在 steps 里时退回第一步，避免主进程补发的 done/rollback 把进度打回去 */
    current: string
    /** '' = 进行中，'ok' = 全绿，'error' = 失败的那一步标红 */
    state: '' | 'ok' | 'error'
    /** 被跳过的步骤 key：灰显 + 标注「已跳过」 */
    skipped?: string[]
    log?: string[]
    logHeight?: number
  }>(),
  { skipped: () => [], log: () => [], logHeight: 150 }
)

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
onMounted(() => void nextTick(scrollToEnd))
</script>

<template>
  <div class="flow">
    <el-steps
      class="flow-steps"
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

    <pre
      v-if="log.length"
      ref="logEl"
      class="flow-log mono"
      :style="{ maxHeight: logHeight + 'px' }"
      @scroll="onLogScroll"
    >{{ log.join('\n') }}</pre>
  </div>
</template>

<style scoped>
.flow {
  margin: 14px 0 12px;
}
/* 步骤多的时候（重装 9 步）图标和字号都得收一档，否则标题会折行 */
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
.flow-steps :deep(.el-step__line) {
  top: 10px;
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
  white-space: pre-wrap;
  word-break: break-all;
  user-select: text;
}
</style>
