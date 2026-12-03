import type { Appearance } from '@clerk/ui'
import { shadcn } from '@clerk/ui/themes'

const buttonRadius = { borderRadius: 'var(--radius-sm)' }

export const clerkAppearance: Appearance = {
    theme: shadcn,
    variables: buttonRadius,
    elements: {
        cardBox: buttonRadius,
        card: buttonRadius,
        popoverBox: buttonRadius,
        modalContent: buttonRadius,
        scrollBox: buttonRadius,
        userButtonPopoverMain: buttonRadius,
        badge: buttonRadius,
    },
}
