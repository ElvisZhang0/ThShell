<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Download, Files, Loading } from '@element-plus/icons-vue'
import { cleanError } from '../stores/app'
import type { DockerComposeExportInfo, DockerComposeProject } from '../../electron/types'

const props = defineProps<{
  modelValue: boolean
  sessionId: string
  project: DockerComposeProject | null
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  /** 已经在后台跑起来了（弹窗即将关闭），父组件据此拦住重复点击 */
  (e: 'export-start', name: string): void
  (e: 'export-end', name: string): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})

const info = ref<DockerComposeExportInfo | null>(null)
const probing = ref(false)
const probeError = ref('')
/** 默认只导定义：几十 KB、秒出；镜像让用户明确勾选，避免一按就抽出十几 GB */
const includeImages = ref(false)
const busy = ref(false)

const files = computed(() =>
  (props.project?.configFiles || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
)

const missingSet = computed(() => new Set(info.value?.missingFiles || []))
const imageCount = computed(() => info.value?.images.length || 0)
const sizeText = computed(() => fmtBytes(info.value?.totalBytes || 0))

const stamp = () => {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    info.value = null
    probeError.value = ''
    includeImages.value = false
    busy.value = false
    void probe()
  }
)

/** 探测失败不挡导出：导出时还会再算一次，这里只是给体积预期 */
async function probe() {
  const p = props.project
  if (!p) return
  probing.value = true
  try {
    info.value = await window.api.docker.composeInfo(props.sessionId, p.name, p.configFiles)
  } catch (err) {
    probeError.value = cleanError(err)
  } finally {
    probing.value = false
  }
}

