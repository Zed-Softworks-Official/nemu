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
    onConfirm,
    children,
    ...props
}: Omit<ComponentProps<typeof Button>, 'onClick'> & {
    confirmation: Confirmation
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
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle className="break-words">
                        {confirmation.title}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                        {confirmation.body}
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                        disabled={busy || disabled}
                        onClick={onConfirm}
                        variant={actionVariant}
                    >
                        {confirmation.action}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    )
}
