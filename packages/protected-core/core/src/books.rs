//! What a device knows of the lists of one account, and what an answer of the server does to it.
//!
//! Nothing known is given up for something that came in. An answer is read on copies, names one account as
//! it is now, and either all of it is taken or nothing. When it is taken, the device ends with the identity
//! the answer ends with: a success never leaves it with another one.

use crate::core::{entry_view, EntryView};
use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::json::{Hex, Raw};
use crate::limits::{FORMER_LISTS, IDENTITIES, LIST_AHEAD};
use crate::lists::{claims, hash_of, not_ahead, Entry, List};
use crate::state::Past;
use crate::wire::{Hash, Id};

/// A list with the bytes it was read from.
#[derive(Clone)]
pub struct Book {
    pub list: List,
    pub kept: Vec<Raw>,
    /// Two true entries under one number were seen.
    pub fraud: bool,
}
impl Book {
    fn begin(crypto: &Crypto, account: Id, first: &Raw) -> Result<Self> {
        Ok(Self {
            list: List::begin(crypto, account, &first.0)?,
            kept: vec![first.clone()],
            fraud: false,
        })
    }

    /// Whether another true entry stands under a number of this list. Only a true signature makes it a
    /// proof: anybody can write a false one. `None`: the list does not reach that far yet.
    fn differs(&self, crypto: &Crypto, one: &Claimed) -> Result<Option<bool>> {
        let number = one.entry.number;
        if number == 0 || number > self.list.number() {
            return Ok(None);
        }
        let before = number as usize - 1;
        if self.list.entries[before].1 == one.hash {
            return Ok(Some(false));
        }
        List::read(crypto, self.list.account, &self.kept[..before])?.next(crypto, &one.bytes.0)?;
        Ok(Some(true))
    }

    pub fn past(&self, is_ended: bool) -> Past {
        Past {
            identity: Hex(self.list.identity),
            number: self.list.number(),
            hash: Hex(self.list.hash()),
            is_out: self.fraud || is_ended,
        }
    }
}

/// All a device knows of the lists of one account.
#[derive(Clone, Default)]
pub struct Shelf {
    pub book: Option<Book>,
    /// Lists of identities before, the newest last, and before those the ones of which the end alone is kept.
    pub former: Vec<Book>,
    pub past: Vec<Past>,
    /// The identity that is never forgotten: the one whose list this device came onto.
    pub keep: Option<Hash>,
}
/// What an answer comes to, when all of it holds.
pub struct Told {
    pub book: Book,
    pub former: Vec<Book>,
    pub past: Vec<Past>,
    pub news: Vec<EntryView>,
    /// Another identity than before, a new one or one of before.
    pub changed: bool,
}

/// An entry as it says it is.
struct Claimed<'a> {
    bytes: &'a Raw,
    entry: Entry,
    is_first: bool,
    hash: Hash,
    identity: Hash,
}
impl<'a> Claimed<'a> {
    fn read(crypto: &Crypto, bytes: &'a Raw) -> Result<Self> {
        let (entry, is_first) = claims(&bytes.0)?;
        let hash = hash_of(crypto, &bytes.0)?;
        Ok(Self {
            bytes,
            identity: entry.identity.unwrap_or(hash),
            entry,
            is_first,
            hash,
        })
    }
}

