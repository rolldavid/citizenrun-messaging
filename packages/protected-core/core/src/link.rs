//! Taking another device in. The new one shows a code; the old one reads it, signs the new one onto the
//! list, brings it into the own group and seals an answer. The code goes from screen to camera and never
//! to a server, so a server can neither answer in the old device's place nor offer a device of its own.

use std::collections::HashMap;

use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::binding::Kind;
use crate::chats::{ChangeInput, ChatBrief, DevicePackage, DeviceRef, JoinInput, PreparedChange};
use crate::core::{Core, ListView, SignedEntry};
use crate::crypto::{Crypto, Key, Sealed};
use crate::error::{Error, Result};
use crate::json::{base64, unbase64, Hex, Raw, Uid};
use crate::limits::{max, CONTRACT_VERSION, LINK_ANSWER_SECONDS, LINK_SECONDS};
use crate::lists::{claims, comer_content, sign_comer, Action, Class, Comer, List, COMER, NO_LIST};
use crate::names::{read_package, Name};
use crate::recovery::{CopyKeys, EntryWithCopy, Touch};
use crate::state::DeviceState;
use crate::wire::{Format, Hash, Id, Reader, Writer};

const PREFIX: &str = "pc-link1:";
const ANSWER: &str = "Link answer";
/// The version of an offer.
const OFFER: u16 = 2;

/// What a new device offers. Whoever saw its hash in the code knows that all of it is the device's own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
    pub request: Id,
    pub name: Name,
    pub class: Class,
    pub key: Vec<u8>,
    pub package: Vec<u8>,
    /// For the one answer.
    pub answer_key: Vec<u8>,
    pub expires_at: u64,
    pub contract: u16,
    /// The list the device expects to come onto. Programs of before put `NO_LIST` here.
    pub expects: Hash,
    /// What the key of the copy is sealed for.
    pub copy: Vec<u8>,
    /// The signature that goes into the entry.
    pub comer: Vec<u8>,
}
impl Offer {
    pub fn bytes(&self) -> Vec<u8> {
        Writer::of_version(Format::LinkOffer, OFFER)
            .raw(&self.request)
            .raw(&self.name.account)
            .raw(&self.name.device)
            .u8(self.class as u8)
            .vec(&self.key)
            .vec(&self.package)
            .vec(&self.answer_key)
            .u64(self.expires_at)
            .u16(self.contract)
            .raw(&self.expects)
            .vec(&self.copy)
            .vec(&self.comer)
            .done()
    }

    /// Reads an offer and checks what the device claims about itself.
    pub fn read(crypto: &Crypto, bytes: &[u8], now: u64) -> Result<Self> {
        let (mut r, version) = Reader::up_to(Format::LinkOffer, OFFER, bytes, max::LINK_OFFER)?;
        // An offer lives for minutes, and one that does not name a list could be shown to another.
        if version != OFFER {
            return Err(Error::LinkMismatch);
        }
        let offer = Self {
            request: r.id()?,
            name: Name {
                account: r.id()?,
                device: r.id()?,
            },
            class: Class::read(r.u8()?)?,
            key: r.vec()?.to_vec(),
            package: r.vec()?.to_vec(),
            answer_key: r.vec()?.to_vec(),
            expires_at: r.count()?,
            contract: r.u16()?,
            expects: r.array()?,
            copy: r.vec()?.to_vec(),
            comer: r.vec()?.to_vec(),
        };
        r.end()?;
        if offer.contract > CONTRACT_VERSION {
            return Err(Error::TooNew);
        }
        let Name { account, device } = offer.name;
        let content = comer_content(
            account,
            device,
            offer.class,
            Some(offer.request),
            &offer.key,
            Some((offer.expects, &offer.copy)),
        );
        crypto.verify(&offer.key, COMER, &content, &offer.comer)?;
        let (package, name) = read_package(crypto, &offer.package, now)?;
        let is_its = name == offer.name
            && package.leaf_node().signature_key().as_slice() == offer.key
            && offer.class != Class::Recovery;
        if is_its {
            Ok(offer)
        } else {
            Err(Error::LinkMismatch)
        }
    }
}

