import { useController } from '@nemu/controller'

export function Reconnect() {
    const { status, reprobe } = useController()
    return (
        <button onClick={() => void reprobe()} type="button">
            Reconnect via {status.mode}
        </button>
    )
}
