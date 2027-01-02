import { useKit } from '../testing/kit.ts';
import { realKit } from '../../server/protected/testing/real-core.ts';

// The client with the real core where a chat is lost, or a server lies about it.

useKit(realKit);
await import('../client/lost-chat.test.ts');
await import('../client/lying-server.test.ts');
await import('../client/one-bad-chat.test.ts');
await import('../client/one-of-many.test.ts');
