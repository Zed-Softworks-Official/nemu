import { useControllerFeature } from '@nemu/controller'
import { View } from 'react-native'

import { AutomationEditor } from '~/components/automation-editor'
import { useCloseSheet } from '~/components/use-close-sheet'

/** The new-Automation sheet, presented natively by the tab Stack's layout. */
export default function NewAutomationRoute() {
    const close = useCloseSheet()
    const supported = useControllerFeature('automations')
    return (
        <View className="flex-1 bg-background">
            {supported ? (
                <AutomationEditor onCancel={close} onSaved={close} />
            ) : null}
        </View>
    )
}
