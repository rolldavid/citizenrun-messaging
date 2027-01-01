# CitizenRun Messaging

The messaging code of CitizenRun as a package of its own: direct messages, private groups and moderated discussions.

It holds the rules and the shapes of messaging and nothing of the application round it. Accounts, sessions, routes, the database connection, push credentials, people and public records stay in the application, which passes in what the package needs.

End-to-end encryption is being built in `packages/protected-core` and `packages/messaging/src/protected`. No release contains it. Previews do, and a test site uses it for chats between two people; every other chat can be read by the server that hosts it. Nobody outside the project has examined the encryption, and it follows a draft of a standard. Do not rely on it for a real conversation yet. See `SECURITY.md`.

## Layout

    packages/messaging   the package: portable rules first, with entries of their own for the server and the client
    prototype/           encryption experiments; never built, tested or released with the package
    scripts/             build, licence, content and release checks
    releases/            the checksums of each release

## Working on it

You need Node (the version in `.nvmrc`), pnpm, and `cargo` from rustup, which says which libraries are compiled in.

```sh
pnpm install
pnpm verify
```

`pnpm verify` runs the formatter, the linter, the types, the tests, the licence check, the check of the notices, the content check and the release check.

The tests of the store need a Postgres server, as the application's version 17, and an account that may create databases:

```sh
MESSAGING_TEST_SERVER=postgresql://localhost/postgres pnpm test:db
```

Each file of them makes a database of its own and drops it. Beside the server's own `postgres`, where databases are made and dropped, no other one is opened.

## Releases

`pnpm pack:release` writes the package to `out/` as a tarball with its checksums. The same source gives the same bytes on every computer. The checksums of a release are committed under `releases/`, and `pnpm check:release` builds the package twice and compares it with them. A released version never changes: any change of the package needs a new version.

An application installs one exact tarball and keeps its checksum in its lockfile. It never follows a branch.

## Licence

Apache License 2.0, see `LICENSE` and `NOTICE`. Where each file came from is in `PROVENANCE.md`. The libraries of other people that are compiled in, with their licences, are in `THIRD_PARTY_NOTICES.txt`; `pnpm gen:notices` writes it after a change of a `Cargo.lock`, and every package carries it. The licence grants no rights to the project's name or logo.
