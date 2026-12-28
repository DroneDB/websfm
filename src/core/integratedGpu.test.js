import { describe, expect, it } from 'vitest'
import { isDedicatedGpu, isIntegratedGpu } from './integratedGpu.js'

const angle = (name) => `ANGLE (Vendor, ${name} (0x00001681) Direct3D11 vs_5_0 ps_5_0, D3D11)`

describe('isIntegratedGpu', () => {
  it.each([
    ['intel', 'gen-9', null],
    ['intel', 'xe-lpg', 'Intel(R) Arc(TM) Graphics'],
    ['intel', 'gen-12lp', 'Intel(R) UHD Graphics 770'],
    ['intel', 'gen-12lp', 'Intel(R) Iris(R) Xe Graphics'],
    ['amd', 'rdna-2', 'AMD Radeon(TM) Graphics'],
    ['amd', 'rdna-3', 'AMD Radeon 780M Graphics'],
    ['amd', 'gcn-5', 'AMD Radeon(TM) Vega 8 Graphics'],
    ['amd', 'rdna-3', 'AMD Radeon(TM) 8060S Graphics'],
    ['amd', 'gcn-3', 'AMD Radeon(TM) R5 Graphics'],
    ['apple', 'metal-3', null],
  ])('%s %s "%s" is integrated', (vendor, architecture, name) => {
    expect(isIntegratedGpu({ info: { vendor, architecture }, renderer: name && angle(name) })).toBe(true)
  })

  it.each([
    ['nvidia', 'ampere', 'NVIDIA GeForce RTX 3070 Ti Laptop GPU'],
    ['intel', 'gen-12hp', 'Intel(R) Arc(TM) A770 Graphics'],
    ['intel', 'xe-2hpg', 'Intel(R) Arc(TM) B580 Graphics'],
    ['intel', 'gen-12lp', 'Intel(R) Iris(R) Xe MAX Graphics'],
    ['intel', 'gen-12lp', null],
    ['amd', 'rdna-2', 'AMD Radeon RX 6600'],
    ['amd', 'rdna-2', 'AMD Radeon RX 6800M'],
    ['amd', 'rdna-3', 'AMD Radeon PRO W7600'],
    ['amd', 'gcn-5', 'Radeon RX Vega'],
    ['amd', 'gcn-4', 'AMD Radeon (TM) 530'],
    // The name is hidden, or WebGL names another GPU than the one that computes.
    ['amd', 'rdna-2', null],
    ['amd', 'rdna-2', 'NVIDIA GeForce RTX 3070 Ti'],
    ['', '', 'AMD Radeon(TM) Graphics'],
  ])('%s %s "%s" is not taken for one', (vendor, architecture, name) => {
    expect(isIntegratedGpu({ info: { vendor, architecture }, renderer: name && angle(name) })).toBe(false)
  })
})

describe('isDedicatedGpu', () => {
  it.each([
    ['nvidia', 'ampere', 'NVIDIA GeForce RTX 3070 Ti Laptop GPU', true],
    ['nvidia', 'lovelace', null, true],
    ['nvidia', 'ampere', 'NVIDIA Tegra Orin (nvgpu)/integrated', false],
    ['intel', 'xe-2hpg', null, true],
    ['intel', 'gen-12lp', 'Intel(R) Iris(R) Xe MAX Graphics', true],
    ['intel', 'gen-12lp', 'Intel(R) UHD Graphics 770', false],
    ['amd', 'rdna-2', 'AMD Radeon RX 6600', true],
    ['amd', 'rdna-3', 'AMD Radeon PRO W7600', true],
    ['amd', 'gcn-5', 'AMD Radeon(TM) RX Vega 11 Graphics', false],
    // Whose memory it is, nothing says.
    ['amd', 'rdna-3', 'AMD Radeon 890M', false],
    ['amd', 'rdna-2', null, false],
    ['apple', 'metal-3', 'Apple M2', false],
    ['qualcomm', 'adreno-7xx', 'Adreno (TM) 740', false],
  ])('%s %s "%s": %s', (vendor, architecture, renderer, dedicated) => {
    expect(isDedicatedGpu({ info: { vendor, architecture }, renderer })).toBe(dedicated)
  })
})
