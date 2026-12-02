import type { Block } from 'payload'

export const FEATURE_GRID_ICON_OPTIONS = [
  'sparkles',
  'zap',
  'shield',
  'globe',
  'lock',
  'rocket',
  'layers',
  'heart',
  'star',
  'check',
] as const

export const FeatureGridBlock: Block = {
  slug: 'feature-grid',
  interfaceName: 'FeatureGridBlock',
  labels: { singular: 'Feature Grid', plural: 'Feature Grids' },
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
    { name: 'description', type: 'textarea' },
    {
      name: 'columns',
      type: 'select',
      defaultValue: '3',
      options: [
        { label: '2 columns', value: '2' },
        { label: '3 columns', value: '3' },
        { label: '4 columns', value: '4' },
      ],
    },
    {
      name: 'items',
      type: 'array',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'description', type: 'textarea' },
        {
          name: 'icon',
          type: 'select',
          options: FEATURE_GRID_ICON_OPTIONS.map((value) => ({ label: value, value })),
        },
      ],
    },
  ],
}
