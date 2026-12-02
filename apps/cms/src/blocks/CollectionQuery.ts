import type { Block } from 'payload'

export const COLLECTION_QUERY_TARGETS = ['posts', 'pages'] as const

export const CollectionQueryBlock: Block = {
  slug: 'collection-query',
  interfaceName: 'CollectionQueryBlock',
  labels: { singular: 'Collection Query', plural: 'Collection Queries' },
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
      name: 'targetCollection',
      type: 'select',
      defaultValue: 'posts',
      options: COLLECTION_QUERY_TARGETS.map((value) => ({ label: value, value })),
    },
    {
      name: 'layout',
      type: 'select',
      defaultValue: 'grid',
      options: [
        { label: 'Grid', value: 'grid' },
        { label: 'List', value: 'list' },
      ],
    },
    { name: 'limit', type: 'number', defaultValue: 3, min: 1, max: 24 },
    { name: 'basePath', type: 'text' },
  ],
}
