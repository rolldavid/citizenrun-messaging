# Provenance

The first code of this repository was taken from the public CitizenRun repository, https://github.com/rolldavid/citizenrun, which is licensed under the Apache License 2.0 with the notice "Copyright 2026 the CitizenRun contributors". Files were copied one at a time, without their history. This page names the commit each file was taken from and what was changed.

Code written here for the first time is licensed under the Apache License 2.0 as well.

No third-party source code is included. The package's dependencies are installed from the npm registry, and `pnpm check:licenses` checks their licences. The two it asks an application for:

| Package       | Licence    | Used by        |
| ------------- | ---------- | -------------- |
| `zod`         | MIT        | the schemas    |
| `drizzle-orm` | Apache-2.0 | `server/store` |

## Files taken over

Everything here was compared last with commit `0b9ab84088de9184c053757ff004c27fe38d72c7`; what had changed there until then has been taken over. `pnpm compare:source <a clone> [commit]` says what has changed since, in every file that something here was taken from.

The shared rules and shapes were taken from commit `01defccbae3218d5f9ea4d6c012dff0cacd47fe1`.

Everywhere, comments that pointed to documents outside of this repository were rewritten. No rule, number or shape was changed: the exported values, functions and shapes were compared with the originals one by one. Paths on the left are under `packages/messaging/src/`, those in the middle under `packages/shared/src/` of the application.

| File here                                 | Taken from                  | Changed                                                                      |
| ----------------------------------------- | --------------------------- | ---------------------------------------------------------------------------- |
| `assert-never.ts`                         | `errors.ts`                 | that one function                                                            |
| `messages/constants.ts`                   | `messages/constants.ts`     | comments                                                                     |
| `messages/content.ts`, with its test      | the same path               | comments                                                                     |
| `messages/policy.ts`, with its test       | the same path               | comments, imports                                                            |
| `rooms/constants.ts`                      | the same path               | nothing                                                                      |
| `rooms/limits.ts`                         | the same path               | the highest number of a watch, which stood in the frames                     |
| `rooms/file-name.ts`, with its test       | the same path               | nothing                                                                      |
| `rooms/file-types.ts`, with its test      | the same path               | the test names the endings of pictures itself                                |
| `rooms/group-name.ts`, with its test      | the same path               | what counts as a link is passed in                                           |
| `schemas/instant.ts`                      | `schemas/common.ts`         | that one shape                                                               |
| `schemas/dm-policy.ts`                    | the same path               | comments                                                                     |
| `schemas/attachments.ts`                  | the same path               | imports, a name for the kinds                                                |
| `schemas/discussions.ts`                  | the same path               | without what a follow is told                                                |
| `schemas/messages.ts`, with its test      | the same path               | without the answers that hold a person, a public record, a post or a picture |
| `schemas/rooms.ts`                        | the same path               | the same                                                                     |
| `schemas/room-messages.ts`                | the same path               | the same                                                                     |
| `schemas/chats.ts`                        | the same path               | the same                                                                     |
| `schemas/groups.ts`                       | the same path               | the same, and without the bodies that hold a group's name                    |
| `schemas/room-frames.ts`, with its test   | `schemas/realtime-rooms.ts` | without the unions with other frames                                         |
| `server/message-copies.ts`, with its test | `messages/stored.ts`        | comments, imports                                                            |
| `server/room-copies.ts`                   | `rooms/stored.ts`           | imports                                                                      |

The rules of a server come from commit `f40760144303397f9fdcf78c44dcfaff3ce11160`. What reads or writes a database, answers a request or loads a public record stayed in the application. Their results were compared with those of the originals. Paths in the middle are those of the application.

| File here                           | Taken from                                                                                           | Changed                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `server/gate.ts`, with its test     | `apps/api/src/services/rooms/gate.ts`                                                                | without the gate kept for each database                         |
| `server/together.ts`, with its test | `apps/api/src/services/rooms/together.ts`                                                            | nothing                                                         |
| `server/crowd.test.ts`              | `apps/api/src/services/rooms/crowd.test.ts`                                                          | holds its own random numbers                                    |
| `server/pace.ts`                    | `apps/api/src/services/rooms/pace.ts`                                                                | a pace is made and passed on, not kept for each database        |
| `server/shown.ts`                   | `packages/db/src/rooms/shown.ts`                                                                     | imports                                                         |
| `server/room-message.ts`            | `packages/db/src/room-body.ts`                                                                       | the types of a message alone                                    |
| `server/subject.ts`                 | `packages/db/src/rooms/subjects.ts`                                                                  | the key and the types alone                                     |
| `server/standing.ts`                | `apps/api/src/services/rooms/{member,reads}.ts`, `packages/db/src/rooms/state.ts`                    | the decisions alone, on facts that are passed in                |
| `server/direct.ts`, with its test   | `apps/api/src/services/messages/{send,queries}.ts`, `apps/api/src/services/limits/first-contacts.ts` | the decisions alone; a refused id is an answer and not an error |
| `server/ids.ts`                     | `packages/shared/src/rooms/ids.ts`, `packages/shared/src/ids.ts`                                     | made with Node instead of a library; the ids are the same       |

