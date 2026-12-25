<script setup>
// The progress of opening a project file of a dataset, with Cancel.
import ModalShell from '../modals/ui/ModalShell.vue'
import { cancelOpen, openState } from '../../composables/dronedb/useOpenDatasetProject.js'
import { t } from '../../composables/useI18n.js'
</script>

<template>
  <ModalShell :title="t('dronedbSave.open.title')" :dismissible="false">
    <p class="name">{{ openState.name }}</p>
    <p role="status">
      {{ t(openState.waiting ? 'dronedbSave.open.waiting' : `dronedbSave.open.phase.${openState.phase}`) }}
    </p>
    <progress
      class="bar"
      :max="openState.total || null"
      :value="openState.total ? openState.done : null"
      :aria-label="t('dronedbSave.open.title')"
    />
    <template #footer>
      <button class="btn" @click="cancelOpen">{{ t('common.cancel') }}</button>
    </template>
  </ModalShell>
</template>

<style scoped>
.name {
  overflow-wrap: anywhere;
}
.bar {
  width: 100%;
}
</style>
