import * as React from 'react';

import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  getBlockSurfaceClasses,
  resolveBlockVariant,
  sanitizeBlockHref,
  sanitizeMediaUrl,
  type BlockVariant,
} from '@/components/blocks/blockShared';

export type FeatureSplitMediaPosition = 'left' | 'right';

export interface FeatureSplitBullet {
  label?: string | null;
  id?: string | null;
}

export interface FeatureSplitCta {
  label?: string | null;
  href?: string | null;
}

export interface FeatureSplitProps {
  variant?: BlockVariant | string | null;
  mediaPosition?: FeatureSplitMediaPosition | string | null;
  eyebrow?: string | null;
  heading: string;
  body?: string | null;
  bullets?: FeatureSplitBullet[] | null;
  cta?: FeatureSplitCta | null;
  mediaUrl?: string | null;
  mediaAlt?: string | null;
  className?: string;
}

function resolveMediaPosition(value?: string | null): FeatureSplitMediaPosition {
  return value === 'left' ? 'left' : 'right';
}

/** Presentational two-column feature section. Semantic tokens only. */
export function FeatureSplit({
  variant,
  mediaPosition,
  eyebrow,
  heading,
  body,
  bullets,
  cta,
  mediaUrl,
  mediaAlt,
  className,
}: FeatureSplitProps): React.ReactElement {
  const resolvedVariant = resolveBlockVariant(variant);
  const position = resolveMediaPosition(mediaPosition);
  const safeMedia = sanitizeMediaUrl(mediaUrl);
  const sanitizedHref = sanitizeBlockHref(cta?.href);
  // A neutralized (unsafe) href drops the CTA instead of rendering a dead `#` link.
  const safeHref =
    sanitizedHref === '#' && !(typeof cta?.href === 'string' && cta.href.trim().startsWith('#')) ? null : sanitizedHref;
  const items = (bullets ?? []).filter((b) => typeof b?.label === 'string' && b.label.trim() !== '');
  const ctaLabel = cta?.label?.trim();

  return (
    <section
      data-slot="block-feature-split"
      data-variant={resolvedVariant}
      data-media-position={position}
      className={cn('px-6 py-16 md:py-24', getBlockSurfaceClasses(resolvedVariant), className)}
    >
      <div className="mx-auto grid max-w-6xl items-center gap-10 md:grid-cols-2">
        <div className={cn('flex flex-col gap-4', position === 'left' ? 'md:order-last' : 'md:order-first')}>
          {eyebrow ? <Badge variant="secondary">{eyebrow}</Badge> : null}
          <h2 className="text-3xl font-semibold tracking-tight text-foreground">{heading}</h2>
          {body ? <p className="text-muted-foreground">{body}</p> : null}
          {items.length > 0 ? (
            <ul className="flex flex-col gap-2 text-foreground">
              {items.map((item, index) => (
                <li key={item.id ?? `${index}-${item.label}`}>{item.label}</li>
              ))}
            </ul>
          ) : null}
          {ctaLabel && safeHref ? (
            <div>
              <a href={safeHref} className={buttonVariants({ variant: 'default' })}>
                {ctaLabel}
              </a>
            </div>
          ) : null}
        </div>
        <div className={cn(position === 'left' ? 'md:order-first' : 'md:order-last')}>
          {safeMedia ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={safeMedia}
              alt={mediaAlt ?? ''}
              className="w-full rounded-lg border border-border object-cover"
              loading="lazy"
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}
