# @citizenrun/messaging

Rules and shapes of direct messages, private groups and moderated discussions.

Ordinary chats are not end-to-end encrypted. Protected chats are, and are in previews only: nobody outside the project has examined them, and nobody should rely on them for a real conversation yet. [`PROTECTED.md`](./PROTECTED.md) describes them.

| Entry                                     | What it holds                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `@citizenrun/messaging/constants`         | the numbers of direct messages                                                            |
| `@citizenrun/messaging/messages`          | text of a message, and who may start, send, accept, decline, mute and see what            |
| `@citizenrun/messaging/rooms`             | names and limits of groups and discussions, kinds of files                                |
| `@citizenrun/messaging/schemas`           | what a client sends, and the states, counts and frames it is told                         |
| `@citizenrun/messaging/schemas/dm-policy` | who may write to a person, apart from the rest                                            |
| `@citizenrun/messaging/client`            | what an app shows of its chats: the part of a room it holds, the list, what is on its way |
| `@citizenrun/messaging/client/react`      | the same as hooks; needs `react` and `@tanstack/react-query`                              |
| `@citizenrun/messaging/protected`         | the interface of protected chats: shapes, limits and names                                |
| `@citizenrun/messaging/protected/client`  | the protected chats of one device: keeping, reading, sending; needs a core                |
| `@citizenrun/messaging/server`            | what only a server needs                                                                  |
| `@citizenrun/messaging/server/rules`      | what a server decides out of facts it has read, and turns at its database                 |
| `@citizenrun/messaging/server/ids`        | ids of rooms; needs Node                                                                  |
| `@citizenrun/messaging/server/store`      | rooms in a Postgres database; needs `drizzle-orm`                                         |
| `@citizenrun/messaging/server/protected`  | protected chats at a server, which can read none of them; needs `drizzle-orm`             |

The first three load no other package. An entry never loads more than it says, so that a page without a chat stays small.

`zod` is a peer dependency, so that the package and the application share one copy: the names of the shapes live in zod's registry. `drizzle-orm` is one for `server/store` alone, in the exact version named in the manifest; nothing else loads it. `react` and `@tanstack/react-query` are peers of `client/react` alone.

## An app

`client` holds rules and what follows a chat over time: the one room an app tells the server about (`createRoomWatch`), an attachment on its way up (`attachmentUploads`), a question that waits for its turn (`pressed`). None of it asks a server, reads a session or keeps anything on the device by itself. The application passes in its socket, its uploader, the mark of its session and what its errors say (`host.ts`), so no token enters the package. The words of a person and the names of files are never written to a log.

`client/react` keeps what was read of the chats and says when it is read again. An application makes it once:

- `createChats(host)` gives the lists and their counts, an open room (read on in both directions, what changes in it, how far it was read), what is on its way into a room, and what was typed and not sent.
- `createDirectSends(host)` gives what is on its way between two people.

`host.requests` and `host.direct` answer the questions, and nothing here knows where an answer comes from: a server that was asked, or something on the device that keeps the chats itself. A message counts as stored when that answer has come. Reading a conversation of two people, and every word a person sees, is the application's.

## The store

The application makes the tables, in migrations of its own, and opens every connection and transaction. The store says what it relies on: a server calls `requireDatabase(db)` when it starts, and stops when a column, a default or a unique key is not there, before anybody sends a message. Two tables stay the application's own, `users` and `uploads`: the store reads a few of their columns and never writes them.

What it needs of the application is passed in once, as a `Host`: who may see whom, whether sending is open, what is known about the public records, how other servers and the notifications are told. Every part of it works in the transaction it is given.

```ts
const { enterDiscussion } = roomEntry(host);
await db.transaction((tx) => enterDiscussion(tx, { subject, userIds, source, joinsOpen, now }));
```

Two rows of a room are held to the end of a transaction, always in this order:

1. the room (`lockRoom`), by every message, removal, sanction and closing;
2. its seats, by everything that changes who is in it. Seats of several rooms are taken in the order of their ids.

A change of a group and a sanction hold both (`lockGroup`). Whatever was read before a lock is read again under it. A conversation of two people has one row, held from the first look at it to the end. A server sets `lock_timeout` for each request and takes its turn with `./server/rules` first, so that a crowd at one room holds up no other.

Only `text.ts` and `direct-text.ts` read or write what people wrote: the text of messages, previews, and the names of groups, invitations and files. It leaves for anybody but its readers through `copies.ts` alone: for a report, for whoever looks at a message that is held, for a court, and for the file with a person's own data. `text-end.ts` and `direct-text-end.ts` take it away and cannot read it. `pnpm check:content` holds all of that.

