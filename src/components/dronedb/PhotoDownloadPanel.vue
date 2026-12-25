<script setup>
// The photos of a dataset on their way into the project. It blocks the application, so no
// step runs on a part of the photos; Pause closes it.
import ModalShell from '../modals/ui/ModalShell.vue'
import WarnBox from '../modals/ui/WarnBox.vue'
import { fmtBytes, t, tx } from '../../composables/useI18n.js'

defineProps({
  // composables/dronedb/photoImport.js state
  state: { type: Object, required: true },
  throttled: { type: Boolean, default: false },
})
const emit = defineEmits(['retry', 'skip', 'pause'])

// A long list says how many more there are.
const SHOWN = 8
</script>

<template>
  <ModalShell class="photo-download" :title="t('dronedb.download.title')" :dismissible="false" width="440px">
    <p class="line">{{ t(`dronedb.download.phase.${state.phase}`) }}</p>
    <progress class="bar" :max="state.totalBytes || 1" :value="state.bytes" />
    <p class="line">
      {{ t('dronedb.download.photos', { done: state.done, total: state.total }) }} ·
      {{ t('dronedb.download.bytes', { done: fmtBytes(state.bytes), total: fmtBytes(state.totalBytes) }) }}
    </p>
    <p v-if="throttled" class="line" role="status">{{ t('dronedb.download.throttled') }}</p>
    <WarnBox v-if="state.phase === 'failed'">
      <div>{{ t('dronedb.download.failed', { n: state.failures.length }) }}</div>
      <ul class="failures">
        <li v-for="failure in state.failures.slice(0, SHOWN)" :key="failure.path">
          <span class="path">{{ failure.path }}</span> {{ tx(failure.message) }}
        </li>
      </ul>
      <div v-if="state.failures.length > SHOWN">
        {{ t('dronedb.download.more', { n: state.failures.length - SHOWN }) }}
      </div>
    </WarnBox>
    <template #footer>
      <button class="btn" @click="emit('pause')">{{ t('dronedb.download.pause') }}</button>
      <template v-if="state.phase === 'failed'">
        <button class="btn" @click="emit('skip')">{{ t('dronedb.download.skip') }}</button>
        <button class="btn btn-primary" autofocus @click="emit('retry')">{{ t('dronedb.download.retry') }}</button>
      </template>
    </template>
  </ModalShell>
</template>

<style scoped>
.overlay.photo-download {
  z-index: 320;
}
.line {
  margin: 0;
  font-size: 13px;
  color: var(--text);
}
.bar {
  width: 100%;
}
.failures {
  margin: 4px 0 0;
  padding-left: 16px;
  max-height: 160px;
  overflow-y: auto;
}
.path {
  overflow-wrap: anywhere;
}
</style>