impl Shelf {
    /// `is_named`: whether the log, or without a log the server, says that the account has this identity.
    pub fn told(
        mut self,
        crypto: &Crypto,
        account: Id,
        entries: &[Raw],
        is_named: impl Fn(&Hash) -> bool,
        now: u64,
    ) -> Result<Told> {
        let entries = entries.iter().map(|bytes| Claimed::read(crypto, bytes));
        let entries = entries.collect::<Result<Vec<_>>>()?;
        let Some(newest) = entries.last().map(|one| one.identity) else {
            return Ok(Told {
                book: self.book.ok_or(Error::ListInvalid)?,
                former: self.former,
                past: self.past,
                news: Vec::new(),
                changed: false,
            });
        };
        let (of_it, of_others): (Vec<_>, Vec<_>) =
            entries.iter().partition(|one| one.identity == newest);

        // Of other identities than the one the answer is about, a proof alone is of use. One that nobody
        // has heard of has no place there: an answer brings one new identity at the most.
        let mut is_detour = false;
        for one in of_others {
            let mut known = self.former.iter_mut().chain(&mut self.book);
            if let Some(book) = known.find(|book| book.list.identity == one.identity) {
                book.fraud |= book.differs(crypto, one)? == Some(true);
            } else {
                is_detour |= !self.past.iter().any(|past| past.identity.0 == one.identity);
            }
        }

        let is_current = |book: &Book| book.list.identity == newest;
        if self.book.as_ref().is_some_and(is_current) {
            let mut book = self.book.take().ok_or(Error::Internal)?;
            let (news, is_proof) = add(crypto, &mut book, &of_it, 0, now)?;
            // A proof counts, whatever it is wrapped in. Nothing else of such an answer does.
            if is_detour && !is_proof {
                return Err(Error::ListOlder);
            }
            return Ok(Told {
                book,
                former: self.former,
                past: self.past,
                news,
                changed: false,
            });
        }

        // From here on it is a change: to a new identity, or back to one of before. Back it goes with all
        // that was known of it, so that a list never gets shorter by a detour; and not to one with two
        // true lists, nor to one that this device ended itself.
        let kept = self.former.iter().position(is_current);
        let ended = self.past.iter().position(|past| past.identity.0 == newest);
        if is_detour {
            let is_known = kept.is_some() || ended.is_some();
            return Err(if is_known {
                Error::ListOlder
            } else {
                Error::ListInvalid
            });
        }
        let kept = kept.map(|at| self.former.remove(at));
        let ended = ended.map(|at| self.past.remove(at));
        if kept.as_ref().is_some_and(|book| book.fraud) || ended.as_ref().is_some_and(|p| p.is_out)
        {
            return Err(Error::ListOlder);
        }
        if kept.is_none() && !of_it[0].is_first {
            return Err(Error::ListInvalid);
        }
        if !is_named(&newest) {
            return Err(Error::LogProofInvalid);
        }
        let is_back = kept.is_some() || ended.is_some();
        let seen = ended.as_ref().map_or(0, |past| past.number);
        let mut book = match kept {
            Some(book) => book,
            None => Book::begin(crypto, account, of_it[0].bytes)?,
        };
        if !is_back {
            not_ahead(of_it[0].entry.time, now, LIST_AHEAD)?;
        }
        let (_, is_proof) = add(crypto, &mut book, &of_it, seen, now)?;
        if is_back && is_proof {
            return Err(Error::ListFraud);
        }
        if let Some(past) = ended {
            // The hash of an entry covers all before it: one comparison tells for the whole list.
            match book.list.entries.get(past.number as usize - 1) {
                None => return Err(Error::ListOlder),
                Some((_, hash)) if *hash != past.hash.0 => return Err(Error::ListFraud),
                Some(_) => {}
            }
        }
        let news = book.list.entries.iter();
        let news = news.map(|(entry, hash)| entry_view(entry, hash)).collect();
        let changed = self.book.is_some();
        self.former.extend(self.book.take());
        let over = self.former.len().saturating_sub(FORMER_LISTS);
        let over = self.former.drain(..over).map(|book| book.past(false));
        self.past.extend(over);
        forget(&mut self.past, self.keep);
        Ok(Told {
            book,
            former: self.former,
            past: self.past,
            news,
            changed,
        })
    }
}

/// Of so many the oldest is forgotten. Nobody is shut out by that, and nothing comes back unseen: a
/// forgotten identity that is shown again is a new one, with its line.
pub fn forget(past: &mut Vec<Past>, keep: Option<Hash>) {
    let mut over = past.len().saturating_sub(IDENTITIES);
    past.retain(|one| {
        let goes = over > 0 && Some(one.identity.0) != keep;
        over -= usize::from(goes);
        !goes
    });
}

/// Puts what is new of a list to what is known of it. True: there are two true entries under one number,
/// and what comes after the second of them does not count. Up to entry `seen` no time is asked for.
fn add(
    crypto: &Crypto,
    book: &mut Book,
    entries: &[&Claimed],
    seen: u32,
    now: u64,
) -> Result<(Vec<EntryView>, bool)> {
    let mut news = Vec::new();
    for one in entries {
        match book.differs(crypto, one)? {
            Some(true) => {
                book.fraud = true;
                return Ok((news, true));
            }
            Some(false) => {}
            None => {
                book.list.next(crypto, &one.bytes.0)?;
                if one.entry.number > seen {
                    not_ahead(one.entry.time, now, LIST_AHEAD)?;
                }
                book.kept.push(one.bytes.clone());
                news.push(entry_view(&one.entry, &one.hash));
            }
        }
    }
    Ok((news, false))
}
