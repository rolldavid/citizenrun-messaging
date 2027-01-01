import type { OpenCore, PhoneCore } from '../types.ts';
import { ProtectedError } from '../types.ts';
import { failure, openBy } from './by-call.ts';
import type { CoreDoor } from './by-call.ts';

type Given = { answer?: string; error?: string; handle?: number };
/** The module of the phones, as `requireNativeModule('ProtectedCore')` gives it. */
export type NativeCore = {
  open: (account: string, input: string, isKept: boolean, hasRecords: boolean) => Promise<Given>;
  call: (handle: number, name: string, input: string) => Promise<Given>;
  close: (handle: number) => Promise<Given>;
  erase: (handle: number) => Promise<Given>;
  storeDirectory: () => Promise<Given>;
  /** With the folders `sealed` and `opened`. A module of before has none. */
  filesDirectory?: () => Promise<Given>;
  /** `answer` holds what `PhoneCore` gives for these two, as JSON. A module of before has none of the three. */
  askPasskey?: (options: string, isForChats: boolean) => Promise<Given>;
  makePasskey?: (options: string, isForChats: boolean) => Promise<Given>;
  forgetPasskey?: (id: string) => Promise<Given>;
};

const answerOf = ({ answer, error }: Given): string => {
  if (answer === undefined) throw new Error(error ?? 'internal');
  return answer;
};

function doorOf(native: NativeCore): CoreDoor {
  let handle = 0;
  // From the moment somebody asked for it. The system may erase the keys long after the module gave up
  // waiting, and what was sealed in between could never be opened.
  let isErasing = false;
  const directory = native.filesDirectory;
  const mustHaveKeys = () => {
    if (isErasing) throw new Error('keys_unavailable');
  };
  return {
    async open(input, keep) {
      const { account, records } = JSON.parse(input) as { account: string; records: unknown[] };
      const given = await native.open(account, input, keep === 'trusted', records.length > 0);
      const device = answerOf(given);
      handle = given.handle ?? 0;
      return device;
    },
    async call(name, input) {
      mustHaveKeys();
      const given = await native.call(handle, name, input);
      mustHaveKeys();
      return answerOf(given);
    },
    async close() {
      answerOf(await native.close(handle));
    },
    async erase() {
      isErasing = true;
      answerOf(await native.erase(handle));
    },
    ...(directory && { filesDirectory: async () => answerOf(await directory()) }),
  };
}

async function window<T>(given: Promise<Given> | undefined): Promise<T> {
  if (given === undefined) throw new ProtectedError('passkey_unsupported');
  const { answer, error } = await given;
  if (answer === undefined) throw failure(new Error(error ?? 'internal'));
  return JSON.parse(answer) as T;
}

/** The core of a phone. Its keys stay in the module; what comes through here are sealed records. */
export function phoneCore(native: NativeCore): PhoneCore {
  const open: OpenCore = openBy(() => doorOf(native));
  return {
    open,
    async storeDirectory() {
      const { answer } = await native.storeDirectory();
      if (answer === undefined) throw new ProtectedError('internal');
      return answer;
    },
    askPasskey: (options, isForChats) => window(native.askPasskey?.(options, isForChats)),
    makePasskey: (options, isForChats) => window(native.makePasskey?.(options, isForChats)),
    async forgetPasskey(id) {
      const { answer, error } = (await native.forgetPasskey?.(id)) ?? { answer: '' };
      if (answer === undefined) throw failure(new Error(error ?? 'internal'));
    },
  };
}
