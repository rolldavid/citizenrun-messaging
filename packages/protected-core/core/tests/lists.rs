use openmls_basic_credential::SignatureKeyPair;
use protected_core::crypto::Crypto;
use protected_core::error::Error;
use protected_core::limits::{
    COPY_PUBLIC, DAY, DEVICES_PER_ACCOUNT, LIST_ENTRIES, LIST_RESERVE, RECOVERY_KEYS,
};
use protected_core::lists::{
    comer_content, sign_comer, Action, Class, Entry, Head, List, COMER, NO_LIST,
};
use protected_core::names::Name;
use protected_core::proof::DeviceProof;
use protected_core::wire::{id_of, unhex};

const ANN: [u8; 16] = id_of([1; 16]);
const BEN: [u8; 16] = id_of([2; 16]);
const NOW: u64 = 1_800_000_000;

/// Every list of these tests is read three ways: entry after entry, whole, and from the state after the
/// newest one, which was written down in between as a server does it. All say the same each time, also
/// why something is refused.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Both {
    list: List,
    entries: Vec<Vec<u8>>,
}
impl std::ops::Deref for Both {
    type Target = List;
    fn deref(&self) -> &List {
        &self.list
    }
}
impl Both {
    fn begin(c: &Crypto, account: [u8; 16], entry: &[u8]) -> Result<Self, Error> {
        let list = List::begin(c, account, entry);
        let head = Head::begin(c, account, entry).map(|(head, _)| head.bytes(c).unwrap());
        assert_eq!(
            head,
            list.as_ref().map(|l| l.bytes(c).unwrap()).map_err(|e| *e)
        );
        assert_eq!(List::read(c, account, &[entry]), list);
        let entries = vec![entry.to_vec()];
        Ok(Self {
            list: list?,
            entries,
        })
    }
    fn next(&mut self, c: &Crypto, entry: &[u8]) -> Result<(), Error> {
        let kept = self.list.bytes(c).unwrap();
        let mut head = Head::read(c, &kept).unwrap();
        let from_state = head.next(c, entry).map(|_| ());
        let mut all = self.entries.clone();
        all.push(entry.to_vec());
        let whole = List::read(c, self.list.account, &all);
        let result = self.list.next(c, entry);
        assert_eq!(from_state, result);
        assert_eq!(whole.as_ref().map(|_| ()).map_err(|e| *e), result);
        assert_eq!(head.bytes(c), self.list.bytes(c));
        if result.is_ok() {
            assert_eq!(whole.unwrap(), self.list);
            assert_eq!(self.list.at(self.list.number()).unwrap(), head.devices);
            self.entries = all;
        } else {
            assert_eq!(head.bytes(c).unwrap(), kept);
        }
        result
    }
}

struct Dev {
    id: [u8; 16],
    keys: SignatureKeyPair,
    class: Class,
    /// What the key of the copy is sealed for. The list looks whether anything can be.
    copy: Vec<u8>,
}
fn dev(c: &Crypto, class: Class) -> Dev {
    let id = c.id().unwrap();
    Dev {
        id,
        keys: c.new_keys().unwrap(),
        class,
        copy: c.new_hpke_keys().unwrap().public,
    }
}
fn first(c: &Crypto, account: [u8; 16], d: &Dev) -> Vec<u8> {
    let entry = Entry {
        account,
        identity: None,
        number: 1,
        previous: None,
        action: Action::First,
        device: d.id,
        class: d.class,
        key: d.keys.public().to_vec(),
        by: d.id,
        time: NOW,
        request: None,
        contract: 1,
        gone: None,
        expects: None,
        copy: None,
        signer_copy: None,
        touch: None,
    };
    entry.sign(c, &d.keys, None).unwrap()
}
fn after(list: &List, action: Action, d: &Dev, by: &Dev) -> Entry {
    let comes = action.brings() && action != Action::First;
    let signer = list.device(&by.id);
    let names_own = signer.is_some_and(|signer| list.wants_copy_of(signer, action));
    Entry {
        account: list.account,
        identity: Some(list.identity),
        number: list.number() + 1,
        previous: Some(list.hash()),
        action,
        device: d.id,
        class: d.class,
        key: d.keys.public().to_vec(),
        by: by.id,
        time: NOW,
        request: None,
        contract: 1,
        gone: None,
        expects: comes.then_some(list.identity),
        copy: comes.then(|| d.copy.clone()),
        signer_copy: names_own.then(|| by.copy.clone()),
        touch: None,
    }
}
fn with(c: &Crypto, list: &List, action: Action, d: &Dev, by: &Dev) -> Vec<u8> {
    after(list, action, d, by)
        .sign(c, &by.keys, action.brings().then_some(&d.keys))
        .unwrap()
}

