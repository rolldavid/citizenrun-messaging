import { z } from 'zod';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../protected/types.ts';
import { InstantSchema } from './instant.ts';

// What the routes of protected chats take and answer, as `ProtectedRoutes` names it. An entry of its own,
// so that a page without a protected chat does not load it. Every length has a limit here, so that nothing
// larger is decoded.

const HASH_HEX = 96;

/** Bytes as base64url without padding, no more than `most` of them. */
export function bytesText(most: number): z.ZodString {
  return z
    .string()
    .regex(/^[A-Za-z0-9_-]*$/)
    .max(Math.ceil((most * 4) / 3));
}
const some = (most: number) => bytesText(most).min(1);
/** What the server answers was measured when it was taken. */
const answered = z.string();

const id = z.uuid();
const hash = z
  .string()
  .regex(/^[0-9a-f]+$/)
  .length(HASH_HEX);
const count = z.number().int().min(0);
const place = z.number().int().min(1);
const MOST = PROTECTED_LIMITS.turnMax;
const period = z.number().int().min(1).max(MOST);
/** Of a group, as a request names it: it goes up by one, so that a table and an answer can hold the next. */
const epoch = count.max(MOST);
const seconds = z.number().int().min(0).max(8_640_000_000_000);

const deviceRef = { account: id, device: id };
const DeviceRefSchema = z.strictObject(deviceRef);
const DeviceClassSchema = z.enum(['ios', 'android', 'web', 'recovery']);
const ChatKindSchema = z.enum(['dm', 'group', 'own']);

const named = <T extends z.ZodType>(name: string, schema: T): T => schema.meta({ id: name });

// Parts of requests

const InvitationBodySchema = named(
  'ProtectedInvitationBody',
  z.strictObject({
    welcome: some(PROTECTED_BYTES_MAX.welcome),
    devices: z
      .array(z.strictObject({ ...deviceRef, secrets: some(PROTECTED_BYTES_MAX.welcomeSecrets) }))
      .min(1)
      .max(PROTECTED_LIMITS.groupDevices),
    tree: z.array(hash).min(1).max(1_024),
    pieces: z.array(some(PROTECTED_BYTES_MAX.treePiece)).max(1_024),
    roster: some(PROTECTED_BYTES_MAX.roster),
  }),
);

export const ProtectedChangeBodySchema = named(
  'ProtectedChangeBody',
  z.strictObject({
    period,
    epoch,
    change: some(PROTECTED_BYTES_MAX.change),
    invitation: InvitationBodySchema.nullable(),
    removed: z.array(DeviceRefSchema).max(PROTECTED_LIMITS.groupDevices),
    sendNumber: count,
    lists: count,
    isRenewal: z.boolean(),
    roster: some(PROTECTED_BYTES_MAX.roster).nullable().optional(),
  }),
);

export const ProtectedTextBodySchema = named(
  'ProtectedTextBody',
  z.strictObject({
    message: id,
    period,
    epoch,
    envelope: some(PROTECTED_BYTES_MAX.text),
    sendNumber: count,
    lists: count,
    removeHash: hash,
    // Each file may have a small picture of its own.
    files: z.array(id).max(2 * PROTECTED_LIMITS.filesPerText),
  }),
);

export const ProtectedStartBodySchema = named(
  'ProtectedStartBody',
  z.strictObject({
    period,
    epoch,
    previousPlace: count.nullable(),
    invitation: InvitationBodySchema.nullable(),
    roster: some(PROTECTED_BYTES_MAX.roster).nullable().optional(),
    text: ProtectedTextBodySchema.nullable(),
  }),
);

// Devices

const LogProofSchema = named(
  'ProtectedLogProof',
  z.object({
    type: z.enum(['lookup', 'history']),
    state: z.object({ epoch: count, root: z.string() }),
    time: seconds,
    signer: hash,
    signature: answered,
    bytes: answered,
  }),
);

