<script setup lang="ts">
import { computed } from 'vue'
import donateQr from '../assets/donate-wechat.jpg'

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v)
})
</script>

<template>
  <el-dialog v-model="visible" title="打赏" width="360px" class="donate-dialog" align-center>
    <div class="donate">
      <p class="lead">如果 ThShell 帮到了你，可以请作者喝杯咖啡。</p>
      <div class="qr-wrap">
        <img class="qr" :src="donateQr" alt="微信收款码" />
      </div>
      <p class="hint">打开微信扫一扫，或长按识别二维码</p>
      <div class="foot">感谢你的支持 ❤</div>
    </div>
  </el-dialog>
</template>

<style scoped>
.donate {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.lead {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-2);
  text-align: center;
}

/* 微信收款码本身是竖版、带白底，固定宽度等比缩放，别让它被弹窗拉扁 */
.qr-wrap {
  width: 100%;
  display: flex;
  justify-content: center;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
}

.qr {
  display: block;
  width: 260px;
  max-width: 100%;
  height: auto;
}

.hint {
  margin: 0;
  font-size: 11px;
  color: var(--text-3);
  text-align: center;
}

.foot {
  font-size: 11px;
  color: var(--text-3);
}
</style>
