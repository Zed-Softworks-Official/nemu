export function LandingHeading({
    as: Heading = 'h2',
    first,
    second,
}: {
    as?: 'h1' | 'h2'
    first: string
    second: string
}) {
    return (
        <Heading className="mt-0 font-semibold text-4xl text-foreground leading-tight tracking-tight sm:text-5xl">
            {first} <span className="inline-block text-primary">{second}</span>
        </Heading>
    )
}