#[test]
fn a_list_grows_by_signed_entries_alone() {
    let c = Crypto::default();
    let (phone, tablet, other) = (
        dev(&c, Class::Ios),
        dev(&c, Class::Web),
        dev(&c, Class::Android),
    );
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let add = with(&c, &list, Action::Add, &tablet, &phone);
    list.next(&c, &add).unwrap();
    assert_eq!((list.number(), list.devices.len()), (2, 2));
    let before = list.clone();

    // Not signed by a device of the list, or by nobody at all.
    let by_other = with(&c, &list, Action::Add, &other, &other);
    assert_eq!(list.next(&c, &by_other), Err(Error::ListInvalid));
    let entry = after(&list, Action::Add, &other, &phone);
    let forged = entry.sign(&c, &other.keys, Some(&other.keys)).unwrap();
    assert_eq!(list.next(&c, &forged), Err(Error::SignatureInvalid));
    // The device that comes in did not agree.
    let unasked = entry.sign(&c, &phone.keys, None).unwrap();
    assert_eq!(list.next(&c, &unasked), Err(Error::SignatureInvalid));
    // One of another person.
    let ben = Both::begin(&c, BEN, &first(&c, BEN, &other)).unwrap();
    let bens = with(&c, &ben, Action::Add, &tablet, &other);
    assert_eq!(list.next(&c, &bens), Err(Error::ListInvalid));
    // The same once more.
    assert_eq!(list.next(&c, &add), Err(Error::ListInvalid));
    assert_eq!(list, before);

    // A device that was taken out signs nothing more, and does not come back under its old key.
    list.next(&c, &with(&c, &list, Action::Remove, &tablet, &phone))
        .unwrap();
    let late = with(&c, &list, Action::Add, &other, &tablet);
    assert_eq!(list.next(&c, &late), Err(Error::ListInvalid));
    let again = with(&c, &list, Action::Add, &tablet, &phone);
    assert_eq!(list.next(&c, &again), Err(Error::ListInvalid));
    assert_eq!(list.at(2).unwrap().len(), 2);
    assert_eq!(list.at(3).unwrap().len(), 1);
}

#[test]
fn a_list_of_another_account_or_a_second_first_is_refused() {
    let c = Crypto::default();
    let phone = dev(&c, Class::Ios);
    let entry = first(&c, ANN, &phone);
    assert_eq!(Both::begin(&c, BEN, &entry), Err(Error::ListInvalid));
    let mut list = Both::begin(&c, ANN, &entry).unwrap();
    assert_eq!(
        list.next(&c, &first(&c, ANN, &dev(&c, Class::Ios))),
        Err(Error::ListInvalid)
    );
}

#[test]
fn five_devices_and_five_recovery_keys_that_only_bring_back() {
    let c = Crypto::default();
    let phone = dev(&c, Class::Ios);
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let key = dev(&c, Class::Recovery);
    list.next(&c, &with(&c, &list, Action::RecoveryAdd, &key, &phone))
        .unwrap();
    let mut keys = vec![key];
    while keys.len() < RECOVERY_KEYS {
        let next = dev(&c, Class::Recovery);
        list.next(&c, &with(&c, &list, Action::RecoveryAdd, &next, &phone))
            .unwrap();
        keys.push(next);
    }
    let sixth = dev(&c, Class::Recovery);
    let sixth = with(&c, &list, Action::RecoveryAdd, &sixth, &phone);
    assert_eq!(list.next(&c, &sixth), Err(Error::TooManyDevices));
    let key = keys.remove(0);
    // A recovery key takes out nobody but itself, and brings no other one.
    let of_other = with(&c, &list, Action::RecoveryRemove, &keys[0], &key);
    assert_eq!(list.next(&c, &of_other), Err(Error::ListInvalid));
    let one_more = dev(&c, Class::Recovery);
    let one_more = with(&c, &list, Action::RecoveryAdd, &one_more, &key);
    assert_eq!(list.next(&c, &one_more), Err(Error::ListInvalid));
    assert_eq!(
        list.next(&c, &with(&c, &list, Action::Remove, &phone, &key)),
        Err(Error::ListInvalid)
    );
    let back = dev(&c, Class::Android);
    list.next(&c, &with(&c, &list, Action::Add, &back, &key))
        .unwrap();
    for _ in 0..3 {
        list.next(
            &c,
            &with(&c, &list, Action::Add, &dev(&c, Class::Web), &phone),
        )
        .unwrap();
    }
    let sixth = with(&c, &list, Action::Add, &dev(&c, Class::Web), &phone);
    assert_eq!(list.next(&c, &sixth), Err(Error::TooManyDevices));
    assert_eq!(list.chatting().count(), 5);
    comes_back_into_a_full_list(&c, &mut list, &phone, &key);
    list.next(&c, &with(&c, &list, Action::RecoveryRemove, &key, &key))
        .unwrap();
}

