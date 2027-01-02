import type { Plan } from '@nemu/protocol/plans'

const CLERK_PLAN_SLUGS: Readonly<Record<string, Plan>> = {
    community: 'community',
    free_user: 'community',
    supporter: 'supporter',
    'nemu-cloud': 'supporter',
    whale: 'whale',
    'nemu-cloud-plus': 'whale',
}

export function planForSlug(slug: string): Plan | null {
    return Object.hasOwn(CLERK_PLAN_SLUGS, slug)
        ? (CLERK_PLAN_SLUGS[slug] as Plan)
        : null
}
