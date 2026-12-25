<script setup>
// What "Save to DroneDB" and "Open project" put in the window (Hub build), registered
// once by ProjectModals. It also starts the download of referenced photos whenever a
// project has been restored.
import { watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useAppContext } from '../../appContext.js'
import { openState, useDatasetOriginals } from '../../composables/dronedb/useOpenDatasetProject.js'
import { useModalsStore } from '../../stores/useModalsStore.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import SaveToDatasetModal from './SaveToDatasetModal.vue'
import OpeningProjectModal from './OpeningProjectModal.vue'
import OriginalsCard from './OriginalsCard.vue'
import ProjectStateBadge from './ProjectStateBadge.vue'

const { saveToDatasetOpen } = storeToRefs(useModalsStore())
const { currentProjectId } = storeToRefs(useProjectsStore())
const { projectLoading } = useAppContext()
const originals = useDatasetOriginals()

const fetchPhotos = () => currentProjectId.value && originals.run(currentProjectId.value)
// Its photos are known once the project has been restored; the first look is for a project
// that was restored before this component was there.
watch(projectLoading, (loading) => !loading && fetchPhotos())
if (!projectLoading.value) fetchPhotos()
watch(currentProjectId, (id, left) => left && left !== id && originals.leave(left))
</script>

<template>
  <!-- After the header is in the page: it is a sibling rendered in the same pass. -->
  <Teleport defer to=".ribbon-end">
    <ProjectStateBadge />
  </Teleport>
  <Teleport to="body">
    <SaveToDatasetModal v-if="saveToDatasetOpen && currentProjectId" @close="saveToDatasetOpen = false" />
  </Teleport>
  <Teleport to="body">
    <OpeningProjectModal v-if="openState.phase" />
  </Teleport>
  <Teleport to="body">
    <OriginalsCard />
  </Teleport>
</template>
