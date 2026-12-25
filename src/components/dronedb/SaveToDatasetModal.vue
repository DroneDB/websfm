<script setup>
// Export ▸ Save to DroneDB: where the project file goes and how large it is, then the
// upload. The work and its rules are in composables/dronedb/useSaveToDataset.js.
import { computed, onBeforeUnmount, onMounted } from 'vue'
import ModalShell from '../modals/ui/ModalShell.vue'
import SettingsField from '../modals/ui/SettingsField.vue'
import WarnBox from '../modals/ui/WarnBox.vue'
import TransferList from './TransferList.vue'
import { useDroneDb } from '../../composables/dronedb/useDroneDb.js'
import { useSaveToDataset } from '../../composables/dronedb/useSaveToDataset.js'
import { quotaVerdict, savePath } from '../../core/dronedb/saveTarget.js'
import { fmtBytes, t } from '../../composables/useI18n.js'

const emit = defineEmits(['close'])
const droneDb = useDroneDb()
const save = useSaveToDataset()
const { state } = save

const size = computed(() => state.sizes?.[state.includeDepthmaps ? 'withDepthmaps' : 'withoutDepthmaps'] ?? 0)
const quota = computed(() => quotaVerdict(state.quota, size.value))
const validPath = computed(() => !!savePath(state.folder, state.name))
const sessionEnded = computed(() => droneDb.sessionState.value === 'expired')

async function close() {
  if (await save.close()) emit('close')
}

onMounted(save.open)
// Closed by something else (another project, a command): the upload is given up.
onBeforeUnmount(() => {
  save.cancel()
  save.close()
})
</script>

