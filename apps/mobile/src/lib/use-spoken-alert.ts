import { useEffect } from 'react'
import { AccessibilityInfo, Platform } from 'react-native'

const SAME_ALERT_MS = 500

let last = { text: '', at: 0 }

function speak(text: string) {
    const at = Date.now()
    if (text === last.text && Math.abs(at - last.at) < SAME_ALERT_MS) return
    last = { text, at }
    AccessibilityInfo.announceForAccessibility(text)
}

export function useSpokenAlert(
    speaks: boolean,
    parts: readonly (string | null | undefined)[],
    settleMs = 0
) {
    const spoken = parts.filter(Boolean).join('. ')
    const announces = speaks && Platform.OS === 'ios' && spoken !== ''
    useEffect(() => {
        if (!announces) return
        if (settleMs === 0) {
            speak(spoken)
            return
        }
        const timer = setTimeout(() => speak(spoken), settleMs)
        return () => clearTimeout(timer)
    }, [announces, settleMs, spoken])
}
