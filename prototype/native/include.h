#ifndef PRIVATE_CHAT_H
#define PRIVATE_CHAT_H
/* Prototype. Bytes in, bytes out. Every buffer that comes back is freed with chat_free. */
#include <stddef.h>
#include <stdint.h>

typedef struct Chat Chat;
typedef struct { uint8_t *ptr; size_t len; } ChatBytes;

Chat *chat_new(const uint8_t *name, size_t len);
Chat *chat_restore(const uint8_t *state, size_t len);
void chat_close(Chat *chat);
void chat_free(ChatBytes bytes);

/* An empty result with a null pointer means refused. */
ChatBytes chat_save(const Chat *chat);
ChatBytes chat_key_package(const Chat *chat);
int32_t chat_start(Chat *chat, const uint8_t *group, size_t len);
/* add and remove may be null. The welcome is written to `welcome` when there is one. */
ChatBytes chat_change(Chat *chat, const uint8_t *group, size_t len, const uint8_t *add, size_t add_len,
                      const uint8_t *remove, size_t remove_len, ChatBytes *welcome);
int32_t chat_accepted(Chat *chat, const uint8_t *group, size_t len);
ChatBytes chat_tree(const Chat *chat, const uint8_t *group, size_t len);
int32_t chat_join(Chat *chat, const uint8_t *welcome, size_t len, const uint8_t *tree, size_t tree_len);
ChatBytes chat_send(Chat *chat, const uint8_t *group, size_t len, const uint8_t *text, size_t text_len);
/* 1 a text, 2 a change, 3 this device was removed, 4 our own commit, 0 refused. */
int32_t chat_receive(Chat *chat, const uint8_t *group, size_t len, const uint8_t *bytes, size_t bytes_len,
                     ChatBytes *body);
#endif
