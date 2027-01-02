import { useSyncExternalStore } from 'react'
import { AppState } from 'react-native'

export function untilNextDay(now: Date): number {
    const next = new Date(now)
    next.setHours(24, 0, 0, 0)
    return next.getTime() - now.getTime()
}

function getToday(): string {
    return new Intl.DateTimeFormat('en', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
    }).format(new Date())
}

function subscribeToday(onChange: () => void): () => void {
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
        clearTimeout(timer)
        timer = setTimeout(check, untilNextDay(new Date()) + 1)
        onChange()
    }
    timer = setTimeout(check, untilNextDay(new Date()) + 1)
    const appState = AppState.addEventListener('change', check)
    return () => {
        clearTimeout(timer)
        appState.remove()
    }
}

export function useToday(): string {
    return useSyncExternalStore(subscribeToday, getToday, getToday)
}
