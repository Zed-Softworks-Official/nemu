// Types for Vite's `import.meta.glob`, which convex-test uses to load the
// Convex function modules in tests, and which the privacy test uses to read
// their source.
interface ImportMeta {
    glob(pattern: string): Record<string, () => Promise<unknown>>
    glob(
        patterns: string | string[],
        options: { query: '?raw'; import: 'default'; eager: true }
    ): Record<string, string>
}