const deviceList = {
  account: id,
  identity: hash,
  entries: z.array(answered),
  proof: LogProofSchema.nullable(),
  handleProof: LogProofSchema.nullable(),
  provenHandle: z.string().optional(),
};
export const ProtectedDeviceListSchema = named('ProtectedDeviceList', z.object(deviceList));

export const ProtectedDevicesSchema = named(
  'ProtectedDevices',
  z.object({
    ...deviceList,
    devices: z.array(
      z.object({
        device: id,
        deviceClass: DeviceClassSchema,
        lastSeenOn: z.iso.date().nullable(),
        isThis: z.boolean(),
      }),
    ),
    packagesLeft: count,
    hasRecoveryKey: z.boolean().optional(),
  }),
);

export const ProtectedProofValueSchema = named(
  'ProtectedProofValue',
  z.object({ value: answered, session: id, expiresAt: InstantSchema }),
);

export const ProtectedProofBodySchema = named(
  'ProtectedProofBody',
  z.strictObject({
    device: id,
    value: some(32),
    signature: some(PROTECTED_BYTES_MAX.deviceProof),
  }),
);

// The sealed copy. How many keys and pieces go together, and how large they may be there, `COPY_...` of the
// server says.

const COPY_KEYS = 2 * PROTECTED_LIMITS.devicesPerAccount;
const CREDENTIAL_BYTES = 1_023;
const copyTurn = {
  version: place,
  from: count,
  keys: z
    .array(z.strictObject({ to: id, sealed: some(PROTECTED_BYTES_MAX.copyKey) }))
    .min(1)
    .max(COPY_KEYS),
};
const copyBody = z.strictObject(copyTurn).optional();
const passkeyBody = z
  .strictObject({
    credential: some(CREDENTIAL_BYTES),
    sealed: some(PROTECTED_BYTES_MAX.recoveryKey),
  })
  .optional();
const revision = place;
const copyData = some(PROTECTED_BYTES_MAX.copyPiece);
const copyFront = z.strictObject({ revision, key: place, data: copyData });
const copyPiece = { number: count, revision, key: place };

export const ProtectedCopyBodySchema = named('ProtectedCopyBody', z.strictObject(copyTurn));
export const ProtectedCopyPiecesBodySchema = named(
  'ProtectedCopyPiecesBody',
  z.strictObject({
    /** Among them the front, which names the others. It may come alone. */
    pieces: z
      .array(z.strictObject({ ...copyPiece, data: copyData }))
      .min(1)
      .max(4)
      .refine((pieces) => pieces.some(({ number }) => number === 0)),
  }),
);
export const ProtectedCopyUploadBodySchema = named(
  'ProtectedCopyUploadBody',
  z.strictObject({
    revision,
    key: place,
    bytes: z
      .number()
      .int()
      .min(1)
      .max(PROTECTED_LIMITS.archivePieceBytes + 64 * 1_024),
  }),
);
export const ProtectedCopyArrivedBodySchema = named(
  'ProtectedCopyArrivedBody',
  z.strictObject({ revision, front: copyFront }),
);
export const ProtectedCopyRemovedBodySchema = named(
  'ProtectedCopyRemovedBody',
  z.strictObject({ numbers: z.array(place).min(1).max(1_000), front: copyFront }),
);
const CopyPieceSchema = named(
  'ProtectedCopyPiece',
  z.object({ ...copyPiece, bytes: place, data: answered.nullable(), url: z.url().nullable() }),
);
const copyState = {
  version: place,
  highest: count,
  isDue: z.boolean(),
  revisions: z.object({ front: place.nullable(), highest: place.nullable() }),
};
/** Beside `copy_moved` and `copy_missing`. */
export const ProtectedCopyStateSchema = named('ProtectedCopyState', z.object(copyState));
const CopyKeySchema = named(
  'ProtectedCopyKey',
  z.object({ version: place, to: id, sealed: answered, until: InstantSchema.nullable() }),
);
export const ProtectedCopyKeysSchema = named(
  'ProtectedCopyKeys',
  z.object({ keys: z.array(CopyKeySchema), more: z.boolean() }),
);
export const ProtectedCopyFrontsSchema = named(
  'ProtectedCopyFronts',
  z.object({ fronts: z.array(CopyPieceSchema), more: z.boolean() }),
);
export const ProtectedCopiesSchema = named(
  'ProtectedCopies',
  z.object({
    signingKeys: z.array(z.object({ id, sealed: answered, until: InstantSchema.nullable() })),
    copies: z.array(
      z.object({
        ...copyState,
        copy: id,
        keys: z.array(CopyKeySchema),
        moreKeys: z.boolean(),
        fronts: z.array(CopyPieceSchema),
        moreFronts: z.boolean(),
        updatedAt: InstantSchema,
        asideUntil: InstantSchema.nullable(),
        entries: z.array(answered).nullable(),
      }),
    ),
  }),
);
export const ProtectedCopyPiecesSchema = named(
  'ProtectedCopyPieces',
  z.object({ pieces: z.array(CopyPieceSchema), more: z.boolean() }),
);

