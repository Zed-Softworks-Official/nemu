import { commandStatus, type DeviceControl } from '@nemu/controller'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { RefreshCwIcon } from 'lucide-react'
import type { DeviceCommands } from './use-command-confirmation'

export function DeviceCommandStatus({
    commands,
    control,
}: {
    commands: DeviceCommands
    control: DeviceControl
}) {
    const command = commands.commandFor(control)
    if (command?.desired.control !== control.key) return null
    const status = commandStatus(command, command.desired.label)
    if (status.kind === 'line') {
        return (
            <output className="block text-muted-foreground text-xs">
                {status.text}
            </output>
        )
    }
    return (
        <Notice
            action={
                <>
                    <Button
                        disabled={!commands.live}
                        onClick={() => commands.send(command.desired)}
                        size="sm"
                        variant="outline"
                    >
                        <RefreshCwIcon data-icon="inline-start" />
                        Try again
                    </Button>
                    <Button
                        onClick={() => commands.dismiss(control)}
                        size="sm"
                        variant="ghost"
                    >
                        Dismiss
                    </Button>
                </>
            }
            className="relative z-10 sm:flex-col sm:items-stretch"
            description={status.description}
            title={status.title}
            tone={status.tone}
        />
    )
}