/// The one device that comes back takes the place of one other, in one entry.
fn comes_back_into_a_full_list(c: &Crypto, list: &mut Both, phone: &Dev, key: &Dev) {
    let comer = dev(c, Class::Ios);
    let entry = |list: &List, gone: Option<[u8; 16]>, action: Action, by: &Dev| {
        let mut entry = after(list, action, &comer, by);
        entry.gone = gone;
        entry.sign(c, &by.keys, Some(&comer.keys)).unwrap()
    };
    let replace = Action::RecoveryReplace;
    let refused = |list: &Both, entry: &[u8]| list.clone().next(c, entry).unwrap_err();
    for gone in [key.id, id_of([9; 16]), comer.id] {
        let entry = entry(list, Some(gone), replace, key);
        assert_eq!(refused(list, &entry), Error::ListInvalid);
    }
    // Only the recovery key does this, and only with the action that says so.
    let by_phone = entry(list, Some(phone.id), replace, phone);
    assert_eq!(refused(list, &by_phone), Error::ListInvalid);
    let as_add = entry(list, Some(phone.id), Action::Add, key);
    assert_eq!(refused(list, &as_add), Error::Malformed);
    let of_nobody = entry(list, None, replace, key);
    assert_eq!(refused(list, &of_nobody), Error::Malformed);
    // Nobody goes without somebody who comes in and signs for it.
    let mut alone = after(list, replace, &comer, key);
    alone.gone = Some(phone.id);
    let alone = alone.sign(c, &key.keys, None).unwrap();
    assert!(list.clone().next(c, &alone).is_err());

    let good = entry(list, Some(phone.id), replace, key);
    list.next(c, &good).unwrap();
    assert_eq!(list.chatting().count(), 5);
    assert!(list.device(&phone.id).is_none() && list.device(&comer.id).is_some());
    let number = list.number();
    assert_eq!(list.at(number).unwrap(), list.devices);
    assert!(list
        .at(number - 1)
        .unwrap()
        .iter()
        .any(|d| d.device == phone.id));

    // With room in the list as well, for a thief's device may have come before.
    let last = list.chatting().last().unwrap().device;
    let mut with_room = list.clone();
    let leaves = Dev {
        id: comer.id,
        ..dev(c, Class::Ios)
    };
    let mut remove = after(&with_room, Action::Remove, &leaves, &comer);
    remove.key = comer.keys.public().to_vec();
    with_room
        .next(c, &remove.sign(c, &comer.keys, None).unwrap())
        .unwrap();
    assert_eq!(last, comer.id);
    let next = dev(c, Class::Web);
    let gone = with_room.chatting().next().unwrap().device;
    let mut early = after(&with_room, replace, &next, key);
    early.gone = Some(gone);
    let early = early.sign(c, &key.keys, Some(&next.keys)).unwrap();
    with_room.next(c, &early).unwrap();
    assert!(with_room.device(&gone).is_none() && with_room.device(&next.id).is_some());
    assert_eq!(with_room.chatting().count(), DEVICES_PER_ACCOUNT - 1);
}

/// A device of a full list lets another one in for one that goes, in one entry.
#[test]
fn a_device_swaps_one_for_another_only_where_there_is_no_room() {
    let c = Crypto::default();
    let phone = dev(&c, Class::Ios);
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let key = dev(&c, Class::Recovery);
    list.next(&c, &with(&c, &list, Action::RecoveryAdd, &key, &phone))
        .unwrap();
    let comer = dev(&c, Class::Android);
    let swap = |list: &List, gone: Option<[u8; 16]>, comer: &Dev, by: &Dev| {
        let mut entry = after(list, Action::Swap, comer, by);
        entry.gone = gone;
        entry.request = Some(id_of([8; 16]));
        entry.sign(&c, &by.keys, Some(&comer.keys)).unwrap()
    };
    let refused = |list: &Both, entry: &[u8]| list.clone().next(&c, entry).unwrap_err();
    let mut others = Vec::new();
    while others.len() + 1 < DEVICES_PER_ACCOUNT {
        let other = dev(&c, Class::Web);
        list.next(&c, &with(&c, &list, Action::Add, &other, &phone))
            .unwrap();
        // With room it is no way: then nobody has to go.
        if others.len() + 2 < DEVICES_PER_ACCOUNT {
            let early = swap(&list, Some(other.id), &comer, &phone);
            assert_eq!(refused(&list, &early), Error::ListInvalid);
        }
        others.push(other);
    }
    // Not the signer itself, no recovery key, nobody unknown, and not by a recovery key.
    for gone in [phone.id, key.id, comer.id, id_of([9; 16])] {
        let entry = swap(&list, Some(gone), &comer, &phone);
        assert_eq!(refused(&list, &entry), Error::ListInvalid);
    }
    let by_key = swap(&list, Some(others[0].id), &comer, &key);
    assert_eq!(refused(&list, &by_key), Error::ListInvalid);
    let of_nobody = swap(&list, None, &comer, &phone);
    assert_eq!(refused(&list, &of_nobody), Error::Malformed);
    let a_key = dev(&c, Class::Recovery);
    let a_key = swap(&list, Some(others[0].id), &a_key, &phone);
    assert_eq!(refused(&list, &a_key), Error::ListInvalid);

    let good = swap(&list, Some(others[0].id), &comer, &phone);
    list.next(&c, &good).unwrap();
    assert_eq!(list.chatting().count(), DEVICES_PER_ACCOUNT);
    assert!(list.device(&others[0].id).is_none() && list.device(&comer.id).is_some());
    assert_eq!(list.left_at(), list.number());
    // Whoever went comes back by its old name or its old keys no more.
    let mut again = after(&list, Action::Swap, &others[0], &phone);
    again.gone = Some(comer.id);
    let again = again.sign(&c, &phone.keys, Some(&others[0].keys)).unwrap();
    assert_eq!(refused(&list, &again), Error::ListInvalid);
}

