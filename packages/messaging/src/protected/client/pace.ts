// How often and how much at once. Nothing below is written into a rule: a change here is enough.

export const CLIENT_PACE = {
  /** After places were passed, so many devices are remembered that wrote since. */
  sendersAfterGap: 50,
  /** Envelopes opened in one transaction. */
  openedAtOnce: 50,
  /** After this many answers without an end the rest waits for the next round. */
  answersPerRound: 40,
  /** Chats that are written to at the same time. */
  chatsAtOnce: 4,
  /** So long packages that the server has not taken are given again. Then others are made. */
  packagesAgainSeconds: 24 * 3_600,
  /** Tries of one text or change in a row while others are faster. Then it waits its turn. */
  triesInARow: 6,
  /** So long a device that a passkey brought back waits for the others to let it in, before it begins anew. */
  leftAloneSeconds: 60,
  /** How often the copy is looked at right before a device is taken off, when the answer is lost each time. */
  looksBeforeRemoval: 3,
  /**
   * Changes of a chat in a row that the server refused, or took and gave to nobody. Then the text that
   * waits for one is "not sent". Between them pass the waits of `retrySeconds`.
   */
  refusalsInARow: 3,
  /** So often a change is refused as one of other keys before the chat begins a new period: the better part of a minute. */
  otherKeysInARow: 6,
  /** After so long without another one they are forgotten. */
  refusalsLastSeconds: 24 * 3_600,
  /**
   * Pauses before this device begins another period of the same chat: a server at fault, or one that lies to
   * two devices in turn, makes no chat begin anew without an end. The last one is repeated.
   */
  periodSeconds: [0, 300, 3_600, 8 * 3_600],
  /** After so long without another one they are forgotten. */
  periodsLastSeconds: 7 * 24 * 3_600,
  /** Packages of a change that came to nothing go with the next try, but no longer than this. */
  sparePackagesSeconds: 7 * 24 * 3_600,
  /**
   * So long a beginning without an answer goes as it is, also when the server knows nothing of it: most
   * often it has not come there, and each other one takes a key of theirs. Only where the server has lost
   * a chat of the two before the first one is given up at once.
   */
  sameBeginningSeconds: 600,
  /** Steps of one chat in a row, far more than a server takes in a minute. Then others have their turn. */
  stepsInARow: 500,
  /** Cores that are opened anew without one move that went well between them. */
  coresInARow: 3,
  /** So many ids of texts on their way fit into one word about a deleted conversation. */
  onTheirWayInAWord: 200,
  /** The longest pause a server can name: it holds back nothing for longer without being asked again. */
  namedPauseSeconds: 3_600,
  /** Waits before the next round after no answer came; the last one is repeated. */
  retrySeconds: [2, 5, 15, 60, 300],
  /** Chats, or parts of a request, in a row on which the server fails. Then it is ill itself. */
  faultsInARow: 12,
  /**
   * So often in one round the others are asked for after such a row. Once this many rounds have failed
   * as well, once in a round is enough: then it is not a few chats, but the server.
   */
  rowsOfFaultsPerRound: 3,
  /** Rests of a chat on which the server fails; the last one is repeated. */
  restSeconds: [2, 15, 60, 300, 1_800],
  /** No rest of a chat is longer than this while a text of this person waits there and the server fails on it. */
  longestWithTextSeconds: 300,
  /**
   * The same while the server answers and the other person has nothing yet, no device, no keys or no yes: by how
   * long it has been tried. Any sign, or a look at the chat, ends each of them early.
   */
  restsForOther: [
    { afterSeconds: 0, seconds: 300 },
    { afterSeconds: 2 * 3_600, seconds: 1_800 },
    { afterSeconds: 8 * 3_600, seconds: 2 * 3_600 },
  ],
  /**
   * When the server or the network was away and answers again, whatever waits is tried at once. A connection that
   * comes and goes brings that no more often than this, and never later than so long after it is back.
   */
  backAgainSeconds: 300,
  /** Something says that it is worth another try: the rest of that chat ends, but no more often than this. */
  wakeAgainSeconds: 60,
  /**
   * The same for a chat with somebody this person has never accepted: a few times a day at most, however
   * often the application is opened.
   */
  strangerRestSeconds: [60, 3_600, 8 * 3_600],
  /**
   * Chats somebody unknown has begun that are taken in within a minute. Each costs a few answers of the
   * server, which gives an account so many a minute: what is left is for the chats that are known.
   */
  strangersPerMinute: 10,
  /** Tries of reading a chat that failed. From then on the screen says that it could not be opened. */
  failuresUntilSaid: 2,
  /** Requests a day for the keys of one person's devices. The server gives no more. */
  keyRequestsPerDay: 3,
  /**
   * One without an answer is asked again as the same request for so long, and is not counted again. The
   * server keeps its answer a minute longer than this.
   */
  sameRequestSeconds: 14 * 60,
  /**
   * Pauses after an answer without keys: a new device comes onto its list first, and leaves its keys a
   * moment later. Such an answer takes nothing away and is not one of `keyRequestsPerDay`. The last pause
   * lasts for the rest of the day.
   */
  emptyKeysSeconds: [10, 60, 120, 300, 900, 1_800, 3_600, 4 * 3_600],
  /** The server gives 30 of them a day to one person for another one. This is what one device takes. */
  emptyKeysPerDay: 14,
  /**
   * They are asked for at once when this person looks at the application, but not before so many seconds
   * after the last question, nor before this part of the pause is over.
   */
  newKeysOnLookSeconds: 300,
  /** Whoever looks often uses up no more than this. The rest of `emptyKeysPerDay` is for the pauses. */
  newKeysOnLookPerDay: 10,
  newKeysOnLookPart: 1 / 8,
  /**
   * Whoever has no device yet is looked for again so often at most while the chat is in front. This is less
   * than the half minute after which the application says so again.
   */
  inFrontSeconds: 20,
  /** A text older than this is not sent without a question to the server, and then to the person. */
  askAgainAfterSeconds: 24 * 3_600,
  /** So long after it was written a text that was deleted here is known when it comes once more. */
  deletedKnownSeconds: 60 * 24 * 3_600,
  /** The same for one that had to wait for the day after, because this day's questions for keys were used up. */
  heldBackSeconds: 36 * 3_600,
  /** The server takes no message id that is a day old. One older than this gets a new one. */
  newIdAfterSeconds: 20 * 3_600,
  /**
   * When a chat was lost, words that took a text back go once more, for so long after they were said and
   * so many at once. Each goes under an id of its own, so the server's day does not count.
   */
  wordsAgainSeconds: 30 * 24 * 3_600,
  wordsAgainAtOnce: 50,
  /**
   * Somebody came back with a passkey: what they may not have read goes once more by itself, so many at once and
   * so long after the ones before. A text that is written meanwhile waits for these few at most.
   */
  returnedAtOnce: 3,
  returnedAgainSeconds: 20,
  /** And so many of the newest for one return. The others say that they may not have been read. */
  returnedMost: 200,
  /** So often a word goes once more because the other one missed something. */
  wordsAgainMost: 3,
  /**
   * The server names a chat no more. So long after it was asked whether it still has it, it is asked again,
   * while texts stand there that nobody has answered.
   */
  missingAgainSeconds: 8 * 3_600,
  /** The same question again when the server gave no answer to it several times in a row. */
  unansweredSeconds: 3_600,
  /** Questions to the server whom this person has blocked, without an answer yet. */
  blockedAsksAtOnce: 10,
  /** An id from further ahead was made by nobody. */
  clocksDifferSeconds: 600,
  /** After the server put off new keys for a chat, it is asked again so much later. */
  renewalPutOffSeconds: 12 * 3_600,
  /** Chats that get new keys in one round without anybody writing. */
  renewalsPerRound: 3,
  /** A request without an answer after this counts as lost. What the server did with it is asked then. */
  answerWithinSeconds: 30,
  /**
   * So many requests about a chat in a row without any answer, and there is no connection. Fewer say
   * something of these chats alone: they rest, and the others go on.
   */
  silencesInARow: 3,
  /**
   * The same when a connection ends in the middle of a request: with an answer to any other one within these
   * seconds it is there, and this is about the chat that was asked for.
   */
  connectedForSeconds: 10,
  /**
   * What an answer may weigh, as it travels. Whatever is larger is read no further, and is a fault of the
   * server about that one request.
   */
  answerBytes: 4 * 1024 * 1024,
  /** An invitation into a chat of two people. An honest one is far smaller. */
  invitationBytes: 1024 * 1024,
  /** So long after a change it goes into the sealed copy: others that follow go with it. */
  copyAfterSeconds: 10,
  /** Each device of the person waits so much longer than the one before it on the list: most often one writes. */
  copyAfterOthersSeconds: 20,
  /** New keys of the copy in a row, before the server is left alone for a while. */
  copyTurnsInARow: 3,
  /** Lines of a piece as JSON: sealed it still goes with a request itself. */
  copyPieceBytes: 40 * 1024,
  /** The server takes four with the front, and so many bytes together. */
  copyPiecesPerWrite: 2,
  copyWriteBytes: 128 * 1024,
  /** So long the sealed copy may lack something of here before the person is told: most of it heals by itself. */
  copyWaitsSeconds: 24 * 3_600,
  /** Looks at the copy after a return, in seconds since then. */
  copyLooksAfterReturn: [60, 300, 3_600, 6 * 3_600, 24 * 3_600, 7 * 24 * 3_600],
  copyLinesAtOnce: 200,
  copyPiecesAtOnce: 10,
  /** Keys and fronts of the sealed copy, or a page of its pieces. */
  copyAnswerBytes: 8 * 1024 * 1024,
  /** Into a group, and an answer with envelopes, one of which may be a change of a large group. */
  largeAnswerBytes: 36 * 1024 * 1024,
  /** The same for a part of a large group, which may weigh much. */
  downloadWithinSeconds: 180,
  /** While the server names another list than the one this device is on, it is asked again so often. */
  ownListAgainSeconds: 1_800,
  /** While a code is shown, the server is asked again so often whether it was answered. */
  linkAskSeconds: 5,
  /** So long the server waits to hear what this device has. Several chats go together. */
  reportAfterSeconds: 5,
  /**
   * So many people are held against the log again on one day, each of them once a day at most: those of the chats of
   * two, and over all groups together the others. A proof has 5.4 KB, and a group may have a thousand people.
   */
  logPairsPerDay: 50,
  logMembersPerDay: 50,
  logAgainSeconds: 24 * 3_600,
  /** Somebody the log does not confirm is asked for again after the first of these, and then after the last. */
  logDoubtSeconds: [600, 3 * 3_600],
  /** So many of them are asked for one by one in a look. */
  logAloneAtOnce: 10,
  /** Two looks at the log are never closer together. */
  logLookAgainSeconds: 60,
  /** Whom it confirmed once is marked as not confirmed when all questions of so many days were in vain. */
  logMarkAfterSeconds: 2 * 24 * 3_600,
  /** While the log gives nothing that holds, it is asked again so often. */
  logSilentSeconds: 3_600,
  /** The same for the states that others have named, and so many of them at once. */
  logNamedSeconds: 6 * 3_600,
  logNamedAtOnce: 10,
} as const;
