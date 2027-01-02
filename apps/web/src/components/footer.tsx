import { Button } from '@nemu/ui/components/button'
import Link from 'next/link'
import { GitHubIcon } from '~/components/landing/github-icon'

const githubHref = 'https://github.com/Zed-Softworks-Official/nemu'

export function Footer() {
    return (
        <footer className="border-border border-t">
            <div className="mx-auto flex max-w-6xl flex-col gap-6 px-5 py-8 sm:flex-row sm:items-center sm:justify-between sm:px-8">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-6">
                    <p className="text-muted-foreground text-sm">
                        &copy; {new Date().getFullYear()}{' '}
                        <Link
                            href="https://zedsoftworks.dev"
                            rel="noopener noreferrer"
                            target="_blank"
                        >
                            Zed Softworks
                        </Link>
                        {'. '}
                        Open source under Apache-2.0.
                    </p>
                </div>
                <div className="not-typeset flex flex-wrap items-center gap-1">
                    <Button asChild size="sm" variant="ghost">
                        <Link
                            href={githubHref}
                            rel="noopener noreferrer"
                            target="_blank"
                        >
                            <GitHubIcon
                                className="size-4"
                                data-icon="inline-start"
                            />
                            GitHub
                        </Link>
                    </Button>
                    <Button asChild size="sm" variant="ghost">
                        <Link href="/pricing">Pricing</Link>
                    </Button>
                    <Button asChild size="sm" variant="ghost">
                        <Link href="/#waitlist">Waitlist</Link>
                    </Button>
                </div>
            </div>
        </footer>
    )
}