Reports and holds are the application's. It says in `Host.keeps`, as conditions of SQL, what they still need. Before a removed text is cleared that is asked again under the row of its room or conversation, which the copy for a report holds too: the application stores a report and its copy in one transaction.

Licensed under the Apache License 2.0.

## Protected chats on a device

`protected/client` is the part between the core, which holds the keys, and the screens. It is not finished: two people can write texts to each other; files, more than one device, groups and the archive are missing.

```ts
const engine = await Engine.open(
  {
    openCore,
    store,
    openPost: (device) => httpPost(connection, device),
    now,
    later,
    newId,
    newMessageId,
    onUnforeseen,
  },
  { account, deviceClass: 'ios', keep: 'trusted', onNews },
);
await engine.sync();
```

- **One engine for an account and a device.** Two of them use a key twice. In a browser `oneOfMany` lets one page run it and the others ask that page.
- **What a screen asks.** `chatsOf(engine)` answers in plain data: the list, a page of a chat, what waits and what was not sent, a request, blocking, reporting, and the numbers two people compare. `askedEngine` and `chatsThrough` carry the same questions between the pages of a browser.
- **Ids of messages come from the application**, each a version 7 uuid of the moment (`newMessageId`, and the `message` of `send`); another one is refused with `message_id_invalid`. A server takes none that is a day old. What waited longer and is sent all the same, after a question to the person, goes under a new id: a screen takes the id of a line from the line.
- **Whom a screen speaks of.** Every call about a chat names it as it was drawn, with the person whose name stood there (`onScreen` of a chat). When its id leads to a chat with somebody else by then, the call fails with `wrong_person`, and nothing was sent, accepted, declined, deleted or shown.
- **A chat can move.** When two people begin one at the same time, one chat is left, and what was written in the other goes there. Whoever asks with the old id gets the chat that is left, whose own id stands in the answer.
- **How far somebody has read.** `markRead` tells the server the newest text of the other person that was on the screen, by its id. It is given where the last text of the other person on the screen stands (`stands` of that line, not of an own one that waits below it): a number of a line counts in one chat alone, and another may have taken its place. `isSeen` of an own text says that the other one has read as far as that. It is false in a request, and nothing is told of one before it is accepted, nor to somebody who is blocked. The application hands the frames `chat_read` and `chat_cleared` to `heardRead` and `heardCleared`; a lost one is made up for by the next `sync`.
- **Whom this person has blocked** the server knows, and the application asks it by its own route. Call `beforeBlocked` first, then ask, and give the answer to `setBlocked` with what `beforeBlocked` gave. Whoever is blocked or unblocked here in the meantime stays so, and an answer that is older than one already taken is not taken (`false`). Blocking or unblocking anywhere else in the application, a profile or the settings for example, goes by the application's own route. Once the server has taken it, call `heardBlock({ person, isBlocked })`: it hides or shows the chat, counts as the newest word against a list that is still on its way, and takes back an older word of a chat that still waits to be told. Without it that older word reaches the server later and undoes the newer one.
- **"Delete conversation"** (`deleteChat`), of two people alone. The texts and what was not sent yet go from this device at once, and from the person's others when they hear of it. The server learns the place up to which it was deleted, and hands out nothing from before. The other person keeps the chat and is not told. The keys stay: a new text brings the chat back with that text alone. A text whose answer never came may have arrived; it is not shown here any more, and the server is asked before it is forgotten. A request is declined by it.
- **"Start fresh"** (`startFresh`) is for an account whose devices are all lost. It needs a new sign-in, and every other device of the account is none any more. Nothing earlier can be read on the new device, and that holds for texts that came between the loss and the fresh start too: they are not sent again. A chat of two goes on with the next text of either, and the other person sees a new identity. A device that was taken off is erased first (`erase`).
- **An id is no secret.** Texts are told apart by their sender and their id. A second text of one person under one id is not shown; a line says that there is something.
- **Where rows lie.** `sqliteStore` for a phone, in a file outside every backup; the core seals each row. `indexedDbStore` for a browser the person trusts, sealed by the browser. `memoryStore` for a session alone. Ids, places and times stay readable; no word of a text does. A store another version of the package has made is not opened (`too_new`, `too_old`): there is none from before the first version anybody was given.
- **What was stored is sent.** `send` is answered once the text is on the device. From then on it goes by itself, once, also after the application was closed.
- **Frames are hints.** `heard` makes the engine look; what counts is what it reads in the order of the chat.
- `onUnforeseen` gets errors whose words may hold what a person wrote. They belong in no log.

**Passkeys on Android 13 and older:** an application adds `androidx.credentials:credentials-play-services-auth` 1.6.0 to its own build; the module finds it by itself.
That package brings libraries of Google Play services, which are not open source, so it is not in the module. Without it the answer there is `passkey_unsupported`.