export const ProtectedEntryBodySchema = named(
  'ProtectedEntryBody',
  z.strictObject({
    entry: some(PROTECTED_BYTES_MAX.listEntry),
    expected: count,
    device: z.strictObject({ signatureKey: some(PROTECTED_BYTES_MAX.listEntry) }).nullable(),
    copy: copyBody,
    passkey: passkeyBody,
  }),
);
export const ProtectedEntryTakenSchema = named('ProtectedEntryTaken', z.object({ number: place }));

export const ProtectedStorePartBodySchema = named(
  'ProtectedStorePartBody',
  z.strictObject({
    store: id,
    version: z.number().int().min(1).max(32_767).nullable(),
    isFirst: z.boolean(),
  }),
);
export const ProtectedStorePartSchema = named(
  'ProtectedStorePart',
  z.discriminatedUnion('state', [
    z.object({ state: z.literal('open'), version: place, part: answered }),
    z.object({ state: z.literal('aside'), canBeLetIn: z.boolean().optional() }),
    z.object({ state: z.literal('over'), canBeLetIn: z.boolean().optional() }),
    z.object({ state: z.literal('none') }),
  ]),
);
export const ProtectedStoresAsideSchema = named(
  'ProtectedStoresAside',
  z.object({
    stores: z.array(
      z.object({
        store: id,
        asideAt: InstantSchema,
        askedAt: InstantSchema,
        session: id,
        isMine: z.boolean(),
        signedInAt: InstantSchema,
        browser: z.object({ name: z.string(), system: z.string() }).nullable(),
      }),
    ),
  }),
);
export const ProtectedStoreOpenBodySchema = named(
  'ProtectedStoreOpenBody',
  z.strictObject({ session: id }),
);
export const ProtectedStoreEndBodySchema = named(
  'ProtectedStoreEndBody',
  z.strictObject({ session: id }),
);

export const ProtectedPackagesBodySchema = named(
  'ProtectedPackagesBody',
  z.strictObject({
    packages: z
      .array(
        z.strictObject({
          package: some(PROTECTED_BYTES_MAX.package),
          lastResort: z.boolean(),
          expiresAt: seconds,
        }),
      )
      .min(1)
      // The last resort one is beside the others.
      .max(PROTECTED_LIMITS.packagesPerDevice + 1),
  }),
);
export const ProtectedPackagesLeftSchema = named(
  'ProtectedPackagesLeft',
  z.object({ left: count }),
);

export const ProtectedPairingBodySchema = named(
  'ProtectedPairingBody',
  z.strictObject({ request: id, offer: some(PROTECTED_BYTES_MAX.linkOffer) }),
);
export const ProtectedPairingOpenSchema = named(
  'ProtectedPairingOpen',
  z.object({ expiresAt: InstantSchema }),
);
export const ProtectedPairingSchema = named(
  'ProtectedPairing',
  z.object({
    offer: answered,
    entries: z.array(answered),
    answer: answered.nullable(),
    place: place.nullable(),
  }),
);
export const ProtectedPairingAnswerBodySchema = named(
  'ProtectedPairingAnswerBody',
  z.strictObject({
    entry: some(PROTECTED_BYTES_MAX.listEntry),
    expected: count,
    answer: some(PROTECTED_BYTES_MAX.linkAnswer),
    ownChange: ProtectedChangeBodySchema,
    copy: copyBody,
  }),
);
export const ProtectedResetBodySchema = named(
  'ProtectedResetBody',
  z.strictObject({ entry: some(PROTECTED_BYTES_MAX.listEntry), copy: copyBody }),
);

