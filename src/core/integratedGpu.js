// Whether the GPU the browser draws with is an integrated one, from what WebGPU says of
// the adapter (`info.vendor`, `info.architecture`) and the name WebGL gives the GPU. Only
// what is certain counts: saying it of a dedicated card would be worse than saying
// nothing. Pure.
//
// Covered: Intel (HD, UHD and Iris graphics, and the Core Ultra processors' graphics) and
// AMD processors' Radeon graphics under the names Windows gives them. Not covered: an
// integrated GPU whose name the browser hides or that has another name, and Qualcomm
// (a computer with one has no other GPU to select). NVIDIA makes none for Windows.

// Architectures Intel only built into processors. 'gen-12lp' is also a card (Iris Xe
// MAX), and 'gen-12hp' and 'xe-2hpg' are the Arc cards.
const INTEL_INTEGRATED = new Set(['gen-7', 'gen-8', 'gen-9', 'gen-11', 'xe-lpg', 'xe-2lpg', 'xe-3lpg'])
const INTEL_GEN12_NAME = /Intel(?:\(R\))? (?:UHD Graphics|Iris(?:\(R\))? Xe Graphics)/

// AMD's architectures are the same in processors and in cards, so the name decides:
// "Radeon(TM) Graphics", "780M Graphics", "8060S Graphics", "Vega 8 Graphics" and
// "R5 Graphics" are processors'; cards are "RX 6600", "RX 6800M", "Pro W6600".
const AMD_INTEGRATED_NAMES = [
  /Radeon(?:\(TM\))? Graphics\b/,
  /Radeon(?:\(TM\))? \d{3}M Graphics\b/,
  /Radeon(?:\(TM\))? 80[56]0S Graphics\b/,
  /Radeon(?:\(TM\))? (?:RX )?Vega (?:[2-9]|1[01]) (?:Mobile )?Graphics\b/,
  /Radeon(?:\(TM\))? R[2-7] Graphics\b/,
]

/** `info`: the adapter's { vendor, architecture }; `renderer`: WebGL's name, or null. */
export function isIntegratedGpu({ info, renderer }) {
  const { vendor, architecture } = info ?? {}
  if (vendor === 'intel')
    return INTEL_INTEGRATED.has(architecture) || (architecture === 'gen-12lp' && INTEL_GEN12_NAME.test(renderer ?? ''))
  if (vendor === 'amd') return AMD_INTEGRATED_NAMES.some((name) => name.test(renderer ?? ''))
  return false
}
