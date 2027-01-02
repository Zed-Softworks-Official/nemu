'use client'

import type { Confirmation } from '@nemu/controller'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@nemu/ui/components/alert-dialog'
import { Button } from '@nemu/ui/components/button'
import type { ComponentProps } from 'react'
import { useCloseWithPaneKey } from '~/components/dashboard/settings-pane'

export function ConfirmButton({
    confirmation,
    busy = false,
    disabled = false,
    actionVariant = 'destructive',
    cancel,
    onConfirm,
    children,
    ...props
}: Omit<ComponentProps<typeof Button>, 'onClick'> & {
    confirmation: Confirmation
    cancel?: string
    actionVariant?: ComponentProps<typeof Button>['variant']
    onConfirm: () => void
}) {
    const closeWithPane = useCloseWithPaneKey()
    return (
        <AlertDialog key={closeWithPane}>
            <AlertDialogTrigger asChild>
                <Button
                    busy={busy}
                    disabled={busy || disabled}
                    size="sm"
                    {...props}
                >
                    {busy ? confirmation.busy : children}
                </Button>
            </AlertDialogTrigger>
            <ConfirmContent
                actionVariant={actionVariant}
                cancel={cancel}
                confirmation={confirmation}
                disabled={busy || disabled}
                onConfirm={onConfirm}
            />
        </AlertDialog>
    )
}

export function ConfirmContent({
    confirmation,
    cancel = 'Cancel',
    disabled = false,
    actionVariant = 'destructive',
    onConfirm,
    ...props
}: Omit<ComponentProps<typeof AlertDialogContent>, 'children'> & {
    confirmation: Confirmation
    cancel?: string
    disabled?: boolean
    actionVariant?: ComponentProps<typeof Button>['variant']
    onConfirm: () => void
}) {
    return (
        <AlertDialogContent {...props}>
            <AlertDialogHeader>
                <AlertDialogTitle className="break-words">
                    {confirmation.title}
                </AlertDialogTitle>
                <AlertDialogDescription>
                    {confirmation.body}
                </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
                <AlertDialogCancel>{cancel}</AlertDialogCancel>
                <AlertDialogAction
                    disabled={disabled}
                    onClick={onConfirm}
                    variant={actionVariant}
                >
                    {confirmation.action}
                </AlertDialogAction>
            </AlertDialogFooter>
        </AlertDialogContent>
    )
}
