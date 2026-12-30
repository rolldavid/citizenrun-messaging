import { useKit } from '../testing/kit.ts';
import { realKit } from '../../server/protected/testing/real-core.ts';

// The tests of the client once more, this time with the real core as it is built for browsers. Only the
// worker around it is missing: a test of its own runs that in a browser.

useKit(realKit);
await import('../client/engine.test.ts');
// Those of `chats.test.ts` follow when the core can compare safety numbers.
