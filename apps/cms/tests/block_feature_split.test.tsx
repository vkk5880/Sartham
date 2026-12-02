// @vitest-environment jsdom
import * as React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { FeatureSplitBlock } from '@/blocks/FeatureSplit';
import { FeatureSplit } from '@/components/blocks/FeatureSplit';

afterEach(cleanup);

const bullets = [{ label: 'Fast edge cache' }, { label: 'Live values' }];
const variants = ['mist', 'dusk', 'veil'] as const;

describe('FeatureSplitBlock schema', () => {
  it('uses slug feature-split with a required heading', () => {
    expect(FeatureSplitBlock.slug).toBe('feature-split');
    const heading = FeatureSplitBlock.fields.find((f) => 'name' in f && f.name === 'heading');
    expect(heading).toMatchObject({ type: 'text', required: true });
    const position = FeatureSplitBlock.fields.find((f) => 'name' in f && f.name === 'mediaPosition');
    expect(position).toMatchObject({ type: 'select', defaultValue: 'right' });
  });
});

describe('FeatureSplit presenter', () => {
  for (const variant of variants) {
    for (const position of ['left', 'right'] as const) {
      it(`renders ${variant} with media on the ${position}`, () => {
        const { container } = render(
          <FeatureSplit
            variant={variant}
            mediaPosition={position}
            eyebrow="Why"
            heading="Built for speed"
            body="Body copy"
            bullets={bullets}
            cta={{ label: 'Learn more', href: '/learn' }}
            mediaUrl="/media/a.png"
            mediaAlt="Dashboard screenshot"
          />,
        );
        const section = container.querySelector('section[data-slot="block-feature-split"]');
        expect(section?.getAttribute('data-variant')).toBe(variant);
        expect(section?.getAttribute('data-media-position')).toBe(position);
        expect(container.querySelector('h2')?.textContent).toBe('Built for speed');
        expect(container.querySelectorAll('li')).toHaveLength(2);
        expect(container.querySelector('a')?.getAttribute('href')).toBe('/learn');
        expect(container.querySelector('img')?.getAttribute('alt')).toBe('Dashboard screenshot');
        const text = container.querySelector('[class*="md:order-"]');
        expect(text).not.toBeNull();
      });
    }
  }

  it('swaps column order by media position', () => {
    const left = render(<FeatureSplit heading="H" mediaPosition="left" mediaUrl="/a.png" mediaAlt="a" />);
    const leftImgCol = left.container.querySelector('img')?.parentElement;
    expect(leftImgCol?.className).toContain('md:order-first');
    cleanup();
    const right = render(<FeatureSplit heading="H" mediaPosition="right" mediaUrl="/a.png" mediaAlt="a" />);
    expect(right.container.querySelector('img')?.parentElement?.className).toContain('md:order-last');
  });

  it('neutralizes unsafe CTA hrefs and media urls', () => {
    const { container } = render(
      <FeatureSplit
        heading="H"
        cta={{ label: 'Go', href: 'javascript:alert(1)' }}
        mediaUrl="data:text/html,x"
        mediaAlt="x"
      />,
    );
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('defaults to right and omits optional parts', () => {
    const { container } = render(<FeatureSplit heading="Only heading" />);
    const section = container.querySelector('section');
    expect(section?.getAttribute('data-media-position')).toBe('right');
    expect(container.querySelector('ul')).toBeNull();
  });

  it('has no forbidden imports or hardcoded palette classes', () => {
    const src = readFileSync(join(process.cwd(), 'src/components/blocks/FeatureSplit.tsx'), 'utf8');
    expect(src).not.toMatch(/@payloadcms\/|from 'payload'|framer-motion|@radix-ui\//);
    expect(src).not.toMatch(/\b(bg|text|border)-(white|black|slate|gray|zinc|neutral|red|blue|green|indigo|purple)\b/);
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
