import { describe, expect, setSystemTime, test } from 'bun:test';
import * as v from 'valibot';
import { environmentKey, JOB_LEASE_SECONDS, JobSpecSchema, RecipeSchema, refusal, SIZES, type Host, type Json, type Outcome } from '../../src/protocol';
import { ArmadaEnvironments, type Generation } from '../src/environments';
import { ArmadaFleet } from '../src/fleet';
import { gangToken } from '../src/env';
import { ArmadaJob, type Claim } from '../src/job';
import { ArmadaVessel, type VesselSpec } from '../src/vessel';
import { listSchedule } from '../../src/dispatch';
import { container, idleVessels, namespace, READY, readyRegistry, runOf, state, world, type Stored } from './harness';

const generation = READY;

/** A job on a ready environment whose vessels only record that they began, and whose registry records each environment
 *  a job's end says it used. */
async function job(spec: v.InferInput<typeof JobSpecSchema>) {
  const begun: string[] = [];
  const specs: VesselSpec[] = [];
  const used: string[] = [];
  const stopped: string[] = [];
  const stored = state();

  const created = new ArmadaJob(stored.ctx, world({
    VESSEL: namespace((name: string) => ({ begin: async (began: VesselSpec) => { begun.push(name); specs.push(began); }, stop: async () => {
      stopped.push(name);

      return true;
    } })),
    ENVIRONMENTS: namespace(() => ({ used: async (key: string) => { used.push(key); }, ensure: async () => ({ kind: 'ready', generation }) })),
  }));

  await created.create('j1', v.parse(JobSpecSchema, spec));
  await created.alarm();

  return { job: created, begun, specs, used, stopped, stored };
}

const exited = (index: number, vessel: string, exitCode = 0, error?: string): Outcome => ({
  index, kind: 'exited', exitCode, seconds: 1, vessel, attempt: 1, tail: '', output: false, error,
});

/** `vessel` claims, runs and lands its next task, which exits `exitCode`, having thrown `error`. */
async function finish(open: ArmadaJob, vessel: string, exitCode = 0, error?: string): Promise<void> {
  const claim = await open.claim(vessel);

  if (claim === null || 'waitMs' in claim || !(await open.accept(vessel, claim.index, exitCode, { slot: 0, attempt: claim.attempt }))) throw new Error(`${vessel} got no task`);
  await open.complete(vessel, { ...exited(claim.index, vessel, exitCode, error), attempt: claim.attempt }, 1000);
}

describe('a job that ends', () => {
  test('tells the registry it used its environment until then, so the environment\'s recent hour starts at its end', async () => {
    const { job: ending, used } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } });
    const during = [...used];

    await finish(ending, 'v1');

    expect({ during, after: used, key: used[0] === await ending.environment() }).toEqual({ during: [], after: [await ending.environment()], key: true });
  });
});

// #63, #66: a train waited on lower jobs' containers until each one's running task ended, and hit its deadline.
describe('a job whose containers the fleet takes for a job of a higher priority', () => {
  test('queues their tasks again at no cost to their retries or losses, and spends no replacement on them', async () => {
    const { job: open, begun } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 1 });

    // Preempted ten times, past INFRA_ATTEMPTS and the job's replacements, each on its own container.
    for (let at = 1; at <= 10; at += 1) {
      const vessel = `v${String(at)}`;
      const claim = await open.claim(vessel);

      if (claim === null || 'waitMs' in claim || !(await open.accept(vessel, claim.index, 0, { slot: 0, attempt: claim.attempt }))) throw new Error(`${vessel} got no task`);
      await open.preempted(vessel, true);
    }

    await finish(open, 'v11');
    const [landed] = (await open.events(0)).events;

    expect({ begun: begun.length, landed: [landed?.outcome.kind, landed?.outcome.exitCode, landed?.outcome.attempt], vessels: (await open.status())?.vessels?.filter((each) => each.state === 'failed').length })
      .toEqual({ begun: 11, landed: ['exited', 0, 11], vessels: 0 });
  });

  // Dew, 2026-11-18: a 40-minute task, queued again on its job's newest container each time, was recalled five times in a row.
  test('says a vessel protects its container while it runs a task a recall preempted before, and no other', async () => {
    const { job: open } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }], run: { kind: 'command' }, pool: 2 });

    for (const vessel of ['v1', 'v2']) {
      const claim = await open.claim(vessel);

      if (claim === null || 'waitMs' in claim) throw new Error(`${vessel} got no task`);
    }

    const before = [await open.protects('v1'), await open.protects('v2')];

    await open.preempted('v1', true);
    const again = await open.claim('v3');

    if (again === null || 'waitMs' in again) throw new Error('v3 got no task');

    expect({ before, task: again.index, after: [await open.protects('v3'), await open.protects('v2')] })
      .toEqual({ before: [false, false], task: 0, after: [true, false] });
  });
});

describe('a job of size large (#64)', () => {
  test('starts containers of 8 vCPUs in 12 GiB, held as 8 of its fleet\'s, from the environment medium prepares', async () => {
    const { specs } = await job({ recipe: { size: 'large' }, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } });
    const recipe = v.parse(RecipeSchema, {});

    expect({ started: specs.map(({ instance, vcpus }) => [instance, vcpus]), environment: await environmentKey({ ...recipe, size: 'large' }) === await environmentKey(recipe) })
      .toEqual({ started: [[{ vcpu: 8, memoryMib: 12_288, diskMb: 20_000 }, 8]], environment: true });
  });
});

describe('a container\'s slots (Dew, 2026-11-16)', () => {
  test('are capped with the container\'s own memory left beside them, packing or not, one slot or many', async () => {
    const fast = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, mode: 'fast', slots: 2 });
    const alone = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, mode: 'fast' });
    const packing = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, mode: 'efficient' });
    const tasks = SIZES.medium.memoryGiB * 2 ** 30 - 2 * 2 ** 30;

    expect([fast, alone, packing].map(({ specs }) => specs.map((spec) => [spec.slotMemoryBytes, spec.slots])))
      .toEqual([[[Math.floor(tasks / 2), 2]], [[tasks, 1]], [[tasks, 1]]]);
  });
});

describe('a job\'s priority (#60)', () => {
  test('reaches every container it starts, which asks the fleet with it; a job that names none has 0', async () => {
    const urgent = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, priority: 5 });
    const plain = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } });

    expect([urgent.specs.map((spec) => spec.priority), plain.specs.map((spec) => spec.priority)]).toEqual([[5], [0]]);
  });
});

describe('an open job', () => {
  test('starts vessels for items as they come beside those still alive, takes none once closed, and settles once closed and drained', async () => {
    const task = { item: 'a', argv: ['true'] };
    const { job: open, begun } = await job({ recipe: {}, items: [], open: true, run: { kind: 'command' } });
    const before = [...begun];

    expect(await open.add([task])).toBeNull();
    await finish(open, 'v1');
    const drained = (await open.status())?.phase;

    await open.add([task, task]);
    await open.close();
    const late = await open.add([task]);

    await finish(open, 'v1');
    await finish(open, 'v2');

    expect({ before, begun, drained, late, done: (await open.status())?.phase }).toEqual({
      before: [], begun: ['j1/v1', 'j1/v2'], drained: 'running', late: 'the job takes no more items', done: 'done',
    });
  });

  test('refuses an item that does not fit its kind', async () => {
    const { job: open } = await job({ recipe: {}, items: [], open: true, run: { kind: 'command' } });

    expect({ refused: await open.add([{ item: 'a' }]) !== null, tasks: (await open.status())?.tasks.total }).toEqual({ refused: true, tasks: 0 });
  });
});

describe('the claim order', () => {
  test('vessels claim as they free, landing the lanes `listSchedule` computes, ties included', async () => {
    // weights order the queue (heaviest first, index on a tie); durations are each task's busyMs.
    const weights = [9, 4, 8, 4, 8, 1, 6, 9, 2];
    const durations = [5, 3, 5, 3, 5, 3, 5, 3, 5];
    const machines = 3;

    const { job: open } = await job({
      recipe: {},
      items: weights.map((weight, index) => ({ item: { name: `t${String(index)}`, weight }, argv: ['true'] })),
      run: { kind: 'command' },
      pool: machines,
    });

    const queue = weights.map((_, index) => index).sort((left, right) => (weights[right] ?? 0) - (weights[left] ?? 0) || left - right);
    const model = listSchedule(queue.map((index) => durations[index] ?? 0), Array.from({ length: machines }, () => 0));
    const loads = Array.from({ length: machines }, () => 0);
    const lanes: number[][] = Array.from({ length: machines }, () => []);

    for (const expected of queue) {
      let least = 0;

      for (let machine = 1; machine < machines; machine += 1) if ((loads[machine] ?? 0) < (loads[least] ?? 0)) least = machine;
      const vessel = `v${String(least + 1)}`;
      const claim = await open.claim(vessel);

      expect(claim === null || 'waitMs' in claim ? -1 : claim.index).toBe(expected);

      if (claim === null || 'waitMs' in claim) throw new Error('unreachable');
      await open.accept(vessel, claim.index, 0, { slot: 0, attempt: claim.attempt });
      await open.complete(vessel, exited(claim.index, vessel), durations[claim.index] ?? 0);
      lanes[least]?.push(claim.index);
      loads[least] = (loads[least] ?? 0) + (durations[claim.index] ?? 0);
    }

    expect(lanes).toEqual(model.lanes.map((lane) => lane.map((position) => queue[position] ?? -1)));
    expect(await open.claim('v1')).toBeNull();
  });
});

describe('a fresh job', () => {
  test('hands each container one task, retires it once that task ends, and starts another for the next', async () => {
    const { job: open, begun } = await job({
      recipe: {}, items: [0, 1, 2].map((index) => ({ item: { name: `t${String(index)}` }, argv: ['true'] })),
      run: { kind: 'command' }, pool: 2, fresh: true,
    });

    // v1 runs one task, told so (ARMADA_FRESH); asked again, it retires, though tasks wait, and a new vessel takes the
    // next.
    const told = await open.claim('v1');

    if (told === null || 'waitMs' in told) throw new Error('v1 got no task');
    expect(told.env['ARMADA_FRESH']).toBe('1');
    await open.accept('v1', told.index, 0, { slot: 0, attempt: told.attempt });
    await open.complete('v1', { ...exited(told.index, 'v1'), attempt: told.attempt }, 1000);
    expect(await open.claim('v1')).toBeNull();
    await finish(open, 'v2');
    expect(await open.claim('v2')).toBeNull();
    await open.alarm();
    const fresh = begun.filter((name) => name !== 'v1' && name !== 'v2').at(-1);

    if (fresh === undefined) throw new Error('no vessel started for the third task');
    await finish(open, fresh);
    expect(await open.claim(fresh)).toBeNull();
  });

  test('packs nothing beside a task, whatever its mode, and refuses slots', async () => {
    const { job: open } = await job({
      recipe: {}, items: [0, 1].map((index) => ({ item: { name: `t${String(index)}` }, argv: ['true'] })),
      run: { kind: 'command' }, pool: 2, mode: 'efficient', fresh: true,
    });

    const claim = await open.claim('v1');

    if (claim === null || 'waitMs' in claim) throw new Error('v1 got no task');
    // A second slot of the same container gets nothing while its task runs, and nothing after it.
    expect(await open.claim('v1', 1)).toBeNull();
    expect(refusal({ kind: 'command' }, [{ item: 1, argv: ['true'] }], { pool: 1, slots: 2, fresh: true })).toContain('one slot');
  });
});

