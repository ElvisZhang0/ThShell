<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { cleanError } from '../stores/app'
import type { DockerRegistryConfig, DockerRegistryConfigStep } from '../../electron/types'

const props = defineProps<{
  modelValue: boolean
  sessionId: string
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  (e: 'changed'): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})

/** 正在编辑的两个列表；一一对应 daemon.json 的 registry-mirrors / insecure-registries */
const mirrors = ref<string[]>([])
const insecure = ref<string[]>([])
const mirrorInput = ref('')
const insecureInput = ref('')
const restart = ref(true)
const ack = ref(false)
const busy = ref(false)
const loading = ref(false)
const currentStep = ref('')
const logLines = ref<string[]>([])
const state = ref<'ok' | 'error' | ''>('')

let offStep: (() => void) | undefined

onMounted(() => {
  offStep = window.api.docker.onRegistryConfigStep((p: DockerRegistryConfigStep) => {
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
    mirrors.value = []
    insecure.value = []
    mirrorInput.value = ''
    insecureInput.value = ''
    restart.value = true
    ack.value = false
    busy.value = false
    currentStep.value = ''
    logLines.value = []
    state.value = ''
    void load()
  }
)

async function load() {
  if (!props.sessionId) return
  loading.value = true
  try {
    const cfg: DockerRegistryConfig = await window.api.docker.registryConfigRead(props.sessionId)
    mirrors.value = [...cfg.mirrors]
    insecure.value = [...cfg.insecure]
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    loading.value = false
  }
}

function addMirror() {
  const v = mirrorInput.value.trim()
  if (!v || mirrors.value.includes(v)) return
  mirrors.value.push(v)
  mirrorInput.value = ''
}
function addInsecure() {
  const v = insecureInput.value.trim()
  if (!v || insecure.value.includes(v)) return
  insecure.value.push(v)
  insecureInput.value = ''
}
function dropMirror(i: number) {
  mirrors.value.splice(i, 1)
}
function dropInsecure(i: number) {
  insecure.value.splice(i, 1)
}

const canSubmit = computed(() => ack.value && !busy.value && !loading.value)

async function apply() {
  if (!canSubmit.value) return
  busy.value = true
  state.value = ''
  logLines.value = []
  currentStep.value = ''
  try {
    const res = await window.api.docker.registryConfigApply(props.sessionId, {
      mirrors: mirrors.value,
      insecure: insecure.value,
      restart: restart.value
    })
    logLines.value = res.log.split('\n').filter(Boolean)
    state.value = res.ok ? 'ok' : 'error'
    if (res.ok) {
      ElMessage.success(restart.value ? '仓库配置已写入，Docker 已重启' : '仓库配置已写入')
      emit('changed')
      emit('update:modelValue', false)
    } else {
      ElMessage.error('修改失败，请查看执行日志')
    }
  } catch (err) {
    const message = cleanError(err)
    logLines.value.push(message)
    state.value = 'error'
    ElMessage.error(message)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <el-dialog v-model="visible" title="配置 Docker 仓库地址" width="640px" class="registry-dialog">
    <div class="rg-note">
      直接修改服务器上的 <code>/etc/docker/daemon.json</code>：加速器写进
      <code>registry-mirrors</code>，私有仓库写进 <code>insecure-registries</code>。其余配置项原样保留。
    </div>

    <div v-loading="loading" class="rg-section">
      <div class="rg-section-head">
        <span>镜像加速器</span>
        <span class="rg-hint">registry-mirrors · https:// 开头的 URL</span>
      </div>
      <div class="rg-list">
        <div v-for="(m, i) in mirrors" :key="m" class="rg-row">
          <span class="mono truncate">{{ m }}</span>
          <button class="rg-del" :disabled="busy" @click="dropMirror(i)">删除</button>
        </div>
        <div v-if="!mirrors.length" class="rg-empty">未配置加速器</div>
      </div>
      <div class="rg-add">
        <el-input
          v-model="mirrorInput"
          size="small"
          placeholder="如 https://docker.1ms.run"
          :disabled="busy"
          @keyup.enter="addMirror"
        />
        <el-button size="small" :disabled="busy || !mirrorInput.trim()" @click="addMirror">添加</el-button>
      </div>
    </div>

    <div v-loading="loading" class="rg-section">
      <div class="rg-section-head">
        <span>不安全仓库</span>
        <span class="rg-hint">insecure-registries · host[:port] 或 CIDR</span>
      </div>
      <div class="rg-list">
        <div v-for="(r, i) in insecure" :key="r" class="rg-row">
          <span class="mono truncate">{{ r }}</span>
          <button class="rg-del" :disabled="busy" @click="dropInsecure(i)">删除</button>
        </div>
        <div v-if="!insecure.length" class="rg-empty">未配置不安全仓库</div>
      </div>
      <div class="rg-add">
        <el-input
          v-model="insecureInput"
          size="small"
          placeholder="如 172.30.10.211:5000"
          :disabled="busy"
          @keyup.enter="addInsecure"
        />
        <el-button size="small" :disabled="busy || !insecureInput.trim()" @click="addInsecure">添加</el-button>
      </div>
    </div>

    <div class="rg-warn">
      修改 Docker 配置需要重启服务，运行中的容器会短暂停止。执行前会自动备份 daemon.json，失败时自动回滚。
    </div>

    <pre v-if="logLines.length" class="rg-log mono">{{ logLines.join('\n') }}</pre>

    <div class="rg-footer">
      <el-checkbox v-model="restart" size="small" :disabled="busy">立即重启 Docker 使配置生效</el-checkbox>
      <el-checkbox v-model="ack" size="small" :disabled="busy">我已了解该操作会重启 Docker 服务</el-checkbox>
      <div class="grow" />
      <el-button size="small" :disabled="busy" @click="visible = false">取消</el-button>
      <el-button size="small" type="primary" :loading="busy" :disabled="!canSubmit" @click="apply">
        应用配置
      </el-button>
    </div>
  </el-dialog>
</template>

<style scoped>
.rg-note {
  margin-bottom: 14px;
  padding: 8px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.7;
}
.rg-note code {
  font-family: var(--font-mono, monospace);
  color: var(--text-1);
}
.rg-section {
  margin-bottom: 14px;
}
.rg-section-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 6px;
  color: var(--text-1);
  font-size: 12px;
  font-weight: 600;
}
.rg-hint {
  color: var(--text-3);
  font-size: 11px;
  font-weight: 400;
}
.rg-list {
  border: 1px solid var(--border-soft);
  border-radius: 6px;
  overflow: hidden;
}
.rg-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 10px;
  font-size: 12px;
  border-bottom: 1px solid var(--border-soft);
}
.rg-row:last-child {
  border-bottom: none;
}
.rg-row > span {
  flex: 1;
  min-width: 0;
  color: var(--text-1);
}
.rg-del {
  flex: none;
  padding: 1px 6px;
  border: 1px solid var(--border-soft);
  border-radius: 4px;
  background: transparent;
  color: var(--text-3);
  font-size: 11px;
  font-family: inherit;
  cursor: pointer;
}
.rg-del:hover:not(:disabled) {
  color: var(--danger, #f56c6c);
  border-color: var(--danger, #f56c6c);
}
.rg-del:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.rg-empty {
  padding: 10px;
  color: var(--text-3);
  font-size: 12px;
  text-align: center;
}
.rg-add {
  display: flex;
  gap: 8px;
  margin-top: 6px;
}
.rg-warn {
  margin: 12px 0;
  padding: 9px 11px;
  border: 1px solid color-mix(in srgb, var(--warning, #d48806) 30%, transparent);
  border-radius: 6px;
  background: color-mix(in srgb, var(--warning, #d48806) 8%, transparent);
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.6;
}
.rg-log {
  max-height: 150px;
  overflow: auto;
  margin: 0 0 12px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-hover);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.rg-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border-soft);
}
.grow {
  flex: 1;
}
</style>
