import {
    type AccessClient,
    type AccessClientApproval,
    type AccessClientApprovalDecision,
    ApiError,
    type ApplyUpdateResponse,
    type AssignRoomRequest,
    accessClientApprovalsResponseSchema,
    accessClientsResponseSchema,
    applyUpdateResponseSchema,
    assignRoomRequestSchema,
    type CommandResult,
    type CommissionRequest,
    type CommissionResponse,
    type CreateRoomRequest,
    clientWsMessageSchema,
    commissionRequestSchema,
    commissionResponseSchema,
    createRoomRequestSchema,
    type Device,
    type DeviceCommand,
    type DeviceEvent,
    decideAccessClientApprovalRequestSchema,
    decideAccessClientApprovalResponseSchema,
    deleteRoomRequestSchema,
    deviceEventSchema,
    deviceSchema,
    devicesResponseSchema,
    type HealthTrendPage,
    type HistoryQuery,
    type HistoryQueryRead,
    type HomeMeterDesignation,
    type HomeMeterDesignationSelection,
    type HouseholdMember,
    healthTrendPageSchema,
    historyQueryReadSchema,
    homeMeterDesignationResultSchema,
    householdMemberSchema,
    inviteMemberRequestSchema,
    type LanSocket,
    type MatterWifiResponse,
    matterWifiResponseSchema,
    membersResponseSchema,
    type PatchDeviceRequest,
    type PatchOutletRequest,
    type PatchRoomRequest,
    type PermitJoinResponse,
    patchDeviceRequestSchema,
    patchOutletRequestSchema,
    patchRoomRequestSchema,
    permitJoinRequestSchema,
    permitJoinResponseSchema,
    type ReleaseChannel,
    type RenameDeviceRequest,
    type RenameRoomRequest,
    type Room,
    renameDeviceRequestSchema,
    renameRoomRequestSchema,
    roomSchema,
    roomsResponseSchema,
    type SaveMatterWifiRequest,
    type ServiceLogRequest,
    type ServiceLogSnapshot,
    type ServiceLogTailEndReason,
    type ServiceLogTailEvent,
    type SessionResponse,
    type SwitchReleaseChannelResponse,
    type SystemStatus,
    saveMatterWifiRequestSchema,
    serviceLogErrorCode,
    serviceLogSnapshotSchema,
    serviceLogTailEventSchema,
    sessionResponseSchema,
    switchReleaseChannelRequestSchema,
    switchReleaseChannelResponseSchema,
    systemStatusSchema,
    type UpdateStatusResponse,
    updateStatusResponseSchema,
} from '@nemu/protocol'
import type { AxiosInstance } from 'axios'
import { createControllerHttp, type LocalSessionAuth } from '../http.ts'
import { isLoopbackHostname, isMixedContentUrl } from '../mixedContent.ts'
import type {
    ControllerTransport,
    ServiceLogTail,
    ServiceLogTailListener,
} from './types.ts'

/**
 * A Controller that predates a setup route answers 404 or 405 without an
 * error body. Report that as `unsupported_action` (ADR-0016).
 */
async function setupRequest<T>(request: Promise<T>): Promise<T> {
    try {
        return await request
    } catch (error) {
        if (
            error instanceof ApiError &&
            error.code === 'http_error' &&
            (error.status === 404 || error.status === 405)
        ) {
            throw new ApiError(
                'unsupported_action',
                'This Controller does not support that action. Update the Controller.',
                error.status
            )
        }
        throw error
    }
}

function refusal(
    error: { code: string; message: string } | undefined,
    fallback: string
): ApiError {
    return new ApiError(
        error?.code ?? 'unknown_error',
        error?.message ?? fallback
    )
}

function toWsUrl(baseUrl: string): string {
    const url = new URL(baseUrl)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = '/ws'
    url.search = ''
    url.hash = ''
    return url.toString()
}

