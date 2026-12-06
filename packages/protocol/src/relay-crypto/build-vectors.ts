// Builds the shared Relay crypto wire vectors from fixed keys and nonces.
// `vectors.test.ts` checks that this output equals
// `testdata/relay-crypto/vectors.json`, and regenerates the file when run
// with NEMU_WRITE_VECTORS=1. Core's tests rebuild every case from the same
// inputs and must produce the same bytes.

import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToNumberLE, numberToBytesLE } from '@noble/curves/utils.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'

import {
    b64urlEncode,
    concatBytes,
    hexDecode,
    hexEncode,
    lvCat,
    utf8Encode,
} from './bytes.ts'
import {
    signControllerRegistration,
    signControllerSession,
} from './controller-auth.ts'
import { signControllerEncryptionKey } from './controller-encryption-key.ts'
import { deriveControllerId } from './controller-id.ts'
import {
    CpaceInitiator,
    CpaceResponder,
    confirmationTag,
    controllerAssociatedData,
    iskIr,
    type PairingContext,
    type PartyKeys,
    scalarMultVfy,
} from './cpace.ts'
import {
    encodeResponseHeader,
    type RequestHeader,
    type RequestKeys,
    requestDigest,
    type SealedRequest,
    type SealedResponse,
    sealPush,
    sealRequest,
    sealResponseWithNonce,
} from './envelope.ts'
import { type AccessGrant, issueGrant } from './grant.ts'
import { x25519PublicKey } from './hpke.ts'
import {
    type InvitationProjection,
    signInvitationProjection,
} from './invitation.ts'
import {
    encodePairRequestPayload,
    PAIR_REQUEST_PAYLOAD_LABEL,
    PAIRING_START_LABEL,
    type PairingStart,
    type PairRequest,
    pairingStartMessage,
    pairProofMessage,
    type SealedPairRequest,
    sealPairRequest,
    sealPairRequestPayload,
    sealRecoveryToken,
    sealRestoreKey,
    signPairingStart,
} from './local-pairing.ts'
import {
    type MembershipProjection,
    signMembershipProjection,
} from './projection.ts'
import { ed25519PublicKey, ed25519Signer } from './signing.ts'

/** Deterministic 32 bytes for a vector input. */
function seed(name: string): Uint8Array {
    return sha256(utf8Encode(`nemu-relay-vectors/${name}`))
}

/** A CPace scalar with the bits above 252 cleared, as `sample_scalar` does. */
function scalar(name: string): Uint8Array {
    const bytes = seed(name)
    bytes[31] = (bytes[31] ?? 0) & 0x0f
    return bytes
}

function party(name: string) {
    const signingSecret = seed(`${name}/ed25519`)
    const encryptionSecret = seed(`${name}/x25519`)
    return {
        signingSecret: hexEncode(signingSecret),
        signingPublic: hexEncode(ed25519PublicKey(signingSecret)),
        encryptionSecret: hexEncode(encryptionSecret),
        encryptionPublic: hexEncode(x25519PublicKey(encryptionSecret)),
    }
}

type Party = ReturnType<typeof party>

function publicKeys(p: Party): PartyKeys {
    return {
        signingKey: hexDecode(p.signingPublic),
        encryptionKey: hexDecode(p.encryptionPublic),
    }
}

function signer(p: Party) {
    return ed25519Signer(hexDecode(p.signingSecret))
}

function keysJson(keys: RequestKeys) {
    return {
        responseKey: hexEncode(keys.responseKey),
        pushKey: hexEncode(keys.pushKey),
    }
}

/** RFC 9180 appendix A.2.1 (base mode, this suite). */
const HPKE_RFC9180 = {
    info: '4f6465206f6e2061204772656369616e2055726e',
    ikmE: '909a9b35d3dc4713a5e72a4da274b55d3d3821a37e5d099e74a647db583a904b',
    ikmR: '1ac01f181fdf9f352797655161c58b75c656a6cc2716dcb66372da835542e1df',
    skRm: '8057991eef8f1f1af18f4a9491d16a1ce333f695d4db8e38da75975c4478e0fb',
    pkRm: '4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a',
    enc: '1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a',
    encryptions: [
        {
            seq: 0,
            pt: '4265617574792069732074727574682c20747275746820626561757479',
            aad: '436f756e742d30',
            ct: '1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28',
        },
        {
            seq: 1,
            pt: '4265617574792069732074727574682c20747275746820626561757479',
            aad: '436f756e742d31',
            ct: '6b53c051e4199c518de79594e1c4ab18b96f081549d45ce015be002090bb119e85285337cc95ba5f59992dc98c',
        },
        {
            seq: 2,
            pt: '4265617574792069732074727574682c20747275746820626561757479',
            aad: '436f756e742d32',
            ct: '71146bd6795ccc9c49ce25dda112a48f202ad220559502cef1f34271e0cb4b02b4f10ecac6f48c32f878fae86b',
        },
        {
            seq: 4,
            pt: '4265617574792069732074727574682c20747275746820626561757479',
            aad: '436f756e742d34',
            ct: '63357a2aa291f5a4e5f27db6baa2af8cf77427c7c1a909e0b37214dd47db122bb153495ff0b02e9e54a50dbe16',
        },
        {
            seq: 255,
            pt: '4265617574792069732074727574682c20747275746820626561757479',
            aad: '436f756e742d323535',
            ct: '18ab939d63ddec9f6ac2b60d61d36a7375d2070c9b683861110757062c52b8880a5f6b3936da9cd6c23ef2a95c',
        },
        {
            seq: 256,
            pt: '4265617574792069732074727574682c20747275746820626561757479',
            aad: '436f756e742d323536',
            ct: '7a4a13e9ef23978e2c520fd4d2e757514ae160cd0cd05e556ef692370ca53076214c0c40d4c728d6ed9e727a5b',
        },
    ],
    exports: [
        {
            context: '',
            length: 32,
            value: '4bbd6243b8bb54cec311fac9df81841b6fd61f56538a775e7c80a9f40160606e',
        },
        {
            context: '00',
            length: 32,
            value: '8c1df14732580e5501b00f82b10a1647b40713191b7c1240ac80e2b68808ba69',
        },
        {
            context: '54657374436f6e74657874',
            length: 32,
            value: '5acb09211139c43b3090489a9da433e8a30ee7188ba8b0a9a1ccf0c229283e53',
        },
    ],
}

const NON_CANONICAL_POINT =
    '2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c'
const IDENTITY_POINT = '00'.repeat(32)

