import type {
    CommissioningFailureReason,
    CommissioningStep,
} from '@nemu/protocol'

export const COMMISSIONING_STEP_LABELS: Record<CommissioningStep, string> = {
    discovering: 'Looking for your Device',
    connecting: 'Connecting securely',
    verifying: 'Checking the Device is genuine',
    configuring_network: 'Sending your Wi‑Fi details',
    joining_network: 'Joining your Home',
    setting_up: 'Setting up the Device',
}

export function commissioningFailedStepLabel(step: CommissioningStep): string {
    switch (step) {
        case 'discovering':
            return 'Nemu couldn’t find the Device.'
        case 'connecting':
            return 'Nemu found the Device but couldn’t connect to it.'
        case 'verifying':
            return 'The Device couldn’t be verified.'
        case 'configuring_network':
            return 'The Device couldn’t get on your Wi‑Fi.'
        case 'joining_network':
            return 'The Device didn’t finish joining your Home.'
        case 'setting_up':
            return 'The Device joined but couldn’t be set up.'
    }
}

export function commissioningFailureGuidance(
    reason: CommissioningFailureReason
): string {
    switch (reason) {
        case 'unreachable':
            return 'Move the Device closer to the Controller, put it back in pairing mode, and try again.'
        case 'network_rejected':
            return 'Check your Wi‑Fi name and password, and use a 2.4 GHz network, not 5 GHz.'
        case 'not_verified':
            return 'Nemu adds only certified Devices. Check that the Controller has Matter trust roots installed, or contact the Device’s maker.'
        case 'timed_out':
            return 'Reset the Device, put it back in pairing mode, and try again.'
        case 'unknown':
            return 'Reset the Device and try again.'
    }
}
