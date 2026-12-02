//! The Controller's signed answer to a browser's Local link offer (ADR-0044).
//!
//! Core answers a WebRTC offer from the Convex setup mailbox and signs the
//! answer with its Ed25519 identity key. The browser checks the signature
//! against the key its expected Controller ID derives from (ADR-0041) before
//! it trusts the data channel. The TypeScript twin, with the verifier, is
//! `@nemu/protocol/relay-crypto`'s `local-link-answer.ts`; both are pinned by
//! `packages/protocol/testdata/relay-crypto/local-link-answers.json`.
//!
//! The signed bytes are `lv_cat(label, controllerId, publicKey, offer,
//! answer, fingerprint)`: the browser's offer exactly as posted, the whole
//! answer SDP, and the answer's DTLS fingerprint. The label is
//! `"nemu-local-link-answer-v1"` for Core's own answer and
//! `"nemu-updater-link-answer-v1"` for the Updater's, which Core vouches
//! for, so an answer for one can never open a link to the other.

use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};

use super::wire::{b64url_encode, lv_cat};

/// Who answered the offer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnswerPeer {
    Core,
    /// The Updater, whose answer Core vouches for.
    Updater,
}

impl AnswerPeer {
    fn label(self) -> &'static [u8] {
        match self {
            Self::Core => b"nemu-local-link-answer-v1",
            Self::Updater => b"nemu-updater-link-answer-v1",
        }
    }
}

/// What the Controller posts to the setup mailbox, as JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedAnswer {
    pub controller_id: String,
    /// The Controller's Ed25519 identity key, base64url.
    pub public_key: String,
    /// The answer SDP.
    pub answer: String,
    /// The answer's `a=fingerprint` value.
    pub fingerprint: String,
    /// base64url.
    pub signature: String,
}

pub fn sign_answer(
    key: &SigningKey,
    peer: AnswerPeer,
    controller_id: &str,
    offer: &str,
    answer: &str,
    fingerprint: &str,
) -> SignedAnswer {
    let public_key = key.verifying_key().to_bytes();
    let message = lv_cat(&[
        peer.label(),
        controller_id.as_bytes(),
        &public_key,
        offer.as_bytes(),
        answer.as_bytes(),
        fingerprint.as_bytes(),
    ]);
    SignedAnswer {
        controller_id: controller_id.to_string(),
        public_key: b64url_encode(&public_key),
        answer: answer.to_string(),
        fingerprint: fingerprint.to_string(),
        signature: b64url_encode(&key.sign(&message).to_bytes()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::crypto::derive_controller_id;

    fn vectors() -> Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/protocol/testdata/relay-crypto/local-link-answers.json"
        );
        let text = std::fs::read_to_string(path).expect("answer vectors are checked in");
        serde_json::from_str(&text).expect("answer vectors are JSON")
    }

    fn key(party: &Value) -> SigningKey {
        let secret: [u8; 32] = hex::decode(party["signingSecret"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let key = SigningKey::from_bytes(&secret);
        assert_eq!(
            derive_controller_id(&key.verifying_key().to_bytes()),
            party["controllerId"].as_str().unwrap()
        );
        key
    }

    fn signed_like(key: &SigningKey, expected: &Value, signed: &Value) -> SignedAnswer {
        let peer = match expected["peer"].as_str().unwrap() {
            "core" => AnswerPeer::Core,
            "updater" => AnswerPeer::Updater,
            other => panic!("unknown peer {other}"),
        };
        sign_answer(
            key,
            peer,
            signed["controllerId"].as_str().unwrap(),
            expected["offer"].as_str().unwrap(),
            signed["answer"].as_str().unwrap(),
            signed["fingerprint"].as_str().unwrap(),
        )
    }

    #[test]
    fn signs_exactly_the_shared_answer_vectors() {
        let vectors = vectors();
        let controller = key(&vectors["keys"]["controller"]);
        let answers = vectors["answers"].as_array().unwrap();
        assert!(!answers.is_empty());
        for vector in answers {
            let signed = signed_like(&controller, &vector["expected"], &vector["signed"]);
            assert_eq!(
                serde_json::to_value(&signed).unwrap(),
                vector["signed"],
                "{}",
                vector["name"]
            );
        }
    }

    #[test]
    fn an_impostor_claiming_the_controller_id_signs_what_the_vectors_reject() {
        let vectors = vectors();
        let impostor = key(&vectors["keys"]["impostor"]);
        let vector = vectors["rejections"]
            .as_array()
            .unwrap()
            .iter()
            .find(|vector| vector["code"] == "wrong_key")
            .expect("a wrong_key rejection");
        let signed = signed_like(&impostor, &vector["expected"], &vector["signed"]);
        assert_eq!(serde_json::to_value(&signed).unwrap(), vector["signed"]);
    }
}