/// The key of the copy of every device stands on the list once, and in no other shape than this.
#[test]
fn an_entry_names_the_keys_of_the_copy_and_none_of_them_twice() {
    let c = Crypto::default();
    let (phone, tablet, web) = (
        dev(&c, Class::Ios),
        dev(&c, Class::Android),
        dev(&c, Class::Web),
    );
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let signed = |entry: Entry, by: &Dev, comer: &Dev| {
        let action = entry.action;
        let comer = action.brings().then_some(&comer.keys);
        entry.sign(&c, &by.keys, comer)
    };
    let refused = |list: &Both, entry: Entry, by: &Dev, comer: &Dev| {
        let entry = signed(entry, by, comer);
        entry
            .and_then(|entry| list.clone().next(&c, &entry))
            .unwrap_err()
    };
    let add = |list: &Both| after(list, Action::Add, &tablet, &phone);
    // The first device named none when it began the list, so it has to now.
    let without = Entry {
        signer_copy: None,
        touch: None,
        ..add(&list)
    };
    assert_eq!(refused(&list, without, &phone, &tablet), Error::ListInvalid);
    for len in [0, 1, COPY_PUBLIC - 1, COPY_PUBLIC + 1] {
        let short = Some(vec![1; len]);
        let of_comer = Entry {
            copy: short.clone(),
            ..add(&list)
        };
        assert_eq!(refused(&list, of_comer, &phone, &tablet), Error::Malformed);
        let of_signer = Entry {
            signer_copy: short,
            ..add(&list)
        };
        assert_eq!(refused(&list, of_signer, &phone, &tablet), Error::Malformed);
    }
    // One that nothing can be sealed for would keep everybody on the list.
    let mut half = c.new_hpke_keys().unwrap().public;
    half[..1_184].fill(0xff);
    for bad in [vec![0xff; COPY_PUBLIC], half] {
        let bad = Some(bad);
        let (of_comer, of_signer) = (bad.clone(), bad);
        for entry in [
            Entry {
                copy: of_comer,
                ..add(&list)
            },
            Entry {
                signer_copy: of_signer,
                ..add(&list)
            },
        ] {
            assert_eq!(refused(&list, entry, &phone, &tablet), Error::ListInvalid);
        }
    }
    // The newcomer signed the one of its own: whoever lets it in cannot name another one.
    let entry = add(&list);
    let words = sign_comer(
        &c,
        &tablet.keys,
        ANN,
        tablet.id,
        tablet.class,
        None,
        list.identity,
        &web.copy,
    )
    .unwrap();
    let other = entry
        .clone()
        .put(&c, &phone.keys, Some(&words), None)
        .unwrap();
    assert_eq!(list.clone().next(&c, &other), Err(Error::SignatureInvalid));
    list.next(&c, &signed(entry, &phone, &tablet).unwrap())
        .unwrap();
    assert_eq!(list.copy_key(&phone.id), Some(&phone.copy[..]));
    assert_eq!(list.copy_key(&tablet.id), Some(&tablet.copy[..]));
    // Both have theirs, and nobody can put another one in its place.
    for by in [&phone, &tablet] {
        let mut twice = after(&list, Action::Add, &web, by);
        assert!(twice.signer_copy.is_none());
        twice.signer_copy = Some(web.copy.clone());
        assert_eq!(refused(&list, twice, by, &web), Error::ListInvalid);
    }
    // Whoever takes itself off the list for new keys names the new one alone.
    let mut replace = after(&list, Action::Replace, &dev(&c, Class::Ios), &phone);
    assert!(replace.signer_copy.is_none() && replace.copy.is_some());
    replace.signer_copy = Some(phone.copy.clone());
    let fresh = dev(&c, Class::Ios);
    (replace.device, replace.key) = (fresh.id, fresh.keys.public().to_vec());
    assert_eq!(refused(&list, replace, &phone, &fresh), Error::ListInvalid);
}

/// A server may keep the words of a newcomer and make a list of its own. They count on no list but the one
/// they name.
#[test]
fn the_words_of_a_newcomer_count_on_the_list_they_name() {
    let c = Crypto::default();
    let (phone, server, tablet) = (
        dev(&c, Class::Ios),
        dev(&c, Class::Ios),
        dev(&c, Class::Web),
    );
    let list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let theirs = Both::begin(&c, ANN, &first(&c, ANN, &server)).unwrap();
    let put = |list: &Both, by: &Dev, says: Option<[u8; 48]>, words: &[u8]| {
        let mut entry = after(list, Action::Add, &tablet, by);
        entry.expects = says;
        let entry = entry.put(&c, &by.keys, Some(words), None).unwrap();
        list.clone().next(&c, &entry)
    };
    let words = |expects| {
        let of = (tablet.id, tablet.class);
        sign_comer(
            &c,
            &tablet.keys,
            ANN,
            of.0,
            of.1,
            None,
            expects,
            &tablet.copy,
        )
        .unwrap()
    };
    let named = words(list.identity);
    let on_theirs = Some(theirs.identity);
    assert_eq!(put(&list, &phone, Some(list.identity), &named), Ok(()));
    assert_eq!(
        put(&theirs, &server, Some(list.identity), &named),
        Err(Error::ListInvalid)
    );
    // Nor can the entry say something else than they do: another list, none, or nothing at all, as before.
    for says in [on_theirs, Some(NO_LIST), None] {
        let put = put(&theirs, &server, says, &named);
        assert_eq!(put, Err(Error::SignatureInvalid), "{says:?}");
    }
    // A device that does not know its list yet says so, and that counts on any.
    let open = words(NO_LIST);
    assert_eq!(put(&list, &phone, Some(NO_LIST), &open), Ok(()));
    for says in [Some(list.identity), None] {
        let put = put(&list, &phone, says, &open);
        assert_eq!(put, Err(Error::SignatureInvalid), "{says:?}");
    }
    // Where nobody comes in there is nothing to say.
    let mut remove = after(&list, Action::Remove, &phone, &phone);
    remove.expects = Some(list.identity);
    let remove = remove.sign(&c, &phone.keys, None).unwrap();
    assert_eq!(list.clone().next(&c, &remove), Err(Error::Malformed));
    let mut alone = after(&list, Action::First, &tablet, &tablet);
    (alone.identity, alone.previous, alone.number) = (None, None, 1);
    alone.expects = Some(NO_LIST);
    let alone = alone.sign(&c, &tablet.keys, None).unwrap();
    assert_eq!(Both::begin(&c, ANN, &alone).err(), Some(Error::Malformed));
}

