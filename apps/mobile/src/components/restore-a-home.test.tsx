// Restore a Home onto new hardware from the phone (NEM-464): during the
// Claim window of an unclaimed Controller, an Owner picks a Cloud backup
// of a Home they own, confirms the old Controller is retired, and the new
// Controller downloads the backup with a one-time grant. The key goes
// over the Local link: this phone's Backup key, or the Recovery Key.

import {
    type AccessClientKeyStore,
    type BackupKeyStore,
    createMemoryBackupKeyStore,
    useController,
} from '@nemu/controller'
import {
    createMemoryAccessClientKeyStore,
    FakeCloud,
    FakeController,
    type FakePairingController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import { fireEvent, render, screen } from '@testing-library/react-native'
import { Text } from 'react-native'

import {
    HomeSessionProvider,
    type HomeSessionServices,
    type MobileHome,
    useHomeSession,
} from '~/components/home-session'
import { PairHomeScreen } from '~/components/pair-home-screen'
import { SelectHomeScreen } from '~/components/select-home-screen'
import type { LocalAddress } from '~/lib/local-link-reach'
import { FakeHomeNetwork } from '~/test/fake-home-network'
import {
    createMemoryHomeSubnetStore,
    createMemoryTypedAddressStore,
    fakePhoneNetwork,
    noLocalLink,
} from '~/test/home-session-services'

const NEW_AT = '192.168.1.40'
const LAKE = 'lake'
const LAKE_HOME: MobileHome = { controllerId: LAKE, name: 'Lake House' }
const RECOVERY_KEY = '765C-3ERV-BDBS-J98F-43XC-4NJB-JYVR-8GV1' // gitleaks:allow (a fixed test Recovery Key)

function Session() {
    const { route, activeHome } = useHomeSession()
    const { status } = useController()
    if (route === 'select-home') return <SelectHomeScreen />
    if (route === 'pair') return <PairHomeScreen />
    if (route === 'loading') return <Text>Loading Homes</Text>
    return (
        <Text>
            Controlling {activeHome?.name} via {status.mode}
        </Text>
    )
}

type Phone = {
    keyStore: AccessClientKeyStore
    backupKeyStore: BackupKeyStore
    /** The restored Home as the phone's connection reaches it. */
    restored: FakeController
}

/** A phone on `network`, signed in as an Owner of Lake House. */
function setup(network: FakeHomeNetwork, cloud: FakeCloud, phone: Phone) {
    let selected: string | null = null
    const services: HomeSessionServices = {
        accessClientKeyStore: phone.keyStore,
        backupKeyStore: phone.backupKeyStore,
        activeHomeStore: {
            get: () => selected,
            set: (id) => {
                selected = id
            },
            clear: () => {
                selected = null
            },
        },
        homeSubnetStore: createMemoryHomeSubnetStore(),
        typedAddressStore: createMemoryTypedAddressStore(),
        lastHostStore: createMemoryTypedAddressStore(),
        browseLan: async (): Promise<LocalAddress[]> =>
            network.hosts().map((host) => ({ host })),
        openLink: network.openLink,
        connectors: {
            ...fakeControllerConnectors(phone.restored),
            openLocalLink: noLocalLink,
        },
        identify: network.identify,
        network: fakePhoneNetwork(phone.restored),
        cloudBackups: { convex: cloud.convex, api: cloud.api },
        pairOnLink: async () => {
            throw new Error('This test restores; it never pairs')
        },
    }
    return (
        <HomeSessionProvider homes={[LAKE_HOME]} services={services}>
            <Session />
        </HomeSessionProvider>
    )
}

/** New hardware on the Home network, and Lake House's Cloud backup. */
function world(keyGeneration = 1) {
    const cloud = new FakeCloud({ plan: 'supporter' })
    cloud.homeNames.set(LAKE, 'Lake House')
    const file = new Uint8Array(8).map((_, i) => i)
    cloud.store(LAKE, file, keyGeneration)
    const network = new FakeHomeNetwork()
    const target = network.controller('New Controller', [NEW_AT], { cloud })
    return { cloud, network, target, file }
}

async function chooseLakeBackup() {
    await fireEvent.press(
        screen.getByRole('button', { name: 'Set up a new Controller' })
    )
    await fireEvent.press(
        await screen.findByRole('button', { name: 'New Controller' })
    )
    await fireEvent.press(
        screen.getByRole('button', { name: 'Restore a Home instead' })
    )
    await fireEvent.press(
        await screen.findByRole('button', { name: /^Lake House/ })
    )
}

async function confirmRetiredAndRestore() {
    const restore = screen.getByRole('button', { name: 'Restore Lake House' })
    expect(restore.props.accessibilityState?.disabled).toBe(true)
    await fireEvent(
        screen.getByLabelText('The old Controller is turned off for good'),
        'valueChange',
        true
    )
    await fireEvent.press(
        screen.getByRole('button', { name: 'Restore Lake House' })
    )
}

function restoredKey(target: FakePairingController) {
    return target.homeRestores.map((restore) => restore.key)
}

describe('Restore a Home on new hardware', () => {
    it('restores an Owner’s Home with the Backup key this phone keeps, without the Recovery Key', async () => {
        const { network, cloud, target } = world()
        const backupKey = crypto.getRandomValues(new Uint8Array(32))
        const backupKeyStore = createMemoryBackupKeyStore()
        await backupKeyStore.save(LAKE, {
            generation: 1,
            privateKey: backupKey,
        })
        const restored = new FakeController({
            controllerId: LAKE,
            name: 'Lake House',
            acceptedAccessClients: ['phone'],
            role: 'owner',
        })
        await render(
            setup(network, cloud, {
                keyStore: fakeAccessClientKeyStore({ [LAKE]: 'phone' }),
                backupKeyStore,
                restored,
            })
        )

        await chooseLakeBackup()
        expect(
            screen.getByText(/Turn off the Controller Lake House ran on/)
        ).toBeTruthy()
        await confirmRetiredAndRestore()

        expect(await screen.findByText('Lake House is back')).toBeTruthy()
        expect(screen.queryByLabelText('Recovery Key')).toBeNull()
        expect(restoredKey(target)).toEqual([{ backupKey }])
        expect(cloud.grants).toEqual([
            expect.objectContaining({
                forControllerId: target.controllerId,
                redeemedBy: target.controllerId,
            }),
        ])

        await fireEvent.press(
            screen.getByRole('button', { name: 'Open Lake House' })
        )
        expect(
            await screen.findByText(/Controlling Lake House via/)
        ).toBeTruthy()
    })

    it('restores with the Recovery Key on a phone that keeps no Backup key, then pairs it', async () => {
        const { network, cloud, target } = world()
        await render(
            setup(network, cloud, {
                keyStore: createMemoryAccessClientKeyStore(),
                backupKeyStore: createMemoryBackupKeyStore(),
                restored: new FakeController({ controllerId: LAKE }),
            })
        )

        await chooseLakeBackup()
        await confirmRetiredAndRestore()

        expect(
            await screen.findByText(/doesn’t keep the key for this backup/)
        ).toBeTruthy()
        await fireEvent.changeText(
            screen.getByLabelText('Recovery Key'),
            'not a key'
        )
        await fireEvent.press(
            screen.getByRole('button', {
                name: 'Restore with the Recovery Key',
            })
        )
        expect(
            await screen.findByText('That isn’t a Recovery Key.', {
                exact: false,
            })
        ).toBeTruthy()
        expect(target.homeRestores).toEqual([])

        await fireEvent.changeText(
            screen.getByLabelText('Recovery Key'),
            RECOVERY_KEY
        )
        await fireEvent.press(
            screen.getByRole('button', {
                name: 'Restore with the Recovery Key',
            })
        )

        expect(await screen.findByText('Lake House is back')).toBeTruthy()
        expect(restoredKey(target)).toEqual([{ recoveryKey: RECOVERY_KEY }])

        await fireEvent.press(
            screen.getByRole('button', { name: 'Open Lake House' })
        )
        expect(
            await screen.findByText(
                'Lake House is restored. Pair this phone with it.'
            )
        ).toBeTruthy()
    })

    it('asks for the Recovery Key when this phone keeps only a newer Backup key than the backup’s', async () => {
        // An Owner went after the backup, so Core rotated the key and this
        // phone replaced its copy; only the Recovery Key opens the backup.
        const { network, cloud, target } = world(1)
        const backupKeyStore = createMemoryBackupKeyStore()
        await backupKeyStore.save(LAKE, {
            generation: 2,
            privateKey: crypto.getRandomValues(new Uint8Array(32)),
        })
        await render(
            setup(network, cloud, {
                keyStore: fakeAccessClientKeyStore({ [LAKE]: 'phone' }),
                backupKeyStore,
                restored: new FakeController({
                    controllerId: LAKE,
                    acceptedAccessClients: ['phone'],
                    role: 'owner',
                }),
            })
        )

        await chooseLakeBackup()
        await confirmRetiredAndRestore()

        expect(
            await screen.findByText(/doesn’t keep the key for this backup/)
        ).toBeTruthy()
        expect(target.homeRestores).toEqual([])
        await fireEvent.changeText(
            screen.getByLabelText('Recovery Key'),
            RECOVERY_KEY
        )
        await fireEvent.press(
            screen.getByRole('button', {
                name: 'Restore with the Recovery Key',
            })
        )

        expect(await screen.findByText('Lake House is back')).toBeTruthy()
        expect(restoredKey(target)).toEqual([{ recoveryKey: RECOVERY_KEY }])
    })

    it('asks this phone to pair again when it was paired after the backup was taken', async () => {
        const { network, cloud } = world()
        const backupKeyStore = createMemoryBackupKeyStore()
        await backupKeyStore.save(LAKE, {
            generation: 1,
            privateKey: crypto.getRandomValues(new Uint8Array(32)),
        })
        await render(
            setup(network, cloud, {
                keyStore: fakeAccessClientKeyStore({ [LAKE]: 'phone' }),
                backupKeyStore,
                // The restored Home predates this phone.
                restored: new FakeController({
                    controllerId: LAKE,
                    name: 'Lake House',
                    role: 'owner',
                }),
            })
        )

        await chooseLakeBackup()
        await confirmRetiredAndRestore()
        await fireEvent.press(
            await screen.findByRole('button', { name: 'Open Lake House' })
        )

        expect(
            await screen.findByText(
                'Lake House was restored from a backup taken before this phone was paired. Pair it again at home.'
            )
        ).toBeTruthy()
        expect(screen.queryByText(/Controlling Lake House/)).toBeNull()
    })

    it('shows how a restore failed and leaves the Controller to set up again', async () => {
        const { network, cloud, target } = world()
        target.homeRestoreAnswer = { fail: 'health_gate_failed' }
        const backupKeyStore = createMemoryBackupKeyStore()
        await backupKeyStore.save(LAKE, {
            generation: 1,
            privateKey: crypto.getRandomValues(new Uint8Array(32)),
        })
        await render(
            setup(network, cloud, {
                keyStore: createMemoryAccessClientKeyStore(),
                backupKeyStore,
                restored: new FakeController({ controllerId: LAKE }),
            })
        )

        await chooseLakeBackup()
        await confirmRetiredAndRestore()

        expect(
            await screen.findByText('Lake House was not restored')
        ).toBeTruthy()
        expect(screen.getByText('health_gate_failed')).toBeTruthy()
        expect(target.claimed).toBe(false)
    })
})
