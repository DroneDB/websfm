<script setup>
// Notices of the Hub build that stay until they are dealt with: the session, photos that
// are still to come, storage the browser may clear.
import { computed, ref } from 'vue'
import { t } from '../../composables/useI18n.js'

const props = defineProps({
  hub: { type: Object, required: true },
})

// With the start screen up, it says these itself.
const signedOut = computed(() => !props.hub.screen && ['expired', 'signedOut'].includes(props.hub.sessionState))
const paused = computed(() => props.hub.importing.phase === 'paused')
const durableDismissed = ref(false)
const durable = computed(() => props.hub.durableRefused && !durableDismissed.value)
</script>

<template>
  <!-- Exempt from the inert page behind a dialog: a paused request is resumed from here. -->
  <Teleport to="body">
    <div v-if="signedOut || paused || durable" class="hub-banners" data-modal-exempt>
      <div v-if="signedOut" class="hub-banner warn" role="alert">
        <span>{{ t(`dronedb.banner.${hub.sessionState}`) }}</span>
        <a href="/login" target="_blank" rel="noopener">{{ t('dronedb.signIn') }}</a>
        <button type="button" class="btn" @click="hub.continueSession">{{ t('dronedb.banner.continue') }}</button>
      </div>
      <div v-if="paused" class="hub-banner" role="status">
        <span>{{ t('dronedb.banner.paused', { n: hub.importing.total - hub.importing.done }) }}</span>
        <button type="button" class="btn" @click="hub.retryPhotos">{{ t('dronedb.banner.resume') }}</button>
      </div>
      <div v-if="durable" class="hub-banner warn" role="status">
        <span>{{ t('dronedb.banner.durable') }}</span>
        <button type="button" class="btn" @click="durableDismissed = true">{{ t('dronedb.banner.dismiss') }}</button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.hub-banners {
  position: fixed;
  top: 8px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 360;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: min(640px, calc(100vw - 32px));
}
.hub-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 12px;
  font-size: 12px;
  color: var(--text);
  background: var(--panel);
  border: 1px solid var(--panel-border);
  border-radius: 6px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
}
.hub-banner.warn {
  border-color: var(--warn, #d9a441);
}
a {
  color: var(--accent);
  white-space: nowrap;
}
</style>