describe('a job with no deadline', () => {
  test('runs on past six hours while its client renews its lease, its vessels told of no limit, and ends once the client is gone', async () => {
    const task = { recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' as const }, lease: true };
    const unbounded = await job({ ...task, deadline: null, timeout: null });
    const bounded = await job(task);

    for (const each of [unbounded, bounded]) {
      // Made six hours and more ago, its watchdog on time since.
      await each.stored.ctx.storage.put({ createdAt: 0, renewed: Date.now(), watched: Date.now() });
      await each.job.alarm();
    }

    const running = (await unbounded.job.status())?.phase;

    await unbounded.stored.ctx.storage.put('renewed', Date.now() - JOB_LEASE_SECONDS * 1000 - 1);
    await unbounded.job.alarm();

    expect({ running, gone: (await unbounded.job.status())?.phase, bounded: (await bounded.job.status())?.phase, limits: [unbounded.specs[0]?.deadlineAt, unbounded.specs[0]?.timeout] })
      .toEqual({ running: 'running', gone: 'done', bounded: 'done', limits: [null, null] });
  });
});

describe('a budgeted job', () => {
  /** A command item that spends `cost` of its job's budget, queued by `weight`, run on `gang` containers. */
  const priced = (cost: number, weight: number, gang = 1) => ({ item: { cost, weight, gang }, argv: ['true'] });

  /** What `claim` handed out: the task's index, or that the vessel was told to wait. */
  const taken = (claim: Claim | { readonly waitMs: number } | null): number | string => {
    if (claim === null) return 'none';

    return 'waitMs' in claim ? 'wait' : claim.index;
  };

  test('takes the heaviest queued task its budget has left room for, while a dearer one waits for runs to end', async () => {
    const { job: open, begun } = await job({ recipe: {}, items: [priced(3, 3), priced(3, 3), priced(1, 1), priced(1, 1)], run: { kind: 'command' }, pool: 4, mode: 'fast', budget: 4 });
    const order = [taken(await open.claim('v1')), taken(await open.claim('v2')), taken(await open.claim('v3'))];

    await land(open, 'v1', 0, { exitCode: 0 });
    order.push(taken(await open.claim('v1')), taken(await open.claim('v3')));
    await land(open, 'v2', 2, { exitCode: 0 });
    order.push(taken(await open.claim('v2')));

    // Index order would run 0, 1, 2 and 3 at once, spending 8. Each run here starts only within the budget of 4.
    expect({ order, begun }).toEqual({ order: [0, 2, 'wait', 1, 'wait', 3], begun: ['j1/v1', 'j1/v2'] });
  });

  test('starts only the vessels its budget runs at once, where a job without one starts a vessel a task', async () => {
    const items = [priced(3, 1), priced(3, 1), priced(3, 1), priced(3, 1)];
    const budgeted = await job({ recipe: {}, items, run: { kind: 'command' }, pool: 10, mode: 'fast', budget: 6 });
    const unbounded = await job({ recipe: {}, items, run: { kind: 'command' }, pool: 10, mode: 'fast' });

    expect({ budgeted: budgeted.begun.length, unbounded: unbounded.begun.length }).toEqual({ budgeted: 2, unbounded: 4 });
  });

  test('forms a gang a rank at a time as the budget frees, a vessel waiting for the next rank rather than take cheaper work', async () => {
    const { job: open } = await job({ recipe: {}, items: [priced(1, 5), priced(1, 4), priced(1, 3, 2), priced(1, 1)], run: { kind: 'command' }, pool: 4, mode: 'fast', budget: 3 });
    const before = [taken(await open.claim('v1')), taken(await open.claim('v2')), taken(await open.claim('v3')), taken(await open.claim('v4'))];

    await land(open, 'v1', 0, { exitCode: 0 });
    const ranks = await formed(open, ['v3', 'v4']);

    expect({ before, ranks: ['v3', 'v4'].map((name) => [ranks[name]?.index, ranks[name]?.gang?.rank]) }).toEqual({ before: [0, 1, 'wait', 'wait'], ranks: [[2, 0], [2, 1]] });
  });

  test('without a budget, reads no cost: items of any cost run as a job with none would run them', async () => {
    const { job: open } = await job({ recipe: {}, items: [priced(2 ** 62, 1), priced(2 ** 62, 1), priced(2 ** 62, 1)], run: { kind: 'command' }, pool: 3, mode: 'fast' });

    expect([taken(await open.claim('v1')), taken(await open.claim('v2')), taken(await open.claim('v3'))]).toEqual([0, 1, 2]);
  });

  test('refuses an item whose cost is no whole number, or whose runs past its budget, and reads no cost without one', () => {
    const run = { kind: 'command' } as const;
    const refused = (item: Json, budget?: number) => refusal(run, [{ item, argv: ['true'] }], { pool: 4, budget }) !== null;

    // 1e21 is a whole number JSON writes as 1e+21, which the job's SQL would read as no cost at all.
    expect([refused({ cost: 7 }, 6), refused({ cost: 1.5 }, 6), refused({ cost: 'two' }, 6), refused({ cost: 0 }, 6), refused({ cost: 1e21 }, 2 ** 53 - 1), refused({ cost: 4, gang: 2 }, 6), refused({ cost: 3, gang: 2 }, 6), refused({ cost: 'two' })])
      .toEqual([true, true, true, true, true, true, false, false]);
    expect(v.safeParse(JobSpecSchema, { recipe: {}, items: [], run: { kind: 'command' }, budget: 1e21 }).success).toBe(false);
  });
});

describe('a task\'s claim', () => {
  test('runs a pushed task\'s bundle under node with its id and the item as JSON, and a command\'s own argv', async () => {
    const bundle = 'b'.repeat(64);
    const { job: taskJob } = await job({ recipe: {}, items: [{ item: { n: 1 } }], run: { kind: 'task', id: 'square', bundle } });
    const { job: cmdJob } = await job({ recipe: {}, items: [{ item: 'x', argv: ['echo', 'x'] }], run: { kind: 'command' } });
    const [taskClaim, cmdClaim] = [await taskJob.claim('v1'), await cmdJob.claim('v1')].map((claim) => claim === null || 'waitMs' in claim ? undefined : claim);

    expect([taskClaim?.argv, taskClaim?.env['ARMADA_TASK'], taskClaim?.env['ARMADA_ITEM'], taskClaim?.env['ARMADA_ATTEMPT'], cmdClaim?.argv, cmdClaim?.env['ARMADA_TASK'], cmdClaim?.env['ARMADA_ITEM']])
      .toEqual([['node', '/armada/bundle.mjs'], 'square', '{"n":1}', '1', ['echo', 'x'], undefined, '"x"']);
  });

  test('runs a python task\'s bundle with python3 at its own path', async () => {
    const { job: pyJob } = await job({ recipe: {}, items: [{ item: { n: 1 } }], run: { kind: 'task', id: 'square', bundle: 'b'.repeat(64), runtime: 'python' } });
    const claim = await pyJob.claim('v1');

    expect(claim === null || 'waitMs' in claim ? [] : claim.argv).toEqual(['python3', '/armada/bundle.pyz']);
  });
});

describe('a hedged job', () => {
  test('runs its heaviest tasks twice from the start, each copy once the queue reaches its weight, and keeps the first answer', async () => {
    const items = [5, 9, 1, 7].map((weight) => ({ item: { weight }, argv: ['true'] }));
    const { job: hedged } = await job({ recipe: {}, items, run: { kind: 'command' }, hedge: 2 });
    const claims = [];

    for (const vessel of ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7']) {
      const claim = await hedged.claim(vessel);

      claims.push(claim === null || 'waitMs' in claim ? null : [claim.index, claim.duplicate]);
    }

    // The copy on v2 lands first: its answer is the one kept, and the first copy stops.
    const landed = [await hedged.accept('v2', 1, 0), await hedged.accept('v1', 1, 0)];

    await hedged.complete('v2', exited(1, 'v2'), 1000);
    const { events } = await hedged.events(0);

    expect({ claims, landed, still: await hedged.still('v1', 1), events: events.map((event) => [event.outcome.index, event.outcome.vessel]) })
      .toEqual({ claims: [[1, false], [1, true], [3, false], [3, true], [0, false], [2, false], null], landed: [true, false], still: false, events: [[1, 'v2']] });
  });

  test('keeps the first copy\'s verdict, and a red from either copy that ran to its end, never hiding it behind a green', async () => {
    /** v1's copy answers `first` and, where `stored`, lands it; then v2's copy answers `then`, stops when told to, or
     *  loses its container. */
    const verdict = async (first: number, stored: boolean, then: number | 'stopped' | 'lost') => {
      const { job: hedged } = await job({ recipe: {}, items: [{ item: { weight: 9 }, argv: ['true'] }], run: { kind: 'command' }, hedge: 1 });

      await hedged.claim('v1');
      await hedged.claim('v2');
      await hedged.accept('v1', 0, first);

      if (stored) await hedged.complete('v1', exited(0, 'v1', first), 1000);
      const told = await hedged.still('v2', 0);

      if (then === 'stopped') await hedged.stopped('v2', 0);
      else if (then === 'lost') await hedged.vesselFailed('v2', 'the container stopped');
      else if (await hedged.accept('v2', 0, then)) await hedged.complete('v2', exited(0, 'v2', then), 1000);

      if (!stored) await hedged.complete('v1', exited(0, 'v1', first), 1000);
      const { events } = await hedged.events(0);

      // Each event says when it landed, a green held for its twin's end as well.
      return { told, events: events.map((event) => [event.outcome.vessel, event.outcome.exitCode, event.at !== undefined]) };
    };

    expect({
      redFirst: await verdict(1, true, 'stopped'),
      redOverALandingGreen: await verdict(0, false, 1),
      redOverAStoredGreen: await verdict(0, true, 1),
      greenOnceTheOtherStopped: await verdict(0, true, 'stopped'),
      greenBesideAGreen: await verdict(0, true, 0),
      greenOnceTheOtherWasLost: await verdict(0, true, 'lost'),
      firstRedBesideAGreen: await verdict(1, true, 0),
    }).toEqual({
      redFirst: { told: false, events: [['v1', 1, true]] },
      redOverALandingGreen: { told: false, events: [['v2', 1, true]] },
      redOverAStoredGreen: { told: false, events: [['v2', 1, true]] },
      greenOnceTheOtherStopped: { told: false, events: [['v1', 0, true]] },
      greenBesideAGreen: { told: false, events: [['v1', 0, true]] },
      greenOnceTheOtherWasLost: { told: false, events: [['v1', 0, true]] },
      firstRedBesideAGreen: { told: false, events: [['v1', 1, true]] },
    });
  });
});

describe('a hedged task\'s copies', () => {
  test('are a vessel each from the start, even for a job of one item', async () => {
    const { begun } = await job({ recipe: {}, items: [{ item: { weight: 9 }, argv: ['true'] }], run: { kind: 'command' }, hedge: 1, pool: 2 });

    expect(begun).toEqual(['j1/v1', 'j1/v2']);
  });

  test('keep the slot each ran in, whichever answers first', async () => {
    const { job: hedged } = await job({ recipe: {}, items: [{ item: { weight: 9 }, argv: ['true'] }, { item: { weight: 1 }, argv: ['true'] }], run: { kind: 'command' }, hedge: 1, slots: 4 });

    await hedged.claim('v1', 0);
    await hedged.claim('v2', 2);
    await hedged.accept('v2', 0, 0, { slot: 2, attempt: 1 });

    expect((await hedged.status())?.running?.filter((each) => each.index === 0).map((each) => [each.vessel, each.slot])).toEqual([['v2', 2]]);
  });

  test('end with the one outcome the job gave a task it cancelled, even when a green was held for the other copy', async () => {
    const { job: hedged } = await job({ recipe: {}, items: [{ item: { weight: 9 }, argv: ['true'] }], run: { kind: 'command' }, hedge: 1 });

    await hedged.claim('v1');
    await hedged.claim('v2');
    await hedged.accept('v1', 0, 0, { slot: 0, attempt: 1 });
    await hedged.complete('v1', exited(0, 'v1'), 1000);
    await hedged.cancel('cancelled by its client', 'cancelled');
    await hedged.stopped('v2', 0, { slot: 0, attempt: 1 });

    expect((await hedged.events(0)).events.map((event) => [event.outcome.kind, event.outcome.reason])).toEqual([['failed', 'cancelled']]);
  });
});

describe('a run the job no longer counts', () => {
  test('is told to stop, though the task it ran is running again elsewhere, or in another slot of its own vessel', async () => {
    const { job: retried } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, slots: 2, retries: { exitCodes: [3], attempts: 3, backoffSeconds: 0 } });

    await retried.claim('v1', 0);
    // The first run's answer names a retry: the task runs again, here in the vessel's other slot.
    await retried.accept('v1', 0, 3, { slot: 0, attempt: 1 });
    await retried.complete('v1', exited(0, 'v1', 3), 1000);
    await retried.claim('v1', 1);

    expect({ stale: await retried.still('v1', 0, 0), current: await retried.still('v1', 0, 1) }).toEqual({ stale: false, current: true });
  });
});

