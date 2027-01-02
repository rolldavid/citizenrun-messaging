import { describe, expect, it } from 'vitest';
import type { OfferedPeriod, Role, Uuid } from '../types.ts';
import type { GroupQuestion } from './group-views.ts';
import { questionOf, questionOfPeriod, questionOfRoom, stillAsked } from './group-questions.ts';

const [ANN, BEN, CEM, DAN] = ['ann', 'ben', 'cem', 'dan'] as [Uuid, Uuid, Uuid, Uuid];
const ROSTER: readonly { account: Uuid; role: Role }[] = [
  { account: ANN, role: 'owner' },
  { account: BEN, role: 'admin' },
  { account: CEM, role: 'member' },
];
const offered = (given: Partial<OfferedPeriod>): OfferedPeriod => ({
  ...{ period: 2, by: BEN, hash: 'hash', roster: [], isBehind: false },
  ...{ leadsAsOffered: ANN, leadsByKeys: ANN, changes: [], fallsBack: [] },
  ...given,
});
const asked = (given: Partial<OfferedPeriod>) =>
  questionOfPeriod(offered(given), ROSTER, CEM, new Map([['tablet', 'iPad']]));
const NONE = { lead: null, comeIn: [], admins: [], noAdmins: [] };
const NOTHING = { lead: null, comeIn: [], admins: [], noAdmins: [], gone: [], back: [] };

describe('the question of a period', () => {
  it('names everything a yes changes', () => {
    const changes = [
      { account: ANN, role: 'admin' as const },
      { account: BEN, role: 'owner' as const },
      { account: CEM, role: null },
      { account: DAN, role: 'admin' as const },
    ];
    expect(asked({ leadsAsOffered: BEN, changes })).toMatchObject({
      ...NOTHING,
      lead: { now: ANN, next: BEN },
      comeIn: [DAN],
      admins: [DAN],
      gone: [CEM],
    });
  });

  it('says who is made an admin and who is one no longer', () => {
    const changes = [
      { account: BEN, role: 'member' as const },
      { account: CEM, role: 'admin' as const },
    ];
    expect(asked({ changes })).toMatchObject({ ...NOTHING, admins: [CEM], noAdmins: [BEN] });
  });

  it('names devices that come back, and only those of the reader by their names', () => {
    const back = (account: Uuid, device: Uuid) => ({
      ...{ account, from: 3, to: 2 },
      devices: [{ account, device }],
    });
    expect(asked({ fallsBack: [back(BEN, 'phone'), back(CEM, 'tablet')] })?.back).toEqual([
      { account: BEN, devices: [{ device: 'phone', name: null }] },
      { account: CEM, devices: [{ device: 'tablet', name: 'iPad' }] },
    ]);
    // One that may be missing is a question too.
    const missing = { account: BEN, from: 3, to: 2, devices: [] };
    expect(asked({ fallsBack: [missing] })?.back).toEqual([{ account: BEN, devices: [] }]);
  });

  it('is none when nothing that changes can be named, or nobody would lead', () => {
    expect(asked({})).toBeNull();
    const changes = [{ account: ANN, role: null }];
    expect(asked({ changes, leadsAsOffered: null })).toBeNull();
  });
});

describe('a question', () => {
  it('has another key as soon as anything in it is another', () => {
    const keys = [
      questionOf({ comeIn: [DAN] }),
      questionOf({ comeIn: [BEN] }),
      questionOf({ comeIn: [DAN], admins: [DAN] }),
      questionOf({ gone: [DAN] }),
    ].map((one) => one?.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(questionOf({ comeIn: [DAN] })?.key).toBe(keys[0]);
  });

  it('goes on without whoever has left the room, and ends with the last', () => {
    const question = questionOf({ comeIn: [BEN, DAN] });
    if (question === null) throw new Error('This names two people.');
    expect(stillAsked(question, { ...NONE, comeIn: [BEN, CEM, DAN] })).toBe(question);
    expect(stillAsked(question, { ...NONE, comeIn: [DAN] })).toEqual(questionOf({ comeIn: [DAN] }));
    expect(stillAsked(question, NONE)).toBeNull();
  });

  it('asks about one thing after the other, and not again about what was answered with no', () => {
    const lead = { now: ANN, next: BEN };
    const all = { lead, comeIn: [DAN], admins: [CEM], noAdmins: [] };
    const asked: (GroupQuestion | null)[] = [];
    for (let at = 0; at < 4; at += 1) {
      const no = asked.flatMap((one) => one ?? []);
      asked.push(questionOfRoom(all, no));
    }
    expect(asked).toEqual([
      questionOf({ lead }),
      questionOf({ comeIn: [DAN] }),
      questionOf({ admins: [CEM] }),
      null,
    ]);
    // Somebody else who leads by now is another question, and the no to the one before is over.
    const next = { ...all, lead: { now: ANN, next: CEM } };
    const no = asked.flatMap((one) => (one === null ? [] : (stillAsked(one, next) ?? [])));
    expect(no).toHaveLength(2);
    expect(questionOfRoom(next, no)).toEqual(questionOf({ lead: next.lead }));
  });
});
