<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Box,
  Coin,
  DocumentCopy,
  Download,
  Files,
  FolderOpened,
  Grid,
  InfoFilled,
  Loading,
  QuestionFilled,
  Refresh,
  Search,
  Upload,
  VideoPause
} from '@element-plus/icons-vue'
import OpIcon from './OpIcon.vue'
import DataRootDialog from './DataRootDialog.vue'
import RegistryDialog from './RegistryDialog.vue'
import InstallDockerDialog from './InstallDockerDialog.vue'
import ComposeExportDialog from './ComposeExportDialog.vue'
import ComposeImportDialog from './ComposeImportDialog.vue'
import WinControls from './WinControls.vue'
import FileContextMenu from './FileContextMenu.vue'
import type { MenuItem } from './FileContextMenu.vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import type { Tab } from '../stores/app'
import { cleanError } from '../stores/app'
import { usePaneBusy } from '../utils/pane-busy'
import {
  detectLogFormat,
  escapeLogHtml,
  logRowLevel,
  tokenizeLogLine,
  type LogCls,
  type LogFormat
} from '../utils/log-format'
import { useDialogWindow } from '../utils/dialog-win'
import type {
  ComposeAction,
  ComposeRestartOrigin,
  DockerComposeProject,
  DockerContainer,
  DockerContainerDetail,
  DockerImage,
  DockerLogEvent,
  DockerLogState,
  DockerNetwork,
  DockerOverview,
  DockerRegistryConfig,
  DockerVolume
} from '../../electron/types'

const props = defineProps<{ tab: Tab }>()

type TabKey = 'containers' | 'images' | 'networks' | 'volumes' | 'overview'

const subTabs: { key: TabKey; label: string; icon: typeof Box }[] = [
  { key: 'containers', label: '容器', icon: Box },
  { key: 'images', label: '镜像', icon: Files },
  { key: 'networks', label: '网络', icon: Grid },
  { key: 'volumes', label: '卷', icon: FolderOpened },
  { key: 'overview', label: '概览', icon: InfoFilled }
]

const sub = ref<TabKey>('containers')
const loading = ref(false)
usePaneBusy('docker', loading)
const busy = ref('')
const error = ref('')
const loadedAt = ref(0)
/**
 * 每个子页是否「成功读到过一次」。区分三态的关键：
 * - 没读到 + 失败 → 显示失败态 + 重试，绝不能显示「没有容器」冒充空数据；
 * - 没读到 + 在读 → 显示加载中；
 * - 读到过 + 当前为空 → 才是真的「没有容器」。
 * 轮询静默刷新失败时不清这个标记：旧数据还在，列表继续显示，只在顶部提示刷新失败。
 */
const subLoaded = reactive<Record<TabKey, boolean>>({
  containers: false,
  images: false,
  networks: false,
  volumes: false,
  overview: false
})
/** 静默加载（切页签/轮询）也要显示「加载中」，但不能动全局 loading（那是刷新按钮的 spinner） */
const subLoading = reactive<Record<TabKey, boolean>>({
  containers: false,
  images: false,
  networks: false,
  volumes: false,
  overview: false
})

/**
 * 引擎状态：页签常驻，所以先分清「没装」「装了但连不上」「正常」三种。
 * absent 时整页换成安装引导，不走任何 docker 命令 —— 否则每条命令都回一句
 * command not found，用户看到的是一屏红字而不是「你可以点这里装」。
 */
const engineState = ref<'unknown' | 'ready' | 'absent' | 'failed'>('unknown')
const installedVersion = ref('')
/**
 * 「装没装」以客户端二进制为准：daemon 挂了（serverVersion 拿不到）时机器上仍然是有 Docker 的，
 * 这种情况按钮该是「重装」而不是「安装」—— 否则点进去看到的是覆盖选项，和按钮文案对不上。
 */
const engineInstalled = computed(
  () => !!(overview.value?.info.serverVersion || installedVersion.value)
)

const overview = ref<DockerOverview | null>(null)
const dataRootVisible = ref(false)
const registryVisible = ref(false)
const installVisible = ref(false)
// 概览里只显示摘要，配置详情由对话框读取；读不到时安安静静显示「未读取」，不打扰用户
const registryCfg = ref<DockerRegistryConfig | null>(null)
const registrySummary = computed(() => {
  const cfg = registryCfg.value
  if (!cfg) return '未读取'
  const parts: string[] = []
  if (cfg.mirrors.length) parts.push(`加速器 ${cfg.mirrors.length}`)
  if (cfg.insecure.length) parts.push(`不安全仓库 ${cfg.insecure.length}`)
  return parts.length ? parts.join(' · ') : '未配置'
})
const registrySummaryDetail = computed(() => {
  const cfg = registryCfg.value
  if (!cfg) return ''
  return [
    ...cfg.mirrors.map((v) => `加速器 ${v}`),
    ...cfg.insecure.map((v) => `不安全仓库 ${v}`)
  ].join('\n')
})
const containers = ref<DockerContainer[]>([])
const images = ref<DockerImage[]>([])
const networks = ref<DockerNetwork[]>([])
const volumes = ref<DockerVolume[]>([])
const compose = ref<DockerComposeProject[]>([])
/** 导出 Compose 项目：弹窗里选「只导定义」还是「连同镜像」 */
const composeExportVisible = ref(false)
const composeExportTarget = ref<DockerComposeProject | null>(null)
/**
 * 正在后台导出的项目名。
 * 弹窗在选完位置后就关了，按钮本身不会 disabled（那样悬停提示也弹不出来），
 * 所以再点同一行时靠它拦一句，避免同一项目并行导出两份。
 */
const composeExporting = ref<string[]>([])
/** 导入 Compose 项目：先选本地归档，再在弹窗里跑步骤条 */
const composeImportVisible = ref(false)
const composeImportPath = ref('')

function openComposeExport(p: DockerComposeProject) {
  // 后台正在导出的项目：再点一次只会起第二个任务，进度条里两条互相拖慢
  if (composeExporting.value.includes(p.name)) {
    ElMessage.info(`${p.name} 正在后台导出，进度见底部「传输」面板`)
    return
  }
  composeExportTarget.value = p
  composeExportVisible.value = true
}

async function importCompose() {
  const sid = sessionId()
  if (!sid) return
  const paths = await window.api.dialog.pickFiles([
    { name: 'Compose 项目包', extensions: ['tar', 'gz', 'tgz'] },
    { name: '所有文件', extensions: ['*'] }
  ])
  if (!paths.length) return
  composeImportPath.value = paths[0]
  composeImportVisible.value = true
}

/* ---------------- Compose 项目：启停 / 拉取 / 服务列表 ---------------- */

/** 展开了服务的项目名（一次只展开一个，行里塞多个会把概览撑得很长） */
const composeOpen = ref('')
const composeSvcs = ref<Record<string, DockerContainer[]>>({})
const composeSvcsLoading = ref('')

const COMPOSE_ACT_LABEL: Record<ComposeAction, string> = {
  up: '启动',
  down: '停止并移除',
  stop: '停止',
  start: '启动',
  restart: '重启',
  pull: '拉取镜像'
}

/** compose ls 的 ConfigFiles 是一行逗号分隔的多个路径 */
function composeFiles(p: DockerComposeProject): string[] {
  return (p.configFiles || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

async function loadComposeServices(p: DockerComposeProject) {
  const sid = sessionId()
  if (!sid) return
  composeSvcsLoading.value = p.name
  try {
    const list = await window.api.docker.composeServices(sid, p.name)
    composeSvcs.value = { ...composeSvcs.value, [p.name]: list }
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    composeSvcsLoading.value = ''
  }
}

async function toggleCompose(p: DockerComposeProject) {
  if (composeOpen.value === p.name) {
    composeOpen.value = ''
    return
  }
  composeOpen.value = p.name
  await loadComposeServices(p)
}

/**
 * 项目级动作。
 *
 * 停止/重启会打断连接，down 还会删掉容器，都要确认；up 和 pull 不拦。
 * busy 用 `compose-<项目名>` 而不是项目名，避免和容器动作的 busy（容器 id）撞车。
 */
async function composeAct(p: DockerComposeProject, action: ComposeAction) {
  const sid = sessionId()
  if (!sid || busy.value) return
  const verb = COMPOSE_ACT_LABEL[action]

  if (action === 'down' || action === 'restart' || action === 'stop') {
    const detail =
      action === 'down'
        ? `停止 ${p.name} 的所有服务，并删除这些容器与项目网络。\n\n数据卷会保留，但容器内没挂出来的改动会丢。`
        : `${verb} ${p.name} 下的所有服务？\n\n正在使用这些服务的连接会短暂中断。`
    try {
      await ElMessageBox.confirm(detail, `${verb} Compose 项目`, {
        type: action === 'down' ? 'error' : 'warning',
        confirmButtonText: action === 'down' ? '停止并移除' : verb,
        cancelButtonText: '取消'
      })
    } catch {
      return
    }
  }

  busy.value = `compose-${p.name}`
  try {
    const out = await window.api.docker.composeAction(sid, {
      name: p.name,
      configFiles: composeFiles(p),
      action
    })
    // compose 的输出可能有十几行（每个容器一行），toast 里只留最后一句有信息量的
    const tail = out.split('\n').map((s) => s.trim()).filter(Boolean).slice(-1)[0]
    if (action === 'pull') {
      // pull 只换镜像层，容器还在用旧镜像跑着 —— 不说清楚用户会以为拉完就生效了
      ElMessage.info('镜像已拉取，重启项目后才会用上新镜像')
    } else {
      ElMessage.success(tail || `${verb}完成`)
    }
    await loadSub('overview', true)
    containers.value = await window.api.docker.containers(sid)
    if (composeOpen.value === p.name) await loadComposeServices(p)
  } catch (err) {
    ElMessage.error(cleanError(err))
    await loadSub('overview', true)
  } finally {
    busy.value = ''
  }
}

/** 展开区里对单个服务做动作：复用容器动作，完事再刷一次这个项目的服务列表 */
async function composeSvcAct(c: DockerContainer, action: 'start' | 'stop' | 'restart') {
  const name = composeOpen.value
  await act(c, action)
  const p = compose.value.find((x) => x.name === name)
  if (p && composeOpen.value === name) await loadComposeServices(p)
}

/** compose 服务的名字在标签里（容器名是 <项目>-<服务>-<序号>，序号会变，不适合当标识） */
function composeServiceName(c: DockerContainer): string {
  const m = /(?:^|,)com\.docker\.compose\.service=([^,]+)/.exec(c.labels || '')
  return m ? m[1] : c.name
}

/* ---------------- 列表 ---------------- */

const keyword = ref('')
const onlyRunning = ref(false)
const autoRefresh = ref(true)
let timer: number | undefined
/** 日志流事件订阅的退订函数（onLogData / onLogState） */
const unsubs: Array<() => void> = []

const sessionId = () => props.tab.sessionId

/* ---------------- 数据加载 ---------------- */

/** 概览摘要用：仓库配置读不到就保持「未读取」，不弹错 */
async function loadRegistryConfig() {
  const sid = sessionId()
  if (!sid) return
  try {
    registryCfg.value = await window.api.docker.registryConfigRead(sid)
  } catch {
    registryCfg.value = null
  }
}

/** 仓库配置写完且 Docker 已重启：刷新摘要和引擎信息（data-root 等没动，但容器状态变了） */
async function onRegistryChanged() {
  void loadRegistryConfig()
  const sid = sessionId()
  if (!sid) return
  try {
    overview.value = await window.api.docker.overview(sid)
  } catch {
    /* 重启瞬间 Docker 可能还没起来，下次刷新会补上 */
  }
}

/**
 * 探测一次引擎。返回 true 表示后续可以跑 docker 命令。
 * 注意 available=false 有两种含义：确实没装（error 为空）、探测本身失败（抛异常）。
 * 前者要给安装引导，后者要给「重试」，别混成一类。
 */
async function probeEngine(): Promise<boolean> {
  const sid = sessionId()
  if (!sid) return false
  try {
    const p = await window.api.docker.probe(sid)
    installedVersion.value = p.version.replace(/^Docker version\s*/i, '').split(',')[0].trim()
    if (!p.available) {
      engineState.value = 'absent'
      return false
    }
    engineState.value = 'ready'
    return true
  } catch (err) {
    engineState.value = 'failed'
    error.value = cleanError(err)
    return false
  }
}

async function loadAll(quiet = false) {
  const sid = sessionId()
  if (!sid) return
  if (!quiet) loading.value = true
  error.value = ''
  const hadContainers = subLoaded.containers
  const hadOverview = subLoaded.overview
  subLoading.containers = !hadContainers
  subLoading.overview = !hadOverview
  try {
    // 先认引擎：没装就停在安装引导，不去执行必然失败的那一串命令
    if (!(await probeEngine())) return
    overview.value = await window.api.docker.overview(sid)
    subLoaded.overview = true
    containers.value = await window.api.docker.containers(sid)
    subLoaded.containers = true
    void loadRegistryConfig()
    loadedAt.value = Date.now()
    // 其余子页按需加载，别在打开页面时就跑 5 条命令
    await loadSub(sub.value, true)
    // 装完引擎后页签没切走也要开始轮询：上面那次 startTimer 因 absent 被挡掉了
    if (props.tab.view === 'docker') startTimer()
  } catch (err) {
    error.value = cleanError(err)
    // 从没读到过就保持未 loaded，界面显示失败态而不是「没有容器」；
    // 读到过（静默刷新/重装后波动）则保留旧数据，只靠顶部 error 提示这次没刷到。
    subLoaded.containers = hadContainers
    subLoaded.overview = hadOverview
    if (!quiet) ElMessage.error(error.value)
  } finally {
    subLoading.containers = false
    subLoading.overview = false
    loading.value = false
  }
}

async function loadSub(key: TabKey, force = false) {
  const sid = sessionId()
  if (!sid || engineState.value !== 'ready') return
  // 只在没读到过时亮「加载中」；轮询刷新已有数据不显示转圈，避免每 5 秒闪一下
  if (force && !subLoaded[key]) subLoading[key] = true
  try {
    if (key === 'containers') {
      containers.value = await window.api.docker.containers(sid)
    } else if (key === 'images') {
      images.value = await window.api.docker.images(sid)
    } else if (key === 'networks') {
      networks.value = await window.api.docker.networks(sid)
    } else if (key === 'volumes') {
      volumes.value = await window.api.docker.volumes(sid)
    } else {
      overview.value = await window.api.docker.overview(sid)
      compose.value = await window.api.docker.compose(sid)
      void loadRegistryConfig()
    }
    if (key !== 'overview') overview.value = await window.api.docker.overview(sid)
    subLoaded[key] = true
    subLoaded.overview = true
    subLoading[key] = false
    if (force) loadedAt.value = Date.now()
  } catch (err) {
    // force=切子页/手动触发，此时没读到就是没读到；轮询失败则保留已读标记
    error.value = cleanError(err)
    if (force) subLoaded[key] = false
    subLoading[key] = false
  }
}

/** 轮询只刷当前子页，5 秒一次；概览的 df 计算较重，不跟着刷 */
function startTimer() {
  stopTimer()
  if (!autoRefresh.value || engineState.value !== 'ready') return
  timer = window.setInterval(() => {
    if (props.tab.view !== 'docker' || busy.value || logVisible.value) return
    if (sub.value === 'overview') return
    void loadSub(sub.value)
  }, 5000)
}

function stopTimer() {
  if (timer) {
    window.clearInterval(timer)
    timer = undefined
  }
}

watch(
  () => props.tab.view,
  (view) => {
    if (view === 'docker') {
      if (Date.now() - loadedAt.value > 5000) void loadAll(true)
      startTimer()
    } else {
      stopTimer()
    }
  }
)

watch(sub, (key) => {
  void loadSub(key, true)
})

watch(autoRefresh, () => {
  if (props.tab.view === 'docker') startTimer()
})

onMounted(() => {
  if (props.tab.view === 'docker') {
    void loadAll()
    startTimer()
  }
  // 日志流事件：全局订阅一次，靠 streamId + logVisible 双重校验过滤晚到数据
  unsubs.push(window.api.docker.onLogData(onLogData))
  unsubs.push(window.api.docker.onLogState(onLogState))
})

onBeforeUnmount(() => {
  stopTimer()
  stopLogFollow()
  if (imageRefreshTimer) clearTimeout(imageRefreshTimer)
  if (searchTimer) window.clearTimeout(searchTimer)
  unsubs.forEach((off) => off())
  window.removeEventListener('selectionchange', onSelectionChange)
  window.removeEventListener('keydown', onLogKeydown, true)
})

/* ---------------- 展示辅助 ---------------- */

const runningCount = computed(() => containers.value.filter((c) => c.state === 'running').length)
const pausedCount = computed(() => containers.value.filter((c) => c.state === 'paused').length)
const stoppedCount = computed(
  () => containers.value.length - runningCount.value - pausedCount.value
)
/**
 * docker CLI 的输出全是英文，直接把最后一行丢给用户看很突兀
 * （典型的就是「Total reclaimed space: 0B」）。这里只从里面取数字，
 * 文案一律在渲染层用中文重新组织。
 */
const SIZE_SCALE: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 }

function parseDockerSize(text: string): number | null {
  const m = /([\d.]+)\s*([kKmMgGtTpP]?B)\b/.exec(text)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n * (SIZE_SCALE[m[2].toUpperCase()] ?? 1) : null
}

function humanSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(0)} KB`
  return `${Math.max(0, Math.round(bytes))} B`
}

/**
 * 顶部 chip 只汇总「一键清理」真正会清的三类（镜像/容器/构建缓存），不含卷。
 * 卷留给下面红色的「清理无用卷」单独负责 —— 之前把卷也算进总数，
 * 点一键清理却 0B，用户就会觉得统计和清理对不上。
 */
const ONE_CLICK_TYPES = new Set(['Images', 'Containers', 'Build Cache'])
const totalReclaimable = computed(() => {
  let bytes = 0
  for (const row of overview.value?.df ?? []) {
    if (!ONE_CLICK_TYPES.has(row.type)) continue
    const n = parseDockerSize(row.reclaimable)
    if (n) bytes += n
  }
  return bytes ? humanSize(bytes) : ''
})

/** docker system df 的 Type 和 compose ls 的状态也都是英文的，表头既然是中文就一并对齐 */
const DF_LABEL: Record<string, string> = {
  Images: '镜像',
  Containers: '容器',
  'Local Volumes': '本地卷',
  'Build Cache': '构建缓存'
}
function dfLabel(type: string): string {
  return DF_LABEL[type] ?? type
}

const COMPOSE_STATE: Record<string, string> = {
  running: '运行中',
  exited: '已停止',
  paused: '已暂停',
  restarting: '重启中',
  created: '已创建',
  dead: '异常'
}
/** 「running(4)」→「运行中(4)」；不认识的状态原样返回，别把信息吞了 */
function composeStatus(status: string): string {
  return status.replace(/^([a-z]+)/i, (w) => COMPOSE_STATE[w.toLowerCase()] ?? w)
}

/**
 * 可回收量逐类拆开：鼠标移上去能看清每类各占多少、该点哪个按钮。
 * 卷单独标注「单独清理」，免得用户以为点一键清理也能把它清掉。
 */
const reclaimRows = computed(() =>
  (overview.value?.df ?? [])
    .map((row) => ({
      label: dfLabel(row.type),
      bytes: parseDockerSize(row.reclaimable) ?? 0,
      separate: !ONE_CLICK_TYPES.has(row.type)
    }))
    .filter((r) => r.bytes > 0)
    .map((r) => ({
      label: r.label,
      size: humanSize(r.bytes),
      hint: r.separate ? '需单独清理' : ''
    }))
)

const filteredContainers = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return containers.value.filter((c) => {
    if (onlyRunning.value && c.state !== 'running') return false
    if (!kw) return true
    return (
      c.name.toLowerCase().includes(kw) ||
      c.image.toLowerCase().includes(kw) ||
      c.id.toLowerCase().includes(kw) ||
      c.ports.toLowerCase().includes(kw)
    )
  })
})

const filteredImages = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return images.value
  return images.value.filter(
    (i) =>
      `${i.repository}:${i.tag}`.toLowerCase().includes(kw) || i.id.toLowerCase().includes(kw)
  )
})

/** 状态 pill 的语义色：running 绿、paused 黄、exited 灰、dead 红、restarting 蓝 */
function stateClass(state: string): string {
  if (state === 'running') return 'on'
  if (state === 'paused') return 'warn'
  if (state === 'restarting') return 'info'
  if (state === 'dead') return 'bad'
  return 'off'
}

function stateText(state: string): string {
  const map: Record<string, string> = {
    running: '运行中',
    exited: '已退出',
    paused: '已暂停',
    created: '已创建',
    restarting: '重启中',
    dead: '已死亡',
    removing: '删除中'
  }
  return map[state] ?? state
}

function gb(bytes: number): string {
  if (!bytes) return '—'
  const v = bytes / 1024 ** 3
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} GB`
}

