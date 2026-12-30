//! Files in pieces, as an application seals and opens them.

use protected_core::core::Core;
use protected_core::error::Error;
use protected_core::limits::{FILES_AT_ONCE, FILE_BYTES, FILE_PIECE};
use protected_core::lists::Class;
use zeroize::Zeroizing;

fn device(key: u8) -> Core {
    let key = Zeroizing::new([key; 32]);
    Core::open(
        protected_core::wire::id_of([0xa1; 16]),
        Class::Ios,
        key,
        Vec::new(),
        None,
    )
    .unwrap()
}
fn plain(size: usize) -> Vec<u8> {
    (0..size).map(|i| (i % 251) as u8).collect()
}

/// The sealed pieces and the handle.
fn seal(core: &mut Core, plain: &[u8]) -> (Vec<Vec<u8>>, Vec<u8>) {
    let (stream, sealed_bytes) = core.file_seal(plain.len() as u64).unwrap();
    let mut pieces: Vec<&[u8]> = plain.chunks(FILE_PIECE).collect();
    if pieces.is_empty() {
        pieces.push(&[]);
    }
    let sealed: Vec<Vec<u8>> = pieces
        .iter()
        .map(|piece| core.file_piece(stream, piece).unwrap())
        .collect();
    let sum: usize = sealed.iter().map(Vec::len).sum();
    assert_eq!(sum as u64, sealed_bytes);
    (sealed, core.file_sealed(stream).unwrap())
}
fn open(core: &mut Core, pieces: &[Vec<u8>], handle: &[u8]) -> Result<Vec<u8>, Error> {
    let (stream, size) = core.file_open(handle)?;
    let mut plain = Vec::new();
    for piece in pieces {
        plain.extend(core.file_piece(stream, piece)?);
    }
    core.file_opened(stream)?;
    assert_eq!(plain.len() as u64, size);
    Ok(plain)
}

#[test]
fn a_file_of_any_size_comes_back_whole() {
    let mut core = device(1);
    for size in [
        0,
        1,
        FILE_PIECE - 1,
        FILE_PIECE,
        FILE_PIECE + 1,
        3 * FILE_PIECE,
    ] {
        let plain = plain(size);
        let (pieces, handle) = seal(&mut core, &plain);
        assert_eq!(pieces.len(), size.div_ceil(FILE_PIECE).max(1));
        assert_eq!(open(&mut core, &pieces, &handle).unwrap(), plain);
    }
}

#[test]
fn a_changed_moved_missing_or_added_piece_is_found() {
    let mut core = device(1);
    let (pieces, handle) = seal(&mut core, &plain(3 * FILE_PIECE));
    let damaged = Err(Error::FileDamaged);

    for (piece, byte) in [(0, 0), (1, FILE_PIECE), (2, FILE_PIECE + 15)] {
        let mut changed = pieces.clone();
        changed[piece][byte] ^= 1;
        assert_eq!(open(&mut core, &changed, &handle), damaged);
    }
    let mut moved = pieces.clone();
    moved.swap(0, 1);
    assert_eq!(open(&mut core, &moved, &handle), damaged);
    assert_eq!(open(&mut core, &pieces[..2], &handle), damaged);
    assert_eq!(open(&mut core, &pieces[1..], &handle), damaged);
    let longer = [pieces.clone(), vec![pieces[2].clone()]].concat();
    assert_eq!(open(&mut core, &longer, &handle), damaged);
    // Pieces of another file, and none at all.
    let (others, _) = seal(&mut core, &plain(3 * FILE_PIECE));
    assert_eq!(open(&mut core, &others, &handle), damaged);
    assert_eq!(open(&mut core, &[], &handle), damaged);
    // After all that the right one still opens.
    assert!(open(&mut core, &pieces, &handle).is_ok());
}

#[test]
fn a_handle_is_for_this_device_alone() {
    let mut core = device(1);
    let (_, handle) = seal(&mut core, b"a list");
    assert_eq!(device(2).file_open(&handle).err(), Some(Error::FileDamaged));
    for byte in 0..handle.len() {
        let mut changed = handle.clone();
        changed[byte] ^= 1;
        assert_eq!(core.file_open(&changed).err(), Some(Error::FileDamaged));
    }
    assert_eq!(core.file_open(&[]).err(), Some(Error::FileDamaged));
}

#[test]
fn an_unfinished_file_gives_no_handle_and_a_wrong_piece_ends_it() {
    let mut core = device(1);
    let (stream, _) = core.file_seal(FILE_PIECE as u64 + 1).unwrap();
    core.file_piece(stream, &plain(FILE_PIECE)).unwrap();
    assert_eq!(core.file_sealed(stream).err(), Some(Error::FileDamaged));
    // Gone with it.
    assert_eq!(core.file_piece(stream, &[1]).err(), Some(Error::Internal));

    let (stream, _) = core.file_seal(10).unwrap();
    assert_eq!(
        core.file_piece(stream, &plain(11)).err(),
        Some(Error::FileDamaged)
    );
    assert_eq!(
        core.file_piece(stream, &plain(10)).err(),
        Some(Error::Internal)
    );
    assert_eq!(core.file_seal(FILE_BYTES + 1).err(), Some(Error::Malformed));
}

#[test]
fn many_at_once_but_not_without_end() {
    let mut core = device(1);
    let streams: Vec<u32> = (0..FILES_AT_ONCE)
        .map(|_| core.file_seal(1).unwrap().0)
        .collect();
    assert_eq!(core.file_seal(1).err(), Some(Error::Internal));
    core.file_cancel(streams[3]);
    core.file_seal(1).unwrap();
}
