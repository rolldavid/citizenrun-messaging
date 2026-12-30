# Protected chats

Private messages and groups that only the devices of the people in them can read. This page is the interface between four parts: the **core** (all cryptography), the **client** (order, sending, storage), the **server** and the **screens**. The exact shapes are in [`src/protected/types.ts`](src/protected/types.ts); where the two differ, the types count and this page has a mistake.

The interface stands. The core behind it is being built, nothing here has been examined by anybody outside, and no screen may say so.

Contents: 1 What it does and does not · 2 Building blocks · 3 Byte formats · 4 Rules of the core · 5 Order of calls · 6 States and errors · 7 Server · 8 Sizes · 9 The core of tests · 10 Every cryptographic step

## 1. What it does and does not

- The server never holds a key, a text, a file name or a picture it could read. A readable private message is refused by it (`chat_protected`), and a client never sends one: what cannot be protected waits on the device and says so.
- **The server knows** who is in a chat with which role, and sees which device sends a text while it takes it. It keeps the chat, the time and the size of a text, and not who sent it.
- Contents are safe against somebody who records them today and has a quantum computer later: keys are agreed with ML-KEM-768 and X25519 together, and signatures are ML-DSA-44.
- Nobody but the people in a chat ever sees any of it. A report names a person, and holds no chat, no text and no file.
- A person has up to 5 devices. Each has one signing key of its own. A device is added by another one that scans its code, or by the recovery key of a passkey; the server cannot add one to a list that stands.
- A device that was taken out reads nothing sent after the change that took it out. Until another device has made that change it can still read; nothing else is promised.
- Somebody who holds an unlocked device, or the code of a page in a browser, reads what that device reads.
- **A server that lies can name a whole new identity for a person**, as if all devices had been lost. Contacts then write to it, and see one quiet line. It has to stand in the log, where the person's own devices find it with their daily check, and it changes the safety number. Until somebody looks, texts written since can be read by whoever made it.
- Without the server's log proof, or with a person who lost all devices, contacts rely on comparing safety numbers.

## 2. Building blocks

Nothing here is a construction of our own. Encodings of our own are encodings alone. Section 10 lists every step with the library that does it.

| For                       | What                                                                                                                                                     | Published in                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Chats, own group, linking | MLS 1.0 in the library OpenMLS, suite `0x0020` (ML-KEM-768 with X25519, ChaCha20-Poly1305, SHA-384, ML-DSA-44); private messages, no keys of past epochs | RFC 9420; draft-ietf-mls-pq-ciphersuites                                     |
| Signatures on our formats | `SignWithLabel` of MLS with the suite's scheme and the device's one key; each format has a label of its own                                              | RFC 9420, 5.1.2; FIPS 204                                                    |
| Hash, list chain          | SHA-384                                                                                                                                                  | FIPS 180-4                                                                   |
| Archive                   | HPKE, one call for each piece, with the KEM and cipher of the suite                                                                                      | RFC 9180                                                                     |
| Keys from the passkey     | The secret a passkey gives for a fixed input, then HKDF with SHA-384, then the key generation of HPKE and of ML-DSA                                      | WebAuthn level 3, `prf`; RFC 5869; RFC 9180, 7.1.3; FIPS 204                 |
| Files in pieces           | STREAM with AES-256-GCM, 32-bit counter, last piece marked                                                                                               | Hoang, Reyhanitabar, Rogaway, Vizár, CRYPTO 2015                             |
| Records on the device     | AES-256-GCM, a fresh random nonce each time                                                                                                              | SP 800-38D                                                                   |
| Safety number             | Signal's numeric fingerprint, version 0: SHA-512, 5,200 times                                                                                            | Signal's library, `fingerprint`                                              |
| Log                       | `akd`: a tree that shows for a name its newest value or all of them                                                                                      | Chase and others, SEEMless, CCS 2019; Malvai and others, Parakeet, NDSS 2023 |

A period names its suite. Another suite comes in as a new period and changes no format: keys and signatures are vectors, and their length follows from the suite. This one is of a draft, and its number may still change before the standard is out.

## 3. Byte formats

All numbers are big-endian. `<V>` is a vector with the variable length of RFC 9420, 2.1.2. `opt` is one byte, 0 or 1, and the value after a 1. `id` is a uuid, 16 bytes. `time` is `uint64`, seconds since 1970.

