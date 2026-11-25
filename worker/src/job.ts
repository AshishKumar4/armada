/**
 * ArmadaJob: one map. It waits for the job's environment, starts a pool of vessels (one container each, as many as
 * the job allows and its items need), and hands them tasks from one queue, longest first, until it drains. A vessel
 * pays its boot once and then pulls task after task, so short and long tasks balance themselves. Each task's outcome
 * is appended to the job's event stream as it lands. A task a vessel lost to the infrastructure is queued again once;
 * a task that exited, red or green, never is. When the queue is empty, an idle vessel may run a straggler again only
 * if the job says its tasks are speculative, and stays for one about to become a straggler rather than retire; the
 * first answer is kept, or a red the other copy ends with. A job that hedges also runs its heaviest tasks twice from
 * the start, each second copy as soon as the queue reaches its weight. An open job takes more items until its client
 * closes it, starting vessels for them as they come.
 *
 * A gang task (an item's `gang`, `gangOf`) runs on that many vessels at once. The vessels that ask for work join the
 * gang forming, in rank order, before any other task starts, and the gang starts once every rank has joined; each rank
 * gets ARMADA_RANK and ARMADA_WORLD, and the gang a token for its attempt that its relay presents (`gangToken`,
 * `relay.ts`). A rank lost to the infrastructure before every rank launched fails the gang at once; after it launched,
 * loses the whole gang, which is queued again as one task. The task's outcome is its first failing rank's, else rank
 * 0's, whose output and log are the task's. A gang's answer is never cached.
 *
 * Concurrency: storage keeps the input gate shut, an RPC or R2 call opens it, so a method decides from storage and
 * writes before it calls out.
 *
 * The job's `env` may carry a credential. It is kept under its own key, read only to build a claim, and deleted before
 * anything else when the job concludes, however it concludes; no vessel stores it (`vessel.ts`).
 */
import { DurableObject } from 'cloudflare:workers';
import * as v from 'valibot';
import {
  ANSWER_PATH, ARTIFACTS_PATH, BootSchema, INPUTS_DIR, BUNDLE_PATH, cpuLabel, JobSpecSchema, PY_BUNDLE_PATH, environmentKey, lineageKey, failureTail, gangOf, GANG_START_SECONDS, hostLabel, JOB_LEASE_SECONDS, JOB_RENEWAL_SECONDS, MAX_TASKS, OUT_PATH, OutcomeSchema, refusal, SIZES, takes, TaskSchema, tasksMemoryOf, weightOf, workdirOf,
  type Boot, type Cpu, type Host, type JobSpec, type JobStatus, type Outcome, type Size, type Task, type TaskStatus, type VesselRow,
} from '../../src/protocol';
import { answer, keep, type CacheScope } from './cache';
import { gangToken, runKey, said, SINGLE, statusToken, type Env } from './env';
import { commandEnv, type Generation } from './environments';
import { classOf, itemKey, peakShareOf } from './estimates';
import { costOf, Placement, ranksOf, type Load } from './placement';
import { instanceOf } from './container';
import { Runs, type RunEnd } from './runs';
import type { Input, VesselSpec } from './vessel';

export type Phase = JobStatus['phase'];

/** What the job keeps of its spec: everything but its items (in the `tasks` table), its env (under `env`) and whether
 *  it is open (under `open`). */
/** The job's spec as it keeps it: its items are its tasks, its env its own key, its openness its own. */
const KeptSchema = v.omit(JobSpecSchema, ['items', 'env', 'open']);

export type Kept = v.InferOutput<typeof KeptSchema>;

/** A task the vessel should run: its index, attempt, argv and environment. */
export interface Claim {
  readonly index: number;
  readonly attempt: number;
  readonly argv: readonly string[];
  readonly env: Record<string, string>;
  /** The names of the secrets in `env`, whose values the vessel masks in the task's log. */
  readonly secrets: readonly string[];
  /** A second run of a straggler: its answer is kept only if it lands first. */
  readonly duplicate: boolean;
  /** This vessel's rank in the task's gang, for a gang task. */
  readonly gang?: Gang;
  /** A recall preempted the task before, so its earlier attempt may have kept its artifacts for this one
   *  (`ArmadaVessel.kept`): only then does the vessel read R2 for them. */
  readonly resume?: boolean;
  /** The inputs its container takes before it starts, in a job that takes them by task (`JobSpec.inputsAt`). */
  readonly inputs?: readonly Input[];
}

/** A rank's part in a gang: the vessel of each rank, in rank order, and the attempt's token its relay presents to the
 *  ranks' hubs through the Worker at `origin` (`gangToken`, `ArmadaHub`). */
export interface Gang {
  readonly rank: number;
  readonly job: string;
  readonly vessels: readonly string[];
  readonly origin: string;
  readonly token: string;
}

/** How long a vessel waits before it asks again: a rank for its gang to form, or one in a packing job for a run of its
 *  full pool to end. */
const WAIT_MS = 1_000;

/** The name of a job's `number`th vessel. */
const vesselName = (number: number): string => `v${String(number)}`;

/** A name a job gives its vessels (`vesselName`), or an earlier Worker gave a replacement, `r` and its number. */
export const VESSEL_NAME = /^[vr][1-9]\d*$/u;

/** What a job owes once it is done (`settleUp`): its close to the fleet, its environment's use to the registry, and
 *  its hold on its bundle to the task registry. */
export type Owed = 'closed' | 'used' | 'unpinned';

/** The states of a vessel that is alive: waiting for the fleet, starting, or taking tasks. */
const ALIVE = `('waiting', 'booting', 'working')`;

/** The states a task is open in: not yet run, a gang gathering its ranks, running, or its answer landing. */
const OPEN = `state IN ('queued', 'forming', 'running', 'landing')`;

/** The containers a task needs at once, as an SQL expression on its row. */
const RANKS = ranksOf('item');

/** What each run of a task `t` spends of its job's budget, as an SQL expression. */
const COST = costOf('t.item');

/** An SQL condition on a task's row: one run of it fits `afford`, what its job's budget leaves; any does with none. */
const affords = (afford: number | null): string => afford === null ? 'TRUE' : `${costOf('item')} <= ${String(afford)}`;

/** The containers the open tasks need at once. */
const NEEDED = `SELECT COALESCE(SUM(${RANKS}), 0) AS n FROM tasks WHERE ${OPEN}`;

/** The most containers an open task needs at once, or 1 for a job with none: the containers the job must hold at once
 *  to run it. */
const WIDEST = `SELECT COALESCE(MAX(${RANKS}), 1) AS n FROM tasks WHERE ${OPEN}`;

/** Why a gang of `world` ranks of `size` can never run on a fleet of `cap` vCPUs, or null when it fits. */
export function fleetRefusal(items: readonly Task[], size: Size, cap: number): string | null {
  const world = Math.max(1, ...items.map((task) => gangOf(task.item)));
  const vcpus = world * SIZES[size].vcpus;

  return vcpus <= cap ? null : `a gang of ${String(world)} ${size} containers needs ${String(vcpus)} vCPUs at once, more than this deployment's fleet of ${String(cap)}`;
}

const WATCHDOG_MS = 15_000;

/** A vessel that has not been heard from in this long, while booting or working, is lost. */
export const SILENT_MS = { waiting: 60 * 60_000, booting: 8 * 60_000, working: 4 * 60_000 } as const;

/** One run of a task: its index, which attempt it is, and whether it is a copy of a run already going. */
interface Attempt {
  readonly index: number;
  readonly attempt: number;
  readonly duplicate: boolean;
}

/** Vessels lost under a task that a job replaces before it stops replacing them. One lost before it took any task
 *  was lost to its container's start, which says nothing of the job's tasks: those are replaced apart, as many as the
 *  job's pool and at least as many as these (`vesselFailed`). */
const REPLACEMENTS = 8;

/** How long a job holds back the place of a container that started on a host of another CPU than its own
 *  (`JobSpec.cpu`) before it starts another there: this after the first in a row, twice as long after each next, up to
 *  MISPLACED_MAX_MS. The platform places containers by region alone, and while the account is full it may place one
 *  after another on such hosts (2026-10-30: 64 of a job's 166 starts on AMD 25/1, and every one of a job's 24 just
 *  after a deploy), so a place refilled at once only churns, and a job that gave its places up ended for want of a
 *  host it would have had minutes later. */
const MISPLACED_MS = 30_000;

/** The longest a job holds a misplaced container's place back (`MISPLACED_MS`). */
const MISPLACED_MAX_MS = 8 * 60_000;

/** A job's places held back after starts on hosts of another CPU (`MISPLACED_MS`): how many, until when, and the host
 *  the last of them started on. It stays, its time up, until a container boots on the job's CPU. */
interface Held {
  readonly places: number;
  readonly until: number;
  readonly host: Host;
}

/** The places a job holds back after starts on hosts of another CPU than its own, none once their time is up. */
async function heldBack(storage: DurableObjectStorage): Promise<number> {
  const held = await storage.get<Held>('heldBack');

  return held !== undefined && held.until > Date.now() ? held.places : 0;
}

/** How long a job of named CPUs (`JobSpec.cpu`) waits, with no container working, for one to start on a host of
 *  them before it ends (`CpuUnavailable`): the platform places containers by region alone, so a pin no host meets
 *  is only waited on (2026-11-02: a lane's probes pinned to AMD 26/17 waited 16 minutes and more while every start
 *  landed on 25/17). */
const PIN_WAIT_MS = MISPLACED_MAX_MS;

/** Whether a job's failed pin, its window opened at `since`, is no failure to end it for (`ArmadaJob.alarm`): its last
 *  misplaced start older than PIN_WAIT_MS, or the fleet with no room for one of its containers while none of its own
 *  starts (`starting`: its vessels granted and booting, which room() does not count) — a wait for the fleet, its
 *  window then started again from now; or its pin state changed while the fleet was asked (a container booted on its
 *  CPU, or one works), which the room's answer let in. A function of the module, not a method, so the Worker's
 *  declarations, its contract, stay as they were. */
async function pinWaitRestarted(env: Env, storage: DurableObjectStorage, { spec, since, last, starting, working }: {
  readonly spec: Kept; readonly since: number; readonly last: number | undefined; readonly starting: () => boolean; readonly working: () => boolean;
}): Promise<boolean> {
  const room = await env.FLEET.getByName(SINGLE).room((await storage.get<string>('id')) ?? '', SIZES[spec.recipe.size].vcpus, spec.priority);

  if ((await storage.get<number>('misplacedSince')) !== since || working()) return true;

  if ((room >= 1 || starting()) && last !== undefined && Date.now() - last < PIN_WAIT_MS) return false;
  await storage.put('misplacedSince', Date.now());

  return true;
}

/** Why a job of CPUs `cpu` held its places back, where it did when it ended: since a container last booted on its CPU,
 *  its containers started on hosts of another (`heldBack`). */
async function misplacedFor(storage: DurableObjectStorage, cpu: readonly Cpu[] | undefined): Promise<string> {
  const held = await storage.get<Held>('heldBack');

  if (held === undefined || cpu === undefined) return '';

  return `, its containers starting on hosts of another CPU than ${cpuLabel(cpu)} since one last booted on its own, the last on ${hostLabel(held.host)}`;
}

/** A task the infrastructure failed this many times is reported failed, not queued again. At two, a Dew CI run of 224
 *  tasks failed two of them, in which 24 of its 158 containers had stopped under their tasks. Only a loss of its own
 *  counts (`LOSS_WINDOW_MS`). */
const INFRA_ATTEMPTS = 3;

/** A task's container lost within this long after another vessel of the job was lost under other tasks was lost with
 *  the platform's, not its own: it is queued again at no cost to its INFRA_ATTEMPTS, and the job's deadline bounds it.
 *  On 2026-10-15 a Dew CI run lost 30 of its 97 containers under their tasks in 25 minutes ("Network connection lost",
 *  on both CPU models, three at the same millisecond), at most 196 s apart, while the run before it lost none; one of
 *  its tasks was lost three times and reported failed. */
const LOSS_WINDOW_MS = 10 * 60_000;

/** A loss of a vessel under tasks: when, and every task it ran then (`LOSS_WINDOW_MS`). */
interface Loss {
  readonly at: number;
  readonly tasks: readonly number[];
}

/** A running task older than this, and than STRAGGLER_WEIGHTS times its weight, is a straggler an idle vessel may
 *  repeat. In Dew's CI a task ran up to 3.2 times its weight, at random rather than by container. */
const STRAGGLER_MS = 30_000;

const STRAGGLER_WEIGHTS = 1.5;

/** How far ahead an idle vessel looks for a task about to become a straggler, which it stays for rather than retire:
 *  vessels retired as the queue emptied, before any task was old enough to repeat, so none was ever repeated. */
const STANDBY_MS = 60_000;


/** Whether a job packs its tasks into its containers by their measured use: in `efficient` mode, unless it fixed its
 *  slots. */
const packs = (spec: Pick<Kept, 'mode' | 'slots' | 'fresh'>): boolean => spec.mode === 'efficient' && spec.slots === 1 && !spec.fresh;

/** A gang rank's states before its vessel acknowledged its launch (`started`): its state says so, whichever Worker
 *  stored it. */
const UNLAUNCHED = `('ready', 'starting')`;

/** A formed gang still launching, as an SQL condition on its task `t`: every rank joined and was handed its claim at
 *  the task's `started`, and one has not launched yet. */
const LAUNCHING = `t.state = 'running' AND EXISTS (SELECT 1 FROM members m WHERE m.idx = t.idx AND m.state IN ${UNLAUNCHED})`;

/** Where a task's green answer waits while its other copy may still end red (`complete`, `release`). */
const heldKey = (index: number) => `held/${String(index)}`;

/** The cache lookups a job makes at once. */
const CACHE_READS = 32;

