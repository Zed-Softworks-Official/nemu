'use client'

import {
    STALE_VALUES,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import {
    type AvailableControllerNetwork,
    type ControllerNetworkView,
    canUnplugEthernet,
    controllerNetworkCopy,
    controllerNetworkRefusalCopy,
    forgetWifiConfirmation,
    joinedWifiCopy,
    joinWifiProblemCopy,
    useControllerNetwork,
    useControllerWifiScan,
    wifiChangeCopy,
    wifiRolledBackCopy,
} from '@nemu/controller/controller-network'
import { useUpdates } from '@nemu/controller/updates'
import type { NetworkConnection } from '@nemu/protocol'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import { CircleCheckIcon, RefreshCwIcon, SearchXIcon } from 'lucide-react'
import { type FormEvent, useRef, useState } from 'react'
import {
    LabeledField,
    SelectField,
} from '~/components/automations/form-controls'
import { ConfirmButton } from '~/components/confirm-button'
import { EmptyState, LoadFailed, TryAgain } from '~/components/states'
import { useLastKnown, useLastKnownSession } from '~/lib/use-last-known'
import { useConnected } from '~/lib/use-on-reconnect'

export function ControllerNetworkCard() {
    const { mode } = useController().status
    const connected = useConnected()
    const role = useLastKnownSession()?.role
    const supportAccess = useSupportAccess()
    const view = useControllerNetwork()
    const { network, error, reload, change } = view
    const spoken = useSpokenChange(change)
    const [choosing, setChoosing] = useState(false)
    const panel = useRef<HTMLElement>(null)
    if (change && choosing) setChoosing(false)
    if (network?.available === false) return null

    const stale = !connected || error !== null || change?.silent === true
    const disabled = mode !== 'lan' || stale
    const isOwner = role === 'owner'
    const focusPanel = () => panel.current?.focus()

    return (
        <Card>
            <CardHeader>
                <CardTitle>{controllerNetworkCopy.title}</CardTitle>
            </CardHeader>
            <output className="sr-only">{spoken}</output>
            <CardContent className="space-y-6">
                {supportAccess ? (
                    <Notice
                        description={controllerNetworkCopy.supportAccessDetail}
                        title={controllerNetworkCopy.supportAccessOn}
                        tone="warning"
                    />
                ) : null}
                {network ? (
                    <>
                        {error && connected ? (
                            <Notice
                                action={<TryAgain onClick={reload} />}
                                description={`${STALE_VALUES} ${controllerNetworkRefusalCopy(error)}`}
                                title={controllerNetworkCopy.refreshFailed}
                                tone="destructive"
                            />
                        ) : null}
                        <Connections network={network} stale={stale} />
                        <section
                            aria-label={controllerNetworkCopy.title}
                            className="space-y-4 outline-none empty:hidden"
                            ref={panel}
                            tabIndex={-1}
                        >
                            {change ? (
                                <Notice
                                    {...wifiChangeCopy(change)}
                                    aria-live="off"
                                    busy
                                    className="tabular-nums"
                                />
                            ) : null}
                            <Outcome
                                network={network}
                                stale={stale}
                                view={view}
                            />
                            {role === 'member' ? (
                                <Quiet>
                                    {controllerNetworkCopy.ownersOnly}
                                </Quiet>
                            ) : null}
                            {isOwner && mode === 'relay' ? (
                                <Quiet>
                                    {controllerNetworkCopy.needsHomeNetwork}
                                </Quiet>
                            ) : isOwner && !change ? (
                                choosing ? (
                                    <JoinForm
                                        disabled={disabled}
                                        join={view.join}
                                        onCancel={() => {
                                            setChoosing(false)
                                            focusPanel()
                                        }}
                                        onSend={focusPanel}
                                        title={joinTitle(network)}
                                    />
                                ) : (
                                    <WifiActions
                                        disabled={disabled}
                                        forget={view.forget}
                                        network={network}
                                        onChoose={() => {
                                            setChoosing(true)
                                            focusPanel()
                                        }}
                                        onForgotten={focusPanel}
                                    />
                                )
                            ) : null}
                        </section>
                    </>
                ) : mode === 'offline' ? (
                    <Quiet>
                        {unreachableDetail.nothingLoaded(
                            controllerNetworkCopy.connections
                        )}
                    </Quiet>
                ) : error && connected ? (
                    <LoadFailed
                        error={controllerNetworkRefusalCopy(error)}
                        onRetry={reload}
                        title={controllerNetworkCopy.loadFailed}
                    />
                ) : (
                    <div className="space-y-4">
                        <Skeleton className="h-10 w-full" />
                        <Skeleton className="h-10 w-full" />
                    </div>
                )}
            </CardContent>
        </Card>
    )
}

function useSupportAccess(): boolean {
    const { read } = useUpdates()
    return (
        useLastKnown(
            read.kind === 'read' || read.kind === 'checking'
                ? read.installed.os?.supportAccess === true
                : null
        ) ?? false
    )
}

function useSpokenChange(change: ControllerNetworkView['change']): string {
    const corner = change
        ? [
              change.id,
              change.step,
              change.silent,
              change.overRelay,
              change.secondsLeft > 0,
          ].join()
        : ''
    const [spoken, setSpoken] = useState({ corner: '', words: '' })
    if (spoken.corner !== corner) {
        const copy = change ? wifiChangeCopy(change) : null
        setSpoken({
            corner,
            words: copy ? `${copy.title} ${copy.description}` : '',
        })
    }
    return spoken.words
}

function Quiet({ children }: { children: string }) {
    return (
        <p className="break-words text-muted-foreground text-sm leading-relaxed">
            {children}
        </p>
    )
}

function Connections({
    network,
    stale,
}: {
    network: AvailableControllerNetwork
    stale: boolean
}) {
    const { connections, savedWifi, change } = network
    const savedIsUsed = connections.some(
        (connection) =>
            connection.kind === 'wifi' &&
            connection.connected &&
            connection.ssid === savedWifi?.ssid
    )
    return (
        <div className="space-y-4">
            {stale ? (
                <p className="text-muted-foreground text-xs">Last known</p>
            ) : null}
            <ul className="space-y-4">
                {connections.map((connection) => (
                    <Connection
                        connection={connection}
                        key={connection.interface}
                        stale={stale}
                    />
                ))}
            </ul>
            {savedWifi && !savedIsUsed && !change ? (
                <Quiet>
                    {controllerNetworkCopy.savedNotConnected(savedWifi.ssid)}
                </Quiet>
            ) : null}
        </div>
    )
}

function Connection({
    connection,
    stale,
}: {
    connection: NetworkConnection
    stale: boolean
}) {
    const { kind, connected, addresses } = connection
    const wifi =
        kind === 'wifi' && connected && connection.ssid
            ? [
                  connection.ssid,
                  connection.signal === null
                      ? null
                      : controllerNetworkCopy.signal(connection.signal),
              ]
                  .filter(Boolean)
                  .join(' · ')
            : null
    return (
        <li className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
                <p
                    className={cn(
                        'font-medium text-sm',
                        stale && 'text-muted-foreground'
                    )}
                >
                    {controllerNetworkCopy[kind]}
                </p>
                {wifi ? (
                    <p className="break-words text-muted-foreground text-sm tabular-nums">
                        {wifi}
                    </p>
                ) : null}
                {addresses.map((address) => (
                    <p
                        className="break-all font-mono text-muted-foreground text-xs"
                        key={address}
                    >
                        {address}
                    </p>
                ))}
                {connected && addresses.length === 0 ? (
                    <p className="text-muted-foreground text-xs">
                        {controllerNetworkCopy.noAddress}
                    </p>
                ) : null}
            </div>
            <Badge
                className={cn((stale || !connected) && 'text-muted-foreground')}
                variant={connected && !stale ? 'soft' : 'outline'}
            >
                {connected
                    ? controllerNetworkCopy.connected
                    : controllerNetworkCopy.notConnected}
            </Badge>
        </li>
    )
}

function Outcome({
    network,
    view,
    stale,
}: {
    network: AvailableControllerNetwork
    view: ControllerNetworkView
    stale: boolean
}) {
    if (view.rolledBack) {
        return (
            <Notice
                {...wifiRolledBackCopy(view.rolledBack)}
                action={
                    <Button
                        onClick={view.dismissRolledBack}
                        size="sm"
                        variant="outline"
                    >
                        Dismiss
                    </Button>
                }
                tone="destructive"
            />
        )
    }
    if (stale || !canUnplugEthernet(network)) return null
    const ssid = network.connections
        .filter(({ connected }) => connected)
        .map((connection) =>
            connection.kind === 'wifi' ? connection.ssid : null
        )
        .find(Boolean)
    return ssid ? (
        <Notice {...joinedWifiCopy(ssid)} icon={CircleCheckIcon} />
    ) : null
}

function joinTitle({ savedWifi }: AvailableControllerNetwork): string {
    return savedWifi ? controllerNetworkCopy.change : controllerNetworkCopy.join
}

function WifiActions({
    network,
    disabled,
    forget,
    onChoose,
    onForgotten,
}: {
    network: AvailableControllerNetwork
    disabled: boolean
    forget: ControllerNetworkView['forget']
    onChoose: () => void
    onForgotten: () => void
}) {
    const { savedWifi, connections } = network
    const hasWifi = connections.some(({ kind }) => kind === 'wifi')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)

    async function forgetWifi() {
        setBusy(true)
        setError(null)
        try {
            await forget()
            onForgotten()
        } catch (cause) {
            setError(cause)
        } finally {
            setBusy(false)
        }
    }

    return (
        <>
            <div className="flex flex-wrap gap-2">
                {hasWifi ? (
                    <Button
                        disabled={disabled || busy}
                        onClick={onChoose}
                        size="sm"
                        variant="outline"
                    >
                        {joinTitle(network)}
                    </Button>
                ) : null}
                {savedWifi?.canForget ? (
                    <ConfirmButton
                        busy={busy}
                        confirmation={forgetWifiConfirmation(savedWifi.ssid)}
                        disabled={disabled}
                        onConfirm={() => void forgetWifi()}
                        variant="ghost"
                    >
                        {forgetWifiConfirmation(savedWifi.ssid).action}
                    </ConfirmButton>
                ) : null}
            </div>
            {savedWifi && !savedWifi.canForget ? (
                <Quiet>{controllerNetworkCopy.onlyConnection}</Quiet>
            ) : null}
            {error ? (
                <Notice
                    description={controllerNetworkRefusalCopy(error)}
                    title={controllerNetworkCopy.forgetFailed}
                    tone="destructive"
                />
            ) : null}
        </>
    )
}