/** 端口列表太长时只显示前两个，其余折叠成 +N */
function shortPorts(ports: string): string {
  if (!ports) return '—'
  const items = ports
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  if (items.length <= 2) return items.join(', ')
  return `${items.slice(0, 2).join(', ')} +${items.length - 2}`
}

/* ---------------- 容器操作 ---------------- */

async function act(c: DockerContainer, action: 'start' | 'stop' | 'restart' | 'pause' | 'unpause' | 'remove', force = false) {
  const sid = sessionId()
  if (!sid) return
  const label: Record<string, string> = {
    start: '启动',
    stop: '停止',
    restart: '重启',
    pause: '暂停',
    unpause: '恢复',
    remove: '删除'
  }
  if (action === 'remove') {
    try {
      await ElMessageBox.confirm(
        `确定删除容器「${c.name}」吗？${c.state === 'running' ? '容器正在运行，会强制停止并删除。' : ''}`,
        '删除容器',
        { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
      )
    } catch {
      return
    }
    force = c.state === 'running'
  }
  busy.value = c.id
  try {
    await window.api.docker.containerAction(sid, c.id, action, force)
    ElMessage.success(`已${label[action]} ${c.name}`)
    await loadSub('containers')
    overview.value = await window.api.docker.overview(sid)
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    busy.value = ''
  }
}

/**
 * 进容器：把 docker exec 写进当前会话的终端，比在对话框里做伪 TTY 稳。
 *
 * bash 优先 —— sh 在多数镜像里是 dash/busybox ash，没有 readline，Tab 补全目录名没反应；
 * 容器外能补全是因为登录 shell 是 bash。原来的 `sh || bash` 里 sh 几乎总在，bash 永远轮不到。
 * 用 if 探测而不是 `bash || sh`：bash 不存在时后者会先甩一行 "executable file not found"，
 * 且用户正常 exit bash（非 0）会误触发 fallback 又进一次 sh。探测失败/无 shell 都走 sh。
 */
function openShell(c: DockerContainer) {
  const sid = sessionId()
  if (!sid) return
  const name = c.name.replace(/[^\w.@-]/g, '')
  const local = props.tab.kind === 'local'
  // 远端终端是 bash：用 if 探测容器里有没有 bash，优先它（Tab 补全目录名要 readline）。
  // 本地终端是 PowerShell，解析不了 POSIX 的 if/then/fi；容器里有没有 bash 交给容器自己
  // 的 sh 判断——sh 一定在，让它 exec 到 bash（有则退到 sh）即可，宿主 shell 只跑一条命令。
  const cmd = local
    ? `docker exec -it ${name} sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'`
    : `if docker exec ${name} sh -c 'command -v bash >/dev/null 2>&1'; then docker exec -it ${name} bash; else docker exec -it ${name} sh; fi`
  if (local) window.api.shell.write(sid, `${cmd}\n`)
  else window.api.ssh.write(sid, `${cmd}\n`)
  props.tab.view = 'terminal'
}

/* ---------------- 日志 ---------------- */

/** 最大化时的尺寸：留 9px 给外层窗口的边框，和主窗口贴边但不压住它的圆角 */
const MAX_WIDTH = 'calc(100vw - 18px)'
const MAX_TOP = '9px'
/** 日志弹窗的窗口态（最小化 / 最大化），和文件管理器的日志窗口一套 */
const logWin = useDialogWindow()

const logVisible = ref(false)
const logLines = ref<string[]>([])
const logText = computed(() => logLines.value.join('\n'))

/* ---- 日志搜索：无搜索词时保持整段 <pre>，不额外造上万个 DOM 节点 ---- */
const logQuery = ref('')
const logHitIndex = ref(-1)
let searchTimer: number | undefined

/** 命中位置按「行号 + 行内偏移」记，跳下一条时直接对应到渲染出来的 mark */
const logHits = computed(() => {
  const needle = logQuery.value.trim().toLowerCase()
  if (!needle) return [] as { line: number; start: number }[]
  const hits: { line: number; start: number }[] = []
  logLines.value.forEach((line, lineNo) => {
    const lower = line.toLowerCase()
    let from = 0
    let at = lower.indexOf(needle, from)
    while (at >= 0) {
      hits.push({ line: lineNo, start: at })
      from = at + needle.length
      at = lower.indexOf(needle, from)
    }
  })
  return hits
})

/** 日志格式（docker / syslog / nginx / logback / jsonl / plain），和文件日志同一份判断 */
const logFormat = computed<LogFormat>(() => detectLogFormat(logLines.value))

/**
 * 单行日志 → HTML：着色 + 搜索命中，一趟做完。
 *
 * 两件事必须在**同一趟**里做。先着色、再拿正则往字符串里插 <mark> 是不行的：
 * 命中会横跨两个着色分段（`07/Dec/2026` 被切成 07 / Dec / 2026），
 * 事后插标签会把 span 拆坏 —— 少了闭合标签，整页就崩在浏览器手里。
 * 所以先算出命中的字符区间，再拿区间去切每一个分段。原文一个字都不能改。
 *
 * 命中序号跨行累计，才和 logHits / gotoHit 的下标对齐；返回值里的 hits
 * 是本行命中数，增量追加时据此接上后续行的序号。
 */
function renderLogLine(
  line: string,
  fmt: LogFormat,
  needle: string,
  hitBase: number,
  hitIndex: number
): { html: string; cls: string; hits: number } {
  const lower = line.toLowerCase()
  const ranges: Array<{ from: number; to: number; hit: number }> = []
  let hitNo = hitBase
  if (needle) {
    let at = lower.indexOf(needle)
    while (at >= 0) {
      ranges.push({ from: at, to: at + needle.length, hit: hitNo })
      hitNo += 1
      at = lower.indexOf(needle, at + needle.length)
    }
  }

  const wrap = (text: string, cls?: LogCls): string =>
    cls
      ? `<span class="lg-${cls.replace(/\s+/g, ' lg-')}">${escapeLogHtml(text)}</span>`
      : escapeLogHtml(text)

  let html = ''
  let pos = 0
  for (const part of tokenizeLogLine(line, fmt)) {
    const from = pos
    const to = pos + part.text.length
    pos = to
    let cursor = from
    for (const r of ranges) {
      if (r.to <= from || r.from >= to) continue
      const a = Math.max(r.from, from)
      const b = Math.min(r.to, to)
      if (a > cursor) html += wrap(part.text.slice(cursor - from, a - from), part.cls)
      const cur = r.hit === hitIndex ? ' current' : ''
      html += `<mark class="log-hit${cur}">${escapeLogHtml(part.text.slice(a - from, b - from))}</mark>`
      cursor = b
    }
    if (cursor < to) html += wrap(part.text.slice(cursor - from), part.cls)
  }
  return { html, cls: logRowLevel(line), hits: hitNo - hitBase }
}

type RenderedLogLine = { html: string; cls: string; seq: number }

/**
 * 渲染结果手动维护而不是 computed —— 这是实时日志卡顿的根治点。
 *
 * 原来 `computed(() => logLines.map(render))` 依赖整个数组：日志流每推一块
 * （每秒几十次）就把最多 2 万行全部重新切词、转义、拼 HTML，Vue 再把 2 万个
 * v-html span 全 diff 一遍，日志越滚越卡。现在新行只渲染新行，旧行的 HTML
 * 字符串和 DOM 节点都不动，Vue 的 keyed diff 只插入新增的 span。
 */
const logMarkup = ref<RenderedLogLine[]>([])
/** 每行一个永不复用的序号做 v-for key：丢头部时存活行的 key 不变，Vue 只删头、只插尾 */
let logSeq = 0
let markupNeedle = ''
let markupHitIndex = -1
let markupFormat: LogFormat = 'plain'
let markupHits = 0 // 已渲染行里的命中总数，增量行接着它编 hit 序号

/** 全量重建：搜索词 / 当前命中 / 格式变了，或数据被整体替换、截断 */
function rebuildMarkup() {
  const needle = logQuery.value.trim().toLowerCase()
  const fmt = logFormat.value
  const hi = logHitIndex.value
  let n = 0
  const rows: RenderedLogLine[] = []
  for (const line of logLines.value) {
    const r = renderLogLine(line, fmt, needle, n, hi)
    rows.push({ html: r.html, cls: r.cls, seq: ++logSeq })
    n += r.hits
  }
  logMarkup.value = rows
  markupNeedle = needle
  markupHitIndex = hi
  markupFormat = fmt
  markupHits = n
}

/** 增量追加：实时日志每来一块只渲染新行，旧行 DOM 不碰 */
function appendMarkup(lines: string[]) {
  if (!lines.length) return
  const needle = logQuery.value.trim().toLowerCase()
  const fmt = logFormat.value
  const hi = logHitIndex.value
  // 搜索条件或格式变了（低频）：旧行的 current / 着色作废，退回全量重建
  if (needle !== markupNeedle || hi !== markupHitIndex || fmt !== markupFormat) {
    rebuildMarkup()
    return
  }
  let n = markupHits
  const rows: RenderedLogLine[] = []
  for (const line of lines) {
    const r = renderLogLine(line, fmt, needle, n, hi)
    rows.push({ html: r.html, cls: r.cls, seq: ++logSeq })
    n += r.hits
  }
  // push 而非整体替换：让 Vue 只插入新 span
  logMarkup.value.push(...rows)
  markupHits = n
}

async function gotoHit(delta: number) {
  const hits = logHits.value
  if (!hits.length) return
  const next = ((logHitIndex.value + delta) % hits.length + hits.length) % hits.length
  logHitIndex.value = next
  await nextTick()
  const box = logEl()
  const marks = box?.querySelectorAll('.log-hit')
  if (!box || !marks?.length || !marks[next]) return
  const target = marks[next] as HTMLElement
  // 手动滚，不用 scrollIntoView：后者会把整个弹窗一起带跑
  const top =
    target.getBoundingClientRect().top -
    box.getBoundingClientRect().top +
    box.scrollTop -
    box.clientHeight / 2
  box.scrollTop = Math.max(0, top)
}

watch(logQuery, (query) => {
  // 换关键字后原来那条"当前命中"就没意义了
  logHitIndex.value = -1
  rebuildMarkup()
  if (searchTimer) window.clearTimeout(searchTimer)
  if (!query.trim()) return
  searchTimer = window.setTimeout(() => {
    void gotoHit(1)
  }, 150)
})

// 命中序号变化只影响那条 current 高亮：搜索是低频操作，全量重建可接受
watch(logHitIndex, () => rebuildMarkup())

const logTarget = ref<DockerContainer | null>(null)
const logTail = ref(300)
const logLoading = ref(false)
/** 实时跟随：docker logs -f 长连接流，容器一吐日志立刻推过来（不是轮询快照） */
const logLive = ref(true)
/** 用户是否停在底部；向上翻看历史时不去抢滚动位置 */
const logPinned = ref(true)

/* ---- 流式日志的运行时状态（普通变量：不参与渲染，避免每块数据触发多余响应） ---- */
let logStreamId = '' // 当前流的 id；换容器/关面板后旧流的晚到数据凭这个丢弃
let logPending = '' // 行缓冲：数据块的最后一段可能是没换行的残行，等下一块拼
let logReconnects = 0 // 自动重连次数（递增退避，超过上限停）
let logReconnectTimer: number | undefined
let logFrozenQueue: string[] = []
let logThawTimer: number | undefined

/**
 * 兜底解冻：selectionchange 在「脚本清空选区 / 弹窗抢焦点」时会丢（冒烟里就踩到过），
 * 真流式没有轮询兜底，队列会永远不 flush。冻结期间挂个周期检查器，直到选区真没了才解冻。
 */
function scheduleThawCheck() {
  if (logThawTimer) return
  logThawTimer = window.setInterval(() => {
    // 面板关了、或已经不冻结了：收摊
    if (!logVisible.value || !logFrozen.value) {
      clearInterval(logThawTimer)
      logThawTimer = undefined
      return
    }
    if (!logSelectionActive()) {
      clearInterval(logThawTimer)
      logThawTimer = undefined
      flushFrozenQueue()
    }
  }, 300)
}

function logSplit(raw: string): string[] {
  const text = raw.replace(/\n+$/, '')
  return text ? text.split('\n') : []
}

function logEl(): HTMLElement | null {
  return document.querySelector('.log-body')
}

/**
 * 滚到底。
 *
 * 一次赋值不够：新到的行刚插进 DOM，这一帧的 `scrollHeight` 还没算上它们的最终高度
 * （折行、字体度量都排在这之后），于是「点了跳到最新」还差十几像素，滚动事件又把
 * pinned 打回 false —— 按钮立刻重新冒出来，看着像点了没反应。冒烟里偶发过。
 * 所以写完在下一帧按滚动容器自己核对一次，没到底再补；期间用户上翻则放弃。
 */
function scrollLogToBottom() {
  const el = logEl()
  if (el) el.scrollTop = el.scrollHeight
  requestAnimationFrame(() => {
    const box = logEl()
    if (!box || !logPinned.value) return
    if (box.scrollHeight - box.scrollTop - box.clientHeight > 8) box.scrollTop = box.scrollHeight
  })
}

function onLogScroll() {
  const el = logEl()
  if (!el) return
  // 容 24px 误差：滚轮最后一下经常差几个像素没到底
  logPinned.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}

function jumpToBottom() {
  logPinned.value = true
  scrollLogToBottom()
}

/* ---- 选中复制 ---- */

/**
 * 日志区里有没有活动的选区。
 * pre 的正文是靠 textContent 整体更新的，一更新选区就没了 ——
 * 用户拖到一半被清空，是最典型的"选不上、复制不了"。
 */
function logSelectionActive(): boolean {
  const el = logEl()
  if (!el) return false
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.toString()) return false
  return (!!sel.anchorNode && el.contains(sel.anchorNode)) ||
    (!!sel.focusNode && el.contains(sel.focusNode))
}

