import { CheckoutButton } from '@clerk/nextjs/experimental'
import type { BillingInterval } from '@nemu/controller/plans'
import { Button } from '@nemu/ui/components/button'
import type { ComponentProps } from 'react'

export function CheckoutAction({
    planId,
    interval,
    onComplete,
    onClose,
    ...button
}: ComponentProps<typeof Button> & {
    planId: string
    interval: BillingInterval
    onComplete: () => void
    onClose?: () => void
}) {
    return (
        <CheckoutButton
            checkoutProps={{ onClose }}
            onSubscriptionComplete={onComplete}
            planId={planId}
            planPeriod={interval}
        >
            <Button type="button" {...button} />
        </CheckoutButton>
    )
}
