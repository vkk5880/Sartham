'use client'

import * as React from 'react'
import { Dialog as BaseDialog } from '@base-ui/react/dialog'
import { cva, type VariantProps } from 'class-variance-authority'
import { XIcon } from 'lucide-react'

import { cn } from '@/lib/utils'

const sheetContentVariants = cva(
  'cms-admin-surface fixed z-50 flex flex-col gap-4 bg-background p-6 text-foreground shadow-lg outline-none transition-transform duration-200',
  {
    variants: {
      side: {
        top: 'inset-x-0 top-0 h-auto border-b data-[ending-style]:-translate-y-full data-[starting-style]:-translate-y-full',
        right:
          'inset-y-0 right-0 h-full w-3/4 max-w-sm border-l data-[ending-style]:translate-x-full data-[starting-style]:translate-x-full',
        bottom:
          'inset-x-0 bottom-0 h-auto border-t data-[ending-style]:translate-y-full data-[starting-style]:translate-y-full',
        left: 'inset-y-0 left-0 h-full w-3/4 max-w-sm border-r data-[ending-style]:-translate-x-full data-[starting-style]:-translate-x-full',
      },
    },
    defaultVariants: {
      side: 'right',
    },
  },
)

type SheetProps = React.ComponentProps<typeof BaseDialog.Root>
type SheetTriggerProps = React.ComponentProps<typeof BaseDialog.Trigger>
type SheetCloseProps = React.ComponentProps<typeof BaseDialog.Close>
type SheetPortalProps = React.ComponentProps<typeof BaseDialog.Portal>
type SheetBackdropProps = Omit<React.ComponentProps<typeof BaseDialog.Backdrop>, 'className'> & {
  className?: string
}
type SheetContentProps = Omit<React.ComponentProps<typeof BaseDialog.Popup>, 'className'> &
  VariantProps<typeof sheetContentVariants> & {
    className?: string
    showCloseButton?: boolean
  }
type SheetHeaderProps = React.ComponentProps<'div'>
type SheetFooterProps = React.ComponentProps<'div'>
type SheetTitleProps = Omit<React.ComponentProps<typeof BaseDialog.Title>, 'className'> & {
  className?: string
}
type SheetDescriptionProps = Omit<React.ComponentProps<typeof BaseDialog.Description>, 'className'> & {
  className?: string
}

function Sheet(props: SheetProps) {
  return <BaseDialog.Root data-slot="sheet" {...props} />
}

function SheetTrigger(props: SheetTriggerProps) {
  return <BaseDialog.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose(props: SheetCloseProps) {
  return <BaseDialog.Close data-slot="sheet-close" {...props} />
}

function SheetPortal(props: SheetPortalProps) {
  return <BaseDialog.Portal data-slot="sheet-portal" {...props} />
}

function SheetBackdrop({ className, ...props }: SheetBackdropProps) {
  return (
    <BaseDialog.Backdrop
      data-slot="sheet-backdrop"
      className={cn(
        'cms-admin-surface fixed inset-0 z-50 bg-foreground/50 transition-opacity duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0',
        className,
      )}
      {...props}
    />
  )
}

function SheetContent({ className, children, side = 'right', showCloseButton = true, ...props }: SheetContentProps) {
  return (
    <SheetPortal>
      <SheetBackdrop />
      <BaseDialog.Popup
        data-slot="sheet-content"
        data-side={side}
        className={cn(sheetContentVariants({ side }), className)}
        {...props}
      >
        {children}
        {showCloseButton ? (
          <BaseDialog.Close
            data-slot="sheet-close-button"
            className="absolute top-4 right-4 rounded-sm opacity-70 transition-opacity outline-none hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4"
          >
            <XIcon aria-hidden="true" />
            <span className="sr-only">Close</span>
          </BaseDialog.Close>
        ) : null}
      </BaseDialog.Popup>
    </SheetPortal>
  )
}

function SheetHeader({ className, ...props }: SheetHeaderProps) {
  return <div data-slot="sheet-header" className={cn('flex flex-col gap-1.5', className)} {...props} />
}

function SheetFooter({ className, ...props }: SheetFooterProps) {
  return <div data-slot="sheet-footer" className={cn('mt-auto flex flex-col gap-2', className)} {...props} />
}

function SheetTitle({ className, ...props }: SheetTitleProps) {
  return <BaseDialog.Title data-slot="sheet-title" className={cn('font-semibold text-foreground', className)} {...props} />
}

function SheetDescription({ className, ...props }: SheetDescriptionProps) {
  return (
    <BaseDialog.Description
      data-slot="sheet-description"
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetPortal,
  SheetBackdrop,
  sheetContentVariants,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
}
export type {
  SheetProps,
  SheetTriggerProps,
  SheetCloseProps,
  SheetPortalProps,
  SheetBackdropProps,
  SheetContentProps,
  SheetHeaderProps,
  SheetFooterProps,
  SheetTitleProps,
  SheetDescriptionProps,
}
