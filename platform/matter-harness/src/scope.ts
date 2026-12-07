export interface Scope {
    steps?: ReadonlySet<string>
    ignoredTopics: readonly string[]
    uncheckedSteps?: ReadonlySet<string>
}

export const FULL_SCOPE: Scope = { ignoredTopics: [] }

type Env = Readonly<Record<string, string | undefined>>

function list(raw: string | undefined): string[] {
    return (raw ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
}

export function scopeFromEnv(env: Env): Scope {
    const steps = list(env.MATTER_HARNESS_STEPS)
    const unchecked = list(env.MATTER_HARNESS_UNCHECKED_STEPS)
    const scope: Scope = {
        ignoredTopics: list(env.MATTER_HARNESS_IGNORE_TOPICS),
    }
    if (unchecked.length > 0) scope.uncheckedSteps = new Set(unchecked)
    return steps.length > 0 ? { ...scope, steps: new Set(steps) } : scope
}

export function isFullScope(scope: Scope): boolean {
    return (
        scope.steps === undefined &&
        scope.ignoredTopics.length === 0 &&
        (scope.uncheckedSteps?.size ?? 0) === 0
    )
}

export function includesStep(scope: Scope, step: string): boolean {
    return scope.steps === undefined || scope.steps.has(step)
}

export function includesTopic(scope: Scope, topic: string): boolean {
    return !scope.ignoredTopics.some(
        (entry) => topic === entry || topic.endsWith(`/${entry}`)
    )
}

export interface ScopedStep {
    step: string
    messages: Record<string, unknown[]>
}

export function applyScope<T extends ScopedStep>(
    steps: readonly T[],
    scope: Scope
): T[] {
    return steps
        .filter(
            (step) =>
                includesStep(scope, step.step) &&
                !scope.uncheckedSteps?.has(step.step)
        )
        .map((step) => ({
            ...step,
            messages: Object.fromEntries(
                Object.entries(step.messages).filter(([topic]) =>
                    includesTopic(scope, topic)
                )
            ),
        }))
}

export function unknownSteps(scope: Scope, known: readonly string[]): string[] {
    return [...(scope.steps ?? []), ...(scope.uncheckedSteps ?? [])].filter(
        (step) => !known.includes(step)
    )
}