export class ArmadaJob extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;

  private readonly runs = new Runs(this.ctx.storage.sql);

  /** How its tasks are packed into its containers, in efficient mode (`placement.ts`). */
  private readonly placement = new Placement(this.ctx.storage.sql, peakShareOf(this.env));

  /** The tasks whose cache read this object is making now (`answerFromCache`). */
  private readonly looking = new Set<number>();

  /** The runs whose artifacts the job takes (`create`'s `inputs`), once a claim read them. */
  private inputRuns: readonly Input[] | undefined;

  /** The job's status token (`statusToken`), derived once an object: claims made at once all wait on the one. */
  private token: Promise<string> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The whole schema, once per object: created for a new job's, and an earlier Worker's tables get the columns
    // they are missing (dup for copies, slot/dup_slot for slots, the events' landing time).
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tasks (idx INTEGER PRIMARY KEY, item TEXT NOT NULL, weight REAL NOT NULL, state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, infra INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0,
      vessel TEXT, started INTEGER, dup TEXT)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, outcome TEXT NOT NULL, at INTEGER)');
    // A task's last outcome read by its index (`fileOf`, `taskStatus`) through an index, not a scan of every event:
    // a train's CI reads each of its thousands of tasks' artifacts so, one object answering them in turn (Dew
    // 2026-11-17: 5487 reads of a 3532-task job each scanned its whole log, the collection slowed eightfold and one
    // read went five minutes unanswered).
    this.sql.exec(`CREATE INDEX IF NOT EXISTS events_by_task ON events (json_extract(outcome, '$.index'), seq)`);
    // Each run whose answer a vessel gave, by its task, attempt, vessel and slot: counted on its vessel once.
    this.sql.exec('CREATE TABLE IF NOT EXISTS answered (run TEXT PRIMARY KEY)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS vessels (name TEXT PRIMARY KEY, state TEXT NOT NULL, tasks INTEGER NOT NULL DEFAULT 0,
      boot_ms INTEGER, busy_ms INTEGER NOT NULL DEFAULT 0, error TEXT, beat INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS members (idx INTEGER NOT NULL, rank INTEGER NOT NULL, vessel TEXT NOT NULL, state TEXT NOT NULL,
      outcome TEXT, PRIMARY KEY (idx, rank))`);
    // The vessels staying, each until a time, for a task about to become a straggler (`claim`).
    this.sql.exec('CREATE TABLE IF NOT EXISTS standby (vessel TEXT PRIMARY KEY, until INTEGER NOT NULL)');
    const tasks = this.sql.exec<{ name: string }>('PRAGMA table_info(tasks)').toArray().map((column) => column.name);

    for (const column of ['dup', 'slot', 'dup_slot', 'preempted']) {
      if (!tasks.includes(column)) this.sql.exec(`ALTER TABLE tasks ADD COLUMN ${column} INTEGER`);
    }

    if (!this.sql.exec<{ name: string }>('PRAGMA table_info(events)').toArray().some((column) => column.name === 'at')) this.sql.exec('ALTER TABLE events ADD COLUMN at INTEGER');

    const vessels = this.sql.exec<{ name: string }>('PRAGMA table_info(vessels)').toArray().map((column) => column.name);

    if (!vessels.includes('boot')) this.sql.exec('ALTER TABLE vessels ADD COLUMN boot TEXT');

    // Whether the vessel was ever handed a run (`ran`), which a fresh job's vessel takes once.
    if (!vessels.includes('handed')) this.sql.exec('ALTER TABLE vessels ADD COLUMN handed INTEGER');

    // The widest gang the fleet holds room for while it holds the vessel (`VesselSpec.reserve`); null for an earlier
    // Worker's vessel, which takes any.
    if (!vessels.includes('ranks')) this.sql.exec('ALTER TABLE vessels ADD COLUMN ranks INTEGER');
  }

  /** Job `id` of `spec`, made at `origin`, whose containers each take `inputs`, as `inputsOf` read them. */
  async create(id: string, spec: JobSpec, origin = '', inputs: readonly Input[] = []): Promise<void> {
    if (await this.ctx.storage.get('spec')) throw new Error(`job ${id} exists`);
    const { items, env, open, ...kept } = spec;
    const key = await environmentKey(spec.recipe, spec.cpu);

    await this.insert(items, kept, key, await lineageKey(spec.recipe, spec.cpu));
    await this.ctx.storage.put({ id, spec: kept satisfies Kept, env, open, origin, recorded: true, phase: 'preparing' satisfies Phase, key, createdAt: Date.now(), problems: [], replaced: 0, inputs });
    // Counted open before it can run, so its conclusion, which counts it closed, comes after.
    await this.env.FLEET.getByName(SINGLE).opened(id);
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Its following client renews its lease (`JobSpec.lease`): whether the job still runs to hold one. */
  async renew(): Promise<boolean> {
    const phase = await this.ctx.storage.get<Phase>('phase');

    if (phase === undefined || phase === 'done') return false;
    await this.ctx.storage.put('renewed', Date.now());

    return true;
  }

  /** A task's one outcome, onto the stream with when it landed. */
  private append(outcome: Outcome): void {
    this.sql.exec('INSERT INTO events (outcome, at) VALUES (?, ?)', JSON.stringify(outcome), Date.now());
  }

  /** The new tasks, each with its class and item key on environment `key`, and its class on the environment's
   *  `lineage` (`lineageKey`); their indexes. */
  private async insert(items: readonly Task[], spec: Pick<Kept, 'run'>, key: string, lineage: string): Promise<number[]> {
    const keys = await Promise.all(items.map(async (task) => await itemKey(task)));
    const first = this.count('1 = 1');

    for (const [at, task] of items.entries()) this.sql.exec('INSERT INTO tasks (idx, item, weight, state) VALUES (?, ?, ?, ?)', first + at, JSON.stringify(task), weightOf(task.item), 'queued');
    this.placement.add(items.map((task, at) => ({ index: first + at, class: classOf(spec, task, key), lineage: classOf(spec, task, `lineage ${lineage}`), item: keys[at] ?? '' })));

    return items.map((_, at) => first + at);
  }

  /** More items for an open job, and the vessels they need; or why the job refuses them. */
  async add(items: readonly Task[]): Promise<string | null> {
    const spec = await this.spec();

    if (spec === undefined || (await this.ctx.storage.get<boolean>('open')) !== true || (await this.ctx.storage.get<Phase>('phase')) === 'done') return 'the job takes no more items';

    const refused = refusal(spec.run, items, spec) ?? fleetRefusal(items, spec.recipe.size, Number(this.env.FLEET_VCPUS))
      ?? (this.count('1 = 1') + items.length > MAX_TASKS ? `a job takes at most ${String(MAX_TASKS)} items` : null);

    if (refused !== null) return refused;
    const added = await this.insert(items, spec, (await this.ctx.storage.get<string>('key')) ?? '', await lineageKey(spec.recipe, spec.cpu));

    await this.answerFromCache(spec, added);
    await this.look(spec);
    await this.grow();
    await this.settle();

    return null;
  }

  /** No more items: the job settles once its queue drains. */
  async close(): Promise<void> {
    await this.ctx.storage.put('open', false);
    await this.settle();
  }

  /** Each task's item, in order, as the JSON `{"items": [...]}`: a JSON value is too deep a type for an RPC's. */
  async items(): Promise<string> {
    return JSON.stringify({ items: this.sql.exec<{ item: string }>('SELECT item FROM tasks ORDER BY idx').toArray().map((row) => v.parse(TaskSchema, JSON.parse(row.item)).item) });
  }

  /** The job's spec, read through its schema: one an earlier Worker stored lacks the fields added since, which take
   *  their defaults. One stored before its env had a key of its own holds the env, which moves there while the job
   *  runs and is gone once it is done. */
  private async spec(): Promise<Kept | undefined> {
    const stored = await this.ctx.storage.get<Kept & { readonly env?: Record<string, string>; readonly mode?: Kept['mode'] }>('spec');

    if (stored === undefined) return undefined;
    // A job an earlier Worker stored ran one task a container, and keeps that layout to its end.
    const kept = { ...v.parse(KeptSchema, stored), mode: stored.mode ?? 'fast' };

    if (stored.env === undefined) return kept;

    if ((await this.ctx.storage.get<Phase>('phase')) !== 'done') await this.ctx.storage.put('env', stored.env);
    await this.ctx.storage.put('spec', kept);

    return kept;
  }

  override async alarm(): Promise<void> {
    const spec = await this.spec();
    const phase = await this.ctx.storage.get<Phase>('phase');

    if (spec === undefined || phase === undefined) return;

    if (phase === 'done') return await this.settleUp();
    this.requeueUnread();

    const { deadline } = spec;

    if (deadline !== null && Date.now() - ((await this.ctx.storage.get<number>('createdAt')) ?? 0) >= deadline * 1000) {
      // Its unplaced tasks ended for want of capacity where its containers still waited for the fleet; a running task
      // ran its code that long.
      const waiting = this.waitingFor(spec) + await misplacedFor(this.ctx.storage, spec.cpu);

      return await this.cancel(`JobDeadlineExceeded: the job did not finish within ${String(deadline)} s${waiting}`, 'lost', waiting === '' ? 'none' : 'unplaced');
    }

    // A pin no host met for PIN_WAIT_MS, while no container of the job works, ends it rather than waits on it: counted
    // only while its starts keep landing on other hosts, the last within PIN_WAIT_MS, and the fleet has room for one of
    // its containers. A job waiting for the fleet's capacity waits on that, to its deadline, its window started again
    // (Dew, 2026-11-16: a job whose containers train CI recalled waited 8 minutes for room after one 25/1 start, and
    // its 108 tasks ended as CpuUnavailable).
    const since = await this.ctx.storage.get<number>('misplacedSince');
    const held = await this.ctx.storage.get<Held>('heldBack');
    const last = (await this.ctx.storage.get<number>('misplacedLast')) ?? since;

    if (spec.cpu !== undefined && since !== undefined && held !== undefined && Date.now() - since >= PIN_WAIT_MS && this.sql.exec("SELECT 1 AS n FROM vessels WHERE state = 'working'").toArray().length === 0
      && !(await pinWaitRestarted(this.env, this.ctx.storage, {
        spec, since, last,
        starting: () => this.sql.exec("SELECT 1 AS n FROM vessels WHERE state = 'booting'").toArray().length > 0,
        working: () => this.sql.exec("SELECT 1 AS n FROM vessels WHERE state = 'working'").toArray().length > 0,
      }))) {
      return await this.cancel(`CpuUnavailable: no container of the job started on a host of ${cpuLabel(spec.cpu)} in ${String(PIN_WAIT_MS / 60_000)} min, the platform placing containers by region alone; the last started on ${hostLabel(held.host)}`, 'lost', 'unplaced');
    }

    // A client that follows the job renews its lease while it lives (#50); one made, and not since renewed, counts from
    // then. It is silent only while the object could hear it: a watchdog later than a renewal past its due found the
    // object not running, as a storage failure that reset it and hung its next instance for minutes left it, and the
    // renewals sent meanwhile were lost, not withheld, so its silence counts again from then. A hibernated object keeps
    // its watchdog's time.
    if (spec.lease) {
      const now = Date.now();
      const created = (await this.ctx.storage.get<number>('createdAt')) ?? 0;
      // The first watchdog is due at the job's creation.
      const watched = (await this.ctx.storage.get<number>('watched')) ?? created;

      if (now - watched > WATCHDOG_MS + JOB_RENEWAL_SECONDS * 1000) await this.ctx.storage.put('recovered', now);
      const renewed = (await this.ctx.storage.get<number>('renewed')) ?? created;

      if (now - Math.max(renewed, (await this.ctx.storage.get<number>('recovered')) ?? 0) > JOB_LEASE_SECONDS * 1000) {
        return await this.cancel(`its client went away: it renewed no lease in ${String(JOB_LEASE_SECONDS)} s`, 'cancelled');
      }
    }

    if (phase === 'running') {
      await this.watchGangs(spec);

      if ((await this.ctx.storage.get<Phase>('phase')) !== 'done') await this.watch();
      // The queue and what it needs change between alarms: estimates come in, and tasks land or are lost.
      await this.look(spec);
      await this.grow();
      await this.send();
    }

    if ((await this.ctx.storage.get<Generation>('environment')) === undefined) await this.awaitEnvironment(spec);

    if ((await this.ctx.storage.get<Phase>('phase')) !== 'done') await this.schedule(spec);
    // The watchdog ran to its end: when the next comes, the object has been running since (`alarm`, a lease).
    await this.ctx.storage.put('watched', Date.now());
  }

  /** Watch at most every 15 seconds, sooner for a job or gang's own deadline. Claims only move an alarm earlier,
   *  never let a heartbeat defer a deadline. */
  private async schedule(spec: Kept, sooner = false): Promise<void> {
    const now = Date.now();
    const created = (await this.ctx.storage.get<number>('createdAt')) ?? now;
    const began = (await this.ctx.storage.get<number>('startedAt')) ?? now;

    const formed = this.sql.exec<{ since: number | null }>(`SELECT MIN(COALESCE(t.started, ?)) AS since FROM tasks t WHERE ${LAUNCHING}`, began).one().since;

    // A pin no host met ends the job at PIN_WAIT_MS from the first misplaced start (`alarm`), once.
    const since = spec.cpu === undefined ? undefined : await this.ctx.storage.get<number>('misplacedSince');
    const pinned = since === undefined || since + PIN_WAIT_MS <= now ? Infinity : since + PIN_WAIT_MS;

    const next = Math.min(now + WATCHDOG_MS, spec.deadline === null ? Infinity : created + spec.deadline * 1000,
      formed === null ? Infinity : formed + (spec.gangStartTimeout ?? GANG_START_SECONDS) * 1000, pinned,
      sooner ? (await this.ctx.storage.getAlarm()) ?? Infinity : Infinity);

    await this.ctx.storage.setAlarm(Math.max(now, next));
  }

  /** The job's environment, once it is ready: before the job's first vessel, and again after the snapshot its vessels
   *  started from was lost (`vesselFailed`). */
  private async awaitEnvironment(spec: Kept): Promise<void> {
    if ((await this.ctx.storage.get<Phase>('phase')) === 'done') return;
    const key = (await this.ctx.storage.get<string>('key')) ?? '';
    const made = { made: (await this.ctx.storage.get<number>('createdAt')) ?? Date.now() };
    const readiness = await this.env.ENVIRONMENTS.getByName(SINGLE).ensure(key, spec.recipe, spec.commit ?? null, spec.cpu === undefined ? made : { ...made, cpu: spec.cpu });
    const phase = await this.ctx.storage.get<Phase>('phase');

    if (phase === 'done' || (await this.ctx.storage.get<Generation>('environment')) !== undefined) return;

    if (readiness.kind === 'failed') return await this.cancel(`the environment ${key.slice(0, 12)} could not be prepared: ${readiness.reason}`, 'lost');

    if (readiness.kind === 'preparing') return;

    if (spec.commit !== undefined && spec.commit.base !== 'root' && spec.commit.base !== readiness.generation.sha) {
      return await this.cancel(`the environment was rebuilt from ${String(readiness.generation.sha).slice(0, 10)} after this job was packed against ${spec.commit.base.slice(0, 10)}; run again`, 'lost');
    }

    if (phase === 'preparing') {
      await this.answerFromCache(spec, this.sql.exec<{ idx: number }>(`SELECT idx FROM tasks WHERE state = 'queued' AND attempts = 0`).toArray().map((row) => row.idx));

      if ((await this.ctx.storage.get<Phase>('phase')) !== 'preparing') return;
      await this.ctx.storage.put({ phase: 'running' satisfies Phase, startedAt: Date.now() });
    }

    await this.ctx.storage.put('environment', readiness.generation);
    await this.look(spec);
    await this.grow();
    await this.settle();
  }

  /** Each task not looked up yet given what its class's store holds of it (`Placement.look`): only a job that packs its
   *  tasks looks. */
  private async look(spec: Kept): Promise<void> {
    if (packs(spec)) await this.placement.look(this.env.ESTIMATES);
  }

  /** What the job's runs used, delivered to their classes' stores (`Placement.flush`). */
  private async send(): Promise<void> {
    await this.placement.flush(this.env.ESTIMATES);
  }

  /**
   * Answers each of `indexes` the job's cache holds, with nothing run: its output is read where it is cached, and its
   * outcome says `cached`. Each task is reserved (`checking`) before the first read, so no vessel claims one whose
   * output a copy could overwrite; a miss, or a read that fails, gives it back to the queue.
   */
  private async answerFromCache(spec: Kept, indexes: readonly number[]): Promise<void> {
    if (spec.cache === undefined || spec.run.kind !== 'task' || spec.run.bundle === undefined) return;

    const reserved = indexes.flatMap((index) => this.sql.exec<{ idx: number; item: string }>(
      `UPDATE tasks SET state = 'checking' WHERE idx = ? AND state = 'queued' AND attempts = 0 RETURNING idx, item`, index,
    ).toArray());

    for (const row of reserved) this.looking.add(row.idx);
    const { bundle, id: task } = spec.run;
    const scope: CacheScope = { bundle, task, environment: (await this.ctx.storage.get<string>('key')) ?? '' };

    for (let from = 0; from < reserved.length; from += CACHE_READS) {
      await Promise.all(reserved.slice(from, from + CACHE_READS).map(async (row) => {
        const index = row.idx;

        const answered = await answer(this.env.ARTIFACTS, scope, index, v.parse(TaskSchema, JSON.parse(row.item)).item);

        this.looking.delete(index);

        if (answered === null) {
          this.sql.exec(`UPDATE tasks SET state = 'queued' WHERE idx = ? AND state = 'checking'`, index);

          return;
        }

        const landed = this.sql.exec<{ idx: number }>(`UPDATE tasks SET state = 'exited' WHERE idx = ? AND state = 'checking' RETURNING idx`, index).toArray();

        if (landed.length === 0) return;
        // Where its output is read from is kept before the outcome a client can read lands.
        await this.ctx.storage.put(`cached:${String(index)}`, answered.key);
        this.append(answered.outcome);
      }));
    }
  }

  /** Each task's kept artifacts, for a job that takes them as its inputs (`JobSpec.inputs`), in task order, and whether
   *  the job has ended, so no more can come; null for a job this object never made. */
  async artifacts(): Promise<{ readonly ended: boolean; readonly runs: readonly Input[] } | null> {
    const id = await this.ctx.storage.get<string>('id');

    if (id === undefined) return null;
    const kept = new Map<number, Outcome>();

    for (const row of this.sql.exec<{ outcome: string }>('SELECT outcome FROM events ORDER BY seq').toArray()) {
      const outcome = v.parse(OutcomeSchema, JSON.parse(row.outcome));

      kept.set(outcome.index, outcome);
    }

    const runs = [...kept.values()].filter((outcome) => outcome.artifacts === true).toSorted((left, right) => left.index - right.index)
      .map((outcome) => ({ job: id, index: outcome.index, key: runKey(id, outcome.index, outcome, 'artifacts') }));

    return { ended: (await this.ctx.storage.get<Phase>('phase')) === 'done', runs };
  }

  /** Where task `index`'s `leaf` file is read from: the cached output, for a task answered from the cache; else the
   *  files of its kept run, the run its outcome names, or none for a task with no outcome yet. An output its outcome
   *  carries alone (`Outcome.inline`) is that text; a log its job did not keep (`JobSpec.logs`) is none. */
  async fileOf(index: number, leaf: 'output' | 'log' | 'artifacts'): Promise<{ readonly key: string } | { readonly inline: string } | null> {
    const cached = leaf === 'output' ? await this.ctx.storage.get<string>(`cached:${String(index)}`) : undefined;

    if (cached !== undefined) return { key: cached };
    const id = (await this.ctx.storage.get<string>('id')) ?? '';
    const [last] = this.sql.exec<{ outcome: string }>(`SELECT outcome FROM events WHERE json_extract(outcome, '$.index') = ? ORDER BY seq DESC LIMIT 1`, index).toArray();

    if (last === undefined) return null;
    const outcome = v.parse(OutcomeSchema, JSON.parse(last.outcome));

    // No output kept (a gang's rank's other than 0's) is none; one its outcome carries alone is that text.
    if (leaf === 'output' && !outcome.output) return null;

    if (leaf === 'output' && outcome.inline === true) return outcome.value === undefined ? null : { inline: outcome.value };

    return leaf === 'log' && outcome.log === false ? null : { key: runKey(id, index, outcome, leaf) };
  }

  /** Tasks reserved for a cache read this object is not making: one an earlier start of it was, cut off. They go back
   *  to the queue, since no copy of theirs can still land. */
  private requeueUnread(): void {
    for (const row of this.sql.exec<{ idx: number }>(`SELECT idx FROM tasks WHERE state = 'checking'`).toArray()) {
      if (!this.looking.has(row.idx)) this.sql.exec(`UPDATE tasks SET state = 'queued' WHERE idx = ?`, row.idx);
    }
  }

  /** Vessels for the tasks not yet done, up to the pool, beside those still alive. */
  private async grow(): Promise<void> {
    const spec = await this.spec();
    const ready = async (): Promise<boolean> => (await this.ctx.storage.get<Generation>('environment')) !== undefined && (await this.ctx.storage.get<Phase>('phase')) === 'running';

    if (spec === undefined || !(await ready())) return;
    // Asked first: the fleet's answer lets other calls in, so the vessels are counted and named after it.
    await this.askRoom(spec);
    const generation = await this.ctx.storage.get<Generation>('environment');

    if (generation === undefined || !(await ready())) return;
    const alive = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM vessels WHERE state IN ${ALIVE}`).one()['n']);
    const named = Number(this.sql.exec('SELECT COUNT(*) AS n FROM vessels').one()['n']);
    const wanted = await this.wanted(spec) - alive;
    const names = Array.from({ length: Math.max(0, wanted) }, (_, index) => vesselName(named + index + 1));

    const widest = Number(this.sql.exec(WIDEST).one()['n']);

    for (const name of names) this.sql.exec('INSERT INTO vessels (name, state, beat, ranks) VALUES (?, ?, ?, ?)', name, 'waiting', Date.now(), widest);
    await Promise.all(names.map(async (name) => await this.launch(spec, generation, name)));
  }

  /** The vessels granted, booting or working, but `besides`. */
  private granted(besides = ''): number {
    return Number(this.sql.exec(`SELECT COUNT(*) AS n FROM vessels WHERE state IN ('booting', 'working') AND name != ?`, besides).one()['n']);
  }

  /** The room the fleet could grant the job now (`ArmadaFleet.room`), read while it needs more vessels than it has
   *  granted, and kept for `wanted`. */
  private async askRoom(spec: Kept): Promise<void> {
    if (await this.needed(spec) <= this.granted()) return;
    const room = await this.env.FLEET.getByName(SINGLE).room((await this.ctx.storage.get<string>('id')) ?? '', SIZES[spec.recipe.size].vcpus, spec.priority);

    await this.ctx.storage.put('room', room);
  }

  /** The vessels the job keeps at once: those its open tasks need (`needed`), and of them no more waiting for the fleet
   *  than the fleet could grant it when last asked (`askRoom`), one at least, which asks for the rest as room comes
   *  free. Each vessel waiting asks the fleet twice a minute, so a full fleet's line of every vessel each job could use
   *  overloaded it (2026-10-30: 690 for 12 jobs). A waiting vessel's own ask counts the vessels ahead of it, `besides`
   *  it (`moved`). */
  private async wanted(spec: Kept, besides = ''): Promise<number> {
    return Math.min(await this.needed(spec), this.granted(besides) + Math.max(1, (await this.ctx.storage.get<number>('room')) ?? Infinity));
  }

  /** The most vessels the job may hold at once: its pool, less a place for each vessel it lost past its replacements
   *  (`vesselFailed`). */
  private async capacity(spec: Kept): Promise<number> {
    return spec.pool - ((await this.ctx.storage.get<number>('forfeited')) ?? 0);
  }

  /** The vessels the open tasks the budget runs (`admitted`) need at once, with a lane for each hedged copy, which runs
   *  on another container than its first (a gang is never hedged), up to what the job may hold (`capacity`) less the
   *  places it holds back after starts on another CPU (`heldBack`): one each
   *  (a gang's each rank) over the slots a fixed container carries; packing, as many as their estimates fill
   *  (`Placement.containers`). */
  private async needed(spec: Kept): Promise<number> {
    const admitted = this.admitted(spec);
    const hedged = Math.min(spec.hedge, this.count(`${OPEN} AND json_type(item, '$.item.gang') IS NOT 'integer'`));

    const containers = packs(spec) ? this.placement.containers(spec.recipe.size, { pool: spec.pool, hedged, only: admitted?.tasks ?? null })
      : Math.min(spec.pool, Math.ceil(((admitted?.ranks ?? Number(this.sql.exec(NEEDED).one()['n'])) + hedged) / spec.slots));

    const kept = Math.min(containers, await this.capacity(spec));
    // Its last place held back no longer than the first hold (MISPLACED_MS) after its latest such start, however many
    // came in a row: a job of one container holding it for minutes only waits, the platform's placing beyond it (Main,
    // 2026-11-16: a pool of one could hold its only place back for 480 s).
    const last = (await this.ctx.storage.get<number>('misplacedLast')) ?? 0;
    const least = Date.now() - last < MISPLACED_MS ? 0 : Math.min(kept, 1);

    return Math.max(least, kept - await heldBack(this.ctx.storage));
  }

  /** The open tasks a budget runs at once, and their ranks: those started, and the queued ones, heaviest first, whose
   *  cost fits what they leave, as vessels take them (`next`); null for a job with no budget, which runs every one. */
  private admitted(spec: Kept): { readonly tasks: number[]; readonly ranks: number } | null {
    if (spec.budget === undefined) return null;

    const open = this.sql.exec<{ idx: number; state: string; ranks: number; cost: number }>(
      `SELECT idx, state, ${RANKS} AS ranks, ${costOf('item')} AS cost FROM tasks WHERE ${OPEN} ORDER BY state = 'queued', weight DESC, idx`,
    ).toArray();

    const tasks: number[] = [];
    let left = spec.budget;
    let ranks = 0;

    for (const task of open) {
      if (task.state === 'queued' && task.cost * task.ranks > left) continue;

      left -= task.cost * task.ranks;
      tasks.push(task.idx);
      ranks += task.ranks;
    }

    return { tasks, ranks };
  }

  private async launch(spec: Kept, generation: Generation, name: string): Promise<void> {
    const id = (await this.ctx.storage.get<string>('id')) ?? '';

    const vessel: VesselSpec = {
      jobId: id, name, snapshot: generation.snapshot.id, instance: instanceOf(spec.recipe.size), vcpus: SIZES[spec.recipe.size].vcpus,
      workdir: workdirOf(spec.recipe), commit: spec.commit === undefined || spec.recipe.repo === undefined ? null : { ...spec.commit, project: spec.recipe.repo.project, history: spec.recipe.repo.history },
      tmpfs: spec.tmpfs, files: spec.files, bundle: spec.run.kind === 'task' ? spec.run.bundle ?? null : null,
      runtime: spec.run.kind === 'task' ? spec.run.runtime : 'node', output: spec.output, timeout: spec.timeout,
      slots: spec.slots, pack: packs(spec),
      // Every slot's cap leaves the container's own memory (`tasksMemoryOf`): a task that fills its slot is killed in its
      // group, a red, where one that filled the whole container killed its exec and its runner beside it, the vessel
      // lost and the task run again on the next (Dew 2026-11-16: 9 of a job's 12 tasks lost 64 vessels in 3.7 h).
      slotMemoryBytes: Math.floor(tasksMemoryOf(spec.recipe.size) / spec.slots),
      reserve: Number(this.sql.exec('SELECT ranks FROM vessels WHERE name = ?', name).one()['ranks']) * SIZES[spec.recipe.size].vcpus,
      deadlineAt: spec.deadline === null ? null : ((await this.ctx.storage.get<number>('createdAt')) ?? Date.now()) + spec.deadline * 1000,
      cpu: spec.cpu,
      priority: spec.priority,
      // A job that takes its inputs by task has each claim carry its own (`claimOf`).
      inputs: spec.inputsAt === 'task' ? [] : await this.ctx.storage.get<readonly Input[]>('inputs'),
      logs: spec.logs,
    };

    try {
      await this.env.VESSEL.getByName(`${id}/${name}`).begin(vessel);
    } catch (cause) {
      await this.vesselFailed(name, `could not start: ${said({ cause })}`);
    }
  }

  private count(where: string): number {
    return Number(this.sql.exec(`SELECT COUNT(*) AS n FROM tasks WHERE ${where}`).one()['n']);
  }

  private beat(name: string, state?: VesselRow['state']): void {
    if (state === undefined) this.sql.exec('UPDATE vessels SET beat = ? WHERE name = ?', Date.now(), name);
    else this.sql.exec('UPDATE vessels SET beat = ?, state = ? WHERE name = ?', Date.now(), state, name);
  }

  /** A vessel's container started on a host of the job's CPU (`JobSpec.cpu`), before its setup: that CPU had room,
   *  so the places held back start again at the next growth, and the job waits on its pin no longer
   *  (`PIN_WAIT_MS`). */
  async onItsCpu(name: string): Promise<void> {
    if (this.sql.exec(`SELECT 1 AS n FROM vessels WHERE name = ? AND state IN ${ALIVE}`, name).toArray().length > 0) {
      await this.ctx.storage.delete(['misplacedInRow', 'heldBack', 'misplacedSince', 'misplacedLast']);
    }
  }

  /** A vessel is up: how long its container took to answer, and its boot by phase (absent from an earlier Worker's
   *  vessel). */
  async booted(name: string, bootMs: number, boot?: Boot): Promise<void> {
    // A host of its CPU had room: the places held back start again at the next growth.
    await this.ctx.storage.delete(['misplacedInRow', 'heldBack', 'misplacedSince', 'misplacedLast']);
    this.sql.exec(`UPDATE vessels SET boot_ms = ?, boot = ?, state = ?, beat = ? WHERE name = ? AND state IN ${ALIVE}`, bootMs, boot === undefined ? null : JSON.stringify(boot), 'working', Date.now(), name);
  }

  /** Vessel `name` waits for the fleet's capacity, or was granted it and boots: its watchdog bounds its silence by that
   *  (`SILENT_MS`). A word from a vessel that ended changes nothing. Whether the job still wants the vessel: not once
   *  either has ended, which a vessel whose stop was lost learns here; nor, while it waits, once the vessels ahead of it,
   *  every one granted and those that waited before it, make what the job keeps (`wanted`). It then leaves the
   *  fleet's line rather than take a grant, boot and find no task, its place ahead of other jobs' vessels held meanwhile
   *  (12% of Dew's vessels over 6 h, 2026-10-30); one the queue needs again later is a new vessel, at the line's end. */
  async moved(name: string, state: 'waiting' | 'booting'): Promise<boolean> {
    const phase = await this.ctx.storage.get<Phase>('phase');

    if (phase === 'done') return false;
    const spec = await this.spec();

    if (state === 'waiting' && phase === 'running' && spec !== undefined) {
      // Itself aside: one the platform refused room after its grant (AccountFull) waits again from booting.
      const ahead = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM vessels WHERE name != ? AND (state IN ('booting', 'working')
        OR (state = 'waiting' AND rowid < (SELECT rowid FROM vessels WHERE name = ?)))`, name, name).one()['n']);

      if (ahead >= await this.wanted(spec, name)) {
        this.sql.exec(`UPDATE vessels SET state = 'done', beat = ? WHERE name = ? AND state IN ${ALIVE}`, Date.now(), name);

        return false;
      }
    }

    return this.sql.exec(`UPDATE vessels SET state = ?, beat = ? WHERE name = ? AND state IN ${ALIVE} RETURNING name`, state, Date.now(), name).toArray().length > 0;
  }

  /** Whether vessel `name` was ever handed a run (`claim`): a task's, a straggler's or hedge's copy, or a gang's rank,
   *  ended or not. */
  private ran(name: string): boolean {
    return this.sql.exec<{ handed: number | null }>('SELECT handed FROM vessels WHERE name = ?', name).toArray()[0]?.handed === 1;
  }

  /** Whether `name` still has a task assigned: a slotted vessel claims its next while the others run, so an empty
   *  queue retires it only once nothing of its runs. */
  private busy(name: string): boolean {
    return this.sql.exec(`SELECT 1 AS n FROM tasks WHERE (vessel = ? OR dup = ?) AND state IN ('running', 'landing')`, name, name).toArray().length > 0
      || this.sql.exec(`SELECT 1 AS n FROM members WHERE vessel = ? AND state IN ('joined', 'ready', 'starting', 'running', 'landing')`, name).toArray().length > 0;
  }

  /** The next task for `name`'s `slot`; how long to wait, while the gang it joined gathers its ranks or the only
   *  tasks left wait out a retry's backoff; or null when there is none left for it: the vessel stops once its last
   *  slot is done. A task handed out is a run of it until its vessel says it ended (`Runs`). */
  async claim(name: string, slot = 0): Promise<Claim | { readonly waitMs: number } | null> {
    // A job's inputs never change once it is made: read once an object, for each claim to name its own (`claimOf`).
    this.inputRuns ??= (await this.ctx.storage.get<readonly Input[]>('inputs')) ?? [];
    const claimed = await this.next(name, slot);

    if (claimed === null || 'waitMs' in claimed) return claimed;
    this.runs.began({ vessel: name, slot, index: claimed.index, attempt: claimed.attempt }, Date.now());
    this.sql.exec('UPDATE vessels SET handed = 1 WHERE name = ?', name);

    if (claimed.duplicate) this.placement.copied(claimed.index, claimed.attempt);

    return claimed;
  }

  private async next(name: string, slot: number): Promise<Claim | { readonly waitMs: number } | null> {
    const spec = await this.spec();

    if (spec === undefined || (await this.ctx.storage.get<Phase>('phase')) !== 'running') return null;
    // Secrets are read for each claim and never kept: the job holds only their names. A driver job's deployToken
    // adds the deployment's bearer at claim, masked as one more secret and stored nowhere. Every task gets its job's
    // id, its container's name, and where and with what it reads its job's tasks: a task can then tell whether the
    // run that left something behind still runs.
    const id = (await this.ctx.storage.get<string>('id')) ?? '';
    const origin = (await this.ctx.storage.get<string>('origin')) ?? '';

    this.token ??= statusToken(this.env.ARMADA_TOKEN, id);

    const own = {
      ...await this.ctx.storage.get<Record<string, string>>('env'), ...await this.secrets(spec),
      ARMADA_JOB_ID: id, ARMADA_VESSEL: name, ARMADA_STATUS_URL: `${origin}/status/${id}`, ARMADA_STATUS_TOKEN: await this.token,
      // 1 where the task runs in a container no other task ran in, and may rely on it (`JobSpec.fresh`); else 0.
      ARMADA_FRESH: spec.fresh ? '1' : '0',
    };

    const env = spec.deployToken ? { ...own, ARMADA_TOKEN: this.env.ARMADA_TOKEN } : own;

    // Decided after the secrets' read, which lets other calls in: a job that ended meanwhile hands out nothing, and a
    // vessel that failed or retired asks nothing more, so a claim racing its last report takes no task and its row
    // stays dead. Another slot loop's call can land here after `vesselFailed`.
    if ((await this.ctx.storage.get<Phase>('phase')) !== 'running') return null;
    const vessel = this.sql.exec<{ state: VesselRow['state'] }>('SELECT state FROM vessels WHERE name = ?', name).toArray()[0];

    if (vessel?.state === 'failed' || vessel?.state === 'done') return null;
    // A caller asks only when its slot has no Current. If the job still owns a run there, the caller lost its
    // claim reply, or restarted between launch and storing Current. Reusing the slot would orphan that task (and
    // may overwrite a process already launched). Fail the vessel through its alarm's catch, which stops the whole
    // container before requeuing its tasks; never replay an ambiguous launch in the same container.
    const abandoned = this.unfinished(name, slot)[0];

    if (abandoned !== undefined) throw new Error(`slot ${String(slot)} asked for another task before task ${String(abandoned.idx)} attempt ${String(abandoned.attempts)} ended`);

    // A fresh job's vessel runs one task and retires (`JobSpec.fresh`): one handed a run takes no other, so every run
    // starts in a container no other run touched. (One slot: it asks only once its run ended.)
    if (spec.fresh && this.ran(name)) {
      if (!this.busy(name)) this.beat(name, 'done');

      return null;
    }

    this.beat(name, 'working');
    // A vessel that claimed is no longer standing by for a straggler.
    this.sql.exec('DELETE FROM standby WHERE vessel = ?', name);
    const now = Date.now();
    // A packing job's vessel already running a task takes only what fits beside it (`fitting`), and nothing beside a
    // task that takes it whole; this slot then ends, and the vessel runs on. One holding a gang's rank still to start
    // takes that rank's claim (`rank`).
    const load = packs(spec) ? this.placement.loadOf(name) : null;
    // A packing job's pool bounds its runs at once, however they are held (`Placement.held`): while it is full, no vessel
    // takes a new one.
    // Counted only where a limit reads it: a packing job's pool, and a budget, the one reader of a task's cost.
    const held = load !== null || spec.budget !== undefined ? this.held(spec.budget !== undefined) : { runs: 0, spent: 0 };
    const full = load !== null && held.runs >= spec.pool;
    // What the job's budget leaves for one more run (`JobSpec.budget`), or null for a job with none.
    const afford = spec.budget === undefined ? null : spec.budget - held.spent;

    if (load !== null && load.runs > 0 && !load.joined) return full ? null : this.fitting(spec, env, { name, slot, now, afford }, load);
    // No await between finding no forming gang and creating one: simultaneous first claims would all miss `rank`,
    // then only the first form it, with the others retiring against the now-empty queue instead of joining.
    const ganged = this.rank(spec, env, name, { full, afford });

    if (ganged !== undefined) return await ganged;

    if (full) {
      // An empty vessel stays for the work its job has yet to run that it may take, and takes it as a run ends.
      if (this.count(`state IN ('queued', 'forming') AND ${this.covered(name)}`) > 0) return { waitMs: WAIT_MS };

      if (!this.busy(name)) this.beat(name, 'done');

      return null;
    }

    const first = this.sql.exec<{ idx: number; item: string; weight: number }>(
      `SELECT idx, item, weight FROM tasks WHERE state = 'queued' AND not_before <= ? AND ${this.covered(name)} AND ${affords(afford)} ORDER BY weight DESC, idx LIMIT 1`, now,
    ).toArray()[0];

    if (first !== undefined && gangOf(v.parse(TaskSchema, JSON.parse(first.item)).item) > 1) {
      // A gang forms from the vessels that ask next, this one rank 0, from now (`watchGangs`' forming bound).
      this.sql.exec(`UPDATE tasks SET state = 'forming', started = ? WHERE idx = ?`, now, first.idx);
      this.sql.exec(`INSERT INTO members (idx, rank, vessel, state) VALUES (?, 0, ?, 'joined')`, first.idx, name);

      return { waitMs: WAIT_MS };
    }

    const hedged = this.hedged(spec, name, slot, { waiting: first?.weight ?? 0, afford });

    if (hedged !== undefined) return this.claimOf(spec, env, hedged.item, { index: hedged.idx, attempt: hedged.attempts, duplicate: true });

    const next = first === undefined ? undefined : this.sql.exec<{ idx: number; item: string; attempts: number }>(
      `UPDATE tasks SET state = 'running', vessel = ?, started = ?, slot = ?, attempts = attempts + 1 WHERE idx = ? RETURNING idx, item, attempts`, name, now, slot, first.idx,
    ).toArray()[0];

    if (next !== undefined) return this.claimOf(spec, env, next.item, { index: next.idx, attempt: next.attempts, duplicate: false });
    // A vessel waits only for a task it may take: one too wide for it leaves its place to a vessel that reserves it.
    const [later] = this.sql.exec<{ at: number | null }>(`SELECT MIN(not_before) AS at FROM tasks WHERE state = 'queued' AND ${this.covered(name)}`).toArray();

    // At most a minute at a time, so a waiting vessel still beats.
    if (later?.at !== null && later?.at !== undefined) return { waitMs: Math.min(60_000, Math.max(1000, later.at - now)) };

    if (!spec.speculative) {
      // Marked done only once nothing of this vessel's runs: a slotted one's other slots still can.
      if (!this.busy(name)) this.beat(name, 'done');

      return null;
    }

    // The queue is empty: repeat the oldest straggler nobody is repeating yet.
    const lone = `state = 'running' AND dup IS NULL AND vessel != ? AND idx NOT IN (SELECT idx FROM members) AND ${affords(afford)}`;
    const due = `MAX(started + ${String(STRAGGLER_MS)}, started + weight * ${String(STRAGGLER_WEIGHTS * 1000)})`;

    const straggler = this.sql.exec<{ idx: number; item: string; attempts: number }>(
      `UPDATE tasks SET dup = ?, dup_slot = ? WHERE idx = (SELECT idx FROM tasks WHERE ${lone} AND ${due} <= ? ORDER BY started LIMIT 1) RETURNING idx, item, attempts`,
      name, slot, name, now,
    ).toArray()[0];

    if (straggler !== undefined) return this.claimOf(spec, env, straggler.item, { index: straggler.idx, attempt: straggler.attempts, duplicate: true });
    // Stay for a task about to become a straggler, one vessel for each, rather than retire.
    const soon = this.sql.exec<{ n: number; at: number | null }>(`SELECT COUNT(*) AS n, MIN(${due}) AS at FROM tasks WHERE ${lone} AND ${due} <= ?`, name, now + STANDBY_MS).one();
    const staying = Number(this.sql.exec('SELECT COUNT(*) AS n FROM standby WHERE until > ?', now).one()['n']);

    if (soon.at !== null && soon.n > staying) {
      this.sql.exec('INSERT INTO standby (vessel, until) VALUES (?, ?)', name, soon.at);

      return { waitMs: Math.max(1000, soon.at - now) };
    }

    // It retires: marked now, so items an open job takes before its retirement lands get a vessel of their own.
    if (!this.busy(name)) this.beat(name, 'done');

    return null;
  }

  /** The containers still waiting for capacity, said after a deadline: how many, what they need at once, and the fleet's
   *  cap. A gang's waits for every rank's vCPUs together; empty when none waits. */
  private waitingFor(spec: Kept): string {
    const { n, ranks } = this.sql.exec<{ n: number; ranks: number | null }>(`SELECT COUNT(*) AS n, MAX(ranks) AS ranks FROM vessels WHERE state = 'waiting'`).one();

    if (n === 0) return '';
    const { vcpus } = SIZES[spec.recipe.size];
    const need = (ranks ?? 1) > 1 ? `${String((ranks ?? 1) * vcpus)} vCPUs at once for a gang of ${String(ranks)}` : `${String(vcpus)} vCPUs each`;

    return `, with ${String(n)} container${n === 1 ? '' : 's'} still waiting for capacity: ${need}, under the fleet's cap of ${this.env.FLEET_VCPUS}`;
  }

  /** The runs the job holds at once, which a packing job's pool bounds, and, `weighed` for a job with a budget, what
   *  they spend of it, each its task's cost: each run a live vessel was handed and has not ended (`Runs`), a copy told to
   *  stop included until it says it did, and each rank of a gang from when it joins until it is handed its run. A job
   *  with no budget reads no cost, which only a budget's refusal holds to a safe integer. */
  private held(weighed: boolean): { readonly runs: number; readonly spent: number } {
    const cost = weighed ? COST : '0';

    return this.sql.exec<{ runs: number; spent: number }>(`SELECT COUNT(*) AS runs, COALESCE(SUM(cost), 0) AS spent FROM (
        SELECT ${cost} AS cost FROM runs r JOIN vessels v ON v.name = r.vessel JOIN tasks t ON t.idx = r.idx WHERE v.state IN ${ALIVE}
        UNION ALL SELECT ${cost} AS cost FROM members m JOIN tasks t ON t.idx = m.idx WHERE t.state IN ('forming', 'running') AND m.state IN ('joined', 'ready'))`).one();
  }

  /** The queued task that fits beside what vessel `name` runs (`load`), and what the budget leaves (`afford`), handed out
   *  to `slot` beside them (`Placement.fit`); or null when none does. */
  private fitting(spec: Kept, env: Record<string, string>, { name, slot, now, afford }: { readonly name: string; readonly slot: number; readonly now: number; readonly afford: number | null }, load: Load): Claim | null {
    const index = this.placement.fit(load, spec.recipe.size, now, afford);

    if (index === null) return null;

    const next = this.sql.exec<{ idx: number; item: string; attempts: number }>(
      `UPDATE tasks SET state = 'running', vessel = ?, started = ?, slot = ?, attempts = attempts + 1 WHERE idx = ? AND state = 'queued' RETURNING idx, item, attempts`, name, now, slot, index,
    ).toArray()[0];

    if (next === undefined) return null;
    this.placement.beside(name, next.idx, next.attempts);

    return this.claimOf(spec, env, next.item, { index: next.idx, attempt: next.attempts, duplicate: false });
  }

  /** One of the job's `hedge` heaviest tasks, running on one vessel, that `name` runs a second copy of: the heaviest no
   *  lighter than the task `waiting` next, so each copy starts as soon as the queue reaches its weight. A gang is not
   *  repeated, nor one that costs more than the budget leaves (`afford`). The first answer is kept (`accept`), and the
   *  other copy stops (`still`). */
  private hedged(spec: Kept, name: string, slot: number, { waiting, afford }: { readonly waiting: number; readonly afford: number | null }): { idx: number; item: string; attempts: number } | undefined {
    if (spec.hedge === 0) return undefined;

    return this.sql.exec<{ idx: number; item: string; attempts: number }>(
      `UPDATE tasks SET dup = ?, dup_slot = ? WHERE idx = (SELECT idx FROM tasks WHERE state = 'running' AND dup IS NULL AND vessel != ? AND weight >= ? AND ${affords(afford)}
       AND idx IN (SELECT idx FROM tasks ORDER BY weight DESC, idx LIMIT ?) AND idx NOT IN (SELECT idx FROM members) ORDER BY weight DESC, idx LIMIT 1)
       RETURNING idx, item, attempts`, name, slot, name, waiting, spec.hedge,
    ).toArray()[0];
  }

  /** An SQL condition on a task's row: vessel `name` may take part in it. The fleet granted the vessel its vCPUs with room
   *  for its job's widest gang then, and holds no more for it (`ArmadaFleet.acquire`): a gang an open job took since,
   *  wider than that, forms on vessels that reserve its width, or two jobs' vessels could each hold part of what both
   *  gangs need. */
  private covered(name: string): string {
    const ranks = this.sql.exec<{ ranks: number | null }>('SELECT ranks FROM vessels WHERE name = ?', name).toArray()[0]?.ranks ?? null;

    return ranks === null ? 'TRUE' : `${RANKS} <= ${String(ranks)}`;
  }

  /** `name`'s rank in a gang: its claim once the gang formed, a wait while it forms, joining the one forming if it is in
   *  none and the job's pool is not `full`; undefined when no gang is forming or holds it. A rank the budget cannot pay
   *  for yet (`afford`) waits for it rather than take other work, so the gang's ranks join as runs end. */
  private rank(spec: Kept, env: Record<string, string>, name: string, { full, afford }: { readonly full: boolean; readonly afford: number | null }): Promise<Claim> | { readonly waitMs: number } | undefined {
    let mine = this.sql.exec<{ idx: number; state: string }>(
      `SELECT m.idx, m.state FROM members m JOIN tasks t ON t.idx = m.idx WHERE m.vessel = ? AND m.state IN ('joined', 'ready') AND t.state IN ('forming', 'running')`, name,
    ).toArray()[0];

    if (mine === undefined) {
      const forming = this.sql.exec<{ idx: number; dear: number }>(
        `SELECT idx, NOT (${affords(afford)}) AS dear FROM tasks WHERE state = 'forming' AND ${this.covered(name)} ORDER BY idx LIMIT 1`,
      ).toArray()[0];

      if (forming === undefined || full) return undefined;

      if (forming.dear === 1) return { waitMs: WAIT_MS };
      this.sql.exec(`INSERT INTO members (idx, rank, vessel, state) VALUES (?, (SELECT COUNT(*) FROM members WHERE idx = ?), ?, 'joined')`, forming.idx, forming.idx, name);
      mine = { idx: forming.idx, state: 'joined' };
    }

    const task = this.sql.exec<{ item: string; attempts: number }>('SELECT item, attempts FROM tasks WHERE idx = ?', mine.idx).one();
    const world = gangOf(v.parse(TaskSchema, JSON.parse(task.item)).item);
    let formed = false;

    if (mine.state === 'joined') {
      if (Number(this.sql.exec('SELECT COUNT(*) AS n FROM members WHERE idx = ?', mine.idx).one()['n']) < world) return { waitMs: WAIT_MS };
      // Every rank has joined: hand out the attempt's claims, and the gang's launch starts now (`LAUNCHING`). A
      // claim is not a launched task: each vessel acknowledges its launch (`started`), and the gang's start bound stays
      // armed until all do.
      this.sql.exec(`UPDATE tasks SET state = 'running', started = ?, attempts = attempts + 1, vessel = (SELECT vessel FROM members WHERE idx = ? AND rank = 0)
        WHERE idx = ?`, Date.now(), mine.idx, mine.idx);
      this.sql.exec(`UPDATE members SET state = 'ready' WHERE idx = ?`, mine.idx);
      formed = true;
    }

    return this.rankClaim(spec, env, name, { index: mine.idx, item: task.item, formed });
  }

  /** A formed rank's claim, under the attempt's relay token (`gangToken`). The claim that formed the gang arms its launch
   *  bound (`LAUNCHING`). */
  private async rankClaim(spec: Kept, env: Record<string, string>, name: string, { index, item, formed }: { readonly index: number; readonly item: string; readonly formed: boolean }): Promise<Claim> {
    if (formed) await this.schedule(spec, true);

    const vessels = this.sql.exec<{ vessel: string }>('SELECT vessel FROM members WHERE idx = ? ORDER BY rank', index).toArray().map((row) => row.vessel);
    const rank = vessels.indexOf(name);
    const { attempts } = this.sql.exec<{ attempts: number }>('SELECT attempts FROM tasks WHERE idx = ?', index).one();

    this.sql.exec(`UPDATE members SET state = 'starting' WHERE idx = ? AND vessel = ?`, index, name);

    const job = (await this.ctx.storage.get<string>('id')) ?? '';
    const gang: Gang = { rank, vessels, job, origin: (await this.ctx.storage.get<string>('origin')) ?? '', token: await gangToken(this.env.ARMADA_TOKEN, job, index, attempts) };

    const world = gangOf(v.parse(TaskSchema, JSON.parse(item)).item);
    const claim = this.claimOf(spec, env, item, { index, attempt: attempts, duplicate: false });

    // A gang's ranks start again together, keeping no resume (`ArmadaVessel.kept`).
    return { ...claim, env: { ...claim.env, ARMADA_RANK: String(rank), ARMADA_WORLD: String(world) }, gang, resume: false };
  }

  /** `name`'s membership of gang task `index`, or undefined for a task that is no gang's or a vessel in none. */
  private member(name: string, index: number): { readonly rank: number; readonly state: string } | undefined {
    return this.sql.exec<{ rank: number; state: string }>('SELECT rank, state FROM members WHERE idx = ? AND vessel = ?', index, name).toArray()[0];
  }

  /** A gang rank actually launched, not merely claimed. A late launch belongs to no later attempt, and a gang that
   *  lost a rank or passed its start deadline keeps no late launch. */
  async started(name: string, index: number, attempt: number): Promise<boolean> {
    const spec = await this.spec();

    if (spec === undefined || (await this.ctx.storage.get<Phase>('phase')) !== 'running') return false;
    await this.watchGangs(spec);
    const task = this.sql.exec<{ state: string; attempts: number }>('SELECT state, attempts FROM tasks WHERE idx = ?', index).toArray()[0];

    if (task?.state !== 'running' || task.attempts !== attempt) return false;

    return this.sql.exec(`UPDATE members SET state = 'running' WHERE idx = ? AND vessel = ? AND state IN ('starting', 'running') RETURNING rank`, index, name).toArray().length > 0;
  }

  private claimOf(spec: Kept, own: Record<string, string>, stored: string, { index, attempt, duplicate }: Attempt): Claim {
    const task = v.parse(TaskSchema, JSON.parse(stored));
    const preempted = this.sql.exec<{ preempted: number | null }>('SELECT preempted FROM tasks WHERE idx = ?', index).one().preempted === 1;
    const named = spec.inputsAt === 'task' ? task.inputs ?? [] : [];
    const inputs = (this.inputRuns ?? []).filter((run) => takes(named, run.job, run.index));

    const common = {
      ...commandEnv(spec.recipe, own), ARMADA_ITEM: JSON.stringify(task.item) ?? 'null', ARMADA_INDEX: String(index), ARMADA_ATTEMPT: String(attempt),
      ARMADA_OUT: OUT_PATH, ARMADA_ANSWER: ANSWER_PATH, ARMADA_ARTIFACTS: ARTIFACTS_PATH, ARMADA_INPUTS: INPUTS_DIR,
    };

    const { run } = spec;
    // The names its log masks: the job's secrets, and the deployment's bearer a driver job gets.
    const claim = { index, attempt, secrets: spec.deployToken ? [...spec.secrets, 'ARMADA_TOKEN'] : spec.secrets, duplicate, resume: preempted, inputs };

    // A pushed task's bundle runs under its runtime; a command task runs its own argv.
    if (run.kind === 'command') return { ...claim, argv: task.argv ?? ['false'], env: common };

    return { ...claim, argv: run.runtime === 'python' ? ['python3', PY_BUNDLE_PATH] : ['node', BUNDLE_PATH], env: { ...common, ARMADA_TASK: run.id } };
  }

  /** The values of the secrets the job names that are still set: the runner says which was deleted. */
  private async secrets(spec: Kept): Promise<Record<string, string>> {
    return spec.secrets.length === 0 ? {} : await this.env.SECRETS.getByName(SINGLE).values(spec.secrets);
  }

  /** Whether `name`'s answer for `index`, which exited `exitCode`, is the one kept. A copy's answer is its command's
   *  verdict and final: the first copy to answer decides, and the other copy, told to stop (`still`), never does.
   *  A red the other copy answers with while the first answer is still landing is kept in its place, so a red from any
   *  copy that ran to its end makes the task red, and a flaky or order-dependent failure is never hidden behind a
   *  green copy: a green is held, unreported, until the other copy has stopped or ended (`complete`, `release`). Only a
   *  lost container (`vesselFailed`) falls through to the other copy. A late duplicate is told no. */
  async accept(name: string, index: number, exitCode: number, run?: RunEnd): Promise<boolean> {
    // The process exited: the run is over, whatever its answer is worth. A word that names no run ends none.
    if (run !== undefined) this.runs.ended({ vessel: name, index, ...run });
    const task = this.sql.exec<{ state: string; vessel: string | null; dup: string | null; attempts: number }>('SELECT state, vessel, dup, attempts FROM tasks WHERE idx = ?', index).toArray()[0];
    const member = this.member(name, index);

    // An answer of an attempt the task has moved on from is no answer of the task's.
    if (run !== undefined && task !== undefined && run.attempt !== task.attempts) return false;

    if (member !== undefined) {
      // A rank landing already asks again when its vessel restarted mid-finish: it is still the one landing.
      if (task?.state !== 'running' || (member.state !== 'running' && member.state !== 'landing')) return false;
      this.sql.exec(`UPDATE members SET state = 'landing' WHERE idx = ? AND vessel = ?`, index, name);

      return true;
    }

    if (task === undefined || (task.vessel !== name && task.dup !== name)) return false;

    // So does the run landing as the task's.
    if (task.state === 'landing' && task.vessel === name) return true;

    if (task.state === 'running') {
      // The copy answering lands as the task's; the other stays named, with its slot, so a red it reaches its end with
      // can still land.
      if (task.vessel === name) this.sql.exec(`UPDATE tasks SET state = 'landing' WHERE idx = ?`, index);
      else this.sql.exec(`UPDATE tasks SET state = 'landing', vessel = dup, dup = vessel, slot = dup_slot, dup_slot = slot WHERE idx = ?`, index);

      return true;
    }

    if (task.state !== 'landing' || task.dup !== name) return false;

    if (exitCode === 0) {
      // The other copy ended green too: the first answer stands.
      this.sql.exec('UPDATE tasks SET dup = NULL WHERE idx = ?', index);
      await this.release(index);
      await this.settle();

      return false;
    }

    await this.ctx.storage.delete(heldKey(index));
    this.sql.exec('UPDATE tasks SET vessel = ?, dup = NULL, slot = dup_slot, dup_slot = NULL WHERE idx = ?', name, index);

    return true;
  }

  /** `name` killed its run of `index` when told to (`still`), so a copy's other copy's green, held until now, is
   *  reported. */
  async stopped(name: string, index: number, run?: RunEnd): Promise<void> {
    if (run !== undefined) this.runs.ended({ vessel: name, index, ...run });
    const task = this.sql.exec<{ dup: string | null; dup_slot: number | null; attempts: number }>('SELECT dup, dup_slot, attempts FROM tasks WHERE idx = ?', index).toArray()[0];

    // Only the copy running now: a word of a run before it, said again by its vessel restarted, stops it not.
    // A copy an earlier Worker started has no slot recorded: it ran in slot 0, as `still` reads it.
    if (task?.dup !== name || (run !== undefined && (run.attempt !== task.attempts || run.slot !== (task.dup_slot ?? 0)))) return;
    this.sql.exec('UPDATE tasks SET dup = NULL, dup_slot = NULL WHERE idx = ?', index);
    await this.release(index);
    await this.settle();
  }

  /** Reports the green answer held for `index` (`complete`), once its other copy can no longer end red: unless the job
   *  ended the task meanwhile, which keeps the one outcome it has. */
  private async release(index: number): Promise<void> {
    const held = await this.ctx.storage.get<Outcome>(heldKey(index));

    if (held === undefined) return;
    await this.ctx.storage.delete(heldKey(index));
    await this.land(held, 'landing');
  }

  /** `outcome` as its task's final one, if the task is still `from`: appended, and a green answer of a cached task kept
   *  in the cache, now that no other copy can end it red. A gang's is not: its answer is rank 0's alone. */
  private async land(outcome: Outcome, from: 'running' | 'landing'): Promise<void> {
    const task = this.sql.exec<{ item: string }>(`UPDATE tasks SET state = ? WHERE idx = ? AND state = ? RETURNING item`, outcome.kind, outcome.index, from).toArray()[0];

    if (task === undefined) return;
    // A task that ran again alone after failing beside others says how (`Placement.landed`).
    const after = this.placement.landed(outcome.index, outcome);

    this.append(after === null ? outcome : { ...outcome, aloneAfter: after });
    const spec = await this.spec();

    if (spec?.cache === undefined || spec.run.kind !== 'task' || spec.run.bundle === undefined || outcome.kind !== 'exited' || outcome.exitCode !== 0 || !outcome.output) return;
    const { item } = v.parse(TaskSchema, JSON.parse(task.item));

    if (gangOf(item) > 1) return;
    const id = (await this.ctx.storage.get<string>('id')) ?? '';
    const scope = { bundle: spec.run.bundle, task: spec.run.id, environment: (await this.ctx.storage.get<string>('key')) ?? '' };

    const output = outcome.inline === true ? { inline: outcome.value ?? '' } : { key: runKey(id, outcome.index, outcome, 'output') };

    await keep(this.env.ARTIFACTS, scope, { item, days: spec.cache.days, output, marker: outcome.answer });
  }

  /** The task an answer lands for, with its retries: a plain task landing on `name`, or a gang's, running. */
  private landing(name: string, { index, attempt }: Pick<Outcome, 'index' | 'attempt'>, ganged: boolean): { readonly retries: number } | undefined {
    if (ganged) return this.sql.exec<{ retries: number }>(`SELECT retries FROM tasks WHERE idx = ? AND attempts = ? AND state = 'running'`, index, attempt).toArray()[0];

    return this.sql.exec<{ retries: number }>(`SELECT retries FROM tasks WHERE idx = ? AND attempts = ? AND state = 'landing' AND vessel = ?`, index, attempt, name).toArray()[0];
  }

  /** The kept answer, once its output and log are in R2: appended to the stream, or, for a failure the job's retries
   *  name, the task queued again after its backoff. */
  async complete(name: string, outcome: Outcome, busyMs: number): Promise<void> {
    const member = this.member(name, outcome.index);
    // A gang's outcome is kept once its ranks decide it (`ranked`).
    const kept = member === undefined ? outcome : this.ranked(name, member.rank, outcome);
    const spec = await this.spec();
    const retries = spec?.retries;
    const id = (await this.ctx.storage.get<string>('id')) ?? '';
    // A copy whose landing answer the other copy's red replaced (`accept`) keeps nothing.
    const task = kept === null ? undefined : this.landing(name, kept, member !== undefined);

    // What a run used is learnt from the run that lands: not from a copy the other replaced, nor one after the job ended.
    if (task !== undefined && member === undefined) this.placement.learn(`${id}/${String(outcome.index)}/${String(outcome.attempt)}/${name}`, name, outcome, spec?.slots ?? 1);
    const packed = kept !== null && task !== undefined && member === undefined ? this.placement.packedFailure(name, kept) : null;

    const named = kept !== null && kept.exitCode !== 0
      && (retries?.exitCodes.includes(kept.exitCode) === true || (kept.error !== undefined && retries?.errors.includes(kept.error) === true));

    if (kept !== null && packed !== null) {
      // It failed beside other tasks in its container: it runs again alone, before any retry of its own.
      this.sql.exec(`UPDATE tasks SET state = 'queued', vessel = NULL, slot = NULL, dup = NULL, dup_slot = NULL, not_before = 0 WHERE idx = ?`, kept.index);
      this.placement.alone(kept.index, packed);
    } else if (kept !== null && task !== undefined && retries !== undefined && named && task.retries + 1 < retries.attempts) {
      const backoff = retries.backoffSeconds * 1000 * 2 ** task.retries;

      // A gang forms again: its other ranks stop (`still`).
      this.sql.exec('DELETE FROM members WHERE idx = ?', kept.index);
      this.sql.exec(`UPDATE tasks SET state = 'queued', vessel = NULL, dup = NULL, dup_slot = NULL, retries = retries + 1, not_before = ? WHERE idx = ?`, Date.now() + backoff, kept.index);
    } else if (kept !== null && task !== undefined && member === undefined && kept.exitCode === 0
      && this.sql.exec<{ dup: string | null }>('SELECT dup FROM tasks WHERE idx = ?', kept.index).one().dup !== null) {
      // The other copy may still end red, which would be the task's verdict: the green waits for it (`release`).
      await this.ctx.storage.put(heldKey(kept.index), kept);
    } else if (kept !== null && task !== undefined) {
      await this.land(kept, member === undefined ? 'landing' : 'running');
    }

    // A run counts once on its vessel, however often its vessel, restarted mid-finish, says how it ended.
    const counted = this.sql.exec('INSERT OR IGNORE INTO answered (run) VALUES (?) RETURNING run', `${String(outcome.index)}/${String(outcome.attempt)}/${name}/${String(outcome.slot ?? 0)}`).toArray().length > 0;

    if (counted) this.sql.exec('UPDATE vessels SET tasks = tasks + 1, busy_ms = busy_ms + ?, beat = ? WHERE name = ?', busyMs, Date.now(), name);
    await this.settle();
  }

  /** A gang rank's answer: the gang's outcome once a rank failed (that rank's) or every rank exited 0 (rank 0's), else
   *  null while ranks still run. */
  private ranked(name: string, rank: number, outcome: Outcome): Outcome | null {
    this.sql.exec(`UPDATE members SET state = 'done', outcome = ? WHERE idx = ? AND vessel = ? AND state = 'landing'`, JSON.stringify(outcome), outcome.index, name);
    const world = Number(this.sql.exec('SELECT COUNT(*) AS n FROM members WHERE idx = ?', outcome.index).one()['n']);

    if (outcome.kind !== 'exited' || outcome.exitCode !== 0) {
      return rank === 0 ? outcome : { ...outcome, output: false, value: undefined, inline: undefined, answer: undefined, artifacts: undefined, tail: `rank ${String(rank)} of ${String(world)}:\n${outcome.tail}` };
    }

    const done = this.sql.exec<{ outcome: string }>(`SELECT outcome FROM members WHERE idx = ? AND state = 'done' ORDER BY rank`, outcome.index).toArray();

    return done.length < world ? null : v.parse(OutcomeSchema, JSON.parse(done[0]?.outcome ?? 'null'));
  }

  /** Whether `name`'s run of `index` in `slot`, at `attempt`, should keep running: only while it is one of the task's
   *  runs now (its copy, the other copy, or its gang's rank) of the attempt now; no once someone else's answer landed, the
   *  task was handed out again, its gang ended, or the job did. */
  async still(name: string, index: number, slot = 0, attempt?: number): Promise<boolean> {
    this.beat(name);

    const task = this.sql.exec<{ state: string; attempts: number; vessel: string | null; slot: number | null; dup: string | null; dup_slot: number | null }>(
      'SELECT state, attempts, vessel, slot, dup, dup_slot FROM tasks WHERE idx = ?', index,
    ).toArray()[0];

    const member = this.member(name, index);

    const owned = member === undefined
      ? (task?.vessel === name && (task.slot ?? 0) === slot) || (task?.dup === name && (task.dup_slot ?? 0) === slot)
      : member.state === 'running' || member.state === 'landing';

    return (await this.ctx.storage.get<Phase>('phase')) === 'running' && task?.state === 'running' && (attempt === undefined || task.attempts === attempt) && owned;
  }

  /** A vessel finished: the queue had nothing left for it. A run it lost track of ends once its container is `gone`. */
  async retired(name: string, gone = false): Promise<void> {
    // An earlier worker could reuse a slot after losing its claim, then retire with its first task still assigned.
    // A normal retirement has no unfinished assignment; an abnormal one must take the loss/requeue path.
    if (this.unfinished(name).length > 0) return await this.vesselFailed(name, 'the vessel retired with an unfinished claim', { gone });

    if (gone) this.runs.gone(name);
    // One the fleet recalled may have stood by for a straggler: another stands by instead.
    this.sql.exec('DELETE FROM standby WHERE vessel = ?', name);
    this.beat(name, 'done');
    await this.settle();
  }

  /** Plain tasks still owned by this vessel (or slot), whose run never landed. A gang rank may legitimately retire
   *  while the other ranks run, and a green held for its copy has already been answered, so neither is abandoned. */
  private unfinished(name: string, slot?: number): { idx: number; attempts: number }[] {
    return this.sql.exec<{ idx: number; attempts: number }>(`SELECT idx, attempts FROM tasks t
      WHERE state IN ('running', 'landing') AND idx NOT IN (SELECT idx FROM members)
      AND ((vessel = ? AND (? IS NULL OR COALESCE(slot, 0) = ?)
        AND NOT EXISTS (SELECT 1 FROM answered WHERE run = t.idx || '/' || t.attempts || '/' || t.vessel || '/' || COALESCE(t.slot, 0)))
      OR (dup = ? AND (? IS NULL OR COALESCE(dup_slot, 0) = ?)
        AND NOT EXISTS (SELECT 1 FROM answered WHERE run = t.idx || '/' || t.attempts || '/' || t.dup || '/' || COALESCE(t.dup_slot, 0))))`,
    name, slot ?? null, slot ?? null, name, slot ?? null, slot ?? null).toArray();
  }

  /** A vessel was lost: its task goes back on the queue (or is failed after its second loss), and a vessel replaces it
   *  while there is work it could take. A vessel whose start found its snapshot `missing` is not replaced from it:
   *  every start from it would fail alike, so the pool refills from the job's environment, prepared again. Its runs
   *  end only once its container is `gone`. */
  async vesselFailed(name: string, error: string, { missing, gone = false, misplaced }: { readonly missing?: string; readonly gone?: boolean; readonly misplaced?: Host } = {}): Promise<void> {
    const spec = await this.spec();

    if (spec === undefined) return;

    // A container that may still be up may still run its tasks.
    if (gone) this.runs.gone(name);

    const took = Number(this.sql.exec('SELECT tasks FROM vessels WHERE name = ?', name).toArray()[0]?.['tasks'] ?? 0) > 0
      || Number(this.sql.exec(`SELECT COUNT(*) AS n FROM tasks WHERE (vessel = ? OR dup = ?) AND state IN ('running', 'landing')`, name, name).one()['n']) > 0
      || Number(this.sql.exec('SELECT COUNT(*) AS n FROM members WHERE vessel = ?', name).one()['n']) > 0;

    // Only a vessel alive until now leaves a place in the pool: a report of one already failed or retired leaves none.
    const live = this.sql.exec(`SELECT 1 AS n FROM vessels WHERE name = ? AND state IN ${ALIVE}`, name).toArray().length > 0;

    this.sql.exec('UPDATE vessels SET state = ?, error = ?, beat = ? WHERE name = ?', 'failed', error.slice(0, 2000), Date.now(), name);
    // A lost vessel no longer stays for a straggler, so a live one may.
    this.sql.exec('DELETE FROM standby WHERE vessel = ?', name);

    if (misplaced !== undefined && live) {
      // One on a host of another CPU costs nothing of the job's: its place is held back for a while, longer after each
      // such start in a row, then refilled (`heldBack`). Decided before anything below lets an alarm grow the pool.
      const inRow = ((await this.ctx.storage.get<number>('misplacedInRow')) ?? 0) + 1;
      const now = Date.now();
      const until = now + Math.min(MISPLACED_MS * 2 ** (inRow - 1), MISPLACED_MAX_MS);
      const held = await this.ctx.storage.get<Held>('heldBack');
      const places = held !== undefined && held.until > now ? held.places : 0;

      // A gang forming meanwhile waits for the rank whose place is held, however the hold ends: its start bound counts
      // from the latest hold's end (`watchGangs`).
      const heldUntil = Math.max(until, (await this.ctx.storage.get<number>('heldUntil')) ?? 0);

      // The first such start since one last booted on its CPU, from which the job waits PIN_WAIT_MS at most.
      const since = (await this.ctx.storage.get<number>('misplacedSince')) ?? now;

      await this.ctx.storage.put({ misplacedInRow: inRow, heldBack: { places: places + 1, until, host: misplaced } satisfies Held, heldUntil, misplacedSince: since, misplacedLast: now });
    } else if (missing === undefined && live) {
      // Its place is refilled from its budget, a lost start's apart from a loss under a task; past it, the job forfeits
      // the place, and runs on with one vessel fewer (`grow`). Decided before anything below lets an alarm grow the
      // pool, which would refill the place for nothing.
      const spent = (await this.ctx.storage.get<number>(took ? 'replaced' : 'rebooted')) ?? 0;
      const forfeited = (await this.ctx.storage.get<number>('forfeited')) ?? 0;

      if (spent < (took ? REPLACEMENTS : Math.max(REPLACEMENTS, spec.pool))) await this.ctx.storage.put(took ? 'replaced' : 'rebooted', spent + 1);
      else await this.ctx.storage.put('forfeited', forfeited + 1);
    }

    // Each task lost with it counts the loss as its own unless another vessel was lost under other tasks just before.
    const now = Date.now();
    const recent = ((await this.ctx.storage.get<Loss[]>('losses')) ?? []).filter((loss) => now - loss.at < LOSS_WINDOW_MS);

    const ran = await this.abandon(name, (index, infra) => {
      this.lost(index, infra, { vessel: name, error, stormed: recent.some((loss) => !loss.tasks.includes(index)) });
    });

    if (ran.length > 0) await this.ctx.storage.put('losses', [...recent, { at: now, tasks: ran } satisfies Loss]);

    const generation = await this.ctx.storage.get<Generation>('environment');

    if (missing !== undefined) {
      // No replacement is spent on it. The job's own snapshot is prepared again; a start from one it already moved
      // on from leaves the pool to refill from the new one.
      if (generation?.snapshot.id === missing) {
        await this.ctx.storage.delete('environment');
        await this.env.ENVIRONMENTS.getByName(SINGLE).lost(generation.key, missing);
      }

      await this.awaitEnvironment(spec);
    }

    await this.grow();
    await this.settle();
  }

  /** Every task vessel `name` ran still, a copy or a gang's rank included, goes on elsewhere, as any of them may have
   *  ended it: a copy's other copy runs on as the only one, its held green reported, and each other task, a gang whole,
   *  is lost (`lose`). One whose run there answered had ended. The tasks it ran. */
  private async abandon(name: string, lose: (index: number, infra: number) => void): Promise<number[]> {
    const ran = [
      ...this.unfinished(name).map(({ idx }) => idx),
      ...this.sql.exec<{ idx: number }>(`SELECT m.idx FROM members m JOIN tasks t ON t.idx = m.idx WHERE m.vessel = ? AND t.state IN ('forming', 'running', 'landing')`, name).toArray().map(({ idx }) => idx),
    ];

    // A lost copy cannot end red: the other copy's held green is reported.
    for (const { idx } of this.sql.exec<{ idx: number }>('UPDATE tasks SET dup = NULL, dup_slot = NULL WHERE dup = ? RETURNING idx', name).toArray()) await this.release(idx);
    this.lostRank(name, lose);

    for (const task of this.sql.exec<{ idx: number; infra: number; dup: string | null; state: string }>(`SELECT idx, infra, dup, state FROM tasks WHERE vessel = ? AND state IN ('running', 'landing')`, name).toArray()) {
      if (task.state === 'landing' && (await this.ctx.storage.get(heldKey(task.idx))) !== undefined) {
        // Its answer is in, held for the other copy.
        continue;
      }

      if (task.dup !== null) {
        // The other copy runs on, if it has not stopped yet, as the only one, keeping the slot it ran in.
        this.sql.exec(`UPDATE tasks SET state = 'running', vessel = dup, dup = NULL, slot = dup_slot, dup_slot = NULL WHERE idx = ?`, task.idx);
      } else {
        lose(task.idx, task.infra);
      }
    }

    return ran;
  }

  /** Whether vessel `name` runs a task a recall preempted before (`preempted`): its run, a copy, or a gang's rank. The
   *  vessel reads it each slice and tells the fleet (`ArmadaFleet.beat`), which then recalls nothing of its container,
   *  and it ends no such run at a recall's grace (Dew, 2026-11-18: a 40-minute task was preempted five times in a row). */
  async protects(name: string): Promise<boolean> {
    // Read from the vessel's live runs (`Runs`, keyed by vessel), not the tasks' owners: a gang's rank 0, or a primary
    // whose green waits for its copy, owns its task after its own run ended.
    return this.sql.exec('SELECT 1 AS n FROM runs r JOIN tasks t ON t.idx = r.idx WHERE r.vessel = ? AND t.preempted = 1 LIMIT 1', name).toArray().length > 0;
  }

  /** Vessel `name` ended the tasks it ran past its recall's grace, the fleet taking its container back for a job of a
   *  higher priority or for room (`ArmadaFleet.beat`, #63, #66). Each goes on elsewhere at no cost to its retries or
   *  INFRA_ATTEMPTS, as the fleet took it, not its task. No replacement is spent: the job's next vessels wait their
   *  turn in the fleet's line. Its runs end once its container is `gone`. */
  async preempted(name: string, gone = false): Promise<void> {
    if ((await this.spec()) === undefined) return;

    if (gone) this.runs.gone(name);

    // Said again, by an object restarted on the way, it changes nothing.
    if (this.sql.exec(`UPDATE vessels SET state = 'done', beat = ? WHERE name = ? AND state IN ${ALIVE} RETURNING name`, Date.now(), name).toArray().length === 0) return;
    this.sql.exec('DELETE FROM standby WHERE vessel = ?', name);
    // Each task a run of it here was is preempted now, a copy's and a gang rank's included: every vessel running it from
    // now on protects its container against every recall (`protects`), so it is preempted at most once.
    this.sql.exec(`UPDATE tasks SET preempted = 1 WHERE state IN ('forming', 'running', 'landing')
      AND (vessel = ? OR dup = ? OR idx IN (SELECT idx FROM members WHERE vessel = ?))`, name, name, name);
    await this.abandon(name, (index, infra) => { this.lost(index, infra, { vessel: name, error: '', stormed: true }); });
    await this.grow();
    await this.settle();
  }

  /** A lost vessel's gangs, each lost whole as the platform's loss of one of its ranks, forming, launching or
   *  launched: queued again as one task to form anew, or failed after INFRA_ATTEMPTS losses (`lose`). Its other ranks'
   *  runs end at their next `still`, and a late launch or answer of theirs is of an attempt no longer the task's. */
  private lostRank(name: string, lose: (index: number, infra: number) => void): void {
    for (const { idx, infra } of this.sql.exec<{ idx: number; infra: number }>(
      `SELECT t.idx, t.infra FROM members m JOIN tasks t ON t.idx = m.idx WHERE m.vessel = ? AND t.state IN ('forming', 'running', 'landing')`, name,
    ).toArray()) {
      this.sql.exec('DELETE FROM members WHERE idx = ?', idx);
      lose(idx, infra);
    }
  }

  /** Task `index`, which the infrastructure lost `infra` times before as its own, lost on `vessel`: queued again, or
   *  failed once that makes INFRA_ATTEMPTS. One lost with the platform's (`stormed`, `LOSS_WINDOW_MS`), or taken by the
   *  fleet (`preempted`), is queued again and counts nothing. */
  private lost(index: number, infra: number, { vessel, error, stormed }: { readonly vessel: string; readonly error: string; readonly stormed: boolean }): void {
    if (stormed || infra + 1 < INFRA_ATTEMPTS) {
      this.sql.exec(`UPDATE tasks SET state = 'queued', vessel = NULL, slot = NULL, dup = NULL, dup_slot = NULL, infra = infra + ? WHERE idx = ?`, stormed ? 0 : 1, index);

      return;
    }

    const [failed] = this.sql.exec<{ attempts: number }>(`UPDATE tasks SET state = 'failed' WHERE idx = ? RETURNING attempts`, index).toArray();

    this.append({ index, kind: 'failed', reason: 'lost', exitCode: -1, seconds: 0, vessel, attempt: failed?.attempts ?? INFRA_ATTEMPTS, tail: error.slice(-4000), output: false });
  }

  /** A formed gang whose ranks did not all launch within its start bound fails: its launch is bounded by wall time, not
   *  by its ranks' heartbeats or task timers, which arm only once it launched. A forming gang waits while anything of
   *  its job runs, as its ranks join as vessels come free, however long their tasks before take (#35); with nothing of
   *  its job running to free one, past its start bound from its first join, it fails, naming the ranks it has, and lets
   *  them go: the fleet left it no vessels, and its joined ranks would otherwise idle to the job's deadline (#67). */
  private async watchGangs(spec: Kept): Promise<void> {
    const timeout = spec.gangStartTimeout ?? GANG_START_SECONDS;

    if (this.count(`state IN ('running', 'landing')`) === 0) {
      const forming = this.sql.exec<{ idx: number; started: number | null; item: string; joined: number }>(
        `SELECT t.idx, t.started, t.item, (SELECT COUNT(*) FROM members m WHERE m.idx = t.idx) AS joined FROM tasks t WHERE t.state = 'forming'`,
      ).toArray();

      // A gang that formed while a place was held back after a start on another CPU waits for that rank: its bound
      // counts from the hold's end.
      const held = (await this.ctx.storage.get<number>('heldUntil')) ?? 0;

      for (const { idx, started, item, joined } of forming) {
        if (started === null || Date.now() - Math.max(started, held) < timeout * 1000) continue;
        const world = gangOf(v.parse(TaskSchema, JSON.parse(item)).item);

        await this.failGang(idx, 'GangFormDeadlineExceeded', `gang formed ${String(joined)} of ${String(world)} ranks within its ${String(timeout)} s start bound, with nothing of its job running to free a vessel for it`);
      }
    }

    const launching = this.sql.exec<{ idx: number; started: number }>(`SELECT t.idx, t.started FROM tasks t WHERE ${LAUNCHING}`).toArray();

    for (const { idx, started } of launching) {
      if (Date.now() - started < timeout * 1000) continue;
      const pending = this.sql.exec<{ rank: number }>(`SELECT rank FROM members WHERE idx = ? AND state IN ${UNLAUNCHED} ORDER BY rank`, idx).toArray().map(({ rank }) => rank);

      await this.failGang(idx, 'GangStartDeadlineExceeded', `gang start deadline exceeded after ${String(timeout)} s: not every rank launched (pending ranks ${pending.join(', ')})`);
    }
  }

  /** One failed gang, reported before stopping its peers: even a stop RPC that never answers cannot hide the failure.
   *  Membership stays to refuse late answers, and each run ends only when its container is confirmed gone. */
  private async failGang(index: number, error: string, reason: string, vessel = ''): Promise<void> {
    const task = this.sql.exec<{ attempts: number }>(`UPDATE tasks SET state = 'failed' WHERE idx = ? AND state IN ('forming', 'running', 'landing') RETURNING attempts`, index).toArray()[0];

    if (task === undefined) return;
    const outcome: Outcome = { index, kind: 'failed', reason: 'lost', exitCode: -1, seconds: 0, vessel, attempt: task.attempts, tail: reason, output: false, error };

    // A gang that formed short of its ranks waited for vessels the fleet never gave it.
    if (error === 'GangFormDeadlineExceeded') outcome.capacity = true;
    this.append(outcome);
    await this.ctx.storage.put('problems', [...(await this.ctx.storage.get<string[]>('problems')) ?? [], `${error}: ${reason}`]);
    await this.settle();

    const id = (await this.ctx.storage.get<string>('id')) ?? '';

    const peers = this.sql.exec<{ name: string }>(`SELECT v.name FROM vessels v JOIN members m ON m.vessel = v.name
      WHERE m.idx = ? AND v.state IN ${ALIVE}`, index).toArray();

    const stopped = await Promise.allSettled(peers.map(async ({ name }) => await this.env.VESSEL.getByName(`${id}/${name}`).stop()));

    for (const [at, { name }] of peers.entries()) {
      const each = stopped[at];

      if (each?.status !== 'fulfilled' || !each.value) continue;
      this.runs.gone(name);
      this.beat(name, 'done');
    }

    // Stopping a partial gang must not strand the job's remaining tasks with a pool too small to run them.
    await this.grow();
  }

  /** Done once the job is closed, no task is queued or running, and no vessel can still take one. The job grows to what
   *  its open tasks need, within its capacity (`grow`), so a task still to start that needs more containers at once than
   *  its capacity never runs, and is lost: every one once its capacity is spent. A running task holds its own, and a
   *  gang's rank that ended may leave. A task whose cache read is still out is settled by the method that reads it. */
  private async settle(): Promise<void> {
    const spec = await this.spec();

    if (spec === undefined || (await this.ctx.storage.get<Phase>('phase')) !== 'running' || (await this.ctx.storage.get<boolean>('open')) === true) return;

    if (this.count(`state = 'checking'`) > 0) return;
    const alive = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM vessels WHERE state IN ${ALIVE}`).one()['n']);
    const capacity = await this.capacity(spec);
    // A job without its environment is waiting for it prepared again, and vessels for its open tasks with it.
    const awaiting = (await this.ctx.storage.get<Generation>('environment')) === undefined;
    const stranded = awaiting ? [] : this.sql.exec<{ idx: number; ranks: number }>(`SELECT idx, ${RANKS} AS ranks FROM tasks WHERE state IN ('queued', 'forming') AND ${RANKS} > ?`, capacity).toArray();

    if (stranded.length > 0) {
      // Why the vessels are not there, in their own last distinct failures, most recent first.
      const errors = [...new Set(this.sql.exec<{ error: string }>(`SELECT error FROM vessels WHERE state = 'failed' AND error IS NOT NULL ORDER BY beat DESC, rowid DESC`)
        .toArray().map(({ error }) => error))].slice(0, 3);

      const started = Number(this.sql.exec('SELECT COUNT(*) AS n FROM vessels WHERE boot_ms IS NOT NULL').one()['n']);

      // A snapshot that does not start fails every vessel the same way, so the job names its environment once.
      if (alive === 0 && started === 0 && errors.length > 0) {
        const key = (await this.ctx.storage.get<string>('key')) ?? '';

        await this.ctx.storage.put('problems', [...(await this.ctx.storage.get<string[]>('problems')) ?? [], `no container started from environment ${key.slice(0, 12)}: ${errors[0] ?? ''}`]);
      }

      for (const task of stranded) {
        const left = capacity <= 0 ? 'no vessel was left to run it' : `only ${String(capacity)} of the ${String(task.ranks)} vessels its ranks need were left`;
        const tail = [left, ...errors.map((error) => failureTail('', error))].join('\n');

        this.sql.exec(`UPDATE tasks SET state = 'failed' WHERE idx = ?`, task.idx);
        this.append({ index: task.idx, kind: 'failed', reason: 'lost', exitCode: -1, seconds: 0, vessel: '', attempt: 0, tail, output: false });
      }
    }

    if (this.count(OPEN) > 0) return;
    await this.conclude();
  }

  private async conclude(): Promise<void> {
    // Reading the spec moves the env of a job an earlier Worker created out of it, so this deletes that env too.
    await this.spec();
    await this.ctx.storage.delete('env');
    await this.ctx.storage.put({ phase: 'done' satisfies Phase, finishedAt: Date.now(), owed: ['closed', 'used', 'unpinned'] satisfies Owed[] });
    await this.settleUp();
  }

  /** What the done job still owes, said: the stop of each container it ended alive (`cancel`), its close to the fleet,
   *  its environment's use up to now to the registry, its hold on its bundle, and its runs' use to their classes' stores
   *  (`send`). Each is idempotent and said again at the next alarm until it is taken; the alarm stays until all are: a
   *  stop whose RPC failed once is no container left holding its share of the fleet until its inactivity timeout. */
  private async settleUp(): Promise<void> {
    const id = (await this.ctx.storage.get<string>('id')) ?? '';
    const stopping = (await this.ctx.storage.get<string[]>('stopping')) ?? [];
    const stopped = await Promise.allSettled(stopping.map(async (name) => await this.env.VESSEL.getByName(`${id}/${name}`).stop()));

    const remaining = stopping.filter((name, at) => {
      const result = stopped[at];

      if (result?.status !== 'fulfilled' || !result.value) return true;

      this.runs.gone(name);

      return false;
    });

    await this.ctx.storage.put('stopping', remaining);

    const owed = (await this.ctx.storage.get<Owed[]>('owed')) ?? [];

    const taken = await Promise.allSettled(owed.map(async (each) => {
      if (each === 'closed') await this.env.FLEET.getByName(SINGLE).closed(id);
      else if (each === 'unpinned') await this.env.TASKS.getByName(SINGLE).unpin(id);
      // The environment was in use until now: its recent hour starts here (`ArmadaEnvironments.used`).
      else await this.env.ENVIRONMENTS.getByName(SINGLE).used(await this.environment());
    }));

    const left = owed.filter((each, at) => {
      const told = taken[at];

      if (told?.status === 'rejected') console.error(JSON.stringify({ job: id, owed: each, error: String(told.reason) }));

      return told?.status !== 'fulfilled';
    });

    await this.ctx.storage.put('owed', left);
    await this.send();

    if (remaining.length > 0 || left.length > 0 || this.placement.pending()) await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    else await this.ctx.storage.deleteAlarm();
  }

  /** Ends the job: each task not done fails, `cancelled` by its client or its deadline, or `lost` with its environment;
   *  `short` says which of them ended for want of capacity (`Outcome.capacity`): every one, those not yet on a
   *  container, or none. */
  async cancel(reason: string, why: 'cancelled' | 'lost', short: 'all' | 'unplaced' | 'none' = 'none'): Promise<void> {
    if ((await this.ctx.storage.get<Phase>('phase')) === 'done') return;
    await this.ctx.storage.put({ problems: [...(await this.ctx.storage.get<string[]>('problems')) ?? [], reason], open: false });

    // Each names where it stood: the vessel holding it and its attempt, or none for a task still queued.
    for (const task of this.sql.exec<{ idx: number; state: string; vessel: string | null; attempts: number; started: number | null }>(
      `SELECT idx, state, vessel, attempts, started FROM tasks WHERE state IN ('queued', 'checking', 'forming', 'running', 'landing')`,
    ).toArray()) {
      const held = task.state === 'running' || task.state === 'landing';
      const tail = held ? `${reason}: task ${String(task.idx)} attempt ${String(task.attempts)} still ran on ${task.vessel ?? '?'}` : reason;
      // A task stopped as it ran says how long it ran, so one that ran to a deadline never reads as one that never ran.
      const seconds = held && task.started !== null ? Math.max(0, (Date.now() - task.started) / 1000) : 0;
      const outcome: Outcome = { index: task.idx, kind: 'failed', reason: why, exitCode: -1, seconds, vessel: held ? task.vessel ?? '' : '', attempt: task.attempts, tail, output: false };

      if (short === 'all' || (short === 'unplaced' && !held)) outcome.capacity = true;

      this.sql.exec(`UPDATE tasks SET state = 'failed' WHERE idx = ?`, task.idx);
      this.append(outcome);
    }

    // Its live containers are stopped as it settles up (`settleUp`), which retries a stop that failed until it lands.
    const live = this.sql.exec<{ name: string }>(`SELECT name FROM vessels WHERE state IN ${ALIVE}`).toArray();

    await this.ctx.storage.put('stopping', live.map(({ name }) => name));
    await this.conclude();
  }

  private async watch(): Promise<void> {
    const id = (await this.ctx.storage.get<string>('id')) ?? '';
    const now = Date.now();

    // Repair claims orphaned by an earlier worker's retirement: dead vessels never enter the silent sweep below,
    // and grow cannot turn a task still marked running back into a queued task, however many idle vessels it boots.
    for (const { name } of this.sql.exec<{ name: string }>(`SELECT DISTINCT v.name FROM tasks t JOIN vessels v ON v.name = t.vessel OR v.name = t.dup
      WHERE t.state IN ('running', 'landing') AND v.state IN ('done', 'failed')`).toArray()) {
      if (this.unfinished(name).length > 0) await this.vesselFailed(name, 'the vessel ended with an unfinished claim');
    }

    for (const vessel of this.sql.exec<{ name: string; state: 'waiting' | 'booting' | 'working'; beat: number }>(`SELECT name, state, beat FROM vessels WHERE state IN ${ALIVE}`).toArray()) {
      if (now - vessel.beat <= SILENT_MS[vessel.state]) continue;
      const [stopped] = await Promise.allSettled([this.env.VESSEL.getByName(`${id}/${vessel.name}`).stop()]);

      await this.vesselFailed(vessel.name, `not heard from for ${String(Math.floor((now - vessel.beat) / 1000))} s while ${vessel.state}`, { gone: stopped.status === 'fulfilled' && stopped.value });
    }
  }

  /** Outcomes after `after`, in order, and whether the job is done. */
  async events(after: number): Promise<{ events: { seq: number; outcome: Outcome; at?: number }[]; done: boolean }> {
    const rows = this.sql.exec<{ seq: number; outcome: string; at: number | null }>('SELECT seq, outcome, at FROM events WHERE seq > ? ORDER BY seq LIMIT 2000', after).toArray();
    const done = (await this.ctx.storage.get<Phase>('phase')) === 'done';
    const last = rows.at(-1)?.seq ?? after;
    const more = Number(this.sql.exec('SELECT COUNT(*) AS n FROM events WHERE seq > ?', last).one()['n']) > 0;

    return { events: rows.map((row) => ({ seq: row.seq, outcome: v.parse(OutcomeSchema, JSON.parse(row.outcome)), at: row.at ?? undefined })), done: done && !more };
  }

  /** Each task running now on each container it runs on: a task on its vessel and on the vessel repeating it, a gang
   *  on each rank's. */
  private running(): { index: number; vessel: string; started: number; slot: number }[] {

    return this.sql.exec<{ index: number; vessel: string; started: number; slot: number | null }>(`SELECT idx AS "index", vessel, started, slot FROM tasks
      WHERE state IN ('running', 'landing') AND vessel IS NOT NULL AND idx NOT IN (SELECT idx FROM members)
      UNION ALL SELECT idx, dup, started, dup_slot FROM tasks WHERE state = 'running' AND dup IS NOT NULL
      UNION ALL SELECT m.idx, m.vessel, t.started, NULL FROM members m JOIN tasks t ON t.idx = m.idx WHERE t.state IN ('running', 'landing') AND m.state IN ('running', 'landing')
      ORDER BY 1, 2`).toArray().map((row) => ({ index: row.index, vessel: row.vessel, started: row.started, slot: row.slot ?? 0 }));
  }

  /** The key of the environment the job's containers start from, which `prune` keeps while the job is open. */
  async environment(): Promise<string> {
    return (await this.ctx.storage.get<string>('key')) ?? '';
  }

  /** Task `index`'s status (`TaskStatusSchema`), with every run of it that may still be going (`Runs`), as JSON: an
   *  item is too deep a type for an RPC's. Or why there is none: the job has no such task, or an earlier Worker made the
   *  job and recorded none of its runs, so none can be said to be over. */
  async taskStatus(index: number): Promise<{ readonly status: string } | { readonly refused: string; readonly code: 404 | 409 }> {
    const id = await this.ctx.storage.get<string>('id');
    const task = this.sql.exec<{ state: string; attempts: number; item: string }>('SELECT state, attempts, item FROM tasks WHERE idx = ?', index).toArray()[0];

    if (id === undefined || task === undefined) return { refused: 'no such task', code: 404 };

    if ((await this.ctx.storage.get<boolean>('recorded')) !== true) return { refused: `job ${id} began before its runs were recorded, so none can be said to be over`, code: 409 };
    const phase = (await this.ctx.storage.get<Phase>('phase')) ?? 'done';
    const [last] = this.sql.exec<{ outcome: string }>(`SELECT outcome FROM events WHERE json_extract(outcome, '$.index') = ? ORDER BY seq DESC LIMIT 1`, index).toArray();
    const ended = task.state === 'exited' || task.state === 'failed' ? task.state : undefined;
    const outcome = ended === undefined || last === undefined ? undefined : v.parse(OutcomeSchema, JSON.parse(last.outcome));
    const { item, argv } = v.parse(TaskSchema, JSON.parse(task.item));

    const status: TaskStatus = {
      job: id, phase, index, item, argv, attempt: task.attempts, state: ended ?? (task.state === 'running' || task.state === 'landing' ? 'running' : 'queued'),
      running: this.runs.of(index), exitCode: outcome?.exitCode, reason: outcome?.reason, seconds: outcome?.seconds, vessel: outcome?.vessel, host: outcome?.host,
    };

    return { status: JSON.stringify(status) };
  }

  /** The pushed bundle the job runs from, or null for a command job, one never made, or one done. */
  async bundle(): Promise<string | null> {
    if ((await this.ctx.storage.get<Phase>('phase')) === 'done') return null;
    const run = (await this.spec())?.run;

    return run?.kind === 'task' ? run.bundle ?? null : null;
  }

  async status(): Promise<JobStatus | null> {
    const id = await this.ctx.storage.get<string>('id');

    if (id === undefined) return null;
    const generation = await this.ctx.storage.get<Generation>('environment');

    const vessels = this.sql.exec<{ name: string; state: VesselRow['state']; tasks: number; boot_ms: number | null; boot: string | null; busy_ms: number; error: string | null }>(
      'SELECT name, state, tasks, boot_ms, boot, busy_ms, error FROM vessels ORDER BY rowid',
    ).toArray();

    const red = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM events WHERE json_extract(outcome, '$.kind') = 'exited' AND json_extract(outcome, '$.exitCode') != 0`).one()['n']);
    const spec = await this.spec();

    return {
      id, label: spec?.label ?? '', project: spec?.recipe.repo?.project ?? null,
      phase: (await this.ctx.storage.get<Phase>('phase')) ?? 'done',
      key: (await this.ctx.storage.get<string>('key')) ?? '',
      createdAt: (await this.ctx.storage.get<number>('createdAt')) ?? 0,
      startedAt: (await this.ctx.storage.get<number>('startedAt')) ?? null,
      finishedAt: (await this.ctx.storage.get<number>('finishedAt')) ?? null,
      tasks: {
        total: this.count('1 = 1'), queued: this.count(`state IN ('queued', 'checking')`), running: this.count(`state IN ('running', 'landing')`),
        exited: this.count(`state = 'exited'`), red, failed: this.count(`state = 'failed'`),
      },
      vessels: vessels.map((row) => ({
        name: row.name, state: row.state, tasks: row.tasks, bootMs: row.boot_ms, boot: row.boot === null ? undefined : v.parse(BootSchema, JSON.parse(row.boot)), busyMs: row.busy_ms, error: row.error,
      })),
      problems: (await this.ctx.storage.get<string[]>('problems')) ?? [],
      environment: generation === undefined ? null : { key: generation.key, sha: generation.sha, created: generation.created, seconds: generation.seconds },
      running: this.running(),
    };
  }
}
