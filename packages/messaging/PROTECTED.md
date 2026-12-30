# Protected chats

Private messages and groups that only the devices of the people in them can read. This page is the interface between four parts: the **core** (all cryptography), the **client** (order, sending, storage), the **server** and the **screens**. The exact shapes are in [`src/protected/types.ts`](src/protected/types.ts); where the two differ, the types count and this page has a mistake.

The interface stands. The core behind it is being built, nothing here has been examined by anybody outside, and no screen may say so.

Contents: 1 What it does and does not · 2 Building blocks · 3 Byte formats · 4 Rules of the core · 5 Order of calls · 6 States and errors · 7 Server · 8 Sizes · 9 The core of tests

## 1. What it does and does not

- The server never holds a key, a text, a file name or a picture it could read. A readable private message is refused by it (`chat_protected`), and a client never sends one: what cannot be protected waits on the device and says so.
- While it takes a text, the server sees which device sends it. It keeps the chat, the time and the size, and not who sent it. In a chat of two, and from who is online when, that can often be guessed.
- Nobody but the people in a chat ever sees any of it. A report names the person and the chat, and holds no text and no file.
- A person has up to 5 devices. Each has keys of its own. A device is added by another one (code or symbols) or by the recovery key; the server cannot add one to a list that stands.
- A device that was taken out reads nothing sent after the change that took it out. Until another device has made that change it can still read; nothing else is promised.
- Somebody who holds an unlocked device, or the code of a page in a browser, reads what that device reads.
- **A server that lies can name a whole new identity for a person**, as if all devices had been lost. Contacts then write to it, and see one quiet line. It has to stand in the log, where the person's own devices find it with their daily check, and it changes the safety number. Until somebody looks, texts written since can be read by whoever made it.
- Without the server's log proof, or with a person who lost all devices, contacts rely on comparing safety numbers.

## 2. Building blocks

Nothing here is a construction of our own. Encodings of our own are encodings alone.

| For                                | What                                                                                                                                    | Published in                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Chats, own group                   | MLS 1.0 in the library OpenMLS, suite `0x0022` (ML-KEM-1024, AES-256-GCM, SHA-384, ML-DSA-87); private messages, no keys of past epochs | RFC 9420; draft-ietf-mls-pq-ciphersuites                                     |
| Signatures on our formats          | ML-DSA-87 through `SignWithLabel`; each format has a label of its own                                                                   | FIPS 204; RFC 9420, 5.1.2                                                    |
| Hash, list chain                   | SHA-384                                                                                                                                 | FIPS 180-4                                                                   |
| Keys from a secret                 | HKDF with SHA-384                                                                                                                       | RFC 5869                                                                     |
| Answer to a code, archive, records | AES-256-GCM, a fresh random nonce each time                                                                                             | SP 800-38D                                                                   |
| Files in pieces                    | STREAM with AES-256-GCM, 32-bit counter, last piece marked                                                                              | Hoang, Reyhanitabar, Rogaway, Vizár, CRYPTO 2015                             |
| Six symbols                        | Message authentication with short strings, both ways, four messages; the commitment is a hash over message, value and a random opening  | Vaudenay, CRYPTO 2005; shown again in Jarecki, Saxena, SCN 2010              |
| Safety number                      | Two halves of 30 digits, each from a SHA-384 cut to 30 bytes                                                                            | the layout of Signal's numeric fingerprints                                  |
| Log                                | `akd`: a tree that shows for a name its newest value or all of them                                                                     | Chase and others, SEEMless, CCS 2019; Malvai and others, Parakeet, NDSS 2023 |
| Recovery                           | The secret a passkey gives for a fixed input                                                                                            | WebAuthn level 3, `prf`                                                      |

A period names its suite. Another suite comes in as a new period and changes no format.

## 3. Byte formats

All numbers are big-endian. `<V>` is a vector with the variable length of RFC 9420, 2.1.2. `opt` is one byte, 0 or 1, and the value after a 1. `id` is a uuid, 16 bytes. `time` is `uint64`, seconds since 1970.

Every format starts with `format uint16, version uint16, suite uint16`. A reader refuses another format or trailing bytes (`malformed`), a higher version (`too_new`), another suite than the period's (`wrong_suite`), and anything above the size in `PROTECTED_BYTES_MAX` before it reads the first byte. Reading and writing again gives the same bytes, or it is refused.