async function run() {
  const p = props.project
  if (!p || busy.value) return
  // 后缀明说是 compose 项目包，下载目录里不会和「镜像 tar」混在一起
  const localPath = await window.api.dialog.pickSave(`${p.name}-compose-${stamp()}.tar.gz`)
  if (!localPath) return
  busy.value = true
  /**
   * 选完位置就关窗：导出在主进程里是**后台任务**，进度在底部「传输」面板，
   * 可以暂停、取消，不会占用主界面。弹窗一直挡在前面（一次导出几分钟到十几分钟），
   * 用户既看不了日志也不敢动别的，还容易以为「必须等它跑完」。
   */
  visible.value = false
  emit('export-start', p.name)
  try {
    const done = await window.api.docker.composeExport(
      props.sessionId,
      {
        name: p.name,
        configFiles: p.configFiles,
        status: p.status,
        includeImages: includeImages.value
      },
      localPath
    )
    if (done) {
      ElMessage.success(`Compose 项目已导出：${localPath}`)
    } else {
      ElMessage.info('已取消导出')
    }
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    busy.value = false
    emit('export-end', p.name)
  }
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`
}
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="`导出 Compose 项目 · ${project?.name ?? ''}`"
    width="560px"
    class="compose-dialog"
  >
    <div class="cp-sec">
      <div class="cp-row">
        <span class="k">项目</span>
        <span class="v mono">{{ project?.name }}</span>
        <span v-if="project?.status" class="pill" :class="project.status.includes('running') ? 'on' : 'off'">
          {{ project.status }}
        </span>
      </div>
      <div class="cp-row files">
        <span class="k">配置文件</span>
        <div class="v">
          <el-tooltip :content="missingSet.has(f) ? f + '（服务器上不存在）' : f" v-for="f in files" :key="f" placement="top" :show-after="400">
            <div
              class="cp-file mono"
              :class="{ miss: missingSet.has(f) }"
            >
              <el-icon><Files /></el-icon>
              <span class="truncate">{{ f }}</span>
              <span v-if="missingSet.has(f)" class="cp-tag">不存在</span>
            </div>
          </el-tooltip>
          <div v-if="!files.length" class="cp-dim">没有读到配置文件路径</div>
        </div>
      </div>
    </div>

    <!-- 配置文件在服务器上找不到：docker context 从别的机器部署的项目就是这样，必须提前说清 -->
    <div v-if="info && info.missingFiles.length" class="cp-warn cp-missing">
      <template v-if="info.willGenerate">
        服务器上没有这个项目的 compose 文件（通常是从别的机器部署的）。
        导出时会根据当前运行的容器反推一份 <b>docker-compose.generated.yml</b>，
        只还原镜像、端口、挂载、环境变量与网络，请复核后再用。
      </template>
      <template v-else>
        有 {{ info.missingFiles.length }} 个配置文件在服务器上不存在，导出时会跳过它们，
        归档里只保留能读到的那部分。
      </template>
    </div>

    <div class="cp-opt">
      <el-checkbox v-model="includeImages" :disabled="busy">
        连同镜像一起导出
        <span class="cp-dim">（目标机可离线启动）</span>
      </el-checkbox>
      <div class="cp-meta">
        <span v-if="probing" class="cp-dim">
          <el-icon class="is-loading"><Loading /></el-icon>
          正在统计项目镜像…
        </span>
        <span v-else-if="probeError" class="cp-dim">镜像统计失败：{{ probeError }}</span>
        <span v-else-if="imageCount" class="cp-dim">
          共 {{ imageCount }} 个镜像 · {{ sizeText }}（未压缩）
        </span>
        <span v-else class="cp-dim">没有探测到该项目的镜像（只会打包配置文件）</span>
      </div>
    </div>

    <div class="cp-hint">
      <template v-if="includeImages">
        下载的文件通常小于镜像总量；导出期间服务器会临时占用约 {{ sizeText }} 的空间，完成后自动释放。
        磁盘空间紧张时也能完成导出，只是进度条只显示进行中，不显示百分比。
      </template>
      <template v-else>
        导出 compose 文件与同目录 .env，附一份启动脚本；
        目标机上运行这个脚本即可按原项目名启动（镜像需另行准备）。
      </template>
    </div>

    <div class="cp-bg">
      选完保存位置后这个窗口会自动关闭，导出在后台继续 ——
      进度、暂停、取消都在底部<b>「传输」</b>面板里，期间照常操作其它功能。
    </div>

    <div class="cp-footer">
      <span class="cp-dim cp-fmt">.tar.gz</span>
      <div class="grow" />
      <el-button size="small" :disabled="busy" @click="visible = false">取消</el-button>
      <el-button size="small" type="primary" :icon="Download" :loading="busy" @click="run">
        选择位置并导出
      </el-button>
    </div>
  </el-dialog>
</template>

<style scoped>
.cp-sec {
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 12px;
  background: var(--bg-panel-2);
}
.cp-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  font-size: 12px;
  line-height: 20px;
}
.cp-row + .cp-row {
  margin-top: 8px;
}
.cp-row .k {
  flex: none;
  width: 62px;
  color: var(--text-3);
}
.cp-row .v {
  flex: 1;
  min-width: 0;
  color: var(--text-1);
}
.cp-file {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-2);
  font-size: 11px;
  line-height: 18px;
}
.cp-file .truncate {
  min-width: 0;
}
.cp-file.miss {
  color: var(--warning);
  opacity: 0.85;
}
.cp-tag {
  flex: none;
  font-size: 10px;
  line-height: 14px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid color-mix(in srgb, var(--warning) 45%, transparent);
}
.cp-missing {
  margin-bottom: 10px;
}
/* 通用说明用中性底：和上面「配置文件不存在」的橙色警告区分开，两个橙块叠在一起太吵 */
.cp-hint {
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--bg-panel-2);
  border: 1px solid var(--border-soft);
  color: var(--text-3);
  font-size: 11px;
  line-height: 18px;
}
/* 后台导出的说明：一句话交代"窗会关、进度在哪"，省得用户以为关了就丢了 */
.cp-bg {
  margin: 10px 0 12px;
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px dashed var(--border-soft);
  color: var(--text-2);
  font-size: 11px;
  line-height: 18px;
}

.cp-dim {
  color: var(--text-3);
  font-size: 11px;
}
.cp-opt {
  margin-bottom: 10px;
}
.cp-meta {
  margin: 2px 0 0 24px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.cp-warn {
  padding: 8px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--warning) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--warning) 30%, transparent);
  color: var(--text-2);
  font-size: 11px;
  line-height: 18px;
}
.cp-footer {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 16px;
}
.cp-fmt {
  font-family: var(--font-mono);
}
.pill {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  border: 1px solid var(--border-soft);
  color: var(--text-3);
}
.pill.on {
  color: var(--success);
  border-color: color-mix(in srgb, var(--success) 45%, transparent);
}
</style>
