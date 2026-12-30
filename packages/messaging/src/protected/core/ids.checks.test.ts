import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { Uuid } from '../types.ts';
import { realKit } from '../../server/protected/testing/real-core.ts';

const vectors = JSON.parse(
  readFileSync(new URL('../../../../protected-core/check/vectors.json', import.meta.url), 'utf8'),
) as { account: Uuid; entries: string[]; strange: string[]; time: number };
const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));

describe('the real core on a device', () => {
  it('takes no signed entry with an id that no answer of a server can say', async () => {
    const { account, entries, strange, time: now } = vectors;
    expect(strange).toHaveLength(2);
    const open = realKit.cores(900);
    const other = '00000000-0000-4000-8000-000000616461';
    const given = { account: other, deviceClass: 'web', keep: 'session', records: [], log: null };
    const core = await open({ ...given, deviceClass: 'web', keep: 'session' });
    await core.begin(now);
    const learn = (list: string[]) =>
      core.lists.learn({ account, entries: list.map(bytes), proof: null, handle: null, now });
    for (const entry of strange) {
      await expect(learn([entry])).rejects.toMatchObject({ code: 'list_invalid' });
    }
    expect((await core.lists.contact(account, now)).state).toBe('none');
    expect((await learn(entries)).contact.list?.number).toBe(3);
  });
});
