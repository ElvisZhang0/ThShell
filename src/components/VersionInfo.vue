<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { ComponentVersion, VersionComponent } from '../../electron/types'

/** 安装对话框的「版本信息」区：内置版本 vs 参考版本，只查不用。 */
const props = defineProps<{
  component: VersionComponent
  /** 内置那一行的状态标签 */
  selectedLabel?: string
  /** 内置那一行的左侧标题 */
  selectedKey?: string
  /** 「参考版本」那行的标题 */
  referenceKey?: string
  /** 参考版本就是安装目标时高亮，否则降为淡色参考 */
  referenceActive?: boolean
  /** 外部查到的来源最新版本；传了就替代本地版本目录的 latest */
  latestOverride?: string
  /** 正在查询来源最新版本时显示占位 */
  latestLoading?: boolean
  /** 来源标签：跟着下载来源走，而不是版本目录自己的出处 */
  originLabel?: string
  originKind?: 'official' | 'mirror' | 'bundled'
  /** 覆盖版本说明：Docker 装最新版时要说明校验方式，查不到来源时也用它显示具体原因 */
  noteOverride?: string
  /** 版本说明是失败原因时用警示色 */
  noteWarn?: boolean
  /** 底部提示：联网下载与内置同版本时讲清本次到底装哪个 */
  tipOverride?: string
}>()
const emit = defineEmits<{
  (e: 'catalog', item: ComponentVersion | null): void
}>()

const item = ref<ComponentVersion | null>(null)
const loading = ref(true)

watch(item, (v) => emit('catalog', v))

const label = computed(() => ({ docker: 'Docker Engine' })[props.component])

/** Docker 联网时由外部（目标机）查出当前来源的最新版；其余用本地版本目录 */
const shownLatest = computed(() =>
  props.latestOverride !== undefined ? props.latestOverride || '' : item.value?.latest || ''
)
const outdated = computed(
  () => !!shownLatest.value && !!item.value?.bundled && shownLatest.value !== item.value.bundled
)

/** 默认按版本目录自己的出处显示；Docker 联网时外部传当前下载来源，两处就一致了 */
const shownOrigin = computed(() => props.originKind || item.value?.origin || 'bundled')
const shownOriginLabel = computed(() =>
  props.originLabel ||
  (shownOrigin.value === 'official' ? '官方' : shownOrigin.value === 'mirror' ? '国内镜像站' : '离线')
)
function originClass() {
  return shownOrigin.value === 'official'
    ? 'official-tag'
    : shownOrigin.value === 'mirror'
      ? 'mirror-tag'
      : 'bundled-tag'
}

async function load() {
  loading.value = true
  try {
    const catalog = await window.api.version.catalog()
    item.value = catalog.items.find((v) => v.key === props.component) || null
  } catch {
    item.value = null
    emit('catalog', null)
  } finally {
    loading.value = false
  }
}

onMounted(load)
</script>

<template>
  <div v-if="!loading && item" class="ver-info">
    <div class="ver-title">版本信息</div>
    <div class="ver-row">
      <span class="ver-k">{{ selectedKey || '本次安装（内置）' }}</span>
      <span class="ver-v bundled">{{ item.bundled || '未知' }}</span>
      <span class="ver-tag bundled-tag">{{ selectedLabel || '实际使用' }}</span>
    </div>
    <div class="ver-row" :class="{ 'muted-row': !referenceActive }">
      <span class="ver-k">{{ referenceKey || '参考版本（不安装）' }}</span>
      <span v-if="shownLatest" class="ver-v" :class="referenceActive ? 'latest newer' : 'muted'">
        {{ shownLatest }}
      </span>
      <span v-else class="ver-v muted">{{ latestLoading ? '正在查询…' : '未获取到' }}</span>
      <span class="ver-tag" :class="originClass()">{{ shownOriginLabel }}</span>
    </div>
    <div class="ver-note" :class="{ 'ver-note-warn': noteWarn }">{{ noteOverride || item.note }}</div>
    <div v-if="tipOverride" class="ver-tip">{{ tipOverride }}</div>
    <div v-else-if="outdated" class="ver-tip">
      当前安装使用内置版本；上面的参考版本仅作对比。
    </div>
  </div>
</template>

<style scoped>
.ver-info {
  margin: 6px 0 14px;
  padding: 10px 12px;
  border: 1px solid var(--border-1);
  border-radius: 6px;
  background: var(--bg-2);
}
.ver-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-1);
  margin-bottom: 8px;
}
.ver-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 22px;
  font-size: 12px;
}
.ver-row.muted-row { opacity: 0.75; }
.ver-k {
  color: var(--text-3);
  min-width: 100px;
}
.ver-v {
  font-family: var(--font-mono, monospace);
  color: var(--text-1);
  font-weight: 600;
}
.ver-v.latest.newer {
  color: var(--accent, #409eff);
}
.ver-v.muted {
  color: var(--text-4);
  font-weight: 400;
}
.ver-tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 3px;
  color: var(--text-3);
  background: var(--bg-3);
}
.bundled-tag {
  color: #67c23a;
}
.official-tag {
  color: var(--accent, #409eff);
}
.mirror-tag {
  color: #e6a23c;
}
.ver-note {
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-4);
}
.ver-note.ver-note-warn {
  color: var(--warning, #e6a23c);
}
.ver-tip {
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-3);
}
</style>
