import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { UnixSeconds, Uuid } from '../../../protected/types.ts';
import type { Db, Tx } from '../../store/database.ts';
import { createGroup, groupRooms, transferGroup } from '../../store/groups.ts';
import { host } from '../../store/testing/world.ts';
import { noteAccountMoved, noteRoomMoved } from '../queues.ts';

// The rooms of private groups, as the application's routes change them: who is in it, who is invited and who
// leads. Each of these is one request of a person, and the chat of the room hears that it moved.

const rooms = groupRooms(host);

export class Rooms {
  readonly #db: Db;
  readonly #now: () => UnixSeconds;
  constructor(db: Db, now: () => UnixSeconds) {
    this.#db = db;
    this.#now = now;
  }
  #in<T>(work: (tx: Tx, now: Date) => Promise<T>): Promise<T> {
    return this.#db.transaction((tx) => work(tx, new Date(this.#now() * 1_000)));
  }
  #must(isDone: boolean, what: string): void {
    if (!isDone) throw new Error(`The room has refused: ${what}`);
  }
  async #refOf(room: Uuid, account: Uuid): Promise<{ ref: Uuid; epoch: number }> {
    const [row] = await this.#db.execute<{ ref: Uuid; epoch: number }>(
      sql`select ref, epoch from room_members where room_id = ${room}::uuid and user_id = ${account}::uuid`,
      'objects',
    );
    if (row === undefined) throw new Error('This person was never in the room.');
    return row;
  }

  /** A new room with its owner, who invites these people with it. */
  async make(owner: Uuid, invited: readonly Uuid[] = []): Promise<Uuid> {
    const room = randomUUID();
    await this.#in((tx, now) =>
      createGroup(tx, { roomId: room, ownerId: owner, name: 'Fixture group', now }),
    );
    if (invited.length > 0) await this.invite(room, owner, invited);
    return room;
  }
  async invite(room: Uuid, by: Uuid, people: readonly Uuid[]): Promise<void> {
    const invitees = people.map((userId) => ({ userId, silent: false, reaches: true }));
    const done = await this.#in((tx, now) =>
      rooms.inviteToGroup(tx, { roomId: room, inviterId: by, invitees, now }),
    );
    this.#must(done !== null && done !== 'full', 'invite');
  }
  async #invitationOf(room: Uuid, account: Uuid): Promise<Uuid> {
    const [row] = await this.#db.execute<{ id: Uuid }>(
      sql`select id from room_invitations where room_id = ${room}::uuid
          and invitee_id = ${account}::uuid and status = 'pending'`,
      'objects',
    );
    if (row === undefined) throw new Error('This person is not invited.');
    return row.id;
  }
  async accept(room: Uuid, account: Uuid): Promise<void> {
    const invitationId = await this.#invitationOf(room, account);
    const { outcome } = await this.#in(async (tx, now) => {
      const input = { invitationId, userId: account, joinsOpen: true, now };
      const done = await rooms.acceptInvitation(tx, input);
      await noteRoomMoved(tx, room, [account]);
      return done;
    });
    this.#must(outcome === 'joined', outcome);
  }
  async decline(room: Uuid, account: Uuid): Promise<void> {
    const invitationId = await this.#invitationOf(room, account);
    await this.#in((tx, now) =>
      rooms.declineInvitation(tx, { invitationId, userId: account, now }),
    );
  }
  async revoke(room: Uuid, by: Uuid, account: Uuid): Promise<void> {
    const invitationId = await this.#invitationOf(room, account);
    await this.#in((tx, now) => rooms.revokeInvitation(tx, { invitationId, actorId: by, now }));
  }
  async remove(room: Uuid, by: Uuid, account: Uuid): Promise<void> {
    const { ref } = await this.#refOf(room, account);
    const isDone = await this.#in(async (tx, now) => {
      const done = await rooms.removeGroupMember(tx, { roomId: room, actorId: by, ref, now });
      await noteRoomMoved(tx, room, [account]);
      return done;
    });
    this.#must(isDone, 'remove');
  }
  /** An account is suspended, closed for good, or stands again. */
  async stands(account: Uuid, status: 'active' | 'suspended' | 'deleted'): Promise<void> {
    await this.#in(async (tx) => {
      await tx.execute(sql`update users set status = ${status} where id = ${account}::uuid`);
      await noteAccountMoved(tx, account);
    });
  }
  async giveRole(room: Uuid, by: Uuid, account: Uuid, role: 'admin' | 'member'): Promise<void> {
    const { ref } = await this.#refOf(room, account);
    const isDone = await this.#in(async (tx, now) => {
      const done = await rooms.setGroupRole(tx, { roomId: room, actorId: by, ref, role, now });
      await noteRoomMoved(tx, room, [account]);
      return done;
    });
    this.#must(isDone, 'give a role');
  }
  async handOver(room: Uuid, by: Uuid, account: Uuid): Promise<void> {
    const { ref } = await this.#refOf(room, account);
    const isDone = await this.#in(async (tx, now) => {
      const done = await transferGroup(tx, { roomId: room, actorId: by, toRef: ref, now });
      await noteRoomMoved(tx, room, [by, account]);
      return done;
    });
    this.#must(isDone, 'hand over');
  }
  async leave(room: Uuid, account: Uuid): Promise<void> {
    const { epoch } = await this.#refOf(room, account);
    const { outcome } = await this.#in(async (tx, now) => {
      const done = await rooms.leaveGroup(tx, { roomId: room, userId: account, epoch, now });
      await noteRoomMoved(tx, room, [account]);
      return done;
    });
    this.#must(outcome === 'left', outcome);
  }
}