function JoinForm({
    title,
    disabled,
    join,
    onSend,
    onCancel,
}: {
    title: string
    disabled: boolean
    join: ControllerNetworkView['join']
    onSend: () => void
    onCancel: () => void
}) {
    const {
        networks,
        scanning,
        error: scanError,
        scan,
    } = useControllerWifiScan()
    const [ssid, setSsid] = useState('')
    const [password, setPassword] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const chosen = networks?.find((network) => network.ssid === ssid)
    const ready =
        !disabled &&
        !busy &&
        chosen !== undefined &&
        (!chosen.needsPassword || password !== '')

    async function submit(event: FormEvent) {
        event.preventDefault()
        if (!ready) return
        setBusy(true)
        setError(null)
        const sent = join(chosen.needsPassword ? { ssid, password } : { ssid })
        setPassword('')
        onSend()
        try {
            await sent
        } catch (cause) {
            setError(cause)
        } finally {
            setBusy(false)
        }
    }

    const lookAgain = (
        <Button
            busy={scanning}
            className="w-fit"
            disabled={scanning || busy || disabled}
            onClick={scan}
            type="button"
            variant="outline"
        >
            <RefreshCwIcon data-icon="inline-start" />
            {scanning
                ? controllerNetworkCopy.scanning
                : controllerNetworkCopy.scanAgain}
        </Button>
    )

    return (
        <form className="space-y-4" onSubmit={(event) => void submit(event)}>
            <div className="space-y-1">
                <p className="font-medium text-sm">{title}</p>
                <Quiet>{controllerNetworkCopy.joinDetail('browser')}</Quiet>
            </div>
            {scanError ? (
                <Notice
                    action={<TryAgain onClick={scan} />}
                    description={controllerNetworkRefusalCopy(scanError)}
                    title={controllerNetworkCopy.scanFailed}
                    tone="destructive"
                />
            ) : networks?.length === 0 ? (
                <EmptyState
                    action={lookAgain}
                    description={controllerNetworkCopy.noneFoundDetail}
                    icon={SearchXIcon}
                    title={controllerNetworkCopy.noneFound}
                />
            ) : !networks ? (
                lookAgain
            ) : null}
            {networks?.length ? (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="min-w-0 flex-1">
                        <SelectField
                            disabled={busy}
                            label={controllerNetworkCopy.network}
                            onChange={(next) => {
                                setSsid(next)
                                setPassword('')
                            }}
                            options={networks.map((network) => ({
                                value: network.ssid,
                                label: `${network.ssid} · ${controllerNetworkCopy.signal(network.signal)}`,
                            }))}
                            placeholder={controllerNetworkCopy.chooseNetwork}
                            value={chosen ? ssid : ''}
                        />
                    </div>
                    {lookAgain}
                </div>
            ) : null}
            {chosen?.needsPassword ? (
                <LabeledField label={controllerNetworkCopy.password}>
                    {(id) => (
                        <WifiPasswordInput
                            disabled={busy}
                            id={id}
                            onChange={setPassword}
                            value={password}
                        />
                    )}
                </LabeledField>
            ) : null}
            {error ? <Notice {...joinWifiProblemCopy(error)} /> : null}
            <div className="flex flex-wrap gap-2">
                <Button busy={busy} disabled={!ready} type="submit">
                    {busy
                        ? controllerNetworkCopy.joinBusy
                        : controllerNetworkCopy.joinAction}
                </Button>
                <Button
                    disabled={busy}
                    onClick={onCancel}
                    type="button"
                    variant="ghost"
                >
                    Cancel
                </Button>
            </div>
        </form>
    )
}

function WifiPasswordInput({
    id,
    value,
    disabled,
    onChange,
}: {
    id: string
    value: string
    disabled: boolean
    onChange: (value: string) => void
}) {
    return (
        <Input
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            className="[-webkit-text-security:disc]"
            data-1p-ignore
            data-bwignore
            data-form-type="other"
            data-lpignore="true"
            disabled={disabled}
            id={id}
            onChange={(event) => onChange(event.target.value)}
            spellCheck={false}
            type="text"
            value={value}
        />
    )
}