<template>
  <ModalShell :title="t('dronedbSave.title')" :dismissible="!state.running" @close="close">
    <p v-if="state.phase === 'noDataset'">{{ t('dronedbSave.noDataset') }}</p>
    <p v-else-if="state.phase === 'measuring'" class="dim">{{ t('dronedbSave.measuring') }}</p>

    <template v-else-if="state.phase === 'form'">
      <SettingsField :label="t('dronedbSave.folder')">
        <input
          class="field-input wide"
          :value="state.folder"
          :aria-label="t('dronedbSave.folder')"
          @input="save.setFolder($event.target.value)"
        />
      </SettingsField>
      <SettingsField :label="t('dronedbSave.fileName')">
        <input
          class="field-input wide"
          :value="state.name"
          :aria-label="t('dronedbSave.fileName')"
          @input="save.setName($event.target.value)"
        />
      </SettingsField>
      <WarnBox v-if="state.problem">{{ t(`dronedbSave.problem.${state.problem}`) }}</WarnBox>

      <SettingsField :hint="t('dronedbSave.depthmapsHint')">
        <label class="check-row">
          <input v-model="state.includeDepthmaps" type="checkbox" />
          <span>{{ t('dronedbSave.depthmaps') }}</span>
        </label>
      </SettingsField>
      <p class="line" data-test="sizes">
        {{ t('dronedbSave.sizeWithout', { size: fmtBytes(state.sizes.withoutDepthmaps) }) }}<br />
        {{ t('dronedbSave.sizeWith', { size: fmtBytes(state.sizes.withDepthmaps) }) }}
      </p>
      <WarnBox v-if="quota === 'short'">
        {{ t('dronedbSave.quota.short', { free: fmtBytes(state.quota.free), size: fmtBytes(size) }) }}
      </WarnBox>
      <p v-else-if="quota === 'enough'" class="line dim">
        {{ t('dronedbSave.quota.free', { free: fmtBytes(state.quota.free) }) }}
      </p>
      <p v-else class="line dim">{{ t(`dronedbSave.quota.${quota}`) }}</p>

      <template v-if="state.gcp">
        <WarnBox v-if="state.gcp.refused === 'sameOriginalName'">
          {{ t('dronedbSave.gcp.sameName', { photos: state.gcp.photos.join(', ') }) }}
        </WarnBox>
        <WarnBox v-else-if="state.gcp.refused">{{ t('dronedbSave.gcp.unsupportedCrs') }}</WarnBox>
        <SettingsField v-else :hint="t('dronedbSave.gcp.hint', { file: state.gcpName })">
          <label class="check-row">
            <input v-model="state.writeGcp" type="checkbox" />
            <span>{{ t('dronedbSave.gcp.write', { points: state.gcp.points, marks: state.gcp.marks }) }}</span>
          </label>
        </SettingsField>
      </template>
    </template>

    <template v-else-if="state.phase === 'question'">
      <p>{{ t('dronedbSave.question.exists') }}</p>
      <ul>
        <li v-for="path in state.existing" :key="path" class="path">{{ path }}</li>
      </ul>
    </template>

    <WarnBox v-else-if="state.phase === 'missing'">{{ t('dronedbSave.missing') }}</WarnBox>
    <WarnBox v-else-if="state.phase === 'conflict'">
      <div role="alert">{{ t('dronedbSave.conflict') }}</div>
    </WarnBox>

    <template v-else-if="state.phase === 'unconfirmed'">
      <WarnBox>
        <div role="alert">{{ t('dronedbSave.unconfirmed') }}</div>
      </WarnBox>
      <p class="line">
        <a :href="state.saved.link" target="_blank" rel="noopener">{{ t('dronedbSave.openAgain') }}</a>
      </p>
    </template>

    <template v-else>
      <p v-if="state.phase === 'done'" role="status">{{ t('dronedbSave.done') }}</p>
      <p v-if="state.preparing" class="line dim">{{ t('dronedbSave.preparing', state.preparing) }}</p>
      <WarnBox v-if="state.error">
        <div role="alert">{{ state.error }}</div>
      </WarnBox>
      <TransferList
        v-if="state.rows.length"
        :rows="state.rows"
        :running="state.running"
        :session-ended="sessionEnded"
        @cancel="save.cancel"
        @retry-failed="save.retryFailed"
        @continue="save.continueSession"
      />
      <p v-if="state.saved" class="line">
        <a :href="state.saved.link" target="_blank" rel="noopener">{{ t('dronedbSave.openFolder') }}</a>
      </p>
    </template>

    <template #footer>
      <button
        class="btn"
        :disabled="state.running"
        :title="state.running ? t('dronedbSave.uploading') : null"
        @click="close"
      >
        {{ t('common.close') }}
      </button>
      <button
        v-if="state.phase === 'form'"
        class="btn btn-primary"
        :disabled="!validPath || state.running"
        :title="!validPath ? t('dronedbSave.problem.invalidName') : state.running ? t('dronedbSave.uploading') : null"
        @click="save.save"
      >
        {{ t('dronedbSave.save') }}
      </button>
      <template v-else-if="state.phase === 'question'">
        <button
          class="btn"
          :disabled="state.running"
          :title="state.running ? t('dronedbSave.uploading') : null"
          @click="save.newName"
        >
          {{ t('dronedbSave.question.newName') }}
        </button>
        <button
          class="btn btn-primary"
          :disabled="state.running"
          :title="state.running ? t('dronedbSave.uploading') : null"
          @click="save.replace"
        >
          {{ t('dronedbSave.question.replace') }}
        </button>
      </template>
      <button v-else-if="state.phase === 'missing'" class="btn btn-primary" @click="save.saveMissing">
        {{ t('dronedbSave.saveAgain') }}
      </button>
      <button v-if="state.phase === 'missing'" class="btn" @click="state.phase = 'form'">
        {{ t('dronedbSave.question.newName') }}
      </button>
      <button
        v-else-if="state.phase === 'conflict' || state.phase === 'unconfirmed'"
        class="btn btn-primary"
        @click="save.useNewName"
      >
        {{ t('dronedbSave.question.newName') }}
      </button>
    </template>
  </ModalShell>
</template>

<style scoped>
.line {
  margin: 0 0 8px;
  font-size: 12px;
}
.dim {
  color: var(--text-dim);
}
.path {
  overflow-wrap: anywhere;
}
.check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  cursor: pointer;
}
</style>
