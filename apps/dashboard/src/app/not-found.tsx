'use client'

import dizzy from '@nemu/assets/emotes/dizzy.png'
import { pageNotFoundCopy } from '@nemu/controller'
import { Button } from '@nemu/ui/components/button'
import Image from 'next/image'
import Link from 'next/link'

export default function NotFound() {
    return (
        <main className="flex min-h-svh flex-col items-center justify-center bg-background p-6 text-center">
            <Image
                alt=""
                className="mb-8 h-auto w-40"
                height={160}
                src={dizzy}
                width={160}
            />
            <h1 className="font-semibold text-2xl tracking-tight">
                {pageNotFoundCopy.title}
            </h1>
            <p className="mt-3 text-muted-foreground text-sm leading-relaxed">
                {pageNotFoundCopy.description}
            </p>
            <Button asChild className="mt-8">
                <Link href="/">{pageNotFoundCopy.action}</Link>
            </Button>
        </main>
    )
}
