import { useKit } from '../../protected/testing/kit.ts';
import { useChecks } from './testing/checks.ts';
import { builtChecks, realKit } from './testing/real-core.ts';

// Signing out everywhere, with the real core and the real checks of signatures.

useKit(realKit);
useChecks({ ...builtChecks, hashOf: realKit.hashOf });
await import('./two-browsers.db.test.ts');
