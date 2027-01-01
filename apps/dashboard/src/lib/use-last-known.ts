import { useControllerSession } from '@nemu/controller'
import { useState } from 'react'

export function useLastKnown<T>(value: T | null): T | null {
    const [known, setKnown] = useState(value)
    if (value !== null && value !== known) setKnown(value)
    return value ?? known
}

export function useLastKnownSession(): ReturnType<typeof useControllerSession> {
    return useLastKnown(useControllerSession())
}