/** 选区还在时冻结渲染（新行先进暂存队列）；一松开（点别处 / 复制完）立刻补上落下的日志 */
const logFrozen = ref(false)

function onSelectionChange() {
  if (!logVisible.value) return
  if (logSelectionActive()) {
    logFrozen.value = true
    scheduleThawCheck()
    return
  }
  if (logFrozen.value) flushFrozenQueue()
}

async function copyText(text: string, tip: string) {
  if (!text) return
  try {
    await window.api.clipboard.write(text)
    ElMessage.success(tip)
  } catch (err) {
    ElMessage.error(`复制失败：${cleanError(err)}`)
  }
}

/* ---- 列表单元格右键复制 ---- */
/**
 * 单元格里的文字多半被 truncate 截断、靠 tooltip 才看得到全文，
 * 所以复制走剪贴板 API、传完整数据值，而不是读 DOM 上那段省略号文本。
 */
const cellMenu = reactive({ visible: false, x: 0, y: 0, text: '' })
const cellMenuItems: MenuItem[] = [{ key: 'copy-cell', label: '复制单元格', icon: 'copy' }]

function openCellMenu(ev: MouseEvent, value: unknown) {
  const text = value == null ? '' : String(value)
  if (!text) return
  cellMenu.text = text
  cellMenu.x = ev.clientX
  cellMenu.y = ev.clientY
  cellMenu.visible = true
}

function closeCellMenu() {
  cellMenu.visible = false
}

function onCellMenuPick(key: string) {
  if (key === 'copy-cell') void copyText(cellMenu.text, '已复制单元格')
  closeCellMenu()
}

async function copyAllLogs() {
  await copyText(logText.value, '复制成功')
}

/**
 * Windows/Linux 上应用菜单被摘掉了（`setApplicationMenu(null)`），
 * 不能指望系统默认的 Ctrl+C 一定把 pre 里的选区送进剪贴板，这里自己兜一手。
 */
function onLogKeydown(event: KeyboardEvent) {
  if (!logVisible.value) return
  const target = event.target instanceof HTMLElement ? event.target : null

  // 搜索框里回车 = 下一条，Shift+Enter = 上一条
  if (
    target?.closest('.log-search') &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    event.key === 'Enter'
  ) {
    event.preventDefault()
    void gotoHit(event.shiftKey ? -1 : 1)
    return
  }

  if (!(event.ctrlKey || event.metaKey) || event.altKey) return
  // Ctrl+F 聚焦日志搜索框，不走浏览器自带的页面查找
  if (event.key.toLowerCase() === 'f') {
    event.preventDefault()
    const input = document.querySelector('.log-search input') as HTMLInputElement | null
    input?.focus()
    input?.select()
    return
  }
  if (event.shiftKey) return
  // Ctrl+A 只圈日志区：浏览器默认全选作用于整个文档，会把侧边栏、标签栏的
  // 界面文字一起选进来，Ctrl+C 连 UI 文案一起复制。输入框里不抢（另有含义）。
  if (event.key.toLowerCase() === 'a') {
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    ) {
      return
    }
    const el = logEl()
    if (!el) return
    event.preventDefault()
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    return
  }
  if (event.key.toLowerCase() !== 'c') return
  if (!logSelectionActive()) return
  event.preventDefault()
  const text = window.getSelection()?.toString() ?? ''
  void copyText(text, '复制成功')
}

/** 开一条 docker logs -f 跟随流。tail：首开/手动刷新/换档位传 logTail；断线重连接续传 0 */
async function startLogFollow(tail: number, append: boolean) {
  const sid = sessionId()
  const target = logTarget.value
  if (!sid || !target || !logVisible.value) return
  stopLogFollow()
  if (!append) {
    setLogLines([])
    logPending = ''
  }
  logLoading.value = true
  try {
    const streamId = await window.api.docker.logsFollow(sid, target.name, tail)
    // 请求在途时用户可能已经关掉或换了容器：晚到的流立即关掉，别让它往面板里灌数据
    if (logTarget.value?.name !== target.name || !logVisible.value) {
      void window.api.docker.logsFollowStop(streamId)
      return
    }
    logStreamId = streamId
    logReconnects = 0
  } catch (err) {
    logStreamId = ''
    setLogLines([`读取日志失败：${cleanError(err)}`])
  } finally {
    logLoading.value = false
  }
}

/** 主动断流并取消重连计时（幂等） */
function stopLogFollow() {
  if (logReconnectTimer) {
    clearTimeout(logReconnectTimer)
    logReconnectTimer = undefined
  }
  if (logThawTimer) {
    clearInterval(logThawTimer)
    logThawTimer = undefined
  }
  if (logStreamId) {
    void window.api.docker.logsFollowStop(logStreamId)
    logStreamId = ''
  }
}

/** 整体替换日志（清空 / 重开流 / 静态快照 / 读失败）：低频，同步重建渲染结果 */
function setLogLines(lines: string[]) {
  logLines.value = lines
  rebuildMarkup()
}

function pushLogLines(lines: string[]) {
  if (!lines.length) return
  logLines.value.push(...lines)
  // 弹窗开着几小时会攒到几万行，给个上限，超出丢最早的。
  // 原来这里 slice + rebuildMarkup() 全量重建 2 万行 —— 刷屏容器每秒触发一次，
  // 渲染进程直接被打死。改成两侧同步 splice 头部：稳定 seq 做 key，存活行的
  // DOM 不碰，Vue 只删头插尾。搜索态命中序号会错位，退回低频的全量重建。
  if (logLines.value.length > 20000) {
    const drop = logLines.value.length - 20000
    logLines.value.splice(0, drop)
    if (logQuery.value.trim()) {
      rebuildMarkup()
    } else {
      logMarkup.value.splice(0, drop)
    }
  } else {
    appendMarkup(lines)
  }
  if (logPinned.value) void nextTick(scrollLogToBottom)
}

/** 一块原始数据 → 完整行。最后一段可能是残行，留在缓冲里等下一块拼 */
function onLogData(p: DockerLogEvent) {
  if (p.streamId !== logStreamId || !logVisible.value) return
  logPending += p.data
  const lines = logPending.split('\n')
  logPending = lines.pop() ?? ''
  appendLogLines(lines)
}

function appendLogLines(lines: string[]) {
  if (!lines.length) return
  // 用户正在拖选：先攒住，松手一次性补上，选区不会被重排冲掉
  if (logSelectionActive()) {
    logFrozen.value = true
    logFrozenQueue.push(...lines)
    scheduleThawCheck()
    return
  }
  flushFrozenQueue()
  pushLogLines(lines)
}

function flushFrozenQueue() {
  if (!logFrozenQueue.length) return
  logFrozen.value = false
  const q = logFrozenQueue
  logFrozenQueue = []
  pushLogLines(q)
}

/**
 * 流结束/报错：容器 restart 后 -f 会退出（容器没日志流了），recreate（换 ID）后旧 ID 没了。
 * 靠容器名自动重连 —— docker logs 按名字查，重连命中的就是新容器。
 * 重连 tail=0：历史已经在屏幕上，只接续新输出。
 */
function onLogState(p: DockerLogState) {
  if (p.streamId !== logStreamId) return
  logStreamId = ''
  // 流结束时把残行 flush 进去（decoder 最后一截可能没有换行）
  if (logPending) {
    const rest = logPending
    logPending = ''
    appendLogLines([rest])
  }
  if (!logVisible.value || !logLive.value || !logTarget.value) return
  logReconnects++
  if (logReconnects > 5) {
    pushLogLines([
      `—— 日志流已断开（${p.message || '容器停止或已删除'}），自动重连失败，请点「刷新」重试 ——`
    ])
    logLive.value = false
    return
  }
  if (logReconnects === 1) {
    pushLogLines(['—— 日志流断开（容器重启或已删除），正在自动重连… ——'])
  }
  // 递增退避：1.7s / 2.2s / 2.7s…，给容器重启留出拉起时间
  logReconnectTimer = window.setTimeout(() => {
    logReconnectTimer = undefined
    void startLogFollow(0, true)
  }, 1200 + logReconnects * 500)
}

/** 手动刷新 = 按当前档位重开流；静态模式（实时关）只拉一次快照 */
async function refreshLogs() {
  if (logLive.value) {
    await startLogFollow(logTail.value, false)
    return
  }
  const sid = sessionId()
  const target = logTarget.value
  if (!sid || !target) return
  logLoading.value = true
  try {
    const raw = await window.api.docker.containerLogs(sid, target.name, logTail.value)
    if (logTarget.value?.name !== target.name) return
    setLogLines(logSplit(raw))
  } catch (err) {
    setLogLines([`读取日志失败：${cleanError(err)}`])
  } finally {
    logLoading.value = false
  }
}

/** 切行数档位：重开流取新的 --tail */
async function reloadLogs() {
  await startLogFollow(logTail.value, false)
}

async function openLogs(c: DockerContainer) {
  logTarget.value = c
  logQuery.value = ''
  logHitIndex.value = -1
  // 上次可能被最大化/收起了，新开一个容器从正常尺寸起步
  logWin.reset()
  logVisible.value = true
  logPinned.value = true
  await startLogFollow(logTail.value, false)
}

function onLogClosed() {
  stopLogFollow()
  setLogLines([])
  logPending = ''
  logFrozenQueue = []
  logFrozen.value = false
  logTarget.value = null
}

watch(logVisible, (visible) => {
  if (!visible) {
    stopLogFollow()
    window.removeEventListener('selectionchange', onSelectionChange)
    window.removeEventListener('keydown', onLogKeydown, true)
    return
  }
  window.addEventListener('selectionchange', onSelectionChange)
  // 捕获阶段：抢在其它全局快捷键之前把选区送进剪贴板
  window.addEventListener('keydown', onLogKeydown, true)
})

/* 实时开关：开 = 接续开流（屏上已有历史就 tail=0 只拿新输出）；关 = 停流，保留已显示内容 */
watch(logLive, (live) => {
  if (!logVisible.value) return
  if (live) {
    const hasHistory = logLines.value.length > 0
    void startLogFollow(hasHistory ? 0 : logTail.value, hasHistory)
  } else {
    stopLogFollow()
  }
})

/* ---------------- 重启策略 ---------------- */

type Policy = 'no' | 'always' | 'unless-stopped' | 'on-failure'

interface PolicyOption {
  value: Policy
  label: string
  /** Docker 里的原值，运维对着日志/文档核对时用得上 */
  code: string
  hint: string
}

/**
 * 四档的说明一律写「会发生什么」，不写 docker 是怎么保存这个值的。
 * 顺序按「最保守 → 最激进」：从 no 排到 always，读起来是一条递进的路，
 * 也不会让人第一眼就选中那个「手动停了还会自己起来」的档。
 */
const POLICY_OPTIONS: PolicyOption[] = [
  {
    value: 'no',
    label: '不自动重启',
    code: 'no',
    hint: '容器退出或服务器重启后都保持停止，需要手动启动。默认就是这一档。'
  },
  {
    value: 'on-failure',
    label: '只在失败时重启',
    code: 'on-failure',
    hint: '程序异常退出（退出码不是 0）才自动拉起，正常结束不重启。可以限制次数。'
  },
  {
    value: 'unless-stopped',
    label: '总是重启，手动停的除外',
    code: 'unless-stopped',
    hint: '容器退出会自动拉起；手动停掉的保持停止，服务器重启也不会再拉起来。常驻服务推荐这一档。'
  },
  {
    value: 'always',
    label: '总是重启',
    code: 'always',
    hint: '容器退出就自动拉起。手动停掉之后，只要 Docker 服务或服务器重启，它还会再起来。'
  }
]

const policyVisible = ref(false)
const policyTarget = ref<{ id: string; name: string; compose: boolean } | null>(null)
const policyValue = ref<Policy>('no')
const policyRetries = ref(0)
const policyBusy = ref(false)

/** Compose 来源：只在弹窗打开时读一次，读不到就退回「只改运行时」那条老路 */
const policyOrigin = ref<ComposeRestartOrigin | null>(null)
const policyOriginLoading = ref(false)
const policyWriteConfig = ref(false)
const policyRecreate = ref(false)

/** 列表那一格的文案：要能塞进 104px，on-failure 的次数就缩写成 on-fail:N */
function policyText(c: DockerContainer): string {
  const p = c.restart || ''
  if (!p) return '—'
  if (p === 'on-failure') return c.restartRetries ? `on-fail:${c.restartRetries}` : 'on-failure'
  return p
}

/** 会自动起来的一律绿、受限重启黄、明确的 no 灰；没读到用空样式，不冒充 no */
function policyTone(c: DockerContainer): string {
  const p = c.restart || ''
  if (p === 'always' || p === 'unless-stopped') return 'on'
  if (p === 'on-failure') return 'warn'
  if (!p) return 'unknown'
  return 'off'
}

/** 气泡里的「这一档到底会怎么样」；「点击修改」在插槽里另起一行，不塞进字符串 */
function policyDesc(c: DockerContainer): string {
  if (!c.restart) return '没读到当前的重启策略'
  const opt = POLICY_OPTIONS.find((o) => o.value === c.restart)
  return opt ? opt.hint : `当前：${c.restart}`
}

/** Compose 建出来的容器：改完会被项目的启动配置覆盖回去，确认框里得先说一句 */
function isCompose(labels?: string): boolean {
  return String(labels || '').includes('com.docker.compose.project')
}

function openPolicy(c: {
  id: string
  name: string
  restart?: string
  restartRetries?: number
  labels?: string
}) {
  if (!sessionId()) return
  policyTarget.value = { id: c.id, name: c.name, compose: isCompose(c.labels) }
  policyValue.value = (c.restart || 'no') as Policy
  policyRetries.value = c.restartRetries || 0
  policyOrigin.value = null
  policyOriginLoading.value = isCompose(c.labels)
  policyWriteConfig.value = false
  policyRecreate.value = false
  policyVisible.value = true
  if (isCompose(c.labels)) void loadPolicyOrigin(c.id)
}

/**
 * Compose 来源是只读的，慢一点没关系；但弹窗不能等它 —— 先让用户看到策略选项，
 * 来源回来再补在下面。读失败只是不显示文件信息，不影响「只改运行时」这条路径。
 */
async function loadPolicyOrigin(id: string) {
  const sid = sessionId()
  if (!sid) return
  policyOriginLoading.value = true
  try {
    const origin = await window.api.docker.composeOrigin(sid, id)
    // 弹窗已经关掉或换了容器就别再写回状态
    if (policyTarget.value?.id !== id) return
    policyOrigin.value = origin
    // 能写配置的容器，默认勾上：用户点进来就是为了让它长期生效
    if (origin.compose && origin.writable) policyWriteConfig.value = true
  } catch {
    policyOrigin.value = null
  } finally {
    if (policyTarget.value?.id === id) policyOriginLoading.value = false
  }
}

