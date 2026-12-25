<script setup>
// What stands in place of the application when the page cannot start: an old or foreign
// launch, nobody signed in, no storage.
import { computed } from 'vue'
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
</script>

<template>
  <ModalShell class="hub-screen" :title="t(`dronedb.screen.${kind}.title`)" :dismissible="false" width="420px">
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