The store comes from the same commit, with what had changed until the one compared last. What a table is relied on for is written here; making it stays in the application. The statements were not changed, but for one repair. Of the 357 parts they are made of, 338 are the same text as before; the others take from the application the switch for sending, who follows whom, and what a report or a court still needs, or belong to the change named below. Both versions were then run side by side on the application's own tables: 16,000 calls about rooms, 7,178 about conversations and 7,971 about endings and copies gave the same statements with the same parameters, in the same order, and the same results. There are three exceptions. The job for a photo is queued a few statements earlier in its transaction. The messages that are held come without what the checks and the reports say of them, and those of an export with the id of the other person instead of the name; the application reads both itself, and the results together are the same. And whether a closed group may go asks of each message whether a court wants it or its room, where it asked for the message alone; the room is asked for a line before.

One thing is meant to differ, until the application has it too: a report that arrives while the text of a removed message between two people is being cleared keeps that text and its files. The copy for a report holds the row of the conversation (`copyConversationForReport`), and the clearing asks under the same row whether a report has come (`clearRemovedMessageContent`), as it is done in rooms. `selectStillPurgeableRemoved` is new and asks the same right before the objects are deleted. For messages that no report needs, the result was compared and is the same as before.

Paths in the middle are under `packages/db/` of the application; those that begin with `messages/` are under `apps/api/src/services/`.

