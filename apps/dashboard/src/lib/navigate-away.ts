/** A top-level navigation, which may leave this dashboard's origin. */
export function navigateAway(url: string): void {
    window.location.assign(url)
}
