'use client'

import type { HTMLMotionProps, Transition } from 'motion/react'
import { MotionConfig, motion } from 'motion/react'

const hidden = { opacity: 0, y: 20 }
const shown = { opacity: 1, y: 0 }

const revealTransition: Transition = {
    duration: 0.85,
    ease: [0.23, 1, 0.32, 1],
}

export function Reveal(props: HTMLMotionProps<'div'>) {
    return (
        <MotionConfig reducedMotion="user" transition={revealTransition}>
            <motion.div
                initial={hidden}
                viewport={{ margin: '-60px', once: true }}
                whileInView={shown}
                {...props}
            />
        </MotionConfig>
    )
}

export function RevealOnMount(props: HTMLMotionProps<'div'>) {
    return (
        <MotionConfig reducedMotion="user" transition={revealTransition}>
            <motion.div animate={shown} initial={hidden} {...props} />
        </MotionConfig>
    )
}
