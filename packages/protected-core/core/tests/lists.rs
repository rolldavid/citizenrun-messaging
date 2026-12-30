use openmls_basic_credential::SignatureKeyPair;
use protected_core::crypto::Crypto;
use protected_core::error::Error;
use protected_core::lists::{sign_comer, Action, Class, Entry, List};
use protected_core::names::Name;
use protected_core::proof::DeviceProof;

const ANN: [u8; 16] = [1; 16];
const BEN: [u8; 16] = [2; 16];
const NOW: u64 = 1_800_000_000;

struct Dev {
    id: [u8; 16],
    keys: SignatureKeyPair,
    class: Class,
}
fn dev(c: &Crypto, class: Class) -> Dev {
    Dev {
        id: c.id().unwrap(),
        keys: c.new_keys().unwrap(),
        class,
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
    };
    entry.sign(c, &d.keys, None).unwrap()
}
fn after(list: &List, action: Action, d: &Dev, by: &Dev) -> Entry {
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
    let mut list = List::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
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
    let ben = List::begin(&c, BEN, &first(&c, BEN, &other)).unwrap();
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
    assert_eq!(List::begin(&c, BEN, &entry), Err(Error::ListInvalid));
    let mut list = List::begin(&c, ANN, &entry).unwrap();
    assert_eq!(
        list.next(&c, &first(&c, ANN, &dev(&c, Class::Ios))),
        Err(Error::ListInvalid)
    );
}

#[test]
fn five_devices_and_one_recovery_key_that_only_brings_back() {
    let c = Crypto::default();
    let phone = dev(&c, Class::Ios);
    let mut list = List::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let key = dev(&c, Class::Recovery);
    list.next(&c, &with(&c, &list, Action::RecoveryAdd, &key, &phone))
        .unwrap();
    let second = with(
        &c,
        &list,
        Action::RecoveryAdd,
        &dev(&c, Class::Recovery),
        &phone,
    );
    assert_eq!(list.next(&c, &second), Err(Error::ListInvalid));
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
fn comes_back_into_a_full_list(c: &Crypto, list: &mut List, phone: &Dev, key: &Dev) {
    let comer = dev(c, Class::Ios);
    let entry = |list: &List, gone: Option<[u8; 16]>, action: Action, by: &Dev| {
        let mut entry = after(list, action, &comer, by);
        entry.gone = gone;
        entry.sign(c, &by.keys, Some(&comer.keys)).unwrap()
    };
    let replace = Action::RecoveryReplace;
    let refused = |list: &List, entry: &[u8]| list.clone().next(c, entry).unwrap_err();
    for gone in [key.id, [9; 16], comer.id] {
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

    // With room in the list it is an ordinary addition or nothing.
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
    assert_eq!(refused(&with_room, &early), Error::ListInvalid);
}

#[test]
fn a_device_takes_new_keys_for_itself_alone() {
    let c = Crypto::default();
    let (phone, tablet) = (dev(&c, Class::Ios), dev(&c, Class::Web));
    let mut list = List::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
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
    let list = List::begin(&c, ANN, &first(&c, ANN, &phone)).unwrap();
    let good = with(&c, &list, Action::Add, &tablet, &phone);
    sign_comer(&c, &tablet.keys, ANN, tablet.id, Class::Web, None).unwrap();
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
        assert!(List::begin(&c, ANN, &noise).is_err());
    }
}
