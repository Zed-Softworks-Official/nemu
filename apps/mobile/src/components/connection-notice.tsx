import {
    CONTROLLER_UNREACHABLE,
    connectionCopy,
    STALE_CONTROLS,
    STALE_VALUES,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import { ServerOff } from 'lucide-react-native'

import { RetryButton } from '~/components/retry-button'
import { Notice } from '~/components/ui/notice'
import { isConnected } from '~/lib/connection'

export function ConnectionNotice({
    missing,
    readOnly = false,
}: {
    missing?: string
    readOnly?: boolean
}) {
    const { status, reprobe } = useController()
    if (isConnected(status)) return null
    if (status.mode === 'probing') {
        const stale = readOnly ? STALE_VALUES : STALE_CONTROLS
        return (
            <Notice
                busy
                description={
                    missing
                        ? connectionCopy.probing.detail
                        : `${connectionCopy.probing.detail} ${stale}`
                }
                title={connectionCopy.probing.label}
            />
        )
    }
    return (
        <Notice
            description={
                missing
                    ? unreachableDetail.nothingLoaded(missing)
                    : readOnly
                      ? unreachableDetail.values
                      : unreachableDetail.controls
            }
            icon={ServerOff}
            title={CONTROLLER_UNREACHABLE}
            tone="warning"
        >
            <RetryButton onRetry={reprobe} />
        </Notice>
    )
}