/** 详情里点「修改」：字段从 inspect 取，和列表那条路径对齐 */
function openPolicyFromDetail() {
  const c = inspect.value
  if (!c?.Id) return
  openPolicy({
    id: c.Id,
    name: String(c.Name || '').replace(/^\//, '') || detailName.value,
    restart: c.HostConfig?.RestartPolicy?.Name,
    restartRetries: Number(c.HostConfig?.RestartPolicy?.MaximumRetryCount) || 0,
    labels: Object.keys(c.Config?.Labels ?? {})
      .map((k) => `${k}=${c.Config.Labels[k]}`)
      .join(',')
  })
}

async function refreshDetail() {
  const sid = sessionId()
  const id = inspect.value?.Id
  if (!sid || !id) return
  try {
    detail.value = await window.api.docker.containerDetail(sid, id)
  } catch {
    // 详情刷新失败不影响保存结果：策略已经写进去了，重开一次详情就能看到
  }
}

async function savePolicy() {
  const sid = sessionId()
  const t = policyTarget.value
  if (!sid || !t || policyBusy.value) return

  // 只有「能改配置文件」时才允许这两条；不写配置就没有重建的意义
  const writeConfig = !!policyOrigin.value?.compose && !!policyOrigin.value?.writable && policyWriteConfig.value
  const recreate = writeConfig && policyRecreate.value

  if (recreate) {
    try {
      await ElMessageBox.confirm(
        `会按项目配置重新创建这个容器，服务会中断几秒（卷里的数据不动，容器内临时改过的文件会丢）。\n继续吗？`,
        `重建 ${policyOrigin.value?.service || t.name}`,
        { type: 'warning', confirmButtonText: '重建并生效', cancelButtonText: '只保存', distinguishCancelAndClose: true }
      )
    } catch (err) {
      // 「只保存」继续往下走，右上角关闭 / Esc 才是放弃
      if (err !== 'cancel') return
      policyRecreate.value = false
    }
  }

  policyBusy.value = true
  try {
    const res = await window.api.docker.applyRestart(sid, t.id, policyValue.value, policyRetries.value, {
      writeConfig,
      recreate
    })
    const bits = ['重启策略已保存']
    if (res.yml) bits.push(`配置文件已更新（${res.yml.file}）`)
    if (res.recreated) bits.push('容器已重建，新配置已生效')
    else if (res.yml) bits.push('当前容器已按新策略运行，下次重建时按配置文件')
    else if (t.compose) bits.push('下次从项目里启动时会按配置文件改回去')
    ElMessage.success(bits.join('，'))
    policyVisible.value = false
    if (res.yml?.backup) {
      ElMessageBox.alert(
        `改动前的内容已备份为 ${res.yml.backup}，需要还原时把它复制回去即可。`,
        '配置文件备份',
        { confirmButtonText: '知道了' }
      ).catch(() => undefined)
    }
    await loadSub('containers', true)
    // 详情窗口开着（且是同一个容器）就一起刷新，否则关掉再开才看到新值
    if (detailVisible.value) await refreshDetail()
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    policyBusy.value = false
  }
}

/* ---------------- 详情 ---------------- */

const detailVisible = ref(false)
const detail = ref<DockerContainerDetail | null>(null)
const detailName = ref('')
const detailLoading = ref(false)

async function openDetail(c: DockerContainer) {
  const sid = sessionId()
  if (!sid) return
  detailName.value = c.name
  detail.value = null
  detailVisible.value = true
  detailLoading.value = true
  try {
    detail.value = await window.api.docker.containerDetail(sid, c.id)
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    detailLoading.value = false
  }
}

/** inspect 是 unknown，这里按 docker inspect 的公开结构取字段，取不到就空 */
const inspect = computed<Record<string, any>>(() => (detail.value?.inspect as any) ?? {})

const inspectRows = computed<
  Array<{ k: string; v: string; block?: boolean; edit?: boolean }>
>(() => {
  const c = inspect.value
  if (!c || !c.Id) return []
  const cfg = c.Config ?? {}
  const state = c.State ?? {}
  const host = c.HostConfig ?? {}
  const nets = c.NetworkSettings?.Networks ?? {}
  const netList = Object.keys(nets).map((key) => {
    const ip = nets[key]?.IPAddress
    return ip ? `${key}: ${ip}` : key
  })
  const mounts = (c.Mounts ?? []).map(
    (m: any) => `${m.Source || m.Name} → ${m.Destination} (${m.Mode || m.Type})`
  )
  const ports = Object.keys(c.NetworkSettings?.Ports ?? {}).map((p) => p)
  const cmd = Array.isArray(cfg.Cmd) ? cfg.Cmd.join(' ') : ''
  const entry = Array.isArray(cfg.Entrypoint) ? cfg.Entrypoint.join(' ') : cfg.Entrypoint || ''
  const restartPolicy = host.RestartPolicy?.Name || 'no'
  const restartMax = Number(host.RestartPolicy?.MaximumRetryCount) || 0
  // on-failure 的次数必须一起显示：只写 on-failure 看不出「无限重试」还是「试 3 次就放弃」
  const restartText =
    restartPolicy === 'on-failure' && restartMax > 0
      ? `on-failure（最多 ${restartMax} 次）`
      : restartPolicy
  const env = (cfg.Env ?? []) as string[]
  return [
    { k: '容器 ID', v: c.Id },
    { k: '镜像', v: cfg.Image || '' },
    { k: '启动命令', v: [entry, cmd].filter(Boolean).join(' ') || '—' },
    { k: '状态', v: `${state.Status || ''}${state.ExitCode ? `（退出码 ${state.ExitCode}）` : ''}` },
    { k: '创建时间', v: c.Created || '' },
    { k: '启动时间', v: state.StartedAt || '' },
    { k: '重启策略', v: restartText, edit: true },
    { k: '工作目录', v: cfg.WorkingDir || '—' },
    { k: '网络', v: netList.join('；') || '—' },
    { k: '端口', v: ports.join('；') || '—' },
    { k: '挂载', v: mounts.join('；') || '—' },
    { k: '日志驱动', v: host.LogConfig?.Type || '—' },
    { k: '日志路径', v: c.LogPath || '—' },
    { k: '宿主 PID', v: String(state.Pid ?? '—') },
    { k: '环境变量', v: env.length ? env.join('\n') : '—', block: true }
  ]
})

/* ---------------- 镜像 / 网络 / 卷 ---------------- */

const pullRef = ref('')
const pulling = ref(false)

async function pullImage() {
  const sid = sessionId()
  const ref0 = pullRef.value.trim()
  if (!sid || !ref0) return
  pulling.value = true
  try {
    const out = await window.api.docker.pullImage(sid, ref0)
    // 末行是「Status: Downloaded newer image for nginx:latest」，只判状态，不复读英文
    const upToDate = /up to date|Image is up to date/i.test(out)
    ElMessage.success(upToDate ? `镜像已是最新：${ref0}` : `拉取完成：${ref0}`)
    pullRef.value = ''
    await loadSub('images', true)
    overview.value = await window.api.docker.overview(sid)
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    pulling.value = false
  }
}

/**
 * 镜像导出：docker save → 下载 tar。
 * 默认文件名要过滤 Windows 非法字符（repo:tag 里的冒号、仓库名里的斜杠）。
 * 大镜像可能几百 MB ~ 几 GB，进度统一走底部「传输」列表，这里只管选路径和报错。
 *
 * 导入/导出可并发：主进程每条 IPC 各自开 exec 通道和 SFTP 传输（按 transferId 区分），
 * 界面这边只登记"有哪些任务在跑"用于显示计数，不再拿一个布尔把按钮全锁死。
 */
const imageTasks = ref(new Set<string>())
const exportingRefs = ref(new Map<string, number>())
let imageTaskSeq = 0

const imageTaskCount = computed(() => imageTasks.value.size)
/** 每个镜像单独记数：同一个镜像同时导出两次也能正确显示"进行中" */
function imageExporting(ref0: string) {
  return (exportingRefs.value.get(ref0) ?? 0) > 0
}

function addTask(id: string) {
  const next = new Set(imageTasks.value)
  next.add(id)
  imageTasks.value = next
}

function removeTask(id: string) {
  const next = new Set(imageTasks.value)
  next.delete(id)
  imageTasks.value = next
}

function addExport(ref0: string) {
  const next = new Map(exportingRefs.value)
  next.set(ref0, (next.get(ref0) ?? 0) + 1)
  exportingRefs.value = next
}

function removeExport(ref0: string) {
  const next = new Map(exportingRefs.value)
  const n = (next.get(ref0) ?? 0) - 1
  if (n <= 0) next.delete(ref0)
  else next.set(ref0, n)
  exportingRefs.value = next
}

/** 多个导入同时结束时，刷新合并成一次，避免几个请求互相盖列表 */
let imageRefreshTimer: ReturnType<typeof setTimeout> | undefined
function scheduleImageRefresh(sid: string) {
  if (imageRefreshTimer) clearTimeout(imageRefreshTimer)
  imageRefreshTimer = setTimeout(() => {
    imageRefreshTimer = undefined
    if (sessionId() !== sid) return
    void (async () => {
      try {
        await loadSub('images', true)
        overview.value = await window.api.docker.overview(sid)
      } catch {
        /* 单个任务的失败已经各自提示过，这里不再刷一条 */
      }
    })()
  }, 400)
}

async function exportImage(img: DockerImage) {
  const sid = sessionId()
  const ref0 = `${img.repository}:${img.tag}`
  if (!sid) return
  const name = `${ref0.replace(/[\\/:*?"<>|]/g, '_')}.tar`
  const localPath = await window.api.dialog.pickSave(name)
  if (!localPath) return
  const taskId = `export-${++imageTaskSeq}`
  addTask(taskId)
  addExport(ref0)
  try {
    const done = await window.api.docker.imageExport(sid, ref0, localPath)
    if (done) ElMessage.success(`镜像已导出：${localPath}`)
    else ElMessage.info('已取消导出')
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    removeExport(ref0)
    removeTask(taskId)
  }
}

/** 镜像导入：本地 tar → 上传 → docker load。多选时每个文件各起一条任务、并发跑 */
async function importImage() {
  const sid = sessionId()
  if (!sid) return
  const paths = await window.api.dialog.pickFiles([
    // docker load 自己也吃 gzip 过的归档（docker save | gzip），别只放 tar 出来
    { name: 'Docker 镜像包', extensions: ['tar', 'gz', 'tgz'] },
    { name: '所有文件', extensions: ['*'] }
  ])
  if (!paths.length) return
  await Promise.all(paths.map((p) => importOne(sid, p)))
}

async function importOne(sid: string, localPath: string) {
  const taskId = `import-${++imageTaskSeq}`
  addTask(taskId)
  try {
    const out = await window.api.docker.imageImport(sid, localPath)
    if (!out) {
      ElMessage.info('已取消导入')
      return
    }
    // docker load 的收尾是「Loaded image: xxx」或「Loaded image ID: sha256:…」
    const loaded = out
      .split('\n')
      .map((l) => /Loaded image(?: ID)?:\s*(\S+)/.exec(l)?.[1])
      .filter((v): v is string => !!v)
    if (loaded.length > 1) ElMessage.success(`已导入 ${loaded.length} 个镜像`)
    else if (loaded.length === 1) {
      const id = loaded[0]
      ElMessage.success(
        id.startsWith('sha256:') ? `已导入镜像（ID ${id.slice(7, 19)}）` : `已导入镜像 ${id}`
      )
    } else ElMessage.success('镜像导入完成')
    scheduleImageRefresh(sid)
  } catch (err) {
    const msg = cleanError(err)
    // 选错文件（把 Compose 项目包当成镜像包）时这话有两三行，toast 里挤成一团看不清
    if (msg.includes('Compose 项目的导出包')) {
      ElMessageBox.alert(msg, '这个文件不是镜像包', {
        type: 'warning',
        confirmButtonText: '知道了'
      }).catch(() => {})
    } else ElMessage.error(msg)
  } finally {
    removeTask(taskId)
  }
}

async function removeImage(img: DockerImage) {
  const sid = sessionId()
  if (!sid) return
  const ref0 = `${img.repository}:${img.tag}`
  try {
    await ElMessageBox.confirm(`确定删除镜像「${ref0}」吗？`, '删除镜像', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  try {
    await window.api.docker.removeImage(sid, img.id, false)
    ElMessage.success(`已删除 ${ref0}`)
    await loadSub('images')
    overview.value = await window.api.docker.overview(sid)
  } catch (err) {
    // 被容器占用时 docker 会拒绝，提示里带 force 的后续动作
    try {
      await ElMessageBox.confirm(
        `${cleanError(err)}\n\n要强制删除吗？（-f，可能留下悬空层）`,
        '删除失败',
        { type: 'warning', confirmButtonText: '强制删除', cancelButtonText: '取消' }
      )
      await window.api.docker.removeImage(sid, img.id, true)
      ElMessage.success(`已强制删除 ${ref0}`)
      await loadSub('images')
    } catch (inner) {
      if (inner !== 'cancel' && inner !== 'close') ElMessage.error(cleanError(inner))
    }
  }
}

async function removeNetwork(net: DockerNetwork) {
  const sid = sessionId()
  if (!sid) return
  try {
    await ElMessageBox.confirm(`确定删除网络「${net.name}」吗？`, '删除网络', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  try {
    await window.api.docker.removeNetwork(sid, net.id)
    ElMessage.success(`已删除网络 ${net.name}`)
    await loadSub('networks')
  } catch (err) {
    ElMessage.error(cleanError(err))
  }
}

async function removeVolume(vol: DockerVolume) {
  const sid = sessionId()
  if (!sid) return
  try {
    await ElMessageBox.confirm(
      `确定删除卷「${vol.name}」吗？卷里是容器的持久化数据，删除后不可恢复。`,
      '删除卷',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  try {
    await window.api.docker.removeVolume(sid, vol.name)
    ElMessage.success(`已删除卷 ${vol.name}`)
    await loadSub('volumes')
  } catch (err) {
    ElMessage.error(cleanError(err))
  }
}

/** 清理：每一项都二次确认，卷清理单独标红说明会丢数据 */
async function prune(target: 'container' | 'image' | 'volume' | 'builder' | 'all') {
  const sid = sessionId()
  if (!sid) return
  const label: Record<string, string> = {
    container: '所有已停止的容器',
    image: '所有未被容器使用的镜像（含已拉取但没在跑的，再启动需重新 build 或 pull）',
    volume: '所有未被使用的卷（数据会丢）',
    builder: '所有构建缓存',
    all: '已停止容器 + 未使用镜像 + 构建缓存（不含卷）'
  }
  try {
    await ElMessageBox.confirm(`确定清理${label[target]}吗？操作不可恢复。`, '清理资源', {
      type: target === 'volume' ? 'error' : 'warning',
      confirmButtonText: '清理',
      cancelButtonText: '取消'
    })
  } catch {
    return
  }
  busy.value = `prune-${target}`
  try {
    const out = await window.api.docker.prune(sid, target)
    // docker 收尾行是「Total reclaimed space: 6.61GB」，英文不能直接弹给用户
    const tail = /Total reclaimed space:(.*)/i.exec(out)?.[1] ?? ''
    const bytes = parseDockerSize(tail)
    const what: Record<string, string> = {
      container: '已停止的容器',
      image: '未使用的镜像',
      volume: '未使用的卷',
      builder: '构建缓存'
    }
    if (bytes === null) ElMessage.success('清理完成')
    else if (bytes < 1) {
      ElMessage.info(target === 'all' ? '没有可清理的内容' : `没有${what[target]}需要清理`)
    } else ElMessage.success(`清理完成，释放 ${humanSize(bytes)}`)
    await loadAll(true)
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    busy.value = ''
  }
}

function reload() {
  keyword.value = ''
  // 不在这里把 engineState 打回 unknown：万一还是没装，页面会闪一下空表格再回来。
  // probeEngine 自己会重新判定。
  void loadAll()
}
</script>

<template>
  <div class="dk">
    <!-- 没装 Docker：整页换成安装引导。这台机器上此刻最该做的就是装引擎，
         摆一排「0 容器 / 0 镜像」的空表格反而像页面坏了。 -->
    <div v-if="engineState === 'absent'" class="dk-install">
      <div class="di-card">
        <div class="di-icon"><el-icon><Box /></el-icon></div>
        <h3>这台服务器还没有安装 Docker</h3>
        <p class="di-sub">
          安装包已内置，覆盖 x86_64 / aarch64 / ARM 32 位 / ppc64le / s390x / riscv64，
          上传后自动装好并注册开机自启，<b>服务器不需要连外网</b>。
        </p>
        <div class="di-facts">
          <span>离线包直传</span>
          <span>自动配置服务</span>
          <span>失败自动回滚</span>
        </div>
        <div class="di-acts">
          <el-button
            type="primary"
            :icon="Download"
            :disabled="!sessionId()"
            @click="installVisible = true"
          >
            一键安装 Docker
          </el-button>
          <el-button text :loading="loading" @click="reload">重新检测</el-button>
        </div>
        <p class="di-hint">
          已经用 yum / apt 装过？点「重新检测」刷新。安装前会先做一轮环境预检，
          内核、架构、权限、磁盘不满足会直接说明原因，不会装一半停下。
        </p>
      </div>
    </div>

    <template v-else>
      <!-- 顶部条：docker 版本 + 容器/镜像计数 + 刷新 -->
      <div class="dk-bar">
      <el-tooltip :content="overview?.info.serverVersion || installedVersion || ''" placement="top" :show-after="400">
        <span class="engine mono">
        Docker {{ overview?.info.serverVersion || installedVersion || '—' }}
        </span>
      </el-tooltip>
      <span class="chip on"><i />{{ runningCount }} 运行</span>
      <span v-if="pausedCount" class="chip warn">{{ pausedCount }} 暂停</span>
      <span class="chip off">{{ stoppedCount }} 停止</span>
      <span class="chip">{{ images.length || overview?.info.images || 0 }} 镜像</span>
      <el-tooltip
        v-if="totalReclaimable"
        placement="bottom-start"
        :show-after="150"
        popper-class="reclaim-tip"
      >
        <template #content>
          <div class="rt-t">「一键可清理」是什么</div>
          <p class="rt-p">点「一键清理」能立刻释放的空间：停止的容器、未使用的镜像、构建缓存。不影响正在运行的服务。</p>
          <ul class="rt-list">
            <li v-for="r in reclaimRows" :key="r.label">
              <span>{{ r.label }}<em v-if="r.hint">{{ r.hint }}</em></span><b>{{ r.size }}</b>
            </li>
          </ul>
          <p class="rt-p dim">
            卷里可能有要留的数据，<b>一键清理不含卷</b>。要清卷请单独点下方红色的「清理无用卷」，且只清没有容器在用的匿名卷。
          </p>
        </template>
        <span class="chip reclaim">
          一键可清理 {{ totalReclaimable }}
          <el-icon class="hint"><QuestionFilled /></el-icon>
        </span>
      </el-tooltip>
      <div class="grow" />
      <span v-if="loadedAt" class="stamp">{{ new Date(loadedAt).toLocaleTimeString('zh-CN') }}</span>
      <el-tooltip :content="autoRefresh ? '关闭自动刷新（5 秒）' : '开启自动刷新（5 秒）'" :show-after="400">
        <button
          class="icon-btn"
          :class="{ off: !autoRefresh }"
          :aria-label="autoRefresh ? '关闭自动刷新' : '开启自动刷新'"
          @click="autoRefresh = !autoRefresh"
        >
          <el-icon><Loading v-if="autoRefresh" /><VideoPause v-else /></el-icon>
        </button>
      </el-tooltip>
      <el-tooltip content="刷新" :show-after="400">
        <button class="icon-btn" aria-label="刷新" :disabled="loading" @click="reload">
          <el-icon :class="{ spin: loading }"><Refresh /></el-icon>
        </button>
      </el-tooltip>
    </div>

    <!-- 子页签 -->
    <div class="dk-sub">
      <div class="seg">
        <button
          v-for="t in subTabs"
          :key="t.key"
          class="seg-btn"
          :class="{ active: sub === t.key }"
          @click="sub = t.key"
        >
          <el-icon><component :is="t.icon" /></el-icon>
          {{ t.label }}
        </button>
      </div>

      <template v-if="sub === 'containers' || sub === 'images'">
        <el-input
          v-model="keyword"
          class="kw"
          size="small"
          placeholder="搜索名称 / 镜像 / 端口"
          :prefix-icon="Search"
          clearable
        />
      </template>
      <el-checkbox v-if="sub === 'containers'" v-model="onlyRunning" size="small" class="only-on">
        只看运行中
      </el-checkbox>

      <div class="grow" />
      <template v-if="sub === 'images'">
        <el-input
          v-model="pullRef"
          class="pull"
          size="small"
          placeholder="拉取镜像，如 nginx:1.27"
          @keyup.enter="pullImage"
        />
        <el-button size="small" type="primary" plain :loading="pulling" @click="pullImage">
          拉取
        </el-button>
        <el-button class="image-import" size="small" :icon="Upload" @click="importImage">
          导入<span v-if="imageTaskCount" class="task-count">{{ imageTaskCount }}</span>
        </el-button>
      </template>
    </div>

    <div v-if="error" class="err-bar">
      <el-icon><InfoFilled /></el-icon>
      <span class="mono">{{ error }}</span>
      <el-button text size="small" @click="reload">重试</el-button>
      <el-button
        v-if="sessionId()"
        text
        size="small"
        type="primary"
        class="install-entry"
        @click="installVisible = true"
      >
        {{ engineInstalled ? '重装 Docker' : '一键安装 Docker' }}
      </el-button>
    </div>

    <div class="dk-body" :class="sub">
      <!-- 当前子页从没读到过：加载中显示转圈，失败显示失败态。
           绝不能在这种状态下让下面的「没有容器」空态露出来 —— 那会把「没读到」说成「确实为空」。 -->
      <div v-if="!subLoaded[sub] && error" class="state state-failed">
        <el-icon><InfoFilled /></el-icon>
        <p>没能读到 Docker 信息</p>
        <p class="fail-reason mono">{{ error }}</p>
        <el-button size="small" type="primary" plain @click="reload">重试</el-button>
      </div>
      <!-- 没读到且没报错：默认就是「还在等首次结果」，包括刚进页面 engineState 还是 unknown 的瞬间 -->
      <div v-else-if="!subLoaded[sub]" class="state">
        <div class="spinner" />
        <p>正在读取 Docker 信息…</p>
      </div>

      <!-- 容器 -->
      <template v-else-if="sub === 'containers'">
        <div class="thead">
          <span class="c-name">名称</span>
          <span class="c-image">镜像</span>
          <span class="c-state">状态</span>
          <span class="c-ports">端口</span>
          <span class="c-age">创建</span>
          <span class="c-pol">重启</span>
          <span class="c-act">操作</span>
        </div>
        <div v-if="!filteredContainers.length" class="empty">没有容器</div>
        <div v-for="c in filteredContainers" :key="c.id" class="row" :data-compose="isCompose(c.labels) ? '1' : ''">
          <span class="c-name" @contextmenu.prevent="openCellMenu($event, c.name)">
            <el-icon class="row-ic" :class="stateClass(c.state)"><Box /></el-icon>
            <el-tooltip :content="c.name" placement="top" :show-after="400">
              <span class="nm truncate">{{ c.name }}</span>
            </el-tooltip>
            <span class="sid mono">{{ c.id.slice(0, 12) }}</span>
          </span>
          <el-tooltip :content="c.image" placement="top" :show-after="400">
            <span class="c-image mono truncate" @contextmenu.prevent="openCellMenu($event, c.image)">{{ c.image }}</span>
          </el-tooltip>
          <span class="c-state" @contextmenu.prevent="openCellMenu($event, c.status || stateText(c.state))">
            <span class="pill" :class="stateClass(c.state)">{{ stateText(c.state) }}</span>
            <el-tooltip :content="c.status" placement="top" :show-after="400">
              <span class="status-text truncate">{{ c.status }}</span>
            </el-tooltip>
          </span>
          <el-tooltip :content="c.ports" placement="top" :show-after="400">
            <span class="c-ports mono truncate" @contextmenu.prevent="openCellMenu($event, c.ports)">{{ shortPorts(c.ports) }}</span>
          </el-tooltip>
          <span class="c-age" @contextmenu.prevent="openCellMenu($event, c.runningFor || c.created)">{{ c.runningFor || c.created }}</span>
          <!-- 重启策略本身就是一个入口：看一眼「这台会不会自己起来」，点一下就能改 -->
          <el-tooltip placement="top" :show-after="400" popper-class="pol-tip">
            <template #content>
              <div class="pt-desc">{{ policyDesc(c) }}</div>
              <div class="pt-note">点击修改</div>
            </template>
            <button
              class="c-pol"
              :class="policyTone(c)"
              data-op="policy"
              @click="openPolicy(c)"
            >
              {{ policyText(c) }}
            </button>
          </el-tooltip>
          <span class="c-act">
            <!-- 运行控制：▶ / ■ 这一对是 Docker 世界的通用语汇 -->
            <el-tooltip
              v-if="c.state !== 'running' && c.state !== 'paused'"
              content="启动"
              :show-after="400"
            >
              <button class="op go" data-op="start" :disabled="busy === c.id" @click="act(c, 'start')">
                <OpIcon name="start" />
              </button>
            </el-tooltip>
            <el-tooltip v-if="c.state === 'running'" content="停止" :show-after="400">
              <button class="op go" data-op="stop" :disabled="busy === c.id" @click="act(c, 'stop')">
                <OpIcon name="stop" />
              </button>
            </el-tooltip>
            <el-tooltip v-if="c.state === 'paused'" content="恢复运行" :show-after="400">
              <button class="op go" data-op="unpause" :disabled="busy === c.id" @click="act(c, 'unpause')">
                <OpIcon name="resume" />
              </button>
            </el-tooltip>
            <el-tooltip v-if="c.state === 'running'" content="重启" :show-after="400">
              <button class="op" data-op="restart" :disabled="busy === c.id" @click="act(c, 'restart')">
                <OpIcon name="restart" />
              </button>
            </el-tooltip>
            <el-tooltip v-if="c.state === 'running'" content="暂停" :show-after="400">
              <button class="op" data-op="pause" :disabled="busy === c.id" @click="act(c, 'pause')">
                <OpIcon name="pause" />
              </button>
            </el-tooltip>

            <!-- 只读：进去看，不改状态 -->
            <i class="op-sep" />
            <el-tooltip v-if="c.state === 'running'" content="进入容器终端" :show-after="400">
              <button class="op" data-op="shell" @click="openShell(c)">
                <OpIcon name="terminal" />
              </button>
            </el-tooltip>
            <el-tooltip content="日志" :show-after="400">
              <button class="op" data-op="logs" @click="openLogs(c)">
                <OpIcon name="logs" />
              </button>
            </el-tooltip>
            <el-tooltip content="详情" :show-after="400">
              <button class="op" data-op="detail" @click="openDetail(c)">
                <OpIcon name="detail" />
              </button>
            </el-tooltip>

            <!-- 不可逆 -->
            <i class="op-sep" />
            <el-tooltip content="删除" :show-after="400">
              <button class="op del" data-op="remove" :disabled="busy === c.id" @click="act(c, 'remove')">
                <OpIcon name="remove" />
              </button>
            </el-tooltip>
          </span>
        </div>
      </template>

      <!-- 镜像 -->
      <template v-else-if="sub === 'images'">
        <div class="thead">
          <span class="c-image-wide">仓库:标签</span>
          <span class="c-id">镜像 ID</span>
          <span class="c-size">大小</span>
          <span class="c-age">创建</span>
          <span class="c-act">操作</span>
        </div>
        <div v-if="!filteredImages.length" class="empty">没有镜像</div>
        <div v-for="img in filteredImages" :key="img.id + img.tag" class="row">
          <span class="c-image-wide" @contextmenu.prevent="openCellMenu($event, `${img.repository}:${img.tag}`)">
            <el-icon class="row-ic"><Files /></el-icon>
            <el-tooltip :content="`${img.repository}:${img.tag}`" placement="top" :show-after="400">
              <span class="nm truncate">
              {{ img.repository }}<span class="tag">:{{ img.tag }}</span>
              </span>
            </el-tooltip>
          </span>
          <span class="c-id mono truncate" @contextmenu.prevent="openCellMenu($event, img.id)">{{ img.id }}</span>
          <span class="c-size" @contextmenu.prevent="openCellMenu($event, img.size)">{{ img.size }}</span>
          <span class="c-age" @contextmenu.prevent="openCellMenu($event, img.created)">{{ img.created }}</span>
          <span class="c-act">
            <el-tooltip
              :content="imageExporting(`${img.repository}:${img.tag}`) ? '导出中，可继续并行导出' : '导出镜像（可拿到别的机器导入）'"
              :show-after="400"
            >
              <button
                class="op op-export"
                :class="{ busy: imageExporting(`${img.repository}:${img.tag}`) }"
                @click="exportImage(img)"
              >
                <el-icon><Download /></el-icon>
              </button>
            </el-tooltip>
            <span class="op-sep" />
            <el-tooltip content="删除镜像" :show-after="400">
              <button class="op del" @click="removeImage(img)"><OpIcon name="remove" /></button>
            </el-tooltip>
          </span>
        </div>
      </template>

      <!-- 网络 -->
      <template v-else-if="sub === 'networks'">
        <div class="thead">
          <span class="c-name">名称</span>
          <span class="c-id">网络 ID</span>
          <span class="c-driver">驱动</span>
          <span class="c-scope">范围</span>
          <span class="c-act">操作</span>
        </div>
        <div v-if="!networks.length" class="empty">没有自定义网络</div>
        <div v-for="net in networks" :key="net.id" class="row">
          <span class="c-name" @contextmenu.prevent="openCellMenu($event, net.name)">
            <el-icon class="row-ic"><Grid /></el-icon>
            <span class="nm truncate">{{ net.name }}</span>
            <span v-if="net.internal" class="tag">internal</span>
          </span>
          <span class="c-id mono truncate" @contextmenu.prevent="openCellMenu($event, net.id)">{{ net.id.slice(0, 12) }}</span>
          <span class="c-driver" @contextmenu.prevent="openCellMenu($event, net.driver)">{{ net.driver }}</span>
          <span class="c-scope" @contextmenu.prevent="openCellMenu($event, net.scope)">{{ net.scope }}</span>
          <span class="c-act">
            <el-tooltip content="删除网络" :show-after="400">
              <button class="op del" @click="removeNetwork(net)"><OpIcon name="remove" /></button>
            </el-tooltip>
          </span>
        </div>
      </template>

      <!-- 卷 -->
      <template v-else-if="sub === 'volumes'">
        <div class="thead">
          <span class="c-name">卷名</span>
          <span class="c-driver">驱动</span>
          <span class="c-scope">范围</span>
          <span class="c-act">操作</span>
        </div>
        <div v-if="!volumes.length" class="empty">没有卷</div>
        <div v-for="vol in volumes" :key="vol.name" class="row">
          <span class="c-name" @contextmenu.prevent="openCellMenu($event, vol.name)">
            <el-icon class="row-ic"><FolderOpened /></el-icon>
            <span class="nm truncate">{{ vol.name }}</span>
          </span>
          <span class="c-driver" @contextmenu.prevent="openCellMenu($event, vol.driver)">{{ vol.driver }}</span>
          <span class="c-scope" @contextmenu.prevent="openCellMenu($event, vol.scope)">{{ vol.scope }}</span>
          <span class="c-act">
            <el-tooltip content="删除卷" :show-after="400">
              <button class="op del" @click="removeVolume(vol)"><OpIcon name="remove" /></button>
            </el-tooltip>
          </span>
        </div>
      </template>

      <!-- 概览 -->
      <template v-else>
        <div class="ov-grid">
          <section class="block">
            <h4><el-icon><InfoFilled /></el-icon>引擎</h4>
            <div class="kv install-row">
              <span class="k">安装状态</span>
              <span class="v">
                {{ engineInstalled ? `已安装 ${overview?.info.serverVersion || installedVersion}` : '未检测到 Docker' }}
              </span>
              <el-tooltip
                :content="engineInstalled ? '替换为内置版本，数据目录 /var/lib/docker 保留' : '安装内置的 Docker 与 Compose'"
                :show-after="400"
                placement="left"
              >
                <button class="kv-act" :disabled="!sessionId()" @click="installVisible = true">
                  {{ engineInstalled ? '重装' : '安装' }}
                </button>
              </el-tooltip>
            </div>
            <div class="kv"><span class="k">主机</span><span class="v mono">{{ overview?.info.name || '—' }}</span></div>
            <div class="kv"><span class="k">版本</span><span class="v mono">{{ overview?.info.serverVersion || '—' }}</span></div>
            <div class="kv"><span class="k">系统</span><span class="v">{{ overview?.info.operatingSystem || '—' }}</span></div>
            <div class="kv"><span class="k">内核</span><span class="v mono">{{ overview?.info.kernelVersion || '—' }}</span></div>
            <div class="kv"><span class="k">架构</span><span class="v mono">{{ overview?.info.architecture || '—' }}</span></div>
            <div class="kv"><span class="k">存储驱动</span><span class="v mono">{{ overview?.info.driver || '—' }}</span></div>
            <div class="kv">
              <span class="k">数据目录</span>
              <el-tooltip :content="overview?.info.rootDir" placement="top" :show-after="400">
                <span class="v mono truncate">{{ overview?.info.rootDir || '—' }}</span>
              </el-tooltip>
              <button class="kv-act" :disabled="!sessionId()" @click="dataRootVisible = true">修改</button>
            </div>
            <div class="kv registry-config">
              <span class="k">仓库配置</span>
              <el-tooltip :content="registrySummaryDetail" placement="top" :show-after="400">
                <span class="v mono truncate">{{ registrySummary }}</span>
              </el-tooltip>
              <button class="kv-act" :disabled="!sessionId()" @click="registryVisible = true">修改</button>
            </div>
            <div class="kv"><span class="k">CPU / 内存</span><span class="v">{{ overview?.info.cpus || 0 }} 核 / {{ gb(overview?.info.memoryTotal || 0) }}</span></div>
            <div class="kv"><span class="k">Swarm</span><span class="v">{{ overview?.info.swarm ? '已启用' : '未启用' }}</span></div>
            <div v-if="overview?.info.warnings" class="kv">
              <span class="k">警告</span><span class="v warn-text">{{ overview.info.warnings }}</span>
            </div>
          </section>

          <section class="block">
            <h4><el-icon><Coin /></el-icon>资源占用与可回收</h4>
            <div class="df-head">
              <span class="df-type">类型</span>
              <span class="df-num">总数</span>
              <span class="df-num">活跃</span>
              <span class="df-size">大小</span>
              <el-tooltip
                placement="top"
                :show-after="150"
                content="该行对应的按钮能释放的空间。镜像/容器/缓存走「一键清理」；卷走红色「清理无用卷」，且只含没有容器在用的匿名卷。"
              >
                <span class="df-size df-help">
                  可回收<el-icon class="hint"><QuestionFilled /></el-icon>
                </span>
              </el-tooltip>
            </div>
            <div v-for="row in overview?.df ?? []" :key="row.type" class="df-row">
              <span class="df-type" @contextmenu.prevent="openCellMenu($event, dfLabel(row.type))">{{ dfLabel(row.type) }}</span>
              <span class="df-num" @contextmenu.prevent="openCellMenu($event, row.total)">{{ row.total }}</span>
              <span class="df-num" @contextmenu.prevent="openCellMenu($event, row.active)">{{ row.active }}</span>
              <span class="df-size mono" @contextmenu.prevent="openCellMenu($event, row.size)">{{ row.size }}</span>
              <span class="df-size mono reclaim" @contextmenu.prevent="openCellMenu($event, row.reclaimable)">{{ row.reclaimable }}</span>
            </div>
            <div class="prune-row">
              <el-button size="small" :loading="busy === 'prune-container'" @click="prune('container')">
                清理停止的容器
              </el-button>
              <el-button size="small" :loading="busy === 'prune-image'" @click="prune('image')">
                清理未用镜像
              </el-button>
              <el-button size="small" :loading="busy === 'prune-builder'" @click="prune('builder')">
                清理构建缓存
              </el-button>
              <el-button size="small" type="danger" plain :loading="busy === 'prune-volume'" @click="prune('volume')">
                清理未用卷
              </el-button>
              <el-button size="small" type="danger" :loading="busy === 'prune-all'" @click="prune('all')">
                一键清理
              </el-button>
            </div>
          </section>

          <section class="block wide">
            <div class="sec-head">
              <h4><el-icon><Grid /></el-icon>Compose 项目</h4>
              <el-button
                class="cmp-import-btn"
                size="small"
                :icon="Upload"
                :disabled="!sessionId()"
                @click="importCompose"
              >
                导入项目
              </el-button>
            </div>
            <div v-if="!compose.length" class="empty small">
              没有检测到运行中的 compose 项目，点右上角「导入项目」可把之前导出的项目包一键恢复
            </div>
            <div v-for="p in compose" :key="p.name" class="cmp-wrap">
              <div class="compose-row">
                <el-tooltip
                  :content="composeOpen === p.name ? '收起服务' : '展开看每个服务的状态与日志'"
                  placement="top"
                  :show-after="400"
                >
                  <button
                    class="cmp-caret"
                    :class="{ open: composeOpen === p.name }"
                    :aria-label="composeOpen === p.name ? '收起服务' : '展开服务'"
                    @click="toggleCompose(p)"
                  >
                    <el-icon><ArrowRight /></el-icon>
                  </button>
                </el-tooltip>
                <span class="nm mono" @contextmenu.prevent="openCellMenu($event, p.name)">{{ p.name }}</span>
                <span class="pill" :class="p.status.includes('running') ? 'on' : 'off'" @contextmenu.prevent="openCellMenu($event, composeStatus(p.status))">
                  {{ composeStatus(p.status) }}
                </span>
                <el-tooltip :content="p.configFiles" placement="top" :show-after="400">
                  <span class="path mono truncate" @contextmenu.prevent="openCellMenu($event, p.configFiles)">{{ p.configFiles }}</span>
                </el-tooltip>
                <span class="cmp-ops">
                  <el-icon v-if="busy === `compose-${p.name}`" class="spin"><Loading /></el-icon>
                  <template v-else>
                    <el-tooltip
                      :content="
                        p.status.includes('running')
                          ? '重启项目（restart）'
                          : '启动项目（up -d）'
                      "
                      :show-after="400"
                    >
                      <button
                        class="op"
                        :disabled="!!busy"
                        @click="composeAct(p, p.status.includes('running') ? 'restart' : 'up')"
                      >
                        <OpIcon :name="p.status.includes('running') ? 'restart' : 'start'" />
                      </button>
                    </el-tooltip>
                    <el-tooltip content="拉取项目用到的镜像（pull）" :show-after="400">
                      <button class="op" :disabled="!!busy" @click="composeAct(p, 'pull')">
                        <OpIcon name="pull" />
                      </button>
                    </el-tooltip>
                    <el-tooltip content="停止并移除容器与项目网络（down）" :show-after="400">
                      <button class="op del" :disabled="!!busy" @click="composeAct(p, 'down')">
                        <OpIcon name="remove" />
                      </button>
                    </el-tooltip>
                    <el-tooltip
                      :content="
                        composeExporting.includes(p.name)
                          ? '正在后台导出 · 进度见底部「传输」面板'
                          : '导出这个项目（可选是否带上镜像）'
                      "
                      :show-after="400"
                    >
                      <button class="op cmp-export" @click="openComposeExport(p)">
                        <el-icon><Download /></el-icon>
                      </button>
                    </el-tooltip>
                  </template>
                </span>
              </div>

              <!-- 展开：单个服务的状态与日志 -->
              <div v-if="composeOpen === p.name" class="cmp-svcs">
                <div v-if="composeSvcsLoading === p.name" class="cmp-svc-empty">
                  <el-icon class="spin"><Loading /></el-icon>
                  正在读取服务…
                </div>
                <div v-else-if="!(composeSvcs[p.name]?.length)" class="cmp-svc-empty">
                  这个项目下没有找到容器（已经 down 掉了？）
                </div>
                <div v-for="c in composeSvcs[p.name] ?? []" :key="c.id" class="csvc">
                  <el-tooltip :content="c.name" placement="top" :show-after="400">
                    <span class="csvc-nm mono truncate" @contextmenu.prevent="openCellMenu($event, c.name)">
                    {{ composeServiceName(c) }}
                    </span>
                  </el-tooltip>
                  <span class="pill" :class="c.state === 'running' ? 'on' : 'off'" @contextmenu.prevent="openCellMenu($event, c.state || '未知')">
                    {{ c.state === 'running' ? '运行中' : c.state || '未知' }}
                  </span>
                  <el-tooltip :content="c.image" placement="top" :show-after="400">
                    <span class="csvc-meta mono truncate" @contextmenu.prevent="openCellMenu($event, c.image)">{{ c.image }}</span>
                  </el-tooltip>
                  <el-tooltip :content="c.ports" placement="top" :show-after="400">
                    <span class="csvc-meta port mono truncate" @contextmenu.prevent="openCellMenu($event, c.ports)">{{ c.ports || '—' }}</span>
                  </el-tooltip>
                  <span class="csvc-ops">
                    <el-tooltip content="日志" :show-after="400">
                      <button class="op" @click="openLogs(c)"><OpIcon name="logs" /></button>
                    </el-tooltip>
                    <el-tooltip
                      :content="c.state === 'running' ? '重启' : '启动'"
                      :show-after="400"
                    >
                      <button
                        class="op"
                        :disabled="busy === c.id"
                        @click="composeSvcAct(c, c.state === 'running' ? 'restart' : 'start')"
                      >
                        <OpIcon :name="c.state === 'running' ? 'restart' : 'start'" />
                      </button>
                    </el-tooltip>
                    <el-tooltip v-if="c.state === 'running'" content="停止" :show-after="400">
                      <button class="op" :disabled="busy === c.id" @click="composeSvcAct(c, 'stop')">
                        <OpIcon name="stop" />
                      </button>
                    </el-tooltip>
                  </span>
                </div>
              </div>
            </div>
          </section>
        </div>
      </template>
    </div>

    <!--
      日志：标题栏和文件管理器的日志窗口是同一套（徽标 + 名称 + 标签 + 三颗窗口按钮）。
      同一个应用里两个「看日志」的地方，窗口不该有两种样子 —— 尤其最小化/最大化，
      没有它就只能先关掉再重开，日志流也跟着断了。
    -->
    <el-dialog
      v-model="logVisible"
      :width="logWin.mode === 'max' ? MAX_WIDTH : 'min(1180px, 92vw)'"
      :top="logWin.mode === 'max' ? MAX_TOP : '5vh'"
      :close-on-click-modal="false"
      :show-close="false"
      :class="['log-dialog', 'dk-log', logWin.mode]"
      @closed="onLogClosed"
    >
      <template #header>
        <div
          class="log-head"
          :class="{ min: logWin.mode === 'min' }"
          @click="logWin.mode === 'min' && logWin.restore()"
          @dblclick="logWin.mode !== 'min' && logWin.toggleMax()"
        >
          <span class="log-badge">容器</span>
          <!-- 收起成小条后只剩名字分不清是「日志」还是别的窗口，留个盒子图形 -->
          <el-icon v-if="logWin.mode === 'min'" class="min-ico"><Box /></el-icon>
          <el-tooltip :content="logTarget?.name ?? ''" placement="top" :show-after="400">
            <span class="log-name mono truncate">
            {{ logTarget?.name || '容器日志' }}
            </span>
          </el-tooltip>
          <span class="log-tag">日志</span>
          <WinControls
            :maximized="logWin.mode === 'max'"
            :minned="logWin.mode === 'min'"
            @minimize="logWin.minimize()"
            @restore="logWin.restore()"
            @toggle-max="logWin.toggleMax()"
            @close="logVisible = false"
          />
        </div>
      </template>

      <div class="log-tools">
        <el-radio-group v-model="logTail" size="small" @change="reloadLogs">
          <el-radio-button :value="100">100 行</el-radio-button>
          <el-radio-button :value="300">300 行</el-radio-button>
          <el-radio-button :value="1000">1000 行</el-radio-button>
          <el-radio-button :value="3000">3000 行</el-radio-button>
        </el-radio-group>
        <el-checkbox v-model="logLive" size="small">
          实时
          <i v-if="logLive" class="live-dot" :class="{ hold: logFrozen }" />
        </el-checkbox>
        <span class="log-hint">
          {{ logFrozen ? '选中中 · 已暂停' : logLive ? '跟随中' : '已停止' }}
        </span>
        <div class="grow" />
        <el-button size="small" :icon="DocumentCopy" @click="copyAllLogs">复制全部</el-button>
        <el-button size="small" :icon="Refresh" :loading="logLoading" @click="refreshLogs()">
          刷新
        </el-button>
      </div>
      <div class="log-search">
        <el-input
          v-model="logQuery"
          size="small"
          class="search-input"
          placeholder="搜索日志，回车跳下一条（Ctrl+F）"
          clearable
        />
        <span v-if="logQuery.trim()" class="mono hit-count">
          {{ logHits.length ? `${logHitIndex + 1}/${logHits.length}` : '无匹配' }}
        </span>
        <!-- 图标按钮和概览工具条同一套（.icon-btn）：无边框、悬停才出底色。
             以前这里是自己写的 24px 描边小方块 + 文字箭头，和全局按钮不是一路 -->
        <el-tooltip content="上一条（Shift+Enter）" placement="bottom" :show-after="400">
          <button class="icon-btn" aria-label="上一条" :disabled="!logHits.length" @click="gotoHit(-1)">
            <el-icon><ArrowUp /></el-icon>
          </button>
        </el-tooltip>
        <el-tooltip content="下一条（Enter）" placement="bottom" :show-after="400">
          <button class="icon-btn" aria-label="下一条" :disabled="!logHits.length" @click="gotoHit(1)">
            <el-icon><ArrowDown /></el-icon>
          </button>
        </el-tooltip>
      </div>
      <div class="log-wrap">
        <pre v-if="!logMarkup.length" class="log-body mono">（没有输出）</pre>
        <!-- 每一行是一个块级 span（.lg-row）：整行底色要铺满宽度，纯文本做不到。
             行之间不再用 \n 分隔 —— 块级元素自己就换行，多写的 \n 会变成空行 -->
        <pre v-else class="log-body mono" @scroll="onLogScroll"><span
          v-for="line in logMarkup"
          :key="line.seq"
          class="lg-row"
          :class="line.cls"
          v-html="line.html"
        /></pre>
        <button v-if="!logPinned" class="log-jump" @click="jumpToBottom">↓ 跳到最新</button>
      </div>

      <template #footer>
        <div class="log-foot">
          <span class="log-foot-meta mono">日志只读 · 可拖选复制 · Ctrl+A 全选 · Ctrl+F 查找</span>
          <el-button @click="logVisible = false">关闭</el-button>
        </div>
      </template>
    </el-dialog>

    <!-- 详情 -->
    <el-dialog v-model="detailVisible" :title="`容器详情 · ${detailName}`" width="68%" class="detail-dialog">
      <div v-if="detailLoading" class="state small"><div class="spinner" /></div>
      <template v-else-if="detail">
        <div v-if="detail.stats" class="stats-row">
          <div class="stat"><span class="k">CPU</span><b>{{ detail.stats.cpu }}</b></div>
          <div class="stat"><span class="k">内存</span><b>{{ detail.stats.mem }}</b><i>{{ detail.stats.memPerc }}</i></div>
          <div class="stat"><span class="k">网络 I/O</span><b>{{ detail.stats.netIO }}</b></div>
          <div class="stat"><span class="k">磁盘 I/O</span><b>{{ detail.stats.blockIO }}</b></div>
          <div class="stat"><span class="k">进程数</span><b>{{ detail.stats.pids }}</b></div>
        </div>
        <div class="detail-list">
          <div v-for="row in inspectRows" :key="row.k" class="kv" :class="{ block: row.block }">
            <span class="k">{{ row.k }}</span>
            <!-- 可改的行做成按钮：光把值写上去没人知道能点，虚线底边是「这里有动作」的常驻提示 -->
            <button v-if="row.edit" class="v mono v-edit" @click="openPolicyFromDetail">
              {{ row.v }}
              <span class="v-edit-tag">修改</span>
            </button>
            <span v-else class="v mono">{{ row.v }}</span>
          </div>
        </div>
        <details class="raw">
          <summary>原始 inspect JSON</summary>
          <pre class="mono">{{ detail.raw }}</pre>
        </details>
      </template>
    </el-dialog>

    <!-- 重启策略 -->
    <el-dialog
      v-model="policyVisible"
      :title="`重启策略 · ${policyTarget?.name ?? ''}`"
      width="min(600px, 92vw)"
      class="pol-dialog"
    >
      <div class="pol-list">
        <label
          v-for="opt in POLICY_OPTIONS"
          :key="opt.value"
          class="pol-opt"
          :class="{ on: policyValue === opt.value }"
        >
          <input v-model="policyValue" type="radio" :value="opt.value" />
          <span class="pol-body">
            <span class="pol-title">
              {{ opt.label }}
              <code class="mono">{{ opt.code }}</code>
            </span>
            <span class="pol-hint">{{ opt.hint }}</span>
          </span>
        </label>
      </div>

      <div v-if="policyValue === 'on-failure'" class="pol-retry">
        <span>最多重试</span>
        <el-input-number v-model="policyRetries" :min="0" :max="100" size="small" controls-position="right" />
        <span class="muted">次，0 表示不限次数</span>
      </div>

      <!-- Compose 来源：光说「会被覆盖」没用，得指出是哪份文件、里面写的是什么 -->
      <div v-if="policyTarget?.compose" class="pol-origin">
        <div class="po-head">
          <span class="po-tag">Compose</span>
          <span class="po-name mono">
            {{ policyOrigin?.project || policyTarget?.name }}
            <template v-if="policyOrigin?.service"> / {{ policyOrigin.service }}</template>
          </span>
          <span v-if="policyOriginLoading" class="po-loading">读取配置文件…</span>
        </div>

        <template v-if="policyOrigin">
          <div v-if="policyOrigin.entries.length" class="po-files">
            <div
              v-for="e in policyOrigin.entries"
              :key="e.file"
              class="po-file"
              :class="{ target: e.file === policyOrigin.target }"
            >
              <div class="po-path mono">{{ e.file }}</div>
              <div class="po-meta">
                <template v-if="!e.exists">
                  <span class="po-bad">这台机器上找不到该文件</span>
                </template>
                <template v-else>
                  <span v-if="!e.definesService" class="po-dim">未定义该服务</span>
                  <!-- 文件里写的是什么就照原样显示：运维要拿它对着文件核对，翻译反而失真 -->
                  <span v-else class="po-val">
                    restart: <code>{{ e.restart || '没写' }}</code>
                  </span>
                  <span v-if="e.deployCondition" class="po-bad">deploy: {{ e.deployCondition }}</span>
                  <span v-if="!e.writable" class="po-bad">只读</span>
                  <span v-if="e.file === policyOrigin.target" class="po-dot">改动落在这里</span>
                </template>
              </div>
            </div>
          </div>

          <p v-for="n in policyOrigin.notes" :key="n" class="po-note">{{ n }}</p>

          <!-- 没有可写的落点时只留说明：开关点不动比藏起来更让人困惑 -->
          <template v-if="policyOrigin.target">
            <label class="po-switch" :class="{ off: !policyOrigin.writable }">
              <el-switch v-model="policyWriteConfig" :disabled="!policyOrigin.writable" size="small" />
              <span class="po-switch-text">同时写入配置文件</span>
              <span class="po-switch-hint">写入后下次启动也按新值</span>
            </label>
            <label class="po-switch" :class="{ off: !policyWriteConfig || !policyOrigin.writable }">
              <el-switch
                v-model="policyRecreate"
                :disabled="!policyWriteConfig || !policyOrigin.writable"
                size="small"
              />
              <span class="po-switch-text">立即重建容器</span>
              <span class="po-switch-hint">不重建就还是旧配置在跑</span>
            </label>
          </template>
        </template>

        <p v-else-if="!policyOriginLoading" class="pol-warn">
          这个容器属于一个 Compose 项目，但这次没读到它的配置文件。下次从项目里启动时会按配置改回去。
        </p>
      </div>

      <template #footer>
        <el-button @click="policyVisible = false">取消</el-button>
        <el-button type="primary" :loading="policyBusy" @click="savePolicy">保存</el-button>
      </template>
    </el-dialog>

    </template>

    <DataRootDialog
      v-model="dataRootVisible"
      :session-id="sessionId()"
      :current-root="overview?.info.rootDir || ''"
      @changed="reload"
    />
    <RegistryDialog v-model="registryVisible" :session-id="sessionId()" @changed="onRegistryChanged" />
    <InstallDockerDialog
      v-model="installVisible"
      :session-id="sessionId()"
      @changed="reload"
    />
    <ComposeExportDialog
      v-model="composeExportVisible"
      :session-id="sessionId()"
      :project="composeExportTarget"
      @export-start="composeExporting.push($event)"
      @export-end="composeExporting = composeExporting.filter((n) => n !== $event)"
    />
    <ComposeImportDialog
      v-model="composeImportVisible"
      :session-id="sessionId()"
      :local-path="composeImportPath"
      @imported="reload"
    />

    <!-- 列表单元格右键：复制该单元格的完整值（截断显示的也能拿到全文） -->
    <FileContextMenu
      :visible="cellMenu.visible"
      :x="cellMenu.x"
      :y="cellMenu.y"
      :items="cellMenuItems"
      @pick="onCellMenuPick"
      @close="closeCellMenu"
    />
  </div>
</template>

<style scoped>
.dk {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg-base);
}

/* 未安装引擎时的整页引导：居中一张卡，不摆空表格 */
.dk-install {
  flex: 1;
  min-height: 0;
  display: grid;
  place-items: center;
  padding: 24px;
  overflow: auto;
}

.di-card {
  width: min(520px, 100%);
  padding: 30px 30px 24px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-panel);
  text-align: center;
}

.di-icon {
  width: 46px;
  height: 46px;
  margin: 0 auto 14px;
  display: grid;
  place-items: center;
  border-radius: 11px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
  font-size: 23px;
}

.di-card h3 {
  margin: 0 0 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-1);
}

.di-sub {
  margin: 0 0 16px;
  font-size: 12.5px;
  line-height: 1.85;
  color: var(--text-2);
}

.di-sub b { color: var(--text-1); font-weight: 600; }

.di-facts {
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 20px;
}

.di-facts span {
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  font-size: 11px;
  color: var(--text-3);
}

.di-acts {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
}

.di-hint {
  margin: 18px 0 0;
  padding-top: 14px;
  border-top: 1px dashed var(--border);
  font-size: 11px;
  line-height: 1.8;
  color: var(--text-3);
  text-align: left;
}

.dk-bar {
  height: 32px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border-soft);
  background: var(--bg-panel);
}

.engine {
  font-size: 12px;
  color: var(--text-1);
  font-weight: 500;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--bg-base);
  border: 1px solid var(--border-soft);
  font-size: 11px;
  color: var(--text-2);
}

.chip i {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-3);
}

.chip.on {
  color: var(--success, #34d399);
  border-color: color-mix(in srgb, var(--success, #34d399) 35%, transparent);
}

.chip.on i {
  background: var(--success, #34d399);
}

.chip.warn {
  color: #fbbf24;
}

.chip.reclaim {
  color: #fbbf24;
  border-color: rgba(251, 191, 36, 0.3);
  cursor: help;
}

.grow {
  flex: 1;
}

.stamp {
  font-size: 11px;
  color: var(--text-3);
}

.icon-btn {
  width: 26px;
  height: 26px;
  flex: none;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
  font-size: var(--icon-md);
}

.icon-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-1);
}

/* 日志搜索的上下条：没有匹配时按钮要"看得出不能点"，但不能淡到像坏掉 */
.icon-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.icon-btn.off {
  color: var(--text-3);
}

.spin {
  animation: rot 1s linear infinite;
}

@keyframes rot {
  to {
    transform: rotate(360deg);
  }
}

.dk-sub {
  height: 36px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border-soft);
  background: var(--bg-panel);
}

/* 镜像任务并发计数：按钮本身保持可点，数字只是告诉用户当前有几条在跑 */
.image-import .task-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 15px;
  height: 15px;
  margin-left: 6px;
  padding: 0 3px;
  border-radius: 8px;
  background: var(--accent);
  color: #fff;
  font-size: 10px;
  line-height: 1;
}

/* 正在导出的行给个小圆点；不禁用按钮，同一个镜像可以再导一份到别的路径 */
.op-export.busy {
  position: relative;
  color: var(--accent);
}
.op-export.busy::after {
  content: '';
  position: absolute;
  top: 1px;
  right: 1px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--accent);
}

