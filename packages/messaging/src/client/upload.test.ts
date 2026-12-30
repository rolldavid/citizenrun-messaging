import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_MAX_BYTES } from '../rooms/file-types.ts';
import { createLocalFiles } from './local-files.ts';
import type { LocalFiles } from './local-files.ts';
import { attachmentUploads, fileTypeOf } from './upload.ts';
import type {
  AttachmentNotice,
  AttachmentUpload,
  PickedFile,
  PickedPhoto,
  PickedVideo,
  UploadHost,
} from './upload.ts';

const PHOTO: PickedPhoto = {
  kind: 'photo',
  previewUri: 'blob:photo',
  width: 1200,
  height: 900,
  mimeType: 'image/jpeg',
  fileSize: 2_000,
};
const VIDEO: PickedVideo = {
  kind: 'video',
  previewUri: 'blob:video',
  width: 720,
  height: 1280,
  durationMs: 32_000,
  mimeType: 'video/mp4',
  fileSize: 900_000,
};
const FILE: PickedFile = {
  kind: 'file',
  previewUri: 'blob:file',
  name: 'Meeting agenda.pdf',
  mimeType: 'application/pdf',
  fileSize: 184_000,
};

type Ticket = { uploadId: string; key: string };
type Bar = AttachmentUpload<string>;

