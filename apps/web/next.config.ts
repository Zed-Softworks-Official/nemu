import './src/env'
import type { NextConfig } from 'next'

const config: NextConfig = {
    allowedDevOrigins: ['nemu.local', '*.nemu.local'],
    transpilePackages: ['@nemu/ui', '@nemu/assets'],
    async rewrites() {
        return {
            beforeFiles: [
                {
                    source: '/',
                    has: [{ type: 'host', value: 'get.nemu.sh' }],
                    destination: '/install.sh',
                },
            ],
        }
    },
}

export default config