Every format starts with `format uint16, version uint16, suite uint16`. A reader refuses another format or trailing bytes (`malformed`), a higher version (`too_new`), another suite than the period's (`wrong_suite`), and anything above the size in `PROTECTED_BYTES_MAX` before it reads the first byte. Reading and writing again gives the same bytes, or it is refused.

| No. | Format             | Version | Content after the header                                                                                                                                                                                                                                                                                                                                                                                                     | Most   |
| --- | ------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1   | Device name        | 1       | account id, device id. The identity in the MLS credential                                                                                                                                                                                                                                                                                                                                                                    | 38 B   |
| 2   | List entry         | 1       | `content<V>`: account id, identity opt 48, number uint32, previous opt 48, action uint8 (1 first, 2 add, 3 remove, 4 replace, 5 recovery_add, 6 recovery_remove), device id, class uint8 (1 ios, 2 android, 3 web, 4 recovery), its public key `<V>`, signing device id, time, request opt id, contract version uint16. Then the signer's signature `<V>` and, when a device comes in, the new device's `<V>`                | 16 KB  |
| 3   | Confirmation       | 1       | account id, identity 48, number uint32, entry hash 48, device id, time; signature `<V>`                                                                                                                                                                                                                                                                                                                                      | 6 KB   |
| 4   | Roster             | 1       | people `<V>` of (account id, role uint8 (1 owner, 2 admin, 3 member, 4 invited), opt (identity 48, list number uint32)), by account id, each once. Travels beside an invitation                                                                                                                                                                                                                                              | 96 KB  |
| 5   | Chat binding       | 1       | contract version uint16, kind uint8 (1 dm, 2 group, 3 own), chat id, period uint32, suite uint16, people uint16, SHA-384 of the roster 48, previous place opt uint64. Stands in the group context as extension `0xF0C1`; about 100 bytes, however large the group                                                                                                                                                            | 256 B  |
| 6   | Text               | 1       | time, reply opt id, running number uint32, own list (number uint32, hash 48), last place read uint64, log state opt (epoch uint64, root 32), files `<V>` of (key 32, nonce 7, plain size uint64, hash of the sealed file 48), body `<V>` (JSON of `ProtectedContent`). Padded to 256 bytes by MLS. The authenticated data beside it: header, chat id, period uint32, message opt id; a change has the same without a message | 32 KB  |
| 7   | Link code          | 1       | request id, hash of the offer 48. As text `pc-link1:` and base64url. No secret                                                                                                                                                                                                                                                                                                                                               | 256 B  |
| 10  | Compare code       | 1       | twice: account id, fingerprint 32; the smaller account first. As text `pc-compare1:` and base64url                                                                                                                                                                                                                                                                                                                           | 256 B  |
| 11  | Device act         | 1       | act uint8 (place in `DEVICE_ACTS`, from 1), chat opt id, challenge 32, count uint32, body hash 48. Only its signature travels                                                                                                                                                                                                                                                                                                | 6 KB   |
| 12  | File               | 1       | nothing: the stored object holds sealed pieces alone, each 64 KB and 16 bytes. The header is the associated data                                                                                                                                                                                                                                                                                                             |        |
| 14  | Archive piece      | 1       | account id, identity 48, list number uint32, piece number uint32, hash of the piece before opt 48, signing device id; the KEM output `<V>` and the sealed lines `<V>` of HPKE, with everything before them as associated data; signature `<V>` over all of it                                                                                                                                                                | 1.1 MB |
| 15  | Record of the core | 1       | no header in the record: nonce 12, sealed bytes. The header, the account and the record's name `<V>` are the associated data                                                                                                                                                                                                                                                                                                 |        |
| 16  | Log value          | 1       | account: identity 48, list number uint32, list hash 48. Handle: account id. Its name in the log: this header, 1 or 2, and the account id or the handle in lower case                                                                                                                                                                                                                                                         | 128 B  |
| 17  | Link offer         | 1       | request id, account id, device id, class uint8, public key `<V>`, MLS key package `<V>`, end of validity, contract version; signature of the new device `<V>`, the same that goes into the entry                                                                                                                                                                                                                             | 16 KB  |
| 19  | Roster change      | 1       | `<V>` of (account id, opt person as in 4); without a person, the account is gone. Travels inside a change as a proposal of type `0xF0C2`                                                                                                                                                                                                                                                                                     | 96 KB  |

Numbers 8, 9, 13 and 18 are not used. MLS messages (packages, changes) are the bytes of RFC 9420. A welcome is cut in two by the core: the encrypted group info for all, and the encrypted secrets of one device; joining puts the two together again as an ordinary welcome.