describe('a job an earlier Worker stored', () => {
  test('runs with the fields added since at their defaults', async () => {
    const { job: earlier, begun, stored } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }], run: { kind: 'command' }, open: true });
    const { slots: _slots, hedge: _hedge, ...before } = v.parse(v.looseObject({ slots: v.number(), hedge: v.number() }), await stored.ctx.storage.get('spec'));

    await stored.ctx.storage.put('spec', before);
    await earlier.add([{ item: 'c', argv: ['true'] }]);

    expect(begun).toEqual(['j1/v1', 'j1/v2', 'j1/v3']);
  });
});

describe('a speculative job\'s idle vessel', () => {
  test('stays for a task about to become a straggler, one vessel a task, and repeats it once it is one', async () => {
    const start = new Date('2026-10-08T12:00:00Z').getTime();

    setSystemTime(new Date(start));

    try {
      const items = [{ item: { weight: 40 }, argv: ['true'] }, { item: { weight: 1 }, argv: ['true'] }];
      const { job: speculative } = await job({ recipe: {}, items, run: { kind: 'command' }, speculative: true });

      await speculative.claim('v1');
      await finish(speculative, 'v2');
      // Task 0 becomes a straggler at 1.5 times its 40 s weight, 60 s in: v2 stays for it, and v3 has none to stay for.
      setSystemTime(new Date(start + 20_000));
      const early = [await speculative.claim('v2'), await speculative.claim('v3')];

      setSystemTime(new Date(start + 61_000));
      const repeated = await speculative.claim('v2');

      expect({ early, repeated: repeated === null || 'waitMs' in repeated ? repeated : [repeated.index, repeated.duplicate] })
        .toEqual({ early: [{ waitMs: 40_000 }, null], repeated: [0, true] });
    } finally {
      setSystemTime();
    }
  });
});

describe('a task\'s outcome', () => {
  test('is one per task: an answer that lands after the job cancelled it adds none', async () => {
    const { job: cancelled } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } });
    const claim = await cancelled.claim('v1');

    await cancelled.accept('v1', claim === null || 'waitMs' in claim ? -1 : claim.index, 0);
    await cancelled.cancel('cancelled by its client', 'cancelled');
    await cancelled.complete('v1', exited(0, 'v1'), 1000);
    const { events } = await cancelled.events(0);

    expect(events.map((event) => [event.outcome.index, event.outcome.kind, event.outcome.reason])).toEqual([[0, 'failed', 'cancelled']]);
  });
});

describe('a task whose container stopped under it', () => {
  test('is queued again for a live vessel twice, and reported lost the third time', async () => {
    const { job: lossy } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } });
    const lost: (number | null)[] = [];

    for (const vessel of ['v1', 'v2', 'v3']) {
      const claim = await lossy.claim(vessel);

      lost.push(claim === null || 'waitMs' in claim ? null : claim.index);
      await lossy.vesselFailed(vessel, 'the wait failed to run: exec() cannot be called on a container that is not running.');
    }

    const { events } = await lossy.events(0);

    expect({ lost, events: events.map((event) => [event.outcome.index, event.outcome.kind, event.outcome.reason, event.outcome.attempt]) })
      .toEqual({ lost: [0, 0, 0], events: [[0, 'failed', 'lost', 3]] });
  });
});

describe('tasks whose containers the platform loses one after another', () => {
  test('are queued again at no cost to their attempts, and run to their answer', async () => {
    const { job: stormy } = await job({ recipe: {}, items: [{ item: { name: 'a', weight: 2 }, argv: ['true'] }, { item: { name: 'b', weight: 1 }, argv: ['true'] }], run: { kind: 'command' }, pool: 2 });
    const start = Date.now();
    const lost: (number | null)[] = [];

    try {
      // Four rounds a minute apart, each running both tasks and losing both containers: past the first loss, each
      // follows the other task's within LOSS_WINDOW_MS.
      for (let round = 0; round < 4; round += 1) {
        const vessels = [`v${String(2 * round + 1)}`, `v${String(2 * round + 2)}`];

        setSystemTime(start + round * 60_000);

        for (const vessel of vessels) {
          const claim = await stormy.claim(vessel);

          lost.push(claim === null || 'waitMs' in claim ? null : claim.index);
        }

        for (const vessel of vessels) await stormy.vesselFailed(vessel, 'the wait failed to run (the container ended: Network connection lost.)');
      }

      await finish(stormy, 'v9');
      await finish(stormy, 'v10');
    } finally {
      setSystemTime();
    }

    const { events, done } = await stormy.events(0);

    expect({ lost, done, events: events.map(({ outcome }) => [outcome.index, outcome.kind, outcome.attempt]) })
      .toEqual({ lost: [0, 1, 0, 1, 0, 1, 0, 1], done: true, events: [[0, 'exited', 5], [1, 'exited', 5]] });
  });
});

describe('a task whose copy\'s vessel was lost with another task', () => {
  test('counts that loss as its own, so its later losses alone fail it', async () => {
    const items = [{ item: { name: 'a', weight: 9 }, argv: ['true'] }, { item: { name: 'b', weight: 1 }, argv: ['true'] }];
    const { job: hedged } = await job({ recipe: {}, items, run: { kind: 'command' }, hedge: 1, slots: 2 });
    const claimed = [];

    // a runs on v1 beside b, and its copy on v2; v1 is lost with both, a goes on on v2, and v2, v3 and v4 are lost
    // under a alone.
    for (const [vessel, slot] of [['v1', 0], ['v1', 1], ['v2', 0]] as const) {
      const claim = await hedged.claim(vessel, slot);

      claimed.push(claim === null || 'waitMs' in claim ? null : [claim.index, claim.duplicate]);
    }

    await hedged.vesselFailed('v1', 'the container ended: Network connection lost.');
    await hedged.vesselFailed('v2', 'the container ended: Network connection lost.');

    for (const vessel of ['v3', 'v4']) {
      const claim = await hedged.claim(vessel);

      claimed.push(claim === null || 'waitMs' in claim ? null : [claim.index, claim.duplicate]);
      await hedged.vesselFailed(vessel, 'the container ended: Network connection lost.');
    }

    expect({ claimed, events: (await hedged.events(0)).events.map(({ outcome }) => [outcome.index, outcome.kind, outcome.reason]) })
      .toEqual({ claimed: [[0, false], [1, false], [0, true], [0, false], [0, false]], events: [[0, 'failed', 'lost']] });
  });
});

describe('a vessel lost after its task answered', () => {
  test('is no evidence of the platform\'s for another task\'s losses', async () => {
    const items = [{ item: { name: 'a', weight: 9 }, argv: ['true'] }, { item: { name: 'b', weight: 1 }, argv: ['true'] }];
    const { job: hedged } = await job({ recipe: {}, items, run: { kind: 'command' }, hedge: 1 });
    const claimed = [];

    for (const vessel of ['v1', 'v2', 'v3']) {
      const claim = await hedged.claim(vessel);

      claimed.push(claim === null || 'waitMs' in claim ? null : [claim.index, claim.duplicate]);
    }

    // a answers green on v1, held for its copy on v2, and v1 is lost after; b is then lost three times alone.
    await hedged.accept('v1', 0, 0);
    await hedged.complete('v1', exited(0, 'v1'), 1000);
    await hedged.vesselFailed('v1', 'the stop check failed to run: Network connection lost.');
    await hedged.vesselFailed('v3', 'the container ended: Network connection lost.');

    for (const vessel of ['v4', 'v5']) {
      const claim = await hedged.claim(vessel);

      claimed.push(claim === null || 'waitMs' in claim ? null : [claim.index, claim.duplicate]);
      await hedged.vesselFailed(vessel, 'the container ended: Network connection lost.');
    }

    expect({ claimed, events: (await hedged.events(0)).events.map(({ outcome }) => [outcome.index, outcome.kind, outcome.reason ?? null]) })
      .toEqual({ claimed: [[0, false], [0, true], [1, false], [1, false], [1, false]], events: [[1, 'failed', 'lost']] });
  });
});

describe('a job\'s pool', () => {
  test('is bounded by the deployment\'s ceiling, not a constant: a job of 725 starts 725 containers', async () => {
    const { begun } = await job({ recipe: {}, items: Array.from({ length: 725 }, (_, index) => ({ item: index, argv: ['true'] })), run: { kind: 'command' }, pool: 725 });

    expect(begun).toHaveLength(725);
  });
});

describe('a vessel lost before it took a task', () => {
  test('is replaced apart from the losses under a task, as many as the job\'s pool, and past them each costs a place in it', async () => {
    const { job: booting, begun } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 12 });
    let lost = 0;

    // Each start fails, every replacement's too, until no place is left to start one in.
    for (; lost < 100 && (await booting.events(0)).done !== true; lost += 1) await booting.vesselFailed((begun.at(-1) ?? '').slice('j1/'.length), 'the first exec exited 137: ');

    // v1, its twelve replacements, then one more for each of the twelve places but the last one lost.
    expect({ lost, begun }).toEqual({ lost: 24, begun: Array.from({ length: 24 }, (_, index) => `j1/v${String(index + 1)}`) });
  });
});

describe('a job whose containers start on hosts of another CPU than its own (#40, #48)', () => {
  // 2026-10-30: just after a deploy, every one of a job's 24 starts landed on AMD 25/1, and a budget of replacements
  // ended it for want of a host it would have had minutes later.
  test('holds each such place back, twice as long each time in a row, until a container boots on its CPU', async () => {
    const zen3: Host = { vendor: 'AuthenticAMD', family: 25, model: 1, name: 'AMD EPYC', level: 3 };
    const items = Array.from({ length: 4 }, (_, index) => ({ item: String(index), argv: ['true'] }));
    const start = Date.now();

    try {
      setSystemTime(start);
      const { job: open, begun } = await job({ recipe: {}, items, run: { kind: 'command' }, pool: 2, cpu: [{ vendor: 'AuthenticAMD', family: 25, model: 17 }] });
      const misplace = async (name: string) => await open.vesselFailed(name, 'its host is another', { misplaced: zen3 });

      const at = async (ms: number) => {
        setSystemTime(start + ms);
        await open.alarm();

        return begun.length;
      };

      // v1 waits; v2 starts on another CPU, and its place waits 30 s, then v3's 60 s.
      await misplace('v2');
      const started = [begun.length, await at(29_000), await at(31_000)];

      await misplace('v3');
      started.push(await at(31_000 + 59_000), await at(31_000 + 61_000));
      // v4's would wait 120 s; v1 boots on a host of its CPU, which then has room, so the place starts again now.
      await misplace('v4');
      await open.booted('v1', 1000);
      started.push(await at(31_000 + 62_000));

      expect({ started, done: (await open.events(0)).done }).toEqual({ started: [2, 2, 3, 3, 4, 5], done: false });
    } finally {
      setSystemTime();
    }
  });
});

