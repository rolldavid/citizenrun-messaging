import { toBase64Url } from '../client/bytes.ts';
import { Engine } from '../client/engine.ts';
import type { EngineNews } from '../client/engine.ts';
import { httpPost } from '../client/http-post.ts';
import { isOnScreen, onScreen } from '../client/rows.ts';
import type { ChatOnScreen, Line } from '../client/rows.ts';
import { memoryStore } from '../client/store-memory.ts';
import type { DeviceStore } from '../client/store.ts';
import { ProtectedError } from '../types.ts';
import type {
  LogKeys,
  OpenCore,
  PasskeySecret,
  ProtectedContent,
  ProtectedCore,
  Uuid,
} from '../types.ts';
import { kit } from './kit.ts';
import { Office, messageIdAt } from './office.ts';
import type { OfficeOfTests } from './office.ts';

// Devices, their clock and their server, all in memory. A device can be taken away at any moment, as a
// system ends an application, and opened again from what it had stored by then.

export const say = (body: string): ProtectedContent => ({ t: 'text', body, files: [] });

/**
 * A server that lies: every answer goes through `change` before a device sees it. The answers are plain
 * data of any route, so a test names the route it means.
 */
export function lyingServer(
  world: World,
  change: (account: Uuid, route: string, answer: never) => unknown,
): void {
  const { office } = world;
  const host = office.host.bind(office);
  office.host = (session) => {
    const own = host(session);
    return {
      ...own,
      request: async (request) => {
        const answer = await own.request(request);
        return change(session.account, `${request.method} ${request.path}`, answer as never);
      },
    };
  };
}

/** A core that fails within when `breaks` says so, and answers nothing more after it. */
function breakable(
  core: ProtectedCore,
  breaks: () => boolean,
  onCall: (name: string) => void,
): ProtectedCore {
  const state = { isBroken: false };
  const guarded = (group: object): object =>
    new Proxy(group, {
      get: (_group, name): unknown => {
        const part: unknown = Reflect.get(group, name);
        if (typeof part === 'object' && part !== null && name !== 'device') return guarded(part);
        if (typeof part !== 'function' || name === 'close') return part;
        return (...input: unknown[]): unknown => {
          onCall(String(name));
          state.isBroken ||= breaks();
          if (state.isBroken) return Promise.reject(new ProtectedError('internal'));
          return Reflect.apply(part, group, input) as unknown;
        };
      },
    });
  return guarded(core) as ProtectedCore;
}

/** Everything that was begun has ended, but for timers. */
export const settled = (): Promise<unknown> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

export class WorldAt<O extends OfficeOfTests> {
  readonly office: O;
  readonly openCore: OpenCore;
  readonly devices: Device[] = [];
  /** Errors nobody has thought of. A test that ends with one has failed. */
  readonly unforeseen: unknown[] = [];
  #timers: { at: number; work: () => void }[] = [];
  #ids = 0;
  /** Tells the ids of this world from those of others on the same server. */
  readonly #number: string;

  constructor(office: O, number = 0) {
    this.office = office;
    this.#number = number.toString(16).padStart(8, '0');
    this.openCore = kit().cores(number);
  }

  newId(): Uuid {
    this.#ids += 1;
    return `${this.#number}-0000-4000-9000-${String(this.#ids).padStart(12, '0')}`;
  }
  /** As an application makes one for a text. */
  newMessage(): Uuid {
    return messageIdAt(this.office.now, this.newId());
  }
  account(name: string): Uuid {
    return `${this.#number}-0000-4000-8000-${name
      .split('')
      .map((sign) => sign.charCodeAt(0).toString(16))
      .join('')
      .padStart(12, '0')
      .slice(0, 12)}`;
  }

  later(seconds: number, work: () => void): () => void {
    const timer = { at: this.office.now + seconds, work };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((one) => one !== timer);
    };
  }
  /** Every request that is under way has its answer, and everything that follows from it is done. */
  async settled(): Promise<void> {
    do await settled();
    while (!this.office.isAtRest);
  }
  /** Time goes by, and what waited for it is done. */
  async pass(seconds: number): Promise<void> {
    const end = this.office.now + seconds;
    for (;;) {
      await this.settled();
      const [next] = this.#timers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at);
      if (next === undefined) break;
      this.#timers = this.#timers.filter((one) => one !== next);
      this.office.now = Math.max(this.office.now, next.at);
      next.work();
    }
    this.office.now = end;
    await this.settled();
  }

  /** A device that is open and has done its first round. */
  async device(name: string, called?: string, prepare?: (device: Device) => void): Promise<Device> {
    const device = new Device(this, this.account(name), called);
    prepare?.(device);
    this.devices.push(device);
    await device.open();
    await device.engine.sync();
    await this.settled();
    return device;
  }
}

