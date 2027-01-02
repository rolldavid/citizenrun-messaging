//! The values of `PROTECTED_LIMITS` and `PROTECTED_BYTES_MAX` that the core itself goes by. A test
//! of the package compares them with the interface.

pub const CONTRACT_VERSION: u16 = 1;
pub const DEVICES_PER_ACCOUNT: usize = 5;
/// Passkeys on one list. They count apart from the devices.
pub const RECOVERY_KEYS: usize = 5;
/// The public key of HPKE in the suite: of ML-KEM-768 and of X25519.
pub const COPY_PUBLIC: usize = 1_216;
/// Entries of one identity. The last ones are for taking devices out and for a recovery key.
pub const LIST_ENTRIES: usize = 256;
pub const LIST_RESERVE: usize = 16;
/// The largest period of a chat and the largest epoch of a group or a log. At a change a minute one
/// would come there after 4,000 years.
pub const TURN_MAX: u64 = 2_147_483_647;
/// The last version of a key of the copy: each holds all before it. A device may lack some of them, so it is
/// the number that counts, as for a server.
pub const COPY_VERSIONS: u32 = 256;
/// The largest revision and number of a piece of the copy.
pub const COPY_COUNT_MAX: u32 = 2_147_483_647;
/// The largest time or place: the largest whole number JavaScript counts exactly.
pub const COUNT_MAX: u64 = 9_007_199_254_740_991;
pub const GROUP_PEOPLE: usize = 1_000;
pub const GROUP_DEVICES: usize = 3_000;
pub const ADD_PER_CHANGE: usize = 100;
/// So far may the number of a role be above the place, after a server was set back.
pub const NUMBERS_AHEAD: u64 = 1_000_000;
/// States of a group in which own devices came in, the newest ones.
pub const ENTERED_KEPT: usize = 16;
pub const RENEW_ON_ENTERING: usize = 32;
pub const RENEWALS_PER_DAY: u64 = 8;
pub const RENEW_AFTER: u64 = 14 * DAY;
pub const NEW_DEVICE_NOTICE: u64 = 7 * DAY;
pub const LINK_SECONDS: u64 = 600;
/// From the showing of a code on: the old device has the first half to answer, and the answer lies
/// there for the new one until the end.
pub const LINK_ANSWER_SECONDS: u64 = 2 * LINK_SECONDS;
pub const PACKAGE_LASTS: u64 = 84 * DAY;
/// A package begins so long before the clock of whoever makes it. Whose clock is ahead could not be written
/// to otherwise, for a package is refused before it begins. Its end does not move.
pub const PACKAGE_BEGINS_BEFORE: u64 = 2 * DAY;
pub const PACKAGES_AT_ONCE: usize = 100;
pub const OWN_ENTRY_IN_LOG: u64 = 2 * DAY;
pub const LOG_STATE_FRESH: u64 = 6 * 3_600;
/// So many entries of one name a log gives at once.
pub const LOG_HISTORY: u64 = 60;
/// So often the log has to be silent about one name, so far apart, and for a day, before it counts.
pub const LOG_MISSES: u32 = 3;
pub const LOG_MISS_APART: u64 = 3 * 3_600;
/// So long a doubt about an identity or a handle that went again counts for the next one.
pub const LOG_DOUBT_KEPT: u64 = 30 * DAY;
pub const ARCHIVE_STALE: u64 = 14 * DAY;
/// So long the core keeps what a passkey gave.
pub const PASSKEY_HELD: u64 = 120;
/// The signs of a text, as Unicode counts them: an emoji is one and has four bytes.
pub const TEXT_SIGNS: usize = 2_000;
pub const TITLE_SIGNS: usize = 200;
pub const SLUG: usize = 200;
pub const FILES_PER_TEXT: usize = 10;
/// Each of them may have a small picture of its own.
pub const KEYS_PER_TEXT: usize = 2 * FILES_PER_TEXT;
pub const DEVICE_NAME: usize = 60;
pub const FILE_PIECE: usize = 64 * KB;
/// How many files one device seals and opens at the same time.
pub const FILES_AT_ONCE: usize = 16;
pub const FILE_BYTES: u64 = 250 * 1024 * 1024;
pub const DAY: u64 = 86_400;
/// How far ahead of the clock of this device a new entry of a list may be.
pub const LIST_AHEAD: u64 = 2 * DAY;
/// As a server asks for it. A day less, so that no device refuses what a server took, as long as its own
/// clock is less than a day behind.
pub const LIST_AHEAD_HERE: u64 = DAY;

const KB: usize = 1024;
pub mod max {
    use super::KB;
    pub const LIST_ENTRY: usize = 16 * KB;
    pub const LIST_HEAD: usize = 32 * KB;
    pub const PACKAGE: usize = 12 * KB;
    pub const TEXT: usize = 32 * KB;
    pub const CHANGE: usize = 8 * 1024 * KB;
    pub const WELCOME: usize = 16 * KB;
    pub const WELCOME_SECRETS: usize = 4 * KB;
    pub const ROSTER: usize = 96 * KB;
    pub const TREE_PIECE: usize = 512 * KB;
    pub const TREE: usize = 24 * 1024 * KB;
    pub const LINK_CODE: usize = 256;
    pub const LINK_OFFER: usize = 16 * KB;
    pub const LINK_ANSWER: usize = 4 * KB;
    pub const COMPARE_CODE: usize = 256;
    pub const LOG_PROOF: usize = 256 * KB;
    pub const RECOVERY_KEY: usize = 8 * KB;
    /// The key of the copy, sealed for one, with all the older ones in it.
    pub const COPY_KEY: usize = 16 * KB;
    /// The key of a browser's store, sealed for one passkey.
    pub const STORE_KEY: usize = 2 * KB;
    /// Plain lines of one piece of the copy, and the whole piece.
    pub const ARCHIVE_LINES: usize = 512 * KB;
    pub const ARCHIVE_PIECE: usize = ARCHIVE_LINES + 16 * KB;
    /// The whole front. A page that is being closed sends no more than 64 KB, and base64 comes on top.
    pub const ARCHIVE_FRONT: usize = 46 * KB;
    /// The longest words and ten files with the longest names, as JSON.
    pub const BODY: usize = 24 * KB;
}

/// Former identities a device remembers of one person.
pub const FORMER_LISTS: usize = 5;
/// Entries that were signed and given up, remembered by their hashes.
pub const RELEASED: usize = 32;
/// Of older ones the end alone is kept, and of more than these the oldest is forgotten.
pub const IDENTITIES: usize = 1_000;
/// Text is padded to a multiple of this, so that its length says less.
pub const PADDING: usize = 256;
/// Log states a device remembers.
pub const LOG_STATES: usize = 200;
/// Words of others on the log that wait for its answer. The oldest goes first.
pub const NAMED_STATES: usize = 100;
/// Own texts whose place has not been read yet, and refused ones that might still arrive.
pub const OUTBOX: usize = 200;
