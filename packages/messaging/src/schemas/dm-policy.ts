import { z } from 'zod';

// Apart from the other shapes: an application may hold it in its account answer, which every page of it
// checks, and that page then loads nothing else of messaging.

/** Who may start a conversation with a user. */
export const DmPolicySchema = z.enum(['everyone', 'following', 'none']).meta({ id: 'DmPolicy' });

export type DmPolicy = z.infer<typeof DmPolicySchema>;
