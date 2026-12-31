import { sql } from 'drizzle-orm';
import { PROTECTED_BYTES_MAX } from '../../protected/types.ts';
import type { ChatKind, Hash } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { timestamptz as at } from '../store/params.ts';
import { after, bytesOfHex, bytesParam, hexOf } from './bytes.ts';
import type { ProtectedHost } from './host.ts';

// The tree of a group is public to the group and large. It is kept in pieces by the hash of their
// bytes, so that a change stores the few it alters. Whoever joins checks the whole against the welcome:
// a piece that is not what it should be keeps somebody out and lets nobody in.

/**
 * Pieces up to this stand in the table; larger ones go to the store of objects. The ten devices of two
 * people are one piece of some 62 KB, so a chat of two never needs that store.
 */
export const TREE_PIECE_INLINE_BYTES = 128 * 1024;
/**
 * The whole tree of a chat of two people, or of the own devices. It has ten devices at most, so a real
 * one is far smaller.
 */
export const TREE_OF_FEW_BYTES = 512 * 1024;
/** The most the tree of a chat may have. */
export const treeBytesMax = (kind: ChatKind): number =>
  kind === 'group' ? PROTECTED_BYTES_MAX.tree : TREE_OF_FEW_BYTES;
/** So long a piece stays that no invitation names, for the change that is about to name it. */
const KEPT_SECONDS = 24 * 3_600;

export type TreePiece = { hash: Hash; bytes: Uint8Array };

/** SQL: hashes as a list, in one order for all, so that two who hold them never wait for each other. */
const list = (hashes: readonly Hash[]) =>
  sql`${sql.param([...new Set(hashes)].sort().map((hash) => bytesOfHex(hash)))}::bytea[]`;

export function treePieces(host: Pick<ProtectedHost, 'checks'>) {
  /** Names each piece itself, whatever the client believes. Null when one is too large, or empty. */
  function namePieces(pieces: readonly Uint8Array[]): TreePiece[] | null {
    const fits = pieces.every(
      ({ length }) => length > 0 && length <= PROTECTED_BYTES_MAX.treePiece,
    );
    return fits ? pieces.map((bytes) => ({ hash: host.checks.hashOf(bytes), bytes })) : null;
  }
  return { namePieces };
}

/**
 * Stores pieces ahead of the change that names them. `objectKey` is given for each large one, whose
 * bytes are in the store of objects already. The answer names the objects that are not needed, since
 * the same piece was there.
 */
export async function storePieces(
  tx: Tx,
  input: { pieces: readonly (TreePiece & { objectKey: string | null })[]; now: Date },
): Promise<{ unused: string[] }> {
  const unused: string[] = [];
  const pieces = [...input.pieces].sort((one, two) => (one.hash < two.hash ? -1 : 1));
  for (const { hash, bytes, objectKey } of pieces) {
    if (objectKey === null && bytes.length > TREE_PIECE_INLINE_BYTES) {
      throw new RangeError('A large piece has no object.');
    }
    // index: chat_tree_pieces_pkey
    const [row] = await tx.execute<{ objectKey: string | null }>(
      sql`insert into chat_tree_pieces as p (hash, body, object_key, bytes, created_at)
          values (${bytesParam(bytesOfHex(hash))},
                  ${objectKey === null ? bytesParam(bytes) : null}, ${objectKey}, ${bytes.length},
                  ${at(input.now)})
          on conflict (hash) do update set created_at = greatest(p.created_at, excluded.created_at)
          returning object_key as "objectKey"`,
      'objects',
    );
    if (objectKey !== null && row?.objectKey !== objectKey) {
      unused.push(objectKey);
    }
  }
  return { unused };
}

/** How large a tree of these pieces is: one that is named twice counts twice, as it goes out twice. */
const sizeOf = (hashes: readonly Hash[], sizes: ReadonlyMap<Hash, number>): number =>
  hashes.reduce((sum, hash) => sum + (sizes.get(hash) ?? 0), 0);

/**
 * Holds the pieces a change names, so that none goes before the change is stored, and says which are
 * not there and how large the tree of the others is.
 */
export async function holdPieces(
  tx: Tx,
  hashes: readonly Hash[],
  now: Date,
): Promise<{ missing: Hash[]; bytes: number }> {
  // index: chat_tree_pieces_pkey
  const found = await tx.execute<{ hash: Uint8Array; bytes: number }>(
    sql`select hash, bytes from chat_tree_pieces where hash = any(${list(hashes)})
        order by hash for no key update`,
    'objects',
  );
  // The date moves, so that a sweep that waited for this row sees that it is wanted again.
  await tx.execute<never>(
    sql`update chat_tree_pieces set created_at = greatest(created_at, ${at(now)})
        where hash = any(${list(hashes)})`,
  );
  const sizes = new Map(found.map(({ hash, bytes }) => [hexOf(hash), bytes]));
  return { missing: hashes.filter((hash) => !sizes.has(hash)), bytes: sizeOf(hashes, sizes) };
}

export type StoredPiece = { hash: Hash; body: Uint8Array | null; objectKey: string | null };

/**
 * These pieces in this order. Null when one is gone, or when they are more than `most` bytes together,
 * which is known before the first of them is read.
 */
export async function readPieces(
  db: Db | Tx,
  hashes: readonly Hash[],
  most: number,
): Promise<StoredPiece[] | null> {
  // index: chat_tree_pieces_pkey
  const known = await db.execute<{ hash: Uint8Array; bytes: number }>(
    sql`select hash, bytes from chat_tree_pieces where hash = any(${list(hashes)})`,
    'objects',
  );
  if (sizeOf(hashes, new Map(known.map(({ hash, bytes }) => [hexOf(hash), bytes]))) > most) {
    return null;
  }
  // index: chat_tree_pieces_pkey
  const rows = await db.execute<Omit<StoredPiece, 'hash'> & { hash: Uint8Array }>(
    sql`select hash, body, object_key as "objectKey" from chat_tree_pieces
        where hash = any(${list(hashes)})`,
    'objects',
  );
  const byHash = new Map(rows.map((row) => [hexOf(row.hash), row]));
  const pieces: StoredPiece[] = [];
  for (const hash of hashes) {
    const row = byHash.get(hash);
    if (row === undefined) {
      return null;
    }
    pieces.push({ ...row, hash });
  }
  return pieces;
}

/** Takes away pieces that no invitation names, a day after they came, and says which objects are to go. */
export async function dropPieces(
  tx: Tx,
  input: { now: Date; limit: number },
): Promise<{ dropped: number; objectKeys: string[] }> {
  const before = at(after(input.now, -KEPT_SECONDS));
  // index: chat_tree_pieces_age, chat_invitations_tree
  const gone = await tx.execute<{ objectKey: string | null }>(
    sql`delete from chat_tree_pieces p
        where p.hash in (select old.hash from chat_tree_pieces old
                         where old.created_at < ${before}
                           and not exists (select 1 from chat_invitations i
                                           where i.tree @> array[old.hash])
                         order by old.created_at limit ${input.limit} for update skip locked)
          and p.created_at < ${before}
        returning p.object_key as "objectKey"`,
    'objects',
  );
  const objectKeys = gone.flatMap(({ objectKey }) => (objectKey === null ? [] : [objectKey]));
  return { dropped: gone.length, objectKeys };
}
