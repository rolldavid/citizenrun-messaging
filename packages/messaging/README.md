# @citizenrun/messaging

Rules and shapes of direct messages, private groups and moderated discussions.

Messages are not end-to-end encrypted. That is being built and is in no release; [`PROTECTED.md`](./PROTECTED.md) describes it.

| Entry                                     | What it holds                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `@citizenrun/messaging/constants`         | the numbers of direct messages                                                            |
| `@citizenrun/messaging/messages`          | text of a message, and who may start, send, accept, decline, mute and see what            |
| `@citizenrun/messaging/rooms`             | names and limits of groups and discussions, kinds of files                                |
| `@citizenrun/messaging/schemas`           | what a client sends, and the states, counts and frames it is told                         |
| `@citizenrun/messaging/schemas/dm-policy` | who may write to a person, apart from the rest                                            |
| `@citizenrun/messaging/client`            | what an app shows of its chats: the part of a room it holds, the list, what is on its way |
| `@citizenrun/messaging/client/react`      | the same as hooks; needs `react` and `@tanstack/react-query`                              |
| `@citizenrun/messaging/server`            | what only a server needs                                                                  |
| `@citizenrun/messaging/server/rules`      | what a server decides out of facts it has read, and turns at its database                 |
| `@citizenrun/messaging/server/ids`        | ids of rooms; needs Node                                                                  |
| `@citizenrun/messaging/server/store`      | rooms in a Postgres database; needs `drizzle-orm`                                         |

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
