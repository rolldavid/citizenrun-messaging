// What the engine is made with: reasons to wait, and what is read off a chat. Nothing here keeps or asks anything.
import { ProtectedError } from '../types.ts';
import type { ChatBinding, ChatBrief, ChatStatus, Uuid } from '../types.ts';
import { isShown } from './content.ts';
import { stepAfter } from './errors.ts';
import type { Move } from './kept.ts';
import type { ChatNews } from './post.ts';
import { isAsked, isInAgain, isPair, newChat } from './rows.ts';
import type { ChatRow, OutgoingRow, WaitReason, WrittenFor } from './rows.ts';
/** Ends the work on a chat for now, with the reason its texts wait for. */
export class Waits extends Error {
  readonly reason: WaitReason;
  readonly account: Uuid | null;
  /** Not to be tried before. */
  readonly afterSeconds: number | null;
  constructor(reason: WaitReason, account: Uuid | null = null, afterSeconds: number | null = null) {
    super(reason);
    this.reason = reason;
    this.account = account;
    this.afterSeconds = afterSeconds;
  }
}

/** A chat this device begins waits for nobody's yes here. */
export const begunHere = (chat: Uuid): ChatRow => ({
  ...newChat(chat, 'dm'),
  isNew: true,
  waitsForYes: false,
});
/** Within a move. This person writes to somebody who has not asked on this screen: that is a yes. */
export const wroteFirst = (move: Move, chat: Uuid): void => {
  const row = move.chat(chat);
  if (row?.waitsForYes === true && !isAsked(row)) move.changeChat(chat, { isAccepted: true });
};
/** Thrown within a move, so that nothing of the chat is taken over. */
export class OlderLists extends Error {
  readonly people: readonly Uuid[];
  constructor(people: readonly Uuid[]) {
    super('older_lists');
    this.people = people;
  }
}
/** What was asked for a change cannot be used: a package that is over, or none at all. */
export class Unusable extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}
/** What a row keeps of it. */
export function briefOf(status: ChatStatus): ChatBrief {
  const { chat, state, request, period, epoch, place, waitsFor, isChangeNeeded, renewAt } = status;
  return { chat, state, request, period, epoch, place, waitsFor, isChangeNeeded, renewAt };
}
export const asUnusable = (error: unknown): never => {
  if (!(error instanceof ProtectedError) || stepAfter(error.code) !== 'pass') throw error;
  throw new Unusable(error.code);
};
/** What only a chat that is there can bring. */
export const IN_THE_CHAT: readonly WaitReason[] = [
  'not_in',
  'no_protected_device',
  'lists_missing',
];
/** In its group. Whoever was taken out can be brought in again, also at a place that was passed since. */
const isInside = (row: ChatRow | undefined): boolean =>
  row?.status != null && row.trouble !== 'not_in';
/** In its group, and not put in once more since. */
export const isSettled = (row: ChatRow | undefined, news: ChatNews): boolean =>
  isInside(row) && row !== undefined && !isInAgain(row, news);
/** The newest version of its people's lists this device has read or heard of. */
export const knownLists = ({ lists, newestLists }: ChatRow): number => Math.max(lists, newestLists);
/** It was stopped for what a list says, and there is a newer one. */
export const hasNewLists = ({ trouble, lists, newestLists }: ChatRow): boolean =>
  trouble === 'stopped' && newestLists > lists;
export const placeOf = ({ status, outside }: ChatRow): number =>
  status?.place ?? outside?.place ?? 0;

/** Needs no question, however old it is: the person has answered it, or it is no text. */
export const mayGo = ({ isWanted, content }: OutgoingRow): boolean => isWanted || !isShown(content);

export const isStuck = (state: OutgoingRow['state']): boolean =>
  state === 'ask_again' || state === 'refused';
/**
 * Whether what stands in one chat may go into another. Asked wherever anything does, within the move that
 * does it: whose a chat was may have changed since it was chosen.
 */
export function hasSamePeople(move: Move, from: Uuid, to: Uuid): boolean {
  const one = move.chat(from);
  const two = move.chat(to);
  if (one === null || two === null || one.kind !== two.kind) return false;
  return one.kind === 'dm' ? isPair(one.people, two.people) : one.kind === 'own';
}
/** Somebody is in the group a text was not written for. */
export class NotForThem extends Error {}
/** By the group of the core alone, whatever a row or the server says. */
export const isGroupFor = (binding: ChatBinding, writtenFor: WrittenFor, self: Uuid): boolean => {
  if (binding.kind !== writtenFor.kind) return false;
  const others = binding.roster.map(({ account }) => account).filter((one) => one !== self);
  if (writtenFor.kind === 'group') return binding.chat === writtenFor.chat;
  if (writtenFor.kind === 'own') return others.length === 0;
  return others.length === 1 && others[0] === writtenFor.person;
};
