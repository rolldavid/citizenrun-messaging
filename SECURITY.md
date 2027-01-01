# Security policy

## Reporting a vulnerability

Report security problems privately through GitHub's private vulnerability reporting on this repository: open the "Security" tab and choose "Report a vulnerability". Do not open a public issue for a security problem.

Say what the problem is, what an attacker could do with it, how to reproduce it, and which version or commit it concerns. Do not access, change or delete other people's messages while testing, and give us a reasonable time to fix the problem before you share it.

The project has one maintainer. You will hear back once the report has been read, and again when a fix is ready.

## What this code protects today

There are two kinds of chats in this package.

- **Ordinary chats**, among them every discussion, are **not end-to-end encrypted**. The server that hosts them can read them.
- **Protected chats** are end-to-end encrypted: made to be readable only on the devices of the people in them. No release contains them. Previews do, and a test site uses them for chats between two people.

**Do not rely on protected chats for a real conversation yet:**

- Nobody outside the project has examined the code, the design or the way it uses the libraries.
- The set of algorithms follows a draft of a standard, not a finished one. It can still change, and older chats may then have to begin anew.
- In a browser the code comes from the server at every visit. Whoever controls that server can send other code.
- The server sees who is in a chat, when something is sent, and how large it is.
- Work is going on: groups, files, a second device and the way back after a lost device are not finished.

`packages/messaging/PROTECTED.md` says what protected chats do, what they do not do, and which library does each step. The libraries have pages of their own that say what state they are in.

Two folders protect nothing: `src/protected/testing/` holds a core for tests, which a release leaves out and a preview has under an entry of its own, and nothing under `prototype/` is part of a build.

## Supported versions

Fixes are made for the newest release and the newest preview.
