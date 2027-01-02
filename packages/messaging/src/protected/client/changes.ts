// What a chat has to change in its group, and the change as it is made. How it is posted is the engine's.
import { PROTECTED_LIMITS } from '../types.ts';
import type { ChatStatus, DeviceRef, ProtectedCore, UnixSeconds, Uuid } from '../types.ts';
import type { DeviceKeys } from './device-keys.ts';
import { Unusable, asUnusable } from './engine-parts.ts';
import type { GroupNeed, Groups } from './groups.ts';
import type { Kept, Move } from './kept.ts';
import type { ChatRow } from './rows.ts';

/** What the engine does for them. */
type With = {
  /** Ends the work when the chat has to wait after a refusal. */
  mustPause: (chat: Uuid) => void;
  /** The core could not use the keys it was given: the next try asks for others. Anything else goes on. */
  unlessUnusable: (chat: Uuid, error: unknown) => Promise<void>;
};

export class Changes {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #keys: DeviceKeys;
  readonly #groups: Groups;
  readonly #now: () => UnixSeconds;
  readonly #with: With;
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    keys: DeviceKeys;
    groups: Groups;
    now: () => UnixSeconds;
    with: With;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#keys = input.keys;
    this.#groups = input.groups;
    this.#now = input.now;
    this.#with = input.with;
  }

  /** How a chat stands, and what this device has to change in it. Within a move, with the chat open. */
  async needs(
    move: Move,
    { chat, kind }: Pick<ChatRow, 'chat' | 'kind'>,
  ): Promise<{ status: ChatStatus; need: GroupNeed | null }> {
    if (kind === 'group') return this.#groups.needs(move, chat);
    const status = await this.#core.chats.status(chat, this.#now());
    const { needed } = status;
    return { status, need: needed === null ? null : { ...needed, invites: [], rolesGiven: [] } };
  }
  /** Brings the group to the lists of its people, or gives it new keys. */
  async make({ chat, period, epoch, place }: ChatStatus, need: GroupNeed | null): Promise<'went'> {
    const adding = need?.add.slice(0, PROTECTED_LIMITS.addPerChange) ?? [];
    const remove = need?.remove ?? [];
    if (adding.length + remove.length + (need?.roster.length ?? 0) > 0) this.#with.mustPause(chat);
    // A device that asks to be taken in again has left the keys for it with the chat.
    const asking = this.#groups
      .askingIn(chat, place)
      .filter(({ device }) => remove.some((one) => one.device === device));
    const isAsking = ({ device }: DeviceRef): boolean =>
      asking.some((one) => one.device === device);
    const others = adding.filter((one) => !isAsking(one));
    const again = asking.filter(({ device }) => adding.some((one) => one.device === device));
    const add = [...(await this.#keys.of(chat, chat, others)), ...again];
    const missing = adding.filter(({ device }) => !add.some((one) => one.device === device));
    // Nobody is said to be in a group without a device that comes with it.
    const inside = new Set(add.map(({ account }) => account));
    const late = new Set(missing.map(({ account }) => account).filter((one) => !inside.has(one)));
    const roster =
      need?.roster.filter(({ account, role }) => role !== 'member' || !late.has(account)) ?? [];
    const { invites = [], rolesGiven = [] } = need ?? {};
    await this.#kept
      .move(async (move) => {
        const row = move.chat(chat);
        if (row?.status == null || row.pending !== null) return;
        await this.#kept.open(chat);
        const now = this.#now();
        const { status: is, need: asks } = await this.needs(move, row);
        // The packages stay with the chat, and the next step looks at what it needs now.
        const isAnother = JSON.stringify(asks) !== JSON.stringify(need);
        if (is.period !== period || is.epoch !== epoch || isAnother) return;
        if (missing.length > 0) {
          // Texts go on without them. They are taken in once they have left a package.
          const { status } = move.took(
            await this.#core.chats.absent(chat, [...is.absent, ...missing], now),
          );
          move.stands(chat, status);
          if (add.length + remove.length + roster.length === 0) return;
        }
        const word = { invites, rolesGiven };
        const { prepared } = move.took(
          await this.#core.chats
            .change({ chat, add, remove, roster, ...word, now })
            .catch(asUnusable),
        );
        const { lists = 0, status } = move.chat(chat) ?? {};
        const behind = status?.place ?? 0;
        move.changeChat(chat, { pending: { way: 'change', prepared, lists, behind } });
      })
      .catch((error: unknown) => {
        if (error instanceof Unusable) this.#groups.cannotUse(chat, again);
        return this.#with.unlessUnusable(chat, error);
      });
    return 'went';
  }
}