class Refused extends Error {
  readonly code: string;
  readonly retryAfterSeconds: number | null;
  constructor(code: string, retryAfterSeconds: number | null = null) {
    super(code);
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

let host: UploadHost<Ticket, string>;
let files: LocalFiles;
let requests: unknown[];
let released: string[];
let isOnline: boolean;
let session: number;
let notices: AttachmentNotice[];
let end: () => void;
let answer: (callIndex: number) => Ticket | Refused;
const endings = new Set<() => void>();
const returns = new Set<() => void>();

const ticket = (n: number): Ticket => ({
  uploadId: `01890000-0000-7000-8000-00000000520${String(n)}`,
  key: `incoming/fixture/${String(n)}`,
});
const asked = (): unknown[] => requests;
const settle = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const on = (set: Set<() => void>) => (listener: () => void) => {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
};
function endSession(): void {
  session += 1;
  for (const listener of [...endings]) listener();
}
function setOnline(next: boolean): void {
  isOnline = next;
  if (next) for (const listener of [...returns]) listener();
}

function bar(isRoom = true): Bar {
  const attachment = attachmentUploads(host)(isRoom);
  attachment.tell((notice) => {
    notices.push(notice);
  });
  end = attachment.begin();
  return attachment;
}
const photos = (...items: (PickedPhoto | PickedVideo)[]) => ({ kind: 'picked', items }) as const;
const file = (more: Partial<PickedFile> = {}) =>
  ({ kind: 'picked', item: { ...FILE, ...more } }) as const;
const release = (list: readonly { previewUri: string }[]): void => {
  released.push(...list.map(({ previewUri }) => previewUri));
};

beforeEach(() => {
  vi.useFakeTimers();
  requests = [];
  released = [];
  isOnline = true;
  session = 1;
  notices = [];
  answer = ticket;
  end = () => undefined;
  const mark = {
    hold: () => {
      const own = session;
      return () => own === session;
    },
    onEnd: on(endings),
  };
  files = createLocalFiles({ release, session: mark });
  host = {
    uploader: {
      pickPhoto: () => Promise.resolve({ kind: 'cancelled' }),
      pickVideo: () => Promise.resolve({ kind: 'cancelled' }),
      pickFile: () => Promise.resolve({ kind: 'cancelled' }),
      preparePhoto: ({ previewUri, width, height, fileSize }) =>
        Promise.resolve({
          kind: 'ready',
          file: {
            contentType: 'image/jpeg',
            size: fileSize ?? 1,
            width,
            height,
            durationMs: null,
            previewUri: `${previewUri}:prepared`,
          },
        }),
      prepareVideo: ({ previewUri, width, height, fileSize, durationMs }) =>
        Promise.resolve({
          kind: 'ready',
          file: {
            contentType: 'video/mp4',
            size: fileSize ?? 1,
            width,
            height,
            durationMs,
            previewUri: `${previewUri}:prepared`,
          },
        }),
      send: (_file, { key }) => Promise.resolve({ kind: 'sent', key }),
      release,
    },
    askTicket: (body) => {
      const reply = answer(requests.length);
      requests.push(body);
      return reply instanceof Refused ? Promise.reject(reply) : Promise.resolve(reply);
    },
    refusalOf: (error) =>
      error instanceof Refused
        ? { code: error.code, fields: {}, retryAfterSeconds: error.retryAfterSeconds }
        : null,
    files,
    session: mark,
    isOnline: () => isOnline,
    onReturn: on(returns),
  };
});
afterEach(() => {
  end();
  endings.clear();
  returns.clear();
  vi.useRealTimers();
});

describe('what is chosen goes up while it stands in the bar', () => {
  it('a photo, a video and a file, each from its own picker', async () => {
    const attachment = bar();
    const pickPhoto = vi.fn(() => Promise.resolve(photos(PHOTO)));
    host.uploader.pickPhoto = pickPhoto;
    attachment.pick('photo');
    // The picker is asked in the press itself, before anything is waited for.
    expect(pickPhoto).toHaveBeenCalledTimes(1);
    await settle();
    expect(attachment.get()).toMatchObject({ kind: 'photo', status: 'ready', size: 2_000 });
    host.uploader.pickVideo = () => Promise.resolve(photos(VIDEO));
    attachment.pick('video');
    await settle();
    expect(attachment.get()).toMatchObject({
      kind: 'video',
      status: 'ready',
      durationMs: 32_000,
    });
    host.uploader.pickFile = () => Promise.resolve(file());
    attachment.pick('file');
    await settle();
    expect(attachment.get()).toMatchObject({
      kind: 'file',
      status: 'ready',
      name: 'Meeting agenda.pdf',
      contentType: 'application/pdf',
      size: 184_000,
      previewUri: null,
    });
    expect(asked()).toEqual([
      { kind: 'photo', purpose: 'chat', contentType: 'image/jpeg', size: 2_000 },
      { kind: 'video', purpose: 'chat', contentType: 'video/mp4', size: 900_000 },
      { kind: 'file', purpose: 'chat', contentType: 'application/pdf', size: 184_000 },
    ]);
  });

  it('a photo between two people keeps its own kind of upload, a file does not', async () => {
    const attachment = bar(false);
    attachment.take(photos(PHOTO));
    await settle();
    attachment.take(file());
    await settle();
    expect(asked()).toMatchObject([{ purpose: 'message' }, { purpose: 'chat' }]);
  });

  it('one goes with a message: more than one is said, and another takes its place', async () => {
    const attachment = bar();
    attachment.take(photos(PHOTO, { ...PHOTO, previewUri: 'blob:other' }));
    await settle();
    expect(notices).toEqual(['onlyOne']);
    expect(released).toEqual(['blob:other']);
    attachment.take(file());
    await settle();
    expect(released).toEqual(['blob:other', 'blob:photo', 'blob:photo:prepared']);
    expect(attachment.get()?.kind).toBe('file');
  });

  it('says why nothing could be chosen, and nothing where nobody chose', async () => {
    const attachment = bar();
    attachment.take({ kind: 'cancelled' });
    attachment.take({ kind: 'denied' });
    attachment.take({ kind: 'failed' });
    await settle();
    expect(notices).toEqual(['photosBlocked', 'unreadable']);
    expect(attachment.get()).toBeNull();
  });
});

describe('what cannot be sent is known before anything goes up', () => {
  it.each([
    ['too large', { fileSize: FILE_MAX_BYTES + 1 }, 'tooLarge'],
    ['of another kind', { name: 'setup.exe', mimeType: 'application/x-msdownload' }, 'fileType'],
    ['empty', { fileSize: 0 }, 'unreadable'],
  ] as const)('a file that is %s', async (_name, more, problem) => {
    const attachment = bar();
    attachment.take(file(more));
    await settle();
    expect(attachment.get()).toMatchObject({ status: 'refused', problem });
    expect(asked()).toEqual([]);
    attachment.takeOff();
    expect(attachment.get()).toBeNull();
  });

  it('a video that is too long', async () => {
    host.uploader.prepareVideo = () =>
      Promise.resolve({ kind: 'rejected', reason: 'video_too_long' });
    const attachment = bar();
    attachment.take(photos(VIDEO));
    await settle();
    expect(attachment.get()).toMatchObject({ status: 'refused', problem: 'tooLong' });
    expect(asked()).toEqual([]);
  });

  it('a file is known by the ending of its name, else by what the device says', () => {
    expect(fileTypeOf({ name: 'Notes.CSV', mimeType: 'application/vnd.ms-excel' })).toBe(
      'text/csv',
    );
    expect(fileTypeOf({ name: 'Notes', mimeType: 'text/plain' })).toBe('text/plain');
    expect(fileTypeOf({ name: 'notes.zip', mimeType: null })).toBeNull();
  });
});

describe('a connection that is lost', () => {
  it('is waited for, and it goes on by itself', async () => {
    setOnline(false);
    const attachment = bar();
    attachment.take(file());
    await settle(60_000);
    expect(attachment.get()).toMatchObject({ status: 'waiting', problem: null });
    expect(asked()).toEqual([]);
    setOnline(true);
    await settle();
    expect(attachment.get()?.status).toBe('ready');
  });

  it('while it goes up: a few tries, then a way to try again', async () => {
    const { send } = host.uploader;
    const lost = vi.fn<typeof send>(() => Promise.resolve({ kind: 'failed' }));
    host.uploader.send = lost;
    const attachment = bar();
    attachment.take(file());
    await settle();
    expect(attachment.get()?.status).toBe('waiting');
    await settle(20_000);
    expect(lost).toHaveBeenCalledTimes(4);
    expect(attachment.get()).toMatchObject({ status: 'failed', problem: null });
    host.uploader.send = send;
    attachment.retry();
    await settle();
    expect(attachment.get()?.status).toBe('ready');
  });

  it('a busy server is asked again when it says so, and its refusal is told', async () => {
    answer = (at) => (at === 0 ? new Refused('unavailable', 2) : new Refused('uploads_paused'));
    const attachment = bar();
    attachment.take(file());
    await settle();
    expect(attachment.get()?.status).toBe('uploading');
    await settle(2_000);
    expect(attachment.get()).toMatchObject({ status: 'failed', problem: 'uploads_paused' });
  });

  it('a server that wants to be left alone for long is told and not waited for', async () => {
    answer = () => new Refused('unavailable', 11);
    const attachment = bar();
    attachment.take(file());
    await settle();
    expect(attachment.get()).toMatchObject({ status: 'failed', problem: 'unavailable' });
  });

  it('a connection that comes and goes takes no try away', async () => {
    const { send } = host.uploader;
    host.uploader.send = () => {
      isOnline = false;
      return Promise.resolve({ kind: 'failed' });
    };
    const attachment = bar();
    attachment.take(file());
    await settle();
    for (let times = 0; times < 6; times += 1) {
      expect(attachment.get()?.status).toBe('waiting');
      setOnline(true);
      await settle();
    }
    expect(asked()).toHaveLength(7);
    host.uploader.send = send;
    setOnline(true);
    await settle();
    expect(attachment.get()?.status).toBe('ready');
  });

  it('what a room does not take cannot be tried again', async () => {
    answer = () => new Refused('attachment_not_allowed');
    const attachment = bar();
    attachment.take(file());
    await settle();
    expect(attachment.get()?.status).toBe('refused');
    attachment.retry();
    await settle();
    expect(asked()).toHaveLength(1);
  });
});

describe('stopping, sending and leaving', () => {
  it('is stopped with one press, goes on with another, and is taken off once it stands', async () => {
    let signal: AbortSignal | null = null;
    const { send } = host.uploader;
    host.uploader.send = (_file, _ticket, options) => {
      signal = options.signal;
      options.onProgress({ sentBytes: 46_000, totalBytes: 184_000 });
      return new Promise(() => undefined);
    };
    const attachment = bar();
    attachment.take(file());
    await settle();
    expect(attachment.get()).toMatchObject({ status: 'uploading', progress: 0.25 });
    attachment.takeOff();
    expect(signal).toMatchObject({ aborted: true });
    expect(attachment.get()).toMatchObject({ status: 'stopped', name: 'Meeting agenda.pdf' });
    expect(attachment.handOff('m1')).toBeNull();
    host.uploader.send = send;
    attachment.retry();
    await settle();
    expect(attachment.get()?.status).toBe('ready');
    attachment.takeOff();
    expect(attachment.get()).toBeNull();
  });

  it('is handed to one message, which keeps it on the device until others were sent', async () => {
    const attachment = bar();
    attachment.take(file());
    expect(attachment.handOff('m1')).toBeNull();
    await settle();
    expect(attachment.handOff('m1')).toMatchObject({
      kind: 'file',
      name: 'Meeting agenda.pdf',
      uploadId: '01890000-0000-7000-8000-000000005200',
      uploadKey: 'incoming/fixture/0',
    });
    expect(attachment.get()).toBeNull();
    expect(attachment.handOff('m1')).toBeNull();
    expect(files.of('m1')).toMatchObject({ uri: 'blob:file', size: 184_000 });
    files.noteSent('m1');
    for (let n = 2; n <= 7; n += 1) {
      attachment.take(file());
      await settle();
      attachment.handOff(`m${String(n)}`);
      files.noteSent(`m${String(n)}`);
    }
    expect(files.of('m1')).toBeNull();
    expect(released).toEqual(['blob:file']);
    expect(files.of('m2')).not.toBeNull();
    files.release('m2');
    expect(files.of('m2')).toBeNull();
  });

  it('goes with the session: nothing is sent by itself, and nothing stays', async () => {
    const attachment = bar();
    attachment.take(file());
    await settle();
    attachment.handOff('kept');
    setOnline(false);
    attachment.take(file());
    await settle();
    expect(attachment.get()?.status).toBe('waiting');
    endSession();
    expect(attachment.get()).toBeNull();
    expect(files.of('kept')).toBeNull();
    setOnline(true);
    await settle(60_000);
    expect(asked()).toHaveLength(1);
  });

  it('a photo that is ready only after it was stopped is let go of', async () => {
    const { preparePhoto } = host.uploader;
    host.uploader.preparePhoto = async (item, options) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return preparePhoto(item, options);
    };
    const attachment = bar();
    attachment.take(photos(PHOTO));
    await settle();
    attachment.takeOff();
    await settle(100);
    expect(attachment.get()?.status).toBe('stopped');
    expect(released).toEqual(['blob:photo:prepared']);
  });

  it('what began in one session does nothing in one that took its place', async () => {
    const attachment = bar();
    host.uploader.send = () => {
      session += 1;
      return Promise.resolve({ kind: 'sent', key: 'a-key' });
    };
    attachment.take(file());
    await settle();
    expect(attachment.get()?.status).toBe('uploading');
    expect(attachment.handOff('m1')).toBeNull();
    host.uploader.pickFile = () => Promise.resolve(file({ previewUri: 'blob:other' }));
    attachment.pick('file');
    session += 1;
    await settle();
    expect(released).toEqual(['blob:other']);
  });

  it('goes with the bar, also when the picker answers after that', async () => {
    const attachment = bar();
    host.uploader.pickFile = () => Promise.resolve(file());
    attachment.pick('file');
    end();
    await settle();
    expect(attachment.get()).toBeNull();
    expect(released).toEqual(['blob:file']);
    expect(asked()).toEqual([]);
  });
});