function assertSafeWifiTransport(baseUrl: string): void {
    let parsed: URL
    try {
        parsed = new URL(baseUrl)
    } catch {
        throw new Error('Controller URL is invalid')
    }
    if (parsed.protocol === 'https:') return
    if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))
        return
    throw new Error(
        'Wi-Fi credentials require HTTPS, or HTTP only on localhost'
    )
}

type PendingCommand = {
    resolve: (result: CommandResult) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
}

type PendingHistory = {
    resolve: (result: HistoryQueryRead) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
}

type PendingDesignation = {
    resolve: (result: HomeMeterDesignation | null) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
}

type StartingTail = {
    listener: ServiceLogTailListener
    resolve: (snapshot: ServiceLogSnapshot) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
}

/**
 * How long a Service log snapshot may take: Core waits 15 s for the Log
 * reader, which gives Docker or journald 10 s.
 */
const SERVICE_LOG_TIMEOUT_MS = 20_000

export type LanTransportOptions = {
    baseUrl: string
    /**
     * Authorizes HTTP and the WebSocket with a Local session (NEM-126).
     * Without one, only public routes answer.
     */
    localSession?: LocalSessionAuth
    commandTimeoutMs?: number
    reconnectBaseMs?: number
    reconnectMaxMs?: number
}

export class LanTransport implements ControllerTransport {
    readonly mode = 'lan' as const

    private readonly baseUrl: string
    private readonly localSession: LocalSessionAuth | undefined
    private readonly commandTimeoutMs: number
    private readonly reconnectBaseMs: number
    private readonly reconnectMaxMs: number
    private http: AxiosInstance
    private ws: WebSocket | null = null
    private intentionalClose = false
    private reconnectAttempt = 0
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null
    private readonly listeners = new Set<(event: DeviceEvent) => void>()
    private readonly socketListeners = new Set<(socket: LanSocket) => void>()
    private socket: LanSocket | null = null
    private readonly pending = new Map<string, PendingCommand>()
    private readonly historyPending = new Map<string, PendingHistory>()
    private readonly designationPending = new Map<string, PendingDesignation>()
    private readonly tailsStarting = new Map<string, StartingTail>()
    private readonly tails = new Map<string, ServiceLogTailListener>()

    constructor(options: LanTransportOptions) {
        this.baseUrl = options.baseUrl.replace(/\/$/, '')
        this.localSession = options.localSession
        this.commandTimeoutMs = options.commandTimeoutMs ?? 10_000
        this.reconnectBaseMs = options.reconnectBaseMs ?? 500
        this.reconnectMaxMs = options.reconnectMaxMs ?? 15_000
        this.http = createControllerHttp(this.baseUrl, {
            localSession: this.localSession,
        })
    }

    async connect(): Promise<void> {
        this.intentionalClose = false
        // HTTPS dashboards (app.nemu.sh) cannot open ws:// LAN endpoints.
        // Stay on REST-only LAN rather than triggering a mixed-content block.
        if (
            isMixedContentUrl(this.baseUrl) ||
            isMixedContentUrl(toWsUrl(this.baseUrl))
        ) {
            return
        }
        await this.openSocket()
    }

    disconnect(): void {
        this.intentionalClose = true
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
        this.ws?.close()
        this.ws = null
        for (const [, pending] of this.pending) {
            clearTimeout(pending.timer)
            pending.reject(new Error('LAN transport disconnected'))
        }
        this.pending.clear()
        for (const [, pending] of this.historyPending) {
            clearTimeout(pending.timer)
            pending.reject(new Error('LAN transport disconnected'))
        }
        this.historyPending.clear()
        for (const [, pending] of this.designationPending) {
            clearTimeout(pending.timer)
            pending.reject(new Error('LAN transport disconnected'))
        }
        this.designationPending.clear()
        this.endTails('lanLost')
    }