| No. | Format             | Version | Content after the header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Most  |
| --- | ------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| 1   | Device name        | 1       | account id, device id. The identity in the MLS credential                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 38 B  |
| 2   | List entry         | 1       | `content<V>`: account id, identity opt 48, number uint32, previous opt 48, action uint8 (1 first, 2 add, 3 remove, 4 replace, 5 recovery_add, 6 recovery_remove), device id, class uint8 (1 ios, 2 android, 3 web, 4 recovery), its public key `<V>`, signing device id, time, request opt id, contract version uint16. Then the signer's signature `<V>` and, when a device comes in, the new device's `<V>`                                                                                                                                                                                                            | 16 KB |
| 3   | Confirmation       | 1       | account id, identity 48, number uint32, entry hash 48, device id, time; signature `<V>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 6 KB  |
| 5   | Chat binding       | 1       | contract version uint16, kind uint8 (1 dm, 2 group, 3 own), chat id, period uint32, suite uint16, roster `<V>` of (account id, role uint8 (1 owner, 2 admin, 3 member, 4 invited), opt (identity 48, list number uint32)), previous place opt uint64. Stands in the group context as extension `0xF0C1`                                                                                                                                                                                                                                                                                                                  | 4 KB  |
| 6   | Text               | 1       | chat id, period uint32, epoch uint64, message id, time, reply opt id, running number uint32, own list (uint32, 48), hash of all lists 48, list numbers `<V>` of (account id, uint32), last place read uint64 and the group's check value there 48, log state opt (epoch uint64, root 32), files `<V>` of (key 32, nonce 7, plain size uint64, hash of the sealed file 48), archive secret opt 32 (in `own_archive` alone), body `<V>` (JSON of `ProtectedContent`). Padded to 256 bytes by MLS. Header, chat, period and message id opt stand in the open authenticated data too; a change has them without a message id | 32 KB |
| 7   | Link code          | 1       | request id, hash of the offer 48, secret 32. As text `pc-link1:` and base64url                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 256 B |
| 8   | Symbols step       | 1       | step uint8 (1 to 4), request id; steps 1 and 2: message `<V>`, commitment 48; steps 3 and 4: value 5, opening 32                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 32 KB |
| 9   | Link answer        | 1       | request id, identity 48, entry hash 48, hash of the welcome 48, approving device id; its signature `<V>`. With a code all of it is encrypted under a key from the code's secret                                                                                                                                                                                                                                                                                                                                                                                                                                          | 16 KB |
| 10  | Compare code       | 1       | twice: account id, identity 48, list number uint32, list hash 48; the smaller account first. As text `pc-compare1:` and base64url                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 256 B |
| 11  | Device act         | 1       | act uint8 (place in `DEVICE_ACTS`, from 1), chat opt id, challenge 32, count uint32, body hash 48. Only its signature travels                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 6 KB  |
| 12  | File               | 1       | nothing: the stored object holds sealed pieces alone, each 64 KB and 16 bytes. The header is the associated data                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |       |
| 13  | Archive head       | 1       | account id, credential id `<V>`, salt 32, nonce 12, sealed `<V>` of (archive secret 32, recovery device id, recovery private key `<V>`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 8 KB  |
| 14  | Archive piece      | 1       | number uint32, nonce 12, sealed `<V>` of (hash of the piece before 48, lines as JSON)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 1 MB  |
| 15  | Record of the core | 1       | no header in the record: nonce 12, sealed bytes. The header, the account and the record's name `<V>` are the associated data                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |       |
| 16  | Log value          | 1       | account: identity 48, list number uint32, list hash 48. Handle: account id. Its name in the log: this header, 1 or 2, and the account id or the handle in lower case                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 128 B |
| 17  | Link offer         | 1       | request id, account id, device id, class uint8, public key `<V>`, MLS key package `<V>`, end of validity, contract version; signature of the new device `<V>`                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 32 KB |
| 18  | Archive index      | 1       | pieces uint32, hash of the last piece 48, time; nonce and tag of its encryption under a key from the archive secret                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 1 KB  |

Number 4 is not used. MLS messages (packages, changes, welcomes, trees) are the bytes of RFC 9420.

- **Hash of an entry**: SHA-384 over `content`. **Identity**: the hash of entry 1, whose own identity field is empty.
- **Hash of all lists**: SHA-384 over (account id, identity, number, entry hash) of everybody on the roster but the invited, by account id.
- **Symbols**: message 1 is the new device's offer; message 2 is the old device's account, identity, list hash and device id. The commitment is SHA-384 over header, request, side, message, value and opening. The 36 bits both show are one value XOR the other, six bits a symbol.
- **Safety number**: for each person SHA-384 over header 10, account, identity and list hash; six times five bytes, each modulo 100,000. It changes with every device and with the recovery key.
- **Labels** start with `ProtectedChat v1 ` and the format's name, for signatures and for HKDF.

## 4. Rules of the core

**Lists.** Entry 1 is signed by its own device. Every later one is signed by a device on the list before it, or by the recovery key, which may only add a device and take out itself. A device that comes in signs too. The chain has no gap, five devices at most and one recovery key. Two valid entries with one number are proof of `fraud`. A contact's new device is taken without a word; a **new identity** is taken only when the log names it, sets `identityChangedAt` (one quiet line) and holds nothing back. For the first keys of a person a log proof is needed, and one of the handle the person was found by.

**Confirmation.** A device signs "this list, this date" every 14 days. After 35 days without one, texts to that person wait (`list_unconfirmed`). A server that hides a removal is caught by that, not sooner.

**Chats.** A device joins only when the binding names the chat, kind, period, people and suite it expects, and every leaf of the tree is on its person's list. The binding names for each person the identity and the **number of the list** the group goes by. A change is judged by those numbers, so that every device decides the same, whenever it learned of a list:

- every device in the group afterwards is on its person's list at the number named, with the key named there; a device that is taken out is not, or its person is gone;
- numbers never go back; another identity is taken only when it is the one this device knows as current;
- an owner changes people and roles; an admin adds and removes people who lead nothing; anybody makes an invited person a member, takes out the devices of somebody who said `leave`, and brings lists up to date. A chat of two never changes its people;
- a change holds additions, removals and the binding, and nothing else. Proposals from outside, joining by oneself, and MLS branching and reinitialisation are refused. The signing key of a device in the group never changes.

A change that breaks a rule is `change_refused`, counts for nobody and leaves the chat `broken`. One that names a list this device does not have yet makes `open` throw `list_older`: nothing has moved, the client learns the lists of the people in the chat and opens the same place again. If the lists are the newest the log knows and it still fails, the client passes the place with `skip` and `lostChange`.

A chat of two waits for a person without a fresh confirmation. In a group such a person is only named in `unconfirmed`, so that one phone in a drawer does not silence 31 people.

**Texts.** Before one is given out: it was signed by the device it names, that device is in the group, ids, chat, period and epoch inside are those outside, running numbers grow, and nothing was seen before. A gap is counted in `missingBefore`. Nothing is sealed while a person is `held`, a change is needed or one is on its way.

**Renewal.** `renewAt` says when a change without additions or removals is due, 14 days after the last one if texts came. The first is due on entering.

**The log.** Every text names the newest log state its sender has seen. The core compares it with its own of the same epoch; one it never saw is `unsettled`, and the client asks the server for that epoch. Two roots of one epoch are `log_split`. This finds two logs only where two people hold states of the same epoch. That nothing was ever taken out of the log is not checked on a device; `GET /chat-log/follow` gives that proof to a watcher, whenever there is one. The library does not prove to a device that a name is absent.

**Blocks** are the app's. It hides the texts on that person's devices; the keys of a group stay as they are, and nobody is told.

**The client's own records.** `sealRecord` and `openRecord` seal what the client keeps, texts above all, under the same key, names beginning with `app/`. The names themselves stay readable. On a phone the client's store lies in the folder `storeDirectory` gives: outside every backup, under the system's file protection.

**Keys.** No call returns one. On a phone the key of the records lies in the system's store, open after the first unlock, never in a backup and never on another device. In a browser it is a key that cannot be exported; a script of the same page can still use it. File handles are sealed for the device.

## 5. Order of calls

Every call that returns `writes` is followed by **one transaction** that stores them together with what the call gave (the envelope to send, the text that was read). Only then does anything leave the device or reach a screen. If the transaction fails, `unload` the chat, `load` it from the store and call again. One tab, one process, one core for an account and device.

- **First device:** `begin`, `lists.first`, `POST entries`, `lists.accepted`, `lists.confirm`, `chats.start` with kind `own` and no packages, `packages.make`.
- **Second device, code:** new: `begin`, `link.show`, `POST pairings` with `offer`, show the QR code. Old: scan, `GET pairings/{id}`, `link.read`, show device and "Connect", unlock, `link.approve`, `POST pairings/{id}` with step `approve`; then `lists.accepted` and read the own queue. New: `link.finish` with the entries, the answer and the invitation; `packages.make`. It is `waiting` until it has read `own_summary`. The old device sends contacts, chats and history as `own_*` texts first, `own_summary` last.
- **Second device, symbols:** new `commit`, old `offer`, new `reveal`, old `show`, new `see`. **Both** devices ask whether the symbols are the same: the old one before `approve` and its unlock, the new one before `finish`. After a "no" nothing of the pairing is used again.
- **New chat:** `GET chat-identity`, `lists.learn`, `POST chat-packages`, `chats.start`, `POST /protected-chats`. The change counts when it was read back from the queue at its place (`chats.open`, `isOwn`). A group of more than 40 devices is started with 40 and filled by further changes.
- **Sending:** store the text as `not_sent`; learn lists that changed; make the change `needed` names, if any; `seal`; store envelope and state; post. The same envelope is posted again until an answer came. `removeToken` is kept with the text. After `epoch_over`, `members_changed` or `list_changed` read the queue and seal again under the same message id; `GET /messages/{id}/state` first when an answer was lost.
- **A change that lost the race** (`epoch_over`), or whose answer was lost: read the queue first. Is the change there, `open` says `isOwn`; else `dropped`, and look at `needed` again.
- **Removing a text:** the content `remove` to the chat, which every device follows when the author sent it, and `POST …/removals` with the token, which clears the bytes for whoever has not fetched them. Another device of the author has no token and sends `remove` alone.
- **Reading:** `open` in the order of places. A place the server says has ended is passed with `skip`. `broken` is ended by a new period: `start` with the next number and `previousPlace`, `POST periods`; the first in the queue wins.
- **Joining:** `GET invitation`, `join`, store, `invitation/taken`. A chat of two people from somebody else starts as `request`; `acceptRequest` when the person pressed "Accept", or at once when the server's `isRequest` is false.
- **Files:** `files.seal`, pieces of 64 KB in order, upload, `finish`; the handle goes into `seal`. Opening: pieces in order; nothing is shown or saved before `finish`. A small picture is a file of its own.
- **Recovery:** `recovery.create`, `POST entries`, `POST /chat-archive`, then `check` with the passkey asked again; only then "ready". `own_archive` in the own group gives the key to the other devices. `restore` signs the new device in; a new period of the own group follows.
- **Lost everything:** `lists.reset`, then as a first device. Every other device of the account becomes `replaced`.
- **Log:** the own name once a day (`foreign_entry` is shown at once), contacts every three days, `unsettled` with each round.

## 6. States and errors

| State of          | Values                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------- |
| This device       | `new` → `linking` → `waiting` → `active`; then `removed`, `replaced`, `state_old`                                     |
| A person          | `none`, `first_seen`, `known`, `unconfirmed`, `fraud`; beside them `identityChangedAt` and `compared.stillTrue`       |
| A chat            | `starting`, `request`, `active`, `change_needed`, `held` (with reasons), `broken`, `out`                              |
| A text on its way | `not_sent` → `sending` → `sent`; or `waiting` (with the chat's reason), `ask_again`, `refused`, `not_delivered`       |
| A text received   | `read`, `blocked`, `removed` (by its author's device), `hidden` (by the server's word alone), `unreadable`, `missing` |
| Recovery          | `off`, `only_this_device`, `ready`, `stale`, `unavailable_here`                                                       |

`sent` means that the text reached the server, and nothing more.

The core throws `ProtectedError` with a code of `PROTECTED_ERRORS` and nothing else; a message holds no content. What to do: `malformed`, `text_mismatch`, `repeated`, `not_a_member`, `signature_invalid`: pass the place. `wrong_epoch`, `wrong_period`, `change_pending`: read on. `held`, `device_not_active`: wait. `too_new`: ask for an update of the app. `list_older`, `list_invalid`, `log_proof_invalid`: ask the server again, then hold. `list_fraud`, `log_split`: stop the chat and say so. `state_old`: `lists.replace`. `state_damaged`, `internal`: open again from the store, then as `state_old`. `keys_unavailable`: wait for the unlock.

## 7. Server

Tables: `ProtectedTables`. Routes: `ProtectedRoutes`. Frames: `ProtectedFrame`; they name a chat and a place and nothing else. Errors: `PROTECTED_SERVER_ERRORS`. Every part has a switch (`PROTECTED_SWITCHES`); `protected_paused` answers 503 and the texts wait. The switch `protected_only` makes the server refuse every readable private message.

Who sends is known from the session and the act while a text is taken. Afterwards it is kept nowhere: not in the envelope, not beside a file (`account_id` is cleared when a text names the file), not in a log. Of each device only its last send number stays, without a time.

Order of the checks for a text, in one transaction with the row of the queue held: (1) message id known: the same answer as before; (2) device active, may write here, no block between two people, switch on; (3) period, epoch, send number above the last (`state_old`), list numbers current (`list_changed`), no person or device missing (`members_changed`); (4) place = head + 1, store, frame after the commit. A repeated change is answered with `epoch_over`. A change is checked the same way, ends the epoch it names, and its invitation is stored with it or not at all.

- A route of `SIGNED_ROUTES` takes a `SignedRequest`. The challenge belongs to the session, lives 10 minutes, and `count` only grows.
- A list entry is stored with `expected` as the number before it. The server checks signature and chain as well, and answers `list_changed` to the second of two. A device that comes off the list loses its session, packages and cursors in the same transaction. The entry goes to the log in the next epoch.
- Pairings live 10 minutes and are used once. A reset needs a sign-in of the last ten minutes.
- One package for each device and chat, the last resort one when none is left. At most 20 changes an hour for each device and chat.
- A request holds three texts and lives 30 days. The person asked puts nothing into the queue before accepting.
- Envelopes stay until every active device fetched them, 60 days at most. `ended` tells what is gone, `lostChange` whether a change was among it. A removed or hidden message keeps its place without bytes. Envelopes and `fetched` go for many chats at once, about 1 MB an answer, then `more`.
- A push says that there is a new message, and neither from whom nor what.
- `POST /protected-reports` holds a random id, the chat and the person, or no person for a group. It never holds a text, a file, or a reason in words.
- Nothing of this in a log: no bytes, no ids of chats or messages beside ids of people or devices, no challenge, no signature, no token.

## 8. Sizes

Measured with the library and the suite above, in thousands and millions of bytes.

| Thing                           | Size           |
| ------------------------------- | -------------- |
| Public key, signature           | 2.6 KB, 4.6 KB |
| Key package                     | 15.0 KB        |
| Short text, 4,000 letters       | 4.9 KB, 8.8 KB |
| Later change of a settled group | 27 to 39 KB    |

| Devices in the group | First change with all of them | Tree for a joining device |
| -------------------- | ----------------------------- | ------------------------- |
| 10                   | 155 KB                        | 119 KB                    |
| 30                   | 458 KB                        | 329 KB                    |
| 96                   | 1.45 MB                       | 1.0 MB                    |
| 150                  | 2.3 MB                        | 1.6 MB                    |

A first change with all devices of a large group is above the limit of 1 MB. That is why `addPerChange` is 40. A list entry is about 12.1 KB when a device comes in and 4.9 KB when one goes; computed, not measured. The binding inside the group is not in these numbers yet.

## 9. The core of tests

`src/protected/testing/fake-core.ts` has the same calls, states and refusals and **protects nothing**: its bytes are readable JSON that starts with `FAKE CORE, NOT PROTECTED`. Every core made by one `fakeCores()` or by several works with every other. Its sizes are not the real ones, it does not know whether a signature is false, and it does not keep the time limits of the server.

The build leaves out every folder `testing`, no entry reaches it, and `pnpm check:content` fails when a packed file holds the mark. An app checks `isFake` when it starts and stops in every build that is not for tests.
