//! What is on the wire, read without the library: numbers and lengths against the standards.

use private_chat_core::{Device, Error, OpenMlsRustCrypto, SUITE_NUMBER};

const ML_KEM_1024_KEY: usize = 1568;
const ML_DSA_87_KEY: usize = 2592;
const ML_DSA_87_SIGNATURE: usize = 4627;

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> &'a [u8] {
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        head
    }
    fn number(&mut self) -> u16 {
        u16::from_be_bytes(self.take(2).try_into().unwrap())
    }
    /// The variable-size length of RFC 9420, 2.1.2.
    fn vector(&mut self) -> &'a [u8] {
        let first = self.0[0];
        let len = match first >> 6 {
            0 => usize::from(self.take(1)[0]),
            1 => usize::from(self.number() & 0x3fff),
            _ => u32::from_be_bytes(self.take(4).try_into().unwrap()) as usize & 0x3fff_ffff,
        };
        self.take(len)
    }
}

#[test]
fn a_key_package_names_the_suite_and_has_the_sizes_of_the_standards() {
    let device = Device::<OpenMlsRustCrypto>::new(b"ada/1").unwrap();
    let bytes = device.key_package().unwrap();
    let mut r = Reader(&bytes);
    assert_eq!(r.number(), 1, "mls10");
    assert_eq!(r.number(), 5, "a key package");
    assert_eq!(r.number(), 1, "mls10");
    assert_eq!(r.number(), SUITE_NUMBER);
    assert_eq!(r.vector().len(), ML_KEM_1024_KEY, "init key");
    assert_eq!(r.vector().len(), ML_KEM_1024_KEY, "encryption key");
    let key = r.vector();
    assert_eq!(key.len(), ML_DSA_87_KEY, "signature key");
    assert_eq!(key, device.public_key());
    assert_eq!(r.number(), 1, "basic credential");
    assert_eq!(r.vector(), b"ada/1");
    let _versions = r.vector();
    assert_eq!(r.vector(), SUITE_NUMBER.to_be_bytes(), "the only suite it offers");
    let (_extensions, _proposals, _credentials) = (r.vector(), r.vector(), r.vector());
    assert_eq!(r.take(1), [1], "made for a key package");
    r.take(16);
    let _extensions = r.vector();
    assert_eq!(r.vector().len(), ML_DSA_87_SIGNATURE, "signature of the leaf");
    let _extensions = r.vector();
    assert_eq!(r.vector().len(), ML_DSA_87_SIGNATURE, "signature of the package");
    assert!(r.0.is_empty());
}

#[test]
fn a_key_package_of_another_suite_is_refused() {
    let mut ada = Device::<OpenMlsRustCrypto>::new(b"ada/1").unwrap();
    ada.start(b"room").unwrap();
    let ben = Device::<OpenMlsRustCrypto>::new(b"ben/1").unwrap();
    let mut bytes = ben.key_package().unwrap();
    for other in [0x0001u16, 0x0017, 0x0906] {
        bytes[6..8].copy_from_slice(&other.to_be_bytes());
        assert!(ada.change(b"room", &[bytes.clone()], &[]).is_err());
    }
    assert_eq!(ada.change(b"room", &[b"nothing".to_vec()], &[]).unwrap_err(), Error::Malformed);
}
