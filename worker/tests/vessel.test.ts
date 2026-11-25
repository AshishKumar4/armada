import { describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INPUTS_DIR, type Boot, type Cpu, type Host, type Outcome } from '../../src/protocol';
import { argvOf, CPU_INFO, INACTIVITY_MS, KEEP_MASK, MASK, MASK_VALUES, resumeArchive, STOPPED, TAKING, TAKING_DIR, TASK_GROUP, UNPACK_INPUT, unpackInputs, usageOf } from '../src/container';
import { ArmadaFleet } from '../src/fleet';
import type { Claim, Gang } from '../src/job';
import { GANG_DOWN, GANG_UP, RELAY_LOG, RELAY_PY } from '../src/relay';
import { ArmadaVessel, INPUTS_AT_ONCE, TAIL_BYTES, tailOf, type VesselSpec } from '../src/vessel';
import { bundleKey, resumeKey, runKey } from '../src/env';
import { bucket, container, namespace, state, world } from './harness';


/** A task's artifacts archive: gzip, whose bytes are not text. */
const ARCHIVE = Bun.gzipSync('a kept file');

const spec: VesselSpec = {
  jobId: 'job', name: 'v1', snapshot: 'snapshot', instance: 'standard-4', vcpus: 4, workdir: '/home/ci/work', commit: null,
  tmpfs: [], files: {}, bundle: null, output: false, timeout: 600,
};

/** A job with `count` tasks to hand out, each `claim` under its own index: each claim after them gets none. */
function once(claim: Claim, count = 1, more: (index: number) => Partial<Claim> = () => ({})) {
  const given = { done: false, claims: 0 };

  return {
    given,
    next: async () => {
      if (given.done) return null;
      given.claims += 1;
      given.done = given.claims >= count;

      return { ...claim, ...more(given.claims - 1), index: given.claims - 1 };
    },
  };
}

/** How a test's one task meets its vessel: what its cgroup reads, what its output file holds when the job keeps
 *  outputs, when the platform says it stops the container, how long before the object started the task was launched
 *  when the runtime restarted it, whether its artifacts packed, and its claim's gang rank. */
interface Run {
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly usage?: { readonly exitCode: number; readonly stdout: string } | Error;
  readonly out?: string;
  readonly stopping?: string;
  readonly launched?: number;
  readonly packed?: boolean;
  /** What packing its artifacts gives, where it does not pack them. */
  readonly pack?: { readonly exitCode: number; readonly stdout: string };
  readonly gang?: Gang;
  readonly startAllowed?: boolean;
  /** For a pushed task: what reading its runner's answer marker gives. */
  readonly marker?: { readonly exitCode: number; readonly stdout: string } | Error;
  /** How many tasks its job has, and the fleet its vessel holds its vCPUs from. */
  readonly tasks?: number;
  readonly fleet?: object;
  /** The CPU its job requires, and what its host's /proc/cpuinfo says. */
  readonly cpu?: readonly Cpu[];
  readonly cpuinfo?: string;
  /** The waits that find the task still running before it exits; its job's task limit and deadline. */
  readonly pending?: number;
  readonly timeout?: number | null;
  readonly deadlineAt?: number | null;
  /** Other jobs' artifacts its job takes, and which of them R2 holds, by key; and what each read of R2 waits
   *  on before it answers. */
  readonly inputs?: VesselSpec['inputs'];
  readonly held?: readonly string[];
  readonly reading?: (key: string) => Promise<void>;
  /** Whether its job says it runs a task a recall preempted before (`ArmadaJob.protects`). */
  readonly protects?: boolean;
  /** What its claims say besides (`Claim.resume`, `Claim.inputs`), the exit its task makes, and which runs its job
   *  keeps the log of (`JobSpec.logs`). */
  readonly claimed?: Partial<Pick<Claim, 'resume' | 'inputs' | 'secrets'>>;
  /** What each claim says besides, by its index, where they differ. */
  readonly claimedOf?: (index: number) => Partial<Pick<Claim, 'inputs'>>;
  readonly exit?: number;
  readonly logs?: VesselSpec['logs'];
  /** The tasks its container runs at once (`VesselSpec.slots`). */
  readonly slots?: number;
}

/** A task through a vessel whose waits the platform loses `lost` times before the task's exit is read. */
async function run(lost: number, {
  argv: words = ['true'], env = {}, usage = { exitCode: 0, stdout: '' }, out, stopping = '', launched, packed = false, pack, gang, startAllowed = true, marker, tasks = 1,
  fleet = { acquire: async () => 'held', release: async () => undefined, renews: async () => true, beat: async () => null }, cpu, cpuinfo = '', pending = 0, timeout = spec.timeout, deadlineAt,
  inputs, held = [], reading, protects = false, claimed = {}, claimedOf, exit = 0, logs, slots,
}: Run = {}) {
  const completed: Outcome[] = [];
  // The exit code each answer was weighed by against another copy's (`ArmadaJob.accept`).
  const accepts: number[] = [];
  const failed: string[] = [];
  const misplaced: (Host | undefined)[] = [];
  const execs: (readonly string[])[] = [];
  const envs: (Readonly<Record<string, string>> | undefined)[] = [];
  const piped = new Map<string, string>();
  const started: { name: string; index: number; attempt: number; afterLaunch: boolean; stored: boolean }[] = [];
  // Each word that the fleet took the vessel's container for a job of a higher priority: whether it was gone.
  const preempted: boolean[] = [];
  const task = once({ index: 0, attempt: 1, argv: [...words], env: { ...env }, secrets: [], duplicate: false, gang, ...claimed }, tasks, claimedOf);
  let retired = false;
  let waits = 0;

  const stored = state(container((argv, options) => {
    execs.push(argv);
    envs.push(options?.env);

    if (argv[2] === usageOf(TASK_GROUP)) return usage;

    if (argv[2] === STOPPED) return { exitCode: 0, stdout: stopping };

    if (argv[2] === CPU_INFO) return { exitCode: 0, stdout: cpuinfo };

    if (pack !== undefined && (argv[2] ?? '').includes('tar -czf')) return pack;

    if (argv[0] === 'stat' && argv[3] === '/armada/task/artifacts.tar.gz') return packed ? { exitCode: 0, stdout: String(ARCHIVE.byteLength) } : { exitCode: 1, stdout: '' };

    if (argv[0] === 'stat' && argv[3] === '/armada/task/out') return out === undefined ? { exitCode: 1, stdout: '' } : { exitCode: 0, stdout: String(new TextEncoder().encode(out).byteLength) };

    if (argv[0] === 'stat') return { exitCode: 0, stdout: '0' };

    if (argv[0] === 'cat' && argv[1] === '/armada/task/artifacts.tar.gz') return { exitCode: 0, stdout: '', bytes: ARCHIVE };

    if (argv[0] === 'head' && argv[3] === '/armada/task/answer') return marker ?? { exitCode: 1, stdout: '' };

    if (argv[0] === 'cat') return { exitCode: 0, stdout: argv[1] === '/armada/task/out' ? out ?? '' : '' };

    if (argv[3] !== 'wait') return { exitCode: 0, stdout: (argv[2] ?? '').includes('echo ready') ? 'ready\n' : '' };
    waits += 1;

    if (waits <= lost) return new Error('Network connection lost.');

    return { exitCode: 0, stdout: waits <= lost + pending ? '' : `${String(exit)}\n` };
  }, (argv, body) => { if (argv[3] === 'pipe-in') piped.set(argv[4] ?? '', body); }));

  const job = {
    onItsCpu: async () => undefined,
    booted: async () => undefined,
    moved: async () => true,
    claim: task.next,
    started: async (name: string, index: number, attempt: number) => {
      started.push({ name, index, attempt, afterLaunch: execs.some((argv) => argv[3] === 'launch'), stored: (await stored.ctx.storage.get('slot:0')) !== undefined });

      return startAllowed;
    },
    stopped: async () => undefined,
    still: async () => true,
    accept: async (_name: string, _index: number, exitCode: number) => {
      accepts.push(exitCode);

      return true;
    },
    complete: async (_name: string, outcome: Outcome) => { completed.push(outcome); },
    retired: async () => { retired = true; },
    preempted: async (_name: string, gone: boolean) => { preempted.push(gone); },
    protects: async () => protects,
    vesselFailed: async (_name: string, error: string, how?: { readonly misplaced?: Host }) => {
      failed.push(error);
      misplaced.push(how?.misplaced);
    },
  };

  // A pushed task's bundle, and other jobs' artifacts, which its container takes in at boot.
  const artifacts = bucket(new Map([...marker === undefined ? [] : [[bundleKey('d'.repeat(64)), 'export {};'] as const], ...held.map((key) => [key, `the archive at ${key}`] as const)]));

  if (reading !== undefined) {
    const get = artifacts.get.bind(artifacts);

    artifacts.get = async (key: string) => {
      await reading(key);

      return await get(key);
    };
  }

  const vessel = new ArmadaVessel(stored.ctx, world({ JOB: namespace(() => job), ARTIFACTS: artifacts, FLEET: namespace(() => fleet) }));

  await vessel.begin({ ...spec, output: out !== undefined, bundle: marker === undefined ? null : 'd'.repeat(64), cpu, timeout, deadlineAt, inputs, logs, slots });

  // An object the runtime restarted under its task finds that task, launched `launched` ms before it started, in
  // storage.
  if (launched !== undefined) {
    task.given.done = true;
    await stored.ctx.storage.put({ state: 'working', 'slot:0': { claim: { index: 0, attempt: 1, argv: ['true'], secrets: [], duplicate: false }, startedAt: Date.now() - launched } });
  }

  for (let alarm = 0; alarm < 4; alarm += 1) await vessel.alarm();

  return { exits: completed.map((outcome) => outcome.exitCode), accepts, failed, misplaced, completed, claimed: task.given.done, claims: task.given.claims, retired, preempted, stored: artifacts.objects, execs, envs, piped, started };
}