#[test]
fn a_device_takes_new_keys_for_itself_alone() {
    let c = Crypto::default();
    let (phone, tablet) = (dev(&c, Class::Ios), dev(&c, Class::Web));
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    list.next(&c, &with(&c, &list, Action::Add, &tablet, &phone))
        .unwrap();
    let fresh = dev(&c, Class::Ios);
    assert_eq!(
        list.next(&c, &with(&c, &list, Action::Replace, &fresh, &tablet)),
        Err(Error::ListInvalid)
    );
    list.next(&c, &with(&c, &list, Action::Replace, &fresh, &phone))
        .unwrap();
    assert!(list.device(&phone.id).is_none() && list.device(&fresh.id).is_some());
}

#[test]
fn a_proof_holds_for_one_value_account_device_and_session() {
    let c = Crypto::default();
    let phone = dev(&c, Class::Ios);
    let proof = |value, account, device, session| DeviceProof {
        value: [value; 32],
        name: Name { account, device },
        session,
    };
    let holds =
        |p: DeviceProof, signature: &[u8]| p.check(&c, phone.keys.public(), signature).is_ok();
    let signature = proof(7, ANN, phone.id, BEN).sign(&c, &phone.keys).unwrap();
    assert!(holds(proof(7, ANN, phone.id, BEN), &signature));
    assert!(!holds(proof(8, ANN, phone.id, BEN), &signature));
    assert!(!holds(proof(7, BEN, phone.id, BEN), &signature));
    assert!(!holds(proof(7, ANN, BEN, BEN), &signature));
    assert!(!holds(proof(7, ANN, phone.id, ANN), &signature));
}

#[test]
fn a_changed_byte_anywhere_and_random_bytes_are_refused() {
    let c = Crypto::default();
    let (phone, tablet) = (dev(&c, Class::Ios), dev(&c, Class::Web));
    let list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let good = with(&c, &list, Action::Add, &tablet, &phone);
    for at in (0..good.len()).step_by(37).chain(0..60) {
        let mut bad = good.clone();
        bad[at] ^= 1;
        assert!(list.clone().next(&c, &bad).is_err(), "byte {at}");
    }
    for len in 0..200 {
        assert!(list.clone().next(&c, &good[..len]).is_err());
    }
    for len in 0..2_000 {
        let mut noise = vec![0; len % 300];
        for part in noise.chunks_mut(32) {
            part.copy_from_slice(&c.random::<32>().unwrap()[..part.len()]);
        }
        assert!(Both::begin(&c, ANN, &noise).is_err());
    }
}

#[test]
fn a_list_ends_with_places_for_whoever_is_robbed_or_comes_back() {
    let c = Crypto::default();
    let phone = dev(&c, Class::Ios);
    let entry = first(&c, ANN, &phone);
    let mut list = List::begin(&c, ANN, &entry).unwrap();
    let mut entries = vec![entry];
    let mut grow = |list: &mut List, action, d: &Dev, by: &Dev| {
        let entry = with(&c, list, action, d, by);
        let mut head = Head::read(&c, &list.bytes(&c).unwrap()).unwrap();
        let result = list.next(&c, &entry);
        assert_eq!(head.next(&c, &entry).map(|_| ()), result);
        assert_eq!(head.bytes(&c), list.bytes(&c));
        if result.is_ok() {
            entries.push(entry);
        }
        result
    };
    // Full of devices, one of them a thief's, and with a recovery key.
    let key = dev(&c, Class::Recovery);
    grow(&mut list, Action::RecoveryAdd, &key, &phone).unwrap();
    let thief = dev(&c, Class::Web);
    grow(&mut list, Action::Add, &thief, &phone).unwrap();
    let ordinary = LIST_ENTRIES - LIST_RESERVE;
    while (list.number() as usize) < ordinary {
        let guest = dev(&c, Class::Web);
        grow(&mut list, Action::Add, &guest, &phone).unwrap();
        if (list.number() as usize) < ordinary {
            grow(&mut list, Action::Remove, &guest, &phone).unwrap();
        }
    }
    let largest = list.bytes(&c).unwrap().len();
    println!("the state after {ordinary} entries: {largest} bytes");
    // Nobody new comes in, not even in the place of an old one, and nobody can use up the rest.
    for (action, class) in [
        (Action::Add, Class::Web),
        (Action::Replace, Class::Ios),
        (Action::RecoveryAdd, Class::Recovery),
    ] {
        let refused = grow(&mut list, action, &dev(&c, class), &phone);
        assert_eq!(refused, Err(Error::ListFull));
    }
    // The thief goes, and the recovery key brings somebody back, as often as there is a place.
    grow(&mut list, Action::Remove, &thief, &phone).unwrap();
    let mut turn = 0;
    while (list.number() as usize) < LIST_ENTRIES {
        let back = dev(&c, Class::Android);
        grow(&mut list, Action::Add, &back, &key).unwrap();
        if (list.number() as usize) < LIST_ENTRIES {
            grow(&mut list, Action::Remove, &back, &phone).unwrap();
        }
        turn += 1;
    }
    assert!(turn >= LIST_RESERVE / 2 - 1);
    let last = grow(&mut list, Action::RecoveryRemove, &key, &key);
    assert_eq!(last, Err(Error::ListFull));
    assert_eq!(List::read(&c, ANN, &entries).unwrap(), list);
    println!(
        "and after all of them: {} bytes",
        list.bytes(&c).unwrap().len()
    );

    // One more, whatever it says, ends the reading before a signature is looked at.
    entries.push(vec![0; 10]);
    let before = std::time::Instant::now();
    assert_eq!(List::read(&c, ANN, &entries), Err(Error::ListFull));
    assert!(before.elapsed().as_millis() < 5);
    // Whoever starts anew has a list of one entry again.
    List::begin(&c, ANN, &first(&c, ANN, &dev(&c, Class::Ios))).unwrap();
}

