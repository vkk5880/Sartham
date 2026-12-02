'use client'

import * as React from 'react'
import { Dialog } from '@base-ui/react/dialog'

import { cn } from '@/lib/utils'

type DrawerDirection = 'bottom' | 'top' | 'left' | 'right'

type DrawerProps = Dialog.Root.Props & { direction?: DrawerDirection }

type DrawerContentProps = Omit<Dialog.Popup.Props, 'className'> & {
  className?: string
  side?: DrawerDirection
  direction?: DrawerDirection
}

const directionClasses: Record<DrawerDirection, string> = {
  bottom: 'inset-x-0 bottom-0 max-h-[80vh] rounded-t-lg border-t',
  top: 'inset-x-0 top-0 max-h-[80vh] rounded-b-lg border-b',
  left: 'inset-y-0 left-0 h-full w-3/4 max-w-sm border-r',
  right: 'inset-y-0 right-0 h-full w-3/4 max-w-sm border-l',
}

const DrawerDirectionContext = React.createContext<DrawerDirection | undefined>(undefined)

function Drawer({ direction, ...props }: DrawerProps) {
  return (
    <DrawerDirectionContext.Provider value={direction}>
      <Dialog.Root data-slot="drawer" {...props} />
    </DrawerDirectionContext.Provider>
  )
}

function DrawerTrigger(props: Dialog.Trigger.Props) {
  return <Dialog.Trigger data-slot="drawer-trigger" {...props} />
}

function DrawerPortal(props: Dialog.Portal.Props) {
  return <Dialog.Portal data-slot="drawer-portal" {...props} />
}

function DrawerClose(props: Dialog.Close.Props) {
  return <Dialog.Close data-slot="drawer-close" {...props} />
}

function DrawerOverlay({ className, ...props }: Omit<Dialog.Backdrop.Props, 'className'> & { className?: string }) {
  return (
    <Dialog.Backdrop
      data-slot="drawer-overlay"
      className={cn('cms-admin-surface fixed inset-0 z-50 bg-black/50', className)}
      {...props}
    />
  )
}

function DrawerContent({ className, children, side, direction, ...props }: DrawerContentProps) {
  const ctx = React.useContext(DrawerDirectionContext)
  const resolved: DrawerDirection = side ?? direction ?? ctx ?? 'bottom'
  return (
    <DrawerPortal>
      <DrawerOverlay />
      <Dialog.Popup
        data-slot="drawer-content"
        data-direction={resolved}
        className={cn(
          'cms-admin-surface fixed z-50 flex flex-col gap-4 border-border bg-background text-foreground shadow-lg outline-none',
          directionClasses[resolved],
          className,
        )}
        {...props}
      >
        {children}
      </Dialog.Popup>
    </DrawerPortal>
  )
}

function DrawerHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="drawer-header" className={cn('flex flex-col gap-1.5 p-4', className)} {...props} />
}

function DrawerFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="drawer-footer" className={cn('mt-auto flex flex-col gap-2 p-4', className)} {...props} />
}

function DrawerTitle({ className, ...props }: Omit<Dialog.Title.Props, 'className'> & { className?: string }) {
  return (
    <Dialog.Title data-slot="drawer-title" className={cn('font-semibold text-foreground', className)} {...props} />
  )
}

function DrawerDescription({
  className,
  ...props
}: Omit<Dialog.Description.Props, 'className'> & { className?: string }) {
  return (
    <Dialog.Description
      data-slot="drawer-description"
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  )
}

export {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerOverlay,
  DrawerPortal,
  DrawerTitle,
  DrawerTrigger,
}
export type { DrawerContentProps, DrawerDirection, DrawerProps }
