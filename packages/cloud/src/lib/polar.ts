import { z } from 'zod'

const API_VERSION = '2026-10'
const PAGE = 100
const DEFAULT_RETRY_MS = 60_000

export class PolarError extends Error {
    constructor(
        message: string,
        readonly status: number | null = null,
        readonly retryAfterMs: number | null = null,
        readonly refusedFields: string[] = []
    ) {
        super(message)
    }
}

const instant = z
    .string()
    .transform((text) => Date.parse(text))
    .refine((ms) => !Number.isNaN(ms))

const product = z.object({
    id: z.string(),
    metadata: z.record(z.string(), z.unknown()),
    visibility: z.string(),
    is_archived: z.boolean(),
    recurring_interval: z.string().nullable(),
    recurring_interval_count: z.number().nullable(),
    prices: z.array(
        z.object({
            amount_type: z.string(),
            price_currency: z.string().optional(),
            price_amount: z.number().optional(),
            is_archived: z.boolean(),
        })
    ),
})

const subscription = z.object({
    id: z.string(),
    status: z.string(),
    current_period_end: instant,
    cancel_at_period_end: z.boolean(),
    ends_at: instant.nullable(),
    pending_update: z
        .object({ applies_at: instant, product_id: z.string().nullable() })
        .nullable(),
    customer: z.object({ external_id: z.string().nullish() }),
    product,
})

const customer = z.object({
    id: z.string(),
    email: z.string().nullish(),
    external_id: z.string().nullish(),
})

const page = z.object({
    items: z.array(z.unknown()),
    pagination: z.object({ max_page: z.number() }),
})

export type PolarProduct = z.infer<typeof product>
export type PolarSubscription = z.infer<typeof subscription>
export type PolarCustomer = z.infer<typeof customer>

export type SubscriptionUpdate =
    | {
          product_id: string
          proration_behavior: 'invoice' | 'next_period'
      }
    | { cancel_at_period_end: boolean }
    | { pending_update: null }

const LIVE_STATUSES = ['active', 'trialing', 'past_due']

export const isLive = ({ status }: PolarSubscription): boolean =>
    LIVE_STATUSES.includes(status)

export const hasPolar = (): boolean => Boolean(process.env.POLAR_ACCESS_TOKEN)

function apiUrl(): string {
    switch (process.env.POLAR_SERVER) {
        case 'production':
            return 'https://api.polar.sh/v1'
        case 'sandbox':
            return 'https://sandbox-api.polar.sh/v1'
        default:
            throw new PolarError('POLAR_SERVER is not sandbox or production')
    }
}

const refusalBody = z.object({
    error: z.string(),
    detail: z
        .union([z.string(), z.array(z.object({ loc: z.array(z.unknown()) }))])
        .optional(),
})

async function refusal(response: Response): Promise<PolarError> {
    const { data } = refusalBody.safeParse(
        await response.json().catch(() => null)
    )
    const seconds = Number(response.headers.get('Retry-After') ?? Number.NaN)
    const retryAfterMs = Number.isFinite(seconds)
        ? seconds * 1000
        : DEFAULT_RETRY_MS
    return new PolarError(
        `Polar answered ${[response.status, data?.error].filter(Boolean).join(' ')}`,
        response.status,
        response.status === 429 ? retryAfterMs : null,
        Array.isArray(data?.detail)
            ? data.detail.map(({ loc }) => loc.join('.'))
            : []
    )
}

async function call(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: Record<string, unknown>
): Promise<unknown> {
    const url = `${apiUrl()}${path}`
    const token = process.env.POLAR_ACCESS_TOKEN
    if (!token) throw new PolarError('POLAR_ACCESS_TOKEN is not set')
    let response: Response
    try {
        response = await fetch(url, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                'Polar-Version': API_VERSION,
                ...(body ? { 'Content-Type': 'application/json' } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
        })
    } catch {
        throw new PolarError('Polar did not answer')
    }
    if (!response.ok) throw await refusal(response)
    return response.status === 204 ? null : await response.json()
}

function parsed<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
    const result = schema.safeParse(value)
    if (result.success) return result.data
    const fields = result.error.issues.map(({ path }) => path.join('.'))
    throw new PolarError(
        `Polar sent an unexpected ${what}: ${[...new Set(fields)].join(', ')}`
    )
}

