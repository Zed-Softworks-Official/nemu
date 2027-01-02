export type UsageOperation =
    | 'relayRequests'
    | 'relayResponses'
    | 'relayPushes'
    | 'relayReads'
    | 'relayAcknowledgements'
    | 'backupUploads'
    | 'backupDownloadsOffered'
    | 'backupDownloads'

export type RateTable = {
    version: string
    sources: string[]
    usdPer: {
        functionCall: number
        databaseIoByte: number
        egressByte: number
        fileStorageByteMonth: number
    }
    perOperation: Record<
        UsageOperation,
        { functionCalls: number; databaseIoBytes: number }
    >
    databaseIoPerRelayByte: number
    monthlyFixed: Array<{ name: string; usd: number }>
    payment: { share: number; usdEach: number }
}

const GB = 1_000_000_000

export const RATE_TABLES: readonly [RateTable, ...RateTable[]] = [
    {
        version: '2027-01-01',
        sources: [
            'https://www.convex.dev/pricing',
            'https://vercel.com/pricing',
            'https://polar.sh/docs/merchant-of-record/fees',
        ],
        usdPer: {
            functionCall: 2 / 1_000_000,
            databaseIoByte: 0.2 / GB,
            egressByte: 0.12 / GB,
            fileStorageByteMonth: 0.03 / GB,
        },
        perOperation: {
            relayRequests: { functionCalls: 2, databaseIoBytes: 6_300 },
            relayResponses: { functionCalls: 2, databaseIoBytes: 2_900 },
            relayPushes: { functionCalls: 1, databaseIoBytes: 3_500 },
            relayReads: { functionCalls: 1, databaseIoBytes: 900 },
            relayAcknowledgements: {
                functionCalls: 1,
                databaseIoBytes: 1_500,
            },
            backupUploads: { functionCalls: 3, databaseIoBytes: 8_700 },
            backupDownloadsOffered: {
                functionCalls: 1,
                databaseIoBytes: 6_000,
            },
            backupDownloads: { functionCalls: 2, databaseIoBytes: 5_600 },
        },
        databaseIoPerRelayByte: 4,
        monthlyFixed: [
            { name: 'Convex Professional, 1 developer', usd: 25 },
            { name: 'Vercel Pro, 1 seat', usd: 20 },
        ],
        payment: { share: 0.05, usdEach: 0.5 },
    },
]