/** draft-irtf-cfrg-cpace-21 appendix B.3 (ristretto255, SHA-512). */
const CPACE_DRAFT = {
    prs: '50617373776f7264',
    ci: '0b415f696e69746961746f720b425f726573706f6e646572',
    sid: '7e4b4791d6a8ef019b936c79fb7f2c57',
    generatorString:
        '11435061636552697374726574746f3235350850617373776f726464' +
        '00'.repeat(100) +
        '180b415f696e69746961746f720b425f726573706f6e646572107e4b4791d6a8ef019b936c79fb7f2c57',
    generator:
        '222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56',
    ya: 'da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08',
    adA: '414461',
    Ya: 'd6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157',
    yb: 'd2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d',
    adB: '414462',
    Yb: '3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258',
    K: '80b69a8a76457ab6a4d7f887a4bf6b55a2f80ac19c333f917a05fc9887c8b40f',
    iskIr: 'b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447',
    sidOutputIr:
        'bb1c449b35f0ea79a65c209f329a693d475e0ce2387bed9fe4b78f60b2a27c219813fb2cfe175ef40d2222d9261e66da7d78f7c55a303b1b8611dcdfab880c47',
    scalarMult: {
        s: '7cd0e075fa7955ba52c02759a6c90dbbfc10e6d40aea8d283e407d88cf538a05',
        X: '2c3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c',
        result: '7c13645fe790a468f62c39beb7388e541d8405d1ade69d1778c5fe3e7f6b600e',
    },
    invalidPoints: [NON_CANONICAL_POINT, IDENTITY_POINT],
}

/**
 * Ed25519 edge cases where verifiers disagree (small-order and torsion
 * points, non-canonical encodings, cofactored vs cofactorless checks). Core
 * (`verify_strict` plus its key checks) and `signing.ts` must refuse every
 * one of them.
 */
function ed25519EdgeCases() {
    const Point = ed25519.Point
    const L = Point.Fn.ORDER
    const P = Point.Fp.ORDER
    // A point of order 8 (the standard torsion generator encoding).
    const torsion = Point.fromHex(
        'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a'
    )
    const scalar = (name: string) =>
        bytesToNumberLE(sha512(utf8Encode(`ed25519-edge/${name}`))) % L
    const a = scalar('a')
    const publicKey = Point.BASE.multiply(a)
    // The y of a point of large order that has a second, non-canonical
    // encoding (y + p still fits in 255 bits).
    let nonCanonical = ''
    for (let y = 2n; y < 19n && !nonCanonical; y++) {
        try {
            const point = Point.fromBytes(numberToBytesLE(y, 32), false)
            if (!point.isSmallOrder()) {
                nonCanonical = hexEncode(numberToBytesLE(y + P, 32))
            }
        } catch {
            // not on the curve
        }
    }
    // [S]B - [k]A equals R minus a torsion point: a cofactored verifier
    // (noble's default) accepts this, a cofactorless one refuses it.
    const message = utf8Encode('cofactored only')
    const r = scalar('r')
    const rPoint = Point.BASE.multiply(r).add(torsion)
    const rBytes = rPoint.toBytes()
    const k =
        bytesToNumberLE(
            sha512(concatBytes(rBytes, publicKey.toBytes(), message))
        ) % L
    const s = (r + k * a) % L
    return {
        weakSigningKeys: [
            { name: 'the identity', bytes: `01${'00'.repeat(31)}` },
            { name: 'of order 2', bytes: `ec${'ff'.repeat(30)}7f` },
            { name: 'of order 4', bytes: '00'.repeat(32) },
            { name: 'of order 8', bytes: hexEncode(torsion.toBytes()) },
            { name: 'a non-canonical encoding', bytes: nonCanonical },
            {
                name: 'with a torsion part',
                bytes: hexEncode(publicKey.add(torsion).toBytes()),
            },
        ],
        weakEncryptionKeys: [
            { name: 'zero', bytes: '00'.repeat(32) },
            { name: 'one', bytes: `01${'00'.repeat(31)}` },
            {
                name: 'of order 8',
                bytes: 'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
            },
            {
                name: 'of order 8, the other one',
                bytes: '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
            },
            { name: 'p - 1', bytes: `ec${'ff'.repeat(30)}7f` },
            { name: 'p', bytes: `ed${'ff'.repeat(30)}7f` },
            { name: 'p + 1', bytes: `ee${'ff'.repeat(30)}7f` },
        ],
        cofactoredOnly: {
            name: 'R with a torsion part',
            signer: hexEncode(publicKey.toBytes()),
            message: hexEncode(message),
            signature: hexEncode(concatBytes(rBytes, numberToBytesLE(s, 32))),
        },
    }
}

const CONTROLLER_ID = deriveControllerId(
    hexDecode(party('controller').signingPublic)
)
const NOW_MS = 1_800_000_000_000
const IDENTITY_EPOCH = 3

