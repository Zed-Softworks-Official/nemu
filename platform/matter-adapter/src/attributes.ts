export type AttributeSnapshot = Readonly<Record<string, unknown>>

export type NodeId = string

export function attributeKey(
    endpoint: number,
    cluster: number,
    attribute: number
): string {
    return `${endpoint}/${cluster}/${attribute}`
}
