// Written by assets/make-assets.mjs. Do not edit: run `npm run make-assets`.

export const FIDELITY_FILES = [
  { fileName: 'assets/fidelity-64k.bin', length: 65536, checksum: 0x69e0ffbb },
  { fileName: 'assets/fidelity-2m.bin', length: 2097152, checksum: 0xbba2c4b6 }
] as const

export const CANARY_MODEL = {
  src: 'assets/canary.gltf',
  clip: 'slide',
  /** Where the sliding cube rests, in the model's own frame. */
  sliderOffsetX: 3,
  /** How far it travels along +z before coming back. */
  slideDistance: 2,
  slidePeriodSeconds: 2
} as const
