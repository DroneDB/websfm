<script setup>
// In Build Depth Maps, where the photos see much more ground than the flight outline
// holds: the offer to make that outline the Region (core/products/flightArea.js). It only
// offers: the dialog runs with or without an answer.
import { computed, ref } from 'vue'
import { useReconstructionStore } from '../../../stores/useReconstructionStore.js'
import { t } from '../../../composables/useI18n.js'

const reconstruction = useReconstructionStore()
const ratio = computed(() => reconstruction.areaSuggestion())
const taken = ref(false)
function take() {
  taken.value = reconstruction.setRegionFromFlight()
}
</script>

<template>
  <div v-if="ratio || taken" class="area-note" role="note">
    <span>{{ taken ? t('depthMaps.area.taken') : t('depthMaps.area.suggestion', { ratio }) }}</span>
    <button v-if="!taken" type="button" class="btn" @click="take">{{ t('depthMaps.area.use') }}</button>
  </div>
</template>

<style scoped>
.area-note {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 12px;
  padding: 8px 10px;
  border: 1px solid var(--panel-border);
  border-radius: 6px;
  font-size: 12px;
  color: var(--text);
  line-height: 1.4;
}
.area-note .btn {
  flex-shrink: 0;
}
</style>
