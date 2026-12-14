<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { InfoFilled, WarnTriangleFilled } from '@element-plus/icons-vue'
import StepFlow, { mergeStepLog, finishStepLog, type FlowStep } from './StepFlow.vue'
import VersionInfo from './VersionInfo.vue'
import type {
  ConfigResult,
  DockerInstallProbe,
  DockerInstallSource,
  DockerInstallStep
} from '../../electron/types'
import { cleanError } from '../stores/app'

/** 与 docker-installer.ts 里 installDocker 的 emit 一一对应；replace 只有覆盖安装才走 */
const FLOW: FlowStep[] = [
  { key: 'prepare', label: '准备目录' },
  { key: 'upload', label: '上传安装包' },
  { key: 'download', label: '下载安装包' },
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
const canceling = ref(false)
/** 中断指令已发到主进程，接下来只是在等通道收口 / 回滚，别让人以为没点上 */
const cancelSent = ref(false)
const confirmed = ref(false)
const source = ref<DockerInstallSource>('bundled')
/** 联网时装「最新版」还是「内置同版本的已校验包」；离线强制后者 */
const installKind = ref<'bundled' | 'latest'>('bundled')
/** 当前下载来源在目标机上能查到的最新版本，切换来源会重新查 */
const latestVersion = ref('')
const latestReason = ref('')
const checkingLatest = ref(false)
let latestSeq = 0
const detecting = ref(false)
/** 当前来源是自动探测选出来的（手动改过就不再自动改写来源说明） */
const autoSource = ref(false)
const autoOfficial = ref(false)
/** 自动探测时官方站失败的原因；国内镜像接替时也要说清为什么没走官方 */
const officialReason = ref('')
/** 四个来源都查不到时，版本区直接展示逐条原因 */
const detectReason = ref('')
type LatestHit = { version: string; reason: string }
const latestCache = new Map<DockerInstallSource, LatestHit>()
const steps = ref<DockerInstallStep[]>([])
/** 步骤条当前格；只认 FLOW 里的 key，rollback / done 这些收尾回执不参与 */
const currentStep = ref('')
const result = ref<ConfigResult | null>(null)
let unsubscribe: (() => void) | null = null

/** 弹窗根元素实例，用来把安装开始后变长的正文滚到底 */
const dialogRef = ref<{ $el: HTMLElement } | null>(null)
const stickToBottom = ref(true)
const boundBodies = new WeakSet<HTMLElement>()

/** 用户手动往上翻看历史时停住跟随，重新贴底后自动恢复 */
function onDialogScroll(e: Event) {
  const el = e.currentTarget as HTMLElement
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}

/**
 * 安装步骤条挂在预检内容下方，一开始安装正文就变长、滚动条却停在顶部，
 * 下面的步骤节点和日志看不到。StepFlow 只滚它自己那块日志区，弹窗正文
 * 这层得单独拉到底。新增步骤/日志后跟随到底；用户手动上翻看历史时不打扰。
 */
function scrollDialogToEnd(force = false) {
  const body = dialogRef.value?.$el?.querySelector?.('.el-dialog__body') as HTMLElement | null
  if (!body) return
  if (!boundBodies.has(body)) {
    body.addEventListener('scroll', onDialogScroll, { passive: true })
    boundBodies.add(body)
  }
  if (force) stickToBottom.value = true
  if (stickToBottom.value) body.scrollTop = body.scrollHeight
}

function close() {
  if (installing.value) return
  emit('update:modelValue', false)
}

function sizeText(n: number): string {
  if (!n) return '未知'
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}

const SOURCE_LABEL: Record<DockerInstallSource, string> = {
  bundled: '离线内置包',
  official: 'Docker 官方站点',
  tuna: '清华镜像站',
  ustc: '中科大镜像站',
  aliyun: '阿里云镜像站'
}

const sourceNote = computed(() => {
  if (source.value === 'bundled') {
    return detectReason.value
      ? '几个下载来源都查不到可用版本，已改用离线内置包；具体原因见上面的版本说明'
      : '安装包随应用内置，服务器不用联网'
  }
  if (source.value === 'official') {
    return autoOfficial.value
      ? '已检测到官方站点可访问，默认从官方下载；下载后验证安装包，失败自动回滚'
      : '从 Docker 官方站点下载，适合有 VPN 或出海网络的机器'
  }
  if (autoSource.value && officialReason.value) {
    return `官方站点不可用（${officialReason.value}），已自动改用${SOURCE_LABEL[source.value]}；下载失败自动回滚`
  }
  return `从${SOURCE_LABEL[source.value]}下载所选版本，失败自动回滚`
})

/** 传给安装器的版本号：只有「联网 + 装最新版」才传，其余留空继续走权威校验值 */
const targetVersion = computed(() =>
  source.value === 'bundled' || installKind.value === 'bundled' ? '' : latestVersion.value || ''
)
/** 有的来源目录里最新版恰好就是内置版本，这时仍然走权威校验，不能再说「无校验值」 */
const latestIsBundled = computed(
  () => !!latestVersion.value && latestVersion.value === probe.value?.bundledVersion
)

const versionTip = computed(() => {
  if (source.value === 'bundled') return ''
  const v = probe.value?.bundledVersion || '内置版本'
  if (targetVersion.value) {
    return latestIsBundled.value
      ? `本次安装 ${targetVersion.value}（与内置包同版本、已校验）。`
      : `本次安装 ${targetVersion.value}（来自${SOURCE_LABEL[source.value]}，无校验值）。`
  }
  return `本次安装 ${v}（与内置包同版本、已校验）；可切到上面的最新版本试试。`
})

/** 版本区的来源标签与说明都跟着下载来源走，不再显示版本目录自己的出处 */
const versionOriginLabel = computed(() =>
  source.value === 'bundled' ? undefined : SOURCE_LABEL[source.value]
)
const versionOriginKind = computed<'official' | 'mirror' | undefined>(() =>
  source.value === 'bundled' ? undefined : source.value === 'official' ? 'official' : 'mirror'
)
const versionNote = computed(() => {
  if (source.value === 'bundled') return detectReason.value || undefined
  if (latestVersion.value) {
    return `最新版本来自${SOURCE_LABEL[source.value]}目录（在服务器上查询）`
  }
  return latestReason.value || (checkingLatest.value ? '正在查询当前来源的最新版本…' : '')
})
/** 查不到版本时把原因标成警示色，别让用户以为只是没查到 */
const noteWarn = computed(
  () =>
    source.value !== 'bundled' &&
    !checkingLatest.value &&
    !latestVersion.value &&
    !!latestReason.value
)

/** 同一个来源只查一次；自动探测查过的结果，手动切回来就能直接用 */
async function queryLatest(s: DockerInstallSource): Promise<LatestHit> {
  if (s === 'bundled') return { version: '', reason: '' }
  const hit = latestCache.get(s)
  if (hit) return hit
  const r = await window.api.docker.latestVersion(props.sessionId, s)
  const value = {
    version: r.version || '',
    reason: r.reason || ''
  }
  latestCache.set(s, value)
  return value
}

/** 切来源就重新查：下载发生在服务器上，版本号也从服务器侧看 */
async function loadLatest() {
  const seq = ++latestSeq
  latestVersion.value = ''
  latestReason.value = ''
  if (!props.sessionId || source.value === 'bundled') {
    checkingLatest.value = false
    return
  }
  checkingLatest.value = true
  try {
    const r = await queryLatest(source.value)
    if (seq !== latestSeq) return
    latestVersion.value = r.version
    latestReason.value = r.reason
  } catch (err) {
    if (seq !== latestSeq) return
    latestReason.value = cleanError(err)
  } finally {
    if (seq === latestSeq) checkingLatest.value = false
  }
}

/** 查到最新版就默认装它；切回离线或这个来源查不到就退回已校验版本 */
watch([source, latestVersion], ([s, v]) => {
  installKind.value = s === 'bundled' || !v ? 'bundled' : 'latest'
})

/**
 * 打开弹窗时按优先级探测下载来源：官方 → 清华 → 中科大 → 阿里云。
 * 不只是「能不能连通」，还要真能查到版本；官方连不上或缺版本就自动用国内镜像，
 * 四个都不行才退回内置包，并把每个来源的失败原因留着给版本区显示。
 */
async function detectSource() {
  source.value = 'bundled'
  autoOfficial.value = false
  autoSource.value = false
  officialReason.value = ''
  detectReason.value = ''
  if (!props.sessionId) return
  detecting.value = true
  try {
    const candidates = ['official', 'tuna', 'ustc', 'aliyun'] as const
    const results = await Promise.all(
      candidates.map(async (s) => {
        try {
          return await queryLatest(s)
        } catch (err) {
          return { version: '', reason: cleanError(err) }
        }
      })
    )
    const failed: string[] = []
    candidates.forEach((s, i) => {
      const r = results[i]
      if (s === 'official' && !r.version) officialReason.value = r.reason || '没有获取到版本'
      if (!r.version) failed.push(`${SOURCE_LABEL[s]}：${r.reason || '没有获取到版本'}`)
    })
    const pick = results.findIndex((r) => !!r.version)
    if (pick >= 0) {
      source.value = candidates[pick]
      autoOfficial.value = candidates[pick] === 'official'
      autoSource.value = true
    } else {
      detectReason.value = failed.join('；')
    }
  } finally {
    detecting.value = false
  }
}

async function init() {
  latestCache.clear()
  await detectSource()
  await Promise.all([loadProbe(), loadLatest()])
}

function onSourceChange() {
  autoOfficial.value = false
  autoSource.value = false
  void loadProbe()
  void loadLatest()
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
  try {
    probe.value = await window.api.docker.installProbe(props.sessionId, source.value)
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
      void init()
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
/** 覆盖这条由说明区自己讲，不再重复出现在警告列表里 */
const otherWarnings = computed(() =>
  (probe.value?.warnings ?? []).filter((w) => !w.startsWith('将覆盖现有 Docker'))
)

/**
 * 降级直接拦死，不给强制执行：Docker 不支持降级，29 写的 /var/lib/docker 数据目录
 * 27 读不了，走完整套流程只会在「启动服务」挂掉再回滚，白折腾一次还得赌回滚干净。
 * 方向判断用 replaceDirection —— 它拿的是用户实际选的目标版本比，不是固定的内置版本。
 */
const isDowngrade = computed(() => replaceDirection.value === 'downgrade')
const canInstall = computed(
  () =>
    !!probe.value &&
    !hasBlockers.value &&
    !isDowngrade.value &&
    confirmed.value &&
    !installing.value
)

/** 已装 Docker 时是重装，文案跟着走，别让用户对着「安装」点出一个覆盖动作 */
const isReplace = computed(() => !!probe.value?.installed)
/** 覆盖提示要说清「从哪个来源、装哪个版本、版本是否变了」，不能写成「覆盖为某站点 某版本」 */
const replaceTitle = computed(() => {
  const installed = probe.value?.installedVersion || '版本未知'
  const target = targetVersion.value || probe.value?.bundledVersion || '内置版本'
  const from = source.value === 'bundled' ? '离线内置包' : SOURCE_LABEL[source.value]
  const same = installed === target ? '（版本相同）' : ''
  return `服务器已安装 Docker ${installed}；本次从${from}安装 Docker ${target}${same}`
})
/** 本次实际要装的 Docker 版本：联网装最新版就是查到的那个，否则是内置包里的版本 */
const targetDockerVersion = computed(
  () => targetVersion.value || probe.value?.bundledVersion || ''
)
/** 版本号按数字段比；任一方认不出来返回 null，不硬判方向 */
function cmpVersion(a: string, b: string): number | null {
  const parts = (s: string) => {
    const m = s.trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?/)
    return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null
  }
  const x = parts(a)
  const y = parts(b)
  if (!x || !y) return null
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1
  return 0
}
/**
 * 覆盖现有版本时的方向。必须拿「本次实际要装的版本」去比，不能拿内置版本比：
 * 联网默认装来源里的最新版时，目标可能就是现有版本（原样重装）甚至更高（升级），
 * 拿固定的内置版本比会把它们全说成降级。
 */
const replaceDirection = computed<'downgrade' | 'same' | 'upgrade' | ''>(() => {
  const installed = probe.value?.installedVersion
  const target = targetDockerVersion.value
  if (!probe.value?.installed || !installed || !target) return ''
  const c = cmpVersion(target, installed)
  if (c === null) return ''
  return c < 0 ? 'downgrade' : c === 0 ? 'same' : 'upgrade'
})
/** 跑完之后 probe 不会再变，用它决定结果提示写「重装成功」还是「安装成功」 */
const ranReplace = computed(() => !!probe.value?.installed)
/** 装成功了：重装/重新检查这两个按钮全部收掉，只留一个「完成」，别让人再点一遍 */
const succeeded = computed(() => result.value?.ok === true)

/** 覆盖安装才多出「备份旧版」这一格，普通安装 8 格 */
const flowSteps = computed<FlowStep[]>(() =>
  FLOW.filter(
    (s) =>
      (s.key !== 'replace' || ranReplace.value) &&
      (s.key !== 'upload' || source.value === 'bundled') &&
      (s.key !== 'download' || source.value !== 'bundled')
  )
)

/** 回滚时把出事的那一步标红；跑完看最终结果 */
const flowState = computed<'ok' | 'error' | ''>(() => {
  if (result.value) return result.value.ok ? 'ok' : 'error'
  return steps.value.some((s) => s.step === 'rollback') ? 'error' : ''
})

/** 步骤条下面只留人话；预检就挂掉、一条事件都没有时退回主进程的完整日志 */
const stepLog = computed(() =>
  finishStepLog(mergeStepLog(steps.value, result.value?.log), result.value, '已取消安装')
)

async function startInstall() {
  if (!canInstall.value) return
  installing.value = true
  canceling.value = false
  cancelSent.value = false
  result.value = null
  steps.value = []
  currentStep.value = ''
  // 上一轮若手动上翻过要恢复贴底跟随；步骤条挂到预检内容下方后正文变长，等 DOM 展开拉到底
  stickToBottom.value = true
  void nextTick(scrollDialogToEnd)
  try {
    const allowReplace = !!probe.value?.installed
    const r = await window.api.docker.installDocker(
      props.sessionId,
      allowReplace,
      source.value,
      targetVersion.value
    )
    result.value = r
    if (r.ok) {
      ElMessage.success('Docker 安装完成')
      emit('changed')
    } else if (r.canceled) {
      ElMessage.warning('已取消安装')
    } else {
      ElMessage.error('安装失败，已尽量回滚，详见步骤日志')
    }
  } catch (err) {
    result.value = { ok: false, log: cleanError(err) }
    ElMessage.error(cleanError(err))
  } finally {
    installing.value = false
    canceling.value = false
    cancelSent.value = false
  }
}

// 安装过程中步骤节点、日志行不断增加，正文持续变长；用户没手动上翻就一直跟随到底
watch([() => steps.value.length, stepLog], () => {
  if (steps.value.length) void nextTick(() => scrollDialogToEnd())
})

/** 取消安装：主进程掐断当前命令；此后仍会收到回滚步骤，等结果回来才算结束 */
async function cancelInstall() {
  if (!installing.value || canceling.value) return
  canceling.value = true
  try {
    await window.api.installCancel(props.sessionId)
    cancelSent.value = true
  } catch (err) {
    ElMessage.error(cleanError(err))
  }
}
</script>

<template>
  <el-dialog
    ref="dialogRef"
    :model-value="modelValue"
    :title="`${ranReplace ? '重装' : '一键安装'} Docker + Compose（${source === 'bundled' ? '离线' : '联网'}）`"
    width="640px"
    class="install-dialog"
    :close-on-click-modal="false"
    :show-close="!installing"
    @update:model-value="close"
  >
    <div v-if="detecting" class="probing">正在检测服务器可访问的 Docker 下载来源…</div>
    <div v-else-if="probing" class="probing">正在检查服务器环境…</div>
    <div v-else-if="probeError" class="err-box">{{ probeError }}</div>
    <template v-else-if="probe">
      <div class="intro">
        <el-icon><InfoFilled /></el-icon>
        <!-- 必须包一层：.intro 是 flex，裸文本 + code 会被拆成多个 flex 项，行内代码那一段会跳到右侧成两栏 -->
        <span v-if="source === 'bundled'">
          安装包已内置，服务器无需联网，也不用装任何依赖。
          安装到 <code>/usr/local/bin</code>，并注册为开机自启的服务。
        </span>
        <span v-else>
          会从选定的来源下载 Docker 与 Compose 安装包，下载后验证安装包，失败自动回滚。
          安装到 <code>/usr/local/bin</code>，并注册为开机自启的服务。
        </span>
      </div>

      <VersionInfo
        component="docker"
        :selected-key="
          source === 'bundled'
            ? '本次安装（内置）'
            : installKind === 'latest'
              ? '备选版本（已校验）'
              : '本次安装版本'
        "
        :selected-label="
          source === 'bundled' ? '实际使用' : installKind === 'latest' ? '备用' : '实际安装'
        "
        :reference-key="
          installKind === 'latest' && source !== 'bundled'
            ? latestIsBundled ? '本次安装版本（已校验）' : '本次安装版本（无校验值）'
            : '参考版本（不安装）'
        "
        :reference-active="installKind === 'latest' && source !== 'bundled'"
        :latest-override="source === 'bundled' ? undefined : latestVersion"
        :latest-loading="source !== 'bundled' && checkingLatest"
        :origin-label="versionOriginLabel"
        :origin-kind="versionOriginKind"
        :note-override="versionNote"
        :note-warn="noteWarn || (source === 'bundled' && !!detectReason)"
        :tip-override="versionTip"
      />

      <div class="check-title">下载来源</div>
      <div class="source-row">
        <el-select v-model="source" size="small" :disabled="installing || succeeded" @change="onSourceChange">
          <el-option v-for="(label, key) in SOURCE_LABEL" :key="key" :value="key" :label="label" />
        </el-select>
        <span class="source-note">{{ sourceNote }}</span>
      </div>

      <template v-if="source !== 'bundled'">
        <div class="check-title">安装版本</div>
        <div class="version-row">
          <el-radio-group v-model="installKind" size="small" :disabled="installing || succeeded">
            <el-radio value="bundled">已校验版本 {{ probe.bundledVersion }}</el-radio>
            <el-radio value="latest" :disabled="!latestVersion">
              {{ SOURCE_LABEL[source] }}最新版本 {{ latestVersion || (checkingLatest ? '正在查询…' : '未获取到') }}（{{ latestIsBundled ? '已校验' : '无校验值' }}）
            </el-radio>
          </el-radio-group>
        </div>
      </template>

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
        <div v-if="source === 'bundled'" class="check" :class="probe.bundleReady ? 'ok' : 'bad'">
          <span class="ic">{{ probe.bundleReady ? '✓' : '!' }}</span>
          <span class="k">内置安装包</span>
          <el-tooltip :content="probe.bundleArch" placement="top" :show-after="400">
            <span class="v">
            {{
            probe.bundleReady
            ? `Docker ${probe.bundledVersion}` +
            (probe.bundleCompose ? ` + Compose ${probe.bundledComposeVersion}` : '（无 Compose）')
            : '缺失'
            }}
            </span>
          </el-tooltip>
        </div>
        <div v-else class="check ok">
          <span class="ic">✓</span>
          <span class="k">安装来源</span>
          <span class="v">{{ SOURCE_LABEL[source] }}</span>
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
        <div class="box-title">
          <el-icon><WarnTriangleFilled /></el-icon>
          {{ replaceTitle }}
        </div>
        <ul class="choice-hint">
          <li>先停掉现有服务并关闭开机自启，装完重新注册</li>
          <li>替换 Docker 可执行文件与服务定义</li>
          <li><b>数据目录不动</b>，镜像、容器、卷都保留</li>
          <li v-if="probe.installedKind === 'rpm' || probe.installedKind === 'deb'">
            现有 Docker 是{{ probe.installedKind === 'rpm' ? ' rpm/yum ' : ' deb/apt ' }}装的，
            包记录仍在，之后用包管理器升级会把它装回来，建议装好后手工卸载
          </li>
          <li v-if="isDowngrade" class="downgrade">
            <b>本次安装已禁止：</b>要装的 {{ targetDockerVersion }} 比现有的 {{ probe.installedVersion }} 旧，属于降级。
            Docker 不支持降级——现有数据由新版本写入，旧版本读不了，强装只会安装失败。
            请改用不低于 {{ probe.installedVersion }} 的版本，或先确认可以清空 Docker 数据目录后再装旧版。
          </li>
          <li v-else-if="replaceDirection === 'same'" class="same">
            与现有版本相同，相当于用同一个版本重装一遍
          </li>
        </ul>
      </div>

      <el-checkbox
        v-if="!hasBlockers && !isDowngrade"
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
    </template>

    <template #footer>
      <template v-if="succeeded">
        <el-button type="primary" @click="close">完成</el-button>
      </template>
      <template v-else>
        <el-button :disabled="installing" @click="close">关闭</el-button>
        <el-button @click="loadProbe" :disabled="installing || probing">重新检查</el-button>
        <el-button
          v-if="installing"
          :loading="canceling"
          @click="cancelInstall"
        >
          {{ canceling ? (cancelSent ? '中断已发出，等待清理…' : '正在取消…') : '取消安装' }}
        </el-button>
        <el-button
          v-else
          type="primary"
          :disabled="!canInstall"
          @click="startInstall"
        >
          {{ isDowngrade ? '不支持降级' : isReplace ? '开始重装' : '开始安装' }}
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
.choice-hint .same { color: var(--text-3); }
.source-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.source-note { font-size: 11px; color: var(--text-3); line-height: 1.6; }
.version-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12px; }
.confirm { margin-top: 14px; }
</style>
