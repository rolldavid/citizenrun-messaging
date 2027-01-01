use std::fmt;

/// The codes of the interface. A code holds no content, and neither does anything printed of it.
macro_rules! errors {
    ($($name:ident = $code:literal,)*) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum Error { $($name,)* }
        impl Error {
            pub fn code(self) -> &'static str {
                match self { $(Error::$name => $code,)* }
            }
        }
    };
}

errors! {
    Malformed = "malformed",
    WrongSuite = "wrong_suite",
    TooNew = "too_new",
    UnknownChat = "unknown_chat",
    ChatNotOpen = "chat_not_open",
    ChangePending = "change_pending",
    WrongEpoch = "wrong_epoch",
    WrongPeriod = "wrong_period",
    NotAMember = "not_a_member",
    ChangeRefused = "change_refused",
    NotInvited = "not_invited",
    // A yes to an invitation that is not the one that is open now.
    RequestChanged = "request_changed",
    RoleNotGiven = "role_not_given",
    // A period of a group with people or roles that do not follow from those known here.
    RosterDiffers = "roster_differs",
    // A text of somebody who had said before it that they want to leave the group.
    WantsToLeave = "wants_to_leave",
    BindingMismatch = "binding_mismatch",
    TextMismatch = "text_mismatch",
    Repeated = "repeated",
    ListInvalid = "list_invalid",
    ListOlder = "list_older",
    ListFraud = "list_fraud",
    ListFull = "list_full",
    ListAhead = "list_ahead",
    OwnListFraud = "own_list_fraud",
    EntryPending = "entry_pending",
    SignatureInvalid = "signature_invalid",
    // A package that is good, but not at this time: one of two clocks is wrong.
    ClockWrong = "clock_wrong",
    TooManyDevices = "too_many_devices",
    TooManyPeople = "too_many_people",
    Held = "held",
    DeviceNotActive = "device_not_active",
    LinkExpired = "link_expired",
    LinkMismatch = "link_mismatch",
    LogProofInvalid = "log_proof_invalid",
    LogSplit = "log_split",
    LogBehind = "log_behind",
    FileDamaged = "file_damaged",
    PasskeyNeeded = "passkey_needed",
    ArchiveDamaged = "archive_damaged",
    ArchiveOlder = "archive_older",
    ArchiveFull = "archive_full",
    PieceInDoubt = "piece_in_doubt",
    CopyKeyUnavailable = "copy_key_unavailable",
    PasskeyUnsupported = "passkey_unsupported",
    PasskeyCancelled = "passkey_cancelled",
    KeysUnavailable = "keys_unavailable",
    StateOld = "state_old",
    StateDamaged = "state_damaged",
    Internal = "internal",
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;
