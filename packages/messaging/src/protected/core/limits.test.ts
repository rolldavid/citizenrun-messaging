import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  PASSKEY_PRF_SALT,
  PROTECTED_BYTES_MAX as BYTES,
  PROTECTED_ERRORS,
  PROTECTED_FORMATS,
  PROTECTED_LIMITS as LIMITS,
} from '../types.ts';

// The core has its limits in Rust, the client and the server have theirs here. They must be the same.

const read = (path: string): string =>
  readFileSync(new URL(`../../../../protected-core/${path}`, import.meta.url), 'utf8');

/** `pub const NAME: type = 14 * DAY;` with the constants before it. */
function constants(source: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const [, name = '', sum = ''] of source.matchAll(/const ([A-Z_]+): \w+ = ([^;]+);/g)) {
    let value = 0;
    for (const part of sum.split('+')) {
      const factors = part.split('*').map((one) => {
        const word = one.trim().replaceAll('_', '');
        const number = /^\d+$/.test(word) ? Number(word) : found.get(one.trim());
        if (number === undefined) throw new Error(`${name}: ${one}`);
        return number;
      });
      value += factors.reduce((all, factor) => all * factor, 1);
    }
    found.set(name, value);
  }
  return found;
}

/** Constants that stand further down are read first. */
const source = read('core/src/limits.rs');
const units = 'const KB: usize = 1024;\nconst DAY: u64 = 86_400;\n';
const rust = constants(units + source);

const SAME: Record<string, number> = {
  CONTRACT_VERSION: LIMITS.contractVersion,
  DEVICES_PER_ACCOUNT: LIMITS.devicesPerAccount,
  LIST_ENTRIES: LIMITS.listEntries,
  LIST_RESERVE: LIMITS.listReserve,
  TURN_MAX: LIMITS.turnMax,
  COUNT_MAX: Number.MAX_SAFE_INTEGER,
  GROUP_PEOPLE: LIMITS.groupPeople,
  GROUP_DEVICES: LIMITS.groupDevices,
  ADD_PER_CHANGE: LIMITS.addPerChange,
  NUMBERS_AHEAD: LIMITS.numbersAhead,
  RENEW_ON_ENTERING: LIMITS.renewOnEntering,
  RENEWALS_PER_DAY: LIMITS.renewalsPerDay,
  RENEW_AFTER: LIMITS.renewAfterSeconds,
  NEW_DEVICE_NOTICE: LIMITS.newDeviceNoticeSeconds,
  LINK_SECONDS: LIMITS.linkSeconds,
  LINK_ANSWER_SECONDS: LIMITS.linkAnswerSeconds,
  PACKAGE_LASTS: LIMITS.packageLastsSeconds,
  PACKAGES_AT_ONCE: LIMITS.packagesPerCall,
  OWN_ENTRY_IN_LOG: LIMITS.ownEntryInLogSeconds,
  LOG_STATE_FRESH: LIMITS.logStateFreshSeconds,
  LOG_HISTORY: LIMITS.logHistoryEntries,
  LOG_MISSES: LIMITS.logMisses,
  LOG_MISS_APART: LIMITS.logMissApartSeconds,
  LOG_DOUBT_KEPT: LIMITS.logDoubtKeptSeconds,
  FILES_PER_TEXT: LIMITS.filesPerText,
  KEYS_PER_TEXT: 2 * LIMITS.filesPerText,
  TEXT_SIGNS: LIMITS.textCharacters,
  TITLE_SIGNS: LIMITS.sharedTitleCharacters,
  SLUG: LIMITS.sharedSlugCharacters,
  DEVICE_NAME: LIMITS.deviceNameCharacters,
  FILE_PIECE: LIMITS.filePieceBytes,
  FILE_BYTES: LIMITS.fileBytes,
  ARCHIVE_LINES: LIMITS.archivePieceBytes,
  ARCHIVE_FRONT: LIMITS.archiveFrontBytes,
  COPY_VERSIONS: LIMITS.copyVersions,
  COPY_COUNT_MAX: LIMITS.turnMax,
  RECOVERY_KEYS: LIMITS.recoveryKeysPerAccount,
  PASSKEY_HELD: LIMITS.passkeyHeldSeconds,
  LIST_HEAD: BYTES.listHead,
  LIST_ENTRY: BYTES.listEntry,
  PACKAGE: BYTES.package,
  TEXT: BYTES.text,
  CHANGE: BYTES.change,
  WELCOME: BYTES.welcome,
  WELCOME_SECRETS: BYTES.welcomeSecrets,
  ROSTER: BYTES.roster,
  TREE_PIECE: BYTES.treePiece,
  TREE: BYTES.tree,
  LINK_CODE: BYTES.linkCode,
  LINK_OFFER: BYTES.linkOffer,
  LINK_ANSWER: BYTES.linkAnswer,
  COMPARE_CODE: BYTES.compareCode,
  LOG_PROOF: BYTES.logProof,
  RECOVERY_KEY: BYTES.recoveryKey,
  COPY_KEY: BYTES.copyKey,
  STORE_KEY: BYTES.storeKey,
  BODY: BYTES.body,
};
/** Nobody outside the core goes by these. A new one is put here or above, never left out. */
const OF_THE_CORE = [
  'KB',
  'DAY',
  'ARCHIVE_PIECE',
  'ARCHIVE_STALE',
  'COPY_PUBLIC',
  'ENTERED_KEPT',
  'LIST_AHEAD',
  'LIST_AHEAD_HERE',
  'FILES_AT_ONCE',
  'FORMER_LISTS',
  'IDENTITIES',
  'LOG_STATES',
  'NAMED_STATES',
  'OUTBOX',
  'PACKAGE_BEGINS_BEFORE',
  'PADDING',
  'RELEASED',
];

describe('the limits of the core', () => {
  it('are those of the interface, and none is left out', () => {
    const shared = Object.fromEntries([...rust].filter(([name]) => !OF_THE_CORE.includes(name)));
    expect(shared).toEqual(SAME);
    expect(OF_THE_CORE.filter((name) => !rust.has(name))).toEqual([]);
  });

  it('go with the same errors, formats and fixed input of the passkey', () => {
    const wire = read('core/src/wire.rs');
    const codes = [...read('core/src/error.rs').matchAll(/\w+ = "(\w+)"/g)].map(([, code]) => code);
    expect(codes.length).toBeGreaterThan(20);
    expect(codes.filter((code) => !PROTECTED_ERRORS.some((known) => known === code))).toEqual([]);
    const formats = /enum Format \{([^}]+)\}/.exec(wire)?.[1] ?? '';
    const numbers = [...formats.matchAll(/(\w+) = (\d+)/g)].map(([, name = '', number]) => [
      name.charAt(0).toLowerCase() + name.slice(1),
      Number(number),
    ]);
    const known: Record<string, number> = Object.fromEntries(
      Object.entries(PROTECTED_FORMATS).map(([name, { number }]) => [name, number]),
    );
    expect(numbers.length).toBeGreaterThan(10);
    for (const [name, number] of numbers)
      expect([name, known[String(name)]]).toEqual([name, number]);

    expect(read('core/src/text.rs')).toContain(
      `const NEWEST: u16 = ${String(PROTECTED_FORMATS.text.version)};`,
    );

    expect(read('expo/ios/PasskeyRequest.swift')).toContain(`"${PASSKEY_PRF_SALT}"`);
    const salt = Buffer.from(PASSKEY_PRF_SALT).toString('base64url');
    expect(
      read('expo/android/src/main/java/expo/modules/protectedcore/PasskeyRequest.kt'),
    ).toContain(`"${salt}"`);
  });
});
