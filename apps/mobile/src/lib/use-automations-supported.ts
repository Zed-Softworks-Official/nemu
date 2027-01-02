import { useControllerFeature } from '@nemu/controller'
import { useState } from 'react'

export function useAutomationsSupported(): boolean | null {
    const supported = useControllerFeature('automations')
    const [lastKnown, setLastKnown] = useState(supported)
    if (supported !== null && supported !== lastKnown) setLastKnown(supported)
    return supported ?? lastKnown
}
