import type { ConnectionStatus } from '@nemu/protocol'

export function isConnected(status: ConnectionStatus): boolean {
    return status.mode === 'lan' || status.mode === 'relay'
}

export function errorMessage(cause: unknown, fallback: string): string {
    return cause instanceof Error && cause.message ? cause.message : fallback
}
