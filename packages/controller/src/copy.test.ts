import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PAIR_AGAIN_ERROR_CODES } from './access-client-keys.ts'
import {
    awaitingApprovalDetail,
    CLEAR_LOCATION_CONFIRMATION,
    type Confirmation,
    connectionCopy,
    DISCARD_AUTOMATION_CHANGES_CONFIRMATION,
    deleteAutomationConfirmation,
    deleteRoomConfirmation,
    dismissAutomationNoticeConfirmation,
    dismissNoticeConfirmation,
    failureTitle,
    leaveHomeConfirmation,
    pairAgainDetail,
    ROLL_BACK_CONFIRMATION,
    removeDeviceConfirmation,
    removePersonConfirmation,
    removeThisAccessClientConfirmation,
    revokeAccessClientConfirmation,
} from './copy.ts'

const home = 'Maple House'

const CONFIRMATIONS: Confirmation[] = [
    removeDeviceConfirmation({ name: 'Lamp', protocol: 'zigbee' }),
    deleteRoomConfirmation({
        name: 'Den',
        deviceCount: 2,
        destination: 'No Room',
    }),
    deleteAutomationConfirmation('Porch'),
    removePersonConfirmation({ name: 'Ada', home, status: 'active' }),
    leaveHomeConfirmation(home),
    revokeAccessClientConfirmation({ name: 'iPad', home }),
    removeThisAccessClientConfirmation({
        accessClient: 'phone',
        home,
        reachable: true,
    }),
    ROLL_BACK_CONFIRMATION,
    CLEAR_LOCATION_CONFIRMATION,
    DISCARD_AUTOMATION_CHANGES_CONFIRMATION,
    dismissNoticeConfirmation('phone'),
    dismissAutomationNoticeConfirmation('Porch failed', 'browser'),
]

describe('Shared copy', () => {
    it('asks a question whose first words the button repeats', () => {
        for (const { title, body, action, busy } of CONFIRMATIONS) {
            assert.match(title, /\?$/)
            assert.ok(title.startsWith(action), title)
            assert.match(body, /\.$/)
            assert.match(busy, /…$/)
        }
    })

    it('says a power strip goes as a whole and a battery Device may sleep', () => {
        assert.match(
            removeDeviceConfirmation({ name: 'Strip', protocol: 'matter' })
                .body,
            /removes every outlet/
        )
        assert.match(
            removeDeviceConfirmation({ name: 'Button', protocol: 'zigbee' })
                .body,
            /wake it first/
        )
    })

    it('tells a pending Invitation from a Membership', () => {
        const body = (status: 'active' | 'pending') =>
            removePersonConfirmation({ name: 'Ada', home, status }).body
        assert.match(body('pending'), /^Their Invitation ends/)
        assert.match(body('active'), /^Their Membership in Maple House ends/)
    })

    it('names the phone or browser, and says what is left when the Controller is unreachable', () => {
        const { title, body } = removeThisAccessClientConfirmation({
            accessClient: 'browser',
            home,
            reachable: false,
        })
        assert.equal(title, 'Remove this browser from Maple House?')
        assert.match(body, /only clears Maple House from this browser/)
        assert.match(body, /still trusts this browser until/)
    })

    it('names the phone or browser to approve when its name is known', () => {
        const request = { home, expiresAt: '9:05 PM' }
        assert.match(
            awaitingApprovalDetail({
                ...request,
                accessClient: 'phone',
                label: 'iPhone',
            }),
            /^Approve this phone, “iPhone”, from another phone or browser/
        )
        assert.match(
            awaitingApprovalDetail({ ...request, accessClient: 'browser' }),
            /^Approve this browser from another .* expires at 9:05 PM\.$/
        )
    })

    it('keeps titles free of periods and straight apostrophes', () => {
        const titles = Object.values(failureTitle).map((title) =>
            typeof title === 'string' ? title : title('phone')
        )
        for (const title of titles) {
            assert.match(title, /^Couldn’t /)
            assert.doesNotMatch(title, /\.$|'/)
        }
        assert.deepEqual(
            Object.values(connectionCopy).map(({ label }) => label),
            [
                'Home network',
                'Relay',
                'Connecting…',
                'Offline',
                'Remote access needs a Cloud Plan',
            ]
        )
    })
})

describe('Pairing again', () => {
    it('gives every reason its own detail', () => {
        const details = PAIR_AGAIN_ERROR_CODES.map((reason) =>
            pairAgainDetail(reason, { accessClient: 'phone', home })
        )
        assert.equal(new Set(details).size, PAIR_AGAIN_ERROR_CODES.length)
        for (const detail of details) assert.match(detail, /Maple House/)
    })
})