    async getDevices(): Promise<Device[]> {
        const { data } = await this.http.get('/api/devices')
        return devicesResponseSchema.parse(data).devices
    }

    async permitJoin(seconds: number): Promise<PermitJoinResponse> {
        const body = permitJoinRequestSchema.parse({ seconds })
        const { data } = await this.http.post('/api/zigbee/permit-join', body)
        return permitJoinResponseSchema.parse(data)
    }

    async commissionMatter(
        request: CommissionRequest
    ): Promise<CommissionResponse> {
        assertSafeWifiTransport(this.baseUrl)
        const body = commissionRequestSchema.parse(request)
        const { data } = await this.http.post('/api/matter/commission', body, {
            timeout: 20_000,
        })
        return commissionResponseSchema.parse(data)
    }

    async cancelMatterCommission(): Promise<CommissionResponse> {
        const { data } = await this.http.post(
            '/api/matter/cancel',
            {},
            { timeout: 20_000 }
        )
        return commissionResponseSchema.parse(data)
    }

    async getMatterWifi(): Promise<MatterWifiResponse> {
        const { data } = await this.http.get('/api/matter/wifi')
        return matterWifiResponseSchema.parse(data)
    }

    async saveMatterWifi(
        request: SaveMatterWifiRequest
    ): Promise<MatterWifiResponse> {
        assertSafeWifiTransport(this.baseUrl)
        const body = saveMatterWifiRequestSchema.parse(request)
        const { data } = await this.http.put('/api/matter/wifi', body)
        return matterWifiResponseSchema.parse(data)
    }

    async getRooms(): Promise<Room[]> {
        const { data } = await this.http.get('/api/rooms')
        return roomsResponseSchema.parse(data).rooms
    }

    async createRoom(request: CreateRoomRequest): Promise<Room> {
        const body = createRoomRequestSchema.parse(request)
        const { data } = await this.http.post('/api/rooms', body)
        return roomSchema.parse(data)
    }

    async patchRoom(roomId: string, patch: PatchRoomRequest): Promise<Room> {
        const body = patchRoomRequestSchema.parse(patch)
        const { data } = await this.http.patch(
            `/api/rooms/${encodeURIComponent(roomId)}`,
            body
        )
        return roomSchema.parse(data)
    }

    async deleteRoom(
        roomId: string,
        destinationRoomId: string | null
    ): Promise<void> {
        await this.http.delete(`/api/rooms/${encodeURIComponent(roomId)}`, {
            data: deleteRoomRequestSchema.parse({ destinationRoomId }),
        })
    }

    async patchDevice(
        deviceId: string,
        patch: PatchDeviceRequest
    ): Promise<Device> {
        const body = patchDeviceRequestSchema.parse(patch)
        const { data } = await this.http.patch(
            `/api/devices/${encodeURIComponent(deviceId)}`,
            body
        )
        return deviceSchema.parse(data)
    }

    async patchOutlet(
        deviceId: string,
        outletId: string,
        patch: PatchOutletRequest
    ): Promise<void> {
        const body = patchOutletRequestSchema.parse(patch)
        await this.http.patch(
            `/api/devices/${encodeURIComponent(deviceId)}/outlets/${encodeURIComponent(outletId)}`,
            body
        )
    }

    async forgetDevice(deviceId: string): Promise<void> {
        await this.http.delete(`/api/devices/${encodeURIComponent(deviceId)}`, {
            timeout: 20_000,
        })
    }

    async renameDevice(request: RenameDeviceRequest): Promise<Device> {
        const { deviceId, name } = renameDeviceRequestSchema.parse(request)
        const { data } = await setupRequest(
            this.http.patch(`/api/devices/${encodeURIComponent(deviceId)}`, {
                name,
            })
        )
        return deviceSchema.parse(data)
    }

