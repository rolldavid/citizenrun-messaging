# Security policy

## Reporting a vulnerability

Report security problems privately through GitHub's private vulnerability reporting on this repository: open the "Security" tab and choose "Report a vulnerability". Do not open a public issue for a security problem.

Say what the problem is, what an attacker could do with it, how to reproduce it, and which version or commit it concerns. Do not access, change or delete other people's messages while testing, and give us a reasonable time to fix the problem before you share it.

The project has one maintainer. You will hear back once the report has been read, and again when a fix is ready.

## What this code protects today

Messages handled by this package are **not end-to-end encrypted**. The server that hosts it can read them.

End-to-end encryption is being built in this repository. `packages/messaging/PROTECTED.md` says what it will do, what it will not do, and which library does each step. As it stands:

- It is unfinished, and no release contains it.
- Nobody outside the project has examined it, or the way it uses the libraries.
- It builds on a draft standard for its algorithms, and on libraries whose own pages have to be read for what they say about their state.
- `src/protected/testing/` holds a core for tests that protects nothing. The build leaves it out.
- Nothing under `prototype/` is part of a build or a release.

Do not rely on any of it for a real conversation.

## Supported versions

Fixes are made for the newest release.
