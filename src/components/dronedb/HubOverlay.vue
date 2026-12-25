<script setup>
// Everything the Hub build shows over the application (composables/dronedb/useHubStart.js).
import HubBanners from './HubBanners.vue'
import HubStartScreen from './HubStartScreen.vue'
import PhotoDownloadPanel from './PhotoDownloadPanel.vue'

defineProps({
  hub: { type: Object, required: true },
})
</script>

<template>
  <Teleport to="body">
    <HubStartScreen v-if="hub.screen" :kind="hub.screen.kind" :detail="hub.screen.detail" @retry="hub.retryLaunch" />
    <PhotoDownloadPanel
      v-if="['downloading', 'adding', 'failed'].includes(hub.importing.phase)"
      :state="hub.importing"
      :throttled="hub.throttled"
      @retry="hub.retryPhotos"
      @skip="hub.skipPhotos"
      @pause="hub.pausePhotos"
    />
  </Teleport>
  <HubBanners :hub="hub" />
</template>