describe('a job holding places back after starts on another CPU', () => {
  const zen3: Host = { vendor: 'AuthenticAMD', family: 25, model: 1, name: 'AMD EPYC', level: 3 };
  const cpu = [{ vendor: 'AuthenticAMD', family: 25, model: 17 }];

  test('holds back the place its one task needs, however large its pool, and an earlier budget is no streak', async () => {
    const start = Date.now();

    try {
      setSystemTime(start);
      const { job: open, begun, stored } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 16, cpu });

      // An earlier Worker's budget of such starts, spent.
      await stored.ctx.storage.put('misplaced', 8);
      await open.vesselFailed('v1', 'its host is another', { misplaced: zen3 });
      const held = begun.length;

      setSystemTime(start + 31_000);
      await open.alarm();

      expect({ held, after: begun.length }).toEqual({ held: 1, after: 2 });
    } finally {
      setSystemTime();
    }
  });

  test('holds its last place back no longer than the first hold, however many starts in a row landed on another CPU', async () => {
    const start = Date.now();

    try {
      setSystemTime(start);
      const { job: open, begun } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 1, cpu });

      // Five in a row: a hold that would grow to 480 s.
      for (const [at, name] of [[0, 'v1'], [31_000, 'v2'], [62_000, 'v3'], [93_000, 'v4'], [124_000, 'v5']] as const) {
        setSystemTime(start + at);
        await open.alarm();
        await open.vesselFailed(name, 'its host is another', { misplaced: zen3 });
      }

      const held = begun.length;

      setSystemTime(start + 124_000 + 31_000);
      await open.alarm();

      expect({ held, after: begun.length }).toEqual({ held: 5, after: 6 });
    } finally {
      setSystemTime();
    }
  });

  test('waiting for the fleet past 8 minutes after a start on another CPU is no CpuUnavailable: it waits to its deadline', async () => {
    const start = Date.now();

    try {
      setSystemTime(start);
      const fleet = new ArmadaFleet(state().ctx, world({ FLEET_VCPUS: '16' }));
      const begun: string[] = [];

      const open = new ArmadaJob(state().ctx, world({
        FLEET: namespace(() => fleet),
        VESSEL: namespace((name: string) => ({ begin: async () => { begun.push(name); } })),
        ENVIRONMENTS: readyRegistry(),
      }));

      await open.create('j1', v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 1, cpu }));
      await open.alarm();
      // Its first container lands on another CPU; then another job takes every container of the fleet.
      await open.vesselFailed('v1', 'its host is another', { misplaced: zen3 });

      for (const holder of ['x/v1', 'x/v2', 'x/v3', 'x/v4']) await fleet.acquire(holder, 4, { deadlineAt: start + 3_600_000, priority: 10 });

      setSystemTime(start + 8 * 60_000 + 1_000);
      await open.alarm();
      const waited = (await open.events(0)).events.length;

      // Room again, and its starts keep landing on another CPU: 8 minutes of those end it.
      for (const holder of ['x/v1', 'x/v2', 'x/v3', 'x/v4']) await fleet.release(holder);

      for (let minute = 1; minute <= 9; minute += 1) {
        setSystemTime(start + (8 + minute) * 60_000 + 1_000);
        await open.alarm();
        await open.vesselFailed(begun.at(-1)?.split('/')[1] ?? 'v1', 'its host is another', { misplaced: zen3 });
      }

      setSystemTime(start + 17 * 60_000 + 2_000);
      await open.alarm();

      const [ended] = (await open.events(0)).events;

      expect({ waited, kind: ended?.outcome.kind, pin: ended?.outcome.tail.startsWith('CpuUnavailable') }).toEqual({ waited: 0, kind: 'failed', pin: true });
    } finally {
      setSystemTime();
    }
  });

  test('is not ended for its pin where a container boots on its CPU while the fleet is asked for room', async () => {
    const start = Date.now();

    try {
      setSystemTime(start);
      // The fleet's room, answered at once until a test holds its answer (`held`).
      let held: Promise<number> | null = null;
      let answer: (room: number) => void = () => undefined;
      let enter: () => void = () => undefined;

      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });

      const room = async (): Promise<number> => {
        if (held === null) return 1;
        enter();

        return await held;
      };

      const fleet = { acquire: async () => 'held', room, release: async () => undefined, renews: async () => true, beat: async () => null, opened: async () => undefined, closed: async () => undefined, admits: async () => true, admitJob: async () => true, open: async () => [] };
      const begun: string[] = [];

      const open = new ArmadaJob(state().ctx, world({
        FLEET: namespace(() => fleet),
        VESSEL: namespace((name: string) => ({ begin: async () => { begun.push(name); } })),
        ENVIRONMENTS: readyRegistry(),
      }));

      await open.create('j1', v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 1, cpu }));
      await open.alarm();
      await open.vesselFailed('v1', 'its host is another', { misplaced: zen3 });
      setSystemTime(start + 31_000);
      await open.alarm();
      await open.vesselFailed(begun.at(-1)?.split('/')[1] ?? 'v2', 'its host is another', { misplaced: zen3 });
      setSystemTime(start + 62_000);
      await open.alarm();

      // Eight minutes on, the alarm asks the fleet; meanwhile a replacement boots on a host of its CPU.
      setSystemTime(start + 8 * 60_000 + 1_000);
      held = new Promise<number>((resolve) => {
        answer = resolve;
      });

      const checking = open.alarm();

      // Booted once the alarm has asked the fleet and waits on its answer.
      await entered;
      await open.booted(begun.at(-1)?.split('/')[1] ?? 'v3', 1000);
      answer(1);
      await checking;

      expect((await open.events(0)).events.length).toBe(0);
    } finally {
      setSystemTime();
    }
  });

  test('lets a gang that forms while a place is held back wait for that rank, its start bound counted from the hold\'s end', async () => {
    const start = Date.now();

    // Its gang forming before the start on another CPU, a peer's boot clearing the hold meanwhile; and its gang first
    // joined after it, by a vessel that ran a task of its own first.
    const cases: readonly { readonly spec: v.InferInput<typeof JobSpecSchema>; readonly before: readonly string[]; readonly after: readonly string[]; readonly boots?: string }[] = [
      { spec: { ...gang(3), pool: 3 }, before: ['v1'], after: [], boots: 'v3' },
      { spec: { recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: { gang: 2 }, argv: ['true'] }], run: { kind: 'command' }, pool: 2 }, before: [], after: ['v1'] },
    ];

    try {
      const outcomes = [];

      for (const { spec, before, after, boots } of cases) {
        setSystemTime(start);
        const { job: open, begun } = await job({ ...spec, cpu, gangStartTimeout: 10 });

        for (const name of before) await open.claim(name);
        await open.vesselFailed('v2', 'its host is another', { misplaced: zen3 });
        setSystemTime(start + 1_000);

        if (after.length > 0) await finish(open, 'v1');

        for (const name of after) await open.claim(name);
        setSystemTime(start + 20_000);

        if (boots !== undefined) {
          await open.booted(boots, 1000);
          await open.claim(boots);
        }

        await open.alarm();
        setSystemTime(start + 35_000);
        await open.alarm();
        const replaced = begun.at(-1) ?? '';
        const joined = await open.claim(replaced.slice('j1/'.length));

        outcomes.push({ failed: (await open.events(0)).events.filter(({ outcome }) => outcome.kind === 'failed').length, formed: joined !== null && !('waitMs' in joined) });
      }

      expect(outcomes).toEqual([{ failed: 0, formed: true }, { failed: 0, formed: true }]);
    } finally {
      setSystemTime();
    }
  });

  // 2026-11-02: a lane's probes pinned to AMD 26/17 waited 16 minutes and more while every start landed on 25/17,
  // and the platform places containers by region alone: a pin no host met for MISPLACED_MAX_MS ends its job, which
  // says so, at that time, rather than waiting on it; one whose container works on its CPU, or started on it and sets
  // up, is not ended.
  test('ends, saying why, where no container started on a host of its CPU for 8 minutes and none works', async () => {
    const start = Date.now();

    try {
      const outcomes = [];

      for (const boots of [false, true, 'sets up'] as const) {
        setSystemTime(start);
        const { job: open, stored, begun } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }], run: { kind: 'command' }, pool: 2, cpu });

        // v1 boots on a host of its CPU first, where it does, and runs a task throughout.
        const running = boots === true ? await open.booted('v1', 1000).then(async () => await open.claim('v1')) : null;

        const working = async () => {
          if (running !== null && !('waitMs' in running)) await open.still('v1', running.index, 0, running.attempt);
        };

        // Each start its job made lands on another CPU, the latest each time.
        for (const at of [0, 31_000, 92_000, 213_000, 454_000]) {
          setSystemTime(start + at);
          await working();
          await open.vesselFailed(begun.at(-1)?.split('/')[1] ?? 'v2', 'its host is another', { misplaced: zen3 });
          await open.alarm();
        }

        // A replacement's container starts on its CPU and sets up across the boundary.
        if (boots === 'sets up') await open.onItsCpu('v1');
        setSystemTime(start + 8 * 60_000 - 1_000);
        await working();
        await open.alarm();
        const before = (await open.events(0)).events.length;
        const due = boots === false ? await stored.ctx.storage.getAlarm() : null;

        setSystemTime(start + 8 * 60_000 + 1_000);
        await working();
        await open.alarm();
        const ended = (await open.events(0)).events;

        outcomes.push({ before, due: due === null ? null : due <= start + 8 * 60_000, ended: ended.length, kind: ended[0]?.outcome.kind, capacity: ended[0]?.outcome.capacity, tail: ended[0]?.outcome.tail });
      }

      expect(outcomes).toEqual([
        { before: 0, due: true, ended: 2, kind: 'failed', capacity: true, tail: 'CpuUnavailable: no container of the job started on a host of AuthenticAMD/25/17 in 8 min, the platform placing containers by region alone; the last started on AMD EPYC 25/1 (x86-64-v3)' },
        { before: 0, due: null, ended: 0, kind: undefined, capacity: undefined, tail: undefined },
        { before: 0, due: null, ended: 0, kind: undefined, capacity: undefined, tail: undefined },
      ]);
    } finally {
      setSystemTime();
    }
  });

  test('says at its deadline that its places were held back for want of a host of its CPU', async () => {
    const start = Date.now();

    try {
      setSystemTime(start);
      const { job: open } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 1, cpu, deadline: 60 });

      await open.vesselFailed('v1', 'its host is another', { misplaced: zen3 });
      setSystemTime(start + 31_000);
      await open.alarm();
      await open.vesselFailed('v2', 'its host is another', { misplaced: zen3 });
      setSystemTime(start + 61_000);
      await open.alarm();
      const [ended] = (await open.events(0)).events;

      expect({ kind: ended?.outcome.kind, capacity: ended?.outcome.capacity, tail: ended?.outcome.tail }).toEqual({
        kind: 'failed', capacity: true,
        tail: 'JobDeadlineExceeded: the job did not finish within 60 s, its containers starting on hosts of another CPU than AuthenticAMD/25/17 since one last booted on its own, the last on AMD EPYC 25/1 (x86-64-v3)',
      });
    } finally {
      setSystemTime();
    }
  });
});

describe('a job past its replacements', () => {
  test('runs on in what is left of its pool: a vessel lost past them costs one place, never the places still free', async () => {
    const task = (item: string) => ({ item, argv: ['true'] });
    const { job: open, begun } = await job({ recipe: {}, items: [task('a'), task('b')], open: true, run: { kind: 'command' }, pool: 2 });

    await open.claim('v1');

    // Every start of the other vessel fails, until one costs the job its place.
    for (let lost = 0; lost < 12 && begun.length < 11; lost += 1) await open.vesselFailed((begun.at(-1) ?? '').slice('j1/'.length), 'the first exec exited 137: ');
    await open.vesselFailed((begun.at(-1) ?? '').slice('j1/'.length), 'the first exec exited 137: ');
    const spent = begun.length;

    await open.accept('v1', 0, 0, { slot: 0, attempt: 1 });
    await open.complete('v1', exited(0, 'v1'), 1000);
    await finish(open, 'v1');
    expect(await open.claim('v1')).toBeNull();
    await open.add([task('c')]);
    await open.close();
    const late = begun.at(-1) ?? '';

    await finish(open, late.slice('j1/'.length));

    expect({ spent, after: begun.length, events: (await open.events(0)).events.map(({ outcome }) => [outcome.index, outcome.kind]) })
      .toEqual({ spent: 10, after: 11, events: [[0, 'exited'], [1, 'exited'], [2, 'exited']] });
  });
});