export const ProtectedIdentitiesBodySchema = named(
  'ProtectedIdentitiesBody',
  z.strictObject({
    people: z
      .array(z.strictObject({ account: id, known: count, identity: hash.nullable() }))
      .min(1)
      .max(PROTECTED_LIMITS.peoplePerRequest),
    handles: z.boolean(),
    proofs: z.boolean().optional(),
  }),
);
export const ProtectedIdentitiesSchema = named(
  'ProtectedIdentities',
  z.object({ lists: z.array(ProtectedDeviceListSchema) }),
);

export const ProtectedClaimBodySchema = named(
  'ProtectedClaimBody',
  z.strictObject({
    chat: id.nullable(),
    devices: z.array(DeviceRefSchema).min(1).max(PROTECTED_LIMITS.packagesPerCall),
    request: id.optional(),
  }),
);
export const ProtectedClaimedSchema = named(
  'ProtectedClaimed',
  z.object({ packages: z.array(z.object({ ...deviceRef, package: answered })) }),
);

export const ProtectedTreesBodySchema = named(
  'ProtectedTreesBody',
  z.strictObject({ pieces: z.array(some(PROTECTED_BYTES_MAX.treePiece)).min(1).max(256) }),
);

// Chats

/** What a new chat is about: exactly one of the three. */
export const ProtectedChatBodySchema = named(
  'ProtectedChatBody',
  z
    .strictObject({
      chat: id,
      kind: ChatKindSchema,
      person: id.nullable(),
      room: id.nullable(),
      start: ProtectedStartBodySchema,
    })
    .refine(
      ({ kind, person, room }) =>
        (kind === 'dm') === (person !== null) && (kind === 'group') === (room !== null),
    ),
);

export const ProtectedQueueSchema = named(
  'ProtectedQueue',
  z.object({
    chat: id,
    kind: ChatKindSchema,
    conversationId: id.nullable(),
    roomId: id.nullable(),
    period,
    /** The lowest number the next period may have, after a restore. Null or missing: the one after. */
    nextPeriod: period.nullable().optional(),
    epoch: count,
    head: count,
    ended: count,
    fetched: count,
    invitedAt: place.nullable(),
    isRequest: z.boolean(),
    person: id.nullable(),
    read: id.nullable(),
    otherRead: id.nullable(),
    cleared: count,
    isCleared: z.boolean(),
    lists: count,
    rejoins: z.array(z.object({ ...deviceRef, package: answered })),
  }),
);
export const ProtectedQueuePageSchema = named(
  'ProtectedQueuePage',
  z.object({
    queues: z.array(ProtectedQueueSchema),
    nextCursor: z.string().nullable(),
    /** Requests wait beside the twenty that are named. They follow when one of those is answered. */
    moreRequests: z.boolean().optional(),
  }),
);
export const ProtectedQueuesQuerySchema = named(
  'ProtectedQueuesQuery',
  z.object({ cursor: z.string().max(200).optional() }),
);
/** Any text: an id that is none answers like a chat nobody may see. */
export const ProtectedIdParamsSchema = named('ProtectedIdParams', z.object({ id: z.string() }));

