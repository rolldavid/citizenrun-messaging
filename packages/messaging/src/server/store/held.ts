import { sql } from 'drizzle-orm';
import type { Tx } from './database.ts';
import type { Host } from './host.ts';
import { lockRoom, roomWrites } from './send.ts';

// A message that nobody but its author sees until somebody has looked at it: its status is `held`, and
// one or more open flags say why.

export function heldMessages(
  host: Pick<Host, 'emit' | 'flagMessage' | 'sendsOpen' | 'settleFlags'>,
) {
  const { changeRoomMessage } = roomWrites(host);

  /**
   * Takes a message its readers reported off the room until it was looked at. Locks the room first, as
   * everything that changes what it shows. False when it was not to be seen any more.
   */
  async function holdReportedRoomMessage(
    tx: Tx,
    input: { messageId: string; roomId: string; reason: string; now: Date },
  ): Promise<boolean> {
    const { messageId, roomId, reason, now } = input;
    await lockRoom(tx, roomId);
    const held = await changeRoomMessage(tx, {
      messageId,
      roomId,
      set: sql`status = 'held'`,
      when: sql`m.status = 'sent' and m.deleted_at is null`,
      now,
    });
    if (held) {
      await host.flagMessage(tx, { messageId, source: 'reports', label: reason, now });
    }
    return held;
  }

  return { holdReportedRoomMessage };
}
