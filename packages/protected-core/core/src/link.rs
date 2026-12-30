//! Taking another device in. The new one shows a code; the old one reads it, signs the new one onto the
//! list, brings it into the own group and seals an answer. The code goes from screen to camera and never
//! to a server, so a server can neither answer in the old device's place nor offer a device of its own.

use std::collections::HashMap;

use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::binding::Kind;
use crate::chats::{ChangeInput, ChatBrief, DevicePackage, JoinInput, PreparedChange};
use crate::core::{Core, ListView, SignedEntry};
use crate::crypto::{Crypto, Key, Sealed};
use crate::error::{Error, Result};
use crate::json::{base64, unbase64, Raw, Uid};
use crate::limits::{max, CONTRACT_VERSION, LINK_SECONDS};
use crate::lists::{comer_content, sign_comer, Action, Class, List, COMER};
use crate::names::{read_package, Name};
use crate::state::DeviceState;
use crate::wire::{Format, Hash, Id, Reader, Writer};

const PREFIX: &str = "pc-link1:";
const ANSWER: &str = "Link answer";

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
    /// The signature that goes into the entry.
    pub comer: Vec<u8>,
}
impl Offer {
    pub fn bytes(&self) -> Vec<u8> {
        Writer::new(Format::LinkOffer)
            .raw(&self.request)
            .raw(&self.name.account)
            .raw(&self.name.device)
            .u8(self.class as u8)
            .vec(&self.key)
            .vec(&self.package)
            .vec(&self.answer_key)
            .u64(self.expires_at)
            .u16(self.contract)
            .vec(&self.comer)
            .done()
    }

    /// Reads an offer and checks what the device claims about itself.
    pub fn read(crypto: &Crypto, bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(Format::LinkOffer, bytes, max::LINK_OFFER)?;
        let offer = Self {
            request: r.array()?,
            name: Name {
                account: r.array()?,
                device: r.array()?,
            },
            class: Class::read(r.u8()?)?,
            key: r.vec()?.to_vec(),
            package: r.vec()?.to_vec(),
            answer_key: r.vec()?.to_vec(),
            expires_at: r.count()?,
            contract: r.u16()?,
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
        );
        crypto.verify(&offer.key, COMER, &content, &offer.comer)?;
        let (package, name) = read_package(crypto, &offer.package)?;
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
        format!("{PREFIX}{}", base64(&Zeroizing::new(bytes)))
    }
    fn read(text: &str) -> Result<Self> {
        let bytes = text.strip_prefix(PREFIX).ok_or(Error::Malformed)?;
        if bytes.len() > max::LINK_CODE {
            return Err(Error::Malformed);
        }
        let bytes = Zeroizing::new(unbase64(bytes)?);
        let mut r = Reader::new(Format::LinkCode, &bytes, max::LINK_CODE)?;
        let code = Self {
            request: r.array()?,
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
            account: r.array()?,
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
}

impl Core {
    /// The new device. Another call makes another code and ends the one before.
    pub fn link_show(&mut self, now: u64) -> Result<LinkCode> {
        if !matches!(self.device.state, DeviceState::New | DeviceState::Linking) {
            return Err(Error::DeviceNotActive);
        }
        let keys = self.device.keys.pair()?;
        let name = self.name();
        let request = self.crypto.id()?;
        self.packages = OpenMlsRustCrypto::default();
        let package = self.package(false, now)?;
        let answer = self.crypto.new_hpke_keys()?;
        let offer = Offer {
            request,
            name,
            class: self.class,
            key: keys.public().to_vec(),
            package,
            answer_key: answer.public.clone(),
            expires_at: now + LINK_SECONDS,
            contract: CONTRACT_VERSION,
            comer: self.sign_comer_for(&keys, request)?,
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
        self.save_packages()?;
        self.save_device()?;
        Ok(LinkCode {
            request: Uid(request),
            text: code.text(),
            offer: Raw(bytes),
            expires_at: offer.expires_at,
        })
    }
    fn sign_comer_for(&self, keys: &SignatureKeyPair, request: Id) -> Result<Vec<u8>> {
        let Name { account, device } = self.name();
        sign_comer(
            &self.crypto,
            keys,
            account,
            device,
            self.class,
            Some(request),
        )
    }

    /// The old device: `text` is what the camera read, `offer` what the server gave for it.
    pub fn link_read(&mut self, text: &str, offer: &[u8], now: u64) -> Result<LinkRequestView> {
        self.must_be_active()?;
        let code = Code::read(text)?;
        if self.crypto.hash(offer)? != code.offer {
            return Err(Error::LinkMismatch);
        }
        let offer = Offer::read(&self.crypto, offer)?;
        if offer.request != code.request || offer.name.account != self.known.account {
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
        self.requests
            .retain(|_, (offer, _)| offer.expires_at >= now);
        self.requests.insert(offer.request, (offer, code.secret));
        Ok(view)
    }

    /// After the person has unlocked the device and said yes. It may be called again when the server
    /// has refused what came out of it.
    pub fn link_approve(&mut self, request: &Id, now: u64) -> Result<LinkApproval> {
        self.must_be_active()?;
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
        let entry = self.sign_own(
            Action::Add,
            offer.name.device,
            offer.class,
            &offer.key,
            Some((&offer.comer, Some(offer.request))),
            now,
        )?;

        // The change goes by the list with the new device, which counts once the server has taken it.
        let before = self.own()?.clone();
        let mut after = before.clone();
        after.next(&self.crypto, &entry.entry)?;
        let hash = after.hash();
        let identity = after.identity;
        self.known.own = Some(after);
        let change = self.chat_change(ChangeInput {
            chat: own,
            add: vec![DevicePackage {
                account: Uid(offer.name.account),
                device: Uid(offer.name.device),
                package: Raw(offer.package.clone()),
            }],
            remove: Vec::new(),
            roster: Vec::new(),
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
        Ok(LinkApproval {
            entry,
            answer,
            own_change,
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
            _ => return Err(Error::LinkMismatch),
        };
        if shown.expires_at < now {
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

        let list = List::read(&self.crypto, self.known.account, entries)?;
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
        self.save_device()?;
        Ok((self.own_list(now).ok_or(Error::Internal)?, brief))
    }
}
