export type LogErrorCode =
  /** The module, or a row of the database, is not as it was written. */
  | 'damaged'
  /** The configured secret is not the one this log was begun with. */
  | 'wrong_key'
  /** The log is not there: `beginLog` was never called on this database. */
  | 'no_log'
  /** The log stands still until a person has looked at it. It gives out nothing. */
  | 'stopped'
  /** Not a name, a value, an epoch or a key. */
  | 'malformed'
  /** What was to be checked does not hold. */
  | 'invalid'
  | 'too_new'
  | 'wrong_suite'
  | 'older'
  | 'split'
  | 'gap';

/** The code and nothing else: a message never says whose entry it was. */
export class LogError extends Error {
  override readonly name = 'LogError';
  readonly code: LogErrorCode;
  constructor(code: LogErrorCode) {
    super(code);
    this.code = code;
  }
}
