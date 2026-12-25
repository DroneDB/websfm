<script setup>
// How the open project stands against its file in the dataset, in the header. A project
// that belongs to no dataset has no state.
import { computed } from 'vue'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import { t } from '../../composables/useI18n.js'

const projects = useProjectsStore()
const state = computed(() => (projects.currentProject?.dataset ? projects.stateOf(projects.currentProjectId) : null))
</script>

<template>
  <span v-if="state" class="project-state" :class="state" :title="t(`dronedbSave.state.${state}.title`)">
    {{ t(`dronedbSave.state.${state}.label`) }}
  </span>
</template>

<style scoped>
.project-state {
  padding: 1px 8px;
  border: 1px solid var(--panel-border);
  border-radius: 9px;
  color: var(--text-dim);
  font-size: 11px;
  white-space: nowrap;
}
.project-state.conflict {
  border-color: #f2c94c;
  background: #f2c94c;
  color: #1a1a1a;
}
</style>