describe('an open job given a gang wider than its vessels reserved', () => {
  test('forms it on vessels that reserve its width, while the vessels before take what they cover, then leave', async () => {
    const reserves = new Map<string, number | undefined>();
    const stored = state();

    const open = new ArmadaJob(stored.ctx, world({
      VESSEL: namespace((name: string) => ({ begin: async (spec: VesselSpec) => { reserves.set(name.slice('j1/'.length), spec.reserve); }, stop: async () => true })),
      ENVIRONMENTS: namespace(() => ({ used: async () => undefined, ensure: async () => ({ kind: 'ready', generation }) })),
    }));

    await open.create('j1', v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }], open: true, run: { kind: 'command' }, pool: 4, mode: 'fast' }));
    await open.alarm();
    await open.add([{ item: { gang: 2 }, argv: ['true'] }, { item: 'b', argv: ['true'] }]);
    // v1 reserved one container's vCPUs: it takes the task it covers, and leaves once none is left.
    const first = await open.claim('v1');

    await open.accept('v1', 0, 0, { slot: 0, attempt: 1 });
    await open.complete('v1', exited(0, 'v1'), 1000);
    const taken = [first, await open.claim('v1')].map((claim) => claim === null || 'waitMs' in claim ? claim : claim.index);
    const ranks = await formed(open, ['v2', 'v3']);

    expect({ taken, reserves: Object.fromEntries(reserves), ranks: ['v2', 'v3'].map((name) => ranks[name]?.gang?.rank) })
      .toEqual({ taken: [0, 2], reserves: { v1: SIZES.medium.vcpus, v2: 2 * SIZES.medium.vcpus, v3: 2 * SIZES.medium.vcpus, v4: 2 * SIZES.medium.vcpus }, ranks: [0, 1] });
  });
});

describe('an open job whose pool its narrower vessels fill', () => {
  test('lets them leave for vessels as wide as its new gang, rather than hold their places waiting for it', async () => {
    const { job: open, begun } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }], open: true, run: { kind: 'command' }, pool: 2, mode: 'fast' });

    await finish(open, 'v1');
    await finish(open, 'v2');
    await open.add([{ item: { gang: 2 }, argv: ['true'] }]);
    const left = [await open.claim('v1'), await open.claim('v2')];

    await open.retired('v1');
    await open.retired('v2');
    await open.alarm();
    const ranks = await formed(open, ['v3', 'v4']);

    expect({ left, begun, ranks: ['v3', 'v4'].map((name) => ranks[name]?.gang?.rank) }).toEqual({ left: [null, null], begun: ['j1/v1', 'j1/v2', 'j1/v3', 'j1/v4'], ranks: [0, 1] });
  });
});

describe('a pushed task\'s job', () => {
  test('holds its bundle while it runs, and none once it is done', async () => {
    const { job: pushed } = await job({ recipe: {}, items: [{ item: 1 }], run: { kind: 'task', id: 'square', bundle: 'b'.repeat(64), runtime: 'node' } });
    const running = await pushed.bundle();

    await finish(pushed, 'v1');

    expect({ running, done: await pushed.bundle() }).toEqual({ running: 'b'.repeat(64), done: null });
  });
});

describe('a job that ended', () => {
  test('says so to the fleet and the registry until each has taken it, its alarm kept until then', async () => {
    const closed: string[] = [];
    let refuse = true;
    const stored = state();

    const ended = new ArmadaJob(stored.ctx, world({
      VESSEL: namespace(() => ({ begin: async () => undefined, stop: async () => true })),
      ENVIRONMENTS: readyRegistry(),
      FLEET: namespace(() => ({
        acquire: async () => 'held', room: async () => Infinity, release: async () => undefined, renews: async () => true, beat: async () => null, opened: async () => undefined, admits: async () => true,
        admitJob: async () => true, open: async () => [],
        closed: async (id: string) => {
          if (refuse) throw new Error('the fleet is not answering');
          closed.push(id);
        },
      })),
    }));

    await ended.create('j1', v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } }));
    await ended.alarm();
    await finish(ended, 'v1');
    const owed = await stored.ctx.storage.getAlarm();

    refuse = false;
    await ended.alarm();

    expect({ done: (await ended.events(0)).done, owed: owed !== null, closed, after: await stored.ctx.storage.getAlarm() }).toEqual({ done: true, owed: true, closed: ['j1'], after: null });
  });
});

describe('a run landing whose vessel restarted', () => {
  test('is still the one landing when it asks again, and its task lands once', async () => {
    const { job: open } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } });
    const claim = await open.claim('v1');
    const attempt = claim === null || 'waitMs' in claim ? 0 : claim.attempt;
    const asked = [await open.accept('v1', 0, 0, { slot: 0, attempt }), await open.accept('v1', 0, 0, { slot: 0, attempt })];

    await open.complete('v1', { ...exited(0, 'v1'), attempt }, 1000);
    await open.complete('v1', { ...exited(0, 'v1'), attempt }, 1000);

    expect({ asked, events: (await open.events(0)).events.length, tasks: (await open.status())?.vessels.find((vessel) => vessel.name === 'v1')?.tasks })
      .toEqual({ asked: [true, true], events: 1, tasks: 1 });
  });
});

describe('an answer of an earlier attempt', () => {
  test('lands nothing for the attempt after it, though the same vessel runs that one', async () => {
    const { job: open } = await job({
      recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, mode: 'fast', slots: 2, hedge: 1,
      retries: { exitCodes: [1], attempts: 2, backoffSeconds: 0 },
    });

    await open.claim('v1', 0);
    await open.claim('v2', 0);
    // v1's green is uploading when its copy's red lands, and the task is queued again.
    expect(await open.accept('v1', 0, 0, { slot: 0, attempt: 1 })).toBe(true);
    expect(await open.accept('v2', 0, 1, { slot: 0, attempt: 1 })).toBe(true);
    await open.complete('v2', { ...exited(0, 'v2', 1), attempt: 1 }, 1000);
    const again = await open.claim('v1', 1);

    expect(await open.accept('v1', 0, 1, { slot: 1, attempt: 2 })).toBe(true);
    // The first green's upload ends now, after the second attempt's red was accepted.
    await open.complete('v1', { ...exited(0, 'v1'), attempt: 1, slot: 0 }, 1000);
    await open.complete('v1', { ...exited(0, 'v1', 1), attempt: 2, slot: 1 }, 1000);

    expect({ again: again === null || 'waitMs' in again ? null : again.attempt, events: (await open.events(0)).events.map(({ outcome }) => [outcome.index, outcome.exitCode, outcome.attempt]) })
      .toEqual({ again: 2, events: [[0, 1, 2]] });
  });
});

describe('a copy\'s stop said again', () => {
  test('stops not the copy of a later attempt its vessel runs now', async () => {
    const { job: open } = await job({
      recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, mode: 'fast', slots: 2, hedge: 1,
      retries: { exitCodes: [1], attempts: 2, backoffSeconds: 0 },
    });

    await open.claim('v1', 0);
    await open.claim('v2', 0);
    // The first attempt ends red, and is run again: its copy on v2 stops, and v2 copies the second attempt.
    await open.accept('v1', 0, 1, { slot: 0, attempt: 1 });
    await open.complete('v1', { ...exited(0, 'v1', 1), attempt: 1 }, 1000);
    await open.stopped('v2', 0, { slot: 0, attempt: 1 });
    await open.claim('v1', 1);
    const copy = await open.claim('v2', 1);

    // v2, restarted, says the first copy's stop again.
    await open.stopped('v2', 0, { slot: 0, attempt: 1 });

    expect({ copy: copy === null || 'waitMs' in copy ? null : [copy.attempt, copy.duplicate], heard: await open.accept('v2', 0, 1, { slot: 1, attempt: 2 }) })
      .toEqual({ copy: [2, true], heard: true });
  });

  test('stops the copy an earlier Worker started, which has no slot recorded', async () => {
    const { job: open, stored } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, mode: 'fast', hedge: 1 });

    await open.claim('v1');
    await open.claim('v2');
    stored.ctx.storage.sql.exec('UPDATE tasks SET dup_slot = NULL');
    await open.stopped('v2', 0, { slot: 0, attempt: 1 });

    expect((await open.status())?.running?.map((run) => run.vessel)).toEqual(['v1']);
  });
});

describe('a vessel\'s watchdog', () => {
  test('bounds a vessel granted capacity by its boot, not by the wait before it; a word from one that ended changes nothing', async () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      const { job: open } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }], run: { kind: 'command' }, pool: 2 });

      await open.moved('v1', 'booting');
      await open.moved('v2', 'waiting');
      setSystemTime(began + 8 * 60_000 + 1);
      await open.alarm();
      const states = (await open.status())?.vessels.map((vessel) => [vessel.name, vessel.state]);

      await open.moved('v1', 'booting');

      expect({ states, late: (await open.status())?.vessels.find((vessel) => vessel.name === 'v1')?.state })
        .toEqual({ states: [['v1', 'failed'], ['v2', 'waiting'], ['v3', 'waiting']], late: 'failed' });
    } finally {
      setSystemTime();
    }
  });
});

describe('a vessel still waiting for room', () => {
  test('leaves the fleet\'s line once the vessels ahead of it hold every task left, and one still needed stays', async () => {
    const items = ['a', 'b', 'c', 'd'].map((item) => ({ item, argv: ['true'] }));
    const { job: open, begun } = await job({ recipe: {}, items, run: { kind: 'command' }, pool: 4 });

    await open.moved('v1', 'booting');
    await finish(open, 'v1');
    await finish(open, 'v1');
    // Two tasks left, and v1 granted: v2, the first in line behind it, is still wanted; v3 and v4 are not.
    const asked = { v2: await open.moved('v2', 'waiting'), v3: await open.moved('v3', 'waiting'), v4: await open.moved('v4', 'waiting') };
    const states = Object.fromEntries((await open.status())?.vessels.map((vessel) => [vessel.name, vessel.state]) ?? []);

    expect({ begun, asked, states }).toEqual({
      begun: ['j1/v1', 'j1/v2', 'j1/v3', 'j1/v4'], asked: { v2: true, v3: false, v4: false },
      states: { v1: 'working', v2: 'waiting', v3: 'done', v4: 'done' },
    });
  });
});

describe('a job on a full fleet', () => {
  // 2026-10-30: 690 vessels waited for 12 jobs on a fleet with room for 12, each asking the fleet twice a minute.
  test('keeps as many vessels waiting as the fleet has room for it, and one while it has none', async () => {
    const fleet = new ArmadaFleet(state().ctx, world({ FLEET_VCPUS: '16' }));
    const begun: string[] = [];
    const items = Array.from({ length: 10 }, (_, index) => ({ item: String(index), argv: ['true'] }));

    // Another job holds every container of the fleet.
    for (const holder of ['x/v1', 'x/v2', 'x/v3', 'x/v4']) await fleet.acquire(holder, 4, { deadlineAt: Date.now() + 3_600_000 });

    const open = new ArmadaJob(state().ctx, world({
      FLEET: namespace(() => fleet),
      VESSEL: namespace((name: string) => ({ begin: async () => { begun.push(name); } })),
      ENVIRONMENTS: readyRegistry(),
    }));

    await open.create('j1', v.parse(JobSpecSchema, { recipe: {}, items, run: { kind: 'command' }, pool: 10 }));
    await open.alarm();
    const full = [...begun];

    // Two of its containers end, and the job grows into their room.
    for (const holder of ['x/v1', 'x/v2']) await fleet.release(holder);
    await open.alarm();
    const freed = [...begun];

    // The other job takes one back before either vessel is granted: the second leaves the line as it next asks.
    await fleet.acquire('x/v5', 4, { deadlineAt: Date.now() + 3_600_000 });
    await open.alarm();
    const asked = { v1: await open.moved('v1', 'waiting'), v2: await open.moved('v2', 'waiting') };

    expect({ full, freed, asked, begun }).toEqual({ full: ['j1/v1'], freed: ['j1/v1', 'j1/v2'], asked: { v1: true, v2: false }, begun: ['j1/v1', 'j1/v2'] });
  });
});