function pairingVectors(controller: Party, accessClient: Party) {
    const sid = seed('pairing/sid').slice(0, 16)
    const code = '482019'
    const ctx: PairingContext = {
        prs: utf8Encode(code),
        controllerId: CONTROLLER_ID,
        sid,
    }
    const initiatorScalar = scalar('pairing/initiator')
    const responderScalar = scalar('pairing/responder')
    const initiator = new CpaceInitiator(
        ctx,
        publicKeys(accessClient),
        initiatorScalar
    )
    const responder = new CpaceResponder(
        ctx,
        publicKeys(controller),
        initiator.message,
        responderScalar
    )
    const outcome = initiator.finish(responder.message)
    responder.confirm(outcome.tagA)

    const wrongCode = new CpaceResponder(
        { ...ctx, prs: utf8Encode('482018') },
        publicKeys(controller),
        initiator.message,
        responderScalar
    )
    const substituted = controllerAssociatedData(publicKeys(accessClient))

    // An Access Client that guessed the wrong code computes its tag from its
    // own view of the run; the Controller must refuse it.
    const guesser = new CpaceInitiator(
        { ...ctx, prs: utf8Encode('000000') },
        publicKeys(accessClient),
        initiatorScalar
    )
    const answer = new CpaceResponder(
        ctx,
        publicKeys(controller),
        guesser.message,
        responderScalar
    ).message
    const guessedK = scalarMultVfy(initiatorScalar, answer.yb)
    if (guessedK === null) throw new Error('unexpected identity')
    const guessedTag = confirmationTag(
        sid,
        iskIr(
            sid,
            guessedK,
            guesser.message.ya,
            guesser.message.adA,
            answer.yb,
            answer.adB
        ),
        guesser.message.ya,
        guesser.message.adA
    )

    return {
        accepted: {
            code,
            controllerId: ctx.controllerId,
            sid: hexEncode(sid),
            initiatorScalar: hexEncode(initiatorScalar),
            responderScalar: hexEncode(responderScalar),
            ya: hexEncode(initiator.message.ya),
            adA: hexEncode(initiator.message.adA),
            yb: hexEncode(responder.message.yb),
            adB: hexEncode(responder.message.adB),
            tagB: hexEncode(responder.message.tagB),
            tagA: hexEncode(outcome.tagA),
            isk: hexEncode(outcome.isk),
        },
        rejections: {
            /** The initiator finishes against these replies. */
            initiator: [
                {
                    name: 'the Controller used a different Pairing code',
                    controllerCode: '482018',
                    yb: hexEncode(wrongCode.message.yb),
                    adB: hexEncode(wrongCode.message.adB),
                    tagB: hexEncode(wrongCode.message.tagB),
                    expectedError: 'confirmation_failed',
                },
                {
                    name: 'the Controller keys were substituted in flight',
                    yb: hexEncode(responder.message.yb),
                    adB: hexEncode(substituted),
                    tagB: hexEncode(responder.message.tagB),
                    expectedError: 'confirmation_failed',
                },
                {
                    name: 'the Controller sent the identity element',
                    yb: IDENTITY_POINT,
                    adB: hexEncode(responder.message.adB),
                    tagB: hexEncode(responder.message.tagB),
                    expectedError: 'invalid_point',
                },
            ],
            /** The responder answers these first messages. */
            responder: [
                {
                    name: 'the Access Client sent the identity element',
                    ya: IDENTITY_POINT,
                    adA: hexEncode(initiator.message.adA),
                    expectedError: 'invalid_point',
                },
                {
                    name: 'the Access Client sent a non-canonical encoding',
                    ya: NON_CANONICAL_POINT,
                    adA: hexEncode(initiator.message.adA),
                    expectedError: 'invalid_point',
                },
                {
                    name: 'the Access Client labelled its keys as a Controller',
                    ya: hexEncode(initiator.message.ya),
                    adA: hexEncode(substituted),
                    expectedError: 'invalid_associated_data',
                },
            ],
            /** The responder answers `ya`/`adA`, then checks `tagA`. */
            confirmation: [
                {
                    name: 'the Access Client used a different Pairing code',
                    ya: hexEncode(guesser.message.ya),
                    adA: hexEncode(guesser.message.adA),
                    tagA: hexEncode(guessedTag),
                    expectedError: 'confirmation_failed',
                },
            ],
        },
    }
}

