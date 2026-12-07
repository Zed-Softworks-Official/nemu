import jwks from './controller.jwks.json'

export const CONTROLLER_JWT_ISSUER = 'https://nemu.sh/controller'

export const CONTROLLER_JWT_AUDIENCE = 'nemu-controller'

export const CONTROLLER_JWT_TTL_SECONDS = 60 * 60

export function isControllerIssuer(issuer: string): boolean {
    return issuer === CONTROLLER_JWT_ISSUER
}

export function controllerJwks(): { keys: Array<{ kid?: string }> } {
    return jwks
}

function utf8ToBase64(value: string): string {
    if (typeof btoa === 'function') {
        return btoa(value)
    }
    return Buffer.from(value).toString('base64')
}

export function controllerJwksDataUri(): string {
    return `data:text/plain;charset=utf-8;base64,${utf8ToBase64(
        JSON.stringify(jwks)
    )}`
}

export function controllerJwtKid(): string | undefined {
    return jwks.keys[0]?.kid
}
