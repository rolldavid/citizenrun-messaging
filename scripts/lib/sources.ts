// The files of the application that code here was taken from, whole or in part (see PROVENANCE.md), with
// their tests. As long as the application has them too, a change there belongs here as well.

/** Up to this commit of the application every change to them has been taken over or needs nothing here. */
export const COMPARED = '8fb12062030960dfa78d453dbe385cefe814888f';

const at = (folder: string, names: string): string[] =>
  names.split(' ').map((name) => `${folder}/${name}.ts`);

export const SOURCES: readonly string[] = [
  ...at('packages/shared/src', 'errors ids'),
  ...at(
    'packages/shared/src/messages',
    'constants content content.test policy policy.test stored stored.test',
  ),
  ...at(
    'packages/shared/src/rooms',
    'constants limits file-name file-name.test file-types file-types.test group-name group-name.test ids stored',
  ),
  ...at(
    'packages/shared/src/schemas',
    'attachments chats common discussions dm-policy groups messages messages.test realtime-rooms realtime-rooms.test room-messages rooms',
  ),
  ...at(
    'packages/db/src',
    'message-body message-body.int.test room-body room-body-end room-body-review',
  ),
  ...at(
    'packages/db/src/rooms',
    'attachment-end attachments enter events groups held inbox intents leave live readers review.int.test rooms.int.test sanctions send shown state subjects',
  ),
  ...at('packages/db/src/schema', 'messages rooms social'),
  ...at('packages/db/src/sql', 'read-in-pages read-in-pages.int.test visibility'),
  ...at('apps/worker/src/jobs/account', 'delete-rooms.int.test'),
  ...at('apps/api/src/services/limits', 'first-contacts'),
  ...at(
    'apps/api/src/services/messages',
    'queries read remove remove.int.test send send.int.test send.test start state state.int.test unread',
  ),
  ...at(
    'apps/api/src/services/rooms',
    'crowd.test gate gate.test member pace reads reads.int.test together together.test',
  ),
  ...at('apps/api/src/routes/messages', 'send-message.int.test start-conversation.int.test'),
  ...at(
    'apps/api/src/routes/rooms',
    'create-attachment-links.int.test groups.int.test messages.int.test',
  ),
  ...at('apps/mobile/src/lib', 'when-free'),
  ...at('apps/mobile/src/lib/realtime', 'frame live-rooms'),
  ...at('apps/mobile/src/platform/upload', 'types'),
  ...at(
    'apps/mobile/src/features/messages/data',
    'attachment-upload attachment-upload.test chat-types chats-list chats-list.test local-files pressed pressed.test room-frame room-frame.test room-store room-watch room-watch.test room-window room-window.test use-send-message',
  ),
  ...at(
    'apps/mobile/src/features/messages/view-models',
    'group.build group.build.test group.types inbox.build new-chat.build new-chat.build.test room.build room.types thread.build thread.build.test thread.types',
  ),
];