async function localPairingVectors(
    controller: Party,
    accessClient: Party,
    impostor: Party
) {
    const start: PairingStart = {
        runId: 'run_0001',
        controllerId: CONTROLLER_ID,
        nonce: seed('local-pairing/nonce'),
        signingKey: hexDecode(controller.signingPublic),
        encryptionKey: hexDecode(controller.encryptionPublic),
    }
    const otherRun: PairingStart = {
        ...start,
        nonce: seed('local-pairing/other-nonce'),
    }
    const signed = await signPairingStart(signer(controller), start)
    const startJson = (s: PairingStart) => ({
        runId: s.runId,
        controllerId: s.controllerId,
        nonce: hexEncode(s.nonce),
        signingKey: hexEncode(s.signingKey),
        encryptionKey: hexEncode(s.encryptionKey),
    })

    const request = (label: string): PairRequest => ({
        // Opaque here; the Controller verifies the real Clerk token.
        pairingToken: 'nemu-pairing-token/user_2abc',
        signingKey: hexDecode(accessClient.signingPublic),
        encryptionKey: hexDecode(accessClient.encryptionPublic),
        label,
    })
    const requestVector = async (name: string, label: string) => {
        const r = request(label)
        const ikmE = seed(`local-pairing/ikm/${name}`)
        const proof = await signer(accessClient).sign(
            pairProofMessage(start, r)
        )
        return {
            name,
            pairingToken: r.pairingToken,
            label: r.label,
            ikmE: hexEncode(ikmE),
            proofMessage: hexEncode(pairProofMessage(start, r)),
            proof: hexEncode(proof),
            payload: hexEncode(encodePairRequestPayload(start, r, proof)),
            sealed: await sealPairRequest({
                start,
                request: r,
                accessClientSigner: signer(accessClient),
                ikmE,
            }),
        }
    }

    const base = request('Phone')
    const ikm = seed('local-pairing/ikm/rejection')
    const sealPayload = (payload: Uint8Array, s: PairingStart = start) =>
        sealPairRequestPayload(s, payload, ikm)
    const proofFor = async (
        r: PairRequest,
        s: PairingStart = start,
        p: Party = accessClient
    ) => await signer(p).sign(pairProofMessage(s, r))
    const genuine = sealPayload(
        encodePairRequestPayload(start, base, await proofFor(base))
    )
    const tampered = (sealed: SealedPairRequest): SealedPairRequest => ({
        ...sealed,
        ciphertext: tamper(sealed.ciphertext),
    })
    const IDENTITY_SIGNING_KEY = hexDecode(`01${'00'.repeat(31)}`)
    const ZERO_ENCRYPTION_KEY = new Uint8Array(32)
    const weakSigning = { ...base, signingKey: IDENTITY_SIGNING_KEY }
    const weakEncryption = { ...base, encryptionKey: ZERO_ENCRYPTION_KEY }
    const emptyToken = { ...base, pairingToken: '' }

    const rejectedRequests: {
        name: string
        sealed: SealedPairRequest
        expectedError: string
    }[] = [
        {
            name: 'sealed to another Controller key',
            sealed: sealPayload(
                encodePairRequestPayload(start, base, await proofFor(base)),
                {
                    ...start,
                    encryptionKey: hexDecode(impostor.encryptionPublic),
                }
            ),
            expectedError: 'decrypt_failed',
        },
        {
            name: 'naming another run',
            sealed: { ...genuine, runId: 'run_0002' },
            expectedError: 'wrong_run',
        },
        {
            name: 'sealed under another run’s transcript',
            sealed: sealPayload(
                encodePairRequestPayload(
                    otherRun,
                    base,
                    await proofFor(base, otherRun)
                ),
                otherRun
            ),
            expectedError: 'decrypt_failed',
        },
        {
            name: 'carrying another run’s nonce',
            sealed: sealPayload(
                encodePairRequestPayload(otherRun, base, await proofFor(base))
            ),
            expectedError: 'wrong_run',
        },
        {
            name: 'with the ciphertext tampered',
            sealed: tampered(genuine),
            expectedError: 'decrypt_failed',
        },
        {
            name: 'with an enc of the wrong length',
            sealed: { ...genuine, enc: genuine.enc.slice(0, 22) },
            expectedError: 'malformed',
        },
        {
            name: 'with a proof by another key',
            sealed: sealPayload(
                encodePairRequestPayload(
                    start,
                    base,
                    await proofFor(base, start, impostor)
                )
            ),
            expectedError: 'bad_signature',
        },
        {
            name: 'with a proof over another label',
            sealed: sealPayload(
                encodePairRequestPayload(
                    start,
                    base,
                    await proofFor({ ...base, label: 'Tablet' })
                )
            ),
            expectedError: 'bad_signature',
        },
        {
            name: 'with a proof from another run',
            sealed: sealPayload(
                encodePairRequestPayload(
                    start,
                    base,
                    await proofFor(base, otherRun)
                )
            ),
            expectedError: 'bad_signature',
        },
        {
            name: 'with a small-order signing key',
            sealed: sealPayload(
                encodePairRequestPayload(
                    start,
                    weakSigning,
                    await proofFor(base)
                )
            ),
            expectedError: 'weak_key',
        },
        {
            name: 'with a zero encryption key',
            sealed: sealPayload(
                encodePairRequestPayload(
                    start,
                    weakEncryption,
                    await proofFor(weakEncryption)
                )
            ),
            expectedError: 'weak_key',
        },
        {
            name: 'with an empty pairing token',
            sealed: sealPayload(
                encodePairRequestPayload(
                    start,
                    emptyToken,
                    await proofFor(emptyToken)
                )
            ),
            expectedError: 'malformed',
        },
        {
            name: 'with another message’s payload label',
            sealed: sealPayload(
                lvCat(
                    PAIRING_START_LABEL,
                    start.nonce,
                    utf8Encode(base.pairingToken),
                    base.signingKey,
                    base.encryptionKey,
                    utf8Encode(base.label),
                    await proofFor(base)
                )
            ),
            expectedError: 'malformed',
        },
        {
            name: 'with the proof missing',
            sealed: sealPayload(
                lvCat(
                    PAIR_REQUEST_PAYLOAD_LABEL,
                    start.nonce,
                    utf8Encode(base.pairingToken),
                    base.signingKey,
                    base.encryptionKey,
                    utf8Encode(base.label)
                )
            ),
            expectedError: 'malformed',
        },
    ]

    const startRejection = async (
        name: string,
        signedStart: Awaited<ReturnType<typeof signPairingStart>>,
        expectedError: string,
        controllerId = CONTROLLER_ID
    ) => ({
        name,
        signed: signedStart,
        controllerId,
        expectedError,
    })
    const impostorStart: PairingStart = {
        ...start,
        signingKey: hexDecode(impostor.signingPublic),
        encryptionKey: hexDecode(impostor.encryptionPublic),
    }
    const resigned = await signPairingStart(signer(controller), {
        ...start,
        encryptionKey: ZERO_ENCRYPTION_KEY,
    })

    return {
        /** Signed by `keys.controller`. */
        start: {
            ...startJson(start),
            message: hexEncode(pairingStartMessage(start)),
            signature: hexEncode(
                await signer(controller).sign(pairingStartMessage(start))
            ),
            signed,
        },
        /** A Recovery Key run's `nemu-pairing` token, sealed to `start`. */
        recoveryToken: {
            pairingToken: base.pairingToken,
            ikmE: hexEncode(seed('local-pairing/ikm/recovery-token')),
            sealed: sealRecoveryToken(
                start,
                base.pairingToken,
                seed('local-pairing/ikm/recovery-token')
            ),
            /** Sealed to `otherRun`, so `start` refuses it. */
            otherRun: sealRecoveryToken(
                otherRun,
                base.pairingToken,
                seed('local-pairing/ikm/recovery-token')
            ),
        },
        /** Restore a Home's key, sealed to `start` (NEM-146). */
        restoreKey: {
            backupKey: {
                key: hexEncode(seed('local-pairing/restore-key/backup-key')),
                ikmE: hexEncode(seed('local-pairing/ikm/restore-key')),
                sealed: sealRestoreKey(
                    start,
                    { backupKey: seed('local-pairing/restore-key/backup-key') },
                    seed('local-pairing/ikm/restore-key')
                ),
            },
            recoveryKey: {
                typed: 'ABCD EFGH JKMN PQRS TVWX YZ01 2345 6789',
                ikmE: hexEncode(seed('local-pairing/ikm/restore-key')),
                sealed: sealRestoreKey(
                    start,
                    { recoveryKey: 'ABCD EFGH JKMN PQRS TVWX YZ01 2345 6789' },
                    seed('local-pairing/ikm/restore-key')
                ),
            },
            /** Sealed to `otherRun`, so `start` refuses it. */
            otherRun: sealRestoreKey(
                otherRun,
                { backupKey: seed('local-pairing/restore-key/backup-key') },
                seed('local-pairing/ikm/restore-key')
            ),
        },
        /** Proofs by `keys.accessClient`, sealed to `keys.controller`. */
        requests: [
            await requestVector('pair request', 'Alex’s iPhone'),
            await requestVector('pair request, ASCII label', 'Kitchen iPad'),
        ],
        rejections: {
            /** The Access Client checks each against `controllerId`, which the signing key must derive. */
            starts: [
                await startRejection(
                    'signed by another key',
                    await signPairingStart(signer(impostor), start),
                    'bad_signature'
                ),
                await startRejection(
                    'signed by a key the Controller ID is not derived from',
                    await signPairingStart(signer(impostor), impostorStart),
                    'controller_id_mismatch'
                ),
                await startRejection(
                    'from another Controller',
                    signed,
                    'wrong_home',
                    deriveControllerId(hexDecode(impostor.signingPublic))
                ),
                await startRejection(
                    'with the nonce changed after signing',
                    { ...signed, nonce: b64urlEncode(otherRun.nonce) },
                    'bad_signature'
                ),
                await startRejection(
                    'with the encryption key substituted',
                    {
                        ...signed,
                        encryptionKey: b64urlEncode(
                            hexDecode(impostor.encryptionPublic)
                        ),
                    },
                    'bad_signature'
                ),
                await startRejection(
                    'with the run ID changed after signing',
                    { ...signed, runId: 'run_0002' },
                    'bad_signature'
                ),
                await startRejection(
                    'with a zero encryption key',
                    resigned,
                    'malformed'
                ),
                await startRejection(
                    'with a short nonce',
                    {
                        ...signed,
                        nonce: b64urlEncode(start.nonce.slice(0, 16)),
                    },
                    'malformed'
                ),
            ],
            /** The Controller opens each against `start`. */
            requests: rejectedRequests,
        },
    }
}

