<script setup>
// What stands in place of the application when the page cannot start: an old or foreign
// launch, nobody signed in, no storage. After a sign-out it covers a project that stays
// open: nothing below it can be seen, focused or reached by a key or a dropped file.
import { computed, onBeforeUnmount, onMounted } from 'vue'
import ModalShell from '../modals/ui/ModalShell.vue'
import { t } from '../../composables/useI18n.js'

const props = defineProps({
  // missing | expired | invalid | version | otherUser | signedOut | storage | createFailed
  // | projectFailed | elsewhere
  kind: { type: String, required: true },
  detail: { type: String, default: '' },
})
const emit = defineEmits(['retry'])

const retryable = computed(() => ['createFailed', 'projectFailed', 'elsewhere'].includes(props.kind))
// This page without its launch: the user's own projects.
const plain = globalThis.location?.pathname ?? '/'

// The application listens on the window, whatever has the focus. Keys pressed in this
// screen are stopped on it, after the focus rule of dialogs has seen them.
const EVENTS = ['keydown', 'dragenter', 'dragover', 'drop']
function hold(e) {
  if (props.kind !== 'signedOut') return
  const isKey = e.type === 'keydown'
  if (isKey && e.target?.closest?.('.hub-screen')) return
  e.stopPropagation()
  // A dropped file would else be opened by the browser in place of this page.
  if (!isKey) e.preventDefault()
}
onMounted(() => EVENTS.forEach((name) => window.addEventListener(name, hold, true)))
onBeforeUnmount(() => EVENTS.forEach((name) => window.removeEventListener(name, hold, true)))
</script>

<template>
  <ModalShell
    class="hub-screen"
    :class="{ covering: kind === 'signedOut' }"
    :title="t(`dronedb.screen.${kind}.title`)"
    :dismissible="false"
    width="420px"
    @keydown.stop
  >
    <p class="hub-screen-text">{{ t(`dronedb.screen.${kind}.message`) }}</p>
    <p v-if="detail" class="hub-screen-text">{{ detail }}</p>
    <template #footer>
      <template v-if="kind === 'signedOut' || kind === 'otherUser'">
        <a class="btn btn-primary" href="/login" target="_blank" rel="noopener">{{ t('dronedb.signIn') }}</a>
      </template>
      <template v-else-if="kind !== 'storage'">
        <a class="btn" :href="plain">{{ t('dronedb.screen.withoutIt') }}</a>
        <a class="btn" :class="{ 'btn-primary': !retryable }" href="/">{{ t('dronedb.screen.hub') }}</a>
        <button v-if="retryable" class="btn btn-primary" autofocus @click="emit('retry')">
          {{ t('dronedb.screen.retry') }}
        </button>
      </template>
    </template>
  </ModalShell>
</template>

<!-- Hidden rather than only below: a dialog, a menu or a notice of the application may lie
     higher, and what is hidden takes no focus. It keeps its size, so a run that draws
     goes on. -->
<style>
body:has(> .hub-screen.covering) > :not(.hub-screen) {
  visibility: hidden !important;
}
</style>
<style scoped>
/* Above the project list (z 300), below a question asked from here (z 350). */
.overlay.hub-screen {
  z-index: 340;
  background: var(--bg);
}
.hub-screen-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text);
}
a.btn {
  text-decoration: none;
}
</style>
