import { useKit } from '../testing/kit.ts';
import { realKit } from '../../server/protected/testing/real-core.ts';

// The rest of the tests of the client with the real core.

useKit(realKit);
await import('../client/first-device.test.ts');
await import('../client/late-answers.test.ts');
await import('../client/same-request.test.ts');
await import('../client/stopped-accounts.test.ts');
await import('../client/back-unseen.test.ts');
await import('../client/copy-moved.test.ts');
