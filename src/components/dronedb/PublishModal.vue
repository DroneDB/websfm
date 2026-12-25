<script setup>
// "Publish to DroneDB" (composables/dronedb/usePublish.js): what to send and where, the
// question about files that are there already, and the upload.
import { computed, onBeforeUnmount, onMounted, reactive, watch } from 'vue'
import ModalShell from '../modals/ui/ModalShell.vue'
import SegmentedControl from '../modals/ui/SegmentedControl.vue'
import WarnBox from '../modals/ui/WarnBox.vue'
import TransferList from './TransferList.vue'
import { usePublish } from '../../composables/dronedb/usePublish.js'
import { fmtBytes, t, tx } from '../../composables/useI18n.js'
import { msg } from '../../core/i18n/msg.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'

const emit = defineEmits(['close'])

const state = reactive(usePublish())
onMounted(state.load)
onBeforeUnmount(state.dispose)
// The dialog is about one project.
const projects = useProjectsStore()
watch(
  () => projects.currentProjectId,
  () => emit('close'),
)

const choices = reactive({})
watch(
  () => state.conflicts,
  () => Object.keys(choices).forEach((key) => delete choices[key]),
)
const answered = computed(() => state.conflicts.every((c) => choices[c.key]))
const optionsOf = (conflict) => [
  {
    id: 'replace',
    label: msg('dronedbPublish.conflict.replace'),
    disabled: !conflict.canReplace,
    reason: msg('dronedbPublish.conflict.keepsSidecar'),
  },
  { id: 'new', label: msg('dronedbPublish.conflict.newName') },
]
const chooseAll = (choice) => {
  for (const c of state.conflicts) choices[c.key] = choice === 'replace' && !c.canReplace ? undefined : choice
}

const gcpProblem = computed(() => {
  const error = state.gcp?.error
  if (!error) return ''
  if (error.code !== 'sameOriginalName') return t('dronedbPublish.gcp.failed', { message: error.message })
  const names = error.photos.map(
    (d) => `${d.originalName} (${d.photos.map((p) => p.datasetPath ?? p.name).join(', ')})`,
  )
  return t('dronedbPublish.gcp.sameName', { names: names.join('; ') })
})

const whyUnavailable = (item) => (item.available ? '' : t(`dronedbPublish.unavailable.${item.reason}`))
const blocked = computed(() => {
  if (!state.folderValid) return t('dronedbPublish.folder.invalid')
  return state.canPublish ? null : t('dronedbPublish.nothingSelected')
})
</script>

