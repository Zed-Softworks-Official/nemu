import type { CommissioningStep, DeviceState } from '@nemu/protocol'
import type { NodeId } from './attributes.ts'
import {
    CommissionFailure,
    commissionDevice,
    type FailedStep,
    type ProgressStage,
    redact,
    stepOf,
} from './commissioning.ts'
import type { Log } from './log.ts'
import {
    collapsedLegacyIds,
    commandsForSet,
    deviceDescriptor,
    type EndpointDevice,
    isLimitAttribute,
    isPlaceholder,
    mapNodeOrPlaceholder,
    stateForDevice,
    targetEndpoints,
} from './mapping/index.ts'
import type {
    AttributeChanges,
    MatterSession,
    WifiCredentials,
} from './matter/session.ts'
import { isMeterAttribute, Meters } from './meters/index.ts'
import type { MqttBus, Online } from './mqtt/bus.ts'
import { type Incoming, type Payload, transactionOf } from './mqtt/topics.ts'
import { NameStore } from './stores/names.ts'

export interface Names {
    get(id: string): string | undefined
    set(id: string, name: string): void
    retainOnly(keep: ReadonlySet<string>): void
}

function isLimitPath(key: string): boolean {
    const [, cluster, attribute] = key.split('/').map(Number)
    return (
        cluster !== undefined &&
        attribute !== undefined &&
        isLimitAttribute(cluster, attribute)
    )
}

export class Service {
    #devices = new Map<string, EndpointDevice>()
    #published = new Map<string, string>()
    #availability = new Map<string, Online>()
    #removed = new Set<NodeId>()
    #commissioning: AbortController | undefined
    #reached: CommissioningStep = 'discovering'
    #leaves = new Set<string>()

    constructor(
        private readonly session: MatterSession,
        private readonly bus: MqttBus,
        private readonly log: Log,
        private readonly meters: Meters = new Meters(),
        private readonly names: Names = NameStore.inMemory()
    ) {
        bus.onRequest((incoming) => this.#handle(incoming))
        session.onAttributes((nodeId, changes) =>
            this.#onAttributes(nodeId, changes)
        )
        session.onReachability((nodeId, reachable) =>
            this.#onReachability(nodeId, reachable)
        )
    }

    async start(goneDeviceIds: readonly string[] = []): Promise<void> {
        for (const nodeId of this.session.nodeIds()) this.#index(nodeId)
        for (const id of goneDeviceIds)
            if (!this.#devices.has(id)) await this.#announceGone(id)
        await this.publishInventory()
    }

    async #announceGone(id: string): Promise<void> {
        await this.bus.event({
            type: 'device_leave',
            data: { ieee_address: id },
        })
        for (const topic of [
            id,
            `${id}/availability`,
            `${id}/capabilities`,
            `${id}/observations`,
        ])
            await this.bus.clearRetained(topic)
    }

    async publishInventory(): Promise<void> {
        await this.#publishDescriptors()
        for (const device of this.#devices.values()) {
            await this.#publishState(device, true)
            await this.#publishMeter(device, false)
            const online =
                this.session.reachable(device.nodeId) === false
                    ? 'offline'
                    : 'online'
            if (await this.bus.availability(device.id, online))
                this.#availability.set(device.id, online)
        }
    }

    async #handle(incoming: Incoming): Promise<void> {
        switch (incoming.kind) {
            case 'commission':
                return this.#commission(incoming.payload)
            case 'cancel':
                return this.#cancel(incoming.payload)
            case 'set':
                return this.#set(incoming.deviceId, incoming.payload)
            case 'capabilityIds':
                return this.#capabilityIds(incoming.deviceId, incoming.payload)
            case 'rename':
                return this.#rename(incoming.payload)
            case 'remove':
                return this.#remove(incoming.payload)
            case 'health':
                return
        }
    }