/** With the server in memory. */
export class World extends WorldAt<Office> {
  constructor() {
    super(new Office(kit().start()));
    this.#takeClock();
  }
  /** Files of tests that run as one have made a world each. The clock goes with the one that is in use. */
  #takeClock(): void {
    kit().goesBy?.(() => this.office.now);
  }
  override device(
    name: string,
    called?: string,
    prepare?: (device: Device) => void,
  ): Promise<Device> {
    this.#takeClock();
    return super.device(name, called, prepare);
  }
}

/** Far more than any round of these tests takes. */
const IN_A_ROW_MAX = 50_000;

export class Device {
  readonly world: WorldAt<OfficeOfTests>;
  /** Of the sign-in. Another one after the person has signed in again. */
  session: Uuid;
  readonly account: Uuid;
  /** What the person's other devices call it. */
  readonly name: string;
  /** What is on the disk. */
  disk: DeviceStore = memoryStore();
  readonly news: EngineNews[] = [];
  /** The moments at which an application can end: before and after every write and request. */
  moments = 0;
  diesAt = Infinity;
  /** Seconds by which this device's clock is wrong. */
  clockOff = 0;
  /** Asked before each call of the core: true breaks it. */
  coreBreaks = (): boolean => false;
  /** How often each function of the core was called, by its last name. */
  readonly calls = new Map<string, number>();
  #proved: { credential: string; touch: number } | null = null;
  /** The passkey of that number is touched: the server has the proof, and the page the secret. */
  touch(byte: number): PasskeySecret {
    const credential = toBase64Url(Uint8Array.of(byte));
    this.#proved = { credential, touch: (this.#proved?.touch ?? 0) + 1 };
    return { type: 'prf', credential, output: new Uint8Array(32).fill(byte) };
  }
  /** This page has just made the account. */
  mayBegin = true;
  /** What this application carries of the log of keys. */
  logKeys: LogKeys | null = null;
  /** Another core than the others have: an older application, until it is opened with the newer one. */
  openCore: OpenCore | null = null;
  /** How often a core was opened. */
  cores = 0;
  #life = { isOver: false };
  /** What was read and written since the system had its last turn. */
  #inARow = 0;
  #engine: Engine | null = null;
  #last: Engine | null = null;

  constructor(world: WorldAt<OfficeOfTests>, account: Uuid, name = 'iPhone') {
    this.world = world;
    this.name = name;
    this.session = world.newId();
    this.account = account;
  }

