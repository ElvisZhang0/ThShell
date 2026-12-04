<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Key, Lock } from '@element-plus/icons-vue'
import { cleanError } from '../stores/app'

/**
 * sudo 授权窗口。
 *
 * 背景：很多云主机默认登录用户是 `ubuntu` / `debian`，sudo 要密码，而 ssh exec 没有 tty，
 * 我们的提权动作（服务启停、装 Docker、改 daemon.json、配网卡）会用 `sudo -n` 直接失败。
 *
 * 这里收一次密码，主进程立刻用它跑 `sudo -v` —— 验证通过就把 sudo 的时间戳续上，
 * 之后 15 分钟内所有 `sudo -n` 都能过，不必每条命令都带密码。
 * 密码只留在这条会话的内存里：不落盘、不进 argv、断开连接即销毁。
 */
const props = defineProps<{ modelValue: boolean; sessionId: string }>()
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  (e: 'granted'): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})

const password = ref('')
const busy = ref(false)
const error = ref('')

watch(visible, (v) => {
  if (v) {
    password.value = ''
    error.value = ''
    busy.value = false
  }
})

async function submit() {
  if (!password.value) {
    error.value = '请输入密码'
    return
  }
  busy.value = true
  error.value = ''
  try {
    const r = await window.api.ssh.grantSudo(props.sessionId, password.value)
    if (r.ok) {
      visible.value = false
      password.value = ''
      ElMessage.success(r.message || '已授权')
      emit('granted')
      return
    }
    error.value = r.message || '授权失败'
  } catch (err) {
    error.value = cleanError(err)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="sudo 授权"
    width="440px"
    class="sudo-dialog"
    :close-on-click-modal="false"
    @keyup.enter="submit"
  >
    <div class="sd-lead">
      <el-icon><Lock /></el-icon>
      <span>这台机器的 <code>sudo</code> 需要密码。验证一次后，本次会话内需要 root 的操作都能直接执行。</span>
    </div>

    <el-input
      v-model="password"
      type="password"
      show-password
      placeholder="sudo 密码"
      :disabled="busy"
      autofocus
    >
      <template #prefix>
        <el-icon><Key /></el-icon>
      </template>
    </el-input>

    <p class="sd-tip">
      密码只保存在本机内存，用来执行一次 <code>sudo -v</code> 续期；关闭标签页或断开连接就清除，
      不写配置文件，也不出现在远端 <code>ps</code> 里。
    </p>
    <p v-if="error" class="sd-err">{{ error }}</p>

    <template #footer>
      <el-button size="small" @click="visible = false">取消</el-button>
      <el-button size="small" type="primary" :loading="busy" @click="submit">授权</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.sd-lead {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 14px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-2);
}

.sd-lead .el-icon {
  margin-top: 3px;
  color: var(--text-3);
}

.sd-lead code,
.sd-tip code {
  padding: 0 4px;
  border-radius: 3px;
  background: var(--bg-hover);
  font-family: var(--mono, monospace);
  font-size: 11px;
}

.sd-tip {
  margin: 10px 0 0;
  font-size: 11px;
  line-height: 1.7;
  color: var(--text-3);
}

.sd-err {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--danger);
}
</style>
