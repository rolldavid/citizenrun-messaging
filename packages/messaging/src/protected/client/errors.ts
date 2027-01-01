import type { ProtectedErrorCode } from '../types.ts';

/** What a refusal of the core asks of the client. */
export type Step =
  /** The place says nothing to this device. The next one may. */
  | 'pass'
  /** Lists are asked for again; then the same place. */
  | 'learn'
  /** Something else comes first. */
  | 'wait'
  | 'update'
  | 'stop'
  /** The chat is loaded again from what was stored. */
  | 'reload'
  /** This device's own keys lost their place. */
  | 'renew_device'
  | 'locked';

const STEPS: Record<ProtectedErrorCode, Step> = {
  malformed: 'pass',
  text_mismatch: 'pass',
  repeated: 'pass',
  not_a_member: 'pass',
  signature_invalid: 'pass',
  wrong_epoch: 'pass',
  wrong_period: 'pass',
  change_refused: 'pass',
  not_invited: 'pass',
  role_not_given: 'pass',
  roster_differs: 'pass',
  wants_to_leave: 'pass',
  binding_mismatch: 'pass',
  file_damaged: 'pass',
  file_missing: 'pass',
  storage_full: 'wait',
  file_cancelled: 'pass',
  archive_damaged: 'pass',
  archive_older: 'pass',
  archive_full: 'pass',
  piece_in_doubt: 'wait',
  copy_key_unavailable: 'learn',
  link_mismatch: 'pass',
  link_expired: 'pass',
  too_many_devices: 'pass',
  too_many_people: 'pass',
  request_changed: 'pass',
  list_older: 'learn',
  list_invalid: 'learn',
  log_proof_invalid: 'learn',
  change_pending: 'wait',
  held: 'wait',
  device_not_active: 'wait',
  passkey_unsupported: 'wait',
  passkey_cancelled: 'wait',
  passkey_needed: 'wait',
  passkey_exists: 'wait',
  too_new: 'update',
  wrong_suite: 'update',
  list_fraud: 'stop',
  list_full: 'learn',
  list_ahead: 'wait',
  clock_wrong: 'wait',
  own_list_fraud: 'stop',
  entry_pending: 'wait',
  log_split: 'stop',
  log_behind: 'wait',
  unknown_chat: 'reload',
  chat_not_open: 'reload',
  internal: 'reload',
  state_old: 'renew_device',
  state_damaged: 'renew_device',
  keys_unavailable: 'locked',
};
export const stepAfter = (code: ProtectedErrorCode): Step => STEPS[code];
