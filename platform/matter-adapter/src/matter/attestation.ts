export interface Finding {
    level: 'error' | 'warning' | 'info'
    type: string
    message: string
}

const TEST_CERTIFICATE_FINDINGS = new Set([
    'CertificationTypeTest',
    'TrustedAsTestCertificate',
])

export type AttestationDecision =
    | { accept: true }
    | { accept: false; reason: string }

export function attestationDecision(
    findings: readonly Finding[],
    allowTestCertificates: boolean
): AttestationDecision {
    if (allowTestCertificates) return { accept: true }
    const refused = findings.find(
        (finding) =>
            finding.level === 'error' ||
            TEST_CERTIFICATE_FINDINGS.has(finding.type)
    )
    return refused
        ? {
              accept: false,
              reason: `device attestation failed: ${refused.type}: ${refused.message}`,
          }
        : { accept: true }
}
