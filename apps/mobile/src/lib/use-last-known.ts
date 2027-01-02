import { useState } from 'react'

export function useLastKnown<T>(value: T | null): T | null {
    const [known, setKnown] = useState(value)
    if (value !== null && value !== known) setKnown(value)
    return value ?? known
}