function header(overrides: Partial<RequestHeader> = {}): RequestHeader {
    return {
        controllerId: CONTROLLER_ID,
        identityEpoch: IDENTITY_EPOCH,
        accessClientId: 'ac_7f3a',
        requestId: 'req_0001',
        counter: 1,
        expiresAt: NOW_MS + 20_000,
        ...overrides,
    }
}

async function sealVector(
    name: string,
    requestHeader: RequestHeader,
    plaintext: string,
    controller: Party,
    accessClient: Party
) {
    const ikmE = seed(`request/${name}/ikmE`)
    const { sealed, keys } = await sealRequest({
        header: requestHeader,
        plaintext: utf8Encode(plaintext),
        controllerEncryptionKey: hexDecode(controller.encryptionPublic),
        accessClientSigner: signer(accessClient),
        ikmE,
    })
    return { name, plaintext, ikmE: hexEncode(ikmE), sealed, keys }
}

/** Flips bits in the second-last base64url character, keeping it valid. */
function tamper(text: string): string {
    const replacement = text.at(-2) === 'A' ? 'B' : 'A'
    return `${text.slice(0, -2)}${replacement}${text.at(-1)}`
}

export async function buildRelayCryptoVectors() {
    const controller = party('controller')
    const accessClient = party('access-client')
    const impostor = party('impostor')

    const command = await sealVector(
        'command',
        header(),
        '{"type":"setDeviceState","deviceId":"dev_1","state":{"on":true}}',
        controller,
        accessClient
    )
    const watch = await sealVector(
        'watch',
        header({ requestId: 'req_0002', counter: 2 }),
        '{"type":"watchCapabilityChanges","deviceIds":["dev_1"]}',
        controller,
        accessClient
    )
    const toImpostor = await sealVector(
        'sealed to another Controller key',
        header({ requestId: 'req_0003', counter: 3 }),
        '{"type":"listDevices"}',
        impostor,
        accessClient
    )
    const tamperedHeader: SealedRequest = {
        ...command.sealed,
        header: { ...command.sealed.header, counter: 9 },
    }

    const responseNonce = '0102030405060708090a0b0c'
    const response = await sealResponseWithNonce(
        {
            request: command.sealed,
            keys: command.keys,
            plaintext: utf8Encode('{"ok":true,"outcome":"accepted"}'),
            controllerSigner: signer(controller),
        },
        hexDecode(responseNonce)
    )
    // The Controller's genuine answers to copies of `command` that Convex
    // rewrote: they share its `enc`, so its response key.
    const refusal = utf8Encode(
        '{"type":"commandResult","ok":false,"error":{"code":"unknown_access_client","message":"pair again"}}'
    )
    const replyToRewritten = (request: SealedRequest, nonce: string) =>
        sealResponseWithNonce(
            {
                request,
                keys: command.keys,
                plaintext: refusal,
                controllerSigner: signer(controller),
            },
            hexDecode(nonce)
        )
    const replyToRecounted = await replyToRewritten(
        tamperedHeader,
        '1112131415161718191a1b1c'
    )
    const replyToResigned = await replyToRewritten(
        { ...command.sealed, signature: tamper(command.sealed.signature) },
        '2122232425262728292a2b2c'
    )
    const forgedResponse = await sealResponseWithNonce(
        {
            request: command.sealed,
            keys: command.keys,
            plaintext: utf8Encode('{"ok":true,"outcome":"accepted"}'),
            controllerSigner: signer(impostor),
        },
        hexDecode('3132333435363738393a3b3c')
    )
    // Signed by the Controller, but too short to hold a nonce.
    const nonceless = hexDecode('0102030405')
    const noncelessResponse: SealedResponse = {
        header: response.header,
        ciphertext: b64urlEncode(nonceless),
        signature: b64urlEncode(
            await signer(controller).sign(
                lvCat(
                    encodeResponseHeader(
                        response.header,
                        requestDigest(command.sealed)
                    ),
                    nonceless
                )
            )
        ),
    }
    const pushPlaintexts = [
        {
            name: 'capability change 1',
            plaintext: '{"deviceId":"dev_1","capability":"on","value":true}',
        },
        {
            name: 'capability change 2',
            plaintext: '{"deviceId":"dev_1","capability":"on","value":false}',
        },
        {
            // Commissioning progress rides the capability watch (NEM-123):
            // the same key and the next counter. Core's serialization of
            // this step must produce these exact bytes.
            name: 'commissioning step',
            plaintext:
                '{"type":"commissioningStep","status":"failed","step":"configuring_network","reason":"network_rejected"}',
        },
    ]
    const pushes = await Promise.all(
        pushPlaintexts.map(async ({ name, plaintext }, index) => ({
            name,
            request: watch.name,
            counter: index + 1,
            plaintext,
            sealed: await sealPush({
                watch: watch.sealed.header,
                keys: watch.keys,
                counter: index + 1,
                plaintext: utf8Encode(plaintext),
                controllerSigner: signer(controller),
            }),
        }))
    )
    const forgedPush = await sealPush({
        watch: watch.sealed.header,
        keys: watch.keys,
        counter: 1,
        plaintext: utf8Encode(
            '{"deviceId":"dev_1","capability":"on","value":true}'
        ),
        controllerSigner: signer(impostor),
    })
    const [push1, push2] = pushes.map((push) => push.sealed) as [
        (typeof pushes)[number]['sealed'],
        (typeof pushes)[number]['sealed'],
    ]

    const grant: AccessGrant = {
        controllerId: CONTROLLER_ID,
        accessClientId: 'ac_7f3a',
        membershipId: 'mem_42',
        signingKey: hexDecode(accessClient.signingPublic),
        encryptionKey: hexDecode(accessClient.encryptionPublic),
        issuedAt: 1_800_000_000,
    }
    const grantJws = await issueGrant(grant, signer(controller))
    const forgedGrant = await issueGrant(grant, signer(impostor))
    const otherControllerGrant = await issueGrant(
        { ...grant, controllerId: 'nemu_fedcba9876543210' },
        signer(controller)
    )
    const [grantHeader, grantPayload, grantSignature] = grantJws.split('.')
    const noneHeader = b64urlEncode(utf8Encode('{"alg":"none","typ":"JWT"}'))

    const activeProjection: MembershipProjection = {
        controllerId: CONTROLLER_ID,
        identityEpoch: IDENTITY_EPOCH,
        membershipId: grant.membershipId,
        accountId: 'user_2abc',
        state: 'active',
        role: 'owner',
        sequence: 7,
        accessClientIds: [grant.accessClientId, 'ac_tablet'].sort(),
    }
    const endedProjection: MembershipProjection = {
        ...activeProjection,
        state: 'ended',
        sequence: 8,
        accessClientIds: [],
    }
    const signedActive = await signMembershipProjection(
        activeProjection,
        signer(controller)
    )
    const signedEnded = await signMembershipProjection(
        endedProjection,
        signer(controller)
    )
    const signedMember = await signMembershipProjection(
        { ...activeProjection, role: 'member', sequence: 9 },
        signer(controller)
    )
    const forgedProjection = await signMembershipProjection(
        activeProjection,
        signer(impostor)
    )
    const otherControllerProjection = await signMembershipProjection(
        { ...activeProjection, controllerId: 'nemu_fedcba9876543210' },
        signer(controller)
    )

    const registration = {
        controllerId: CONTROLLER_ID,
        publicKey: hexDecode(controller.signingPublic),
        name: 'Home',
        nonce: seed('controller-auth/register-nonce'),
    }
    const registrationSignature = await signControllerRegistration(
        signer(controller),
        registration
    )
    // Version 1 signed the LAN address too (NEM-338 retired it).
    const version1RegistrationSignature = await signer(controller).sign(
        lvCat(
            utf8Encode('nemu-controller-register-v1'),
            utf8Encode(registration.controllerId),
            registration.publicKey,
            utf8Encode(registration.name),
            utf8Encode('192.168.1.20'),
            registration.nonce
        )
    )
    const impostorRegistration = {
        ...registration,
        publicKey: hexDecode(impostor.signingPublic),
    }
    const impostorRegistrationSignature = await signControllerRegistration(
        signer(impostor),
        impostorRegistration
    )
    const registrationJson = (
        r: typeof registration,
        signature: Uint8Array,
        overrides: Record<string, string> = {}
    ) => ({
        controllerId: r.controllerId,
        publicKey: hexEncode(r.publicKey),
        controllerName: r.name,
        nonce: hexEncode(r.nonce),
        signature: hexEncode(signature),
        ...overrides,
    })
    const controllerSession = {
        controllerId: CONTROLLER_ID,
        nonce: seed('controller-auth/session-nonce'),
    }
    const controllerSessionSignature = await signControllerSession(
        signer(controller),
        controllerSession
    )
    const controllerSessionJson = (overrides: Record<string, string> = {}) => ({
        controllerId: controllerSession.controllerId,
        nonce: hexEncode(controllerSession.nonce),
        signature: hexEncode(controllerSessionSignature),
        ...overrides,
    })

    const controllerEncryptionKey = {
        controllerId: CONTROLLER_ID,
        identityKey: hexDecode(controller.signingPublic),
        encryptionKey: hexDecode(controller.encryptionPublic),
    }
    const signedEncryptionKey = await signControllerEncryptionKey(
        signer(controller),
        controllerEncryptionKey
    )

    const pendingInvitation: InvitationProjection = {
        controllerId: CONTROLLER_ID,
        identityEpoch: IDENTITY_EPOCH,
        invitationId: 'mem_77',
        email: 'guest@example.com',
        state: 'pending',
        sequence: 3,
    }
    const signedPendingInvitation = await signInvitationProjection(
        pendingInvitation,
        signer(controller)
    )
    const signedAcceptedInvitation = await signInvitationProjection(
        { ...pendingInvitation, state: 'accepted', sequence: 4 },
        signer(controller)
    )
    const signedRevokedInvitation = await signInvitationProjection(
        { ...pendingInvitation, state: 'revoked', sequence: 5 },
        signer(controller)
    )

    const policy = {
        controllerId: CONTROLLER_ID,
        identityEpoch: IDENTITY_EPOCH,
        nowMs: NOW_MS,
    }

    return {
        description:
            'Shared Relay crypto wire vectors (NEM-125). Generated by packages/protocol/src/relay-crypto/build-vectors.ts; checked by its vectors.test.ts and by Core relay_crypto::vectors. Hex for raw bytes, base64url inside wire objects.',
        hpkeRfc9180: HPKE_RFC9180,
        cpaceDraft: CPACE_DRAFT,
        keys: { controller, accessClient, impostor },
        controllerId: {
            signingPublic: controller.signingPublic,
            controllerId: CONTROLLER_ID,
        },
        ed25519: ed25519EdgeCases(),
        pairing: pairingVectors(controller, accessClient),
        /** Pairing without a Pairing code (ADR-0039, NEM-160). */
        localPairing: await localPairingVectors(
            controller,
            accessClient,
            impostor
        ),
        requests: [command, watch, toImpostor].map((v) => ({
            name: v.name,
            plaintext: v.plaintext,
            ikmE: v.ikmE,
            /** The Controller key the request is sealed to. */
            sealedTo: v === toImpostor ? 'impostor' : 'controller',
            sealed: v.sealed,
            ...keysJson(v.keys),
        })),
        responses: [
            {
                name: 'command outcome',
                request: command.name,
                plaintext: '{"ok":true,"outcome":"accepted"}',
                nonce: responseNonce,
                sealed: response,
            },
        ],
        pushes,
        grants: [
            {
                name: 'Access grant',
                grant: {
                    controllerId: grant.controllerId,
                    accessClientId: grant.accessClientId,
                    membershipId: grant.membershipId,
                    signingKey: hexEncode(grant.signingKey),
                    encryptionKey: hexEncode(grant.encryptionKey),
                    issuedAt: grant.issuedAt,
                },
                jws: grantJws,
            },
        ],
        /** Signed by `keys.controller` (NEM-133). */
        membershipProjections: [
            { name: 'active Membership', signed: signedActive },
            { name: 'ended Membership', signed: signedEnded },
            { name: 'active Member', signed: signedMember },
        ],
        /** Signed by `keys.controller` (NEM-135). */
        invitationProjections: [
            { name: 'pending Invitation', signed: signedPendingInvitation },
            { name: 'accepted Invitation', signed: signedAcceptedInvitation },
            { name: 'revoked Invitation', signed: signedRevokedInvitation },
        ],
        /** Signed by `keys.controller` for a Channel handoff reply (NEM-379). */
        controllerEncryptionKeys: [
            {
                name: 'Controller encryption key',
                controllerId: CONTROLLER_ID,
                signed: signedEncryptionKey,
            },
        ],
        /** Signed by the key each registers (NEM-134). */
        controllerRegistrations: [
            {
                name: 'Controller registration',
                ...registrationJson(registration, registrationSignature),
            },
        ],
        /** Signed by `keys.controller` over a Convex nonce (NEM-134). */
        controllerSessions: [
            {
                name: 'Controller session challenge',
                ...controllerSessionJson(),
            },
        ],
        rejections: {
            /** Verified against `controllerId` and `keys.controller`. */
            controllerEncryptionKeys: [
                {
                    name: 'with the key swapped for another',
                    signed: {
                        ...signedEncryptionKey,
                        controllerEncryptionKey: b64urlEncode(
                            hexDecode(accessClient.encryptionPublic)
                        ),
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'signed by a key other than the Controller',
                    signed: await signControllerEncryptionKey(
                        signer(impostor),
                        controllerEncryptionKey
                    ),
                    expectedError: 'bad_signature',
                },
                {
                    name: 'signed for another Controller',
                    signed: await signControllerEncryptionKey(
                        signer(controller),
                        {
                            ...controllerEncryptionKey,
                            controllerId: deriveControllerId(
                                hexDecode(impostor.signingPublic)
                            ),
                        }
                    ),
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with a truncated signature',
                    signed: {
                        ...signedEncryptionKey,
                        controllerEncryptionKeySignature:
                            signedEncryptionKey.controllerEncryptionKeySignature.slice(
                                0,
                                -4
                            ),
                    },
                    expectedError: 'malformed',
                },
            ],
            /** Each must fail verification against its own `publicKey`. */
            controllerRegistrations: [
                {
                    name: 'claiming the Controller key, signed by another',
                    ...registrationJson(
                        registration,
                        impostorRegistrationSignature
                    ),
                },
                {
                    name: 'with its name rewritten',
                    ...registrationJson(registration, registrationSignature, {
                        controllerName: 'Cabin',
                    }),
                },
                {
                    name: 'signed in the version 1 format, over a LAN address',
                    ...registrationJson(
                        registration,
                        version1RegistrationSignature
                    ),
                },
                {
                    name: 'over another nonce',
                    ...registrationJson(registration, registrationSignature, {
                        nonce: hexEncode(seed('controller-auth/other')),
                    }),
                },
            ],
            /** Each must fail verification against `keys.controller`. */
            controllerSessions: [
                {
                    name: 'over another nonce',
                    ...controllerSessionJson({
                        nonce: hexEncode(seed('controller-auth/other')),
                    }),
                },
                {
                    name: 'for another Controller',
                    ...controllerSessionJson({
                        controllerId: 'nemu_fedcba9876543210',
                    }),
                },
                {
                    name: 'used as a registration signature',
                    ...controllerSessionJson({
                        signature: hexEncode(registrationSignature),
                    }),
                },
            ],
            /**
             * Opened by the Controller with `policy`, its encryption secret,
             * an Access Client in `accessClient` state and a window that has
             * accepted `acceptedCounters`.
             */
            requests: [
                {
                    name: 'addressed to another Home',
                    sealed: command.sealed,
                    policy: {
                        ...policy,
                        controllerId: 'nemu_fedcba9876543210',
                    },
                    accessClient: 'active',
                    acceptedCounters: [],
                    expectedError: 'wrong_controller',
                },
                {
                    name: 'addressed to a retired identity epoch',
                    sealed: command.sealed,
                    policy: { ...policy, identityEpoch: IDENTITY_EPOCH + 1 },
                    accessClient: 'active',
                    acceptedCounters: [],
                    expectedError: 'retired_epoch',
                },
                {
                    name: 'expired beyond the allowed clock skew',
                    sealed: command.sealed,
                    policy: { ...policy, nowMs: NOW_MS + 20_000 + 60_001 },
                    accessClient: 'active',
                    acceptedCounters: [],
                    expectedError: 'expired',
                },
                {
                    name: 'from an unknown Access Client',
                    sealed: command.sealed,
                    policy,
                    accessClient: 'unknown',
                    acceptedCounters: [],
                    expectedError: 'unknown_access_client',
                },
                {
                    name: 'from a tombstoned Access Client',
                    sealed: command.sealed,
                    policy,
                    accessClient: 'tombstoned',
                    acceptedCounters: [],
                    expectedError: 'tombstoned_access_client',
                },
                {
                    name: 'with a tampered header',
                    sealed: tamperedHeader,
                    policy,
                    accessClient: 'active',
                    acceptedCounters: [],
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with a tampered ciphertext',
                    sealed: {
                        ...command.sealed,
                        ciphertext: tamper(command.sealed.ciphertext),
                    },
                    policy,
                    accessClient: 'active',
                    acceptedCounters: [],
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with a replayed counter',
                    sealed: command.sealed,
                    policy,
                    accessClient: 'active',
                    acceptedCounters: [1],
                    expectedError: 'replayed',
                },
                {
                    name: 'with a counter older than the window',
                    sealed: command.sealed,
                    policy,
                    accessClient: 'active',
                    acceptedCounters: [65],
                    expectedError: 'outside_window',
                },
                {
                    name: 'signed correctly but sealed to another Controller key',
                    sealed: toImpostor.sealed,
                    policy,
                    accessClient: 'active',
                    acceptedCounters: [],
                    expectedError: 'decrypt_failed',
                },
            ],
            /** Opened by the Access Client against `request`. */
            responses: [
                {
                    name: 'signed by a key other than the pinned one',
                    request: command.name,
                    sealed: forgedResponse,
                    expectedError: 'bad_signature',
                },
                {
                    name: 'answering a different request',
                    request: command.name,
                    sealed: {
                        ...response,
                        header: { ...response.header, requestId: 'req_9999' },
                    },
                    expectedError: 'mismatched_header',
                },
                {
                    name: 'with a tampered ciphertext',
                    request: command.name,
                    sealed: {
                        ...response,
                        ciphertext: tamper(response.ciphertext),
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'too short to hold its nonce',
                    request: command.name,
                    sealed: noncelessResponse,
                    expectedError: 'malformed',
                },
                {
                    name: 'the Controller answering a copy with another counter',
                    request: command.name,
                    sealed: replyToRecounted,
                    expectedError: 'bad_signature',
                },
                {
                    name: 'the Controller answering a copy with another signature',
                    request: command.name,
                    sealed: replyToResigned,
                    expectedError: 'bad_signature',
                },
            ],
            /** Opened against `request` with `acceptedCounters` already seen. */
            pushes: [
                {
                    name: 'replayed',
                    request: watch.name,
                    sealed: push1,
                    acceptedCounters: [1],
                    expectedError: 'replayed',
                },
                {
                    name: 'on another watch',
                    request: command.name,
                    sealed: push2,
                    acceptedCounters: [],
                    expectedError: 'mismatched_header',
                },
                {
                    name: 'signed by a key other than the pinned one',
                    request: watch.name,
                    sealed: forgedPush,
                    acceptedCounters: [],
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with a tampered ciphertext',
                    request: watch.name,
                    sealed: { ...push1, ciphertext: tamper(push1.ciphertext) },
                    acceptedCounters: [],
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with its counter rewritten',
                    request: watch.name,
                    sealed: {
                        ...push1,
                        header: { ...push1.header, counter: 3 },
                    },
                    acceptedCounters: [],
                    expectedError: 'bad_signature',
                },
            ],
            /** Verified against `controllerId` and the Controller's key. */
            invitationProjections: [
                {
                    name: 'signed by a key other than the Controller',
                    signed: await signInvitationProjection(
                        pendingInvitation,
                        signer(impostor)
                    ),
                    expectedError: 'bad_signature',
                },
                {
                    name: 'signed by another Controller',
                    signed: await signInvitationProjection(
                        {
                            ...pendingInvitation,
                            controllerId: 'nemu_fedcba9876543210',
                        },
                        signer(controller)
                    ),
                    expectedError: 'wrong_controller',
                },
                {
                    name: 'with its email rewritten',
                    signed: {
                        ...signedPendingInvitation,
                        projection: {
                            ...pendingInvitation,
                            email: 'attacker@example.com',
                        },
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with a revocation rewritten as pending',
                    signed: {
                        ...signedRevokedInvitation,
                        projection: {
                            ...signedRevokedInvitation.projection,
                            state: 'pending',
                        },
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with an email that is not normalized',
                    signed: {
                        ...signedPendingInvitation,
                        projection: {
                            ...pendingInvitation,
                            email: 'Guest@Example.com',
                        },
                    },
                    expectedError: 'malformed',
                },
                {
                    name: 'with a role added',
                    signed: {
                        ...signedPendingInvitation,
                        projection: { ...pendingInvitation, role: 'owner' },
                    },
                    expectedError: 'malformed',
                },
            ],
            /** Verified against `controllerId` and the Controller's key. */
            membershipProjections: [
                {
                    name: 'signed by a key other than the Controller',
                    signed: forgedProjection,
                    expectedError: 'bad_signature',
                },
                {
                    name: 'signed by another Controller',
                    signed: otherControllerProjection,
                    expectedError: 'wrong_controller',
                },
                {
                    name: 'with its state rewritten',
                    signed: {
                        ...signedActive,
                        projection: {
                            ...activeProjection,
                            state: 'ended',
                            accessClientIds: [],
                        },
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with its role rewritten',
                    signed: {
                        ...signedMember,
                        projection: {
                            ...signedMember.projection,
                            role: 'owner',
                        },
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with an Access Client added',
                    signed: {
                        ...signedActive,
                        projection: {
                            ...activeProjection,
                            accessClientIds: [
                                ...activeProjection.accessClientIds,
                                'ac_stranger',
                            ],
                        },
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'ended but naming Access Clients',
                    signed: {
                        ...signedEnded,
                        projection: {
                            ...endedProjection,
                            accessClientIds: ['ac_tablet'],
                        },
                    },
                    expectedError: 'malformed',
                },
                {
                    name: 'with its identity epoch rewritten',
                    signed: {
                        ...signedActive,
                        projection: {
                            ...activeProjection,
                            identityEpoch: IDENTITY_EPOCH + 1,
                        },
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with its Account rewritten',
                    signed: {
                        ...signedActive,
                        projection: {
                            ...activeProjection,
                            accountId: 'user_evil',
                        },
                    },
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with an extra field',
                    signed: {
                        ...signedActive,
                        projection: {
                            ...activeProjection,
                            email: 'owner@example.com',
                        },
                    },
                    expectedError: 'malformed',
                },
                {
                    name: 'with a short signature',
                    signed: {
                        ...signedActive,
                        signature: signedActive.signature.slice(0, 40),
                    },
                    expectedError: 'malformed',
                },
            ],
            grants: [
                {
                    name: 'signed by a key other than the Controller',
                    jws: forgedGrant,
                    expectedError: 'bad_signature',
                },
                {
                    name: 'issued by another Controller',
                    jws: otherControllerGrant,
                    expectedError: 'wrong_controller',
                },
                {
                    name: 'with alg none',
                    jws: `${noneHeader}.${grantPayload}.`,
                    expectedError: 'unsupported_algorithm',
                },
                {
                    name: 'with a tampered payload',
                    jws: `${grantHeader}.${b64urlEncode(utf8Encode('{"controllerId":"nemu_0123456789abcdef","accessClientId":"ac_evil","membershipId":"mem_42","signingKey":"","encryptionKey":"","iat":0}'))}.${grantSignature}`,
                    expectedError: 'bad_signature',
                },
                {
                    name: 'with two segments',
                    jws: `${grantHeader}.${grantPayload}`,
                    expectedError: 'malformed',
                },
            ],
        },
        /** Each step applies one counter to the window built so far. */
        replayWindow: [
            {
                name: 'accepts out-of-order counters once',
                steps: [
                    [1, 'accepted'],
                    [3, 'accepted'],
                    [2, 'accepted'],
                    [3, 'replayed'],
                ],
            },
            {
                name: 'keeps exactly 64 counters',
                steps: [
                    [100, 'accepted'],
                    [37, 'accepted'],
                    [36, 'outside_window'],
                    [37, 'replayed'],
                ],
            },
            {
                name: 'a jump past the window forgets older counters',
                steps: [
                    [5, 'accepted'],
                    [500, 'accepted'],
                    [5, 'outside_window'],
                    [437, 'accepted'],
                    [436, 'outside_window'],
                ],
            },
            {
                name: 'rejects counter zero',
                steps: [[0, 'outside_window']],
            },
        ],
    }
}