- **Hash of an entry**: SHA-384 over `content`. **Identity**: the hash of entry 1, whose own identity field is empty.
- **Pieces of the tree**: 32 devices each with the nodes between them, then the higher nodes, 128 at a time. A change alters the pieces of the devices it touches and one or a few of the higher ones.
- **Safety number**: for each person Signal's fingerprint over the identity (in place of a public key) and the account id; 30 digits each. It holds as long as the identity does: a new device, signed by an old one, does not change it.
- **Labels** start with `ProtectedChat v1 ` and the format's name, for signatures and for HKDF.

## 4. Rules of the core

**Lists.** Entry 1 is signed by its own device. Every later one is signed by a device on the list before it, or by the recovery key, which may only add a device and take out itself. A device that comes in signs too. The chain has no gap, five devices at most and one recovery key. Two valid entries with one number are proof of `fraud`. A contact's new device is taken without a word; a **new identity** is taken only when the log names it, sets `identityChangedAt` (one quiet line) and holds nothing back. For the first keys of a person a log proof is needed, and one of the handle the person was found by.

**Lists and groups.** Everybody goes by the list numbers of the roster, whose hash stands in the binding and so in the keys of every text: who holds another roster cannot read. A text names only the sender's own list.

**Confirmation.** A device signs "this list, this date" every 14 days. After 35 days without one, texts to that person wait (`list_unconfirmed`). A server that hides a removal is caught by that, not sooner.

