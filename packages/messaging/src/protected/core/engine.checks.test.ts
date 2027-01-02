import { useKit } from '../testing/kit.ts';
import { realKit } from '../../server/protected/testing/real-core.ts';

// The tests of the client once more, this time with the real core as it is built for browsers. Only the
// worker around it is missing: a test of its own runs that in a browser.

useKit(realKit);
await import('../client/engine.test.ts');
await import('../client/chats.test.ts');
await import('../client/warnings.test.ts');
await import('../client/known-lists.test.ts');
await import('../client/clock.test.ts');
await import('../client/recovery.test.ts');
await import('../client/learn.test.ts');
await import('../client/pace.test.ts');
await import('../client/two-versions.test.ts');
await import('../client/strangers.test.ts');
await import('../client/false-identity.test.ts');
await import('../client/own-list.test.ts');
await import('../client/deleted.test.ts');
await import('../client/unread-texts.test.ts');
await import('../client/new-period.test.ts');
await import('../client/offline.test.ts');
await import('../client/set-back.test.ts');
await import('../client/bad-server.test.ts');
await import('../client/after-return.test.ts');
await import('../client/nothing-there.test.ts');
await import('../client/lost-front.test.ts');
await import('../client/large-copy.test.ts');
await import('../client/copy-scenes.test.ts');
await import('../client/odd-lines.test.ts');
await import('../client/alone.test.ts');