.seg {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: var(--bg-base);
  border: 1px solid var(--border-soft);
}

.seg-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-3);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  transition: all 0.12s;
}

.seg-btn .el-icon {
  font-size: var(--icon-xs);
}

.seg-btn:hover {
  color: var(--text-1);
  background: var(--bg-hover);
}

.seg-btn.active {
  color: #062520;
  background: linear-gradient(135deg, #5eead4, #2dd4bf);
  font-weight: 600;
}

.kw {
  width: 190px;
}

.only-on {
  margin-left: 2px;
}

.pull {
  width: 200px;
}

.err-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  font-size: 11px;
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--danger) 25%, transparent);
}

.dk-body {
  flex: 1;
  min-height: 0;
  /* 表格列已经按容器宽度分配好了，这里再把横轴锁死，免得差个几像素又冒出一条横条 */
  overflow: hidden auto;
  padding: 0 0 8px;
}

.thead,
.row {
  display: grid;
  align-items: center;
  gap: 10px;
  padding: 0 12px;
}

/* 列宽模板写在容器上而不是行上：列表为空时表头也不会坍缩成竖排 */
.dk-body.containers .thead,
.dk-body.containers .row {
  /*
   * 只有操作列是固定宽（7 颗 26px 按钮 + 2 条分隔线 ≈ 200px，写死 208 留余量）；
   * 其余五列用 fr 分剩余空间 —— 原来 230/230/170/190/92 加起来 1202px，
   * 窗口一窄就顶穿容器，整个列表底部横出一条滚动条。
   * 单元格里都做了 truncate + title，压窄只会变省略号，不会丢信息。
   */
  grid-template-columns:
    minmax(0, 1.15fr) /* 名称 + 短 ID */
    minmax(0, 1.05fr) /* 镜像 */
    minmax(0, 0.62fr) /* 状态 */
    minmax(0, 0.85fr) /* 端口 */
    minmax(0, 0.62fr) /* 创建 */
    104px /* 重启策略：正好放下 unless-stopped */
    216px; /* 操作：7 颗 26px 按钮 + 2 条分隔线，实测正好占满 */
}