**Chats.** A device joins only when the tree is the one the welcome names (MLS: the hash of the tree stands in the group info, which is signed by the device that invites and encrypted for the one that joins; every leaf's signature is checked too), when the roster has the hash in the binding, when the binding names the chat, kind, period, people and suite it expects, and when every leaf is on its person's list. So neither the tree nor the roster needs to be believed where it comes from. The roster names for each person the identity and the **number of the list** the group goes by. A change is judged by those numbers, so that every device decides the same, whenever it learned of a list:

- every device in the group afterwards is on its person's list at the number named, with the key named there; a device that is taken out is not, or its person is gone;
- numbers never go back; another identity is taken only when it is the one this device knows as current;
- an owner changes people and roles; an admin adds and removes people who lead nothing; anybody makes an invited person a member, takes out the devices of somebody who said `leave`, brings lists up to date, and takes a listed device in again that asks for it (out and in with one change). A chat of two never changes its people;
- the roster change inside a change leads from the old roster to one with the hash in the new binding;
- a change holds additions, removals, the roster change and the binding, and nothing else. Proposals from outside, joining by oneself, and MLS branching and reinitialisation are refused. The signing key of a device in the group never changes.

A change that breaks a rule is `change_refused`, counts for nobody and leaves the chat `broken`. One that names a list this device does not have yet makes `open` throw `list_older`: nothing has moved, the client learns the lists of the people in the chat and opens the same place again. If the lists are the newest the log knows and it still fails, the client passes the place with `skip` and `lostChange`.

A chat of two waits for a person without a fresh confirmation. In a group such a person is only named in `unconfirmed`, so that one phone in a drawer does not silence everybody else.

**Taken in again.** A device that lost a change, or holds an older state than it should, is `broken` in that chat. `askAgain` makes a fresh package, `POST …/rejoin` hands it to the others, and whoever makes the next change takes the old leaf out and the new one in. What it missed stays missing. If no device can follow any more, an owner begins a new period.

**Texts.** Before one is given out: it was signed by the device it names, that device is in the group, chat, period and message are those it was found under, running numbers grow, and nothing was seen before. A gap is counted in `missingBefore`. Nothing is sealed while a person is `held`, a change is needed or one is on its way.

**Renewal.** `renewAt` says when a change without additions or removals is due, 14 days after the last one if texts came. The first 32 devices of a group renew on entering; the others at a moment by chance within seven days. Until about that many have renewed, a change in a large group is megabytes long.

**The log.** Every text names the newest log state its sender has seen. The core compares it with its own of the same epoch; one it never saw is `unsettled`, and the client asks the server for that epoch. Two roots of one epoch are `log_split`. This finds two logs only where two people hold states of the same epoch. That nothing was ever taken out of the log is not checked on a device; `GET /chat-log/follow` gives that proof to a watcher, whenever there is one. The library does not prove to a device that a name is absent.

**Blocks** are the app's. It hides the texts on that person's devices; the keys of a group stay as they are, and nobody is told.

**The client's own records.** `sealRecord` and `openRecord` seal what the client keeps, texts above all, under the same key, names beginning with `app/`. The names themselves stay readable, so nothing of a text may stand in one. On a phone the client's store is a plain database in the folder `storeDirectory` gives: outside every backup, under the system's file protection. In a browser the client seals its texts with WebCrypto and a key that cannot be exported.

**Keys.** No call returns one. On a phone the key of the records lies in the system's store, open after the first unlock, never in a backup and never on another device. In a browser it is wrapped by a WebCrypto key that cannot be exported; a script of the same page can still use it. File handles are sealed for the device.

## 5. Order of calls

Every call that returns `writes` is followed by **one transaction** that stores them together with what the call gave (the envelope to send, the text that was read). Only then does anything leave the device or reach a screen. If the transaction fails, `unload` the chat, `load` it from the store and call again. One tab, one process, one core for an account and device.

- **First device:** `begin`, `lists.first`, `POST entries`, `lists.accepted`, `lists.confirm`, `chats.start` with kind `own` and no packages, `POST /protected-chats`, `chats.started`, `packages.make`.
- **Second device:** new: `begin`, `link.show`, `POST pairings` with `offer`, show the QR code. Old: scan, `GET pairings/{id}`, `link.read` (the offer must have the hash in the code), show device and "Connect", unlock, `link.approve`, `POST pairings/{id}`; then `lists.accepted` and read the own queue. New: `link.finish` with the entries, the log's proof of the own account and the invitation; then `own_packages` through the own group, one for each chat, and `packages.make` for the server. Without a camera on either side: the passkey.
- **What the new device is told:** `own_contact`, `own_chat`, `own_blocked`, `own_draft`, then `own_summary`: from here it is `active`. Then `own_history`, the newest part first. After a break it asks with `own_history_wanted` and the last part it has.
- **New chat:** `POST /chat-identities`, `lists.learn`, `POST /chat-packages`, `chats.start`, `seal` for the first text, `POST /protected-chats` with both: stored together, or neither. Then `chats.started`; after a refusal `forget`. The same request is sent again until an answer came. A start may bring in all devices at once, since nobody else has to read it; later changes bring in a hundred at most.
- **A change** counts when it was read back from the queue at its place (`chats.open`, `isOwn`).
- **Sending:** store the text as `not_sent`; when the chat's `lists` moved, ask for its people and learn the lists that are new; make the change `needed` names, if any; `seal`; store envelope and state; post. The same envelope is posted again until an answer came. `removeToken` is kept with the text. After `epoch_over`, `members_changed` or `list_changed` read the queue and seal again under the same message id; `GET /messages/{id}/state` first when an answer was lost.
- **A change that lost the race** (`epoch_over`), or whose answer was lost: read the queue first. Is the change there, `open` says `isOwn`; else `dropped`, and look at `needed` again.
- **Removing a text:** the content `remove` to the chat, which every device follows when the author sent it, and `POST …/removals` with the token, which clears the bytes for whoever has not fetched them. Another device of the author has no token and sends `remove` alone.
- **Reading:** `open` in the order of places. A place the server says has ended is passed with `skip`. `broken` is ended by a new period: `start` with the next number and `previousPlace`, `POST periods`; the first in the queue wins. Places and running numbers go on through the new period.
- **Joining:** `GET invitation`, the pieces of the tree, `join`, store, `invitation/taken`. A chat of two people from somebody else starts as `request`; `acceptRequest` when the person pressed "Accept", or at once when the server's `isRequest` is false.
- **Files:** `files.seal`, pieces of 64 KB in order, upload, `finish`; the handle goes into `seal`. Opening: pieces in order; nothing is shown or saved before `finish`. A small picture is a file of its own.
- **Recovery:** `recovery.create`, `POST entries`, `POST /chat-archive`, then `check` with the passkey asked again; only then "ready". `own_archive` in the own group gives the other devices the public key they write to; none of them can read the archive. `add` names the place the server gave; `archive_moved` means ask and call again. Back on a new device: `restore`, `POST entries`, `read` every piece from 1; a new period of the own group follows.
- **Lost everything:** `lists.reset`, then as a first device. Every other device of the account becomes `replaced`.
- **Log:** the own name once a day (`foreign_entry` is shown at once), contacts every three days, `unsettled` with each round.

## 6. States and errors

| State of          | Values                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| This device       | `new` → `linking` → `waiting` → `active`; then `removed`, `replaced`, `state_old`                               |
| A person          | `none`, `first_seen`, `known`, `unconfirmed`, `fraud`; beside them `identityChangedAt` and `compared.stillTrue` |
| A chat            | `starting`, `request`, `active`, `change_needed`, `held` (with reasons), `broken`, `out`                        |
| A text on its way | `not_sent` → `sending` → `sent`; or `waiting` (with the chat's reason), `ask_again`, `refused`, `not_delivered` |
| A text received   | `read`, `blocked`, `removed` (by its author's device), `unreadable`, `missing`                                  |
| Recovery          | `off`, `only_this_device`, `ready`, `stale`, `unavailable_here`                                                 |

`sent` means that the text reached the server, and nothing more.

The core throws `ProtectedError` with a code of `PROTECTED_ERRORS` and nothing else; a message holds no content. What to do: `malformed`, `text_mismatch`, `repeated`, `not_a_member`, `signature_invalid`: pass the place. `wrong_epoch`, `wrong_period`, `change_pending`: read on. `held`, `device_not_active`: wait. `too_new`: ask for an update of the app. `list_older`, `list_invalid`, `log_proof_invalid`: ask the server again, then hold. `list_fraud`, `log_split`: stop the chat and say so. `state_old`: `lists.replace`. `state_damaged`, `internal`: open again from the store, then as `state_old`. `keys_unavailable`: wait for the unlock.

## 7. Server

Tables: `ProtectedTables`. Routes: `ProtectedRoutes`. Frames: `ProtectedFrame`; they name a chat and a place and nothing else. Errors: `PROTECTED_SERVER_ERRORS`. Every part has a switch (`PROTECTED_SWITCHES`); `protected_paused` answers 503 and the texts wait. The switch `protected_only` makes the server refuse every readable private message.

Who sends is known from the session and the act while a text is taken. Afterwards it is kept nowhere: not in the envelope, not beside a file (`account_id` is cleared when a text names the file), not in a log. Of each device only its last send number stays, without a time.

**One order.** A text is taken only under the current epoch, while the chat's row is held, and gets the next place in the same transaction. So every device reads the texts and changes of a chat in one order, and none is taken under a key that is over. Places go on through a new period.

Order of the checks for a text, in that transaction: (1) message id known: the same answer as before; (2) device active, may write here, no block between two people, switch on; (3) period, epoch, send number above the last (`state_old`), `lists` as it stands (`list_changed`), no change due (`members_changed`); (4) place = head + 1, store, frame after the commit. A repeated change is answered with `epoch_over`. A change is checked the same way, ends the epoch it names, and its invitation is stored with it or not at all. A start takes a place without bytes.

- **`lists`** is a number the server keeps for each chat and raises when somebody comes or goes or a list changes. It says when to ask again and proves nothing: what binds is the roster in the keys and the core's check of each list.
- **The tree** is kept in pieces by hash. A change names all of them and sends those the client thinks are new; `tree_missing` names the ones to send as well. A joining device gets them with the invitation, large ones by address.
- A route of `SIGNED_ROUTES` takes a `SignedRequest`. The challenge belongs to the session, lives 10 minutes, and `count` only grows.
- A list entry is stored with `expected` as the number before it. The server checks signature and chain as well, and answers `list_changed` to the second of two. A device that comes off the list loses its session, packages and cursors in the same transaction. The entry goes to the log in the next epoch.
- Pairings belong to the session of the new device, live 10 minutes and are used once. A reset needs a sign-in of the last ten minutes.
- One package for each device and chat, the last resort one when none is left. At most 20 changes an hour for each chat.
- A request holds three texts and lives 30 days. The person asked puts nothing into the queue before accepting.
- Envelopes stay until every active device fetched them, 60 days at most. `ended` tells what is gone, `lostChange` whether a change was among it. A removed message keeps its place without bytes. Envelopes and `fetched` go for many chats at once, about 1 MB an answer, then `more`.
- A push says that there is a new message, and neither from whom nor what.
- `POST /protected-reports` holds a random id and the person. It never holds a chat, a text, a file, or a reason in words.
- Nothing of this in a log: no bytes, no ids of chats or messages beside ids of people or devices, no challenge, no signature, no token.

## 8. Sizes

**Calculated** from measurements with the suite `0x0011`, which differs in the signatures alone, and the lengths of keys and signatures. Measurements with this suite take their place.

| Thing                                              | Size               |
| -------------------------------------------------- | ------------------ |
| Public key, signature                              | 1.3 KB, 2.4 KB     |
| Key package                                        | about 8.7 KB       |
| Short text                                         | about 2.7 KB       |
| Change once 32 devices have renewed, 3,000 devices | about 37 KB        |
| First change after the start, 3,000 devices        | about 3.6 MB       |
| Tree of 3,000 devices                              | about 15 MB        |
| Pieces of it that one addition alters              | about 0.3 MB       |
| Welcome: part for all, for each device             | about 3 KB, 1.4 KB |
| List entry: first, later device                    | about 4 KB, 6.5 KB |

Joining a full group is a download of the whole tree, once for each device. Starting a group of 3,000 devices at once means 26 MB of packages and a tree of 15 MB for the phone that does it. What a phone carries has to be measured on phones; `groupPeople` and `groupDevices` are values for that reason.

## 9. The core of tests

`src/protected/testing/fake-core.ts` has the same calls, states and refusals and **protects nothing**: its bytes are readable JSON that starts with `FAKE CORE, NOT PROTECTED`. Every core made by one `fakeCores()` or by several works with every other. Its sizes are not the real ones, it does not know whether a signature is false, and it does not keep the time limits of the server.

The build leaves out every folder `testing`, no entry reaches it, and `pnpm check:content` fails when a packed file holds the mark. An app checks `isFake` when it starts and stops in every build that is not for tests.

## 10. Every cryptographic step

Versions are those of `packages/protected-core/Cargo.lock`. "Ours" is what stands around the call: formats and checks, or the row says that it is more.

| Step                                                                | Done by                                                                                                              | Ours                                                                                                                                                  |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agreeing on keys, encrypting and signing texts and changes, joining | `openmls` 0.10.0                                                                                                     | Which changes are allowed; what a text carries; cutting the welcome and the tree                                                                      |
| ML-KEM-768 with X25519 (X-Wing)                                     | `hpke-rs` 0.8.3 with `x-wing` 0.1.1, `ml-kem` 0.3.8, `x25519-dalek` 3.0.0                                            | Nothing                                                                                                                                               |
| ChaCha20-Poly1305 of texts                                          | `chacha20poly1305` 0.11.0 through `openmls_rust_crypto` 0.7.0                                                        | Nothing                                                                                                                                               |
| Signing key, signatures                                             | `ml-dsa` 0.1.3 through `openmls_rust_crypto` 0.7.0                                                                   | The bytes to be signed, one label for each format                                                                                                     |
| Hashes                                                              | `sha2` through `openmls_rust_crypto` 0.7.0                                                                           | What is hashed                                                                                                                                        |
| **Device list**                                                     | The signatures and hashes above                                                                                      | **More than a format:** a chain of signed entries is a rule of our own, out of signatures and hashes. Without it the server could add a device unseen |
| **Confirmation every 14 days**                                      | The signatures above                                                                                                 | **More than a format:** a rule of our own against a server that hides a removal. The log shows the newest list as well, so this could be left out     |
| Linking a device                                                    | MLS (package, welcome) and the list                                                                                  | The code: a request id and a hash                                                                                                                     |
| Archive                                                             | HPKE through `openmls_rust_crypto` 0.7.0                                                                             | Format, order of the pieces, signature of the writer                                                                                                  |
| Keys from the passkey                                               | The passkey; `hkdf` 0.13.0; key generation of `hpke-rs` and `ml-dsa`                                                 | Two labels                                                                                                                                            |
| Files                                                               | `aead-stream` 0.6.0 with `aes-gcm` 0.11.1                                                                            | Pieces of 64 KB, hash of the whole                                                                                                                    |
| Records on the device                                               | `aes-gcm` 0.11.1 through `openmls_rust_crypto` 0.7.0; key in Keychain or Keystore, in a browser wrapped by WebCrypto | Names as associated data                                                                                                                              |
| Safety number                                                       | `sha2`                                                                                                               | Signal's layout, the identity in place of a public key                                                                                                |
| Log                                                                 | `akd_core` 0.13.1                                                                                                    | Bytes of names and values; comparing the states that texts name                                                                                       |
| Random numbers                                                      | `getrandom` through the libraries                                                                                    | Nothing                                                                                                                                               |

What the new way of linking gives up: the code tells the old device which device is new, and nothing tells the new device at once that it was the old one that answered. A server that lies could give it a false list of its own account. The log has to name that false identity for it, and the old devices find it there with their daily check.
