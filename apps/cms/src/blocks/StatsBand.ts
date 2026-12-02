import type { Block } from 'payload'

export const StatsBandBlock: Block = {
  slug: 'stats-band',
  interfaceName: 'StatsBandBlock',
  labels: { singular: 'Stats Band', plural: 'Stats Bands' },
  fields: [
    {
      name: 'variant',
      type: 'select',
      defaultValue: 'mist',
      options: [
        { label: 'Mist', value: 'mist' },
        { label: 'Dusk', value: 'dusk' },
        { label: 'Veil', value: 'veil' },
      ],
    },
    { name: 'heading', type: 'text' },
    {
      name: 'stats',
      type: 'array',
      fields: [
        { name: 'value', type: 'text', required: true },
        { name: 'label', type: 'text', required: true },
        { name: 'caption', type: 'text' },
      ],
    },
  ],
}
