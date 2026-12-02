import type { Block } from 'payload';

/** Universal block: two-column feature section with media on the left or right. */
export const FeatureSplitBlock: Block = {
  slug: 'feature-split',
  interfaceName: 'FeatureSplitBlock',
  labels: { singular: 'Feature Split', plural: 'Feature Splits' },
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
    {
      name: 'mediaPosition',
      type: 'select',
      defaultValue: 'right',
      options: [
        { label: 'Left', value: 'left' },
        { label: 'Right', value: 'right' },
      ],
    },
    { name: 'eyebrow', type: 'text' },
    { name: 'heading', type: 'text', required: true },
    { name: 'body', type: 'textarea' },
    {
      name: 'bullets',
      type: 'array',
      fields: [{ name: 'label', type: 'text', required: true }],
    },
    {
      name: 'cta',
      type: 'group',
      fields: [
        { name: 'label', type: 'text' },
        { name: 'href', type: 'text' },
      ],
    },
    { name: 'mediaUrl', type: 'text' },
    { name: 'mediaAlt', type: 'text' },
  ],
};
