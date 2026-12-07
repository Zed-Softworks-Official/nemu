import './src/env'
import type { NextConfig } from 'next'

const config: NextConfig = {
    allowedDevOrigins: ['nemu.local', '*.nemu.local'],
    transpilePackages: ['@nemu/ui', '@nemu/assets'],
}

export default config
