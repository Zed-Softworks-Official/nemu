
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};

use super::wire::{b64url_encode, lv_cat};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnswerPeer {
    Core,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedAnswer {
    pub controller_id: String,
    pub public_key: String,
    pub answer: String,
    pub fingerprint: String,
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