    async #commission(payload: Payload): Promise<void> {
        const transaction = transactionOf(payload)
        if (this.#commissioning) {
            await this.bus.respond('commission', transaction, {
                status: 'error',
                error: 'pairing is still finishing; try again in a moment',
            })
            return
        }
        const code = typeof payload.code === 'string' ? payload.code.trim() : ''
        if (!code || !this.session.isPairingCode(code)) {
            await this.bus.respond('commission', transaction, {
                status: 'error',
                error: 'pairing code is required',
            })
            return
        }
        const wifi = wifiOf(payload)
        const attempt = new AbortController()
        this.#commissioning = attempt
        await this.bus.respond('commission', transaction, { status: 'ok' })
        this.#reached = 'discovering'
        await this.#progress('looking', 'Looking for your device')
        void this.#runCommission(code, wifi, attempt)
    }

    async #runCommission(
        code: string,
        wifi: WifiCredentials | undefined,
        attempt: AbortController
    ): Promise<void> {
        try {
            const nodeId = await commissionDevice(
                this.session,
                { code, wifi, signal: attempt.signal },
                (stage, message) => this.#progress(stage, message),
                this.log
            )
            this.log.info(`commissioned node ${nodeId}`)
            this.#removed.delete(nodeId)
            await this.#progress('setting_up', 'Setting up the device')
            this.#index(nodeId)
            await this.publishInventory()
            if (![...this.#devices.values()].some((d) => d.nodeId === nodeId)) {
                await this.#interviewFailed(
                    'The device connected but did not appear on the controller.',
                    { step: 'setting_up', reason: 'unknown' }
                )
                return
            }
            await this.#progress('connected', 'Connected')
        } catch (error) {
            if (attempt.signal.aborted) {
                this.log.info('commissioning cancelled')
                return
            }
            const message =
                error instanceof Error ? error.message : String(error)
            this.log.warn(
                `commissioning failed: ${redact(message, { code, wifi })}`
            )
            await this.#interviewFailed(
                message,
                error instanceof CommissionFailure
                    ? error.failed
                    : { step: this.#reached, reason: 'unknown' }
            )
        } finally {
            if (this.#commissioning === attempt) this.#commissioning = undefined
        }
    }

    async #progress(stage: ProgressStage, message: string): Promise<void> {
        await this.bus.event({
            type: 'commission_progress',
            data: { stage, message },
        })
        await this.bus.event({
            type: 'device_interview',
            data: { ieee_address: 'commissioning', status: 'started', message },
        })
        const step = stepOf(stage)
        if (step) this.#reached = step
        await this.bus.commissioning(
            step ? { status: 'active', step } : { status: 'completed' }
        )
    }

    async #interviewFailed(error: string, failed: FailedStep): Promise<void> {
        await this.bus.commissioning({ status: 'failed', ...failed })
        await this.bus.event({
            type: 'device_interview',
            data: { ieee_address: 'commissioning', status: 'failed', error },
        })
    }

    async #cancel(payload: Payload): Promise<void> {
        this.#commissioning?.abort()
        await this.bus.respond('commission/cancel', transactionOf(payload), {
            status: 'ok',
        })
    }

    async #rename(payload: Payload): Promise<void> {
        const { from, to } = payload
        if (typeof from !== 'string' || typeof to !== 'string' || !to) return
        this.names.set(from, to)
        await this.publishInventory()
    }

    async #remove(payload: Payload): Promise<void> {
        const transaction = transactionOf(payload)
        const id = payload.id
        if (typeof id !== 'string' || !id) {
            await this.bus.respond('device/remove', transaction, {
                status: 'error',
                error: 'device id is required',
            })
            return
        }
        const nodeId =
            this.#devices.get(id)?.nodeId ?? (/^\d+$/.test(id) ? id : undefined)
        if (nodeId !== undefined) {
            this.#removed.add(nodeId)
            await this.#dropNode(nodeId)
            try {
                const outcome = await this.session.remove(nodeId)
                this.log.info(`removed node ${nodeId} (${outcome})`)
            } catch (error) {
                this.log.warn(
                    `removing node ${nodeId} failed: ${String(error)}`
                )
            }
        }
        await this.bus.respond('device/remove', transaction, {
            status: 'ok',
            data: { id },
        })
    }

    async #dropNode(nodeId: NodeId): Promise<void> {
        for (const device of this.#devicesOf(nodeId)) {
            const { id } = device
            this.#devices.delete(id)
            this.#published.delete(id)
            this.#availability.delete(id)
            await this.#announceGone(id)
            this.meters.forget(id)
        }
        const keep = new Set(this.#devices.keys())
        for (const device of this.#devices.values())
            for (const outlet of device.outlets ?? [])
                keep.add(outletKey(device.nodeId, outlet.endpoint))
        this.names.retainOnly(keep)
        await this.publishInventory()
    }

    async #onReachability(nodeId: NodeId, reachable: boolean): Promise<void> {
        if (this.#removed.has(nodeId)) return
        const devices = this.#devicesOf(nodeId)
        if (devices.length === 0) return
        if (!reachable) {
            for (const device of devices)
                await this.#publishAvailability(device.id, 'offline')
            return
        }
        const recovered = devices.some(
            (device) => this.#availability.get(device.id) === 'offline'
        )
        if (this.#reindex(nodeId) || recovered) await this.publishInventory()
    }

    #reindex(nodeId: NodeId): boolean {
        const before = JSON.stringify(this.#devicesOf(nodeId))
        this.#index(nodeId)
        return JSON.stringify(this.#devicesOf(nodeId)) !== before
    }

    async #publishAvailability(id: string, online: Online): Promise<void> {
        if (this.#availability.get(id) === online) return
        if (await this.bus.availability(id, online))
            this.#availability.set(id, online)
    }

    #devicesOf(nodeId: NodeId): EndpointDevice[] {
        return [...this.#devices.values()].filter(
            (device) => device.nodeId === nodeId
        )
    }

    async #set(deviceId: string, payload: Payload): Promise<void> {
        const device = this.#devices.get(deviceId)
        if (!device) {
            this.log.warn(`set for unknown device ${deviceId}`)
            return
        }
        const { actions, ignored } = commandsForSet(payload)
        if (ignored.length > 0)
            this.log.info(`ignored set keys: ${ignored.join(', ')}`)
        let failure: { error: unknown } | undefined
        for (const endpoint of targetEndpoints(device, payload)) {
            for (const action of actions) {
                try {
                    await this.session.invoke(
                        device.nodeId,
                        endpoint,
                        action.cluster,
                        action.command,
                        action.fields
                    )
                } catch (error) {
                    failure ??= { error }
                }
            }
        }
        if (failure) {
            const { error } = failure
            this.log.warn(`set on ${deviceId} failed: ${String(error)}`)
            await this.bus.event({
                type: 'command_failed',
                data: {
                    ieee_address: deviceId,
                    transaction: transactionOf(payload) ?? null,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            })
        }
    }

    async #onAttributes(
        nodeId: NodeId,
        changes: AttributeChanges
    ): Promise<void> {
        if (this.#removed.has(nodeId)) return
        if (
            this.#devicesOf(nodeId).some(isPlaceholder) &&
            this.#reindex(nodeId)
        ) {
            await this.publishInventory()
            return
        }
        const freshMeter = Object.keys(changes).some(isMeterAttribute)
        let indexed = false
        for (const device of [...this.#devices.values()]) {
            if (device.nodeId !== nodeId) continue
            indexed = true
            await this.#publishState(device, freshMeter)
            await this.#publishMeter(device, freshMeter)
        }
        if (indexed && Object.keys(changes).some(isLimitPath))
            await this.#publishDescriptors()
    }

    async #capabilityIds(deviceId: string, payload: Payload): Promise<void> {
        if (!this.meters.assign(deviceId, payload)) return
        const device = this.#devices.get(deviceId)
        if (!device) return
        await this.#publishState(device, true)
        await this.#publishMeter(device, false)
    }

    async #publishMeter(device: EndpointDevice, fresh: boolean): Promise<void> {
        const snapshot = this.session.snapshot(device.nodeId)
        if (!snapshot) return
        const update = this.meters.update(device, snapshot, fresh)
        switch (update.kind) {
            case 'publish':
                await this.bus.capabilities(device.id, update.manifest)
                await this.bus.observations(device.id, update.report)
                return
            case 'manifest':
                this.log.warn(
                    `skipped a meter observation for ${device.id}: the clock is unavailable`
                )
                await this.bus.capabilities(device.id, update.manifest)
                return
            case 'clear':
                await this.bus.clearRetained(`${device.id}/capabilities`)
                await this.bus.clearRetained(`${device.id}/observations`)
                return
            case 'none':
                return
        }
    }

    async #publishDescriptors(): Promise<void> {
        await this.bus.devices(
            [...this.#devices.values()].map((device) =>
                deviceDescriptor(
                    device,
                    this.names.get(device.id) ?? device.defaultName,
                    this.session.snapshot(device.nodeId) ?? {}
                )
            )
        )
    }

    async #publishState(
        device: EndpointDevice,
        always: boolean
    ): Promise<void> {
        const snapshot = this.session.snapshot(device.nodeId)
        if (!snapshot) return
        const state: DeviceState = stateForDevice(device, snapshot)
        const serialised = JSON.stringify(state)
        if (!always && this.#published.get(device.id) === serialised) return
        if (await this.bus.deviceState(device.id, state))
            this.#published.set(device.id, serialised)
    }

    #index(nodeId: NodeId): void {
        for (const [id, device] of this.#devices) {
            if (device.nodeId === nodeId) this.#devices.delete(id)
        }
        const snapshot = this.session.snapshot(nodeId)
        if (!snapshot) return
        for (const device of mapNodeOrPlaceholder(nodeId, snapshot)) {
            for (const outlet of device.outlets ?? []) {
                const name = this.names.get(outletKey(nodeId, outlet.endpoint))
                if (name) outlet.name = name
            }
            this.#devices.set(device.id, device)
        }
        for (const id of collapsedLegacyIds(nodeId, snapshot)) {
            if (this.#leaves.has(id)) continue
            this.#leaves.add(id)
            void this.bus.event({
                type: 'device_leave',
                data: { ieee_address: id },
            })
        }
    }
}

function wifiOf(payload: Payload): WifiCredentials | undefined {
    const ssid =
        typeof payload.wifiSsid === 'string' ? payload.wifiSsid.trim() : ''
    if (!ssid) return undefined
    const password =
        typeof payload.wifiPassword === 'string' ? payload.wifiPassword : ''
    return { ssid, password }
}

function outletKey(nodeId: NodeId, endpoint: number): string {
    return `${nodeId}#${endpoint}`
}