#[test]
fn the_state_after_an_entry_is_read_exactly_or_counts_as_old() {
    let c = Crypto::default();
    let phone = dev(&c, Class::Ios);
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    for _ in 1..DEVICES_PER_ACCOUNT {
        let entry = with(&c, &list, Action::Add, &dev(&c, Class::Web), &phone);
        list.next(&c, &entry).unwrap();
    }
    let good = list.bytes(&c).unwrap();
    let again = Head::read(&c, &good).unwrap();
    assert_eq!(again.bytes(&c).unwrap(), good);
    for len in 0..good.len() {
        assert_eq!(Head::read(&c, &good[..len]), Err(Error::StateOld));
    }
    // Damage is found by the hash at the end.
    for at in 0..good.len() {
        let mut other = good.clone();
        other[at] ^= 0x80;
        assert_eq!(Head::read(&c, &other), Err(Error::StateOld), "byte {at}");
    }
    // With a hash that fits: another format, version, suite or version of the state is old, and
    // whatever else stands there is read exactly or not at all.
    let next = with(&c, &list, Action::Add, &dev(&c, Class::Web), &phone);
    let body = good.len() - 48;
    for at in (0..8).chain((8..body).step_by(3)) {
        let mut other = good[..body].to_vec();
        other[at] ^= 0x80;
        other.extend(c.hash(&other).unwrap());
        match Head::read(&c, &other) {
            Ok(mut head) => {
                assert!(at >= 8, "byte {at}");
                assert_eq!(head.bytes(&c).unwrap(), other);
                let _ = head.next(&c, &next);
            }
            Err(error) => assert_eq!(error, Error::StateOld),
        }
    }
    let mut more = good.clone();
    more.push(0);
    assert_eq!(Head::read(&c, &more), Err(Error::StateOld));
    assert_eq!(Head::read(&c, &vec![0; 100_000]), Err(Error::StateOld));
}

/// A server's answers can say an id of a known version alone. One that they cannot say would stop the
/// application of everybody who is told of that device.
#[test]
fn an_entry_with_an_id_that_no_answer_can_say_is_refused() {
    let c = Crypto::default();
    let strange = [
        "deadbeefdeadbeefdeadbeefdeadbeef",
        "000000000000000000000000000000ee",
        "00000000000000000000000000000000",
        "ffffffffffffffffffffffffffffffff",
        "00000000000090008000000000000001",
        "0000000000004000c000000000000001",
    ];
    for id in strange.map(|id| unhex::<16>(id).unwrap()) {
        let (phone, mut other) = (dev(&c, Class::Ios), dev(&c, Class::Web));
        let mut list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
        let mut asks = after(&list, Action::Add, &other, &phone);
        asks.request = Some(id);
        let asks = asks.sign(&c, &phone.keys, Some(&other.keys)).unwrap();
        assert_eq!(list.next(&c, &asks), Err(Error::ListInvalid));
        other.id = id;
        let add = with(&c, &list, Action::Add, &other, &phone);
        assert_eq!(list.next(&c, &add), Err(Error::ListInvalid));
        let of_nobody = first(&c, id, &phone);
        assert_eq!(Both::begin(&c, id, &of_nobody), Err(Error::ListInvalid));
        let begins = first(&c, ANN, &other);
        assert_eq!(Both::begin(&c, ANN, &begins), Err(Error::ListInvalid));
    }
    // Every version there is, and what the library makes.
    for id in [
        "00000000000010008000000000000001",
        "ffffffffffff8fffbfffffffffffffff",
    ] {
        let mut phone = dev(&c, Class::Ios);
        phone.id = unhex(id).unwrap();
        Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    }
}

fn dated(c: &Crypto, list: &List, action: Action, d: &Dev, by: &Dev, time: u64) -> Vec<u8> {
    let mut entry = after(list, action, d, by);
    entry.time = time;
    let comer = action.brings().then_some(&d.keys);
    entry.sign(c, &by.keys, comer).unwrap()
}

