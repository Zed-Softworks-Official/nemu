import { PLAN_CATALOG, type PlanChoice } from '@nemu/protocol/plans'
import { expect, vi } from 'vitest'
import { isRecord } from './values'

export const POLAR_TOKEN = 'polar_oat_test'
export const CLERK_KEY = 'sk_test_clerk'

const DAY = 24 * 60 * 60 * 1000
const PERIOD_DAYS = { month: 30, annual: 365 }

type Json = Record<string, unknown>

export type FakeProduct = Json & {
    id: string
    metadata: Json
    recurring_interval: string | null
    prices: Json[]
}

export type FakeCustomer = {
    id: string
    email: string
    external_id: string | null
    metadata: Json
}

export type FakeSubscription = {
    id: string
    status: string
    customer: FakeCustomer
    product: FakeProduct
    current_period_end: number
    cancel_at_period_end: boolean
    pending_update: { applies_at: string; product_id: string } | null
}

const iso = (ms: number) => new Date(ms).toISOString()

export function nemuProduct(
    { plan, interval }: PlanChoice,
    fields: Json = {}
): FakeProduct {
    const { monthlyCents, annualCents } = PLAN_CATALOG[plan]
    return {
        id: `${plan}-${interval}`,
        metadata: { nemu_plan: plan },
        visibility: 'private',
        is_archived: false,
        recurring_interval: interval === 'month' ? 'month' : 'year',
        recurring_interval_count: 1,
        prices: [
            {
                amount_type: 'fixed',
                price_currency: 'usd',
                price_amount: interval === 'month' ? monthlyCents : annualCents,
                is_archived: false,
            },
        ],
        ...fields,
    }
}

export const otherAppProduct: FakeProduct = {
    ...nemuProduct({ plan: 'whale', interval: 'month' }),
    id: 'other-app',
    metadata: { tier: 'pro' },
}

function refusal(status: number, error: string, detail: unknown = error) {
    return Response.json({ error, detail }, { status })
}

const invalid = (field: string, msg: string) =>
    refusal(422, 'PolarRequestValidationError', [
        { type: 'value_error', loc: ['body', field], msg, input: null },
    ])

const notFound = () => refusal(404, 'ResourceNotFound', 'Not found')

