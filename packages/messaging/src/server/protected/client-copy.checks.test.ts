import { useKit } from '../../protected/testing/kit.ts';
import { useChecks } from './testing/checks.ts';
import { builtChecks, realKit } from './testing/real-core.ts';

// The sealed copy and the way back with a passkey through everything there is: the client, the rules of the
// server on a database, and the real core with the real checks of what it sealed and signed.

useKit(realKit);
useChecks({ ...builtChecks, hashOf: realKit.hashOf });
await import('./client-copy.db.test.ts');
