#ifndef PROTECTED_CORE_H
#define PROTECTED_CORE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Text is UTF-8 with its length, without a zero at the end.

typedef struct ProtectedCoreDevice ProtectedCoreDevice;

typedef struct {
  // An answer as JSON, or a code of the interface.
  uint8_t *bytes;
  size_t length;
  bool is_error;
} ProtectedCoreAnswer;

// `key` is that of the records, 32 bytes; the caller overwrites its copy. `device` is set, and the
// answer is the id of the device, unless it is an error.
ProtectedCoreAnswer protected_core_open(const uint8_t *input, size_t input_length, const uint8_t *key,
                                        size_t key_length, ProtectedCoreDevice **device);

// Calls of one device wait for each other.
ProtectedCoreAnswer protected_core_call(const ProtectedCoreDevice *device, const uint8_t *name,
                                        size_t name_length, const uint8_t *input, size_t input_length);

// The call `recovery.hold` with what a passkey gave: 32 bytes, which never become a text. The caller
// overwrites its copy. `credential` is base64url.
ProtectedCoreAnswer protected_core_hold(const ProtectedCoreDevice *device, const uint8_t *credential,
                                        size_t credential_length, const uint8_t *secret,
                                        size_t secret_length, uint64_t now);

// Once for each device, when no call of it is under way.
void protected_core_close(ProtectedCoreDevice *device);

// Once for each answer.
void protected_core_free(ProtectedCoreAnswer answer);

#endif