<template>
  <ModalShell
    class="publish-dronedb"
    :title="t('dronedbPublish.title')"
    width="640px"
    :dismissible="!state.running"
    @close="emit('close')"
  >
    <p v-if="state.phase === 'loading'" class="line">{{ t('dronedbPublish.loading') }}</p>

    <template v-else-if="state.phase === 'setup'">
      <WarnBox v-if="!state.link">{{ t('dronedbPublish.noDataset') }}</WarnBox>
      <WarnBox v-else-if="state.loadError">{{ state.loadError }}</WarnBox>
      <template v-else>
        <p v-if="!state.items.length && !state.gcp" class="line">{{ t('dronedbPublish.nothing') }}</p>
        <table v-if="state.items.length" class="products">
          <thead>
            <tr>
              <th>{{ t('dronedbPublish.column.product') }}</th>
              <th>{{ t('dronedbPublish.column.format') }}</th>
              <th>{{ t('dronedbPublish.column.size') }}</th>
              <th>{{ t('dronedbPublish.column.state') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in state.items" :key="item.kind" :data-kind="item.kind">
              <td>
                <label>
                  <input
                    v-model="state.selected[item.kind]"
                    type="checkbox"
                    :disabled="!item.available"
                    :title="whyUnavailable(item)"
                  />
                  <span>{{ t(`dronedbPublish.kind.${item.kind}`) }}</span>
                  <span class="dim name">{{ item.name }}</span>
                </label>
              </td>
              <td>{{ item.format }}</td>
              <td>{{ t('dronedbPublish.about', { size: fmtBytes(item.estimatedBytes) }) }}</td>
              <td>
                <span v-if="!item.available">{{ whyUnavailable(item) }}</span>
                <span
                  v-else-if="item.outdated"
                  class="outdated"
                  :title="t('sidebar.clouds.outdatedTitle', { reason: tx(item.outdatedReason) })"
                  >{{ t('sidebar.clouds.outdated') }}</span
                >
                <span v-else>{{ t('dronedbPublish.ready') }}</span>
              </td>
            </tr>
          </tbody>
        </table>

        <div v-if="state.gcp" class="gcp">
          <label>
            <input v-model="state.withGcp" type="checkbox" :disabled="!!state.gcp.error" :title="gcpProblem" />
            <span>{{ t('dronedbPublish.gcp.write') }}</span>
          </label>
          <WarnBox v-if="state.gcp.error">{{ gcpProblem }}</WarnBox>
          <p v-else class="dim line">
            {{ t('dronedbPublish.gcp.content', { points: state.gcp.points, marks: state.gcp.marks }) }}
            <template v-if="state.gcp.unassigned">
              {{ t('dronedbPublish.gcp.unassigned', { n: state.gcp.unassigned }) }}
            </template>
          </p>
        </div>

        <div class="field">
          <label class="field-label" for="publish-folder">{{ t('dronedbPublish.folder.label') }}</label>
          <input
            id="publish-folder"
            v-model="state.folderText"
            type="text"
            class="field-input wide"
            spellcheck="false"
            :aria-invalid="!state.folderValid"
          />
          <span v-if="!state.folderValid" class="field-hint">{{ t('dronedbPublish.folder.invalid') }}</span>
        </div>
      </template>
    </template>

    <template v-else-if="state.phase === 'conflict'">
      <p class="line">{{ t('dronedbPublish.conflict.intro') }}</p>
      <div v-for="conflict in state.conflicts" :key="conflict.key" class="conflict" :data-unit="conflict.key">
        <strong>{{ conflict.name }}</strong>
        <ul>
          <li v-for="path in conflict.existing" :key="path">{{ path }}</li>
        </ul>
        <SegmentedControl v-model="choices[conflict.key]" :options="optionsOf(conflict)" />
        <p v-if="!conflict.canReplace" class="dim line">{{ t('dronedbPublish.conflict.keepsSidecar') }}</p>
        <template v-if="choices[conflict.key] === 'new'">
          <p class="dim line">{{ t('dronedbPublish.conflict.writes') }}</p>
          <ul>
            <li v-for="path in conflict.renamed" :key="path">{{ path }}</li>
          </ul>
          <p v-if="conflict.mesh" class="dim line">{{ t('dronedbPublish.conflict.meshFolder') }}</p>
        </template>
      </div>
      <div v-if="state.conflicts.length > 1" class="all">
        <button type="button" class="btn" @click="chooseAll('replace')">
          {{ t('dronedbPublish.conflict.replaceAll') }}
        </button>
        <button type="button" class="btn" @click="chooseAll('new')">{{ t('dronedbPublish.conflict.newAll') }}</button>
      </div>
    </template>

    <!-- Looking, uploading and done: the list is there throughout, for Cancel and for
         Continue after a new sign-in. -->
    <template v-else>
      <p v-if="state.phase === 'checking'" class="line" role="status">{{ t('dronedbPublish.checking') }}</p>
      <p v-if="state.making" class="line" role="status">
        {{ t('dronedbPublish.making', { name: state.making }) }}
      </p>
      <p v-if="state.phase === 'done' && state.published" class="line" role="status">
        {{ t('dronedbPublish.success') }}
      </p>
      <TransferList
        :rows="state.rows"
        :session-ended="state.running && state.sessionEnded"
        :running="state.running"
        @cancel="state.cancel"
        @retry-failed="state.retryFailed"
        @continue="state.continueSession"
      />
      <p v-if="state.folderLink" class="line">
        <a :href="state.folderLink" target="_blank" rel="noopener">{{ t('dronedbPublish.openFolder') }}</a>
      </p>
    </template>

    <template #footer>
      <template v-if="state.phase === 'conflict'">
        <button type="button" class="btn" @click="state.cancel">{{ t('dronedbPublish.cancel') }}</button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="!answered"
          :title="answered ? null : t('dronedbPublish.conflict.choose')"
          @click="state.answer({ ...choices })"
        >
          {{ t('dronedbPublish.conflict.go') }}
        </button>
      </template>
      <template v-else-if="!state.running">
        <button type="button" class="btn" @click="emit('close')">{{ t('common.close') }}</button>
        <button
          v-if="state.phase === 'setup'"
          type="button"
          class="btn btn-primary"
          :disabled="!state.canPublish"
          :title="blocked"
          @click="state.publish"
        >
          {{ t('dronedbPublish.publish') }}
        </button>
      </template>
    </template>
  </ModalShell>
</template>

<style scoped>
.line {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
}
.dim {
  color: var(--text-dim);
}
.products {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.products th,
.products td {
  text-align: left;
  vertical-align: top;
  padding: 4px 8px 4px 0;
  border-bottom: 1px solid var(--panel-border);
}
label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.name {
  overflow-wrap: anywhere;
  font-size: 12px;
}
.outdated {
  font-weight: 600;
}
.conflict {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
}
ul {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.all {
  display: flex;
  gap: 8px;
}
a {
  color: var(--accent);
}
</style>