/** The first CPU of a host's /proc/cpuinfo, `flags` its flags. */
const cpuinfoOf = (family: number, model: number, flags: string): string =>
  `processor\t: 0\nvendor_id\t: AuthenticAMD\ncpu family\t: ${String(family)}\nmodel\t\t: ${String(model)}\nmodel name\t: AMD EPYC\nflags\t\t: ${flags}\n\n`;

const V3 = 'fpu sse2 pni ssse3 cx16 sse4_1 sse4_2 popcnt lahf_lm movbe xsave avx f16c fma abm bmi1 bmi2 avx2';

describe('a task of a job with no limits', () => {
  test('runs past an hour to its own exit, where a limit of ten minutes kills it, its vessel keeping its hold each slice', async () => {
    const calls: string[] = [];

    const fleet = {
      acquire: async (holder: string, _vcpus: number, { renewed }: { readonly renewed?: boolean }) => {
        calls.push(`acquire ${holder}${renewed === true ? ', renewed' : ''}`);

        return 'held';
      },
      release: async (holder: string) => { calls.push(`release ${holder}`); },
      beat: async (holder: string) => {
        calls.push(`beat ${holder}`);

        return null;
      },
      renews: async () => true,
    };

    // Taken up an hour into its task, as a restarted object finds it.
    const limited = await run(0, { launched: 60 * 60_000, pending: 1, fleet });
    const unlimited = await run(0, { launched: 60 * 60_000, pending: 1, timeout: null, deadlineAt: null, fleet });

    calls.splice(0);
    await run(0, { pending: 1, timeout: null, deadlineAt: null, fleet });

    const slices = calls.slice(1, -1);

    expect({ limited: limited.exits, unlimited: unlimited.exits, granted: calls[0], renewed: slices.length > 0 && slices.every((call) => call === 'beat job/v1'), last: calls.at(-1) })
      .toEqual({ limited: [124], unlimited: [0], granted: 'acquire job/v1, renewed', renewed: true, last: 'release job/v1' });
  });

  test('stopped in a container that would not stop, keeps its hold a whole idle timeout from its stop, not its last slice', async () => {
    const fleet = new ArmadaFleet(state().ctx, world({ FLEET_VCPUS: '4' }));
    const machine = container(() => ({ exitCode: 0, stdout: '' }));
    const slice = Date.now();
    const stopped = slice + 40_000;

    machine.destroy = async () => { throw new Error('the platform did not stop it'); };

    const vessel = new ArmadaVessel(state(machine).ctx, world({ FLEET: namespace(() => fleet) }));

    try {
      setSystemTime(slice);
      // Granted, as a vessel of a job with no deadline is, and last renewed, at its last slice.
      await fleet.acquire('job/v1', 4, { deadlineAt: slice, renewed: true, now: slice });
      await vessel.begin({ ...spec, deadlineAt: null, timeout: null });
      setSystemTime(stopped);
      await vessel.stop();

      expect([await fleet.acquire('later/v1', 4, { deadlineAt: stopped, now: stopped + INACTIVITY_MS - 1 }), await fleet.acquire('later/v1', 4, { deadlineAt: stopped, now: stopped + INACTIVITY_MS + 1 })])
        .toEqual([null, 'held']);
    } finally {
      setSystemTime();
    }
  });
});

describe('a vessel\'s place in its fleet', () => {
  // Dew, 2026-11-18: a 40-minute task, queued again on its job's newest container each time, was recalled five times.
  test('runs a task a recall preempted before to its end past its container\'s recall, and tells the fleet it protects it', async () => {
    const protecting: boolean[] = [];

    const fleet = {
      acquire: async () => 'held', release: async () => undefined, renews: async () => false,
      beat: async (_holder: string, _now?: number, protects?: boolean) => {
        protecting.push(protects === true);

        return Date.now() - 1;
      },
    };

    const out = await run(0, { launched: 60_000, pending: 1_000, protects: true, fleet });

    expect({ preempted: out.preempted, protecting: protecting.every(Boolean) && protecting.length > 0 }).toEqual({ preempted: [], protecting: true });
  });

  // #63, #66: a recalled container ran its task on, however long, and the job of a higher priority waited for it.
  test('ends a task still running past its recall\'s grace, its job told the fleet took it; one that ends within it lands', async () => {
    const recalled = (endsBy: number) => ({ acquire: async () => 'held', release: async () => undefined, renews: async () => false, beat: async () => endsBy });
    // Taken up mid-task, as a restarted object finds it: one whose grace is out, and one whose grace outlasts its task.
    const out = await run(0, { launched: 60_000, pending: 1_000, fleet: recalled(Date.now() - 1) });
    const within = await run(0, { launched: 60_000, pending: 1, fleet: recalled(Date.now() + 10 * 60_000) });
    // Its task ended as the grace ran out, before the vessel looked: it lands, not runs again.
    const ended = await run(0, { launched: 60_000, pending: 0, fleet: recalled(Date.now() - 1) });

    expect({ out: [out.exits, out.preempted, out.failed, out.retired], within: [within.exits, within.preempted, within.retired], ended: [ended.exits, ended.preempted, ended.retired] })
      .toEqual({ out: [[], [true], [], false], within: [[0], [], true], ended: [[0], [], true] });
  });

  test('takes no new task once the fleet recalls its vCPUs, lent or held (#60): it finishes the one it runs, then retires', async () => {
    const recalled = async (grant: 'borrowed' | 'held') => {
      let renewals = 0;

      const { exits, claims, failed, retired } = await run(0, {
        tasks: 2, fleet: { acquire: async () => grant, renews: async () => (renewals += 1) === 1, release: async () => undefined, beat: async () => null },
      });

      return { exits, claims, failed, retired };
    };

    const after = { exits: [0], claims: 1, failed: [], retired: true };

    expect({ lent: await recalled('borrowed'), held: await recalled('held') }).toEqual({ lent: after, held: after });
  });

  test('starts nothing while a fleet still on earlier code, as one is for minutes after a deploy, answers it is full', async () => {
    const { exits, claims, execs } = await run(0, { fleet: { acquire: async () => false, release: async () => undefined } });

    expect({ exits, claims, execs: execs.length }).toEqual({ exits: [], claims: 0, execs: 0 });
  });
});

