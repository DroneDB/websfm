<script setup>
// The photos of an opened project on their way from the dataset, and afterwards those
// that could not be had. A card, not a dialog: the project can be looked at meanwhile.
import { computed } from 'vue'
import { useDatasetOriginals } from '../../composables/dronedb/useOpenDatasetProject.js'
import { fmtBytes, t } from '../../composables/useI18n.js'

const originals = useDatasetOriginals()
const { state } = originals
const visible = computed(() => state.running || state.problems.length > 0 || !!state.error)
const failed = computed(() => !!state.error || state.problems.some((p) => p.reason === 'failed'))
</script>

<template>
  <section v-if="visible" class="originals" :aria-label="t('dronedbSave.photos.title')">
    <strong>{{ t('dronedbSave.photos.title') }}</strong>
    <template v-if="state.running">
      <p>
        {{ t('dronedbSave.photos.progress', { done: state.done, total: state.total, size: fmtBytes(state.bytes) }) }}
      </p>
      <progress :max="state.totalBytes || 1" :value="state.bytes" :aria-label="t('dronedbSave.photos.title')" />
    </template>
    <p v-if="state.error" role="alert">{{ state.error }}</p>
    <template v-if="state.problems.length">
      <p>{{ t('dronedbSave.photos.without', { n: state.problems.length }) }}</p>
      <ul>
        <li v-for="problem in state.problems" :key="problem.path">
          {{ problem.path }}: {{ t(`dronedbSave.photos.reason.${problem.reason}`) }} {{ problem.message }}
        </li>
      </ul>
    </template>
    <div class="actions">
      <button v-if="state.running" type="button" class="btn" @click="originals.cancel">
        {{ t('common.cancel') }}
      </button>
      <template v-else>
        <button v-if="failed" type="button" class="btn" @click="originals.run(state.projectId)">
          {{ t('dronedbSave.photos.retry') }}
        </button>
        <button type="button" class="btn" @click="originals.dismiss">{{ t('common.close') }}</button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.originals {
  position: fixed;
  /* Under the header: the bottom corners belong to the toasts and notices. */
  top: 160px;
  right: 16px;
  z-index: 250;
  width: min(360px, calc(100vw - 32px));
  padding: 12px 14px;
  border: 1px solid var(--panel-border);
  border-radius: 8px;
  background: var(--panel, #1e1e24);
  color: var(--text);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35);
  font-size: 12px;
}
p {
  margin: 6px 0;
}
progress {
  width: 100%;
}
ul {
  max-height: 30vh;
  margin: 0;
  padding-left: 16px;
  overflow-y: auto;
  overflow-wrap: anywhere;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
</style>
