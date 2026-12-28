<script setup>
import { computed, ref, watch } from 'vue'
import FloatingToolbox from './FloatingToolbox.vue'
import { useI18n } from '../../composables/useI18n.js'
import { normalizeRegion } from '../../core/products/region.js'

// The Region tool's toolbox (Tools ▸ Model ▾ ▸ Region): edits the DRAFT box or polygon
// the 3D view draws, until Apply stores it as the reconstruction region
// (core/products/region.js). Coordinates are the sparse model's own (model units).
// The region shapes the next depth-map / fusion / mesh / DEM run — nothing already
// computed is cut.
const props = defineProps({
  // { min:[x,y,z], max:[x,y,z], polygon? } — v-model.
  modelValue: { type: Object, required: true },
  // The shapes a polygon can be made of: [{ id, name }].
  shapes: { type: Array, default: () => [] },
  // 'none' | 'active' | 'stale' — what is saved now.
  savedState: { type: String, default: 'none' },
  canFitDense: { type: Boolean, default: false },
})
const emit = defineEmits(['update:modelValue', 'fit', 'shape', 'apply', 'clear', 'close'])
const { t } = useI18n()

const AXES = ['X', 'Y', 'Z']
function set(which, axis, value) {
  const v = Number(value)
  if (!Number.isFinite(v)) return
  const next = { min: [...props.modelValue.min], max: [...props.modelValue.max] }
  next[which][axis] = v
  emit('update:modelValue', next)
}
// The heights as typed where the two make no region (one is empty, or the lower is not
// below the upper): their fields keep them and say so, and Apply waits.
const refused = ref([null, null])
watch(
  () => props.modelValue,
  () => (refused.value = [null, null]),
)
// A polygon's lower (0) or upper (1) height along its up.
function setHeight(end, value) {
  const { polygon } = props.modelValue
  const typed = refused.value.map((was, k) => (k === end ? value : was))
  // What both fields show.
  const heights = polygon.heights.map((h, k) =>
    typed[k] === null ? h : typed[k].trim() === '' ? NaN : Number(typed[k]),
  )
  const next = normalizeRegion({ polygon: { ...polygon, heights } })
  if (next) emit('update:modelValue', next)
  else refused.value = typed
}
const badHeights = computed(() => !!props.modelValue.polygon && refused.value.some((typed) => typed !== null))
function chooseShape(event) {
  if (event.target.value) emit('shape', event.target.value)
  event.target.value = ''
}
const valid = computed(() => [0, 1, 2].every((a) => props.modelValue.max[a] > props.modelValue.min[a]))
const fmt = (v) => Number(v.toPrecision(6))
</script>

<template>
  <FloatingToolbox
    id="region"
    :title="t('toolbox.region.title')"
    :width="300"
    :close-title="t('toolbox.region.close')"
    close-key="app.escape"
    @close="emit('close')"
  >
    <div class="tb-hint">
      {{ t(modelValue.polygon ? 'toolbox.region.polygonHint' : 'toolbox.region.hint') }}
      <template v-if="savedState === 'stale'"> {{ t('toolbox.region.stale') }}</template>
    </div>
    <div v-if="modelValue.polygon" class="grid">
      <span></span><span class="head">{{ t('toolbox.region.min') }}</span
      ><span class="head">{{ t('toolbox.region.max') }}</span>
      <span class="axis">{{ t('toolbox.region.height') }}</span>
      <input
        v-for="end in [0, 1]"
        :key="end"
        class="tb-input"
        type="number"
        step="any"
        :value="refused[end] ?? fmt(modelValue.polygon.heights[end])"
        :aria-invalid="refused[end] !== null"
        :aria-label="t(end ? 'toolbox.region.heightMax' : 'toolbox.region.heightMin')"
        @change="setHeight(end, $event.target.value)"
      />
      <span></span>
      <span class="corners">{{ t('toolbox.region.corners', { n: modelValue.polygon.ring.length }) }}</span>
    </div>
    <div v-else class="grid">
      <span></span><span class="head">{{ t('toolbox.region.min') }}</span
      ><span class="head">{{ t('toolbox.region.max') }}</span>
      <template v-for="(a, i) in AXES" :key="a">
        <span class="axis">{{ a }}</span>
        <input
          class="tb-input"
          type="number"
          step="any"
          :value="fmt(modelValue.min[i])"
          :aria-label="t('toolbox.region.axisMin', { axis: a })"
          @change="set('min', i, $event.target.value)"
        />
        <input
          class="tb-input"
          type="number"
          step="any"
          :value="fmt(modelValue.max[i])"
          :aria-label="t('toolbox.region.axisMax', { axis: a })"
          @change="set('max', i, $event.target.value)"
        />
      </template>
    </div>
    <div class="tb-row">
      <button class="tb-textbtn" :title="t('toolbox.region.fitFlightTitle')" @click="emit('fit', 'flight')">
        {{ t('toolbox.region.fitFlight') }}
      </button>
      <select
        v-if="shapes.length"
        class="tb-input shape"
        :aria-label="t('toolbox.region.fromShape')"
        @change="chooseShape"
      >
        <option value="">{{ t('toolbox.region.fromShape') }}</option>
        <option v-for="s in shapes" :key="s.id" :value="s.id">{{ s.name }}</option>
      </select>
    </div>
    <div class="tb-row">
      <button class="tb-textbtn" :title="t('toolbox.region.fitSparseTitle')" @click="emit('fit', 'sparse')">
        {{ t('toolbox.region.fitSparse') }}
      </button>
      <button
        class="tb-textbtn"
        :disabled="!canFitDense"
        :title="canFitDense ? t('toolbox.region.fitDenseTitle') : t('toolbox.region.noDense')"
        @click="emit('fit', 'dense')"
      >
        {{ t('toolbox.region.fitDense') }}
      </button>
    </div>
    <div class="tb-row">
      <button
        class="tb-textbtn primary"
        :disabled="!valid || badHeights"
        :title="badHeights ? t('toolbox.region.badHeights') : valid ? null : t('toolbox.region.noSize')"
        @click="emit('apply')"
      >
        {{ t('toolbox.region.apply') }}
      </button>
      <button
        class="tb-textbtn danger"
        :disabled="savedState === 'none'"
        :title="savedState === 'none' ? t('toolbox.region.noneSet') : null"
        @click="emit('clear')"
      >
        {{ t('toolbox.region.remove') }}
      </button>
    </div>
  </FloatingToolbox>
</template>

<style scoped src="./toolbox.css"></style>
<style scoped>
.grid {
  display: grid;
  grid-template-columns: minmax(16px, max-content) 1fr 1fr;
  gap: 4px 6px;
  align-items: center;
  margin: 8px 0;
  font-size: 11px;
}
.corners {
  grid-column: 2 / -1;
  color: var(--text-dim);
}
.tb-input[aria-invalid='true'] {
  border-color: var(--tone-bad);
}
.shape {
  flex: 1;
  min-width: 0;
}
.head {
  color: var(--text-dim);
  text-align: center;
}
.axis {
  color: var(--text-dim);
  font-weight: 600;
}
</style>