describe('a job growing while the fleet answers', () => {
  test('names each vessel once, though two of its calls grow while the fleet answers the room it has', async () => {
    let answered = Promise.resolve();
    const begun: string[] = [];
    const items = (from: number) => Array.from({ length: 2 }, (_, index) => ({ item: String(from + index), argv: ['true'] }));

    const open = new ArmadaJob(state().ctx, world({
      FLEET: namespace(() => ({
        opened: async () => undefined, closed: async () => undefined,
        room: async () => {
          await answered;

          return Infinity;
        },
      })),
      VESSEL: namespace((name: string) => ({ begin: async () => { begun.push(name); } })),
      ENVIRONMENTS: readyRegistry(),
    }));

    await open.create('j1', v.parse(JobSpecSchema, { recipe: {}, items: items(0), open: true, run: { kind: 'command' }, pool: 8 }));
    await open.alarm();
    const slow = Promise.withResolvers<void>();

    // Items come while its watchdog grows it, and the fleet answers both late.
    answered = slow.promise;
    const grown = Promise.all([open.add(items(2)), open.alarm()]);

    slow.resolve();
    await grown;

    expect(begun).toEqual(['j1/v1', 'j1/v2', 'j1/v3', 'j1/v4']);
  });
});

describe('a vessel the platform refused room after its grant', () => {
  test('waits again in line, still wanted, where its own boot was all the job had', async () => {
    const { job: open } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 1 });

    await open.moved('v1', 'booting');
    // The platform had no room for its container (AccountFull): it waits for room again.
    const asked = await open.moved('v1', 'waiting');

    expect({ asked, state: (await open.status())?.vessels.find((vessel) => vessel.name === 'v1')?.state }).toEqual({ asked: true, state: 'waiting' });
  });
});

describe('a vessel that found no task', () => {
  test('no longer counts toward the pool, so an item an open job takes before the vessel retires gets a vessel', async () => {
    const task = { item: 'a', argv: ['true'] };
    const { job: open, begun } = await job({ recipe: {}, items: [], open: true, run: { kind: 'command' }, pool: 1 });

    await open.add([task]);
    await finish(open, 'v1');
    const idle = await open.claim('v1');

    await open.add([task]);

    expect({ idle, begun }).toEqual({ idle: null, begun: ['j1/v1', 'j1/v2'] });
  });
});

describe('a slotted job', () => {
  test('starts a container for each full share of lanes its tasks fill, not one per task', async () => {
    const items = Array.from({ length: 8 }, () => ({ item: 'a', argv: ['true'] }));
    const { begun } = await job({ recipe: {}, items, run: { kind: 'command' }, pool: 8, slots: 4 });

    expect(begun).toEqual(['j1/v1', 'j1/v2']);
  });

  test('gives one vessel a claim for each of its slots, and says the slot a running task is in', async () => {
    const items = Array.from({ length: 3 }, () => ({ item: 'a', argv: ['true'] }));
    const { job: slotted } = await job({ recipe: {}, items, run: { kind: 'command' }, pool: 8, slots: 4 });
    const claims = await Promise.all([slotted.claim('v1', 0), slotted.claim('v1', 1), slotted.claim('v1', 2)]);
    const status = await slotted.status();

    expect({ indexes: claims.map((claim) => claim === null || 'waitMs' in claim ? -1 : claim.index), running: status?.running }).toEqual({
      indexes: [0, 1, 2],
      running: [{ index: 0, vessel: 'v1', started: status?.running?.[0]?.started ?? 0, slot: 0 }, { index: 1, vessel: 'v1', started: status?.running?.[1]?.started ?? 0, slot: 1 }, { index: 2, vessel: 'v1', started: status?.running?.[2]?.started ?? 0, slot: 2 }],
    });
  });

  test('keeps a vessel whose slots are busy counted alive while the queue is empty, so it grows no more', async () => {
    const task = { item: 'a', argv: ['true'] };
    const { job: open, begun } = await job({ recipe: {}, items: [], open: true, run: { kind: 'command' }, pool: 1, slots: 2 });

    await open.add([task, task]);
    await open.claim('v1', 0);
    await open.claim('v1', 1);
    await open.accept('v1', 0, 0, { slot: 0, attempt: 1 });
    await open.complete('v1', { ...exited(0, 'v1'), slot: 0 }, 1000);
    const idle = await open.claim('v1', 0);
    await open.add([task]);

    expect({ idle, begun }).toEqual({ idle: null, begun: ['j1/v1'] });
  });

  test('requeues every one of a lost vessel\'s tasks, not just one', async () => {
    const items = Array.from({ length: 3 }, () => ({ item: 'a', argv: ['true'] }));
    const { job: slotted } = await job({ recipe: {}, items, run: { kind: 'command' }, pool: 8, slots: 3 });
    const claims = await Promise.all([slotted.claim('v1', 0), slotted.claim('v1', 1), slotted.claim('v1', 2)]);

    await slotted.vesselFailed('v1', 'the container ended');
    const again = await Promise.all([slotted.claim('v2', 0), slotted.claim('v2', 1), slotted.claim('v2', 2)]);

    expect([claims, again].map((each) => each.map((claim) => claim === null || 'waitMs' in claim ? -1 : claim.index))).toEqual([[0, 1, 2], [0, 1, 2]]);
  });

  test('a failed vessel\'s late claim takes nothing and stays failed', async () => {
    const { job: slotted } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }], run: { kind: 'command' }, pool: 8, slots: 3 });

    await slotted.claim('v1', 0);
    await slotted.vesselFailed('v1', 'the container ended');

    expect(await slotted.claim('v1', 1)).toBeNull();
    const status = await slotted.status();

    expect({ vessel: status?.vessels?.find((each) => each.name === 'v1')?.state, queued: status?.tasks.queued }).toEqual({ vessel: 'failed', queued: 2 });
    const again = await slotted.claim('v2', 0);

    expect(again === null || 'waitMs' in again ? null : again.index).toBe(0);
  });

  test('refuses a gang: a gang takes a whole container, which a slotted job\'s containers cannot give it', async () => {
    const { job: open } = await job({ recipe: {}, items: [], open: true, run: { kind: 'command' }, slots: 2 });

    expect({ refused: await open.add([{ item: { gang: 4 }, argv: ['true'] }]) !== null, tasks: (await open.status())?.tasks.total }).toEqual({ refused: true, tasks: 0 });
  });
});

describe('a job none of whose containers starts', () => {
  test('says so once, naming its environment and why, however many vessels failed', async () => {
    const { job: broken, begun } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }], run: { kind: 'command' }, pool: 2 });

    const failing = async () => {
      for (let round = 0; round < 20; round += 1) {
        const alive = begun.filter((name) => !failed.includes(name));

        if (alive.length === 0) return;

        for (const name of alive) {
          failed.push(name);
          await broken.vesselFailed(name.split('/')[1] ?? '', 'the container did not start: snapshot snapshot is not runnable');
        }
      }
    };

    const failed: string[] = [];

    await failing();
    const status = await broken.status();
    const { events } = await broken.events(0);

    expect({ phase: status?.phase, problems: status?.problems, tails: events.map((event) => event.outcome.tail), vessels: failed.length }).toEqual({
      phase: 'done',
      problems: [`no container started from environment ${(status?.key ?? '').slice(0, 12)}: the container did not start: snapshot snapshot is not runnable`],
      tails: [
        'no vessel was left to run it\nthe container did not start: snapshot snapshot is not runnable',
        'no vessel was left to run it\nthe container did not start: snapshot snapshot is not runnable',
      ],
      vessels: 10,
    });
  });

  test('a lost task\'s tail keeps the last three distinct reasons its vessels failed with', async () => {
    const { job: broken, begun } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, pool: 1 });
    const reasons = ['the first way it failed', 'the second way', 'the third way', 'the fourth way', 'the fourth way'];

    for (let round = 0; round < 20; round += 1) {
      const alive = begun.filter((name) => !name.endsWith('-failed'));

      if (alive.length === 0) break;

      for (const name of alive) {
        begun.splice(begun.indexOf(name), 1, `${name}-failed`);
        await broken.vesselFailed(name.split('/')[1] ?? '', reasons.shift() ?? 'the last way');
      }
    }

    const { events } = await broken.events(0);

    expect(events.map((event) => event.outcome.tail)).toEqual(['no vessel was left to run it\nthe last way\nthe fourth way\nthe third way']);
  });
});

describe('a job whose environment\'s snapshot the platform no longer has', () => {
  test('prepares the environment again and starts its vessels from the new snapshot, its task still queued', async () => {
    const recipe = v.parse(RecipeSchema, {});
    const key = await environmentKey(recipe);
    const registry = state();
    let preparations = 0;
    const environments = new ArmadaEnvironments(registry.ctx, world({ PREPARER: namespace(() => ({ begin: async () => { preparations += 1; } })) }));
    const vessels = new Map<string, { readonly vessel: ArmadaVessel; readonly stored: Stored }>();

    // As armada-v2 saw on 2026-10-09: an exec is refused as not started, and the start ends with the snapshot not found.
    const machine = (): Container => {
      let started = '';
      const refusing = container(() => (started === 'gone' ? new Error('The container has not been started') : { exitCode: 0, stdout: 'ready' }));

      Object.assign(refusing, {
        start: (options: ContainerStartupOptions) => { started = options.containerSnapshot?.id ?? ''; },
        monitor: async () => { if (started === 'gone') throw new Error('Snapshot "gone" was not found.'); await Promise.withResolvers<void>().promise; },
      });

      return refusing;
    };

    const env = world({
      ENVIRONMENTS: namespace(() => environments),
      JOB: namespace(() => missing),
      VESSEL: namespace((name) => {
        const held = vessels.get(name) ?? (() => {
          const stored = state(machine());

          return { vessel: new ArmadaVessel(stored.ctx, env), stored };
        })();

        vessels.set(name, held);

        return held.vessel;
      }),
    });

    await registry.ctx.storage.put(`env:${key}`, { state: 'ready', generation: { key, snapshot: { id: 'gone', size: 1 }, sha: null, created: 0, seconds: {} }, lastUsed: 0 });
    const missing = new ArmadaJob(state().ctx, env);

    await missing.create('missing', v.parse(JobSpecSchema, { recipe, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } }));
    await missing.alarm();
    await vessels.get('missing/v1')?.vessel.alarm();
    const lost = await missing.status();

    await environments.prepared({ ...READY, key, snapshot: { id: 'fresh', size: 1 }, created: 1 });
    // A late start from the lost snapshot cannot undo the environment that replaced it.
    await environments.lost(key, 'gone');
    await missing.alarm();
    const snapshots = await Promise.all([...vessels].map(async ([name, { stored }]) => [name, (await stored.ctx.storage.get<VesselSpec>('spec'))?.snapshot]));

    expect({
      preparations, phase: lost?.phase, queued: lost?.tasks.queued, failed: lost?.tasks.failed, vessels: lost?.vessels.map((each) => [each.name, each.state]),
      owed: await registry.ctx.storage.get('debt:gone') !== undefined, snapshots, ready: (await environments.ensure(key, recipe, null)).kind,
    }).toEqual({
      preparations: 1, phase: 'running', queued: 1, failed: 0, vessels: [['v1', 'failed']],
      owed: true, snapshots: [['missing/v1', 'gone'], ['missing/v2', 'fresh']], ready: 'ready',
    });
  });
});

