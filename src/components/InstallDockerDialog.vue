<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { InfoFilled, WarnTriangleFilled } from '@element-plus/icons-vue'
import StepFlow, { type FlowStep } from './StepFlow.vue'
import type { ConfigResult, DockerInstallProbe, DockerInstallStep } from '../../electron/types'
import { cleanError } from '../stores/app'

/** 与 docker-installer.ts 里 installDocker 的 emit 一一对应；replace 只有覆盖安装才走 */
const FLOW: FlowStep[] = [
  { key: 'prepare', label: '准备目录' },
  { key: 'upload', label: '上传安装包' },
  { key: 'replace', label: '备份旧版' },
  { key: 'install', label: '安装程序' },
  { key: 'detect', label: '检测驱动' },
  { key: 'config', label: '写入配置' },
  { key: 'service', label: '注册服务' },
  { key: 'start', label: '启动服务' },
  { key: 'verify', label: '校验引擎' }
]

const props = defineProps<{
  modelValue: boolean
  sessionId: string
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  (e: 'changed'): void
}>()

const probing = ref(false)
const probe = ref<DockerInstallProbe | null>(null)
const probeError = ref('')
const installing = ref(false)
const confirmed = ref(false)
/** 已装旧版时的选择：覆盖成内置版本 / 不装，继续用现有引擎 */
const mode = ref<'replace' | 'skip'>('replace')
const steps = ref<DockerInstallStep[]>([])
/** 步骤条当前格；只认 FLOW 里的 key，rollback / done 这些收尾回执不参与 */
const currentStep = ref('')
const result = ref<ConfigResult | null>(null)
let unsubscribe: (() => void) | null = null

function close() {
  if (installing.value) return
  emit('update:modelValue', false)
}

function sizeText(n: number): string {
  if (!n) return '未知'
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}

async function loadProbe() {
  if (!props.sessionId) return
  probing.value = true
  probeError.value = ''
  probe.value = null
  result.value = null
  steps.value = []
  currentStep.value = ''
  confirmed.value = false
  mode.value = 'replace'
  try {
    probe.value = await window.api.docker.installProbe(props.sessionId)
  } catch (err) {
    probeError.value = cleanError(err)
  } finally {
    probing.value = false
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      void loadProbe()
      unsubscribe?.()
      unsubscribe = window.api.docker.onInstallStep((p) => {
        if (p.sessionId !== props.sessionId) return
        if (FLOW.some((s) => s.key === p.step)) currentStep.value = p.step
        steps.value.push(p)
      })
    } else {
      unsubscribe?.()
      unsubscribe = null
    }
  }
)

const hasBlockers = computed(() => !!probe.value && probe.value.blockers.length > 0)
/** 已装旧版时，只有选了"覆盖"才允许继续 */
/** 覆盖这条由选择区自己讲，不再重复出现在警告列表里 */
const otherWarnings = computed(() =>
  (probe.value?.warnings ?? []).filter((w) => !w.startsWith('将覆盖现有 Docker'))
)

const canInstall = computed(
  () =>
    !!probe.value &&
    !hasBlockers.value &&
    confirmed.value &&
    !installing.value &&
    (!probe.value.installed || mode.value === 'replace')
)

/** 选择不安装、继续用现有引擎：把主按钮换成说明，别给一个点不动的灰按钮 */
const skipping = computed(
  () => !!probe.value && probe.value.installed && mode.value === 'skip' && !hasBlockers.value
)

/** 已装且选了覆盖 = 重装。文案跟着走，别让用户对着「安装」点出一个覆盖动作 */
const isReplace = computed(() => !!probe.value?.installed && mode.value === 'replace')
/** 跑完之后 probe 不会再变，用它决定结果提示写「重装成功」还是「安装成功」 */
const ranReplace = computed(() => !!probe.value?.installed)
/** 装成功了：重装/重新检查这两个按钮全部收掉，只留一个「完成」，别让人再点一遍 */
const succeeded = computed(() => result.value?.ok === true)

/** 覆盖安装才多出「备份旧版」这一格，普通安装 8 格 */
const flowSteps = computed<FlowStep[]>(() =>
  ranReplace.value ? FLOW : FLOW.filter((s) => s.key !== 'replace')
)

/** 回滚时把出事的那一步标红；跑完看最终结果 */
const flowState = computed<'ok' | 'error' | ''>(() => {
  if (result.value) return result.value.ok ? 'ok' : 'error'
  return steps.value.some((s) => s.step === 'rollback') ? 'error' : ''
})

/** 步骤条下面只留人话；预检就挂掉、一条事件都没有时退回主进程的完整日志 */
const stepLog = computed(() => {
  if (steps.value.length) return steps.value.map((s) => s.message)
  return result.value ? result.value.log.split('\n').filter(Boolean) : []
})