/// Its own entries go back a day each, which the clocks of honest devices need. No device gets old by it.
#[test]
fn a_new_device_does_not_make_itself_old() {
    let c = Crypto::default();
    let phone = dev(&c, Class::Ios);
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let mut thief = dev(&c, Class::Web);
    let entry = with(&c, &list, Action::Add, &thief, &phone);
    list.next(&c, &entry).unwrap();
    let passkey = dev(&c, Class::Recovery);
    for (action, of) in [(Action::RecoveryAdd, &passkey), (Action::Remove, &phone)] {
        let entry = with(&c, &list, action, of, &thief);
        assert_eq!(list.next(&c, &entry), Err(Error::ListInvalid));
    }
    for step in 1..=7 {
        let time = NOW - step * DAY;
        let next = dev(&c, Class::Web);
        let mut then = list.clone();
        let added = dated(&c, &then, Action::Add, &next, &thief, time);
        if then.next(&c, &added).is_err() {
            break;
        }
        let left = dated(&c, &then, Action::Remove, &thief, &next, time);
        if then.next(&c, &left).is_err() {
            break;
        }
        list = then;
        thief = next;
        assert_eq!(list.device(&thief.id).unwrap().since, NOW);
    }
    let entry = dated(&c, &list, Action::Remove, &phone, &thief, NOW);
    assert_eq!(list.next(&c, &entry), Err(Error::ListInvalid));
}

/// Signed by a device, with a passkey beside it.
fn touched(
    c: &Crypto,
    list: &List,
    of: (Action, &Dev, Option<&Dev>),
    by: &Dev,
    passkey: &Dev,
) -> Vec<u8> {
    touched_at(c, list, of, (by, NOW), passkey)
}
fn touched_at(
    c: &Crypto,
    list: &List,
    of: (Action, &Dev, Option<&Dev>),
    (by, time): (&Dev, u64),
    passkey: &Dev,
) -> Vec<u8> {
    let (action, d, gone) = of;
    let mut entry = after(list, action, d, by);
    entry.time = time;
    entry.gone = gone.map(|gone| gone.id);
    entry.touch = Some(passkey.id);
    let comer = entry.expects.map(|expects| {
        let (class, copy) = (d.class, entry.copy.as_ref().unwrap());
        sign_comer(c, &d.keys, ANN, d.id, class, None, expects, copy).unwrap()
    });
    let comer = comer.as_deref();
    entry.put(c, &by.keys, comer, Some(&passkey.keys)).unwrap()
}

#[test]
fn who_came_first_takes_off_who_came_later_and_the_others_wait_or_touch() {
    let c = Crypto::default();
    let [one, two, three] = [Class::Ios, Class::Android, Class::Web].map(|class| dev(&c, class));
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &one)).unwrap();
    // The first one adds a passkey on its first day.
    let key = dev(&c, Class::Recovery);
    let entry = with(&c, &list, Action::RecoveryAdd, &key, &one);
    list.next(&c, &entry).unwrap();
    for new in [&two, &three] {
        let entry = with(&c, &list, Action::Add, new, &one);
        list.next(&c, &entry).unwrap();
    }
    let refused = Err(Error::ListInvalid);
    let other = dev(&c, Class::Recovery);
    let try_one = |list: &Both, entry: Vec<u8>| list.clone().next(&c, &entry);
    let at =
        |action, of: &Dev, by: &Dev, time| try_one(&list, dated(&c, &list, action, of, by, time));
    // Whatever its age.
    for of in [&two, &three] {
        assert_eq!(at(Action::Remove, of, &one, NOW), Ok(()));
        assert_eq!(at(Action::Remove, of, of, NOW), Ok(()));
    }
    assert_eq!(at(Action::Remove, &three, &two, NOW), Ok(()));
    let late = NOW + 7 * DAY;
    for (action, of, by) in [
        (Action::Remove, &one, &two),
        (Action::Remove, &one, &three),
        (Action::Remove, &two, &three),
        (Action::RecoveryAdd, &other, &two),
        // The first device had added it.
        (Action::RecoveryRemove, &key, &one),
        (Action::RecoveryRemove, &key, &three),
    ] {
        assert_eq!(at(action, of, by, NOW), refused);
        assert_eq!(at(action, of, by, late - 1), refused);
        let is_passkey = action == Action::RecoveryRemove;
        let in_time = if is_passkey { refused } else { Ok(()) };
        assert_eq!(at(action, of, by, late), in_time);
        let with_touch = touched(&c, &list, (action, of, None), by, &key);
        assert_eq!(try_one(&list, with_touch.clone()), Ok(()));
        // The touch of somebody who is not on the list, of a device, and one that was changed or taken away.
        let foreign = touched(&c, &list, (action, of, None), by, &dev(&c, Class::Recovery));
        assert_eq!(try_one(&list, foreign), refused);
        assert_eq!(
            try_one(&list, touched(&c, &list, (action, of, None), by, &two)),
            refused
        );
        let mut changed = with_touch.clone();
        *changed.last_mut().unwrap() ^= 1;
        assert_eq!(try_one(&list, changed), Err(Error::SignatureInvalid));
        let without = with_touch[..with_touch.len() - 2422].to_vec();
        assert_eq!(try_one(&list, without), refused);
    }
    // What needs no touch has no place for one, and a recovery key does not touch itself.
    let new = dev(&c, Class::Web);
    let add = touched(&c, &list, (Action::Add, &new, None), &one, &key);
    assert_eq!(try_one(&list, add), refused);
    let own = touched(&c, &list, (Action::RecoveryRemove, &key, None), &key, &key);
    assert_eq!(try_one(&list, own), refused);

    // New keys keep the place and the time.
    let new_keys = dev(&c, Class::Ios);
    let entry = dated(&c, &list, Action::Replace, &new_keys, &one, NOW + 3 * DAY);
    list.next(&c, &entry).unwrap();
    // Also that of the first device.
    let entry = dated(
        &c,
        &list,
        Action::RecoveryAdd,
        &other,
        &new_keys,
        NOW + 3 * DAY,
    );
    assert_eq!(try_one(&list, entry), Ok(()));
    assert_eq!(list.came_at(&new_keys.id), Some(1));
    assert_eq!(list.came_at(&one.id), Some(1));
    assert_eq!(list.came_at(&three.id), Some(4));
    assert_eq!(list.devices[0].device, new_keys.id);
    assert_eq!(list.devices[0].since, NOW);
    let try_late = |of, by, time| try_one(&list, dated(&c, &list, Action::Remove, of, by, time));
    assert_eq!(try_late(&two, &new_keys, NOW + 3 * DAY), Ok(()));
    assert_eq!(try_late(&new_keys, &two, NOW + 3 * DAY), refused);
    // With the first one gone nobody is: else a thief would only have to wait for that.
    let entry = dated(
        &c,
        &list,
        Action::Remove,
        &new_keys,
        &new_keys,
        NOW + 3 * DAY,
    );
    list.next(&c, &entry).unwrap();
    let adds = |by, time| {
        let entry = dated(&c, &list, Action::RecoveryAdd, &other, by, time);
        try_one(&list, entry)
    };
    for by in [&two, &three] {
        assert_eq!(adds(by, NOW + 3 * DAY), refused);
        assert_eq!(adds(by, late), Ok(()));
        let of_other = (Action::RecoveryAdd, &other, None);
        let with_touch = touched_at(&c, &list, of_other, (by, NOW + 3 * DAY), &key);
        assert_eq!(try_one(&list, with_touch), Ok(()));
    }
}

