import { Button } from '@nemu/ui/components/button'
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@nemu/ui/components/dialog'
import type { ReactNode } from 'react'

export function PlanDialog({
    open,
    title,
    description,
    action,
    busy,
    children,
    onClose,
    onClosed,
}: {
    open: boolean
    title: string
    description: string
    action: ReactNode
    busy: boolean
    children: ReactNode
    onClose: () => void
    onClosed: () => void
}) {
    return (
        <Dialog
            onOpenChange={(next) => {
                if (!next && !busy) onClose()
            }}
            open={open}
        >
            <DialogContent
                className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
                onCloseAutoFocus={(event) => {
                    event.preventDefault()
                    onClosed()
                }}
            >
                <DialogHeader className="pr-8">
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>
                {children}
                <DialogFooter>
                    <DialogClose asChild>
                        <Button disabled={busy} type="button" variant="outline">
                            Cancel
                        </Button>
                    </DialogClose>
                    {action}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