    async assignRoom(request: AssignRoomRequest): Promise<Device> {
        const { deviceId, componentId, roomId } =
            assignRoomRequestSchema.parse(request)
        const device = encodeURIComponent(deviceId)
        const { data } = await setupRequest(
            componentId === undefined
                ? this.http.patch(`/api/devices/${device}`, { roomId })
                : this.http.put(
                      `/api/devices/${device}/components/${encodeURIComponent(componentId)}/room`,
                      { roomId }
                  )
        )
        return deviceSchema.parse(data)
    }

    async removeDevice(deviceId: string): Promise<void> {
        await setupRequest(
            this.http.delete(`/api/devices/${encodeURIComponent(deviceId)}`, {
                timeout: 20_000,
            })
        )
    }

    async renameRoom(request: RenameRoomRequest): Promise<Room> {
        const { roomId, name } = renameRoomRequestSchema.parse(request)
        const { data } = await setupRequest(
            this.http.patch(`/api/rooms/${encodeURIComponent(roomId)}`, {
                name,
            })
        )
        return roomSchema.parse(data)
    }

    async getMembers(): Promise<HouseholdMember[]> {
        const { data } = await this.http.get('/api/members')
        return membersResponseSchema.parse(data).members
    }

    async getSession(): Promise<SessionResponse> {
        const { data } = await this.http.get('/api/session')
        return sessionResponseSchema.parse(data)
    }

    async getReleaseStatus(): Promise<UpdateStatusResponse> {
        const { data } = await this.http.get('/api/updates')
        return updateStatusResponseSchema.parse(data)
    }

    async getSystemStatus(): Promise<SystemStatus> {
        const { data } = await this.http.get('/api/system/status')
        return systemStatusSchema.parse(data)
    }

    async getHealthTrend(since?: string): Promise<HealthTrendPage> {
        const { data } = await this.http.get('/api/system/trend', {
            params: since === undefined ? undefined : { since },
        })
        return healthTrendPageSchema.parse(data)
    }

    async getServiceLog({
        service,
        since,
    }: ServiceLogRequest): Promise<ServiceLogSnapshot> {
        const { data } = await this.http.get(`/api/system/logs/${service}`, {
            params: since === undefined ? undefined : { since },
            timeout: SERVICE_LOG_TIMEOUT_MS,
        })
        return serviceLogSnapshotSchema.parse(data)
    }

