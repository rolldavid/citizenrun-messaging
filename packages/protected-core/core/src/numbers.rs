//! The number two people compare: the numeric fingerprint that WhatsApp's encryption overview describes
//! step by step and Signal's announcement of safety numbers explains. The identity of a person's device
//! list stands where theirs has the identity key, and the account id where theirs has the phone number.

use serde::Serialize;

use crate::core::{ContactView, Core, ListView};
use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::json::{base64, Hex};
use crate::state::Compared;
use crate::wire::{Format, Hash, Id, Writer};

const ROUNDS: usize = 5_200;
const PREFIX: &str = "pc-compare1:";
type Fingerprint = [u8; 32];

#[derive(Debug, Serialize)]
pub struct SafetyNumber {
    pub digits: Vec<String>,
    pub code: String,
    pub own: ListView,
    pub other: ListView,
}

/// SHA-512, 5,200 times, of which the first bytes count.
fn fingerprint(crypto: &Crypto, identity: &Hash, account: &Id) -> Result<Fingerprint> {
    let mut hash = [identity.as_slice(), account].concat();
    for _ in 0..ROUNDS {
        hash = crypto.hash_512(&hash)?;
    }
    hash[..32].try_into().map_err(|_| Error::Internal)
}

/// Six groups of five digits, each out of five bytes; the last two bytes are for the code alone.
fn digits(fingerprint: &Fingerprint) -> Vec<String> {
    let groups = fingerprint[..30].as_chunks::<5>().0;
    groups
        .iter()
        .map(|group| {
            let number = group
                .iter()
                .fold(0u64, |sum, byte| sum << 8 | u64::from(*byte));
            format!("{:05}", number % 100_000)
        })
        .collect()
}

/// The same for both people, whoever asks: the smaller account stands first.
pub fn number_of(crypto: &Crypto, people: [(Id, Hash); 2]) -> Result<(Vec<String>, String)> {
    let mut people = people;
    people.sort();
    let mut all = Vec::new();
    let mut code = Writer::new(Format::CompareCode);
    for (account, identity) in people {
        let fingerprint = fingerprint(crypto, &identity, &account)?;
        all.extend(digits(&fingerprint));
        code = code.raw(&account).raw(&fingerprint);
    }
    Ok((all, format!("{PREFIX}{}", base64(&code.done()))))
}

impl Core {
    pub fn number(&self, account: &Id, now: u64) -> Result<SafetyNumber> {
        let own = self.own_list(now).ok_or(Error::DeviceNotActive)?;
        if *account == own.account.0 {
            return Err(Error::Malformed);
        }
        let other = self.list_view(account, now).ok_or(Error::UnknownChat)?;
        let of = |list: &ListView| (list.account.0, list.identity.0);
        let (digits, code) = number_of(&self.crypto, [of(&own), of(&other)])?;
        Ok(SafetyNumber {
            digits,
            code,
            own,
            other,
        })
    }

    /// `code` is what the camera read, or the one that stood on the screen with the digits the person
    /// says are the same. Another list may have come since then: only the code of now is remembered.
    pub fn compare(&mut self, account: &Id, code: &str, now: u64) -> Result<(bool, ContactView)> {
        let number = self.number(account, now)?;
        let matches = code == number.code;
        if matches {
            self.remember_compared(
                account,
                Compared {
                    at: now,
                    identity: Hex(number.other.identity.0),
                    own: Hex(number.own.identity.0),
                    is_over: false,
                    turns: self.device.turns,
                },
            )?;
        }
        Ok((matches, self.contact(account, now)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Made with another implementation, `hashlib` of Python, from the published steps.
    #[test]
    fn digits_are_those_of_the_published_steps() {
        let crypto = Crypto::default();
        let (ann, ben) = (([1; 16], [0xa1; 48]), ([2; 16], [0xb2; 48]));
        let (one, code) = number_of(&crypto, [ann, ben]).unwrap();
        let (two, same) = number_of(&crypto, [ben, ann]).unwrap();
        assert_eq!((&one, &code), (&two, &same));
        assert_eq!(
            one.join(" "),
            "60082 39030 22393 94863 99908 12379 38254 87260 98336 39739 84897 77221"
        );
        assert_eq!(code, "pc-compare1:AAoAAQAgAQEBAQEBAQEBAQEBAQEBAUlpn0xySaYMVnbeQgdsGRL2gYXPPuFA6QQuQU9PmzifAgICAgICAgICAgICAgICAibNxBoOx9mp-Zxz6hOyABuv2lo7ZwBFesHBnpbkxb9-");
        let (other, _) = number_of(&crypto, [ann, ([2; 16], [0xb3; 48])]).unwrap();
        assert_eq!(one[..6], other[..6]);
        assert_ne!(one[6..], other[6..]);
    }
}
