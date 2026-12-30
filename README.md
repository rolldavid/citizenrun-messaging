# CitizenRun Messaging

The messaging code of CitizenRun as a package of its own: direct messages, private groups and moderated discussions.

It holds the rules and the shapes of messaging and nothing of the application round it. Accounts, sessions, routes, the database connection, push credentials, people and public records stay in the application, which passes in what the package needs.

Messages are not end-to-end encrypted yet. See `SECURITY.md`.

## Layout

    packages/messaging   the package: portable rules first, with entries of their own for the server and the client
    prototype/           encryption experiments; never built, tested or released with the package
    scripts/             build, licence, content and release checks
    releases/            the checksums of each release

## Working on it

You need Node (the version in `.nvmrc`) and pnpm.

```sh
pnpm install
pnpm verify
```

`pnpm verify` runs the formatter, the linter, the types, the tests, the licence check, the content check and the release check.

## Releases

`pnpm pack:release` writes the package to `out/` as a tarball with its checksums. The same source gives the same bytes on every computer. The checksums of a release are committed under `releases/`, and `pnpm check:release` builds the package twice and compares it with them. A released version never changes: any change of the package needs a new version.

An application installs one exact tarball and keeps its checksum in its lockfile. It never follows a branch.

## Licence

Apache License 2.0, see `LICENSE` and `NOTICE`. Where each file came from is in `PROVENANCE.md`. The licence grants no rights to the project's name or logo.
