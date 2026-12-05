// Written by assets/make-assets.mjs. Do not edit: run `npm run make-assets`.

export const FIDELITY_FILES = [
  { fileName: 'assets/fidelity-64k.bin', length: 65536, checksum: 0x69e0ffbb },
  { fileName: 'assets/fidelity-2m.bin', length: 2097152, checksum: 0xbba2c4b6 }
] as const

export const CANARY_MODEL = {
  src: 'assets/canary.gltf',
  clip: 'slide',
  /** How far above the static cube the sliding cube rests, in the model's own units. */
  sliderOffsetY: 3,
  /** How far it swings along z, each way from its rest position. */
  slideReach: 1,
  slidePeriodSeconds: 2
} as const
