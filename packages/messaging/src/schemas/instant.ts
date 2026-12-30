import { z } from 'zod';

/** A time on the wire: ISO 8601 in UTC with milliseconds and `Z`, as `toISOString()` writes it. */
export const InstantSchema = z.iso.datetime({ precision: 3 });