  /** The one of now, or the last one there was: a request of a page that has ended may still arrive. */
  get lastEngine(): Engine | null {
    return this.#last;
  }
  get engine(): Engine {
    if (this.#engine === null) throw new Error('This device is not open.');
    return this.#engine;
  }
  get id(): Uuid {
    return this.engine.core.device.device;
  }
  get isOver(): boolean {
    return this.#life.isOver;
  }

  /**
   * A device that goes on and on without waiting for anything would hold up the whole run, and no limit of
   * time could end it. It is ended here, and the test it happens in fails by its name.
   */
  #turn(): void {
    if (this.#inARow === 0) {
      setTimeout(() => {
        this.#inARow = 0;
      }, 0);
    }
    this.#inARow += 1;
    if (this.#inARow < IN_A_ROW_MAX || this.isOver) return;
    this.world.unforeseen.push(new Error('This device goes in circles.'));
    this.kill();
  }

  /** The system ends the application: nothing that is under way comes back to it. */
  kill(): void {
    this.#life.isOver = true;
    this.#engine = null;
  }

  async open(): Promise<Engine> {
    const life = { isOver: false };
    this.#life = life;
    this.moments = 0;
    const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
    const moment = (): boolean => {
      this.moments += 1;
      if (this.moments === this.diesAt) {
        this.diesAt = Infinity;
        this.kill();
      }
      return life.isOver;
    };
    const mortal = async <T>(work: () => Promise<T>): Promise<T> => {
      if (life.isOver || moment()) return never();
      const answer = await work();
      return moment() ? never() : answer;
    };
    const { world, account, disk } = this;
    const later = (seconds: number, work: () => void): (() => void) =>
      world.later(seconds, () => {
        if (!life.isOver) work();
      });
    const store: DeviceStore = {
      lasts: true,
      isSealed: false,
      get: (table, key) => {
        this.#turn();
        return life.isOver ? never() : disk.get(table, key);
      },
      list: (table, group, part) => {
        this.#turn();
        return life.isOver ? never() : disk.list(table, group, part);
      },
      write: (changes) => mortal(() => disk.write(changes)),
      erase: async () => {
        await disk.erase();
        this.disk = memoryStore();
      },
      close: () => Promise.resolve(),
      ...(disk.forPasskeys !== undefined && { forPasskeys: disk.forPasskeys }),
    };
    const office = world.office.host({
      account,
      session: this.session,
      device: () => this.#engine?.core.device.device ?? '',
      passkey: () => this.#proved,
      onFrame: (frame) => {
        const engine = life.isOver ? null : this.#engine;
        if (engine === null) return;
        if (frame.type === 'chat_queue') engine.heard(frame.chat, frame.head);
        if (frame.type === 'chat_devices') void engine.heardDevices();
        if (frame.type === 'chat_read') {
          void engine.heardRead(frame.chat, frame.message, frame.isOwn);
        }
      },
    });
    const engine = await Engine.open(
      {
        openCore: async (input) => {
          this.cores += 1;
          return breakable(
            await (this.openCore ?? world.openCore)(input),
            () => this.coreBreaks(),
            (name) => this.calls.set(name, (this.calls.get(name) ?? 0) + 1),
          );
        },
        store,
        openPost: (device) =>
          httpPost(
            { ...office, later, request: (request) => mortal(() => office.request(request)) },
            device,
          ),
        now: () => world.office.now + this.clockOff,
        later,
        newId: () => world.newId(),
        newMessageId: () => world.newMessage(),
        onUnforeseen: (error) => world.unforeseen.push(error),
        deviceName: this.name,
        logKeys: this.logKeys,
      },
      {
        ...{ account, deviceClass: 'ios', mayBegin: this.mayBegin },
        onNews: (news) => this.news.push(news),
      },
    );
    this.#engine = engine;
    this.#last = engine;
    return engine;
  }

  /** Ended and opened again, with a first round. */
  async restart(): Promise<void> {
    this.kill();
    await this.open();
    await this.engine.sync();
    await this.world.settled();
  }

  async lines(chat: Uuid): Promise<Line[]> {
    const { kept } = this.engine;
    return (await kept.lines(kept.chatOf(chat))).map(({ line }) => line);
  }
  /**
   * What a person reads: the words, by whom they are, and what the lines between them say. A text that went more
   * than once is kept more than once and shown once.
   */
  async reads(chat: Uuid): Promise<string[]> {
    const shown = (await this.lines(chat)).filter(
      (line) => line.type !== 'text' || isOnScreen(line),
    );
    return shown.map((line) => {
      if (line.type !== 'text') return `(${line.type})`;
      const who = line.from.account === this.account ? 'me' : 'other';
      const words =
        line.content === null ? '(removed)' : 'body' in line.content ? line.content.body : '';
      return `${who}: ${words ?? ''}${line.state === 'sending' ? ' ...' : ''}`;
    });
  }
  /** Writes a text, and gives its id. */
  async write(chat: Uuid, body: string): Promise<Uuid> {
    const message = this.world.newMessage();
    await this.engine.send({ chat, message, content: say(body) });
    await this.world.settled();
    return message;
  }
  chat(chat: Uuid) {
    const row = this.engine.kept.chats.get(this.engine.kept.chatOf(chat));
    if (row === undefined) throw new Error('This device does not know the chat.');
    return row;
  }
  /** As this device draws it now, by whatever id. A page keeps it, whoever the id leads to later. */
  shown(chat: Uuid): ChatOnScreen {
    const { kept } = this.engine;
    const row = kept.chats.get(kept.chatOf(chat));
    return row === undefined
      ? { kind: 'dm', chat, person: null }
      : { ...onScreen(row, this.account), chat };
  }
}
