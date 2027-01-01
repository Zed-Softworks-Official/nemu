import type { ReactNode } from 'react'
import { Reveal } from '~/components/landing/motion'

type LandingSectionProps = {
    children: ReactNode
    id: string
}

export function LandingSection({ children, id }: LandingSectionProps) {
    return (
        <section className="scroll-mt-20" id={id}>
            <Reveal className="mx-auto max-w-6xl px-5 py-24 sm:px-8 lg:py-28">
                {children}
            </Reveal>
        </section>
    )
}