describe('a job whose snapshot is lost while its vessels start', () => {
  const snapshotOf = (id: string): Generation => ({ ...READY, snapshot: { id, size: 1 } });

  test('refills its pool from the new snapshot for each late start from the old one, spending no replacement', async () => {
    let ready: Generation | undefined = snapshotOf('gone');
    const begun: [string, string][] = [];

    const gang = new ArmadaJob(state().ctx, world({
      VESSEL: namespace((name) => ({ begin: async (spec: VesselSpec) => { begun.push([name.split('/')[1] ?? '', spec.snapshot]); }, stop: async () => undefined })),
      ENVIRONMENTS: namespace(() => ({
        ensure: async () => (ready === undefined ? { kind: 'preparing', since: 0 } : { kind: 'ready', generation: ready }),
        lost: async () => { ready = undefined; },
        used: async () => undefined,
      })),
    }));

    await gang.create('j1', v.parse(JobSpecSchema, { recipe: {}, items: [{ item: { gang: 4 }, argv: ['true'] }], run: { kind: 'command' }, pool: 4 }));
    await gang.alarm();
    await gang.vesselFailed('v1', 'the start ended', { missing: 'gone', gone: true });
    ready = snapshotOf('fresh');
    await gang.alarm();

    for (const late of ['v2', 'v3', 'v4']) await gang.vesselFailed(late, 'the start ended', { missing: 'gone', gone: true });
    const status = await gang.status();

    expect({ begun, alive: status?.vessels.filter((each) => each.state === 'waiting').map((each) => each.name), phase: status?.phase }).toEqual({
      begun: [['v1', 'gone'], ['v2', 'gone'], ['v3', 'gone'], ['v4', 'gone'], ['v5', 'fresh'], ['v6', 'fresh'], ['v7', 'fresh'], ['v8', 'fresh']],
      alive: ['v5', 'v6', 'v7', 'v8'],
      phase: 'running',
    });
  });

  test('asks for no environment once it ended while the registry was told', async () => {
    const told = Promise.withResolvers<undefined>();
    let asked = 0;

    const ending = new ArmadaJob(state().ctx, world({
      VESSEL: idleVessels(),
      ENVIRONMENTS: namespace(() => ({
        ensure: async () => {
          asked += 1;

          return { kind: 'ready', generation: snapshotOf('gone') };
        },
        lost: async () => await told.promise,
        used: async () => undefined,
      })),
    }));

    await ending.create('j1', v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } }));
    await ending.alarm();
    const failing = ending.vesselFailed('v1', 'the start ended', { missing: 'gone', gone: true });

    await ending.cancel('cancelled by its client', 'cancelled');
    told.resolve(undefined);
    await failing;

    expect({ asked, phase: (await ending.status())?.phase }).toEqual({ asked: 1, phase: 'done' });
  });
});

describe('a task that failed by itself', () => {
  test('runs again on an exit code or a thrown error its job names, after a doubling backoff, up to its attempts', async () => {
    const task = { item: 'a', argv: ['true'] };
    const retries = { attempts: 3, backoffSeconds: 0, exitCodes: [75], errors: ['FetchError'] };
    const { job: retried } = await job({ recipe: {}, items: [task, task, task], run: { kind: 'command' }, retries });

    // Item 0 fails three named ways and is out of attempts; item 1 fails unnamed; item 2 throws a named error, then passes.
    for (const [exitCode, error] of [[75], [1, 'FetchError'], [75], [2], [1, 'FetchError'], [0]] as const) await finish(retried, 'v1', exitCode, error);
    const { events } = await retried.events(0);

    expect(events.map((event) => [event.outcome.index, event.outcome.exitCode])).toEqual([[0, 75], [1, 2], [2, 0]]);
  });

  test('that waits out its backoff tells a vessel how long to wait, a minute at most', async () => {
    const { job: waiting } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, retries: { attempts: 2, backoffSeconds: 300, exitCodes: [1] } });

    await finish(waiting, 'v1', 1);

    expect(await waiting.claim('v1')).toEqual({ waitMs: 60_000 });
  });
});

const gang = (size: number) => ({ recipe: {}, items: [{ item: { gang: size }, argv: ['true'] }], run: { kind: 'command' as const }, pool: 4 });

/** `vessels` ask in turn until each holds its rank of the gang: their claims, by vessel. */
async function formed(open: ArmadaJob, vessels: readonly string[], start = true): Promise<Record<string, Claim>> {
  const held: Record<string, Claim> = {};

  for (let round = 0; round < 3; round += 1) {
    for (const vessel of vessels) {
      const claim = held[vessel] === undefined ? await open.claim(vessel) : null;

      if (claim !== null && !('waitMs' in claim)) held[vessel] = claim;
    }
  }

  if (start) {
    for (const [name, claim] of Object.entries(held)) {
      if (!(await open.started(name, claim.index, claim.attempt))) throw new Error(`${name}'s launch was refused`);
    }
  }

  return held;
}

/** `vessel` lands its rank's answer, with `landed`'s exit code and the rest on its outcome. */
async function land(open: ArmadaJob, vessel: string, index: number, landed: Partial<Outcome> & { readonly exitCode: number }): Promise<void> {
  const run = await runOf(open, vessel, index);

  if (!(await open.accept(vessel, index, landed.exitCode, run))) throw new Error(`${vessel}'s answer was refused`);
  await open.complete(vessel, { ...exited(index, vessel), attempt: run?.attempt ?? 1, tail: `${vessel} said this`, ...landed }, 1000);
}