struct Code {
    request: Id,
    offer: Hash,
    secret: Key,
}
impl Code {
    fn text(&self) -> String {
        let bytes = Writer::new(Format::LinkCode)
            .raw(&self.request)
            .raw(&self.offer)
            .raw(self.secret.as_slice())
            .done();
        let text = Zeroizing::new(base64(&Zeroizing::new(bytes)));
        format!("{PREFIX}{}", *text)
    }
    fn read(text: &str) -> Result<Self> {
        let bytes = text.strip_prefix(PREFIX).ok_or(Error::Malformed)?;
        if bytes.len() > max::LINK_CODE {
            return Err(Error::Malformed);
        }
        let bytes = Zeroizing::new(unbase64(bytes)?);
        let mut r = Reader::new(Format::LinkCode, &bytes, max::LINK_CODE)?;
        let code = Self {
            request: r.id()?,
            offer: r.array()?,
            secret: Zeroizing::new(r.array()?),
        };
        r.end()?;
        Ok(code)
    }
}

/// What the new device remembers of the code it shows. Sealed with the rest of its record.
#[derive(Serialize, Deserialize)]
pub struct Shown {
    request: Uid,
    secret: Raw,
    answer_key: Raw,
    expires_at: u64,
}
impl Shown {
    /// Whether the time is over in which an answer is taken. It is that of the server.
    pub fn is_over(&self, now: u64) -> bool {
        now > self.expires_at + (LINK_ANSWER_SECONDS - LINK_SECONDS)
    }
}
impl Drop for Shown {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.secret.0);
        zeroize::Zeroize::zeroize(&mut self.answer_key.0);
    }
}

/// Offers a person looked at on this device, in memory alone.
pub type Requests = HashMap<Id, (Offer, Key)>;

