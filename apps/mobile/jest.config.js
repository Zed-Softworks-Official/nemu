const { transform } = require('jest-expo/jest-preset')

const { expo } = require('./app.json')

const SOURCE = '\\.[jt]sx?$'
const [babelJest, babelOptions] = transform[SOURCE]

module.exports = {
    preset: 'jest-expo',
    transform: {
        [SOURCE]: [
            babelJest,
            {
                ...babelOptions,
                caller: {
                    ...babelOptions.caller,
                    supportsReactCompiler: expo.experiments.reactCompiler,
                },
            },
        ],
    },
    testMatch: ['<rootDir>/src/**/*.test.ts?(x)'],
    moduleNameMapper: {
        '^~/(.*)$': '<rootDir>/src/$1',
    },
    setupFiles: ['<rootDir>/jest.setup.js'],
    transformIgnorePatterns: [
        'node_modules/(?!(\\.pnpm|(jest-)?react-native|@react-native(-community)?|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|react-navigation|@react-navigation/.*|react-native-svg|lucide-react-native|nativewind|react-native-css|standard-navigation|@nemu/.*|@noble/.*))',
    ],
}