describe('a vessel whose job takes other jobs\' artifacts (#59)', () => {
  const shards = '20261026120000-0123abcd';
  const inputs = [0, 2].map((index) => ({ job: shards, index, key: `jobs/${shards}/tasks/${String(index)}/v1.1/artifacts.tar.gz` }));

  test('takes each in once at boot, unpacked under {inputs}/<job>/<index>, before its first task; fails naming one R2 no longer holds', async () => {
    const taken = await run(0, { inputs, held: inputs.map((input) => input.key) });
    const unpacked = taken.execs.findIndex((argv) => argv[3] === 'unpack-inputs');
    const missing = await run(0, { inputs, held: [inputs[0]?.key ?? ''] });

    expect({
      exits: taken.exits, piped: [...taken.piped].filter(([path]) => path.startsWith(INPUTS_DIR)), before: unpacked >= 0 && unpacked < taken.execs.findIndex((argv) => argv[3] === 'launch'),
      missing: [missing.exits, missing.failed],
    }).toEqual({
      exits: [0], piped: inputs.map((input) => [`${INPUTS_DIR}/${shards}/${String(input.index)}.tar.gz`, `the archive at ${input.key}`]), before: true,
      missing: [[], [`the artifacts of task 2 of job ${shards} are not in R2: a job's artifacts expire 7 days after they are written`]],
    });
  });

  test('takes them in INPUTS_AT_ONCE at a time, not one after another, every one of them', async () => {
    // A judges' job's container takes every archive its judges read: one read at a time held each of a run's
    // judges' waves 265 s for some 1,000 archives (Dew's train 533), where their judging took 70 s.
    const many = Array.from({ length: 100 }, (_, index) => ({ job: shards, index, key: `jobs/${shards}/tasks/${String(index)}/v1.1/artifacts.tar.gz` }));
    const reads = { now: 0, most: 0 };

    const reading = async () => {
      reads.now += 1;
      reads.most = Math.max(reads.most, reads.now);
      await Bun.sleep(1);
      reads.now -= 1;
    };

    const taken = await run(0, { inputs: many, held: many.map((input) => input.key), reading });

    expect({ exits: taken.exits, piped: [...taken.piped.keys()].filter((path) => path.startsWith(INPUTS_DIR)).toSorted(), most: reads.most })
      .toEqual({ exits: [0], piped: many.map((input) => `${INPUTS_DIR}/${shards}/${String(input.index)}.tar.gz`).toSorted(), most: INPUTS_AT_ONCE });
  });

  test('has each archive unpacked into its own directory, read-only to its tasks, and the archive gone', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-inputs-'));

    try {
      for (const [index, text] of [[0, 'shard 0'], [2, 'shard 2']] as const) {
        const source = join(scratch, `source-${String(index)}`);

        Bun.spawnSync(['mkdir', '-p', join(source, 'nested'), join(scratch, 'inputs', shards)]);
        writeFileSync(join(source, 'nested', 'part.json'), text);
        Bun.spawnSync(['tar', '-czf', join(scratch, 'inputs', shards, `${String(index)}.tar.gz`), '-C', source, '.']);
      }

      const unpacked = Bun.spawnSync(['/bin/sh', '-c', unpackInputs(join(scratch, 'inputs')), 'unpack-inputs'], { stderr: 'pipe' });
      const listed = Bun.spawnSync(['find', join(scratch, 'inputs'), '-type', 'f'], { stdout: 'pipe' }).stdout.toString().trim().split('\n').map((path) => path.slice(scratch.length)).toSorted();
      const read = [0, 2].map((index) => Bun.file(join(scratch, 'inputs', shards, String(index), 'nested', 'part.json')).text());

      expect({ exit: unpacked.exitCode, listed, read: await Promise.all(read) })
        .toEqual({ exit: 0, listed: [`/inputs/${shards}/0/nested/part.json`, `/inputs/${shards}/2/nested/part.json`], read: ['shard 0', 'shard 2'] });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('a vessel whose job takes its inputs by task (`JobSpec.inputsAt`)', () => {
  const shards = '20261026120000-0123abcd';
  const inputs = [0, 2].map((index) => ({ job: shards, index, key: `jobs/${shards}/tasks/${String(index)}/v1.1/artifacts.tar.gz` }));

  test('takes in each input a task names before launching it, once a container however many tasks name it; fails naming one R2 no longer holds', async () => {
    const reads: string[] = [];
    const taken = await run(0, { tasks: 2, claimed: { inputs }, held: inputs.map((input) => input.key), reading: async (key) => { reads.push(key); } });
    const unpacks = taken.execs.flatMap((argv, at) => argv[3] === 'unpack-input' ? [{ archive: argv[4], into: argv[5], at }] : []);
    // Each archive piped in as root's alone (`pipeIn`'s secret), under TAKING_DIR made root's alone first, so no task
    // beside it changes it or its members before they are unpacked read-only.
    const owned = taken.execs.filter((argv) => argv[3] === 'pipe-in' && (argv[4] ?? '').startsWith(TAKING_DIR)).map((argv) => (argv[2] ?? '').includes('chown'));
    const made = taken.execs.findIndex((argv) => argv[2] === TAKING);
    const privateFirst = made >= 0 && made < taken.execs.findIndex((argv) => argv[3] === 'pipe-in' && (argv[4] ?? '').startsWith(TAKING_DIR));
    const missing = await run(0, { claimed: { inputs }, held: [inputs[0]?.key ?? ''] });

    expect({
      exits: taken.exits, reads: reads.filter((key) => key.startsWith('jobs/')), unpacked: unpacks.map(({ archive, into }) => [archive, into]), owned, privateFirst,
      launched: taken.execs.findIndex((argv) => argv[3] === 'launch') > Math.max(...unpacks.map(({ at }) => at)),
      missing: [missing.exits, missing.failed],
    }).toEqual({
      exits: [0, 0], reads: inputs.map((input) => input.key), owned: [false, false], privateFirst: true, launched: true,
      unpacked: inputs.map((input) => [`${TAKING_DIR}/${shards}.${String(input.index)}.tar.gz`, `${INPUTS_DIR}/${shards}/${String(input.index)}`]),
      missing: [[], [`the artifacts of task 2 of job ${shards} are not in R2: a job's artifacts expire 7 days after they are written`]],
    });
  });

  test('takes INPUTS_AT_ONCE at a time over all its slots, the claims beside each other naming others or the same, each once', async () => {
    const many = Array.from({ length: 80 }, (_, index) => ({ job: shards, index, key: `jobs/${shards}/tasks/${String(index)}/v1.1/artifacts.tar.gz` }));
    const reads = { now: 0, most: 0, each: new Map<string, number>() };

    const reading = async (key: string) => {
      reads.each.set(key, (reads.each.get(key) ?? 0) + 1);
      reads.now += 1;
      reads.most = Math.max(reads.most, reads.now);
      await Bun.sleep(1);
      reads.now -= 1;
    };

    // Two slots at once: the first claims 0-49, the second 30-79, the third 0-79 again.
    const ranges = [[0, 50], [30, 80], [0, 80]] as const;
    const taken = await run(0, { slots: 2, tasks: 3, claimedOf: (index) => ({ inputs: many.slice(...ranges[index] ?? [0, 0]) }), held: many.map((input) => input.key), reading });
    const counts = [...reads.each.entries()].filter(([key]) => key.startsWith('jobs/')).map(([, count]) => count);

    expect({ exits: taken.exits, most: reads.most, taken: counts.length, once: counts.every((count) => count === 1) }).toEqual({ exits: [0, 0, 0], most: INPUTS_AT_ONCE, taken: 80, once: true });
  });

  test('takes none after one fails: the vessel fails naming it, no take queued behind the ones started reading R2', async () => {
    // More than twice INPUTS_AT_ONCE: every take queued behind the ones started is refused, none left waiting.
    const many = Array.from({ length: 80 }, (_, index) => ({ job: shards, index, key: `jobs/${shards}/tasks/${String(index)}/v1.1/artifacts.tar.gz` }));
    let reads = 0;

    const reading = async (key: string) => {
      if (key.startsWith('jobs/')) reads += 1;
      await Bun.sleep(1);
    };

    // The first archive R2 no longer holds.
    const taken = await run(0, { claimed: { inputs: many }, held: many.slice(1).map((input) => input.key), reading });

    expect({ exits: taken.exits, failed: taken.failed, reads })
      .toEqual({ exits: [], failed: [`the artifacts of task 0 of job ${shards} are not in R2: a job's artifacts expire 7 days after they are written`], reads: INPUTS_AT_ONCE });
  });

  test('has an archive unpacked apart from the inputs, then moved whole into its own directory, read-only to its tasks, nothing left behind; one taken before stays as it was', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-input-'));

    try {
      const archive = join(scratch, 'taking', `${shards}.0.tar.gz`);
      const into = join(scratch, 'inputs', shards, '0');

      // A member the archive keeps world-writable.
      const pack = (text: string) => {
        writeFileSync(join(scratch, 'source', 'part.json'), text);
        Bun.spawnSync(['chmod', '777', join(scratch, 'source', 'part.json')]);
        Bun.spawnSync(['tar', '-czf', archive, '-C', join(scratch, 'source'), '.']);
      };

      Bun.spawnSync(['mkdir', '-p', join(scratch, 'source')]);
      Bun.spawnSync(['install', '-d', '-m', '700', join(scratch, 'taking')]);
      pack('shard 0');
      const first = Bun.spawnSync(['/bin/sh', '-c', UNPACK_INPUT, 'unpack-input', archive, into], { stderr: 'pipe' }).exitCode;

      pack('shard 0, again');
      const again = Bun.spawnSync(['/bin/sh', '-c', UNPACK_INPUT, 'unpack-input', archive, into], { stderr: 'pipe' }).exitCode;
      const listed = Bun.spawnSync(['find', scratch, '-not', '-path', `${join(scratch, 'source')}*`], { stdout: 'pipe' }).stdout.toString().trim().split('\n').map((path) => path.slice(scratch.length)).toSorted();
      const mode = Bun.spawnSync(['stat', '-c', '%a', join(into, 'part.json'), join(scratch, 'taking')], { stdout: 'pipe' }).stdout.toString().trim().split('\n');

      expect({ first, again, listed, mode, read: readFileSync(join(into, 'part.json'), 'utf8') }).toEqual({
        first: 0, again: 0, listed: ['', '/inputs', `/inputs/${shards}`, `/inputs/${shards}/0`, `/inputs/${shards}/0/part.json`, '/taking'], mode: ['755', '700'], read: 'shard 0',
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('a task a recall may have preempted (#4544)', () => {
  test('reads R2 for its kept artifacts, and deletes them once answered, only where its claim says a recall preempted it', async () => {
    const key = resumeKey(spec.jobId, 0);
    const reads = { preempted: new Array<string>(), fresh: new Array<string>() };
    const preempted = await run(0, { claimed: { resume: true }, held: [key], reading: async (read) => { reads.preempted.push(read); } });
    const fresh = await run(0, { held: [key], reading: async (read) => { reads.fresh.push(read); } });

    // Its answer kept, the resume it started with is deleted; a task no recall preempted has none to delete.
    expect({ reads, piped: [preempted.piped.has(resumeArchive(0)), fresh.piped.has(resumeArchive(0))], left: [preempted.stored.has(key), fresh.stored.has(key)] })
      .toEqual({ reads: { preempted: [key], fresh: [] }, piped: [true, false], left: [false, true] });
  });
});

describe('a task\'s log', () => {
  const logKey = runKey(spec.jobId, 0, { vessel: spec.name, attempt: 1 }, 'log');

  test('of a job keeping only failed runs\' is stored for a run that failed, none for one that ended 0, which says so and still has its secrets masked before its tail is read', async () => {
    const green = await run(0, { logs: 'failed', claimed: { secrets: ['API_KEY'] } });
    const red = await run(0, { logs: 'failed', exit: 1 });
    const every = await run(0);
    const masked = green.execs.findIndex((argv) => argv[2] === MASK);
    const tailed = green.execs.findIndex((argv) => (argv[2] ?? '').includes('tail -c'));

    expect({
      stored: [green.stored.has(logKey), red.stored.has(logKey), every.stored.has(logKey)], said: [green.completed[0]?.log, red.completed[0]?.log, every.completed[0]?.log],
      maskedFirst: masked >= 0 && masked < tailed,
    }).toEqual({ stored: [false, true, true], said: [false, undefined, undefined], maskedFirst: true });
  });
});

describe('a vessel whose job requires a CPU (#40, #48)', () => {
  test('takes no task on a host of a CPU its job does not name, and says which host; on its own, each outcome names its host', async () => {
    const genoa = { vendor: 'AuthenticAMD', family: 25, model: 17 };
    const turin = { ...genoa, family: 26 };
    const v4 = `${V3} avx512f avx512dq avx512cd avx512bw avx512vl avx512_bf16`;
    const zen3 = await run(0, { cpu: [genoa], cpuinfo: cpuinfoOf(25, 1, V3) });
    const zen4 = await run(0, { cpu: [genoa], cpuinfo: cpuinfoOf(25, 17, v4) });
    // "Not Milan": either of two models, so a fast host of the other model is kept rather than replaced.
    const either = await Promise.all([cpuinfoOf(26, 17, v4), cpuinfoOf(25, 1, V3)].map(async (cpuinfo) => await run(0, { cpu: [genoa, turin], cpuinfo })));

    expect({
      zen3: { claims: zen3.claims, misplaced: zen3.misplaced, failed: zen3.failed },
      zen4: { exits: zen4.exits, hosts: zen4.completed.map((outcome) => outcome.host), failed: zen4.failed },
      either: either.map(({ exits, failed }) => ({ exits, failed })),
    }).toEqual({
      zen3: { claims: 0, misplaced: [{ ...genoa, model: 1, name: 'AMD EPYC', level: 3 }], failed: ['its host, AMD EPYC 25/1 (x86-64-v3), is not the AuthenticAMD/25/17 its job requires'] },
      zen4: { exits: [0], hosts: [{ ...genoa, name: 'AMD EPYC', level: 4 }], failed: [] },
      either: [{ exits: [0], failed: [] }, { exits: [], failed: ['its host, AMD EPYC 25/1 (x86-64-v3), is not the AuthenticAMD/25/17 or AuthenticAMD/26/17 its job requires'] }],
    });
  });
});

describe('a task\'s argv and environment', () => {
  test('reach its launch in a file, not in the exec, which the runtime fails past 128 KiB a string, and keep every byte', async () => {
    const argv = ['sh', '-c', `it's "q" $HOME \`id\` \\ \n`, '', 'é', 'a'.repeat(200_000)];
    const env = { ARMADA_ITEM: JSON.stringify({ payload: 'b'.repeat(120_000), quote: "it's" }), PLAIN: 'x y' };
    const { exits, execs, envs, piped } = await run(0, { argv, env });
    const at = execs.findIndex((exec) => exec[3] === 'launch');
    const launch = execs[at] ?? [];
    const scratch = mkdtempSync(join(tmpdir(), 'armada-argv-'));

    try {
      const path = join(scratch, 'argv');

      writeFileSync(path, piped.get(argvOf(0)) ?? '');
      const read = Bun.spawnSync(['/bin/sh', '-c', `. ${path}; printf '%s\\0' "$@" "$ARMADA_ITEM" "$PLAIN"`]).stdout.toString().split('\0').slice(0, -1);

      expect({ exits, words: launch.slice(3), env: envs[at], sourced: (launch[2] ?? '').startsWith(`. ${argvOf(0)}\nrm -f ${argvOf(0)}\n`),
        read: read.length === argv.length + 2 && read.every((word, index) => word === [...argv, env.ARMADA_ITEM, env.PLAIN][index]) })
        .toEqual({ exits: [0], words: ['launch'], env: {}, sourced: true, read: true });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('a vessel waiting on its task', () => {
  test('waits again where the platform lost a wait, and counts the container lost after three in a row', async () => {
    expect(await run(2)).toMatchObject({ exits: [0], failed: [] });
    expect(await run(3)).toMatchObject({ exits: [], failed: [expect.any(String)] });
  });
});

describe('a container the platform is stopping', () => {
  test('takes no task: its vessel fails before claiming one, so the job replaces it', async () => {
    expect(await run(0, { stopping: '2026-10-07T18:21:00Z\n' }))
      .toMatchObject({ exits: [], claimed: false, failed: ['the platform asked the container to stop at 2026-10-07T18:21:00Z'] });
  });
});

describe('a finished task', () => {
  test('reports its cgroup\'s peak memory, CPU seconds and memory kills, and lands without them when they cannot be read', async () => {
    const [measured] = (await run(0, { usage: { exitCode: 0, stdout: '734003200\n2500000\n0\n' } })).completed;
    const [lost] = (await run(0, { usage: new Error('Network connection lost.') })).completed;

    expect([measured, lost].map((outcome) => outcome === undefined ? null : [outcome.exitCode, outcome.peakMemory, outcome.cpuSeconds, outcome.oomKilled ?? false]))
      .toEqual([[0, 734003200, 2.5, false], [0, undefined, undefined, false]]);
  });

  test('is red with 137 when its group killed a process for memory, though its last command exited 0, whatever its output says', async () => {
    const kill = { exitCode: 0, stdout: '12884901888\n9000000\n1\n' };

    const runs = [await run(0, { usage: kill }), await run(0, { usage: kill, out: '{"rows": [{"name": "t", "exitCode": 1}]}' }),
      await run(0, { usage: kill, out: '{"rows": [{"name": "t", "exitCode": 0}]}' })];

    // Each weighed against another copy as the red it is, so a copy's held green never stands over it; its output is
    // its caller's to read, kept as it was written.
    expect(runs.map(({ accepts, completed: [outcome] }) => [accepts, outcome?.exitCode, outcome?.oomKilled ?? false, outcome?.value]))
      .toEqual([[[137], 137, true, undefined], [[137], 137, true, '{"rows": [{"name": "t", "exitCode": 1}]}'],
        [[137], 137, true, '{"rows": [{"name": "t", "exitCode": 0}]}']]);
  });
});

describe('a vessel restarted while it finishes a task', () => {
  /** A vessel whose one task exits 0, restarted while its job is told the outcome, which the first telling never
   *  answers; when `stops`, the platform stops its container at that moment. What its job accepted and was told. */
  async function restartedMidFinish(stops: boolean) {
    const completed: Outcome[] = [];
    const accepted: number[] = [];
    const reached = Promise.withResolvers<void>();
    const claims: Claim[] = [{ index: 0, attempt: 1, argv: ['true'], env: {}, secrets: [], duplicate: false }];
    let stopped = false;
    let told = false;

    const box = container((argv) => {
      if (stopped) return new Error('exec() cannot be called on a container that is not running.');

      if (argv[3] === 'wait') return { exitCode: 0, stdout: '0\n' };

      return { exitCode: 0, stdout: (argv[2] ?? '').includes('echo ready') ? 'ready\n' : '' };
    });

    const job = {
      booted: async () => undefined, moved: async () => true, claim: async () => claims.shift() ?? null, started: async () => true, still: async () => true, protects: async () => false,
      stopped: async () => undefined, retired: async () => undefined, vesselFailed: async () => undefined,
      accept: async (_name: string, index: number) => {
        accepted.push(index);

        return true;
      },
      complete: async (_name: string, outcome: Outcome) => {
        if (!told) {
          told = true;
          stopped = stops;
          reached.resolve();

          return await new Promise<never>(() => undefined);
        }

        completed.push(outcome);
      },
    };

    const stored = state(Object.defineProperty(box, 'running', { get: () => !stopped }));
    const env = world({ JOB: namespace(() => job), ARTIFACTS: bucket() });
    const before = new ArmadaVessel(stored.ctx, env);

    await before.begin(spec);
    // It stops answering at its job's complete, never to go on.
    await Promise.race([before.alarm(), reached.promise]);
    const after = new ArmadaVessel(stored.ctx, env);

    for (let alarm = 0; alarm < 3; alarm += 1) await after.alarm();

    return { accepted, completed: completed.map((outcome) => [outcome.index, outcome.exitCode]) };
  }

  test('takes the finish up where it was, its container running or stopped by the platform meanwhile, and its job is told the task\'s outcome once', async () => {
    expect(await Promise.all([false, true].map(restartedMidFinish))).toEqual([false, true].map(() => ({ accepted: [0], completed: [[0, 0]] })));
  });
});

describe('a vessel restarted while it stops a task its job no longer wants', () => {
  /** A gang rank its job no longer wants, its vessel restarted at `at`: its clear, which removes the task's files
   *  before its answer is lost, or its word to its job, never answered. What its job heard, once the new object ran. */
  async function restartedMidStop(at: 'clear' | 'stopped') {
    const stopped: number[] = [];
    const reached = Promise.withResolvers<void>();
    const gang = { rank: 1, job: 'job', vessels: ['v1', 'v2'], origin: 'https://origin', token: 't'.repeat(48) };
    const claims: Claim[] = [{ index: 0, attempt: 1, argv: ['true'], env: {}, secrets: [], duplicate: false, gang }];
    let restarted = false;
    let cleared = false;

    const restart = async (): Promise<never> => {
      restarted = true;
      reached.resolve();

      return await new Promise<never>(() => undefined);
    };

    // Once the task is cleared, its files are gone: a read of them fails, as on a real container.
    const stored = state(container(async (argv) => {
      const clearing = argv[3] === 'clear';

      cleared ||= clearing;

      if (clearing && at === 'clear' && !restarted) return await restart();

      if (cleared && !clearing && (argv[2] ?? '').includes('/armada/task')) return { exitCode: 1, stdout: '' };

      if (argv[3] === 'wait') return { exitCode: 0, stdout: '' };

      return { exitCode: 0, stdout: (argv[2] ?? '').includes('echo ready') ? 'ready\n' : '' };
    }));

    const job = {
      booted: async () => undefined, moved: async () => true, claim: async () => claims.shift() ?? null, started: async () => true, still: async () => false, protects: async () => false,
      retired: async () => undefined, accept: async () => true, complete: async () => undefined,
      vesselFailed: async (_name: string, error: string) => { throw new Error(error); },
      stopped: async (_name: string, index: number) => {
        if (at === 'stopped' && !restarted) return await restart();
        stopped.push(index);
      },
    };

    const env = world({ JOB: namespace(() => job), ARTIFACTS: bucket() });
    const before = new ArmadaVessel(stored.ctx, env);

    await before.begin(spec);
    await Promise.race([before.alarm(), reached.promise]);
    await new ArmadaVessel(stored.ctx, env).alarm();

    return stopped;
  }

  test('tells its job, which hears of it once, and reads nothing of the task it cleared, wherever it restarted', async () => {
    expect(await Promise.all((['clear', 'stopped'] as const).map(restartedMidStop))).toEqual([[0], [0]]);
  });
});

describe('a pushed task\'s answer', () => {
  test('is the body\'s value or its command\'s, as its runner wrote; none where it wrote none; and a marker the platform lost loses the run', async () => {
    const said = await Promise.all([{ exitCode: 0, stdout: 'value\n' }, { exitCode: 0, stdout: 'command\n' }, { exitCode: 1, stdout: '' }, new Error('Network connection lost.')]
      .map(async (marker) => await run(0, { marker })));

    expect(said.map(({ completed, failed }) => [completed.map((outcome) => outcome.answer ?? null), failed.length > 0]))
      .toEqual([[['value'], false], [['command'], false], [[null], false], [[], true]]);
  });
});

describe('a task\'s artifacts', () => {
  test('are stored as a tar.gz when its directory kept a file, and named on its outcome; an empty one stores none', async () => {
    const kept = await run(0, { packed: true });
    const empty = await run(0);

    const key = runKey(spec.jobId, 0, { vessel: spec.name, attempt: 1 }, 'artifacts');

    expect([kept.completed[0]?.artifacts, kept.stored.get(key), empty.completed[0]?.artifacts, empty.stored.has(key)])
      .toEqual([true, ARCHIVE, undefined, false]);
  });

  test('that fail to pack are said on its outcome, which is kept: the task is never run again for them', async () => {
    const unpacked = await run(0, { packed: true, pack: { exitCode: 137, stdout: 'the artifacts directory holds 7340032000 bytes\n' } });

    expect({
      completed: unpacked.completed.map(({ exitCode, artifacts, artifactsLost }) => ({ exitCode, artifacts, artifactsLost })), failed: unpacked.failed,
      stored: unpacked.stored.has(runKey(spec.jobId, 0, { vessel: spec.name, attempt: 1 }, 'artifacts')),
    }).toEqual({
      completed: [{ exitCode: 0, artifacts: undefined, artifactsLost: 'packing the artifacts exited 137: the artifacts directory holds 7340032000 bytes\n' }], failed: [], stored: false,
    });
  });

  test('of a gang are its rank 0\'s only: rank 1 stores nothing and says none', async () => {
    const second = await run(0, { packed: true, gang: { rank: 1, job: 'job', vessels: ['v1', 'v2'], origin: 'https://origin', token: 't' } });

    expect([second.completed[0]?.artifacts, second.stored.has(runKey(spec.jobId, 0, { vessel: spec.name, attempt: 1 }, 'artifacts'))]).toEqual([undefined, false]);
  });
});

describe('a task\'s output', () => {
  test('rides in its outcome as text up to 32 KiB, and beyond that streams into R2 whole', async () => {
    const small = await run(0, { out: '{"n": 1}' });
    const large = await run(0, { out: 'x'.repeat(32 * 1024 + 1) });

    expect([small.completed[0]?.value, large.completed[0]?.output, large.completed[0]?.value, large.stored.get(runKey(spec.jobId, 0, { vessel: spec.name, attempt: 1 }, 'output'))?.length])
      .toEqual(['{"n": 1}', true, undefined, 32 * 1024 + 1]);
  });

  test('is its outcome\'s alone where that carries it whole, stored in R2 where the text it reads as is not every byte of it', async () => {
    const key = runKey(spec.jobId, 0, { vessel: spec.name, attempt: 1 }, 'output');
    const text = await run(0, { out: '{"n": 1}' });
    // A decoder drops a leading byte-order mark: the text is not the whole file.
    const marked = await run(0, { out: '\uFEFF{"n": 1}' });

    expect([[text.completed[0]?.inline, text.stored.has(key)], [marked.completed[0]?.inline, marked.completed[0]?.value, marked.stored.has(key)]])
      .toEqual([[true, false], [undefined, '{"n": 1}', true]]);
  });
});

describe('a task that names secrets', () => {
  test('has the values it started with masked in its log before its tail is read or the log is stored, the deployment\'s secrets unread', async () => {
    const seen: { readonly argv: readonly string[]; readonly env: unknown }[] = [];

    const stored = state(container((argv, options) => {
      seen.push({ argv, env: options?.env });

      if (argv[3] === 'wait') return { exitCode: 0, stdout: '0\n' };

      return { exitCode: 0, stdout: (argv[2] ?? '').includes('echo ready') ? 'ready\n' : '' };
    }));

    const job = {
      booted: async () => undefined,
      moved: async () => true,
      claim: once({ index: 0, attempt: 1, argv: ['true'], env: { API_KEY: 'sk-launched' }, secrets: ['API_KEY'], duplicate: false }).next,
      still: async () => true, protects: async () => false,
      accept: async () => true,
      complete: async () => undefined,
      retired: async () => undefined,
      vesselFailed: async () => undefined,
    };

    // Set anew while the task runs: the mask must not read it.
    let read = 0;

    const secrets = { values: async (names: readonly string[]) => { read += 1;

 return Object.fromEntries(names.map((name) => [name, 'sk-rotated'])); } };

    const vessel = new ArmadaVessel(stored.ctx, world({ JOB: namespace(() => job), SECRETS: namespace(() => secrets), ARTIFACTS: bucket() }));

    await vessel.begin(spec);

    for (let alarm = 0; alarm < 4; alarm += 1) await vessel.alarm();
    const kept = seen.findIndex((exec) => exec.argv[0] === 'node' && exec.argv[2] === KEEP_MASK);
    const launched = seen.findIndex((exec) => exec.argv[3] === 'launch');
    const masked = seen.findIndex((exec) => exec.argv[0] === 'node' && exec.argv[2] === MASK);
    const tailed = seen.findIndex((exec) => /^(tail|gzip) /u.test(exec.argv[2] ?? ''));

    expect({ order: kept !== -1 && kept < launched && launched < masked && masked < tailed, keep: [seen[kept]?.argv[3], seen[kept]?.env], mask: seen[masked]?.argv.slice(3), read })
      .toEqual({ order: true, keep: [MASK_VALUES, { API_KEY: 'sk-launched', ARMADA_MASK: 'API_KEY' }], mask: ['/armada/task/log', MASK_VALUES], read: 0 });
  });
});

/** A vessel given `claims`, run through its first alarm, which ends waiting for its gang, and its next, which runs the
 *  tasks: what it did in its container, in order (a relay written, `up` with its arguments, `down`, a launch), and each
 *  relay it was given. */
async function joined(claims: (Claim | { readonly waitMs: number } | null)[]) {
  const ran: string[][] = [];
  const written: string[] = [];

  const stored = state(container((argv) => {
    ran.push([...argv]);

    return { exitCode: 0, stdout: argv[3] === 'wait' ? '0\n' : '' };
  }, (argv, body) => {
    if (argv[4] === '/armada/relay.py') written.push(body);
  }));

  const job = {
    booted: async () => undefined, moved: async () => true, claim: async () => claims.shift() ?? null, started: async () => true, still: async () => true, protects: async () => false,
    accept: async () => true, complete: async () => undefined, retired: async () => undefined, vesselFailed: async () => undefined,
  };

  const vessel = new ArmadaVessel(stored.ctx, world({ JOB: namespace(() => job) }));

  await vessel.begin(spec);
  await vessel.alarm();
  await vessel.alarm();

  const steps = ran.flatMap((argv) => {
    if (argv[2] === GANG_UP) return [['up', ...argv.slice(3)]];

    if (argv[2] === GANG_DOWN) return [['down']];

    if (argv[3] === 'launch') return [['launch']];

    return argv[4] === '/armada/relay.py' ? [['relay written']] : [];
  });

  return { steps, written };
}

describe('a gang rank', () => {
  test('acknowledges its exact attempt only after the launch and current task are stored, and kills a refused late launch', async () => {
    const gang = { rank: 0, job: 'job', vessels: ['v1', 'v2'], origin: 'https://armada.example', token: 't'.repeat(48) };
    const accepted = await run(0, { gang });
    const refused = await run(0, { gang, startAllowed: false });

    expect(accepted.started).toEqual([{ name: 'v1', index: 0, attempt: 1, afterLaunch: true, stored: true }]);
    expect(accepted.exits).toEqual([0]);
    expect(refused.exits).toEqual([]);
    expect(refused.execs.some((argv) => (argv[2] ?? '').includes('cgroup.kill'))).toBe(true);
    expect(refused.failed).toEqual([]);
  });

  test('waits for its gang, joins its network as its rank before it launches, and leaves it before a task of no gang', async () => {
    const gang = { rank: 1, job: 'job', vessels: ['v2', 'v1'], origin: 'https://armada.example', token: 't'.repeat(48) };

    const { steps } = await joined([{ waitMs: 1 }, { index: 0, attempt: 1, argv: ['true'], env: {}, secrets: [], duplicate: false, gang },
      { index: 1, attempt: 1, argv: ['true'], env: {}, secrets: [], duplicate: false }, null]);

    // The relay dials the hubs of the task's attempt, task 0's first.
    expect(steps).toEqual([['relay written'], ['up', 'gang', '1', '2', 'https://armada.example', 'job', 't'.repeat(48), '0', '1'], ['launch'], ['down'], ['launch']]);
  });

  // A vessel that stays in gangs kept the relay its first gang wrote across a deploy of the Worker, so the ranks of a
  // later gang did not all run one relay.
  test('writes the Worker\'s relay again as it joins each gang, not only its first', async () => {
    const first = { rank: 1, job: 'job', vessels: ['v2', 'v1'], origin: 'https://armada.example', token: 'a'.repeat(48) };

    const { steps, written } = await joined([{ waitMs: 1 }, { index: 0, attempt: 1, argv: ['true'], env: {}, secrets: [], duplicate: false, gang: first },
      { index: 1, attempt: 1, argv: ['true'], env: {}, secrets: [], duplicate: false, gang: { ...first, token: 'b'.repeat(48) } }, null]);

    // Each gang's relay is written just before its setup, which restarts the relay from the file; the vessel never left a gang between.
    expect(steps).toEqual([['relay written'], ['up', 'gang', '1', '2', 'https://armada.example', 'job', 'a'.repeat(48), '0', '1'], ['launch'],
      ['relay written'], ['up', 'gang', '1', '2', 'https://armada.example', 'job', 'b'.repeat(48), '1', '1'], ['launch']]);
    expect(written).toEqual([RELAY_PY, RELAY_PY]);
  });

  test('keeps its log, the relay\'s appended, when its gang ends without its answer: refused, or stopped while it ran, and says it stopped', async () => {
    const gang = { rank: 1, job: 'job', vessels: ['v2', 'v1'], origin: '', token: 't'.repeat(48) };

    const kept = async (accepted: boolean, exits: boolean) => {
      const completed: Outcome[] = [];
      let relayLogs = 0;
      let stops = 0;

      const stored = state(container((argv) => {
        relayLogs += (argv[2] ?? '').includes(RELAY_LOG) && (argv[2] ?? '').includes('>> /armada/task/log') ? 1 : 0;

        return { exitCode: 0, stdout: argv[3] === 'wait' && exits ? '3\n' : '' };
      }));

      const job = {
        booted: async () => undefined, moved: async () => true, retired: async () => undefined, vesselFailed: async () => undefined,
        claim: once({ index: 0, attempt: 1, argv: ['true'], env: {}, secrets: [], duplicate: false, gang }).next,
        started: async () => true,
        still: async () => false, protects: async () => false, stopped: async () => { stops += 1; }, accept: async () => accepted,
        complete: async (_name: string, outcome: Outcome) => { completed.push(outcome); },
      };

      const artifacts = bucket();
      const vessel = new ArmadaVessel(stored.ctx, world({ JOB: namespace(() => job), ARTIFACTS: artifacts }));

      await vessel.begin(spec);
      await vessel.alarm();

      const logged = [...artifacts.objects.keys()].filter((key) => key.endsWith('log.gz'));

      return { logged, ranks: logged.map((key) => artifacts.kept.get(key)?.customMetadata), completed: completed.length, relayLogs, stops };
    };

    const log = runKey(spec.jobId, 0, { vessel: spec.name, attempt: 1 }, 'log');
    // Each says its rank, which its key does not, for its task's runs to list.
    const ranks = [{ rank: '1' }];

    expect([await kept(false, true), await kept(true, false), await kept(true, true)]).toEqual([
      { logged: [log], ranks, completed: 0, relayLogs: 1, stops: 0 }, { logged: [log], ranks, completed: 0, relayLogs: 1, stops: 1 },
      { logged: [log], ranks, completed: 1, relayLogs: 1, stops: 0 },
    ]);
  });

  test('a gang rank stopped with its job as it runs keeps its log, the relay\'s appended, which its runs then list (#67)', async () => {
    const gang = { rank: 2, job: 'job', vessels: ['v1', 'v2', 'v3'], origin: '', token: 't'.repeat(48) };
    let relayLogs = 0;

    const stored = state(container((argv) => {
      relayLogs += (argv[2] ?? '').includes(RELAY_LOG) && (argv[2] ?? '').includes('>> /armada/task/log') ? 1 : 0;

      return { exitCode: 0, stdout: '' };
    }));

    const artifacts = bucket();
    const vessel = new ArmadaVessel(stored.ctx, world({ ARTIFACTS: artifacts }));

    await stored.ctx.storage.put('spec', spec);
    await stored.ctx.storage.put('slot:0', { claim: { index: 0, attempt: 1, argv: ['true'], duplicate: false, gang }, startedAt: 0 });
    await vessel.stop();

    const log = runKey(spec.jobId, 0, { vessel: spec.name, attempt: 1 }, 'log');

    expect({ logged: [...artifacts.objects.keys()], rank: artifacts.kept.get(log)?.customMetadata, relayLogs })
      .toEqual({ logged: [log], rank: { rank: '2' }, relayLogs: 1 });
  });
});

describe('a task\'s log tail', () => {
  test('is read from the log\'s end alone, however long a line it ends in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'armada-tail-'));

    try {
      // 32 MiB on one line, then two short ones.
      writeFileSync(join(dir, 'log'), `${'x'.repeat(32 * 1024 * 1024)}\nsecond\nthird\n`);
      const read = Bun.spawnSync(['/bin/sh', '-c', tailOf(dir)], { stdout: 'pipe' }).stdout;

      expect({ bytes: read.byteLength <= TAIL_BYTES, end: new TextDecoder().decode(read).endsWith('x\nsecond\nthird\n') }).toEqual({ bytes: true, end: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a vessel\'s boot', () => {
  test('is told by phase, as each begins and once it ended: the wait for capacity, the start with each start made again and why, and the setup', async () => {
    Object.assign(globalThis, { scheduler: { wait: async () => undefined } });
    const booted: { bootMs: number; boot: Boot }[] = [];
    const moved: string[] = [];
    let asked = 0;
    let firsts = 0;
    let now = Date.UTC(2026, 9, 12, 12, 0, 0);
    const clock = Date.now;

    Date.now = () => now;

    try {
      const stored = state(container((argv) => {
        if ((argv[2] ?? '').includes('echo ready')) {
          firsts += 1;
          // The runtime kills the first start as it comes up; the second answers 3 s later.
          now += 3000;

          return firsts === 1 ? { exitCode: 137, stdout: '' } : { exitCode: 0, stdout: 'ready\n' };
        }

        // The setup's execs (reading the host's CPU, the mounts, owning the state) take 3 s in all.
        now += 1000;

        return { exitCode: 0, stdout: '' };
      }));

      const vessel = new ArmadaVessel(stored.ctx, world({
        // The fleet has no room at the first ask, and has 10 s later.
        FLEET: namespace(() => ({ acquire: async () => (asked += 1) > 1 ? 'held' : null, release: async () => undefined, renews: async () => true, beat: async () => null })),
        JOB: namespace(() => ({ protects: async () => false,
          moved: async (_name: string, to: string) => {
            moved.push(to);

            return true;
          },
          booted: async (_name: string, bootMs: number, boot: Boot) => { booted.push({ bootMs, boot }); },
          claim: async () => null, retired: async () => undefined,
        })),
      }));

      await vessel.begin(spec);
      await vessel.alarm();
      now += 10_000;
      await vessel.alarm();
    } finally {
      Date.now = clock;
    }

    // Each ask for capacity first tells its job it waits, and learns the job still wants it.
    expect({ moved, booted }).toEqual({ moved: ['waiting', 'waiting', 'booting'], booted: [{ bootMs: 6000, boot: { waitMs: 10_000, startMs: 6000, restarts: ['killed as it came up (137)'], setupMs: 3000, host: { vendor: '', family: -1, model: -1, name: '', level: 0 } } }] });
  });

  // A full fleet's every waiter asked every 5 s: 726 waiting vessels sent the one fleet object ~150 asks a second,
  // which overloaded it, and every job's submission and every running vessel's beat failed behind them (Dew,
  // 2026-10-29: train 295's suite never started).
  test('asks a full fleet again later each time it is refused, up to a cap, so its waiters ask at a bounded rate', async () => {
    const waits = async (priority: number) => {
      const stored = state();

      const vessel = new ArmadaVessel(stored.ctx, world({
        FLEET: namespace(() => ({ acquire: async () => null, release: async () => undefined, renews: async () => true, beat: async () => null })),
        JOB: namespace(() => ({ protects: async () => false, moved: async () => true, claim: async () => null, retired: async () => undefined })),
      }));

      const asked: number[] = [];

      await vessel.begin({ ...spec, priority });

      for (let ask = 0; ask < 6; ask += 1) {
        const before = Date.now();

        await vessel.alarm();
        asked.push(Math.round(((await stored.ctx.storage.getAlarm()) ?? before) - before) / 1000);
      }

      return asked;
    };

    const lane = await waits(-10);
    const train = await waits(10);
    const within = (seconds: readonly number[], expected: readonly number[]) => seconds.every((at, index) => at >= (expected[index] ?? 0) && at <= (expected[index] ?? 0) * 1.25);

    expect({ lane: within(lane, [5, 10, 20, 30, 30, 30]), train: within(train, [5, 10, 10, 10, 10, 10]), lane_s: lane, train_s: train })
      .toMatchObject({ lane: true, train: true });
  });

  test('waits and asks again when the fleet is overloaded, never failing its job for the platform\'s load', async () => {
    const stored = state();
    const failed: string[] = [];

    const vessel = new ArmadaVessel(stored.ctx, world({
      FLEET: namespace(() => ({ acquire: async () => { throw new Error('Durable Object is overloaded. Requests queued for too long.'); }, release: async () => undefined, renews: async () => true, beat: async () => null })),
      JOB: namespace(() => ({ protects: async () => false, moved: async () => true, claim: async () => null, retired: async () => undefined, vesselFailed: async (_name: string, error: string) => { failed.push(error); } })),
    }));

    await vessel.begin(spec);
    await vessel.alarm();

    expect({ failed, asksAgain: (await stored.ctx.storage.getAlarm()) !== null }).toEqual({ failed: [], asksAgain: true });
  });

  /** A vessel whose container's every start the platform ends while the account is full, and whose fleet gives a
   *  hold back as `release` does. */
  function crowded(release: (holder: string) => Promise<void>) {
    Object.assign(globalThis, { scheduler: { wait: async () => undefined } });
    const moved: string[] = [];
    const failed: string[] = [];
    const account = { full: true, starts: 0 };

    // The platform ends a start past the account's limit, and says why only through the container's monitor.
    const box = Object.assign(container((argv) => {
      if ((argv[2] ?? '').includes('echo ready')) return account.full ? new Error('Network connection lost.') : { exitCode: 0, stdout: 'ready\n' };

      return { exitCode: 0, stdout: '' };
    }), {
      start: () => { account.starts += 1; },
      monitor: async () => {
        if (account.full) throw new Error('Account resource limit exceeded');
        await new Promise<never>(() => undefined);
      },
    });

    const stored = state(box);

    const vessel = new ArmadaVessel(stored.ctx, world({
      // The platform's refusal gives the hold back as the fleet's own crowding does (`ArmadaFleet.crowded`).
      FLEET: namespace(() => ({ acquire: async () => 'held', release, crowded: release, renews: async () => true, beat: async () => null })),
      JOB: namespace(() => ({ protects: async () => false,
        moved: async (_name: string, to: string) => {
          moved.push(to);

          return true;
        },
        booted: async () => undefined, claim: async () => null, retired: async () => undefined,
        vesselFailed: async (_name: string, error: string) => { failed.push(error); },
      })),
    }));

    return { vessel, stored, moved, failed, account };
  }

  test('waits for room when the account is full, as for its fleet, spending no replacement, and boots once there is', async () => {
    const released: string[] = [];
    const { vessel, moved, failed, account } = crowded(async (holder) => { released.push(holder); });

    await vessel.begin(spec);
    await vessel.alarm();
    const refused = { starts: account.starts, moved: [...moved], released: [...released] };

    account.full = false;
    await vessel.alarm();

    expect({ refused, failed, moved }).toEqual({
      refused: { starts: 1, moved: ['waiting', 'booting', 'waiting'], released: ['job/v1'] }, failed: [], moved: ['waiting', 'booting', 'waiting', 'waiting', 'booting'],
    });
  });

  test('stays stopped when its job stops it while it gives back its hold for a full account', async () => {
    const releasing = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let releases = 0;

    const { vessel, stored, moved, account } = crowded(async () => {
      releases += 1;

      if (releases === 1) {
        releasing.resolve();
        await released.promise;
      }
    });

    await vessel.begin(spec);
    const booting = vessel.alarm();

    await releasing.promise;
    await vessel.stop();
    released.resolve();
    await booting;
    account.full = false;
    await vessel.alarm();

    expect({ starts: account.starts, moved, alarm: await stored.ctx.storage.getAlarm() }).toEqual({ starts: 1, moved: ['waiting', 'booting'], alarm: null });
  });

  test('taken up again after its object restarted mid-start, tells the starts made before and its own', async () => {
    const booted: Boot[] = [];

    const stored = state(container((argv) => ({ exitCode: 0, stdout: (argv[2] ?? '').includes('echo ready') ? 'ready\n' : '' })));

    const vessel = new ArmadaVessel(stored.ctx, world({
      JOB: namespace(() => ({ protects: async () => false, booted: async (_name: string, _bootMs: number, boot: Boot) => { booted.push(boot); }, claim: async () => null, retired: async () => undefined })),
    }));

    // Granted, its first start killed as it came up, and then the object restarted before the second answered.
    await stored.ctx.storage.put({ spec, state: 'booting', requested: Date.now() - 2000, granted: Date.now() - 1000, restarts: ['killed as it came up (137)'] });
    await vessel.alarm();

    expect(booted.map((boot) => boot.restarts)).toEqual([['killed as it came up (137)', 'this vessel restarted during the start']]);
  });
});