/// What the answer names. Everything the new device takes from the server has to match it.
struct Answer {
    account: Id,
    identity: Hash,
    entry: Hash,
    invitation: Hash,
}
impl Answer {
    fn bytes(&self) -> Vec<u8> {
        Writer::default()
            .raw(&self.account)
            .raw(&self.identity)
            .raw(&self.entry)
            .raw(&self.invitation)
            .done()
    }
    fn read(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::plain(bytes);
        let answer = Self {
            account: r.id()?,
            identity: r.array()?,
            entry: r.array()?,
            invitation: r.array()?,
        };
        r.end()?;
        Ok(answer)
    }
}
fn hash_of_invitation(crypto: &Crypto, welcome: &[u8], secrets: &[u8]) -> Result<Hash> {
    crypto.hash(&Writer::default().vec(welcome).vec(secrets).done())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkCode {
    pub request: Uid,
    pub text: String,
    pub offer: Raw,
    pub expires_at: u64,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkRequestView {
    pub request: Uid,
    pub account: Uid,
    pub device: Uid,
    pub device_class: Class,
    pub expires_at: u64,
}
pub struct LinkApproval {
    pub entry: SignedEntry,
    pub answer: Vec<u8>,
    pub own_change: PreparedChange,
    pub copy: Option<CopyKeys>,
}

impl Core {
    /// The new device. Another call makes another code and ends the one before. `entries`: the account's list
    /// as the server gives it. This device signs for that list alone: a server that gives a false one lets
    /// nobody in, and once it has signed for one, a code for another needs a device begun anew.
    pub fn link_show(&mut self, entries: &[Raw], now: u64) -> Result<LinkCode> {
        if !matches!(self.device.state, DeviceState::New | DeviceState::Linking) {
            return Err(Error::DeviceNotActive);
        }
        let expects = List::new_here(&self.crypto, self.known.account, entries, now)?.identity;
        if self.device.state == DeviceState::Linking && self.device.expects != Some(Hex(expects)) {
            return Err(Error::LinkMismatch);
        }
        let keys = self.device.keys.pair()?;
        let name = self.name();
        let request = self.crypto.id()?;
        self.packages = OpenMlsRustCrypto::default();
        let package = self.package(false, now)?;
        let answer = self.crypto.new_hpke_keys()?;
        let copy = self.device.copy_public(&self.crypto)?;
        let offer = Offer {
            request,
            name,
            class: self.class,
            key: keys.public().to_vec(),
            package,
            answer_key: answer.public.clone(),
            expires_at: now + LINK_SECONDS,
            contract: CONTRACT_VERSION,
            expects,
            comer: self.sign_comer_for(&keys, request, expects, &copy)?,
            copy,
        };
        let bytes = offer.bytes();
        let code = Code {
            request,
            offer: self.crypto.hash(&bytes)?,
            secret: Zeroizing::new(self.crypto.random()?),
        };
        self.device.link = Some(Shown {
            request: Uid(request),
            secret: Raw(code.secret.to_vec()),
            answer_key: Raw(answer.private.to_vec()),
            expires_at: offer.expires_at,
        });
        self.device.state = DeviceState::Linking;
        self.device.expects = Some(Hex(expects));
        self.save_packages()?;
        self.save_device()?;
        Ok(LinkCode {
            request: Uid(request),
            text: code.text(),
            offer: Raw(bytes),
            expires_at: offer.expires_at,
        })
    }
    fn sign_comer_for(
        &self,
        keys: &SignatureKeyPair,
        request: Id,
        expects: Hash,
        copy: &[u8],
    ) -> Result<Vec<u8>> {
        let Name { account, device } = self.name();
        sign_comer(
            &self.crypto,
            keys,
            account,
            device,
            self.class,
            Some(request),
            expects,
            copy,
        )
    }

    /// The old device: `text` is what the camera read, `offer` what the server gave for it.
    pub fn link_read(&mut self, text: &str, offer: &[u8], now: u64) -> Result<LinkRequestView> {
        self.must_be_active()?;
        self.must_be_one_list()?;
        let code = Code::read(text)?;
        if self.crypto.hash(offer)? != code.offer {
            return Err(Error::LinkMismatch);
        }
        let offer = Offer::read(&self.crypto, offer, now)?;
        if offer.request != code.request || offer.name.account != self.known.account {
            return Err(Error::LinkMismatch);
        }
        // Programs from before the list was given to a new device name none.
        if ![NO_LIST, self.own()?.identity].contains(&offer.expects) {
            return Err(Error::LinkMismatch);
        }
        if offer.expires_at < now {
            return Err(Error::LinkExpired);
        }
        let view = LinkRequestView {
            request: Uid(offer.request),
            account: Uid(offer.name.account),
            device: Uid(offer.name.device),
            device_class: offer.class,
            expires_at: offer.expires_at,
        };
        self.forget_codes(now);
        self.requests.insert(offer.request, (offer, code.secret));
        Ok(view)
    }

    /// After the person has unlocked the device and said yes. It may be called again when another change of
    /// the own group was faster: the entry is the same one then, and only the change is new. `gone`: who goes
    /// for the new one, in a full list alone.
    pub fn link_approve(
        &mut self,
        request: &Id,
        gone: Option<Id>,
        touch: Option<&Touch>,
        now: u64,
    ) -> Result<LinkApproval> {
        self.must_be_active()?;
        self.must_be_one_list()?;
        let (offer, secret) = self
            .requests
            .get(request)
            .cloned()
            .ok_or(Error::LinkMismatch)?;
        if offer.expires_at < now {
            return Err(Error::LinkExpired);
        }
        let own = self
            .chats
            .iter()
            .find(|(_, chat)| chat.binding.kind == Kind::Own)
            .map(|(id, _)| Uid(*id))
            .ok_or(Error::ChatNotOpen)?;
        let touch = self.touch(touch, now)?;
        let own_list = self.own()?;
        match gone {
            None if own_list.is_full() => return Err(Error::TooManyDevices),
            Some(_) if !own_list.is_full() => return Err(Error::ListInvalid),
            _ => {}
        }
        let signed = self.entry_pending(own_list).map(|s| s.entry.0.clone());
        let is_same = |entry: &Vec<u8>| {
            let claim = claims(entry);
            claim.is_ok_and(|(e, _)| e.request == Some(offer.request) && e.gone == gone)
        };
        let entry = match signed.filter(is_same) {
            Some(entry) => self.signed(entry)?,
            None => self.sign_with(
                if gone.is_some() {
                    Action::Swap
                } else {
                    Action::Add
                },
                offer.name.device,
                offer.class,
                &offer.key,
                Some(Comer {
                    signature: &offer.comer,
                    request: Some(offer.request),
                    expects: offer.expects,
                    copy: &offer.copy,
                }),
                gone,
                touch.as_ref(),
                now,
            )?,
        };

        // The change goes by the list with the new device, which counts once the server has taken it.
        let before = self.own()?.clone();
        let mut after = before.clone();
        after.next(&self.crypto, &entry.entry)?;
        let hash = after.hash();
        let identity = after.identity;
        self.known.own = Some(after);
        let goes = |device| DeviceRef {
            account: Uid(offer.name.account),
            device: Uid(device),
        };
        let change = self.chat_change(ChangeInput {
            chat: own,
            add: vec![DevicePackage {
                account: Uid(offer.name.account),
                device: Uid(offer.name.device),
                package: Raw(offer.package.clone()),
            }],
            remove: gone.into_iter().map(goes).collect(),
            roster: Vec::new(),
            invites: Vec::new(),
            roles_given: Vec::new(),
            now,
        });
        self.known.own = Some(before);
        let own_change = change?;

        let invitation = own_change.invitation.as_ref().ok_or(Error::Internal)?;
        let [secrets] = invitation.devices.as_slice() else {
            return Err(Error::Internal);
        };
        let answer = Answer {
            account: self.known.account,
            identity,
            entry: hash,
            invitation: hash_of_invitation(
                &self.crypto,
                &invitation.welcome.0,
                &secrets.secrets.0,
            )?,
        };
        let header = Writer::new(Format::LinkAnswer).done();
        let sealed = self.crypto.hpke_seal_psk(
            &offer.answer_key,
            ANSWER,
            &header,
            &answer.bytes(),
            &secret,
            request,
        )?;
        let answer = Writer::new(Format::LinkAnswer)
            .vec(&sealed.kem)
            .vec(&sealed.sealed)
            .done();
        let EntryWithCopy {
            signed: entry,
            copy,
        } = self.with_copy(entry)?;
        Ok(LinkApproval {
            entry,
            answer,
            own_change,
            copy,
        })
    }

    /// The new device, once the server has the answer. Nothing counts before all of it holds.
    pub fn link_finish(
        &mut self,
        entries: &[Raw],
        answer: &[u8],
        join: JoinInput,
    ) -> Result<(ListView, ChatBrief)> {
        let now = join.now;
        let shown = match (&self.device.link, self.device.state) {
            (Some(shown), DeviceState::Linking) => shown,
            // Its secret is forgotten.
            (None, DeviceState::Linking) => return Err(Error::LinkExpired),
            _ => return Err(Error::LinkMismatch),
        };
        if shown.is_over(now) {
            return Err(Error::LinkExpired);
        }
        let request = shown.request.0;
        let mut r = Reader::new(Format::LinkAnswer, answer, max::LINK_ANSWER)?;
        let sealed = Sealed {
            kem: r.vec()?.to_vec(),
            sealed: r.vec()?.to_vec(),
        };
        r.end()?;
        let secret = Zeroizing::new(
            shown
                .secret
                .0
                .as_slice()
                .try_into()
                .map_err(|_| Error::StateDamaged)?,
        );
        let header = Writer::new(Format::LinkAnswer).done();
        let plain = self
            .crypto
            .hpke_open_psk(
                &shown.answer_key.0,
                ANSWER,
                &header,
                &sealed,
                &secret,
                &request,
            )
            .ok_or(Error::LinkMismatch)?;
        let answer = Answer::read(&plain)?;

        let list = List::new_here(&self.crypto, self.known.account, entries, now)?;
        let named = list.entries.iter().find(|(_, hash)| *hash == answer.entry);
        let own = self.name();
        let is_named = named
            .is_some_and(|(entry, _)| entry.device == own.device && entry.request == Some(request));
        let stands = list
            .device(&own.device)
            .is_some_and(|d| d.key == self.device.keys.public() && d.class == self.class);
        let invitation = hash_of_invitation(&self.crypto, &join.welcome.0, &join.secrets.0)?;
        if answer.account != own.account
            || answer.identity != list.identity
            || answer.invitation != invitation
            || join.expected.kind != Kind::Own
            || !is_named
            || !stands
        {
            return Err(Error::LinkMismatch);
        }

        self.known.own = Some(list);
        self.device.state = DeviceState::Waiting;
        let joined = self.chat_join(join);
        let brief = match joined {
            Ok(brief) => brief,
            Err(error) => {
                self.known.own = None;
                self.device.state = DeviceState::Linking;
                return Err(error);
            }
        };
        self.device.link = None;
        self.device.entries = entries.to_vec();
        self.device.identity = Some(Hex(answer.identity));
        self.save_device()?;
        Ok((self.own_list(now).ok_or(Error::Internal)?, brief))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::DeviceRecord;

    /// The library compares the lifetime of a package with the clock of the computer.
    static NOW: std::sync::LazyLock<u64> =
        std::sync::LazyLock::new(|| std::time::UNIX_EPOCH.elapsed().unwrap().as_secs());
    const KEY: [u8; 32] = [5; 32];

    fn device() -> Core {
        let key = Zeroizing::new(KEY);
        let mut core = Core::open(
            crate::wire::id_of([1; 16]),
            Class::Ios,
            key,
            Vec::new(),
            None,
        )
        .unwrap();
        core.begin(*NOW).unwrap();
        core
    }
    /// What stands on the disk of the code this device shows.
    fn on_disk(core: &mut Core) -> bool {
        let mut writes = core.take_writes().into_iter();
        let record = writes.rfind(|w| w.key == "device").unwrap();
        let sealed = record.value.unwrap().0;
        let sealer = &core.sealer;
        let record: DeviceRecord = sealer.open_json(&core.crypto, "device", &sealed).unwrap();
        record.link.is_some()
    }

    #[test]
    fn the_secret_of_a_code_that_was_shown_goes_with_its_time_and_with_a_new_beginning() {
        let mut core = device();
        let entries = [Raw(device().list_first(*NOW).unwrap().entry)];
        core.link_show(&entries, *NOW).unwrap();
        assert!(on_disk(&mut core));
        core.begin(*NOW + LINK_ANSWER_SECONDS).unwrap();
        assert!(core.device.link.is_some());
        core.begin(*NOW + LINK_ANSWER_SECONDS + 1).unwrap();
        assert!(core.device.link.is_none() && !on_disk(&mut core));
        assert_eq!(core.state(), DeviceState::Linking);

        core.link_show(&entries, *NOW).unwrap();
        let entry = core.list_reset(*NOW).unwrap().entry;
        core.list_accepted(&entry, *NOW).unwrap();
        assert!(core.device.link.is_none() && !on_disk(&mut core));
    }

    #[test]
    fn the_secret_of_a_code_that_was_read_goes_with_its_time_and_with_its_use() {
        let mut old = device();
        let entry = old.list_first(*NOW).unwrap().entry;
        old.list_accepted(&entry, *NOW).unwrap();
        let mut new = device();
        let code = new.link_show(&old.list_own_from(0), *NOW).unwrap();
        let read = |old: &mut Core| {
            old.link_read(&code.text, &code.offer.0, *NOW).unwrap();
            assert_eq!(old.requests.len(), 1);
        };
        let later = |old: &mut Core, at: u64| {
            let of = serde_json::json!({ "now": *NOW + at });
            old.call("lists.own", of).unwrap();
            old.requests.len()
        };
        read(&mut old);
        assert_eq!(later(&mut old, LINK_SECONDS), 1);
        assert_eq!(later(&mut old, LINK_SECONDS + 1), 0);

        read(&mut old);
        let offer = old.requests[&code.request.0].0.clone();
        let comer = Some(Comer {
            signature: &offer.comer,
            request: Some(offer.request),
            expects: offer.expects,
            copy: &offer.copy,
        });
        let name = offer.name.device;
        let entry = old.sign_own(Action::Add, name, offer.class, &offer.key, comer, *NOW);
        old.list_accepted(&entry.unwrap().entry, *NOW).unwrap();
        assert!(old.requests.is_empty());
    }
}
