<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import {
  Cpu,
  FolderOpened,
  List,
  Loading,
  Monitor,
  Odometer,
  RefreshRight,
  SetUp,
  WarningFilled
} from '@element-plus/icons-vue'
import { useAppStore } from '../stores/app'
import type { Tab, ViewKind } from '../stores/app'
import { providePaneBusy } from '../utils/pane-busy'
import TerminalView from './TerminalView.vue'
import FileManager from './FileManager.vue'
import MonitorPanel from './MonitorPanel.vue'
import ProcessPanel from './ProcessPanel.vue'
import SystemPanel from './SystemPanel.vue'
import ServicePanel from './ServicePanel.vue'
import DockerPanel from './DockerPanel.vue'
import DockerIcon from './DockerIcon.vue'
import SudoDialog from './SudoDialog.vue'

const props = defineProps<{ tab: Tab }>()
const store = useAppStore()

const isLocal = computed(() => props.tab.kind === 'local')

/* ---------------- sudo 授权 ---------------- */

const sudoOpen = ref(false)
/** 远端本身就是 root：这颗按钮没有意义，整个藏掉 */
const sudoIsRoot = ref(false)
/** 本会话是否已经交过密码：只影响按钮文案，真正的权限每次都问远端 */
const sudoGranted = ref(false)

watch(
  () => [props.tab.sessionId, props.tab.status] as const,
  async () => {
    sudoOpen.value = false
    sudoGranted.value = false
    sudoIsRoot.value = false
    if (isLocal.value || props.tab.status !== 'connected' || !props.tab.sessionId) return
    try {
      const st = await window.api.ssh.sudoState(props.tab.sessionId)
      sudoIsRoot.value = st.isRoot
      sudoGranted.value = st.granted
    } catch {
      // 探测失败就当非 root：宁可多显示一个按钮，也别把真要提权的机器藏掉入口
    }
  },
  { immediate: true }
)

const views: { key: ViewKind; label: string; icon: typeof Monitor }[] = [
  { key: 'terminal', label: '终端', icon: Monitor },
  { key: 'files', label: '文件', icon: FolderOpened },
  { key: 'monitor', label: '监控', icon: Odometer },
  { key: 'procs', label: '进程', icon: List },
  { key: 'system', label: '系统', icon: Cpu },
  { key: 'services', label: '系统服务', icon: SetUp }
]

/**
 * 本地终端只保留「终端」这一页：文件/监控/进程/系统/服务都是靠 SSH 在远端执行命令
 * 采回来的，本机没有那条通道 —— 摆一排点不动的页签比不摆更糟。
 * Docker 是例外：本机命令通道（local-exec）已接通，下面的 Docker 页签对本地也开放。
 */
const shownViews = computed(() => (isLocal.value ? views.slice(0, 1) : views))

/**
 * 「容器」页签常驻：没装 docker 时那一页不是死页，而是一张安装引导 ——
 * 有人拿一台新机器过来，第一件事就是装引擎，不能让他先去别处找入口。
 * 探测放在面板内部做，页签本身不做门禁，省一次建连时的额外往返。
 *
 * 本地终端同样有这一页：探测/容器/镜像等命令走本机 POSIX shell（见 local-exec），
 * 和远端共用同一套 docker 命令，不需要 SSH 连接。
 */

/**
 * 本地终端退出后仍然保留 xterm：屏幕上还有刚才的输出可以翻，
 * 切到"已断开"的整屏提示反而把最后那几行日志藏起来了。
 * 远程不行 —— SSH 断了之后 xterm 里没有任何东西再更新，也拿不到重连前的输出。
 */
const live = computed(() =>
  isLocal.value
    ? !!props.tab.sessionId
    : props.tab.status === 'connected' && !!props.tab.sessionId
)

/**
 * 各面板自己上报「正在取数据」，这里有份汇总用来换页签图标。
 * 页签是常驻的，内容区却是空的 —— 不转个圈，用户分不清是没加载完还是真没有。
 */
const busy = reactive<Partial<Record<ViewKind, boolean>>>({})
providePaneBusy((kind, flag) => {
  busy[kind] = flag
})

function spinning(kind: ViewKind): boolean {
  // 建连阶段面板还没挂载，图标转起来至少能看出「在等服务器」
  return props.tab.status === 'connecting' || !!busy[kind]
}
</script>

