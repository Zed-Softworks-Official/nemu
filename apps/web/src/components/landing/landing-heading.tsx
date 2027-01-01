export function LandingHeading({
    first,
    second,
}: {
    first: string
    second: string
}) {
    return (
        <h2 className="mt-0 font-semibold text-4xl text-foreground leading-tight tracking-tight sm:text-5xl">
            {first} <span className="inline-block text-primary">{second}</span>
        </h2>
    )
}
