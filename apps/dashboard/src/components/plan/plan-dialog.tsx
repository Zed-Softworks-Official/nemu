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
    children,
    onClose,
    onClosed,
}: {
    open: boolean
    title: string
    description: string
    action: ReactNode
    children: ReactNode
    onClose: () => void
    onClosed: () => void
}) {
    return (
        <Dialog
            onOpenChange={(next) => {
                if (!next) onClose()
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
                        <Button type="button" variant="outline">
                            Cancel
                        </Button>
                    </DialogClose>
                    {action}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
