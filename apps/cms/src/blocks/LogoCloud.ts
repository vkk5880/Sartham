import type { Block } from 'payload'

export const LogoCloudBlock: Block = {
  slug: 'logo-cloud',
  interfaceName: 'LogoCloudBlock',
  labels: { singular: 'Logo Cloud', plural: 'Logo Clouds' },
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
      name: 'logos',
      type: 'array',
      fields: [
        { name: 'name', type: 'text', required: true },
        { name: 'imageUrl', type: 'text', required: true },
        { name: 'href', type: 'text' },
      ],
    },
  ],
}
