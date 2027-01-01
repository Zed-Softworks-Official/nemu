const KEY = 'nemu.setup-notice'

export const setupNotice = {
    leave(text: string) {
        try {
            sessionStorage.setItem(KEY, text)
        } catch {
            return
        }
    },
    take(): string | null {
        try {
            const text = sessionStorage.getItem(KEY)
            sessionStorage.removeItem(KEY)
            return text
        } catch {
            return null
        }
    },
}
