<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { InfoFilled, Lock, Refresh, WarnTriangleFilled } from '@element-plus/icons-vue'
import type { RemoteIdList, RemotePermInfo } from '../../electron/types'
import { cleanError } from '../stores/app'

/**
 * Windows「属性 → 安全」的 Linux 版。
 *
 * 三行（属主 / 属组 / 其他）× 三列（读 / 写 / 执行）就是 chmod 的全部含义，
 * 右侧的八进制框两边同步 —— 老运维习惯敲 755，新手习惯点勾，两种都给。
 * 属主 / 属组只在真的改过时才提交：打开弹窗只想改权限、却顺手跑一次 chown
 * 在非 root 账号上会直接失败，把人挡在半路上。
 */
const props = defineProps<{
  modelValue: boolean
  sessionId: string
  path: string
}>()
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  /** 改成功了，父组件刷新列表 */
  (e: 'changed'): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})

const info = ref<RemotePermInfo | null>(null)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const ids = ref<RemoteIdList>({ users: [], groups: [] })

const owner = ref('')
const group = ref('')
/** 含特殊位：0o4755 这种，勾选框只看后 9 位 */
const bits = ref(0o755)
const recursive = ref(false)
const octText = ref('755')

/** 同一个会话的 /etc/passwd 只读一次，反复打开弹窗不再拉 */
const idCache = new Map<string, RemoteIdList>()

const isDir = computed(() => info.value?.isDir === true)
/** 服务端算好的「这个账号能干什么」。读不到 info 时按可编辑处理，别先把人挡住 */
const access = computed(() => info.value?.access ?? null)
const canEditMode = computed(() => access.value?.canChmod !== false)
const canEditIds = computed(() => access.value?.canChown !== false)
/** 整窗只读：非 root 且不是属主，勾什么都提交不了，干脆把按钮也灰掉 */
const readOnly = computed(() => access.value?.canChmod === false && access.value?.canChown === false)
const roTip = computed(() => {
  const a = access.value
  if (!a || a.unknown || a.isRoot) return ''
  const me = a.user || `uid:${a.uid}`
  if (a.canChmod) {
    // 属主能改权限位，但改属主 / 属组不是他自己说了算
    return `当前登录用户 ${me} 是这个路径的属主，可以改权限位；改属主 / 属组需要 root。`
  }
  return `当前登录用户 ${me} 不是这个路径的属主（属主是 ${info.value?.owner || '其他人'}），只能查看。改权限需要属主本人或 root，改属主 / 属组需要 root —— 用 root 账号登录后再试。`
})
const permText = computed(() => {
  const b = bits.value
  const trio = (r: number, w: number, x: number, special: number, ch: string) => {
    const ex = (b & x) !== 0
    const xc = (b & special) !== 0 ? (ex ? ch : ch.toUpperCase()) : ex ? 'x' : '-'
    return ((b & r) !== 0 ? 'r' : '-') + ((b & w) !== 0 ? 'w' : '-') + xc
  }
  return (
    trio(0o400, 0o200, 0o100, 0o4000, 's') +
    trio(0o040, 0o020, 0o010, 0o2000, 's') +
    trio(0o004, 0o002, 0o001, 0o1000, 't')
  )
})
const special = computed(() => bits.value & 0o7000)
// 空值不算"改成空"（Linux 没有无属主的文件），直接当没改：按钮保持灰，不会白跑一次 chown
const ownerChanged = computed(() => {
  const v = owner.value.trim()
  return !!info.value && !!v && v !== info.value.owner
})
const groupChanged = computed(() => {
  const v = group.value.trim()
  return !!info.value && !!v && v !== info.value.group
})
const modeChanged = computed(() => !!info.value && (bits.value & 0o777) !== (info.value.mode & 0o777))
const dirty = computed(() => ownerChanged.value || groupChanged.value || modeChanged.value)
const canApply = computed(() => {
  if (!info.value || !dirty.value || saving.value || loading.value) return false
  if (modeChanged.value && !canEditMode.value) return false
  if ((ownerChanged.value || groupChanged.value) && !canEditIds.value) return false
  return true
})

function bit(mask: number): boolean {
  return (bits.value & mask) !== 0
}

function setBit(mask: number, on: boolean) {
  bits.value = on ? bits.value | mask : bits.value & ~mask
  octText.value = octString()
}

function octString(): string {
  const v = bits.value & 0o7777
  return v > 0o777 ? v.toString(8).padStart(4, '0') : (v & 0o777).toString(8).padStart(3, '0')
}

/** 手敲的八进制：合法就同步到勾选框，非法就退回原值（不留一个错数字在框里） */
function onOctInput() {
  const raw = octText.value.trim()
  if (!/^[0-7]{3,4}$/.test(raw)) {
    octText.value = octString()
    return
  }
  bits.value = parseInt(raw, 8)
  octText.value = octString()
}

