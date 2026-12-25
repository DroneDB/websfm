<script setup>
// Notices of the Hub build that stay until they are dealt with: the session, photos that
// are still to come, the coordinate system chosen for a new project, storage the browser
// may clear. They are rows above the application, which gives them the room, so they
// cover none of its controls.
import { computed, onBeforeUnmount, ref, watchEffect } from 'vue'
import { t } from '../../composables/useI18n.js'

const props = defineProps({
  hub: { type: Object, required: true },
})

// With the start screen up, it says this itself, as it does after a sign-out.
const expired = computed(() => !props.hub.screen && props.hub.sessionState === 'expired')
const paused = computed(() => props.hub.importing.phase === 'paused')
const crsDismissed = ref(null)
const crs = computed(() => (props.hub.chosenCrs === crsDismissed.value ? null : props.hub.chosenCrs))
const durableDismissed = ref(false)
const durable = computed(() => props.hub.durableRefused && !durableDismissed.value)

// First in the page, so that Tab meets the rows in the order they are seen.
const host = document.createElement('div')
host.className = 'hub-banners-host'
document.body.prepend(host)
onBeforeUnmount(() => host.remove())
// Exempt from the inert page behind a dialog: a request that waits for the session is
// continued from here. The other rows wait behind the dialog like the page.
watchEffect(() => host.toggleAttribute('data-modal-exempt', expired.value))
</script>

<template>
  <Teleport :to="host">
    <div v-if="expired" class="hub-banner warn over-dialogs" role="alert">
      <span>{{ t('dronedb.banner.expired') }}</span>
      <a href="/login" target="_blank" rel="noopener">{{ t('dronedb.signIn') }}</a>
      <button type="button" class="btn" @click="hub.continueSession">{{ t('dronedb.banner.continue') }}</button>
    </div>
    <div v-if="paused" class="hub-banner" role="status">
      <span>{{ t('dronedb.banner.paused', { n: hub.importing.total - hub.importing.done }) }}</span>
      <button type="button" class="btn" @click="hub.retryPhotos">{{ t('dronedb.banner.resume') }}</button>
    </div>
    <div v-if="crs" class="hub-banner" role="status">
      <span>{{ t('dronedb.banner.crs', { name: crs.name, source: crs.source }) }}</span>
      <button type="button" class="btn" @click="crsDismissed = hub.chosenCrs">
        {{ t('dronedb.banner.dismiss') }}
      </button>
    </div>
    <div v-if="durable" class="hub-banner warn" role="status">
      <span>{{ t('dronedb.banner.durable') }}</span>
      <button type="button" class="btn" @click="durableDismissed = true">{{ t('dronedb.banner.dismiss') }}</button>
    </div>
  </Teleport>
</template>

<!-- The page is a column while the rows can show: the application takes what they leave. -->
<style>
body:has(> .hub-banners-host) {
  display: flex;
  flex-direction: column;
}
body:has(> .hub-banners-host) > .hub-banners-host {
  flex: none;
}
body:has(> .hub-banners-host) > #app {
  flex: 1;
  min-height: 0;
}
</style>
<style scoped>
.hub-banner {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 3px 12px;
  font-size: 12px;
  color: var(--text);
  background: var(--panel);
  border-bottom: 1px solid var(--panel-border);
}
.hub-banner.warn {
  background: color-mix(in srgb, #d9a441 18%, var(--panel));
  border-bottom-color: #d9a441;
}
/* Above the dialogs, which leave the height of a row free at the top. */
.hub-banner.over-dialogs {
  position: relative;
  z-index: 360;
}
.hub-banner .btn {
  flex: none;
  font-size: 12px;
  padding: 2px 10px;
}
a {
  color: inherit;
  text-decoration: underline;
  white-space: nowrap;
}
</style>
