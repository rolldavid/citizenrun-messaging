// The numbers of direct messages.

/** Unicode characters in the text of one message. */
export const MESSAGE_BODY_MAX_CODE_POINTS = 2_000;
/** What a request may carry for it, in UTF-16 units, before the text is tidied. */
export const MESSAGE_BODY_MAX_INPUT_UNITS = 8_000;
/** Messages a person may send into a request that has no answer yet. */
export const REQUEST_MESSAGES_BEFORE_ANSWER = 3;
/** How long after a decline the same person may ask again. */
export const DECLINE_WAIT_HOURS = 720;
export const NEW_CONVERSATIONS_PER_DAY_NEW_ACCOUNT = 5;
export const NEW_CONVERSATIONS_PER_DAY = 30;
export const MESSAGES_PER_MINUTE = 60;
/** Hidden or blocked messages in 24 hours after which a person starts no new conversation. */
export const SPAM_HITS_PER_DAY = 3;
/** The first characters of the last message in the list of conversations. */
export const LAST_PREVIEW_CODE_POINTS = 140;
/** The first characters of a message in a push notification. */
export const PUSH_PREVIEW_CODE_POINTS = 100;
/** Messages before and after a reported one that are copied into the report. */
export const REPORT_CONTEXT_BEFORE = 10;
export const REPORT_CONTEXT_AFTER = 10;
/** The newest messages copied into the report of a whole conversation. */
export const CONVERSATION_REPORT_CONTEXT = 20;
/** Days the content of a removed message is kept. */
export const REMOVED_CONTENT_KEEP_DAYS = 14;
/** Days a photo or file copied into a report is kept. */
export const REPORTED_OBJECT_KEEP_DAYS = 30;
/** Hours a photo that was refused is kept. */
export const BLOCKED_PHOTO_KEEP_HOURS = 24;
/** An unread count stops here: 100 means 100 or more. */
export const UNREAD_COUNT_CAP = 100;
export const CONVERSATIONS_PAGE_DEFAULT = 20;
export const CONVERSATIONS_PAGE_MAX = 50;
export const MESSAGES_PAGE_DEFAULT = 30;
export const MESSAGES_PAGE_MAX = 50;
/** How far the time inside a message id made by a device may lie from the server's. */
export const MESSAGE_ID_MAX_AGE_HOURS = 24;
export const MESSAGE_ID_MAX_FUTURE_MINUTES = 5;