function applyInfo(next: RemotePermInfo) {
  info.value = next
  owner.value = next.owner
  group.value = next.group
  bits.value = next.mode
  octText.value = octString()
}

async function load() {
  if (!props.sessionId || !props.path) return
  loading.value = true
  error.value = ''
  try {
    applyInfo(await window.api.sftp.permInfo(props.sessionId, props.path))
    recursive.value = false
    void loadIds()
  } catch (err) {
    error.value = cleanError(err)
  } finally {
    loading.value = false
  }
}

async function loadIds() {
  const cached = idCache.get(props.sessionId)
  if (cached) {
    ids.value = cached
    return
  }
  try {
    const list = await window.api.sftp.ids(props.sessionId)
    idCache.set(props.sessionId, list)
    ids.value = list
  } catch {
    /* 读不到就当没有候选，下拉仍可手输 */
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    info.value = null
    error.value = ''
    saving.value = false
    recursive.value = false
    void load()
  }
)

async function apply() {
  if (!canApply.value || !info.value) return
  saving.value = true
  try {
    const req: {
      path: string
      mode?: number
      owner?: string
      group?: string
      recursive?: boolean
    } = { path: props.path, recursive: recursive.value }
    // 只提交真的改过的字段：没动属主就不触发 chown（非 root 账号会直接失败）
    if (modeChanged.value) req.mode = bits.value & 0o7777
    if (ownerChanged.value) req.owner = owner.value.trim()
    if (groupChanged.value) req.group = group.value.trim()
    const next = await window.api.sftp.permApply(props.sessionId, req)
    applyInfo(next)
    ElMessage.success('权限已更新')
    emit('changed')
  } catch (err) {
    ElMessage.error(cleanError(err))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="权限与属主"
    width="620px"
    class="perm-dialog"
    :close-on-click-modal="false"
  >
    <div class="pm-path">
      <el-icon><Lock /></el-icon>
      <el-tooltip :content="path" placement="top" :show-after="400">
        <span class="mono truncate">{{ path }}</span>
      </el-tooltip>
      <el-tooltip content="重新读取服务器上的权限" placement="bottom" :show-after="400">
        <el-button text size="small" aria-label="重新读取权限" :icon="Refresh" :loading="loading" @click="load" />
      </el-tooltip>
    </div>

    <div v-if="error" class="pm-err">{{ error }}</div>
    <div v-else-if="loading && !info" class="pm-loading">正在读取权限…</div>

    <template v-else-if="info">
      <div v-if="roTip" class="pm-ro">
        <el-icon><WarnTriangleFilled /></el-icon>
        <span>{{ roTip }}</span>
      </div>

      <div class="pm-ids">
        <label for="pm-owner">属主</label>
        <el-select
          id="pm-owner"
          v-model="owner"
          size="small"
          filterable
          allow-create
          default-first-option
          placeholder="用户名"
          :disabled="saving || !canEditIds"
        >
          <el-option v-for="u in ids.users" :key="u" :label="u" :value="u" />
        </el-select>
        <label for="pm-group">属组</label>
        <el-select
          id="pm-group"
          v-model="group"
          size="small"
          filterable
          allow-create
          default-first-option
          placeholder="组名"
          :disabled="saving || !canEditIds"
        >
          <el-option v-for="g in ids.groups" :key="g" :label="g" :value="g" />
        </el-select>
      </div>
      <div class="pm-hint">
        <template v-if="info.degraded">
          这台机器读不到属主 / 属组名称，只能显示数字 ID。
        </template>
        <template v-else-if="access?.isRoot">改变属主 / 属组需要 root 权限，当前就是 root；留空表示不修改。</template>
        <template v-else>属主 / 属组只有 root 能改；留空表示不修改。</template>
      </div>

      <div class="pm-table">
        <div class="pm-tr pm-head">
          <span class="pm-who">对象</span>
          <span>读</span>
          <span>写</span>
          <span>执行</span>
        </div>
        <div class="pm-tr">
          <span class="pm-who">属主 <em>{{ info.owner || '—' }}</em></span>
          <span><el-checkbox :model-value="bit(0o400)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o400, !!v)" /></span>
          <span><el-checkbox :model-value="bit(0o200)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o200, !!v)" /></span>
          <span><el-checkbox :model-value="bit(0o100)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o100, !!v)" /></span>
        </div>
        <div class="pm-tr">
          <span class="pm-who">属组 <em>{{ info.group || '—' }}</em></span>
          <span><el-checkbox :model-value="bit(0o040)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o040, !!v)" /></span>
          <span><el-checkbox :model-value="bit(0o020)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o020, !!v)" /></span>
          <span><el-checkbox :model-value="bit(0o010)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o010, !!v)" /></span>
        </div>
        <div class="pm-tr">
          <span class="pm-who">其他</span>
          <span><el-checkbox :model-value="bit(0o004)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o004, !!v)" /></span>
          <span><el-checkbox :model-value="bit(0o002)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o002, !!v)" /></span>
          <span><el-checkbox :model-value="bit(0o001)" :disabled="saving || !canEditMode" @change="(v: string | number | boolean) => setBit(0o001, !!v)" /></span>
        </div>
      </div>

      <div class="pm-oct">
        <label for="pm-oct">权限位</label>
        <el-input
          id="pm-oct"
          v-model="octText"
          class="pm-oct-input mono"
          size="small"
          maxlength="4"
          :disabled="saving || !canEditMode"
          @change="onOctInput"
          @blur="onOctInput"
        />
        <span class="pm-text mono">{{ permText }}</span>
        <span v-if="special" class="pm-spec mono">特殊位 {{ (special & 0o7000).toString(8) }}</span>
        <div class="grow" />
        <el-checkbox v-if="isDir" v-model="recursive" size="small" :disabled="saving">
          应用到子目录和文件
        </el-checkbox>
      </div>

      <div v-if="info.hasAcl" class="pm-acl">
        <div class="pm-acl-head">
          <el-icon><InfoFilled /></el-icon>
          <span>
            这个路径还有额外的 ACL 条目（<code>setfacl</code> 设的）。
            上面改的是基础权限位，ACL 条目不受影响。
          </span>
        </div>
        <pre class="pm-acl-body mono">{{ info.acl }}</pre>
      </div>
    </template>

    <template #footer>
      <span v-if="readOnly" class="pm-ro-foot">当前账号没有修改权限</span>
      <el-button size="small" :disabled="saving" @click="visible = false">关闭</el-button>
      <el-button
        size="small"
        type="primary"
        :loading="saving"
        :disabled="!canApply"
        @click="apply"
      >
        应用
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.pm-path {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  background: var(--bg-panel-2);
  font-size: 11px;
  color: var(--text-2);
}
.pm-path > span {
  flex: 1;
  min-width: 0;
}
.pm-path .el-icon {
  flex: none;
  color: var(--accent);
}
.pm-err {
  margin-top: 12px;
  padding: 8px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.7;
}
.pm-ro {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  margin-top: 12px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--warning, #d48806) 28%, transparent);
  background: color-mix(in srgb, var(--warning, #d48806) 9%, transparent);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.7;
}
.pm-ro .el-icon {
  flex: none;
  margin-top: 2px;
  color: var(--warning, #d48806);
}
.pm-ro-foot {
  float: left;
  margin-top: 5px;
  color: var(--text-3);
  font-size: 11px;
}
.pm-loading {
  padding: 28px 0;
  text-align: center;
  color: var(--text-3);
  font-size: 12px;
}
.pm-ids {
  display: grid;
  grid-template-columns: 48px minmax(0, 1fr) 48px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  margin-top: 14px;
  font-size: 12px;
}
.pm-ids label {
  color: var(--text-3);
}
.pm-hint {
  margin-top: 6px;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.6;
}
.pm-hint code {
  color: var(--accent);
  font-size: 11px;
}
.pm-table {
  margin-top: 14px;
  border: 1px solid var(--border-soft);
  border-radius: 8px;
  overflow: hidden;
}
.pm-tr {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 64px 64px 64px;
  align-items: center;
  min-height: 34px;
  padding: 0 12px;
  font-size: 12px;
  color: var(--text-1);
}
.pm-tr + .pm-tr {
  border-top: 1px solid var(--border-soft);
}
.pm-head {
  min-height: 28px;
  background: var(--bg-soft);
  color: var(--text-3);
  font-size: 11px;
}
.pm-who em {
  font-style: normal;
  color: var(--text-3);
  font-family: var(--font-mono);
  font-size: 11px;
  margin-left: 4px;
}
.pm-oct {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--text-3);
}
.pm-oct-input {
  width: 74px;
}
.pm-oct-input :deep(input) {
  text-align: center;
  letter-spacing: 1px;
}
.pm-text {
  color: var(--text-1);
  font-size: 11px;
}
.pm-spec {
  color: var(--warning);
  font-size: 11px;
}
.grow {
  flex: 1;
}
.pm-acl {
  margin-top: 12px;
  padding: 9px 11px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--warning, #d48806) 28%, transparent);
  background: color-mix(in srgb, var(--warning, #d48806) 8%, transparent);
}
.pm-acl-head {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  font-size: 11px;
  line-height: 1.7;
  color: var(--text-2);
}
.pm-acl-head .el-icon {
  flex: none;
  margin-top: 2px;
  color: var(--warning, #d48806);
}
.pm-acl-head code {
  font-size: 11px;
  color: var(--accent);
}
.pm-acl-body {
  margin: 8px 0 0;
  padding: 8px 10px;
  max-height: 130px;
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
