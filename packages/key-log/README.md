# @citizenrun/key-log

A log of keys that is the same for everybody. A server that shows one person a false device list of another has to write it where that other person's own devices look every day, or keep two logs, which two people find out who compare one epoch.

The tree, the hidden names and the proofs are those of [`akd`](https://github.com/facebook/akd) 0.13.1 (MIT or Apache-2.0), in the configuration `whatsapp_v1`. States are signed with ML-DSA-44, rows and pages are hidden with HMAC-SHA-256 and AES-256-GCM of Node. Nothing here is a construction of our own, and nobody outside has examined it.

| Part          | What it is                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `rust/check`  | what a device checks: `lookup`, `history`, `same_log`, and the bytes of names, values and signed states  |
| `rust/server` | the log of a server as one WebAssembly module                                                            |
| `src/server`  | Postgres, the job that makes epochs, the proofs, the journal, and the checks again for a witness in Node |

## Why WebAssembly

1. It runs in the server and the worker as they are: no compiler, no second build for each processor, no line in a Dockerfile.
2. The module is 0.8 MB, packed into one source file of 380 KB, so that every bundler takes it along.
3. It imports nothing. It cannot open a file, a connection or a clock.
4. If the library stops the program, one instance is dropped and its jobs fail. A native part would take the whole process with it.
5. It asks for rows and stops; Node reads them in the transaction it holds. There is no second pool and no second TLS library.
6. An epoch has an instance of its own, whose memory goes back with it.
7. It pauses after every 16 names, so that a large epoch holds up nothing else.
8. A native part would be faster, by how much was not measured. A proof takes some milliseconds here.

## What it proves, and what not

| Call               | Proves                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `lookup(name)`     | the newest value of a name in the newest state                                                                  |
| `history(name, n)` | every value of a name after its entry `n`, or as many as fit (60)                                               |
| `state(epoch)`     | nothing alone: the root of an epoch, signed                                                                     |
| `follow(from, to)` | that nothing was taken out or changed from one epoch to the next, as many steps as fit into 1 MB. For a witness |

It does **not** prove that a name is absent: `null` is the word of the server. It does not say who holds an account. A second log is found only where two states of one epoch meet.

## Setting it up

The database is one of its own. `newSecrets()` makes the secrets, which belong into the host's store of secrets:

- **`names`** hides the names. The worker and the server need it. It stays for the whole life of the log; another one is another log. Who has it can test whether a name is in the log and can prove nothing false with it.
- **`signer`** signs states. **Only the worker** has it. Make two pairs: the app carries both public keys, the second private one stays offline. To replace the first, give the worker the second and ship an app with a new reserve.

```ts
await migrateLog(pool);
await beginLog(writer); // once; does nothing when the log is there
await allowReading(pool, 'a_role_of_the_server'); // cannot write a line
await runLog(writer); // every minute, by one job
```

An app carries `vrf`, the first state it accepts, and both public keys of the signer.

## Epochs

`runLog` asks the source for names that changed and for what is true of them **now**, so that a wish that comes twice changes nothing. It takes 500 names for an epoch and goes on until none is left. Without a change there is no epoch; after an hour the newest state is signed again, so that its time stays fresh and a device can refuse an old one.

- An epoch is one transaction: rows, root, proof of the step and signature, or nothing. The step from the state before is checked before it is stored. If rows beside the new entries were damaged or changed by hand, no epoch comes out. Damage elsewhere in the tree leaves the new state true, and shows where a name below it is asked for: its proof does not hold.
- The row in `log_head` is locked by whoever writes. A second writer gets `busy`. Triggers refuse to take anything out.
- A value that would go back is refused and reported: `list_behind`, `list_forked`, `identity_returned`. One that cannot be written down is `malformed` and holds up nobody else.
- `value: null` gives a name up: all zeros are logged and what stood before is emptied. Whoever takes the handle later does not learn who had it.

## Is this the newest list?

The question that matters most: nothing else finds a server that hides that a device was removed. `lookup` answers it, with the number and hash of the newest list, the epoch it came in with, and the signed time at which this was the newest state. `state(epoch)` has the latest time at which it can have come in. A device

- takes no state that is older than the newest one it has seen, here or in what others wrote;
- takes no state whose time is long past. An honest log signs again every hour, so a limit of some hours is kept without effort;
- compares the time of the **state** with the time of its own list, and not its own clock, before it says that a list does not come in. While the log stands still it gives no state, or an old one: that says nothing about the list.

A change comes in with the next run, so **within one to two minutes** when the job runs every minute. Behind a crowd it waits longer: 100,000 other names took two minutes on a busy laptop. A server that restarts adds its restart. Longer than an hour means that the job does not run, that the log stands still, or that the list was refused. The host should watch the time of the newest state; `runLog` returns the other two.

## A database that was set back

Every epoch goes, encrypted, to a store outside the database that writes each key once (`LogStore`), **before it is committed**: nobody is shown an epoch that is not outside. A writer that ends between the two leaves a page without an epoch, and the next run makes that epoch out of the page. Each run first compares:

- **The store is further:** the database was set back. The missing epochs are made again out of the store. The same entries give the same roots, so nobody ever sees a second truth. A state that is older for a while is a true one. Forgotten names are emptied again as well.
- **Pages are missing** (`journal_gap`): the log stands still and gives out nothing. A page that only the listing lacks is none of them: each is asked for by its name. When the page is there again the next run goes on by itself. Else put back a newer backup, or call `acceptLostJournal` when this database is the newest there is. `standing` says how far each of the two goes.
- **Another root for one epoch** (`split`): the same entries give another tree than the page or the database says. It stands still for good. A new log needs a new secret and an app that names it.
- **Another key signed** the newest state or the next page (`wrong_key`), as when the writer was started with a wrong secret; **or the signature does not hold, or the application says that another state was shown** (`unproven`). The log stands still, signs nothing and gives out nothing. Every run looks again, and it goes on by itself when all holds: a mistake of the host never ends a log.

- **Database and pages went back together:** `source.seen()` keeps, in the application's database, the newest state anybody may have been shown. A log that is behind it stands still (`journal_gap`), also after `acceptLostJournal`, for another epoch under a number that was shown would be a second truth. Another root under that number is `unproven`: either of the two databases may be the wrong one, and a person looks which. A log that is gone altogether is not begun anew (`no_log`).

**Everything goes on from a signed state.** Before a run extends the newest state or signs it again, it checks its own signature on it, and that of each page it takes. Whoever may write in the database or in the store, and has no key that signs, can stop the log for as long as that stands there, and cannot change it. After a change of the key the former public one is named in `olderSigners`.

The log takes no page away. A page holds names, so it should not stay for ever, and the host drops it: when every backup it still keeps has that epoch, and never the newest page. Whoever checks the log from its first epoch needs no pages. The steps in the database are kept for good, and they name nobody.

**So an honest restore never signs a second root for an epoch.** A witness and a device see at most a state that is older for a while; run the log to its end before the server answers again. Two roots under one epoch are therefore no restore, and nobody has to believe that they are one.

When the database of the application was set back as well, `changedSince(writer, time)` names all that changed in the log since then, as far as the journal goes. The application wants each of these names again with what is true there now: what it lost and the log has comes back as `list_behind`, a person it no longer knows is given up.

If database and journal are both lost, the log is over. A new one has new secrets, and an app has to name it. It never goes on under the old ones.

## What others learn

- A proof shows how often a name changed, when it did last, and hashes of neighbours that say nothing about whose they are.
- The size of the tree, and how many entries each epoch brought, are visible to whoever asks for proofs or follows.
- Who once had a proof of a name knows where its next change will stand, and sees in `follow` when it comes. Only that one: for the following one a new proof is needed.
- An error is a code. Names, ids and values are in no message, and a handle is in no row. An account's id stands in the values.

`history` is for the holder of a name alone. The host counts the questions. Suggested for each person: 200 newest values and 10 histories in an hour, 600 states; for each address `follow` 60 times an hour.

## A witness

Two people who were shown different logs find out from each other. A log that is written anew for everybody at once is found by whoever remembers what it was. `witness` is one run of that; `scripts/key-log/witness.ts` is the same as a command, with nothing but the address of the server and the public keys an application carries:

```sh
KEY_LOG_ADDRESS=https://… KEY_LOG_VRF=… KEY_LOG_SIGNERS='… …' \
  node scripts/key-log/witness.ts last.json next.json
```

It reads the last record, asks `GET /chat-log/state` and `GET /chat-log/follow`, checks every step in between, writes the new record and says the result as one line of JSON.

| Result    | Ends with | When                                                                                                                                                                        |
| --------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `begins`  | 0         | The first run. There is nothing to compare with: the state is taken as it is                                                                                                |
| `follows` | 0         | Every step from the last good state to the newest one holds                                                                                                                 |
| `broken`  | 1         | A signed state does not follow from the last good one. Both are in the result and in the record, and the last good one stays. So does the result, until a person removes it |
| `waits`   | 0, then 1 | No answer, no signature, less than before, or a state older than six hours. None of it is a proof. After a day without a fresh state that holds it ends with 1              |
| no result | 2         | A setting is wrong, or the record cannot be read. That is never taken for a first run                                                                                       |

With `isSameEpoch` the two states of `broken` are a proof by themselves: two roots under one epoch, both signed by the log. Without it the log has only failed to show that the newer one follows.

**What it proves:** that nothing was taken out of the log or changed since the first run, as this one place on the net was shown it. **What it does not prove:**

- anything about the time before the first run;
- that the entries are true. A false list that is properly added follows like every other one, and only the person's own devices find it;
- that others were shown the same log. Whoever wants to know that compares the epoch and root of a result with what a device or another witness has.

It signs nothing, and no device waits for it. **Run by those who run the log it is no independent party:** it shows a log written anew to everybody who reads its results, but the same people could stop it or change what it says. That ends when others run it as well, which needs no permission as long as the host answers those two paths to everybody, without a sign-in.

## Sizes and times

Measured with `node scripts/key-log/measure.ts <names>` against Postgres 17 in a container on a laptop with other work on it; the middle value.

|                                          | 10,000 names |
| ---------------------------------------- | -----------: |
| Newest value: proof                      |       3.0 KB |
| … made / checked                         | 5.9 / 1.1 ms |
| History, 1 new entry of 61: proof        |       8.4 KB |
| … made / checked                         | 9.6 / 2.9 ms |
| History, 60 entries: proof               |       124 KB |
| … made / checked                         |   57 / 39 ms |
| State of an epoch                        |       2.4 ms |
| Step of an epoch with one name, signed   |       3.8 KB |
| … checked                                |       0.3 ms |
| Epoch with one name, with its journal    |        23 ms |
| All 10,000 names, 20 epochs              |        2.9 s |
| Longest time the process answered nobody |        19 ms |
| Signature that comes with every state    |       2.4 KB |
| 1,000 newest values asked for at once    |        2.1 s |
| Tables, with the proof of every step     |      13.1 MB |

With 200,000 names the proof of a newest value has 3.7 KB, 60 entries of a history 156 KB, and the tables about 250 MB; the times of that run say little, for the laptop was busy with other work. A step with 500 names has about 0.2 MB: a log that is filled at once keeps large steps, one that grows by the day small ones.

## Changing it

`pnpm test` and `pnpm test:db` need no Rust. After a change in `rust/`: `cargo test -p key-log-check`, then `node scripts/key-log/build-wasm.ts`. `rust/check/tests/vectors.txt` holds a log with fixed secrets; `WRITE_VECTORS=1 pnpm test` writes it anew, and a change in it means that logs in use would no longer hold.