.dk-body.images .thead,
.dk-body.images .row {
  grid-template-columns: minmax(240px, 1.4fr) 170px 90px 92px 120px;
}

.dk-body.networks .thead,
.dk-body.networks .row {
  grid-template-columns: minmax(200px, 1fr) 170px 110px 90px 100px;
}

.dk-body.volumes .thead,
.dk-body.volumes .row {
  grid-template-columns: minmax(240px, 1fr) 110px 90px 100px;
}

.thead {
  position: sticky;
  top: 0;
  z-index: 2;
  height: 28px;
  font-size: 11px;
  color: var(--text-3);
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border-soft);
}

.row {
  height: 36px;
  font-size: 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--border-soft) 55%, transparent);
}

.row:hover {
  background: var(--bg-hover);
}

/* 列宽由 .dk-body.<sub> 的模板统一控制，单元格只负责内部布局 */

.c-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.nm {
  color: var(--text-1);
  font-weight: 500;
  /* 名称列被压窄时要能跟着缩，否则内容会把整行顶出容器 */
  flex: 1 1 auto;
  min-width: 0;
}

.sid {
  font-size: 10px;
  color: var(--text-3);
  flex: none;
}

/* 窄窗口下名称列只剩一百多像素，12 位短 ID 会把容器名挤成 "eva…"：
   ID 详情页里也有，这里先让位给名字 */