| File here                             | Taken from                                                                     | Changed                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/store/tables.ts`              | `src/schema/{rooms,messages,social}.ts`                                        | the columns and the unique keys alone                                                                                                        |
| `server/store/sql.ts`                 | `src/room-body.ts`                                                             | two parts of statements alone                                                                                                                |
| `server/store/enter.ts`               | `src/rooms/enter.ts`                                                           | what is known about records is passed in                                                                                                     |
| `server/store/leave.ts`               | `src/rooms/leave.ts`                                                           | how other servers are told is passed in                                                                                                      |
| `server/store/intents.ts`             | `src/rooms/intents.ts`                                                         | who may be added without asking is passed in                                                                                                 |
| `server/store/text.ts`                | `src/room-body.ts`                                                             | who may see whom is passed in; without the types in `room-message.ts`                                                                        |
| `server/store/visible.ts`             | `src/sql/visibility.ts`                                                        | the conditions of rooms and conversations; the rule about blocks is passed in                                                                |
| `server/store/send.ts`                | `src/rooms/send.ts`                                                            | the switch, and the end of reports about a removed message, are passed in                                                                    |
| `server/store/live.ts`                | `src/rooms/live.ts`                                                            | how other servers are told is passed in                                                                                                      |
| `server/store/groups.ts`              | `src/rooms/groups.ts`                                                          | the same, the rule about blocks, new ids and the end of a notice                                                                             |
| `server/store/readers.ts`             | `src/rooms/readers.ts`                                                         | without blocks among many and what a reader follows; the records and the end of a notice are passed in                                       |
| `server/store/inbox.ts`               | `src/rooms/inbox.ts`                                                           | what is known about records, and who may see whom, are passed in                                                                             |
| `server/store/door.ts`                | `src/rooms/state.ts`                                                           | the two that read one room                                                                                                                   |
| `server/store/held.ts`                | `src/rooms/held.ts`                                                            | how the reason is noted is passed in                                                                                                         |
| `server/store/notices.ts`             | `src/rooms/events.ts`                                                          | how the notifications are told is passed in                                                                                                  |
| `server/store/sanctions.ts`           | `src/rooms/sanctions.ts`                                                       | without the log of what admins do and the notice to the person; how other servers are told, new ids and the end of a notice are passed in    |
| `server/store/attachments.ts`         | `src/rooms/attachments.ts`                                                     | what is known about records, and who may see whom, are passed in                                                                             |
| `server/store/direct-text.ts`         | `src/message-body.ts`                                                          | without what is in `copies.ts` and `direct-text-end.ts`                                                                                      |
| `server/store/params.ts`              | `src/message-body.ts`, `src/rooms/sanctions.ts`                                | moments and lists of ids alone                                                                                                               |
| `server/store/copies.ts`              | `src/{room-body,room-body-review,message-body}.ts`, `src/sql/read-in-pages.ts` | what leaves for a report, a court, a review or an export; storing it, the flags, the reports and the names of people stay in the application |
| `server/store/text-end.ts`            | `src/room-body-end.ts`                                                         | what a report or a court keeps, the end of what checks said, and how other servers are told are passed in                                    |
| `server/store/direct-text-end.ts`     | `src/message-body.ts`                                                          | the same                                                                                                                                     |
| `server/store/attachment-end.ts`      | `src/rooms/attachment-end.ts`                                                  | without the two that ask what else needs an object                                                                                           |
| `server/store/direct-reads.ts`        | `messages/{read,queries,send,state,unread}.ts`                                 | the statements alone; who follows whom is passed in                                                                                          |
| `server/store/direct-writes.ts`       | `messages/{start,send,state,remove}.ts`                                        | a refusal is an answer and not an error; content, uploads, daily limits and offers of help are passed in                                     |
| `server/store/enter.db.test.ts`       | `src/rooms/rooms.int.test.ts`                                                  | on small tables of its own, with more races                                                                                                  |
| `server/store/send.db.test.ts`        | `messages.int.test.ts` and others of the API                                   | the races, without requests                                                                                                                  |
| `server/store/groups.db.test.ts`      | `groups.int.test.ts` of the API, a test of the worker                          | the races, without requests                                                                                                                  |
| `server/store/readers.db.test.ts`     | `reads.int.test.ts` and `messages.int.test.ts` of the API                      | the same, on small tables, with more races                                                                                                   |
| `server/store/direct.db.test.ts`      | the tests of `messages/` and of its routes                                     | the races, without requests, with more of them                                                                                               |
| `server/store/sanctions.db.test.ts`   | `src/rooms/review.int.test.ts`                                                 | what it says of sanctions, on small tables, with more races                                                                                  |
| `server/store/attachments.db.test.ts` | `create-attachment-links.int.test.ts` of the API                               | who may open a file, without requests                                                                                                        |
| `server/store/copies.db.test.ts`      | `src/message-body.int.test.ts`, `src/sql/read-in-pages.int.test.ts`            | on small tables, with rooms and races                                                                                                        |
| `server/store/endings.db.test.ts`     | the same, and `delete-rooms.int.test.ts` of the worker                         | on small tables, with more races                                                                                                             |
| `server/store/testing/schema.sql`     | `migrations/`, those that add messages, rooms and files                        | with stand-ins for the tables of the application                                                                                             |

What an app knows of its chats comes from the commit compared last. Keeping what was read and drawing it stayed in the application, as did its paths, its wording and how it shows a person, a public record or a picture. Without their types, 63 of the 75 functions and constants of the rules, down to `client/new-chat.ts` below, are the same text as before; the others are handed what they took from the application, answer without its paths, or name a number differently. What follows a chat over time came whole: the socket, the uploader, the session and the errors of the application are passed in, and the order of its steps is the same. Paths in the middle are under `apps/mobile/src/` of the application; `messages` stands for `features/messages`.

| File here                              | Taken from                                                                                          | Changed                                                                                               |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `client/shapes.ts`                     | `messages/data/chat-types.ts`                                                                       | written anew: what the rules rely on of an answer, open in how a person and a shared record are shown |
| `client/room-window.ts`, with its test | the same name in `messages/data`                                                                    | types                                                                                                 |
| `client/chats-list.ts`, with its test  | the same name in `messages/data`, `messages/view-models/inbox.build.ts`                             | types                                                                                                 |
| `client/room-frame.ts`, with its test  | the same name in `messages/data`, `lib/realtime/frame.ts`                                           | the name of a number                                                                                  |
| `client/unsent.ts`                     | `messages/data/{chat-types,use-send-message,room-store}.ts`, `messages/view-models/thread.build.ts` | types                                                                                                 |
| `client/thread.ts`, with its test      | `messages/view-models/thread.{build,types}.ts`                                                      | how a photo is shown, what the device still holds and where a record leads are passed in              |
| `client/room.ts`                       | `messages/view-models/room.{build,types}.ts`                                                        | what the device still holds is passed in; the test is new                                             |
| `client/group.ts`, with its test       | `messages/view-models/group.{build,types}.ts`                                                       | types                                                                                                 |
| `client/new-chat.ts`, with its test    | `messages/view-models/new-chat.build.ts`                                                            | answers with people and ids, not with paths; a refusal is a code and its fields, not an error         |
| `client/host.ts`                       | nothing                                                                                             | written here: what the application passes in                                                          |
| `client/turns.ts`, with its test       | `messages/data/pressed.ts`, `lib/when-free.ts`                                                      | what an error says is passed in; tests of the waiting itself                                          |
| `client/local-files.ts`                | the same name in `messages/data`                                                                    | made once by the application, which passes in how files are let go of                                 |
| `client/upload.ts`, with its test      | `messages/data/attachment-upload.ts`, `platform/upload/types.ts`                                    | picking, preparing, sending and asking for a ticket are passed in                                     |
| `client/room-watch.ts`, with its test  | the same name in `messages/data`, `lib/realtime/live-rooms.ts`                                      | made once by the application, which passes in the socket and what is done with what was read          |

Everything else in this repository was written here.
