import { useState } from 'react';

export interface ShopHeroBlockProps {
  title: string;
  subtitle?: string;
  ctaLabel?: string;
  ctaHref?: string;
}

export function ShopHeroBlock({ title, subtitle, ctaLabel = 'Shop now', ctaHref = '/shop' }: ShopHeroBlockProps) {
  const [hovered, setHovered] = useState(false);
  return (
    <section className="shop-hero bg-brand px-6 py-16 text-center text-white">
      <h1 className="text-4xl font-bold">{title}</h1>
      {subtitle ? <p className="mt-4 text-lg opacity-90">{subtitle}</p> : null}
      <a
        href={ctaHref}
        className={hovered ? 'mt-8 inline-block rounded bg-white px-6 py-3 text-brand underline' : 'mt-8 inline-block rounded bg-white px-6 py-3 text-brand'}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        {ctaLabel}
      </a>
    </section>
  );
}

export const shopHeroBlockConfig = {
  label: 'Shop hero',
  fields: {
    title: { type: 'text' },
    subtitle: { type: 'textarea' },
    ctaLabel: { type: 'text' },
    ctaHref: { type: 'text' },
  },
  defaultProps: { title: 'New season', subtitle: 'Fresh picks for every day', ctaLabel: 'Shop now', ctaHref: '/shop' },
  render: ShopHeroBlock,
};
