<script setup>
// The files on their way to or from a dataset: each with its progress or the reason it
// failed, and what can be done about them.
import { computed } from 'vue'
import WarnBox from '../modals/ui/WarnBox.vue'
import { fmtBytes, t } from '../../composables/useI18n.js'

const props = defineProps({
  // [{ id, label, bytes, sent, state: 'waiting'|'sending'|'paused'|'done'|'failed', reason }]
  rows: { type: Array, required: true },
  sessionEnded: { type: Boolean, default: false },
  running: { type: Boolean, default: false },
})
const emit = defineEmits(['cancel', 'retry-failed', 'continue'])

const failed = computed(() => props.rows.some((row) => row.state === 'failed'))
const inFlight = (row) => row.state === 'sending' || row.state === 'paused'
</script>

<template>
  <div class="transfers">
    <ul>
      <li v-for="row in rows" :key="row.id" :data-state="row.state">
        <div class="line">
          <span class="label">{{ row.label }}</span>
          <span v-if="row.bytes" class="dim">{{ fmtBytes(row.bytes) }}</span>
          <span class="state">{{ t(`dronedbPublish.state.${row.state}`) }}</span>
        </div>
        <progress v-if="inFlight(row)" :max="row.bytes || 1" :value="row.sent" :aria-label="row.label" />
        <p v-if="row.reason" class="reason">{{ row.reason }}</p>
      </li>
    </ul>
    <WarnBox v-if="sessionEnded">
      <div role="alert">
        {{ t('dronedbPublish.session.ended') }}
        <a href="/login" target="_blank" rel="noopener">{{ t('dronedbPublish.session.signIn') }}</a>
      </div>
      <button type="button" class="btn" @click="emit('continue')">{{ t('dronedbPublish.session.continue') }}</button>
    </WarnBox>
    <div v-if="running || failed" class="actions">
      <button v-if="running" type="button" class="btn" @click="emit('cancel')">
        {{ t('dronedbPublish.cancel') }}
      </button>
      <button v-else type="button" class="btn btn-primary" @click="emit('retry-failed')">
        {{ t('dronedbPublish.retry') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.transfers {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
ul {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 40vh;
  overflow-y: auto;
}
li {
  padding: 5px 0;
  border-bottom: 1px solid var(--panel-border);
  font-size: 12px;
}
.line {
  display: flex;
  gap: 10px;
}
.label {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dim {
  color: var(--text-dim);
}
progress {
  width: 100%;
}
.reason {
  margin: 2px 0 0;
  color: var(--text-dim);
  overflow-wrap: anywhere;
}
li[data-state='failed'] .state {
  font-weight: 600;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
a {
  color: var(--accent);
}
</style>