@media (max-width: 1280px) {
  .sid {
    display: none;
  }

  /* 状态列同理：pill「运行中」已经够了，"Up 4 weeks (healthy)" 详情里能看 */
  .row .c-state .status-text {
    display: none;
  }
}

.row-ic {
  font-size: var(--icon-sm);
  color: var(--text-3);
  flex: none;
}

.row-ic.on {
  color: var(--success, #34d399);
}

.row-ic.warn {
  color: #fbbf24;
}

.row-ic.info {
  color: #60a5fa;
}

.row-ic.bad {
  color: var(--danger);
}

.pill {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 10px;
  border: 1px solid transparent;
  flex: none;
}

.pill.on {
  color: var(--success, #34d399);
  background: color-mix(in srgb, var(--success, #34d399) 14%, transparent);
  border-color: color-mix(in srgb, var(--success, #34d399) 30%, transparent);
}

.pill.off {
  color: var(--text-3);
  background: color-mix(in srgb, var(--text-1) 8%, transparent);
}

.pill.warn {
  color: #fbbf24;
  background: rgba(251, 191, 36, 0.12);
  border-color: rgba(251, 191, 36, 0.3);
}

.pill.info {
  color: #60a5fa;
  background: rgba(96, 165, 250, 0.12);
  border-color: rgba(96, 165, 250, 0.3);
}

.pill.bad {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
}

.status-text {
  font-size: 10px;
  color: var(--text-3);
  max-width: 150px;
}

/* 容器表其余列 */

.row .c-state {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.row .c-age {
  color: var(--text-3);
  font-size: 11px;
  /* 行高只有 36px，一折行就会顶出格子压住下一行 */
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row .c-act {
  display: flex;
  align-items: center;
  gap: 2px;
  justify-content: flex-end;
}

/* 重启策略那一格：沿用它自己的一颗小胶囊，不复用 .pill ——
   状态列的 .pill 是给「运行中/已退出」的，混进来以后任何按 .pill 取状态的地方
   都会把策略一起读走（冒烟里已经踩到一次）。 */
.row .c-pol {
  justify-self: start;
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  height: 18px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-1) 8%, transparent);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 10px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 0.12s, filter 0.12s;
}

.row .c-pol:hover {
  border-color: var(--accent);
}

/* 会自动起来的一律绿：这一列最需要一眼扫到的就是「它会不会自己活过来」 */
.row .c-pol.on {
  border-color: color-mix(in srgb, var(--success, #34d399) 30%, transparent);
  background: color-mix(in srgb, var(--success, #34d399) 14%, transparent);
  color: var(--success, #34d399);
}

.row .c-pol.warn {
  border-color: rgba(251, 191, 36, 0.3);
  background: rgba(251, 191, 36, 0.12);
  color: #fbbf24;
}

/* 没读到策略：不冒充 no，走虚线灰边 */
.row .c-pol.unknown {
  border-style: dashed;
  border-color: color-mix(in srgb, var(--text-3) 35%, transparent);
  background: transparent;
  color: var(--text-3);
}

/* 浅色下 #fbbf24 / #34d399 在白底上对比度不够，各自压深一档 */
html[data-theme='light'] .row .c-pol.on {
  color: var(--success);
}

html[data-theme='light'] .row .c-pol.warn {
  color: #a16207;
  background: rgba(202, 138, 4, 0.1);
  border-color: rgba(202, 138, 4, 0.3);
}

.op {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
  font-size: var(--icon-sm);
}

.op:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-1);
}

.op:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/* 启停是整列里最常点的，比"看看"类图标亮一档，扫视时先落到它身上 */
.op.go {
  color: var(--text-1);
}

/* 变更 / 只读 / 危险 三组之间的分隔，避免一排按钮糊成一条 */
.op-sep {
  flex: none;
  width: 1px;
  height: 15px;
  margin: 0 4px;
  /* --border 在两套主题下都太淡，用 42% 的文字色才看得出这条线 */
  background: color-mix(in srgb, var(--text-3) 42%, transparent);
  align-self: center;
}

.op.del:hover {
  background: color-mix(in srgb, var(--danger) 16%, transparent);
  color: var(--danger);
}

/* 镜像表其余列 */

.row .c-image-wide {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.row .c-id {
  color: var(--text-3);
  font-size: 11px;
}

.row .c-size,
.row .c-driver {
  color: var(--text-2);
}

.row .c-scope {
  color: var(--text-3);
}

.tag {
  color: var(--text-3);
  font-size: 11px;
}

.empty {
  padding: 28px 12px;
  text-align: center;
  color: var(--text-3);
  font-size: 12px;
}

.empty.small {
  padding: 10px 2px;
  text-align: left;
}

.state {
  display: grid;
  place-items: center;
  gap: 10px;
  padding: 48px 12px;
  color: var(--text-3);
  font-size: 12px;
}

.spinner {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 2px solid rgba(45, 212, 191, 0.18);
  border-top-color: var(--accent);
  animation: rot 0.8s linear infinite;
}
/* 读取失败态：和「确实没有容器」分开。err-bar 已在上方给过原因，这里给一句人话 + 重试 */
.state-failed {
  color: var(--text-2);
}
.state-failed > .el-icon {
  font-size: 24px;
  color: var(--danger);
}
.state-failed p {
  margin: 0;
}
.fail-reason {
  max-width: min(520px, 90%);
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.5;
  word-break: break-all;
}

/* 概览 */
.ov-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  padding: 12px;
}

@media (max-width: 1120px) {
  .ov-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.block {
  background: var(--bg-panel);
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  padding: 12px 14px;
  min-width: 0;
}

.block.wide {
  grid-column: 1 / -1;
}

.block h4 {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 0 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-1);
}

.block h4 .el-icon {
  font-size: var(--icon-sm);
  color: var(--accent);
}

/* 区块标题 + 右侧操作（Compose 的「导入项目」）：h4 自带下边距，这里收回来 */
.sec-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
.sec-head h4 {
  margin: 0;
}
.sec-head .cmp-import-btn {
  margin-left: auto;
}

.kv {
  display: flex;
  gap: 12px;
  padding: 3px 0;
  font-size: 12px;
  border-bottom: 1px dashed color-mix(in srgb, var(--border-soft) 60%, transparent);
}

.kv:last-child {
  border-bottom: none;
}

.kv .k {
  width: 88px;
  flex: none;
  color: var(--text-3);
}

.kv .v {
  flex: 1;
  min-width: 0;
  color: var(--text-1);
  word-break: break-word;
}

/* 可改的那一行：虚线底边是常驻的「这里能点」提示，hover 再把「修改」两个字露出来。
   只靠 hover 才描边的话，用户永远不会去点它。 */
.kv .v-edit {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 0;
  border: none;
  border-bottom: 1px dashed color-mix(in srgb, var(--text-3) 55%, transparent);
  background: none;
  font: inherit;
  color: var(--text-1);
  text-align: left;
  cursor: pointer;
}

.kv .v-edit:hover {
  border-bottom-color: var(--accent);
}

.v-edit-tag {
  font-family: var(--sans, inherit);
  font-size: 10px;
  color: var(--accent);
  opacity: 0;
  transition: opacity 0.12s;
}

.kv .v-edit:hover .v-edit-tag {
  opacity: 1;
}

/* ---------- 重启策略弹窗 ---------- */

.pol-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pol-opt {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  cursor: pointer;
  transition: border-color 0.12s, background 0.12s;
}

.pol-opt:hover {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  background: color-mix(in srgb, var(--accent) 5%, transparent);
}

.pol-opt.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.pol-opt input {
  margin: 2px 0 0;
  accent-color: var(--accent);
}

.pol-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.pol-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-1);
}

/* Docker 里的原值放在标题旁：运维对着文档核对时要用，但不能比中文标题还抢眼 */
.pol-title code {
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 400;
  color: var(--text-3);
  background: color-mix(in srgb, var(--text-1) 8%, transparent);
}

.pol-hint {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-3);
}

.pol-retry {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--text-2);
}

/* Compose 来源卡：路径要能一眼认出来，所以允许换行，不做省略号 */
.pol-origin {
  margin-top: 14px;
  padding: 10px 12px;
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  background: color-mix(in srgb, var(--text-1) 3%, transparent);
}

.po-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.po-tag {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10px;
  letter-spacing: 0.02em;
  color: var(--accent);
  background: var(--accent-soft);
}

.po-name {
  min-width: 0;
  overflow: hidden;
  font-size: 11.5px;
  color: var(--text-2);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.po-loading {
  margin-left: auto;
  flex: none;
  font-size: 10.5px;
  color: var(--text-3);
}

.po-files {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}

.po-file {
  padding: 7px 9px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: color-mix(in srgb, var(--bg-base) 60%, transparent);
}

.po-file.target {
  border-color: color-mix(in srgb, var(--accent) 38%, transparent);
  background: color-mix(in srgb, var(--accent) 7%, transparent);
}

.po-path {
  font-size: 10.5px;
  line-height: 1.45;
  color: var(--text-2);
  word-break: break-all;
}

.po-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  margin-top: 3px;
  font-size: 11px;
  color: var(--text-3);
}

.po-val code {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 10.5px;
  color: var(--text-2);
  background: color-mix(in srgb, var(--text-1) 8%, transparent);
}

/* 只读 / deploy 冲突这类「必须看见」的信息借警告色，但不再铺整块底色 */
.po-bad {
  color: #fbbf24;
}

html[data-theme='light'] .po-bad {
  color: #a16207;
}

.po-dim {
  color: var(--text-3);
  opacity: 0.85;
}

.po-dot {
  color: var(--accent);
}

.po-note {
  margin: 8px 0 0;
  font-size: 11px;
  line-height: 1.55;
  color: var(--text-3);
}

.po-switch {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  font-size: 12px;
  cursor: pointer;
}

.po-switch.off {
  opacity: 0.5;
  cursor: default;
}

.po-switch-text {
  color: var(--text-2);
}

.po-switch-hint {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--text-3);
}

.pol-warn {
  margin: 12px 0 0;
  padding: 8px 10px;
  border: 1px solid rgba(251, 191, 36, 0.28);
  border-radius: 8px;
  font-size: 11.5px;
  line-height: 1.5;
  color: #fbbf24;
  background: rgba(251, 191, 36, 0.1);
}

/* 浅色下 #fbbf24 在白底上基本看不见，压深一档 */
html[data-theme='light'] .pol-warn {
  color: #a16207;
  background: rgba(202, 138, 4, 0.08);
  border-color: rgba(202, 138, 4, 0.3);
}

.kv-act {
  flex: none;
  padding: 1px 7px;
  border: 1px solid var(--border-soft);
  border-radius: 4px;
  background: transparent;
  color: var(--text-2);
  font-size: 11px;
  font-family: inherit;
  cursor: pointer;
}
.kv-act:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.kv-act:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.install-entry {
  margin-left: auto;
  font-weight: 600;
}
.install-row .v {
  color: var(--accent);
}

.kv.block {
  flex-direction: column;
  gap: 4px;
  background: transparent;
  border: none;
  padding: 6px 0 0;
}

.kv.block .v {
  white-space: pre-wrap;
  font-size: 11px;
  color: var(--text-2);
}

.warn-text {
  color: #fbbf24 !important;
}

.df-head,
.df-row {
  display: grid;
  grid-template-columns: 1fr 60px 60px 90px 100px;
  gap: 8px;
  padding: 4px 0;
  font-size: 12px;
}

.df-head {
  color: var(--text-3);
  font-size: 11px;
  border-bottom: 1px solid var(--border-soft);
}

.df-row {
  border-bottom: 1px dashed color-mix(in srgb, var(--border-soft) 60%, transparent);
}

.df-type {
  color: var(--text-1);
}

.df-num,
.df-size {
  text-align: right;
  color: var(--text-2);
}

/* 表头「可回收」的问号：跟着文字走，别单独占一列 */
.df-help {
  cursor: help;
}

/* 问号提示：小、灰、hover 才提亮，平时不抢视觉 */
.hint {
  margin-left: 3px;
  font-size: 11px;
  opacity: 0.55;
  cursor: help;
  vertical-align: -1px;
  transition: opacity 0.15s;
}

.hint:hover {
  opacity: 1;
}

.chip .hint {
  margin-left: 0;
}

.reclaim {
  color: #fbbf24;
}

.prune-row {
  display: grid;
  /*
   * 固定五等分，而不是 flex 自动排。
   * 这排按钮原来正好把卡片宽度占满（五颗加起来 ≈ 524px / 可用 523px），
   * 点「一键清理」后按钮里多出 loading 图标、宽出 20px，最后一个就被挤到下一行。
   * 用 grid 后每格宽度写死，loading 转不转都不影响布局。
   */
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 6px;
  margin-top: 12px;
}

.prune-row .el-button {
  width: 100%;
  padding-left: 4px;
  padding-right: 4px;
  white-space: nowrap;
}

/* Element Plus 会给相邻按钮加 margin-left:12px，在固定列宽的 grid 里会把整排顶出卡片 */
.prune-row :deep(.el-button + .el-button) {
  margin-left: 0;
}

/* 窄窗口下宁可省略号，也不让文字折行把按钮撑高 */
.prune-row .el-button > span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.compose-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 0;
  font-size: 12px;
  border-bottom: 1px dashed color-mix(in srgb, var(--border-soft) 60%, transparent);
}

.compose-row .path {
  flex: 1;
  min-width: 0;
  color: var(--text-3);
  font-size: 11px;
}

/* ---------- Compose：展开箭头 / 项目操作 / 服务列表 ---------- */

/* 默认朝右，展开后转 90°。做成按钮而不是图标：整行只有这一处能点开 */
.cmp-caret {
  flex: none;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  transition: transform 0.15s ease, color 0.12s, background 0.12s;
}

.cmp-caret .el-icon {
  font-size: 12px;
}

.cmp-caret:hover {
  color: var(--text-1);
  background: var(--bg-panel-2);
}

.cmp-caret.open {
  transform: rotate(90deg);
}

.cmp-ops {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
}

/* 展开区：左侧缩进对齐项目名（箭头 18 + gap 10），底色沉一层和父行分开 */
.cmp-svcs {
  margin: 0 0 6px;
  padding: 4px 8px 4px 28px;
  border-radius: 6px;
  background: var(--bg-panel-2);
}

.cmp-svc-empty {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 2px;
  color: var(--text-3);
  font-size: 11px;
}

.csvc {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 0;
  font-size: 12px;
  border-bottom: 1px dashed color-mix(in srgb, var(--border-soft) 60%, transparent);
}

.csvc:last-child {
  border-bottom: 0;
}

/* 服务名固定宽：web / db / nginx 这类名字长短差很多，不定宽状态列会跳。
 * 长项目名（landrevive-tomcat-1 这种）在这里只露前段，完整名字在 title 里 */
/* 服务名优先拿剩余宽度：compose 的服务名常常就是项目名（landrevive-tomcat-1 这种），
 * 定死 140px 会一路截断；镜像名退居次要，各给一个上限 */
.csvc-nm {
  flex: 1 1 150px;
  min-width: 90px;
  color: var(--text-1);
}

.csvc-meta {
  flex: 0 1 210px;
  min-width: 0;
  color: var(--text-3);
  font-size: 11px;
}

.csvc-meta.port {
  flex: 0 1 200px;
}

.csvc-ops {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
}

/* 日志 / 详情 */

/* ---------- 日志弹窗标题栏（和文件管理器的日志窗口同一套观感） ---------- */
.log-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

/* 「容器」徽标：和文件管理器的「本地 / 远程」徽标同款，说明这条日志从哪来 */
.log-badge {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  line-height: 16px;
  color: var(--text-3);
  border: 1px solid var(--border);
  background: var(--bg-panel-2);
}

.log-name {
  font-size: 13px;
  color: var(--text-1);
  min-width: 0;
}

.log-tag {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
  line-height: 16px;
  color: var(--text-3);
  border: 1px solid var(--border);
  background: var(--bg-base);
}

/* 收起态：整条标题栏就是右下角的小条，点一下展开 */
.log-head.min {
  padding: 5px 10px;
  cursor: pointer;
}

.log-head.min:hover {
  background: var(--bg-hover);
}

.log-head.min .log-name {
  flex: 1;
  font-size: 12px;
}

.log-head.min .min-ico {
  flex: none;
  font-size: 12px;
  color: var(--text-3);
}

/* 小条只有 320px 宽：徽标和标签先让位，留名字和窗口按钮 */
.log-head.min .log-badge,
.log-head.min .log-tag {
  display: none;
}

/* 底栏：左边是只读说明，右边是关闭键 —— 和文件日志的底栏一致 */
.log-foot {
  display: flex;
  align-items: center;
  gap: 12px;
}

.log-foot-meta {
  flex: 1;
  text-align: left;
  font-size: 11px;
  color: var(--text-3);
}

.log-tools {
  display: flex;
  align-items: center;
  /* 不换行：行数档位 + 实时 + 说明 + 两颗按钮，窄窗口下靠收紧内边距和隐藏说明来让位，
     一旦允许折行，第二行只会剩个「3000 行」孤零零挂着 */
  flex-wrap: nowrap;
  gap: 10px;
  margin-bottom: 10px;
}

/* 默认的 8px 15px 太占地方，四档加起来就顶掉半行了 */
.log-tools :deep(.el-radio-button__inner) {
  padding: 6px 10px;
}

/* Element Plus 自带的相邻外边距会让 flex gap 变成双份，窄窗口下就是它把这一行撑爆的 */
.log-tools :deep(.el-checkbox),
.log-tools :deep(.el-button + .el-button) {
  margin: 0;
}

.log-hint {
  flex: none;
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
}

@media (max-width: 1120px) {
  /* 窄窗口优先保控件，状态靠「实时」旁边那个点表达 */
  .log-hint {
    display: none;
  }
}

/* 实时开关上的呼吸绿点：一眼确认「确实在跟着刷」 */
.live-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 5px;
  border-radius: 50%;
  background: #22c55e;
  box-shadow: 0 0 0 0 rgb(34 197 94 / 60%);
  animation: live-pulse 1.8s ease-out infinite;
  vertical-align: 1px;
}

/* 正在选中文本时冻结刷新：不闪了，换成琥珀色，别让人以为「卡住了」 */
.live-dot.hold {
  background: #f59e0b;
  animation: none;
  box-shadow: none;
}

@keyframes live-pulse {
  70% {
    box-shadow: 0 0 0 5px rgb(34 197 94 / 0%);
  }

  100% {
    box-shadow: 0 0 0 0 rgb(34 197 94 / 0%);
  }
}

/* 搜索行和上面的工具栏左对齐：工具栏没有左右内边距，这里也不能有，
   否则输入框会缩进 12px，和「100 行」那一排错开（截图里就是这么歪的） */
.log-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 0 6px;
  color: var(--text-3);
}
.log-search .search-input {
  width: 280px;
}
.log-search .hit-count {
  min-width: 44px;
  color: var(--text-3);
  font-size: 11px;
  text-align: right;
}

.log-wrap {
  position: relative;
  /* 深色底放在外层容器上，不放在会被 flex 拉伸的 <pre> 上：
     最大化时 pre 是 flex 项，某些合成路径下它自己的 background 会漏画，
     露出一片白底（截图里踩到过）。底色跟着容器走就不存在这个问题。 */
  border-radius: 8px;
  background: #0b0f15;
  overflow: hidden;
}

.log-body {
  margin: 0;
  height: 52vh;
  overflow: auto;
  padding: 12px;
  background: transparent;
  color: #d5e2f0;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-all;
  /* body 上是 user-select: none（界面文字不希望被拖选），日志是唯一要能选中复制的正文 */
  user-select: text;
  /* 不能写 cursor: text：Chromium 会把容器的显式 cursor 连自己的滚动条一起应用，
     滚动条悬停就变成 I 型光标。auto 在可选正文上本来就是 I 型，滚动条上是箭头。 */
  cursor: auto;
}

.log-body::selection {
  /* 深色底上浏览器默认的浅蓝选区会把字吃掉；纯色比带 alpha 的写法在各版本更稳 */
  background: #2563eb;
  color: #fff;
}

.log-hit {
  border-radius: 2px;
  background: #f5c542;
  color: #0b0f15;
}
.log-hit.current {
  background: #ff7a45;
  color: #fff;
  outline: 1px solid #fff;
}

/* 用户上翻看历史时浮出来，点一下回到底部继续跟随 */
.log-jump {
  position: absolute;
  right: 24px;
  bottom: 16px;
  padding: 5px 12px;
  border: 1px solid rgb(255 255 255 / 14%);
  border-radius: 999px;
  background: rgb(24 32 44 / 92%);
  color: #9fc3e8;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.log-jump:hover {
  background: rgb(37 99 235 / 86%);
  color: #fff;
}

.stats-row {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}

.stat {
  background: var(--bg-base);
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.stat .k {
  font-size: 11px;
  color: var(--text-3);
}

.stat b {
  font-size: 13px;
  color: var(--text-1);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stat i {
  font-style: normal;
  font-size: 10px;
  color: var(--text-3);
}

.detail-list {
  max-height: 44vh;
  overflow-y: auto;
}

.raw {
  margin-top: 10px;
}

.raw summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--text-3);
}

.raw pre {
  margin: 8px 0 0;
  max-height: 30vh;
  overflow: auto;
  padding: 10px;
  border-radius: 8px;
  background: var(--bg-base);
  font-size: 11px;
  color: var(--text-2);
}
</style>

<style>
/*
 * tooltip 会被 teleport 到 body，scoped 样式够不着，所以单独一段全局样式。
 * 选择器都挂在 popper-class 下面，不会污染别处。
 */
.reclaim-tip.el-popper {
  max-width: 330px;
  line-height: 1.65;
}

.reclaim-tip .rt-t {
  margin-bottom: 4px;
  font-size: 12px;
  font-weight: 600;
}

.reclaim-tip .rt-p {
  margin: 6px 0 0;
  font-size: 12px;
}

.reclaim-tip .rt-p.dim {
  opacity: 0.72;
}

.reclaim-tip .rt-list {
  margin: 6px 0 0;
  padding: 5px 8px;
  list-style: none;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.1);
}

.reclaim-tip .rt-list li {
  display: flex;
  justify-content: space-between;
  gap: 18px;
  padding: 1px 0;
  font-size: 12px;
}

.reclaim-tip .rt-list b {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.reclaim-tip .rt-list em {
  margin-left: 6px;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 10px;
  font-style: normal;
  opacity: 0.75;
  background: rgba(255, 255, 255, 0.16);
}

/* 重启策略那一格：说明 + 点击提示分两段，别塞进原生 title 的 \n 里 */
.pol-tip.el-popper {
  max-width: 300px;
  line-height: 1.6;
}

.pol-tip .pt-desc {
  font-size: 12px;
}

.pol-tip .pt-note {
  margin-top: 5px;
  font-size: 11px;
  opacity: 0.72;
}
</style>
