import { useKit } from '../../protected/testing/kit.ts';
import { useChecks } from './testing/checks.ts';
import { builtChecks, realKit } from './testing/real-core.ts';

// Private groups with the real core and the real checks of signatures.

useKit(realKit);
useChecks({ ...builtChecks, hashOf: realKit.hashOf });
await import('./client-groups.db.test.ts');
