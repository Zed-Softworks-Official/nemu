import { automationCopy } from '@nemu/controller/automation-text'

import {
    AutomationEditor,
    useAutomationEditorInputs,
} from '~/components/automation-editor'
import { AutomationsUnavailable } from '~/components/automation-sheet'
import { ControllerScreen } from '~/components/controller-screen'
import { useAutomationsSupported } from '~/lib/use-automations-supported'

export function NewAutomationScreen({ onClose }: { onClose: () => void }) {
    const supported = useAutomationsSupported()
    if (supported) return <NewAutomation onSaved={onClose} />
    return (
        <ControllerScreen
            missing={
                supported === null
                    ? 'Your Devices and their settings'
                    : undefined
            }
            title={automationCopy.newAutomation}
        >
            <AutomationsUnavailable supported={supported} />
        </ControllerScreen>
    )
}

function NewAutomation({ onSaved }: { onSaved: () => void }) {
    const inputs = useAutomationEditorInputs()
    return (
        <ControllerScreen
            missing={inputs.missing}
            title={automationCopy.newAutomation}
        >
            <AutomationEditor inputs={inputs} onSaved={onSaved} />
        </ControllerScreen>
    )
}