describe('a gang task', () => {
  test('a boot loss before joining is replaced before the start bound, and every rank gets the replacement in its rendezvous', async () => {
    const { job: open, begun } = await job({ ...gang(4), gangStartTimeout: 30 });

    expect(await open.claim('v1')).toEqual({ waitMs: 1000 });
    expect(await open.claim('v2')).toEqual({ waitMs: 1000 });
    await open.vesselFailed('v3', 'internal error; reference = boot-loss', { gone: true });
    const ranks = ['v1', 'v2', 'v4', 'v5'];
    const held = await formed(open, ranks);

    expect(begun).toEqual(['j1/v1', 'j1/v2', 'j1/v3', 'j1/v4', 'j1/v5']);
    expect(ranks.map((name) => [held[name]?.gang?.rank, held[name]?.gang?.vessels])).toEqual(ranks.map((_, rank) => [rank, ranks]));
    expect(new Set(Object.values(held).map((claim) => claim.gang?.token)).size).toBe(1);

    for (const name of ranks) await land(open, name, 0, { exitCode: 0 });

    expect(await open.events(0)).toMatchObject({ done: true, events: [{ outcome: { kind: 'exited', exitCode: 0 } }] });
  });

  test('simultaneous first claims and a boot loss do not retire the gang\'s surviving ranks before the replacement joins', async () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      const { job: open } = await job({ ...gang(4), gangStartTimeout: 10 });

      expect(await Promise.all(['v1', 'v2', 'v4'].map(async (name) => await open.claim(name)))).toEqual(Array.from({ length: 3 }, () => ({ waitMs: 1000 })));
      await open.vesselFailed('v3', 'internal error; reference = boot-loss', { gone: true });
      setSystemTime(began + 1000);
      const ranks = ['v1', 'v2', 'v4', 'v5'];
      const held = await formed(open, ranks);

      expect(Object.keys(held).sort()).toEqual([...ranks].sort());
      expect(ranks.map((name) => held[name]?.gang?.vessels)).toEqual(ranks.map(() => ranks));

      for (const name of ranks) await land(open, name, 0, { exitCode: 0 });

      expect((await open.events(0)).done).toBe(true);
      expect((await open.status())?.finishedAt).toBeLessThan(began + 10_000);
    } finally {
      setSystemTime();
    }
  });

  test('a member lost before launch loses the gang whole: it forms anew with the replacement, and the old claims launch and answer nothing', async () => {
    const { job: open, begun } = await job(gang(4));
    const held = await formed(open, ['v1', 'v2', 'v3', 'v4'], false);
    const old = held['v1']?.attempt ?? 0;

    await open.vesselFailed('v3', 'internal error; reference = boot-loss', { gone: true });
    await open.vesselFailed('v3', 'a duplicate failure report', { gone: true });
    const stale = [await open.started('v1', 0, old), await open.still('v1', 0, 0, old)];

    // Each old rank's vessel kills its stale run and says so, as a vessel told no does.
    for (const name of ['v1', 'v2', 'v4']) await open.stopped(name, 0, { slot: 0, attempt: old });
    const ranks = ['v1', 'v2', 'v4', 'v5'];
    const again = await formed(open, ranks);

    for (const name of ranks) await land(open, name, 0, { exitCode: 0 });

    expect({ stale, begun, attempt: again['v5']?.attempt === old + 1, events: (await open.events(0)).events.map(({ outcome }) => [outcome.kind, outcome.exitCode]) })
      .toEqual({ stale: [false, false], begun: ['j1/v1', 'j1/v2', 'j1/v3', 'j1/v4', 'j1/v5'], attempt: true, events: [['exited', 0]] });
  });

  test('a forming gang that loses a joined member forms anew rather than waiting on it', async () => {
    const { job: open, begun } = await job(gang(4));

    await open.claim('v1');
    await open.claim('v2');
    await open.vesselFailed('v2', 'container lost before launch', { gone: true });
    const ranks = ['v1', 'v3', 'v4', 'v5'];
    const held = await formed(open, ranks);

    for (const name of ranks) await land(open, name, 0, { exitCode: 0 });

    expect({ begun, ranks: ranks.map((name) => held[name]?.gang?.rank), events: (await open.events(0)).events.map(({ outcome }) => outcome.kind) })
      .toEqual({ begun: ['j1/v1', 'j1/v2', 'j1/v3', 'j1/v4', 'j1/v5'], ranks: [0, 1, 2, 3], events: ['exited'] });
  });

  test('a gang failed by its launch bound refills the pool for the next task without starting an extra replacement', async () => {
    const began = Date.now();

    try {
      const spec = gang(4);
      setSystemTime(began);
      const { job: open, begun } = await job({ ...spec, items: [...spec.items, ...spec.items], gangStartTimeout: 10 });

      await formed(open, ['v1', 'v2', 'v3', 'v4'], false);
      setSystemTime(began + 10_000);
      await open.alarm();
      expect(begun).toEqual(Array.from({ length: 8 }, (_, index) => `j1/v${String(index + 1)}`));
      expect((await open.status())?.vessels.filter((vessel) => vessel.state === 'working' || vessel.state === 'waiting')).toHaveLength(4);

      const names = ['v5', 'v6', 'v7', 'v8'];

      await formed(open, names);

      for (const name of names) await land(open, name, 1, { exitCode: 0 });

      const events = await open.events(0);

      expect(events.done).toBe(true);
      expect(events.events.map(({ outcome }) => [outcome.index, outcome.kind])).toEqual([[0, 'failed'], [1, 'exited']]);
    } finally {
      setSystemTime();
    }
  });

  test('a forming gang that nothing of its job holds back fails at its start bound, naming the ranks it has, and lets them go (#67)', async () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      const { job: open, stopped } = await job({ ...gang(4), gangStartTimeout: 10 });

      // Two of its four vessels ever ask: the fleet has no room for the others, and nothing of the job runs to free one.
      setSystemTime(began + 1_000);

      for (const name of ['v1', 'v2']) expect(await open.claim(name)).toEqual({ waitMs: 1000 });

      setSystemTime(began + 10_000);
      await open.alarm();
      expect((await open.events(0)).events).toHaveLength(0);
      setSystemTime(began + 11_000);
      await open.alarm();

      expect(await open.events(0)).toMatchObject({ done: true, events: [{ outcome: {
        error: 'GangFormDeadlineExceeded', kind: 'failed', seconds: 0, vessel: '', capacity: true,
        tail: 'gang formed 2 of 4 ranks within its 10 s start bound, with nothing of its job running to free a vessel for it',
      } }] });
      expect(stopped).toEqual(['j1/v1', 'j1/v2']);
    } finally {
      setSystemTime();
    }
  });

  test('a task stopped with its job as it ran says how long it ran', async () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      const { job: open } = await job({ ...gang(2), gangStartTimeout: 10 });

      await formed(open, ['v1', 'v2']);
      setSystemTime(began + 90_000);
      await open.cancel('JobDeadlineExceeded: the job did not finish within 90 s', 'cancelled');

      expect(await open.events(0)).toMatchObject({ events: [{ outcome: { seconds: 90, vessel: 'v1',
        tail: 'JobDeadlineExceeded: the job did not finish within 90 s: task 0 attempt 1 still ran on v1' } }] });
    } finally {
      setSystemTime();
    }
  });

  test('a forming gang waits for a rank busy past its start bound, which counts only once it formed (#35)', async () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      const { job: open } = await job({ recipe: {}, run: { kind: 'command' }, pool: 2, gangStartTimeout: 300, items: [{ item: 'plain', argv: ['true'] }, { item: { gang: 2 }, argv: ['true'] }] });
      const plain = await open.claim('v1');

      // v2 forms the gang and waits on v1, whose plain task runs 6 min, past the bound.
      expect(await open.claim('v2')).toEqual({ waitMs: 1000 });

      for (let minute = 1; minute <= 6; minute += 1) {
        setSystemTime(began + minute * 60_000);
        await open.still('v1', 0);
        await open.claim('v2');
        await open.alarm();
      }

      if (plain === null || 'waitMs' in plain) throw new Error('v1 got no plain task');
      await land(open, 'v1', plain.index, { exitCode: 0 });
      const held = await formed(open, ['v1', 'v2']);

      for (const name of ['v1', 'v2']) await land(open, name, 1, { exitCode: 0 });

      expect({ ranks: [held['v2']?.gang?.rank, held['v1']?.gang?.rank], events: (await open.events(0)).events.map(({ outcome }) => [outcome.index, outcome.kind]) })
        .toEqual({ ranks: [0, 1], events: [[0, 'exited'], [1, 'exited']] });
    } finally {
      setSystemTime();
    }
  });

  test('all claims handed out still have a deadline, the job\'s next alarm once they are, until every actual launch is acknowledged', async () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      const { job: open, stopped, stored } = await job({ ...gang(4), gangStartTimeout: 10 });

      setSystemTime(began + 1_000);
      await formed(open, ['v1', 'v2', 'v3', 'v4'], false);
      expect(await stored.ctx.storage.getAlarm()).toBe(began + 11_000);

      for (const name of ['v1', 'v2', 'v3']) expect(await open.started(name, 0, 1)).toBe(true);
      setSystemTime(began + 11_000);
      await open.alarm();

      expect(await open.events(0)).toMatchObject({ done: true, events: [{ outcome: { error: 'GangStartDeadlineExceeded', tail: 'gang start deadline exceeded after 10 s: not every rank launched (pending ranks 3)' } }] });
      expect(stopped).toEqual(['j1/v1', 'j1/v2', 'j1/v3', 'j1/v4']);
      expect(await open.started('v4', 0, 1)).toBe(false);
      expect(await open.accept('v1', 0, 0)).toBe(false);
    } finally {
      setSystemTime();
    }
  });

  test('a fully launched gang outlives its start deadline, and stale attempts cannot acknowledge a new launch', async () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      const { job: open, stored } = await job({ ...gang(2), gangStartTimeout: 10 });

      await formed(open, ['v1', 'v2']);
      // As an earlier Worker left it: a launch time it never filled, which says nothing of the ranks' launch (#35).
      stored.ctx.storage.sql.exec('ALTER TABLE members ADD COLUMN started INTEGER');
      setSystemTime(began + 11_000);
      await open.alarm();
      expect((await open.events(0)).events).toHaveLength(0);
      await open.vesselFailed('v2', 'container lost while running', { gone: true });
      await formed(open, ['v1', 'v3'], false);

      expect(await open.started('v1', 0, 1)).toBe(false);
      expect(await open.started('v1', 0, 2)).toBe(true);
      expect(await open.still('v1', 0, 0, 1)).toBe(false);
    } finally {
      setSystemTime();
    }
  });

  test('is refused unless it is a whole number of containers the pool holds', () => {
    const items = (size: number) => [{ item: { gang: size }, argv: ['true'] }];

    expect([refusal({ kind: 'command' }, items(2), { pool: 2 }), refusal({ kind: 'command' }, items(3), { pool: 2 }), refusal({ kind: 'command' }, items(1.5), { pool: 4 })])
      .toEqual([null, 'item 0\'s gang is a whole number of containers from 1 to 2, the job\'s pool', 'item 0\'s gang is a whole number of containers from 1 to 4, the job\'s pool']);
  });

  test('starts a vessel per rank, keeps the first waiting until every rank joined, and gives each its rank, the gang and one token', async () => {
    const { job: open, begun } = await job(gang(2));
    const first = await open.claim('v1');
    const held = await formed(open, ['v1', 'v2']);
    const ranks = ['v1', 'v2'].map((vessel) => [held[vessel]?.env['ARMADA_RANK'], held[vessel]?.env['ARMADA_WORLD'], held[vessel]?.gang?.vessels, held[vessel]?.gang?.rank]);

    // The attempt's token, derived from the bearer, so a hub checks it with no storage (`gangToken`).
    const token = await gangToken('t'.repeat(32), 'j1', 0, 1);

    expect({ begun, first, ranks, tokens: [...new Set(Object.values(held).map((claim) => claim.gang?.token))] })
      .toEqual({ begun: ['j1/v1', 'j1/v2'], first: { waitMs: 1000 }, ranks: [['0', '2', ['v1', 'v2'], 0], ['1', '2', ['v1', 'v2'], 1]], tokens: [token] });
  });

  test('lands rank 0\'s outcome once every rank exited 0, and the first failing rank\'s at once, stopping the others', async () => {
    const { job: green } = await job(gang(2));
    await formed(green, ['v1', 'v2']);

    await land(green, 'v2', 0, { exitCode: 0 });
    const early = (await green.events(0)).events.length;

    await land(green, 'v1', 0, { exitCode: 0, artifacts: true });
    const { job: red } = await job(gang(2));

    await formed(red, ['v1', 'v2']);
    await land(red, 'v2', 0, { exitCode: 3, artifacts: true });
    const outcomes = [...(await green.events(0)).events, ...(await red.events(0)).events].map((event) => [event.outcome.vessel, event.outcome.exitCode, event.outcome.tail, event.outcome.artifacts ?? false]);

    expect({ early, outcomes, stillRank0: await red.still('v1', 0) })
      .toEqual({ early: 0, outcomes: [['v1', 0, 'v1 said this', true], ['v2', 3, 'rank 1 of 2:\nv2 said this', false]], stillRank0: false });
  });

  test('lands a failing rank\'s outcome with no output, though that rank wrote one small enough to ride in it: its job serves none', async () => {
    const { job: red } = await job(gang(2));

    await formed(red, ['v1', 'v2']);
    await land(red, 'v2', 0, { exitCode: 3, output: true, value: 'rank 1 wrote this', inline: true });
    const [landed] = (await red.events(0)).events.map((event) => event.outcome);

    expect({ output: landed?.output, value: landed?.value, inline: landed?.inline, served: await red.fileOf(0, 'output') })
      .toEqual({ output: false, value: undefined, inline: undefined, served: null });
  });

  test('is lost when fewer vessels are left than its ranks and no replacement may start, while the rest of the job runs on', async () => {
    const plain = ['a', 'b', 'c', 'd'].map((name) => ({ item: { name, weight: 1 }, argv: ['true'] }));
    const { job: lossy, begun } = await job({ recipe: {}, items: [...plain, { item: { gang: 2 }, argv: ['true'] }], run: { kind: 'command' }, pool: 2 });
    const alive = ['v1', 'v2'];
    const start = Date.now();

    try {
      // Eight vessels lost under tasks spend the job's replacements, each loss alone, eleven minutes after the last:
      // each counts against its task's attempts.
      for (let lost = 1; lost <= 8; lost += 1) {
        const vessel = alive.shift() ?? '';

        setSystemTime(start + lost * 11 * 60_000);
        await lossy.claim(vessel);
        await lossy.vesselFailed(vessel, 'container lost', { gone: true });
        alive.push((begun.at(-1) ?? '').slice('j1/'.length));
      }
    } finally {
      setSystemTime();
    }

    const [first = '', second = ''] = alive;

    await finish(lossy, first);
    await finish(lossy, first);
    await formed(lossy, [first, second]);
    await lossy.vesselFailed(second, 'container lost', { gone: true });
    const { events, done } = await lossy.events(0);

    expect({ done, events: events.map(({ outcome }) => [outcome.index, outcome.kind, outcome.reason ?? null]) })
      .toEqual({ done: true, events: [[0, 'failed', 'lost'], [1, 'failed', 'lost'], [2, 'exited', null], [3, 'exited', null], [4, 'failed', 'lost']] });
  });

  test('runs on to its answer when a rank that exited green retires its vessel before the others land', async () => {
    const { job: open } = await job(gang(2));

    await formed(open, ['v1', 'v2']);
    await land(open, 'v2', 0, { exitCode: 0 });
    // Nothing is queued for v2 any more: it retires while rank 0 still runs.
    expect(await open.claim('v2')).toBeNull();
    await open.retired('v2');
    const still = await open.still('v1', 0);

    await land(open, 'v1', 0, { exitCode: 0 });

    expect({ still, events: (await open.events(0)).events.map(({ outcome }) => [outcome.index, outcome.kind, outcome.exitCode]) }).toEqual({ still: true, events: [[0, 'exited', 0]] });
  });

  test('is lost whole with any rank: the others stop, and it forms again from the vessels left and a replacement', async () => {
    const { job: lossy, begun } = await job(gang(2));

    await formed(lossy, ['v1', 'v2']);
    await lossy.vesselFailed('v2', 'the wait failed to run: Network connection lost.');
    const stopped = await lossy.still('v1', 0);
    const again = await formed(lossy, ['v1', 'v3']);

    expect({ stopped, begun, again: ['v1', 'v3'].map((vessel) => [again[vessel]?.gang?.rank, again[vessel]?.attempt]), events: (await lossy.events(0)).events })
      .toEqual({ stopped: false, begun: ['j1/v1', 'j1/v2', 'j1/v3'], again: [[0, 2], [1, 2]], events: [] });
  });
});

describe('a job deadline', () => {
  test('bounds an unfinished job from its creation, independently of its task timeout', async () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      const { job: open, stopped, stored } = await job({ recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, deadline: 20 });

      await open.claim('v1');
      setSystemTime(began + 19_999);
      await open.alarm();
      expect((await open.events(0)).events).toHaveLength(0);
      expect(await stored.ctx.storage.getAlarm()).toBe(began + 20_000);
      setSystemTime(began + 20_000);
      await open.alarm();

      // The outcome names the vessel that still held the task and its attempt.
      expect(await open.events(0)).toMatchObject({ done: true, events: [{ outcome: {
        kind: 'failed', reason: 'lost', vessel: 'v1', attempt: 1,
        tail: 'JobDeadlineExceeded: the job did not finish within 20 s: task 0 attempt 1 still ran on v1',
      } }] });
      expect((await open.events(0)).events[0]?.outcome.capacity).toBeUndefined();
      expect(stopped).toEqual(['j1/v1']);

      // A gang whose containers never got the fleet's capacity says so, not a bare deadline (#49).
      const { job: starved } = await job({ recipe: {}, items: [{ item: { gang: 2 }, argv: ['true'] }], run: { kind: 'command' }, deadline: 20 });

      setSystemTime(began + 40_000);
      await starved.alarm();
      expect((await starved.events(0)).events.map(({ outcome }) => [outcome.tail, outcome.capacity])).toEqual([[
        'JobDeadlineExceeded: the job did not finish within 20 s, with 2 containers still waiting for capacity: 8 vCPUs at once for a gang of 2, under the fleet\'s cap of 1500',
        true,
      ]]);
    } finally {
      setSystemTime();
    }
  });
});
