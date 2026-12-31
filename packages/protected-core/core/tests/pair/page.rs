//! A page of envelopes held against the same envelopes one after the other.

use std::collections::BTreeMap;

use protected_core::chats::{Envelope, Item};
use protected_core::core::Core;
use protected_core::error::Error;
use protected_core::json::Raw;

pub type Records = BTreeMap<String, Raw>;

fn copy(one: &Envelope) -> Envelope {
    Envelope {
        chat: one.chat,
        period: one.period,
        place: one.place,
        kind: one.kind,
        message: one.message,
        bytes: one.bytes.clone(),
    }
}
/// One transaction: all of it stands or nothing.
fn store(core: &mut Core, records: &mut Records) {
    for write in core.take_writes() {
        match write.value {
            Some(value) => drop(records.insert(write.key, value)),
            None => drop(records.remove(&write.key)),
        }
    }
}
fn text(items: &[Item]) -> Vec<String> {
    let text = |item| serde_json::to_string(item).unwrap();
    items.iter().map(text).collect()
}
fn status(core: &Core, envelopes: &[Envelope], now: u64) -> String {
    let status = core.chat_status(&envelopes[0].chat.0, None, now).unwrap();
    serde_json::to_string(&status).unwrap()
}

/// Reads `envelopes` as one page and one by one, both from the same records, and lets the application end at
/// every point of the page. Nothing may differ: what was read, why it stopped, where the chat stands and
/// what is stored. Gives the number of envelopes that were read.
pub fn reads_like_singles(
    open: &dyn Fn(&Records) -> Core,
    before: &Records,
    envelopes: &[Envelope],
    now: u64,
) -> Result<usize, String> {
    let same = |what: &str, is_same: bool| {
        if is_same {
            Ok(())
        } else {
            Err(format!("a page of {} differs: {what}", envelopes.len()))
        }
    };
    // One by one, and what was stored after each.
    let mut one = open(before);
    drop(one.take_writes());
    let (mut items, mut stopped): (_, Option<Error>) = (Vec::new(), None);
    let mut stored = vec![before.clone()];
    for envelope in envelopes {
        match one.chat_open(copy(envelope), now) {
            Ok((item, _)) => items.push(item),
            Err(error) => {
                stopped = Some(error);
                break;
            }
        }
        let mut records = stored[stored.len() - 1].clone();
        store(&mut one, &mut records);
        stored.push(records);
    }
    let (items, read) = (text(&items), items.len());

    // The application ends after `first` envelopes: with what was read of them, or without.
    for first in 0..=envelopes.len() {
        let mut records = before.clone();
        let mut core = open(&records);
        drop(core.take_writes());
        if first > 0 {
            // It ends before the page was stored, or its transaction fails: nothing of it was there.
            let lost = core.chat_open_page(&envelopes[..first], now).unwrap();
            same(
                "a page that is lost",
                text(&lost.items)[..] == items[..first.min(read)],
            )?;
            core = open(&records);
            drop(core.take_writes());
            let page = core.chat_open_page(&envelopes[..first], now).unwrap();
            let is_all = first <= read;
            same(
                "the items",
                text(&page.items)[..] == items[..first.min(read)],
            )?;
            same(
                "why it stopped",
                page.stopped == if is_all { None } else { stopped },
            )?;
            let brief = core.brief(&envelopes[0].chat.0, now).unwrap();
            let is_said = format!("{:?}", page.status) == format!("{brief:?}");
            same("the state it says", is_said)?;
            store(&mut core, &mut records);
            let is_same = records.keys().eq(stored[first.min(read)].keys());
            same("the names of the records", is_same)?;
            // It ends after that and before the server has heard of it, which gives all of it again.
            core = open(&records);
            drop(core.take_writes());
            if first <= read {
                let again = core.chat_open_page(&envelopes[..first], now).unwrap();
                let is_known = again.items.is_empty() && again.stopped == Some(Error::Repeated);
                same("a page that is given again", is_known)?;
                same(
                    "something is stored for nothing",
                    core.take_writes().is_empty(),
                )?;
            }
        }
        let from = first.min(read);
        if from < envelopes.len() {
            let rest = core.chat_open_page(&envelopes[from..], now).unwrap();
            same("the rest", text(&rest.items)[..] == items[from..])?;
            same("why the rest stopped", rest.stopped == stopped)?;
            store(&mut core, &mut records);
        }
        same(
            "where the chat stands",
            status(&core, envelopes, now) == status(&one, envelopes, now),
        )?;
        let (page, single) = (open(&records), open(&stored[read]));
        let is_same = status(&page, envelopes, now) == status(&single, envelopes, now);
        same("what is stored", is_same)?;
    }
    Ok(read)
}