<template>
  <div class="session-pane">
    <div class="pane-head">
      <!-- 本地终端有「终端 + Docker」两页，切换条要留；其余页仍只有远端才有 -->
      <div class="seg">
        <button
          v-for="view in shownViews"
          :key="view.key"
          class="seg-btn"
          :class="{ active: tab.view === view.key }"
          :disabled="!live"
          @click="tab.view = view.key"
        >
          <el-icon v-if="spinning(view.key)" class="spin"><Loading /></el-icon>
          <el-icon v-else><component :is="view.icon" /></el-icon>
          {{ view.label }}
        </button>
        <button
          class="seg-btn"
          :class="{ active: tab.view === 'docker' }"
          :disabled="!live"
          @click="tab.view = 'docker'"
        >
          <el-icon v-if="spinning('docker')" class="spin"><Loading /></el-icon>
          <el-icon v-else><DockerIcon /></el-icon>
          Docker
        </button>
      </div>

      <div class="pane-sub mono truncate">{{ tab.subtitle }}</div>

      <div class="pane-ops">
        <!-- 云主机默认账号的 sudo 往往要密码，没这个入口就只能看着「没有免密 sudo」的红字。
             root 会话直接不显示：点进去也只会看到「当前账号就是 root，不需要 sudo 密码」。 -->
        <el-tooltip
          v-if="!isLocal && live && !sudoIsRoot"
          :content="
            sudoGranted
              ? '已授权（15 分钟内有效，过期后再点一次）'
              : '这台机器的 sudo 需要密码时，在这里授权一次'
          "
          placement="bottom"
          :show-after="400"
        >
          <el-button
            size="small"
            text
            :class="['sudo-btn', { on: sudoGranted }]"
            @click="sudoOpen = true"
          >
            {{ sudoGranted ? '已提权' : '提权' }}
          </el-button>
        </el-tooltip>
        <span class="status-text" :class="tab.status">
          {{
            tab.status === 'connected'
              ? isLocal
                ? '本地'
                : '已连接'
              : tab.status === 'connecting'
                ? isLocal
                  ? '启动中…'
                  : '连接中…'
                : tab.status === 'error'
                  ? '连接失败'
                  : '已断开'
          }}
        </span>
        <el-button
          v-if="tab.status !== 'connected'"
          size="small"
          type="primary"
          plain
          :icon="RefreshRight"
          @click="store.reconnect(tab.id)"
        >
          重新连接
        </el-button>
      </div>
    </div>

    <div class="pane-body">
      <template v-if="live">
        <TerminalView v-show="tab.view === 'terminal'" :tab="tab" />
        <template v-if="!isLocal">
          <FileManager v-show="tab.view === 'files'" :tab="tab" />
          <MonitorPanel v-show="tab.view === 'monitor'" :tab="tab" />
          <ProcessPanel v-show="tab.view === 'procs'" :tab="tab" />
          <SystemPanel v-show="tab.view === 'system'" :tab="tab" />
          <ServicePanel v-show="tab.view === 'services'" :tab="tab" />
        </template>
        <!-- Docker 本地/远端都渲染：本地命令走 local-exec，远端走 SSH -->
        <DockerPanel v-show="tab.view === 'docker'" :tab="tab" />
      </template>

      <div v-else class="state-screen">
        <div v-if="tab.status === 'connecting'" class="state-box">
          <div class="spinner" />
          <h3>{{ isLocal ? '正在启动本地 shell' : '正在建立 SSH 连接' }}</h3>
          <p class="mono">{{ tab.subtitle }}</p>
        </div>

        <div v-else class="state-box">
          <el-icon class="warn-icon"><WarningFilled /></el-icon>
          <h3>
            {{
              tab.status === 'error'
                ? isLocal
                  ? '本地终端启动失败'
                  : '连接失败'
                : isLocal
                  ? '本地终端已退出'
                  : '会话已断开'
            }}
          </h3>
          <p class="err-msg">{{ tab.message || '与服务器的连接已关闭' }}</p>
          <el-button type="primary" :icon="RefreshRight" @click="store.reconnect(tab.id)">
            {{ isLocal ? '重新打开' : '重新连接' }}
          </el-button>
        </div>
      </div>
    </div>

    <SudoDialog
      v-if="!isLocal && tab.sessionId"
      v-model="sudoOpen"
      :session-id="tab.sessionId"
      @granted="sudoGranted = true"
    />
  </div>
</template>

<style scoped>
.session-pane {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.pane-head {
  height: 38px;
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 12px;
  background: var(--bg-panel);
  border-bottom: 1px solid var(--border-soft);
}

.seg {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: var(--seg-track-bg);
  border: 1px solid var(--seg-track-border);
}

.seg-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-3);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  transition: all 0.12s;
}

/* 图标跟着一起放大，否则 12px 的文字配 12px 的图标显得又小又糊 */
.seg-btn .el-icon {
  font-size: var(--icon-sm);
}

/* 取数据时的转圈：占位宽度不变，所以后面几个页签不会左右跳 */
.seg-btn .el-icon.spin {
  animation: spin 0.9s linear infinite;
}

.seg-btn:hover:not(:disabled) {
  color: var(--text-1);
  background: var(--bg-hover);
}

.seg-btn.active {
  color: var(--seg-btn-active-fg);
  background: var(--seg-btn-active-bg);
  font-weight: 600;
}

.seg-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.pane-sub {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: var(--text-3);
}

.pane-ops {
  display: flex;
  align-items: center;
  gap: 10px;
}

.status-text {
  font-size: 11px;
  color: var(--text-3);
}

/* 提权是低频操作，平时不抢注意力；授权过之后给个淡淡的绿点提示 */
.sudo-btn {
  height: 24px;
  padding: 0 6px;
  font-size: 11px;
  color: var(--text-3);
}

.sudo-btn:hover {
  color: var(--text-1);
}

.sudo-btn.on {
  color: var(--success);
}

.status-text.connected {
  color: var(--success);
}

.status-text.error {
  color: var(--danger);
}

.pane-body {
  flex: 1;
  min-height: 0;
  position: relative;
  background: var(--bg-base);
}

.state-screen {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 24px;
}

.state-box {
  text-align: center;
  max-width: 460px;
}

.state-box h3 {
  margin: 14px 0 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-1);
}

.state-box p {
  margin: 0 0 18px;
  font-size: 12px;
  color: var(--text-3);
  line-height: 1.6;
  word-break: break-all;
}

.err-msg {
  color: var(--danger) !important;
}

.warn-icon {
  font-size: 34px;
  color: var(--danger);
}

.spinner {
  width: 30px;
  height: 30px;
  margin: 0 auto;
  border-radius: 50%;
  border: 2px solid rgba(45, 212, 191, 0.18);
  border-top-color: var(--accent);
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
