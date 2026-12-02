'use client'

import * as React from 'react'
import { Avatar as BaseAvatar } from '@base-ui/react/avatar'

import { cn } from '@/lib/utils'

type AvatarProps = React.ComponentProps<typeof BaseAvatar.Root>
type AvatarImageProps = React.ComponentProps<typeof BaseAvatar.Image>
type AvatarFallbackProps = React.ComponentProps<typeof BaseAvatar.Fallback>

function Avatar({ className, ...props }: AvatarProps) {
  return (
    <BaseAvatar.Root
      data-slot="avatar"
      className={cn('relative flex size-8 shrink-0 overflow-hidden rounded-full', className)}
      {...props}
    />
  )
}

function AvatarImage({ className, ...props }: AvatarImageProps) {
  return (
    <BaseAvatar.Image
      data-slot="avatar-image"
      className={cn('aspect-square size-full object-cover', className)}
      {...props}
    />
  )
}

function AvatarFallback({ className, ...props }: AvatarFallbackProps) {
  return (
    <BaseAvatar.Fallback
      data-slot="avatar-fallback"
      className={cn('flex size-full items-center justify-center rounded-full bg-muted text-sm text-muted-foreground', className)}
      {...props}
    />
  )
}

export { Avatar, AvatarImage, AvatarFallback }
export type { AvatarProps, AvatarImageProps, AvatarFallbackProps }
