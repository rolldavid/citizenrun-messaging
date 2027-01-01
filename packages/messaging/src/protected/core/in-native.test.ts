import { describe, expect, it } from 'vitest';
import { ProtectedError } from '../types.ts';
import { phoneCore } from './in-native.ts';
import type { NativeCore } from './in-native.ts';

const ANN = '00000000-0000-4000-8000-000000000001';
const record = { key: 'device', value: new Uint8Array([1, 2]) };

function native(answers: Partial<NativeCore> = {}) {
  const asked: unknown[][] = [];
  const core: NativeCore = {
    open(account, _input, isKept, hasRecords) {
      asked.push(['open', account, isKept, hasRecords]);
      return Promise.resolve({ handle: 7, answer: 'phone' });
    },
    call(handle, name) {
      asked.push(['call', handle, name]);
      return Promise.resolve({ error: 'chat_not_open' });
    },
    close(handle) {
      asked.push(['close', handle]);
      return Promise.resolve({ answer: '' });
    },
    erase(handle) {
      asked.push(['erase', handle]);
      return Promise.resolve({ answer: '' });
    },
    storeDirectory: () => Promise.resolve({ answer: '/files/protected' }),
    askPasskey(options, isForChats) {
      asked.push(['askPasskey', options, isForChats]);
      return Promise.resolve({ error: 'passkey_cancelled' });
    },
    ...answers,
  };
  return { core, asked };
}

describe('a core in the module of a phone', () => {
  it('says whether a key has to be there, and calls the device it opened', async () => {
    const { core, asked } = native();
    const phone = phoneCore(core);
    const input = { account: ANN, deviceClass: 'ios', log: null } as const;
    const first = await phone.open({ ...input, keep: 'trusted', records: [record] });
    expect(first.device).toEqual({ account: ANN, device: 'phone', deviceClass: 'ios' });
    await expect(first.chats.status('chat', 1)).rejects.toEqual(
      new ProtectedError('chat_not_open'),
    );
    await first.close();
    await phone.open({ ...input, keep: 'session', records: [] });
    expect(asked).toEqual([
      ['open', ANN, true, true],
      ['call', 7, 'chats.status'],
      ['close', 7],
      ['open', ANN, false, false],
    ]);
    expect(await phone.storeDirectory()).toBe('/files/protected');
  });

  it('asks a passkey once for signing in and for the chats', async () => {
    const refusing = native();
    await expect(phoneCore(refusing.core).askPasskey('{}', true)).rejects.toEqual(
      new ProtectedError('passkey_cancelled'),
    );
    expect(refusing.asked).toEqual([['askPasskey', '{}', true]]);
    const before = native().core;
    delete before.askPasskey;
    await expect(phoneCore(before).askPasskey('{}', true)).rejects.toEqual(
      new ProtectedError('passkey_unsupported'),
    );
    const given = { answer: '{"id":"YQ"}', secret: { type: 'asked', id: ANN } };
    const { core } = native({
      askPasskey: () => Promise.resolve({ answer: JSON.stringify(given) }),
    });
    expect(await phoneCore(core).askPasskey('{}', true)).toEqual(given);
  });

  it('lets go of what a passkey gave, by its name', async () => {
    const asked: string[] = [];
    const { core } = native({
      forgetPasskey(id) {
        asked.push(id);
        return Promise.resolve(id === ANN ? { answer: '' } : { error: 'internal' });
      },
    });
    await phoneCore(core).forgetPasskey(ANN);
    await expect(phoneCore(core).forgetPasskey('')).rejects.toEqual(new ProtectedError('internal'));
    expect(asked).toEqual([ANN, '']);
    // A module that gives none has none to let go.
    await phoneCore(native().core).forgetPasskey(ANN);
  });

  it('makes a passkey, and says whether it can give a secret', async () => {
    const without = phoneCore(native().core);
    await expect(without.makePasskey('{}', false)).rejects.toEqual(
      new ProtectedError('passkey_unsupported'),
    );
    const { core: refusing } = native({
      makePasskey: () => Promise.resolve({ error: 'passkey_exists' }),
    });
    await expect(phoneCore(refusing).makePasskey('{}', false)).rejects.toEqual(
      new ProtectedError('passkey_exists'),
    );
    const given = { answer: '{"id":"YQ"}', secret: null, canGiveSecret: true };
    const { core } = native({
      makePasskey: () => Promise.resolve({ answer: JSON.stringify(given) }),
    });
    expect(await phoneCore(core).makePasskey('{}', false)).toEqual(given);
  });

  it('gives the codes of the module on', async () => {
    const { core } = native({ open: () => Promise.resolve({ error: 'keys_unavailable' }) });
    const opened = phoneCore(core).open({
      account: ANN,
      deviceClass: 'ios',
      keep: 'trusted',
      records: [],
      log: null,
    });
    await expect(opened).rejects.toEqual(new ProtectedError('keys_unavailable'));
  });

  it('does nothing more for a device whose keys are to go', async () => {
    let answerErase: (given: { answer?: string; error?: string }) => void = () => undefined;
    let answerCall: (given: { answer: string }) => void = () => undefined;
    const { core, asked } = native({
      call: () => new Promise((done) => (answerCall = done)),
      erase: () => new Promise((done) => (answerErase = done)),
    });
    const input = { account: ANN, deviceClass: 'ios', keep: 'trusted', log: null } as const;
    const device = await phoneCore(core).open({ ...input, records: [record] });
    const gone = new ProtectedError('keys_unavailable');
    // A window for a passkey was open when the person signed out.
    const open = device.begin(1);
    const first = device.erase();
    await expect(device.begin(2)).rejects.toEqual(gone);
    answerCall({ answer: '{"writes":[],"state":"active","list":null}' });
    await expect(open).rejects.toEqual(gone);
    // The system may erase them later, after its time was over.
    answerErase({ error: 'keys_unavailable' });
    await expect(first).rejects.toEqual(gone);
    await expect(device.begin(3)).rejects.toEqual(gone);
    // Both ways out stay open.
    const second = device.erase();
    answerErase({ answer: '' });
    await second;
    await device.close();
    expect(asked.map(([name]) => name)).toEqual(['open', 'close']);
  });
});
