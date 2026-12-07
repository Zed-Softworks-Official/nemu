interface ImportMeta {
    glob(pattern: string): Record<string, () => Promise<unknown>>
    glob(
        patterns: string | string[],
        options: { query: '?raw'; import: 'default'; eager: true }
    ): Record<string, string>
}
