# Provenance

The first code of this repository was taken from the public CitizenRun repository, https://github.com/rolldavid/citizenrun, which is licensed under the Apache License 2.0 with the notice "Copyright 2026 the CitizenRun contributors". Files were copied one at a time, without their history. This page names the commit each file was taken from and what was changed.

Code written here for the first time is licensed under the Apache License 2.0 as well.

No third-party source code is included. The package's dependencies are installed from the npm registry, and `pnpm check:licenses` checks their licences.

## Files taken over

Taken from commit `01defccbae3218d5f9ea4d6c012dff0cacd47fe1`. They are unchanged in `f40760144303397f9fdcf78c44dcfaff3ce11160`, the newest one compared.

Everywhere, comments that pointed to documents outside of this repository were rewritten. No rule, number or shape was changed: the exported values, functions and shapes were compared with the originals one by one. Paths on the left are under `packages/messaging/src/`, those in the middle under `packages/shared/src/` of the application.

| File here                                 | Taken from                  | Changed                                                                      |
| ----------------------------------------- | --------------------------- | ---------------------------------------------------------------------------- |
| `assert-never.ts`                         | `errors.ts`                 | that one function                                                            |
| `messages/constants.ts`                   | `messages/constants.ts`     | comments                                                                     |
| `messages/content.ts`, with its test      | the same path               | comments                                                                     |
| `messages/policy.ts`, with its test       | the same path               | comments, imports                                                            |
| `rooms/constants.ts`                      | the same path               | nothing                                                                      |
| `rooms/limits.ts`                         | the same path               | nothing                                                                      |
| `rooms/file-name.ts`, with its test       | the same path               | nothing                                                                      |
| `rooms/file-types.ts`, with its test      | the same path               | the test names the endings of pictures itself                                |
| `rooms/group-name.ts`, with its test      | the same path               | what counts as a link is passed in                                           |
| `schemas/instant.ts`                      | `schemas/common.ts`         | that one shape                                                               |
| `schemas/dm-policy.ts`                    | the same path               | comments                                                                     |
| `schemas/attachments.ts`                  | the same path               | imports                                                                      |
| `schemas/discussions.ts`                  | the same path               | without what a follow is told                                                |
| `schemas/messages.ts`, with its test      | the same path               | without the answers that hold a person, a public record, a post or a picture |
| `schemas/rooms.ts`                        | the same path               | the same                                                                     |
| `schemas/room-messages.ts`                | the same path               | the same                                                                     |
| `schemas/chats.ts`                        | the same path               | the same                                                                     |
| `schemas/groups.ts`                       | the same path               | the same, and without the bodies that hold a group's name                    |
| `schemas/room-frames.ts`, with its test   | `schemas/realtime-rooms.ts` | without the unions with other frames                                         |
| `server/message-copies.ts`, with its test | `messages/stored.ts`        | comments, imports                                                            |
| `server/room-copies.ts`                   | `rooms/stored.ts`           | imports                                                                      |

Everything else in this repository was written here.
