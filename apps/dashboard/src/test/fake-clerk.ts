const clerk = { signOut: async () => {} }

export const useClerk = () => clerk

export const useUser = () => ({
    isLoaded: true,
    user: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        fullName: 'Ada Lovelace',
        imageUrl: '',
    },
})

export const useAuth = () => ({
    isLoaded: true,
    isSignedIn: true,
    getToken,
    sessionId: 'session',
    orgId: null,
    orgRole: null,
    sessionClaims: null,
})

const getToken = async () => 'token'
