import { clerkMiddleware } from '@clerk/nextjs/server'
import {
    type NextFetchEvent,
    type NextRequest,
    NextResponse,
} from 'next/server'

const PORTAL_SIGN_IN = 'customer_session_token'

const withClerk = clerkMiddleware()

export default function proxy(request: NextRequest, event: NextFetchEvent) {
    if (!request.nextUrl.searchParams.has(PORTAL_SIGN_IN)) {
        return withClerk(request, event)
    }
    const address = request.nextUrl.clone()
    address.searchParams.delete(PORTAL_SIGN_IN)
    return NextResponse.redirect(address)
}

export const config = {
    matcher: [
        '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
        '/(api|trpc)(.*)',
    ],
}
