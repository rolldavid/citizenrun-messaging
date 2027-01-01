//! What the log of keys says of the list and the handle of one person, as this device remembers it. Only
//! what the log signed counts. What it does not say stops nobody, but for a silence about one name alone.

use serde::{Deserialize, Serialize};

use crate::json::Hex;
use crate::limits::{DAY, LOG_DOUBT_KEPT, LOG_MISSES, LOG_MISS_APART};
use crate::wire::Hash;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LogSays {
    /// It names the very list this device goes by.
    Agrees,
    /// Nothing that holds, or not this list yet.
    Silent,
    /// Something else than the server.
    Differs,
}

/// What a person is looked for under.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Named {
    List,
    Handle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InLogView {
    pub says: LogSays,
    /// When it last named the list, whether or not an entry came since.
    pub agreed_at: Option<u64>,
    /// When it last said something else or nothing, although it was there.
    pub missed_at: Option<u64>,
    /// The handle was asked for and is not confirmed yet.
    pub is_handle_open: bool,
}

/// By the clock of this device, never by what a server or an entry says of the time.
#[derive(Debug, Serialize, Deserialize, Clone, Copy)]
struct Doubt {
    since: u64,
    /// Those that lie some hours apart, and the last of them.
    count: u32,
    counted_at: u64,
    /// It took a day and enough of them.
    is_over: bool,
}

fn miss(doubt: &mut Option<Doubt>, now: u64) {
    let begun = Doubt {
        since: now,
        count: 1,
        counted_at: now,
        is_over: false,
    };
    *doubt = Some(match *doubt {
        // Over is over, until the log answers. And a clock that was ahead counts nothing.
        Some(known) if known.is_over => known,
        Some(known) if now >= known.counted_at => {
            let is_counted = now - known.counted_at >= LOG_MISS_APART;
            let count = known.count.saturating_add(u32::from(is_counted));
            Doubt {
                since: known.since,
                count,
                counted_at: if is_counted { now } else { known.counted_at },
                is_over: count >= LOG_MISSES && now - known.since >= DAY,
            }
        }
        _ => begun,
    });
}

/// One that was laid aside, unless it is long over: then it says nothing of whoever begins anew today.
fn of_late(unnamed: Option<Doubt>, now: u64) -> Option<Doubt> {
    unnamed.filter(|doubt| now.abs_diff(doubt.counted_at) <= LOG_DOUBT_KEPT)
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, Default)]
struct OfHandle {
    /// The hash of the one that was asked for last, in lower case.
    of: Option<Hex<48>>,
    is_agreed: bool,
    doubt: Option<Doubt>,
    /// As of the list: which one the doubt is about, and the doubt about one that went again before the log had
    /// named it.
    doubted: Option<Hex<48>>,
    unnamed: Option<Doubt>,
}
impl OfHandle {
    /// What the log said of another handle is no answer about this one.
    fn turn_to(&mut self, of: &Hash, now: u64) {
        if self.of.is_some_and(|known| known.0 == *of) {
            return;
        }
        self.of = Some(Hex(*of));
        self.is_agreed = false;
        self.doubt = self.doubt.or(of_late(self.unnamed.take(), now));
    }
    fn agree(&mut self) {
        self.is_agreed = true;
        if let Some(doubt) = self.doubt.take() {
            if self.doubted.take() != self.of {
                self.unnamed = Some(doubt);
            }
        }
    }
    fn miss(&mut self, now: u64) {
        self.is_agreed = false;
        miss(&mut self.doubt, now);
        self.doubted = self.of;
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, Default)]
pub struct InLog {
    /// When the log last named the list, and up to which entry.
    agreed: Option<(u64, u32)>,
    doubt: Option<Doubt>,
    /// The identity the doubt is about.
    doubted: Option<Hex<48>>,
    /// The doubt about one that went again before the log had named it. The next one goes on with it.
    unnamed: Option<Doubt>,
    /// The log names an entry that the server does not show, or another one.
    is_other: bool,
    /// The log signed two states of one epoch. Nothing that comes after takes that back.
    is_split: bool,
    /// None where nobody asked for the handle, as of the people of a group.
    handle: Option<OfHandle>,
}

impl InLog {
    /// `number`: the newest entry of the list this device goes by.
    pub fn says(&self, number: u32) -> LogSays {
        let handle = self.handle.unwrap_or(OfHandle {
            is_agreed: true,
            ..OfHandle::default()
        });
        let is_over = |doubt: Option<Doubt>| doubt.is_some_and(|doubt| doubt.is_over);
        if self.is_other || self.is_split || is_over(self.doubt) || is_over(handle.doubt) {
            return LogSays::Differs;
        }
        let is_named = self.agreed.is_some_and(|(_, named)| named == number);
        if is_named && self.doubt.is_none() && handle.is_agreed {
            LogSays::Agrees
        } else {
            LogSays::Silent
        }
    }

    pub fn view(&self, number: u32) -> InLogView {
        let of_handle = self.handle.and_then(|handle| handle.doubt);
        let missed = [self.doubt, of_handle].into_iter().flatten();
        InLogView {
            says: self.says(number),
            agreed_at: self.agreed.map(|(at, _)| at),
            missed_at: missed.map(|doubt| doubt.counted_at).max(),
            is_handle_open: self.handle.is_some_and(|handle| !handle.is_agreed),
        }
    }

    pub fn agree(&mut self, identity: &Hash, number: u32, now: u64) {
        self.agreed = Some((now, number));
        if let Some(doubt) = self.doubt.take() {
            if self.doubted.take().is_some_and(|of| of.0 != *identity) {
                self.unnamed = Some(doubt);
            }
        }
        self.is_other = false;
    }
    /// The log stands behind the list: for a day that is only late.
    pub fn is_late(&mut self, identity: &Hash, now: u64) {
        self.is_other = false;
        self.is_unnamed(identity, now);
    }
    /// It names an identity of before, or nobody. Late for a day as well, and no answer to what it said before.
    pub fn is_unnamed(&mut self, identity: &Hash, now: u64) {
        miss(&mut self.doubt, now);
        self.doubted = Some(Hex(*identity));
    }
    pub fn is_other(&mut self) {
        self.is_other = true;
    }
    pub fn is_split(&mut self) {
        self.is_split = true;
    }
    /// The list of another identity. What the log said was of the one before.
    pub fn is_new_identity(&mut self, now: u64) {
        self.agreed = None;
        self.doubt = self.doubt.or(of_late(self.unnamed.take(), now));
    }

    /// `of`: the hash of the handle on the screen, in lower case.
    pub fn want_handle(&mut self, of: &Hash, now: u64) {
        self.handle.get_or_insert_default().turn_to(of, now);
    }
    pub fn answer_handle(&mut self, of: &Hash, is_theirs: bool, now: u64) {
        let handle = self.handle.get_or_insert_default();
        handle.turn_to(of, now);
        if is_theirs {
            handle.agree();
        } else {
            handle.miss(now);
        }
    }
    /// The log is there and has nothing that holds under this name.
    pub fn missed(&mut self, identity: &Hash, of: Named, now: u64) {
        match (of, &mut self.handle) {
            (Named::List, _) => self.is_unnamed(identity, now),
            (Named::Handle, Some(handle)) if !handle.is_agreed => handle.miss(now),
            (Named::Handle, _) => {}
        }
    }
}
