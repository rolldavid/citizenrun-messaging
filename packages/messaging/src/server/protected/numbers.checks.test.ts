import { useKit } from '../../protected/testing/kit.ts';
import { useChecks } from './testing/checks.ts';
import { builtChecks, realKit } from './testing/real-core.ts';

// The numbers of a roster, counted by the server and by the real core.

useKit(realKit);
useChecks({ ...builtChecks, hashOf: realKit.hashOf });
await import('./numbers.db.test.ts');