export const ProtectedPeopleQuerySchema = named(
  'ProtectedPeopleQuery',
  z.object({
    known: z.coerce.number().int().min(0).optional(),
    /** Of a group, with `known`: only the people of whom something moved since. */
    only: z.literal('moved').optional(),
  }),
);
/** Null while `known` is still the number. */
export const ProtectedPeopleSchema = named(
  'ProtectedPeople',
  z
    .object({
      lists: count,
      people: z.array(
        z.object({
          account: id,
          role: z.enum(['owner', 'admin', 'member', 'invited']),
          identity: hash.nullable(),
          listNumber: count.nullable(),
          devices: z.array(id),
          absent: z.array(id),
          isClosed: z.boolean(),
          isSuspended: z.boolean().optional(),
          since: count.nullable().optional(),
        }),
      ),
      /** There when only those who moved are named: who has left since. */
      gone: z.array(id).optional(),
      /** With `gone`: how many are in the group then, without the invited. */
      count: count.optional(),
    })
    .nullable(),
);

export const ProtectedFetchBodySchema = named(
  'ProtectedFetchBody',
  z.strictObject({
    queues: z
      .array(z.strictObject({ chat: id, after: count }))
      .min(1)
      .max(PROTECTED_LIMITS.queuesPerRequest),
  }),
);
export const ProtectedEnvelopesSchema = named(
  'ProtectedEnvelopes',
  z.object({
    queues: z.array(
      z.object({
        chat: id,
        envelopes: z.array(
          z.object({
            place,
            period,
            epoch: count,
            kind: z.enum(['text', 'change', 'start']),
            message: id.nullable(),
            bytes: answered.nullable(),
            sender: z.object({ account: id, device: id }).nullable().optional(),
            createdAt: InstantSchema,
          }),
        ),
        head: count,
        ended: count,
        lostChange: z.boolean(),
      }),
    ),
    more: z.boolean(),
  }),
);
export const ProtectedFetchedBodySchema = named(
  'ProtectedFetchedBody',
  z.strictObject({
    queues: z
      .array(z.strictObject({ chat: id, place: count }))
      .min(1)
      .max(PROTECTED_LIMITS.queuesPerRequest),
  }),
);

export const ProtectedTextTakenSchema = named(
  'ProtectedTextTaken',
  z.object({ place, createdAt: InstantSchema }),
);
export const ProtectedPlaceSchema = named('ProtectedPlace', z.object({ place }));
export const ProtectedRemovalBodySchema = named(
  'ProtectedRemovalBody',
  z.strictObject({ message: id, token: some(64) }),
);

export const ProtectedInvitationQuerySchema = named(
  'ProtectedInvitationQuery',
  z.object({ place: z.coerce.number().int().min(1) }),
);
export const ProtectedInvitationSchema = named(
  'ProtectedInvitation',
  z.object({
    place,
    welcome: answered,
    secrets: answered,
    roster: answered,
    tree: z.array(z.object({ hash, bytes: answered.nullable(), url: z.string().nullable() })),
  }),
);
export const ProtectedPlaceBodySchema = named('ProtectedPlaceBody', z.strictObject({ place }));
export const ProtectedReadBodySchema = named('ProtectedReadBody', z.strictObject({ message: id }));
export const ProtectedRejoinBodySchema = named(
  'ProtectedRejoinBody',
  z.strictObject({ package: some(PROTECTED_BYTES_MAX.package) }),
);
export const ProtectedMessageStateSchema = named(
  'ProtectedMessageState',
  z.object({ stored: z.boolean(), place: place.nullable() }),
);

/** Tells an open app that something changed. */
/** Who is reported, and an id by chance: the same report sent again is the same one. */
export const ProtectedReportBodySchema = named(
  'ProtectedReportBody',
  z.strictObject({ id, person: id }),
);
export const ProtectedReportTakenSchema = named(
  'ProtectedReportTaken',
  z.object({ received: z.literal(true) }),
);

export const ProtectedFrameSchema = named(
  'ProtectedFrame',
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('chat_queue'), chat: id, head: count }),
    z.object({ type: z.literal('chat_devices') }),
    z.object({ type: z.literal('chat_out'), chat: id }),
    z.object({
      type: z.literal('chat_read'),
      chat: id,
      message: id,
      isOwn: z.boolean(),
    }),
    z.object({ type: z.literal('chat_cleared'), chat: id, place: count }),
  ]),
);
