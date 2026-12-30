# @citizenrun/messaging

Rules and shapes of direct messages, private groups and moderated discussions.

Messages are not end-to-end encrypted.

| Entry                                     | What it holds                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------ |
| `@citizenrun/messaging/constants`         | the numbers of direct messages                                                 |
| `@citizenrun/messaging/messages`          | text of a message, and who may start, send, accept, decline, mute and see what |
| `@citizenrun/messaging/rooms`             | names and limits of groups and discussions, kinds of files                     |
| `@citizenrun/messaging/schemas`           | what a client sends, and the states, counts and frames it is told              |
| `@citizenrun/messaging/schemas/dm-policy` | who may write to a person, apart from the rest                                 |
| `@citizenrun/messaging/server`            | what only a server needs                                                       |
| `@citizenrun/messaging/server/rules`      | what a server decides out of facts it has read, and turns at its database      |
| `@citizenrun/messaging/server/ids`        | ids of rooms; needs Node                                                       |
| `@citizenrun/messaging/server/store`      | rooms in a Postgres database; needs `drizzle-orm`                              |

The first three load no other package. An entry never loads more than it says, so that a page without a chat stays small.

`zod` is a peer dependency, so that the package and the application share one copy: the names of the shapes live in zod's registry. `drizzle-orm` is one for `server/store` alone, in the exact version named in the manifest; nothing else loads it.

## The store

The application makes the tables, in migrations of its own, and opens every connection and transaction. The store says what it relies on: a server calls `requireDatabase(db)` when it starts, and stops when a column, a default or a unique key is not there, before anybody sends a message.

Licensed under the Apache License 2.0.