async function startInstall() {
  if (!canInstall.value) return
  installing.value = true
  result.value = null
  steps.value = []
  currentStep.value = ''
  try {
    const allowReplace = !!probe.value?.installed
    const r = await window.api.docker.installDocker(props.sessionId, allowReplace)
    result.value = r
    if (r.ok) {
      ElMessage.success('Docker 安装完成')
      emit('changed')
    } else {
      ElMessage.error('安装失败，已尽量回滚，详见步骤日志')
    }
  } catch (err) {
    result.value = { ok: false, log: cleanError(err) }
    ElMessage.error(cleanError(err))
  } finally {
    installing.value = false
  }
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="ranReplace ? '重装 Docker + Compose（离线）' : '一键安装 Docker + Compose（离线）'"
    width="640px"
    class="install-dialog"
    :close-on-click-modal="false"
    :show-close="!installing"
    @update:model-value="close"
  >
    <div v-if="probing" class="probing">正在检查服务器环境…</div>
    <div v-else-if="probeError" class="err-box">{{ probeError }}</div>
    <template v-else-if="probe">
      <div class="intro">
        <el-icon><InfoFilled /></el-icon>
        <!-- 必须包一层：.intro 是 flex，裸文本 + code 会被拆成多个 flex 项，行内代码那一段会跳到右侧成两栏 -->
        <span>
          安装包已内置，服务器无需联网，也不用装任何依赖。
          安装到 <code>/usr/local/bin</code>，并注册为开机自启的服务。
        </span>
      </div>

      <div class="check-title">环境预检</div>
      <div class="checks">
        <div class="check" :class="probe.arch !== 'unknown' ? 'ok' : 'bad'">
          <span class="ic">{{ probe.arch !== 'unknown' ? '✓' : '!' }}</span>
          <span class="k">架构</span><span class="v">{{ probe.archLabel }}</span>
        </div>
        <div class="check" :class="probe.kernelOk ? 'ok' : 'bad'">
          <span class="ic">{{ probe.kernelOk ? '✓' : '!' }}</span>
          <span class="k">内核</span><span class="v">{{ probe.kernel || '未知' }}</span>
        </div>
        <div class="check" :class="probe.privileged ? 'ok' : 'bad'">
          <span class="ic">{{ probe.privileged ? '✓' : '!' }}</span>
          <span class="k">权限</span><span class="v">{{ probe.privileged ? 'root / 免密 sudo' : '不足' }}</span>
        </div>
        <div class="check" :class="probe.spaceOk ? 'ok' : 'bad'">
          <span class="ic">{{ probe.spaceOk ? '✓' : '!' }}</span>
          <span class="k">可用空间</span><span class="v">{{ sizeText(probe.freeBytes) }}</span>
        </div>
        <div class="check" :class="probe.installed ? 'warn' : 'ok'">
          <span class="ic">{{ probe.installed ? '!' : '✓' }}</span>
          <span class="k">已有 Docker</span>
          <span class="v">{{ probe.installed ? probe.installedVersion || '版本未知' : '未安装' }}</span>
        </div>
        <div class="check" :class="probe.bundleReady ? 'ok' : 'bad'">
          <span class="ic">{{ probe.bundleReady ? '✓' : '!' }}</span>
          <span class="k">内置安装包</span>
          <span class="v" :title="probe.bundleArch">
            {{
              probe.bundleReady
                ? `Docker ${probe.bundledVersion}` +
                  (probe.bundleCompose ? ` + Compose ${probe.bundledComposeVersion}` : '（无 Compose）')
                : '缺失'
            }}
          </span>
        </div>
        <div class="check" :class="probe.initSystem === 'none' ? 'warn' : 'ok'">
          <span class="ic">{{ probe.initSystem === 'none' ? '!' : '✓' }}</span>
          <span class="k">服务管理</span>
          <span class="v">{{ probe.initLabel }}</span>
        </div>
      </div>
      <div class="os-line">系统：{{ probe.os }}</div>

      <div v-if="probe.blockers.length" class="blockers">
        <div class="box-title"><el-icon><WarnTriangleFilled /></el-icon>无法安装</div>
        <div v-for="(b, i) in probe.blockers" :key="i" class="line">· {{ b }}</div>
      </div>
      <div v-if="otherWarnings.length" class="warnings">
        <div v-for="(w, i) in otherWarnings" :key="i" class="line">· {{ w }}</div>
      </div>

      <div v-if="probe.installed && !hasBlockers" class="choice">
        <div class="box-title"><el-icon><WarnTriangleFilled /></el-icon>服务器上已有 Docker，请选择</div>
        <el-radio-group v-model="mode" :disabled="installing || succeeded">
          <el-radio value="replace">
            覆盖为内置版本 {{ probe.bundledVersion }}
          </el-radio>
          <el-radio value="skip">不安装，继续用现有引擎</el-radio>
        </el-radio-group>
        <ul v-if="mode === 'replace'" class="choice-hint">
          <li>停掉现有服务，取消它的开机自启</li>
          <li>把 <code>/usr/local/bin</code> 下的文件换成内置版本，重写服务定义</li>
          <li><b>数据目录 /var/lib/docker 不动</b>，镜像、容器、卷都保留</li>
          <li v-if="probe.installedKind === 'rpm' || probe.installedKind === 'deb'">
            现有 Docker 是{{ probe.installedKind === 'rpm' ? ' rpm/yum ' : ' deb/apt ' }}装的，
            包记录仍在，之后用包管理器升级会把它装回来，建议装好后手工卸载
          </li>
          <li v-if="probe.installedNewer" class="downgrade">
            现有 {{ probe.installedVersion }} 比内置的 {{ probe.bundledVersion }} 新，这是降级；
            Docker 不支持降级，可能起不来（失败会自动回滚并尽量把旧服务拉起来）
          </li>
        </ul>
        <div v-else class="choice-hint">
          不会对服务器做任何写操作。现有 Docker 可以照常在面板里管理；需要内置版本时再回来选覆盖。
        </div>
      </div>

      <el-checkbox
        v-if="!hasBlockers && !skipping"
        v-model="confirmed"
        class="confirm"
        :disabled="installing || succeeded"
      >
        {{ probe.installed ? '已知晓将覆盖现有 Docker（保留数据目录）' : '已知晓将写入系统目录并启动 Docker 服务' }}
      </el-checkbox>

      <StepFlow
        v-if="steps.length"
        :steps="flowSteps"
        :current="currentStep"
        :state="flowState"
        :log="stepLog"
        :log-height="120"
      />
      <div v-if="result" class="result" :class="result.ok ? 'ok' : 'bad'">
        {{ result.ok ? (ranReplace ? '重装成功' : '安装成功') : ranReplace ? '重装失败' : '安装失败' }}：{{ result.log.split('\n').slice(-1)[0] }}
      </div>
    </template>

    <template #footer>
      <template v-if="succeeded">
        <el-button type="primary" @click="close">完成</el-button>
      </template>
      <template v-else>
        <el-button :disabled="installing" @click="close">关闭</el-button>
        <el-button @click="loadProbe" :disabled="installing || probing">重新检查</el-button>
        <el-button
          v-if="!skipping"
          type="primary"
          :loading="installing"
          :disabled="!canInstall"
          @click="startInstall"
        >
          {{ isReplace ? '开始重装' : '开始安装' }}
        </el-button>
      </template>
    </template>
  </el-dialog>
</template>

<style scoped>
.probing, .err-box { padding: 24px; text-align: center; color: var(--text-3); }
.err-box { color: var(--danger); }
.intro {
  display: flex; gap: 8px; align-items: flex-start;
  font-size: 12px; line-height: 1.7; color: var(--text-2);
  padding: 10px 12px; border-radius: 8px; background: var(--bg-soft);
}
.intro .el-icon { flex: none; margin-top: 3px; color: var(--accent); }
.intro code { font-size: 11px; color: var(--accent); }
.check-title, .box-title {
  display: flex; align-items: center; gap: 6px;
  font-size: 12px; font-weight: 600; color: var(--text-1);
  margin: 16px 0 8px;
}
.checks { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.check {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 10px; border-radius: 6px;
  background: var(--bg-soft); font-size: 12px;
}
.check .ic { font-weight: 700; width: 12px; }
.check.ok .ic { color: var(--success); }
.check.bad .ic { color: var(--danger); }
.check.warn { background: color-mix(in srgb, var(--warning) 12%, var(--bg-soft)); }
.check.warn .ic { color: var(--warning); }
.check .k { color: var(--text-3); min-width: 68px; }
.check .v { color: var(--text-1); font-family: var(--font-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 auto; min-width: 0; }
.os-line { font-size: 11px; color: var(--text-3); margin-top: 8px; }
.blockers, .warnings {
  margin-top: 12px; padding: 10px 12px; border-radius: 8px;
  background: var(--bg-soft); font-size: 12px;
}
.blockers { border: 1px solid var(--danger); }
.blockers .box-title { color: var(--danger); margin-top: 0; }
.warnings { color: var(--warn); }
.line { line-height: 1.8; color: var(--text-2); }
.choice {
  margin-top: 14px; padding: 10px 12px; border-radius: 8px;
  border: 1px solid var(--warning);
  background: color-mix(in srgb, var(--warning) 8%, var(--bg-soft));
}
.choice .box-title { margin-top: 0; }
.choice .el-radio-group { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.choice-hint {
  margin-top: 8px; font-size: 11px; line-height: 1.9; color: var(--text-2);
}
ul.choice-hint { margin: 8px 0 0; padding-left: 16px; list-style: disc; }
.choice-hint li { margin: 2px 0; }
.choice-hint code { font-size: 11px; color: var(--accent); }
.choice-hint .downgrade { color: var(--danger); }
.confirm { margin-top: 14px; }
.result { margin-top: 12px; font-size: 12px; padding: 8px 10px; border-radius: 6px; }
.result.ok { color: var(--success); background: var(--bg-soft); }
.result.bad { color: var(--danger); background: var(--bg-soft); }
</style>
