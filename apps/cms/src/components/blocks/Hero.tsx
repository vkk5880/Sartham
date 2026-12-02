import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  getBlockSurfaceClasses,
  resolveBlockVariant,
  sanitizeBlockHref,
  sanitizeMediaUrl,
  type BlockVariant,
} from './blockShared'

export interface HeroCtaProps {
  label?: string | null
  href?: string | null
}

export interface HeroProps {
  variant?: BlockVariant | string | null
  eyebrow?: string | null
  heading: string
  subheading?: string | null
  primaryCta?: HeroCtaProps | null
  secondaryCta?: HeroCtaProps | null
  mediaUrl?: string | null
  mediaAlt?: string | null
  className?: string
}

function Cta({ cta, variant }: { cta?: HeroCtaProps | null; variant: 'default' | 'outline' }) {
  const href = sanitizeBlockHref(cta?.href)
  if (!cta?.label || href === null) return null
  return (
    <Button variant={variant} size="lg" nativeButton={false} render={<a href={href} />}>
      {cta.label}
    </Button>
  )
}

export function Hero(props: HeroProps) {
  const variant = resolveBlockVariant(props.variant)
  const media = sanitizeMediaUrl(props.mediaUrl)
  const split = variant === 'dusk' && media !== null
  const centered = variant === 'mist'

  return (
    <section
      data-block="hero"
      data-variant={variant}
      className={cn('px-6 py-16 md:py-24', getBlockSurfaceClasses(variant), props.className)}
    >
      <div className={cn('mx-auto max-w-5xl', split && 'grid items-center gap-10 md:grid-cols-2')}>
        <div className={cn('flex flex-col gap-4', centered ? 'items-center' : 'items-start')}>
          {props.eyebrow ? <Badge variant="secondary">{props.eyebrow}</Badge> : null}
          <h1 className="text-4xl font-bold tracking-tight md:text-5xl">{props.heading}</h1>
          {props.subheading ? <p className="max-w-2xl text-lg text-muted-foreground">{props.subheading}</p> : null}
          <div className={cn('mt-2 flex flex-wrap gap-3', centered && 'justify-center')}>
            <Cta cta={props.primaryCta} variant="default" />
            <Cta cta={props.secondaryCta} variant="outline" />
          </div>
        </div>
        {media ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={media}
            alt={props.mediaAlt ?? ''}
            className={cn('w-full rounded-lg border border-border object-cover', !split && 'mx-auto mt-10 max-w-3xl')}
          />
        ) : null}
      </div>
    </section>
  )
}