async function listed<T>(
    schema: z.ZodType<T>,
    path: string,
    filters: Array<[string, string]>
): Promise<T[]> {
    const items: T[] = []
    for (let number = 1; ; number += 1) {
        const query = new URLSearchParams([
            ...filters,
            ['limit', String(PAGE)],
            ['page', String(number)],
        ])
        const found = parsed(
            page,
            await call('GET', `${path}?${query}`),
            'page'
        )
        for (const item of found.items) {
            items.push(parsed(schema, item, 'list item'))
        }
        if (number >= found.pagination.max_page) return items
    }
}

async function orNull<T>(work: Promise<T>): Promise<T | null> {
    try {
        return await work
    } catch (error) {
        if (error instanceof PolarError && error.status === 404) return null
        throw error
    }
}

const live = LIVE_STATUSES.map((status): [string, string] => ['status', status])

export async function recurringProducts(): Promise<PolarProduct[]> {
    return await listed(product, '/products/', [['is_recurring', 'true']])
}

export async function getProduct(id: string): Promise<PolarProduct> {
    return parsed(
        product,
        await call('GET', `/products/${encodeURIComponent(id)}`),
        'product'
    )
}

export async function liveSubscriptionsOf(
    accountId: string
): Promise<PolarSubscription[]> {
    const found = await listed(subscription, '/subscriptions/', [
        ['external_customer_id', accountId],
        ...live,
    ])
    return found.filter(({ customer }) => customer.external_id === accountId)
}

export async function liveSubscriptionsTo(
    products: PolarProduct[]
): Promise<PolarSubscription[]> {
    if (products.length === 0) return []
    return await listed(subscription, '/subscriptions/', [
        ...products.map(({ id }): [string, string] => ['product_id', id]),
        ...live,
    ])
}

export async function updateSubscription(
    id: string,
    update: SubscriptionUpdate
): Promise<PolarSubscription> {
    return parsed(
        subscription,
        await call('PATCH', `/subscriptions/${encodeURIComponent(id)}`, update),
        'subscription'
    )
}

export async function revokeSubscription(
    id: string
): Promise<PolarSubscription> {
    return parsed(
        subscription,
        await call('DELETE', `/subscriptions/${encodeURIComponent(id)}`),
        'subscription'
    )
}

export async function customerOf(
    accountId: string
): Promise<PolarCustomer | null> {
    const found = await orNull(
        call('GET', `/customers/external/${encodeURIComponent(accountId)}`)
    )
    return found === null ? null : parsed(customer, found, 'customer')
}

export async function customerWithEmail(
    email: string
): Promise<PolarCustomer | null> {
    const found = await listed(customer, '/customers/', [['email', email]])
    return found.find((one) => one.email?.toLowerCase() === email) ?? null
}

export async function createCustomer(
    accountId: string,
    email: string
): Promise<PolarCustomer> {
    return parsed(
        customer,
        await call('POST', '/customers/', { email, external_id: accountId }),
        'customer'
    )
}

export async function linkCustomer(
    id: string,
    accountId: string
): Promise<PolarCustomer> {
    return parsed(
        customer,
        await call('PATCH', `/customers/${encodeURIComponent(id)}`, {
            external_id: accountId,
        }),
        'customer'
    )
}

export async function deleteCustomerOf(accountId: string): Promise<void> {
    await orNull(
        call(
            'DELETE',
            `/customers/external/${encodeURIComponent(accountId)}?anonymize=true`
        )
    )
}

export async function createCheckout(options: {
    productId: string
    customerId: string
    currency: string
    successUrl: string
    returnUrl: string
}): Promise<string> {
    const session = await call('POST', '/checkouts/', {
        products: [options.productId],
        customer_id: options.customerId,
        currency: options.currency,
        allow_trial: false,
        allow_discount_codes: false,
        success_url: options.successUrl,
        return_url: options.returnUrl,
    })
    return parsed(z.object({ url: z.string() }), session, 'checkout').url
}

export async function createPortalSession(
    customerId: string,
    returnUrl: string
): Promise<string> {
    const session = await call('POST', '/customer-sessions/', {
        customer_id: customerId,
        return_url: returnUrl,
    })
    return parsed(
        z.object({ customer_portal_url: z.string() }),
        session,
        'customer session'
    ).customer_portal_url
}