    /** Runs on this WebSocket only, and ends with it. */
    async tailServiceLog(
        request: ServiceLogRequest,
        listener: ServiceLogTailListener
    ): Promise<ServiceLogTail> {
        const ws = this.ws
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            throw new ApiError(
                serviceLogErrorCode.tailNeedsLan,
                'Live tail needs the Home network.'
            )
        }
        const requestId = crypto.randomUUID()
        const message = clientWsMessageSchema.parse({
            type: 'tailServiceLog',
            requestId,
            ...request,
        })
        const snapshot = await new Promise<ServiceLogSnapshot>(
            (resolve, reject) => {
                const timer = setTimeout(() => {
                    this.tailsStarting.delete(requestId)
                    this.sendTailEnd(requestId)
                    reject(new Error('Service log tail timed out'))
                }, SERVICE_LOG_TIMEOUT_MS)
                this.tailsStarting.set(requestId, {
                    listener,
                    resolve,
                    reject,
                    timer,
                })
                ws.send(JSON.stringify(message))
            }
        )
        return {
            snapshot,
            close: () => {
                if (!this.tails.delete(requestId)) return
                this.sendTailEnd(requestId)
                listener.onEnd('closed')
            },
        }
    }

    async installRelease(
        platformVersion?: string
    ): Promise<ApplyUpdateResponse> {
        const { data } = await this.http.post(
            '/api/updates/apply',
            platformVersion === undefined ? undefined : { platformVersion }
        )
        return applyUpdateResponseSchema.parse(data)
    }

    async rollbackRelease(): Promise<ApplyUpdateResponse> {
        const { data } = await this.http.post('/api/updates/rollback')
        return applyUpdateResponseSchema.parse(data)
    }

    async switchReleaseChannel(
        channel: ReleaseChannel
    ): Promise<SwitchReleaseChannelResponse> {
        const body = switchReleaseChannelRequestSchema.parse({ channel })
        const { data } = await this.http.post('/api/updates/channel', body)
        return switchReleaseChannelResponseSchema.parse(data)
    }

    async inviteMember(email: string): Promise<HouseholdMember> {
        const body = inviteMemberRequestSchema.parse({ email })
        const { data } = await this.http.post('/api/members', body)
        return householdMemberSchema.parse(data)
    }

    async removeMember(memberId: string): Promise<void> {
        await this.http.delete(`/api/members/${encodeURIComponent(memberId)}`)
    }

    async listAccessClients(): Promise<AccessClient[]> {
        const { data } = await this.http.get('/api/access-clients')
        return accessClientsResponseSchema.parse(data).accessClients
    }

    async revokeAccessClient(accessClientId: string): Promise<void> {
        await this.http.delete(
            `/api/access-clients/${encodeURIComponent(accessClientId)}`
        )
    }

    async listAccessClientApprovals(): Promise<AccessClientApproval[]> {
        const { data } = await this.http.get('/api/access-client-approvals')
        return accessClientApprovalsResponseSchema.parse(data).approvals
    }

    async decideAccessClientApproval(
        approvalId: string,
        decision: AccessClientApprovalDecision
    ): Promise<AccessClientApproval> {
        const body = decideAccessClientApprovalRequestSchema.parse({ decision })
        const { data } = await this.http.post(
            `/api/access-client-approvals/${encodeURIComponent(approvalId)}`,
            body
        )
        return decideAccessClientApprovalResponseSchema.parse(data).approval
    }

    async revokeCurrentAccessClient(): Promise<void> {
        await this.http.delete('/api/access-clients/current')
    }

    async leaveHome(): Promise<void> {
        await this.http.post('/api/members/leave')
    }

    /**
     * Holds the response only until this promise settles. Nothing is written
     * to localStorage, IndexedDB, or a service worker.
     */
    async getHomeMeterDesignation(): Promise<HomeMeterDesignation | null> {
        return await this.requestDesignation({
            type: 'getHomeMeterDesignation',
        })
    }

    async designateHomeMeter(
        selection: HomeMeterDesignationSelection
    ): Promise<HomeMeterDesignation> {
        const designation = await this.requestDesignation({
            type: 'designateHomeMeter',
            ...selection,
        })
        if (!designation) {
            throw new Error('Home meter designation was not saved')
        }
        return designation
    }

    async queryHistory(query: HistoryQuery): Promise<HistoryQueryRead> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error('WebSocket not connected')
        }
        const requestId = crypto.randomUUID()
        const message = clientWsMessageSchema.parse({
            type: 'historyQuery',
            requestId,
            ...query,
        })
        return await new Promise<HistoryQueryRead>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.historyPending.delete(requestId)
                reject(new Error('History query timed out'))
            }, this.commandTimeoutMs)
            this.historyPending.set(requestId, { resolve, reject, timer })
            this.ws?.send(JSON.stringify(message))
        })
    }

    async sendCommand(cmd: DeviceCommand): Promise<CommandResult> {
        const requestId = crypto.randomUUID()

        // Prefer WebSocket command path when connected; fall back to REST.
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            return await this.sendViaWs(requestId, cmd)
        }

        const { data } = await this.http.post<{
            ok: boolean
            outcome?: string
        }>(`/api/devices/${cmd.deviceId}/set`, cmd.payload, {
            headers: { 'x-command-id': requestId },
        })
        return { requestId, ok: data.ok, outcome: data.outcome }
    }

    subscribeEvents(cb: (event: DeviceEvent) => void): () => void {
        this.listeners.add(cb)
        return () => {
            this.listeners.delete(cb)
        }
    }

    subscribeSocket(cb: (socket: LanSocket) => void): () => void {
        this.socketListeners.add(cb)
        if (this.socket) cb(this.socket)
        return () => {
            this.socketListeners.delete(cb)
        }
    }

    private setSocket(socket: LanSocket): void {
        if (this.socket === socket) return
        this.socket = socket
        for (const listener of this.socketListeners) listener(socket)
    }

    requestCapabilitySnapshot(): void {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error('WebSocket not connected')
        }
        this.ws.send(JSON.stringify({ type: 'requestCapabilitySnapshot' }))
    }

    private requestDesignation(message: {
        type: 'getHomeMeterDesignation' | 'designateHomeMeter'
        powerCapabilityId?: string | null
        importedEnergyCapabilityId?: string | null
        exportedEnergyCapabilityId?: string | null
    }): Promise<HomeMeterDesignation | null> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error('WebSocket not connected')
        }
        const requestId = crypto.randomUUID()
        const payload = clientWsMessageSchema.parse({
            ...message,
            requestId,
        })
        return new Promise<HomeMeterDesignation | null>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.designationPending.delete(requestId)
                reject(new Error('Home meter designation timed out'))
            }, this.commandTimeoutMs)
            this.designationPending.set(requestId, { resolve, reject, timer })
            this.ws?.send(JSON.stringify(payload))
        })
    }

    private sendTailEnd(requestId: string): void {
        if (this.ws?.readyState !== WebSocket.OPEN) return
        this.ws.send(
            JSON.stringify(
                clientWsMessageSchema.parse({
                    type: 'endServiceLogTail',
                    requestId,
                })
            )
        )
    }

    private handleTailEvent(event: ServiceLogTailEvent): void {
        if (event.type === 'serviceLogTailStarted') {
            const starting = this.tailsStarting.get(event.requestId)
            if (!starting) return
            clearTimeout(starting.timer)
            this.tailsStarting.delete(event.requestId)
            this.tails.set(event.requestId, starting.listener)
            starting.resolve({ lines: event.lines, truncated: event.truncated })
            return
        }
        const listener = this.tails.get(event.requestId)
        if (!listener) return
        if (event.type === 'serviceLogLine') {
            listener.onLine(event.line)
            return
        }
        this.tails.delete(event.requestId)
        listener.onEnd(event.reason)
    }

    /** Every tail ends with the WebSocket it runs on. */
    private endTails(reason: ServiceLogTailEndReason): void {
        for (const [, starting] of this.tailsStarting) {
            clearTimeout(starting.timer)
            starting.reject(
                new ApiError(
                    serviceLogErrorCode.tailNeedsLan,
                    'Live tail needs the Home network.'
                )
            )
        }
        this.tailsStarting.clear()
        const ended = [...this.tails.values()]
        this.tails.clear()
        for (const listener of ended) listener.onEnd(reason)
    }

    private async sendViaWs(
        requestId: string,
        cmd: DeviceCommand
    ): Promise<CommandResult> {
        const message = clientWsMessageSchema.parse({
            type: 'command',
            requestId,
            deviceId: cmd.deviceId,
            payload: cmd.payload,
        })

        return await new Promise<CommandResult>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId)
                reject(new Error('Command timed out'))
            }, this.commandTimeoutMs)

            this.pending.set(requestId, { resolve, reject, timer })
            if (this.ws) {
                this.ws.send(JSON.stringify(message))
            } else {
                reject(new Error('WebSocket not connected'))
            }
        })
    }

    private async socketUrl(wsUrl: string): Promise<string> {
        // Browsers cannot set headers on a WebSocket, so its credential
        // rides in the query.
        if (!this.localSession) return wsUrl
        const session = await this.localSession.session()
        return `${wsUrl}?session=${encodeURIComponent(session)}`
    }

    private async openSocket(): Promise<void> {
        const wsUrl = toWsUrl(this.baseUrl)
        if (isMixedContentUrl(this.baseUrl) || isMixedContentUrl(wsUrl)) {
            return
        }
        const url = await this.socketUrl(wsUrl)

        return await new Promise((resolve, reject) => {
            const ws = new WebSocket(url)
            this.ws = ws

            const onOpen = () => {
                this.reconnectAttempt = 0
                cleanup()
                this.setSocket('open')
                resolve()
            }
            const onError = () => {
                cleanup()
                // The upgrade may have been refused for a stale Local
                // session; the next attempt opens a new one.
                this.localSession?.invalidate()
                reject(new Error('WebSocket connection failed'))
            }
            const cleanup = () => {
                ws.removeEventListener('open', onOpen)
                ws.removeEventListener('error', onError)
            }

            ws.addEventListener('open', onOpen)
            ws.addEventListener('error', onError)
            ws.addEventListener('message', (ev) => this.handleMessage(ev))
            ws.addEventListener('close', () => this.handleClose())
        })
    }

    private handleMessage(ev: MessageEvent): void {
        let raw: unknown
        try {
            raw = JSON.parse(String(ev.data))
        } catch {
            return
        }

        const tail = serviceLogTailEventSchema.safeParse(raw)
        if (tail.success) {
            this.handleTailEvent(tail.data)
            return
        }

        const history = historyQueryReadSchema.safeParse(raw)
        if (history.success) {
            const pending = this.historyPending.get(history.data.requestId)
            if (pending) {
                clearTimeout(pending.timer)
                this.historyPending.delete(history.data.requestId)
                pending.resolve(history.data)
            }
            return
        }

        const designation = homeMeterDesignationResultSchema.safeParse(raw)
        if (designation.success) {
            const pending = this.designationPending.get(
                designation.data.requestId
            )
            if (pending) {
                clearTimeout(pending.timer)
                this.designationPending.delete(designation.data.requestId)
                pending.resolve(designation.data.designation)
            }
            return
        }

        const parsed = deviceEventSchema.safeParse(raw)
        if (!parsed.success) {
            return
        }

        const event = parsed.data
        if (event.type === 'commandResult') {
            const starting = this.tailsStarting.get(event.requestId)
            if (starting && !event.ok) {
                clearTimeout(starting.timer)
                this.tailsStarting.delete(event.requestId)
                starting.reject(
                    refusal(event.error, 'The Service log tail was refused')
                )
                return
            }
            const designationPending = this.designationPending.get(
                event.requestId
            )
            if (designationPending && !event.ok) {
                clearTimeout(designationPending.timer)
                this.designationPending.delete(event.requestId)
                designationPending.reject(
                    refusal(event.error, 'Home meter designation failed')
                )
                return
            }
            const historyPending = this.historyPending.get(event.requestId)
            if (historyPending && !event.ok) {
                clearTimeout(historyPending.timer)
                this.historyPending.delete(event.requestId)
                historyPending.reject(
                    refusal(event.error, 'History query failed')
                )
                return
            }
            const pending = this.pending.get(event.requestId)
            if (pending) {
                clearTimeout(pending.timer)
                this.pending.delete(event.requestId)
                pending.resolve({
                    requestId: event.requestId,
                    ok: event.ok,
                    outcome: event.outcome,
                    error: event.error,
                })
            }
        }

        for (const listener of this.listeners) {
            listener(event)
        }
    }

    private handleClose(): void {
        this.ws = null
        this.endTails('lanLost')
        if (this.intentionalClose) return
        this.setSocket('dropped')

        const delay = Math.min(
            this.reconnectBaseMs * 2 ** this.reconnectAttempt,
            this.reconnectMaxMs
        )
        this.reconnectAttempt++
        this.reconnectTimer = setTimeout(() => {
            void this.openSocket().catch(() => {
                // handleClose will schedule another attempt
            })
        }, delay)
    }
}
