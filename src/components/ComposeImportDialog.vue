<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { InfoFilled, Upload } from '@element-plus/icons-vue'
import StepFlow, { type FlowStep } from './StepFlow.vue'
import type { DockerComposeImportResult, DockerComposeImportStep } from '../../electron/types'
import { cleanError } from '../stores/app'

/** 与 compose-import.ts 里 importComposeProject 的 emit 一一对应，顺序即执行顺序 */
const STEPS: FlowStep[] = [
  { key: 'upload', label: '上传归档' },
  { key: 'unpack', label: '解包检查' },
  { key: 'files', label: '还原文件' },
  { key: 'images', label: '导入镜像' },
  { key: 'start', label: '启动项目' },
  { key: 'verify', label: '校验容器' }
]

const props = defineProps<{
  modelValue: boolean
  sessionId: string
  localPath: string
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  /** 导入成功：父组件据此刷新 Compose 列表 */
  (e: 'imported', project: string): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})

/** 留空 = 沿用包内记录的原路径（bind 挂载多半按那个写的），包里也没有才 /opt/<项目名> */
const targetDir = ref('')
const busy = ref(false)
const currentStep = ref('')
const logLines = ref<string[]>([])
const state = ref<'ok' | 'error' | ''>('')
const result = ref<DockerComposeImportResult | null>(null)

let offStep: (() => void) | undefined

function subscribe() {
  offStep?.()
  offStep = window.api.docker.onComposeImportStep((p: DockerComposeImportStep) => {
    if (p.sessionId !== props.sessionId) return
    // 只认步骤条上的 key：主进程补发的收尾消息不该把进度打回第一格
    if (STEPS.some((s) => s.key === p.step)) currentStep.value = p.step
    logLines.value.push(p.message)
  })
}
onBeforeUnmount(() => offStep?.())

watch(
  () => props.modelValue,
  (open) => {
    if (!open) {
      offStep?.()
      offStep = undefined
      return
    }
    targetDir.value = ''
    busy.value = false
    currentStep.value = ''
    logLines.value = []
    state.value = ''
    result.value = null
    subscribe()
  }
)

const fileName = computed(() => props.localPath.split(/[\\/]/).pop() || props.localPath)
const done = computed(() => state.value === 'ok')

async function run() {
  if (busy.value || !props.sessionId || !props.localPath) return
  busy.value = true
  state.value = ''
  result.value = null
  logLines.value = []
  currentStep.value = ''
  try {
    const r = await window.api.docker.composeImport(props.sessionId, {
      localPath: props.localPath,
      targetDir: targetDir.value.trim()
    })
    result.value = r
    state.value = r.ok ? 'ok' : 'error'
    if (r.ok) {
      ElMessage.success(`Compose 项目 ${r.project} 已导入`)
      emit('imported', r.project)
    } else {
      ElMessage.error('导入失败，请查看步骤日志')
    }
  } catch (err) {
    const msg = cleanError(err)
    logLines.value.push(msg)
    state.value = 'error'
    ElMessage.error(msg.includes('\n') ? '导入失败，请查看步骤日志' : msg)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="导入 Compose 项目"
    width="620px"
    class="compose-import-dialog"
    :close-on-click-modal="false"
    :show-close="!busy"
  >
    <div class="ci-file">
      <el-icon class="ci-ic"><Upload /></el-icon>
      <el-tooltip :content="localPath" placement="top" :show-after="400">
        <span class="ci-name mono truncate">{{ fileName }}</span>
      </el-tooltip>
      <span class="ci-tag">.tar.gz</span>
    </div>

    <div class="ci-field">
      <label for="ci-target">安装目录</label>
      <div class="ci-col">
        <el-input
          id="ci-target"
          v-model="targetDir"
          size="small"
          placeholder="留空 = 沿用包内记录的原路径，没有则 /opt/<项目名>"
          :disabled="busy || done"
          @keyup.enter="run"
        />
        <div class="ci-tip">
          会先上传并解压，再把 compose 文件（含 .env）还原到这个目录；
          同名文件会被覆盖，目录里的其它内容不动。
        </div>
      </div>
    </div>

    <div class="ci-warn">
      <el-icon><InfoFilled /></el-icon>
      <span>
        包里带镜像时，导入后会自动加载镜像并按原项目名启动。目标机若已有同名项目，
        会重建同名容器（数据卷保留）；包里没有镜像则需要目标机能联网拉取。包里只有
        compose 文件与 .env，镜像构建用的 Dockerfile、其它挂载文件需要另外准备。
      </span>
    </div>

    <StepFlow
      v-if="busy || logLines.length"
      :steps="STEPS"
      :current="currentStep"
      :state="state"
      :log="logLines"
      :log-height="140"
    />

    <div v-if="result?.ok" class="ci-result ok">
      项目 {{ result.project }} 已启动 · {{ result.containers }} 个容器 · 文件在
      <span class="mono">{{ result.dir }}</span>
    </div>

    <template #footer>
      <template v-if="done">
        <el-button size="small" type="primary" @click="visible = false">完成</el-button>
      </template>
      <template v-else>
        <el-button size="small" :disabled="busy" @click="visible = false">取消</el-button>
        <el-button
          size="small"
          type="primary"
          :icon="Upload"
          :loading="busy"
          :disabled="busy || !sessionId"
          @click="run"
        >
          开始导入
        </el-button>
      </template>
    </template>
  </el-dialog>
</template>

<style scoped>
.ci-file {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--bg-panel-2);
  font-size: 12px;
}
.ci-ic {
  flex: none;
  color: var(--accent);
}
.ci-name {
  flex: 1;
  min-width: 0;
  color: var(--text-1);
  font-size: 11px;
}
.ci-tag {
  flex: none;
  padding: 0 6px;
  border-radius: 4px;
  border: 1px solid var(--border-soft);
  color: var(--text-3);
  font-size: 10px;
  line-height: 16px;
}
.ci-field {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-top: 12px;
  font-size: 12px;
}
.ci-field label {
  flex: none;
  width: 62px;
  padding-top: 6px;
  color: var(--text-3);
}
.ci-col {
  flex: 1;
  min-width: 0;
}
.ci-tip {
  margin-top: 4px;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.6;
}
.ci-warn {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin-top: 12px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--warning, #d48806) 28%, transparent);
  background: color-mix(in srgb, var(--warning, #d48806) 8%, transparent);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.7;
}
.ci-warn .el-icon {
  flex: none;
  margin-top: 2px;
  color: var(--warning, #d48806);
}
.ci-warn code {
  font-size: 11px;
  color: var(--accent);
}
.ci-result {
  margin-top: 12px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-soft);
  font-size: 12px;
}
.ci-result.ok {
  color: var(--success);
}
</style>
