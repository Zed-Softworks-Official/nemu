const EXPO_PUSH_API = 'https://exp.host/--/api/v2/push'

export const MAX_PUSHES_PER_REQUEST = 100

export const ANDROID_CHANNEL = 'controller-health'

export type ExpoPush = {
    to: string
    title: string
    body: string
    sound: 'default'
    priority: 'high'
    channelId: typeof ANDROID_CHANNEL
    data: { registrationId: string }
}

type Answer = { status: 'ok'; id?: string } | { status: 'error'; code: string }

export type ExpoReply<T> =
    | { kind: 'answered'; answers: T }
    | { kind: 'unavailable' }
    | { kind: 'refused'; status: number }

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

function parseAnswer(value: unknown): Answer {
    if (!isRecord(value)) return { status: 'error', code: 'unreadable' }
    if (value.status === 'ok') {
        return typeof value.id === 'string'
            ? { status: 'ok', id: value.id }
            : { status: 'ok' }
    }
    const { details } = value
    return {
        status: 'error',
        code:
            isRecord(details) && typeof details.error === 'string'
                ? details.error
                : 'unknown',
    }
}

async function post(path: string, body: unknown): Promise<ExpoReply<unknown>> {
    const accessToken = process.env.EXPO_ACCESS_TOKEN
    let response: Response
    try {
        response = await fetch(`${EXPO_PUSH_API}${path}`, {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                ...(accessToken
                    ? { Authorization: `Bearer ${accessToken}` }
                    : {}),
            },
            body: JSON.stringify(body),
        })
    } catch {
        return { kind: 'unavailable' }
    }
    if (response.status === 429 || response.status >= 500) {
        return { kind: 'unavailable' }
    }
    const reply: unknown = await response.json().catch(() => null)
    return response.ok && isRecord(reply) && reply.data !== undefined
        ? { kind: 'answered', answers: reply.data }
        : { kind: 'refused', status: response.status }
}

export async function sendPushes(
    pushes: ExpoPush[]
): Promise<ExpoReply<Answer[]>> {
    const reply = await post('/send', pushes)
    if (reply.kind !== 'answered') return reply
    const answers = Array.isArray(reply.answers) ? reply.answers : []
    return {
        kind: 'answered',
        answers: pushes.map((_, index) => parseAnswer(answers[index])),
    }
}

export async function readReceipts(
    ticketIds: string[]
): Promise<ExpoReply<Map<string, Answer>>> {
    const reply = await post('/getReceipts', { ids: ticketIds })
    if (reply.kind !== 'answered') return reply
    return {
        kind: 'answered',
        answers: new Map(
            Object.entries(isRecord(reply.answers) ? reply.answers : {}).map(
                ([id, receipt]) => [id, parseAnswer(receipt)]
            )
        ),
    }
}
