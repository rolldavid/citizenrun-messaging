import { useKit } from '../testing/kit.ts';
import { realKit } from '../../server/protected/testing/real-core.ts';

// A few runs of the random test with the real core. What it finds that the core of tests does not is a
// difference between the two. More of them: PROTECTED_SEEDS=1000:200.

process.env['PROTECTED_SEEDS'] ??= '1:10';
useKit(realKit);
await import('../client/random-server.test.ts');
