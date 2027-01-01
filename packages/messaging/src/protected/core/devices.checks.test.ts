import { useKit } from '../testing/kit.ts';
import { realKit } from '../../server/protected/testing/real-core.ts';

// More tests of the client with the real core.

useKit(realKit);
await import('../client/former-device.test.ts');
await import('../client/linking.test.ts');
await import('../client/lost-chat.test.ts');
await import('../client/lying-server.test.ts');
await import('../client/one-bad-chat.test.ts');
await import('../client/one-of-many.test.ts');
await import('../client/order.test.ts');
await import('../client/overtaken.test.ts');
await import('../client/pauses.test.ts');
await import('../client/points.test.ts');
await import('../client/refused-change.test.ts');
await import('../client/unaccepted.test.ts');
await import('../client/unopened.test.ts');
await import('../client/same-period.test.ts');
await import('../client/while-asked.test.ts');
await import('../client/blocking.test.ts');
await import('../client/key-log.test.ts');
