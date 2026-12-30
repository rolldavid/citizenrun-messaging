//! The mathematics of the suite from two sources that share no code: the one the core uses and
//! `libcrux`. A group of both understands each other, with the suite and the settings of the core.

use openmls::prelude::tls_codec::{DeserializeBytes, Serialize};
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::types::HpkeCiphertext;
use protected_core::names::SUITE;

type Other = openmls_libcrux_crypto::Provider;

struct Member<P> {
    provider: P,
    keys: SignatureKeyPair,
    group: Option<MlsGroup>,
}
impl<P: OpenMlsProvider> Member<P> {
    fn new(provider: P) -> Self {
        let keys = SignatureKeyPair::generate(provider.crypto(), SUITE.signature_algorithm());
        Self {
            provider,
            keys: keys.unwrap(),
            group: None,
        }
    }
    fn credential(&self, name: &str) -> CredentialWithKey {
        CredentialWithKey {
            credential: BasicCredential::new(name.as_bytes().to_vec()).into(),
            signature_key: self.keys.public().into(),
        }
    }
    fn package(&self, name: &str) -> Vec<u8> {
        let capabilities = Capabilities::new(
            None,
            Some(&[SUITE]),
            None,
            None,
            Some(&[CredentialType::Basic]),
        );
        let bundle = KeyPackage::builder()
            .leaf_node_capabilities(capabilities)
            .build(SUITE, &self.provider, &self.keys, self.credential(name));
        let package = MlsMessageOut::from(bundle.unwrap().key_package().clone());
        package.tls_serialize_detached().unwrap()
    }
    fn start(&mut self, name: &str) {
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(SUITE)
            .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
            .build();
        let name = self.credential(name);
        self.group = MlsGroup::new(&self.provider, &self.keys, &config, name).ok();
    }
    /// The change and the invitation for somebody.
    fn add(&mut self, package: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let package = MlsMessageIn::tls_deserialize_exact_bytes(package).unwrap();
        let MlsMessageBodyIn::KeyPackage(package) = package.extract() else {
            panic!("no package")
        };
        let checked = package.validate(self.provider.crypto(), ProtocolVersion::Mls10);
        let group = self.group.as_mut().unwrap();
        let (change, welcome, _) = group
            .add_members(&self.provider, &self.keys, &[checked.unwrap()])
            .unwrap();
        group.merge_pending_commit(&self.provider).unwrap();
        let bytes = |message: MlsMessageOut| message.tls_serialize_detached().unwrap();
        (bytes(change), bytes(welcome))
    }
    fn join(&mut self, welcome: &[u8], tree: RatchetTreeIn) {
        let welcome = MlsMessageIn::tls_deserialize_exact_bytes(welcome).unwrap();
        let MlsMessageBodyIn::Welcome(welcome) = welcome.extract() else {
            panic!("no invitation")
        };
        let config = MlsGroupJoinConfig::builder()
            .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
            .build();
        let staged =
            StagedWelcome::new_from_welcome(&self.provider, &config, welcome, Some(tree)).unwrap();
        self.group = Some(staged.into_group(&self.provider).unwrap());
    }
    fn tree(&self) -> RatchetTreeIn {
        self.group.as_ref().unwrap().export_ratchet_tree().into()
    }
    fn change(&mut self) -> Vec<u8> {
        let group = self.group.as_mut().unwrap();
        let parameters = LeafNodeParameters::default();
        let bundle = group
            .self_update(&self.provider, &self.keys, parameters)
            .unwrap();
        group.merge_pending_commit(&self.provider).unwrap();
        bundle.into_commit().tls_serialize_detached().unwrap()
    }
    fn write(&mut self, text: &str) -> Vec<u8> {
        let group = self.group.as_mut().unwrap();
        let message = group.create_message(&self.provider, &self.keys, text.as_bytes());
        message.unwrap().tls_serialize_detached().unwrap()
    }
    /// The text, or nothing for a change.
    fn read(&mut self, bytes: &[u8]) -> Option<String> {
        let message = MlsMessageIn::tls_deserialize_exact_bytes(bytes).unwrap();
        let message = message.try_into_protocol_message().unwrap();
        let group = self.group.as_mut().unwrap();
        let read = group.process_message(&self.provider, message).unwrap();
        match read.into_content() {
            ProcessedMessageContent::ApplicationMessage(text) => {
                Some(String::from_utf8(text.into_bytes()).unwrap())
            }
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                group.merge_staged_commit(&self.provider, *staged).unwrap();
                None
            }
            other => panic!("{other:?}"),
        }
    }
    fn agreement(&self) -> Vec<u8> {
        let group = self.group.as_ref().unwrap();
        group.epoch_authenticator().as_slice().to_vec()
    }
}

#[test]
fn two_sources_of_the_mathematics_understand_each_other() {
    let mut ann = Member::new(OpenMlsRustCrypto::default());
    let mut ben = Member::new(Other::default());
    let mut cat = Member::new(OpenMlsRustCrypto::default());
    ann.start("ann");
    let (_, welcome) = ann.add(&ben.package("ben"));
    ben.join(&welcome, ann.tree());
    let (change, welcome) = ben.add(&cat.package("cat"));
    assert_eq!(ann.read(&change), None);
    cat.join(&welcome, ben.tree());
    for turn in 0..3 {
        let change = match turn {
            0 => ann.change(),
            1 => ben.change(),
            _ => cat.change(),
        };
        if turn != 0 {
            ann.read(&change);
        }
        if turn != 1 {
            ben.read(&change);
        }
        if turn != 2 {
            cat.read(&change);
        }
        let text = ann.write("from the one");
        assert_eq!(ben.read(&text).as_deref(), Some("from the one"));
        cat.read(&text);
        let text = ben.write("from the other");
        assert_eq!(ann.read(&text).as_deref(), Some("from the other"));
        assert_eq!(cat.read(&text).as_deref(), Some("from the other"));
        assert_eq!(ann.agreement(), ben.agreement());
        assert_eq!(cat.agreement(), ben.agreement());
    }
}

#[test]
fn each_seals_and_signs_for_the_other() {
    fn both(one: &impl OpenMlsCrypto, two: &impl OpenMlsCrypto) {
        let config = || SUITE.hpke_config();
        let seed: Vec<u8> = (0..48).collect();
        let (keys, same) = (
            one.derive_hpke_keypair(config(), &seed).unwrap(),
            two.derive_hpke_keypair(config(), &seed).unwrap(),
        );
        assert_eq!(keys.public, same.public);
        let sealed: HpkeCiphertext = one
            .hpke_seal(config(), &keys.public, b"info", b"beside", b"sealed")
            .unwrap();
        let opened = two.hpke_open(config(), &sealed, &same.private, b"info", b"beside");
        assert_eq!(opened.unwrap(), b"sealed");
        assert!(two
            .hpke_open(config(), &sealed, &same.private, b"info", b"another")
            .is_err());

        let scheme = SUITE.signature_algorithm();
        let (private, public) = one.signature_key_gen(scheme).unwrap();
        let signature = one.sign(scheme, b"signed", &private).unwrap();
        two.verify_signature(scheme, b"signed", &public, &signature)
            .unwrap();
        assert!(two
            .verify_signature(scheme, b"another", &public, &signature)
            .is_err());
    }
    let (one, two) = (OpenMlsRustCrypto::default(), Other::default());
    both(one.crypto(), two.crypto());
    both(two.crypto(), one.crypto());
}