export function fakePolar() {
    const products: FakeProduct[] = [
        nemuProduct({ plan: 'supporter', interval: 'month' }),
        nemuProduct({ plan: 'supporter', interval: 'annual' }),
        nemuProduct({ plan: 'whale', interval: 'month' }),
        nemuProduct({ plan: 'whale', interval: 'annual' }),
        otherAppProduct,
    ]
    const polar = {
        products,
        customers: [] as FakeCustomer[],
        subscriptions: [] as FakeSubscription[],
        clerkEmails: {} as Record<
            string,
            { email: string; verified: boolean } | undefined
        >,
        requests: [] as Array<{ call: string; body: Json | null }>,
        answers: [] as Response[],
        down: false,
        cardDeclined: false,
        staleLists: false,
        ignoresFilters: false,
        beforeClerk: async () => {},
        beforeList: async () => {},
        calls: (method: string) =>
            polar.requests
                .filter(({ call }) => call.startsWith(`${method} `))
                .map(({ call, body }) => ({
                    path: call.slice(method.length + 1),
                    body,
                })),
        customer(
            accountId: string | null,
            email = `${accountId}@example.com`,
            metadata: Json = accountId ? { nemu_created: 'true' } : {}
        ) {
            const made = {
                id: `customer-${polar.customers.length + 1}`,
                email,
                external_id: accountId,
                metadata,
            }
            polar.customers.push(made)
            return made
        },
        subscribe(
            accountId: string | null,
            choice: PlanChoice | FakeProduct,
            fields: Partial<FakeSubscription> = {}
        ) {
            const product =
                'id' in choice
                    ? choice
                    : nemuProduct(choice, {
                          id: `${choice.plan}-${choice.interval}`,
                      })
            const customer =
                polar.customers.find((one) => one.external_id === accountId) ??
                polar.customer(accountId)
            const made: FakeSubscription = {
                id: `subscription-${polar.subscriptions.length + 1}`,
                status: 'active',
                customer,
                product,
                current_period_end: Date.now() + 30 * DAY,
                cancel_at_period_end: false,
                pending_update: null,
                ...fields,
            }
            polar.subscriptions.push(made)
            return made
        },
    }

    const subscriptionJson = (one: FakeSubscription) => ({
        ...one,
        current_period_end: iso(one.current_period_end),
        ends_at: one.cancel_at_period_end ? iso(one.current_period_end) : null,
    })

    let listed = '[]'

    function list(query: URLSearchParams, items: unknown[]) {
        const limit = Number(query.get('limit'))
        const start = (Number(query.get('page')) - 1) * limit
        return Response.json({
            items: items.slice(start, start + limit),
            pagination: {
                total_count: items.length,
                max_page: Math.ceil(items.length / limit),
            },
        })
    }

    function createCustomer(body: Json) {
        const email = String(body.email)
        if (email.endsWith('.invalid')) {
            return invalid(
                'email',
                `${email} is not a valid email address: The domain name does not accept email.`
            )
        }
        if (polar.customers.some((one) => one.email === email)) {
            return invalid(
                'email',
                'A customer with this email address already exists.'
            )
        }
        if (polar.customers.some((c) => c.external_id === body.external_id)) {
            return invalid(
                'external_id',
                'A customer with this external ID already exists.'
            )
        }
        return Response.json(
            polar.customer(
                String(body.external_id),
                email,
                isRecord(body.metadata) ? body.metadata : {}
            ),
            { status: 201 }
        )
    }

    function changeProduct(one: FakeSubscription, body: Json) {
        const product = polar.products.find(({ id }) => id === body.product_id)
        if (one.cancel_at_period_end || one.status === 'canceled') {
            return refusal(403, 'AlreadyCanceledSubscription')
        }
        if (!product) return invalid('product_id', 'Product does not exist.')
        if (body.proration_behavior === 'next_period') {
            one.pending_update = {
                applies_at: iso(one.current_period_end),
                product_id: product.id,
            }
            return null
        }
        if (polar.cardDeclined) return refusal(402, 'PaymentFailed')
        if (product.recurring_interval !== one.product.recurring_interval) {
            const interval =
                product.recurring_interval === 'year' ? 'annual' : 'month'
            one.current_period_end = Date.now() + PERIOD_DAYS[interval] * DAY
        }
        one.product = product
        one.pending_update = null
        return null
    }

    function update(one: FakeSubscription, body: Json) {
        if ('product_id' in body) return changeProduct(one, body)
        if ('pending_update' in body) {
            if (!one.pending_update) {
                return invalid(
                    'pending_update',
                    'This subscription has no pending update to clear.'
                )
            }
            one.pending_update = null
            return null
        }
        if (body.cancel_at_period_end === one.cancel_at_period_end) {
            return body.cancel_at_period_end
                ? refusal(403, 'AlreadyCanceledSubscription')
                : refusal(409, 'SubscriptionNotScheduledToCancel')
        }
        one.cancel_at_period_end = body.cancel_at_period_end === true
        return null
    }

    function clerk(id: string) {
        const user = polar.clerkEmails[id]
        if (!user) return new Response('', { status: 404 })
        return Response.json({
            id,
            primary_email_address_id: 'email-2',
            email_addresses: [
                {
                    id: 'email-1',
                    email_address: 'old@example.com',
                    verification: { status: 'verified' },
                },
                {
                    id: 'email-2',
                    email_address: user.email,
                    verification: {
                        status: user.verified ? 'verified' : 'unverified',
                    },
                },
            ],
        })
    }

    async function subscriptions(
        method: string,
        id: string,
        query: URLSearchParams,
        body: Json
    ) {
        if (method === 'GET') {
            const all: FakeSubscription[] = polar.staleLists
                ? JSON.parse(listed)
                : polar.subscriptions
            const found = all.filter(
                (one) =>
                    query.getAll('status').includes(one.status) &&
                    (polar.ignoresFilters ||
                        !query.has('external_customer_id') ||
                        query.get('external_customer_id') ===
                            one.customer.external_id) &&
                    (!query.has('product_id') ||
                        query.getAll('product_id').includes(one.product.id))
            )
            const answer = list(query, found.map(subscriptionJson))
            listed = JSON.stringify(polar.subscriptions)
            await polar.beforeList()
            return answer
        }
        const one = polar.subscriptions.find((sub) => sub.id === id)
        if (!one) return notFound()
        if (method === 'DELETE') one.status = 'canceled'
        const refused = method === 'PATCH' ? update(one, body) : null
        return refused ?? Response.json(subscriptionJson(one))
    }

    function externalCustomer(method: string, accountId: string) {
        const index = polar.customers.findIndex(
            (one) => one.external_id === accountId
        )
        if (index < 0) return notFound()
        if (method === 'GET') return Response.json(polar.customers[index])
        for (const one of polar.subscriptions) {
            if (one.customer.external_id === accountId) one.status = 'canceled'
        }
        polar.customers.splice(index, 1)
        return new Response(null, { status: 204 })
    }

    function customers(
        method: string,
        [id = '', accountId = '']: string[],
        query: URLSearchParams,
        body: Json
    ) {
        if (id === 'external') return externalCustomer(method, accountId)
        if (method === 'GET') {
            return list(
                query,
                polar.customers.filter(
                    (one) => one.email === query.get('email')
                )
            )
        }
        if (method === 'POST') return createCustomer(body)
        const one = polar.customers.find((customer) => customer.id === id)
        if (!one) return notFound()
        one.external_id = String(body.external_id)
        return Response.json(one)
    }

    vi.stubEnv('POLAR_ACCESS_TOKEN', POLAR_TOKEN)
    vi.stubEnv('POLAR_SERVER', 'sandbox')
    vi.stubEnv('CLERK_SECRET_KEY', CLERK_KEY)
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
        const url = new URL(input)
        const method = init.method ?? 'GET'
        const headers = new Headers(init.headers)
        const path = decodeURIComponent(url.pathname)
        const body: unknown = init.body ? JSON.parse(String(init.body)) : null
        if (url.origin === 'https://api.clerk.com') {
            expect(headers.get('Authorization')).toBe(`Bearer ${CLERK_KEY}`)
            const answer = clerk(path.replace('/v1/users/', ''))
            await polar.beforeClerk()
            return answer
        }
        expect(url.origin).toBe('https://sandbox-api.polar.sh')
        expect(headers.get('Authorization')).toBe(`Bearer ${POLAR_TOKEN}`)
        expect(headers.get('Polar-Version')).toBe('2026-10')
        const json = isRecord(body) ? body : null
        polar.requests.push({
            call: `${method} ${path}${method === 'DELETE' ? url.search : ''}`,
            body: json,
        })
        if (polar.down) throw new TypeError('fetch failed')
        const answer = polar.answers.shift()
        if (answer) return answer
        const [, , resource, ...rest] = path.split('/')
        switch (resource) {
            case 'products': {
                if (!rest[0]) return list(url.searchParams, polar.products)
                const one = polar.products.find(({ id }) => id === rest[0])
                return one ? Response.json(one) : notFound()
            }
            case 'subscriptions':
                return await subscriptions(
                    method,
                    rest[0] ?? '',
                    url.searchParams,
                    json ?? {}
                )
            case 'customers':
                return customers(method, rest, url.searchParams, json ?? {})
            case 'checkouts':
                return Response.json(
                    { url: 'https://sandbox.polar.sh/checkout/session' },
                    { status: 201 }
                )
            case 'customer-sessions':
                return Response.json(
                    {
                        customer_portal_url:
                            'https://sandbox.polar.sh/nemu/portal?token=t',
                    },
                    { status: 201 }
                )
            default:
                return notFound()
        }
    })
    return polar
}

export type FakePolar = ReturnType<typeof fakePolar>

export const WEBHOOK_KEY = new Uint8Array(32).fill(5)
export const WEBHOOK_SECRET = `whsec_${btoa(String.fromCharCode(...WEBHOOK_KEY))}`

let deliveries = 0

export async function signedRequest(
    sender: 'svix' | 'webhook',
    event: unknown,
    options: {
        timestamp?: number
        key?: Uint8Array<ArrayBuffer>
        signature?: string
    } = {}
): Promise<RequestInit> {
    deliveries += 1
    const id = `msg_${deliveries}`
    const body = JSON.stringify(event)
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000)
    const hmac = await crypto.subtle.importKey(
        'raw',
        options.key ?? WEBHOOK_KEY,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    )
    const mac = await crypto.subtle.sign(
        'HMAC',
        hmac,
        new TextEncoder().encode(`${id}.${timestamp}.${body}`)
    )
    const signature =
        options.signature ??
        `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`
    return {
        method: 'POST',
        headers: {
            [`${sender}-id`]: id,
            [`${sender}-timestamp`]: String(timestamp),
            [`${sender}-signature`]: `v1,bm90LWl0 ${signature}`,
        },
        body,
    }
}
