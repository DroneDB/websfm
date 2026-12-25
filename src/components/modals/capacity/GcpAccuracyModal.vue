<script setup>
import { computed, ref } from 'vue'
import ModalShell from '../ui/ModalShell.vue'
import WarnBox from '../ui/WarnBox.vue'
import SettingsField from '../ui/SettingsField.vue'
import { GCP_ACCURACY_PRESETS } from '../../../core/gcpAccuracy.js'
import { t } from '../../../composables/useI18n.js'

// Asked before the first adjustment that uses GCPs without accuracy
// (composables/usePipelineHost.js confirmGcpAccuracy). `answer`: { preset } to set it,
// {} to go on without, null to give the adjustment up.
const props = defineProps({
  // [{ id, name }]
  points: { type: Array, required: true },
})
const emit = defineEmits(['answer'])

// Names listed before the rest is only counted by the sentence above them.
const NAMES_SHOWN = 8
const PRESET_IDS = Object.keys(GCP_ACCURACY_PRESETS).filter((id) => id !== 'unknown' && id !== 'custom')
const preset = ref('')
const names = computed(() => {
  const list = props.points.slice(0, NAMES_SHOWN).map((p) => p.name)
  return list.join(', ') + (props.points.length > NAMES_SHOWN ? ', …' : '')
})
</script>

<template>
  <ModalShell :title="t('capacity.gcp.title')" width="420px" @close="emit('answer', null)">
    <WarnBox>{{ t('capacity.gcp.lede', { n: props.points.length }) }}</WarnBox>
    <p class="points">{{ t('capacity.gcp.points', { names }) }}</p>
    <SettingsField label-for="gcp-ask-accuracy">
      <template #label>{{ t('capacity.gcp.accuracy') }}</template>
      <select id="gcp-ask-accuracy" v-model="preset" class="field-input field-select">
        <option value="" disabled :title="t('capacity.gcp.chooseFirst')">{{ t('capacity.gcp.choose') }}</option>
        <option v-for="id in PRESET_IDS" :key="id" :value="id">{{ t(`gcps.accuracy.${id}`) }}</option>
      </select>
    </SettingsField>

    <template #footer>
      <button class="btn" @click="emit('answer', null)">{{ t('common.cancel') }}</button>
      <button class="btn" @click="emit('answer', {})">{{ t('capacity.gcp.skip') }}</button>
      <button
        class="btn btn-primary"
        :disabled="!preset"
        :title="preset ? null : t('capacity.gcp.chooseFirst')"
        @click="emit('answer', { preset })"
      >
        {{ t('capacity.gcp.apply') }}
      </button>
    </template>
  </ModalShell>
</template>

<style scoped>
.points {
  margin: 0;
  font-size: 12px;
  color: var(--text-dim);
}
</style>