/// A thief's device fills the places for passkeys. Whoever came before it takes them off without having one,
/// and nobody does the same to a passkey of somebody who came before.
#[test]
fn passkeys_of_a_later_device_go_without_a_touch_and_no_others() {
    let c = Crypto::default();
    let [one, two, three] = [Class::Ios, Class::Android, Class::Web].map(|class| dev(&c, class));
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &one)).unwrap();
    for new in [&two, &three] {
        let entry = with(&c, &list, Action::Add, new, &one);
        list.next(&c, &entry).unwrap();
    }
    let late = NOW + 7 * DAY;
    let [of_one, of_two] = [(); 2].map(|()| dev(&c, Class::Recovery));
    for (key, by) in [(&of_one, &one), (&of_two, &two)] {
        let entry = dated(&c, &list, Action::RecoveryAdd, key, by, late);
        list.next(&c, &entry).unwrap();
    }
    let off = Action::RecoveryRemove;
    let refused = Err(Error::ListInvalid);
    let check = |list: &Both, one: &Dev, two: Option<&Dev>| {
        let tries = |of, by| {
            let entry = dated(&c, list, off, of, by, late + 30 * DAY);
            list.clone().next(&c, &entry)
        };
        assert_eq!(tries(&of_two, one), Ok(()));
        for by in [Some(one), two, Some(&three)].into_iter().flatten() {
            assert_eq!(tries(&of_one, by), refused);
        }
        for by in [two, Some(&three)].into_iter().flatten() {
            assert_eq!(tries(&of_two, by), refused);
        }
    };
    check(&list, &one, Some(&two));
    // New keys change nothing, and it holds when that device has gone.
    let [new_one, new_two] = [Class::Ios, Class::Android].map(|class| dev(&c, class));
    for (new, by) in [(&new_one, &one), (&new_two, &two)] {
        let entry = dated(&c, &list, Action::Replace, new, by, late);
        list.next(&c, &entry).unwrap();
        let one = if new.id == new_one.id { new } else { &new_one };
        let two = if new.id == new_two.id { new } else { &two };
        check(&list, one, Some(two));
    }
    let entry = dated(&c, &list, Action::Remove, &new_two, &new_one, late);
    list.next(&c, &entry).unwrap();
    check(&list, &new_one, None);
}

/// Nobody's list becomes invalid: the rule begins with the first entry of the version that has it.
#[test]
fn a_list_of_before_is_read_as_it_was() {
    let c = Crypto::default();
    let one = dev(&c, Class::Ios);
    let mut list = Both::begin(&c, ANN, &first(&c, ANN, &one)).unwrap();
    let of_before = |list: &List, new: &Dev, by: &Dev| {
        let mut entry = after(list, Action::Add, new, by);
        (entry.expects, entry.copy, entry.signer_copy) = (None, None, None);
        let words = comer_content(ANN, new.id, new.class, None, new.keys.public(), None);
        let words = c.sign(&new.keys, COMER, &words).unwrap();
        entry.put(&c, &by.keys, Some(&words), None).unwrap()
    };
    let [two, three] = [Class::Web, Class::Web].map(|class| dev(&c, class));
    let entry = of_before(&list, &two, &one);
    list.next(&c, &entry).unwrap();
    let away = with(&c, &list, Action::Remove, &one, &two);
    assert_eq!(list.clone().next(&c, &away), Ok(()));
    let entry = with(&c, &list, Action::Add, &three, &one);
    list.next(&c, &entry).unwrap();
    for by in [&two, &three] {
        let away = with(&c, &list, Action::Remove, &one, by);
        assert_eq!(list.clone().next(&c, &away), Err(Error::ListInvalid));
    }
}
