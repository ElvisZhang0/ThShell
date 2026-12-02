<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import type { DockerDataRootStep } from '../../electron/types'

const props = defineProps<{
  modelValue: boolean
  sessionId: string
  currentRoot: string
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  (e: 'changed'): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})

const STEPS = [
  { key: 'check', label: '检查权限与路径' },
  { key: 'backup', label: '备份 daemon.json' },
  { key: 'stop', label: '停止 Docker 服务' },
  { key: 'migrate', label: '迁移数据目录' },
  { key: 'write', label: '写入配置' },
  { key: 'start', label: '启动 Docker 服务' },
  { key: 'verify', label: '校验结果' }
]

const newRoot = ref('')
const migrate = ref(true)
const ack = ref(false)
const busy = ref(false)
const currentStep = ref('')
const logLines = ref<string[]>([])
const state = ref<'ok' | 'error' | ''>('')

let offStep: (() => void) | undefined

onMounted(() => {
  // 多个连接同时在操作时不串台：只收本会话的回执
  offStep = window.api.docker.onDataRootStep((p: DockerDataRootStep) => {
    if (p.sessionId !== props.sessionId) return
    currentStep.value = p.step
    logLines.value.push(p.message)
  })
})
onBeforeUnmount(() => offStep?.())

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    newRoot.value = ''
    migrate.value = true
    ack.value = false
    busy.value = false
    currentStep.value = ''
    logLines.value = []
    state.value = ''
  }
)

const stepIndex = computed(() => STEPS.findIndex((s) => s.key === currentStep.value))
const canSubmit = computed(() => !!newRoot.value.trim() && ack.value && !busy.value)

async function apply() {
  if (!canSubmit.value) return
  busy.value = true
  state.value = ''
  logLines.value = []
  currentStep.value = ''
  try {
    const res = await window.api.docker.dataRoot(props.sessionId, {
      newRoot: newRoot.value.trim(),
      migrate: migrate.value
    })
    // 逐行回执之外，把主进程最终日志也放进来（含失败原因与回滚结果）
    logLines.value = res.log.split('\n').filter(Boolean)
    state.value = res.ok ? 'ok' : 'error'
    if (res.ok) {
      ElMessage.success('Docker 数据目录已修改')
      emit('changed')
    } else {
      ElMessage.error('修改失败，请查看执行日志')
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logLines.value.push(message)
    state.value = 'error'
    ElMessage.error(message)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <el-dialog v-model="visible" title="修改 Docker 数据目录" width="570px" class="dataroot-dialog">
    <div class="dr-head">
      <span class="k">当前数据目录</span>
      <span class="v mono truncate" :title="currentRoot">{{ currentRoot || '—' }}</span>
    </div>

    <div class="dr-field">
      <label for="dr-new-root">新数据目录</label>
      <div class="input-col">
        <el-input
          id="dr-new-root"
          v-model="newRoot"
          size="small"
          placeholder="如 /data/docker 或 /mnt/disk2/docker"
          :disabled="busy"
        />
        <div class="dr-tip">必须是绝对路径、目标目录不能已有数据。旧目录不会被删除。</div>
      </div>
    </div>

    <el-checkbox v-model="migrate" size="small" :disabled="busy">
      把现有镜像、容器、卷迁移到新目录（推荐）
    </el-checkbox>

    <div class="dr-warn">
      执行期间会停止 Docker 服务，容器短暂不可用；大目录迁移可能要几分钟。
      若任一步失败，会自动恢复 daemon.json 备份并重新启动服务。
    </div>

    <ol v-if="busy || logLines.length" class="dr-steps">
      <li
        v-for="(s, i) in STEPS"
        :key="s.key"
        :class="{
          done: state === 'ok' || (stepIndex >= 0 && i < stepIndex),
          active: busy && i === stepIndex,
          skipped: s.key === 'migrate' && !migrate
        }"
      >
        {{ s.label }}
        <span v-if="s.key === 'migrate' && !migrate" class="skip-note">已跳过</span>
      </li>
    </ol>

    <pre v-if="logLines.length" class="dr-log mono">{{ logLines.join('\n') }}</pre>

    <div class="dr-footer">
      <el-checkbox v-model="ack" size="small" :disabled="busy">
        我已了解该操作会重启 Docker 服务
      </el-checkbox>
      <div class="grow" />
      <el-button size="small" :disabled="busy" @click="visible = false">取消</el-button>
      <el-button size="small" type="primary" :loading="busy" :disabled="!canSubmit" @click="apply">
        开始修改
      </el-button>
    </div>
  </el-dialog>
</template>

<style scoped>
.dr-head,
.dr-field {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
  font-size: 12px;
}
.dr-head .k,
.dr-field label {
  flex: none;
  width: 88px;
  color: var(--text-3);
}
.dr-head .v {
  flex: 1;
  color: var(--text-1);
}
.dr-field {
  align-items: flex-start;
}
.dr-field label {
  padding-top: 6px;
}
.dr-field .input-col {
  flex: 1;
  min-width: 0;
}
.dr-tip {
  margin-top: 4px;
  color: var(--text-3);
  font-size: 11px;
}
.dr-warn {
  margin: 12px 0;
  padding: 9px 11px;
  border: 1px solid color-mix(in srgb, var(--warning, #d48806) 30%, transparent);
  border-radius: 6px;
  background: color-mix(in srgb, var(--warning, #d48806) 8%, transparent);
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}
.dr-steps {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 5px;
  margin: 12px 0;
  padding: 0;
  list-style: none;
}
.dr-steps li {
  padding: 5px 7px;
  border: 1px solid var(--border-soft);
  border-radius: 5px;
  color: var(--text-3);
  font-size: 11px;
  white-space: nowrap;
}
.dr-steps li.done {
  border-color: color-mix(in srgb, var(--success) 35%, transparent);
  color: var(--success);
}
.dr-steps li.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}
.dr-steps li.skipped {
  opacity: 0.5;
}
.skip-note {
  margin-left: 3px;
  font-size: 10px;
}
.dr-log {
  max-height: 150px;
  margin: 0 0 12px;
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
.dr-footer {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dr-footer .grow {
  flex: 1;
}
</style>
