// What the application hands to what follows a chat over time. No session and no token is in it.

/** An answer that refuses a request: its code, and what was wrong with each field. */
export type Refusal<Code extends string = string> = {
  code: Code;
  fields: Readonly<Record<string, string | undefined>>;
  /** Null where the server does not say when to ask again. */
  retryAfterSeconds: number | null;
};

/** What an error of the application says of a refusal; null where no answer came. */
export type RefusalOf<Code extends string = string> = (error: unknown) => Refusal<Code> | null;

/** The mark of the session: whether it is still the same, and when it ends. */
export type SessionMark = {
  /** Holds on to the session as it is now; the answer says whether it is still that one. */
  hold: () => () => boolean;
  /** Calls the listener as the session ends. Answers how to stop. */
  onEnd: (listener: () => void) => () => void;
};
