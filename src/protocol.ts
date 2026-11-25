/**
 * What the armada SDK and the Worker agree on: an environment recipe and its key, a job (a command or a function
 * mapped over items), each task's outcome, a job's status and its event stream. Plain TypeScript with valibot, so the
 * Bun SDK and the Worker compile the same file.
 */
import * as v from 'valibot';

export const Sha = v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/u));

/** The wire's version, which every request names in its PROTOCOL_HEADER: bump it when a request or an answer changes
 *  shape, so a client and a Worker that do not match say so instead of failing to parse each other. */
export const PROTOCOL = 16;

/** The oldest client version a Worker still serves. A version that only adds to the wire keeps it, so a project's
 *  pinned client keeps working across a deploy; one that changes what an older client sends or reads raises it. */
export const OLDEST_CLIENT = 4;

export const PROTOCOL_HEADER = 'armada-protocol';

/** On a refusal the Worker answers before it made anything of a request (its admission refused for load), so the
 *  client asks again, a write too: the one refusal a write may be asked again on, as no other says what it made. */
export const UNMADE_HEADER = 'armada-unmade';

/** The host of the deployment `armada dashboard --serve` passes a page's requests to, on each answer it passes back. */
export const DEPLOYMENT_HEADER = 'armada-deployment';

/** The driver's version: bump when what the Worker installs or runs in a container changes. It is in every
 *  environment key, so a fix to the runner's own layer rebuilds every environment that predates it, and a deploy
 *  drains a deployed Worker of another (`mustDrain`). The relay a gang's containers run (`RELAY_PY`) is such a change,
 *  and the contract's fingerprint does not cover it: a deploy that took over a Worker with the relay it replaces would
 *  let that Worker's objects, which run for minutes, write the old relay beside the new. 3: the relay's 'f'. */
export const DRIVER = 3;

/** The container sizes, smallest first, each a Cloudflare instance type, or for `large` the resources a start names.
 *  Cloudflare's largest type is 4 vCPU and 12 GiB, and an account may start up to 8 vCPU in its 12 GiB (started on
 *  2026-10-28). A container's start refuses its `basic` type, and `lite`, at 1/16 vCPU, is too small to prepare an
 *  environment on. */
export const SIZE_NAMES = ['micro', 'mini', 'small', 'medium', 'large'] as const;

export type Size = (typeof SIZE_NAMES)[number];

export const SIZES = {
  micro: { instance: 'standard-1', vcpus: 0.5, memoryGiB: 4, diskGB: 8 },
  mini: { instance: 'standard-2', vcpus: 1, memoryGiB: 6, diskGB: 12 },
  small: { instance: 'standard-3', vcpus: 2, memoryGiB: 8, diskGB: 16 },
  medium: { instance: 'standard-4', vcpus: 4, memoryGiB: 12, diskGB: 20 },
  large: { instance: { vcpu: 8, memoryMib: 12 * 1024, diskMb: 20_000 }, vcpus: 8, memoryGiB: 12, diskGB: 20 },
} as const satisfies Record<Size, {
  readonly instance: string | { readonly vcpu: number; readonly memoryMib: number; readonly diskMb: number }; readonly vcpus: number; readonly memoryGiB: number; readonly diskGB: number;
}>;

export const SizeSchema = v.picklist(SIZE_NAMES, 'a size is micro, mini, small, medium or large');

/** A project's slug, which scopes its environments, packs, timings and verdicts. */
export const Project = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,39}$/u));

/** The commit's paths that key a repository environment, by git object id. */
const ManifestSchema = v.array(v.object({ path: v.string(), id: Sha }));

export type Manifest = v.InferOutput<typeof ManifestSchema>;

/**
 * A base the runtime starts by name: a Cloudflare-managed image, `cloudflare/debian-trixie`, optionally pinned. The
 * `durable_object` policy refuses any other reference unless the Worker's own configuration names it as an image:
 * Docker Hub's `ubuntu:26.04` answers "must be digest-pinned", pinned "must include a registry and repository", and a
 * digest pushed to the account's registry "Image not found". Each refusal surfaced only after a
 * preparation's five-minute start bound, so a recipe naming one is refused here, before anything starts.
 */
export const BaseSchema = v.pipe(
  v.string(),
  v.regex(/^cloudflare\/[a-z0-9][a-z0-9._-]*(@sha256:[0-9a-f]{64})?$/u, 'a base is a Cloudflare-managed image, such as cloudflare/debian-trixie; the runtime starts no other by name'),
);

export const DEFAULT_BASE = 'cloudflare/debian-trixie';

/** The packer this client is. A pack is stored under the packer that made it, so one an earlier client made is never
 *  served for this client's, and an earlier client's packs keep their own key: packer 2's `commit` checkout packs could
 *  lack objects, and only packer 3 sends a pack's shallow boundary (#34). It keys the environments a client's packs
 *  prepare (`RecipeSchema`). */
export const PACKER = 3;

/** A pack's packer: absent for a pack an earlier client made. */
export const Packer = v.optional(v.pipe(v.number(), v.integer(), v.minValue(2)));

/**
 * What every container of a job starts from: a base image started by name, the runner's layer, then the recipe's
 * own `setup` (as root) and `install` (as the user, in the work directory, after any checkout), snapshotted once.
 * The scripts are carried as text, so the key hashes the recipe itself, never a path to it.
 */
export const RecipeSchema = v.object({
  base: v.optional(BaseSchema, DEFAULT_BASE),
  setup: v.optional(v.string(), ''),
  install: v.optional(v.string(), ''),
  size: v.optional(SizeSchema, 'medium'),
  /** A repository environment: the commit is checked out where `checkout` says, and these files key it. */
  repo: v.optional(v.object({
    project: Project,
    checkout: v.pipe(v.string(), v.startsWith('/')),
    /** `full` carries the commit's whole history; `commit` only its tree. */
    history: v.picklist(['full', 'commit']),
    manifest: ManifestSchema,
    /** The packer of the packs that prepare the environment and build on it, absent for an earlier client's. It is in
     *  the key, so a pack that sends its boundary never builds on an environment whose own boundary is not known (#34). */
    packer: Packer,
  })),
});

export type Recipe = v.InferOutput<typeof RecipeSchema>;

/** What a job's pack holds: `root`, the commit with its history, or what it adds to the environment's commit. */
export const PackBase = v.union([v.literal('root'), Sha]);

/** Where a task's container keeps what armada gives it: the job's files, the pushed tasks' bundle, the file a task
 *  writes its output to, and the file the runner says there which kind of answer that is. */
export const FILES_DIR = '/armada/files';

/** The directory under which a task finds the artifacts of the jobs its job takes (`JobSpec.inputs`): each task's at
 *  `<job>/<index>`, read-only. */
export const INPUTS_DIR = '/armada/inputs';

/** A job's id: when it was made, to the second, and eight hex digits. */
export const JOB_ID = /^\d{14}-[0-9a-f]{8}$/u;

/** The most tasks' artifacts a job takes as its inputs, each an archive every container takes in at boot. */
export const MAX_INPUT_RUNS = 1000;

/** The most jobs a job takes artifacts from, each read when the job is made. */
export const MAX_INPUT_JOBS = 100;

/** An input of a job (`JobSpec.inputs`): an ended job, every task's artifacts of it, or one task's, `<job>/<index>`. */
export const INPUT = /^(\d{14}-[0-9a-f]{8})(?:\/(\d+))?$/u;

/** Whether any of `inputs` (`INPUT`s) takes task `index` of job `job`, an index read as the number it is (`01` is
 *  task 1), as the Worker reads a job's inputs: one rule for what a job admits and what a claim of it carries. */
export function takes(inputs: readonly string[], job: string, index: number): boolean {
  return inputs.some((input) => {
    const [, taken, at] = INPUT.exec(input) ?? [];

    return taken === job && (at === undefined || Number(at) === index);
  });
}

export const BUNDLE_PATH = '/armada/bundle.mjs';

/** The bundle a Python task's container runs, for `python3 <path>`: a zipapp. */
export const PY_BUNDLE_PATH = '/armada/bundle.pyz';

export const OUT_PATH = '/armada/task/out';

export const ANSWER_PATH = '/armada/task/answer';

/** The directory whose contents a task keeps as its artifacts: a tar.gz in R2 once it finishes. */
export const ARTIFACTS_PATH = '/armada/task/artifacts';

/** Where a task finds the artifacts its recalled attempt kept (ARMADA_RESUME), when it was recalled while it ran. */
export const RESUME_PATH = '/armada/task/resume';

export const Digest = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u));

/** A task's id: unique in a deployment, so a client names a task by it alone. */
export const TaskId = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9._/-]{0,99}$/u, 'a task id is lowercase letters, digits and . _ / -, at most 100'));

/** What runs a pushed task's bundle: `node` for a `.mjs`, `python3` for a `.pyz`. An absent one is node, as it always
 *  was. */
export const RuntimeSchema = v.optional(v.picklist(['node', 'python']), 'node');

export type Runtime = v.InferOutput<typeof RuntimeSchema>;

/** Each task runs its own argv, or a pushed task: its bundle runs under the runtime it was pushed for, which runs the
 *  task named `id` on the item. A client that just pushed names the bundle and runtime; otherwise the Worker takes the
 *  id's current ones. */
const RunSchema = v.union([v.object({ kind: v.literal('command') }), v.object({ kind: v.literal('task'), id: TaskId, bundle: v.optional(Digest), runtime: RuntimeSchema })]);

/** A JSON value. */
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** What a request sends as JSON: JSON whose objects may hold an undefined property, which the JSON leaves out. */
export type JsonBody = string | number | boolean | null | undefined | readonly JsonBody[] | { readonly [key: string]: JsonBody };

/** Any value a request's JSON parsed to, which is JSON by construction. */
export const JsonSchema = v.custom<Json>(() => true);

/** A value a body returned, checked to be JSON all the way down: what an envelope can carry and bring back the same. */
export const JsonValueSchema: v.GenericSchema<Json> = v.lazy(() => v.union([
  v.string(), v.pipe(v.number(), v.finite()), v.boolean(), v.null(), v.array(JsonValueSchema), v.record(v.string(), JsonValueSchema),
]));

/** `text` as JSON, or null when it is not JSON: a task's output file, which the task may have left half written. */
export function jsonOf(text: string): Json {
  try {
    return v.parse(JsonSchema, JSON.parse(text));
  } catch (cause) {
    if (cause instanceof SyntaxError) return null;

    throw cause;
  }
}

/** A caught value as an Error: `catch` and a rejection hand over whatever was thrown, which need not be one. */
export function errorOf({ cause }: { readonly cause: unknown }): Error {
  return cause instanceof Error ? cause : new Error('a value that is not an Error was thrown', { cause });
}

/** Runs `work` to its end with nothing awaiting it: its failure goes to `onFailure`, never unhandled. */
export function detach(work: Promise<unknown>, onFailure: (error: Error) => void): void {
  work.then(undefined, (...rejected: [unknown]) => { onFailure(errorOf({ cause: rejected[0] })); });
}

/** One task: its item, which `ARMADA_ITEM` carries as JSON, whose numeric `weight` queues it and whose `gang` runs it on
 *  that many containers at once (`gangOf`), a command's argv, and, in a job that takes its inputs by task
 *  (`JobSpec.inputsAt`), those of the job's `inputs` it reads: its container takes only these, before it starts. */
export const TaskSchema = v.object({
  item: JsonSchema, argv: v.optional(v.pipe(v.array(v.string()), v.minLength(1))),
  inputs: v.optional(v.pipe(v.array(v.pipe(v.string(), v.regex(INPUT))), v.maxLength(MAX_INPUT_RUNS))),
});

export type Task = v.InferOutput<typeof TaskSchema>;

export const MAX_TASKS = 100_000;

/** The most containers one task runs on: rank r is reachable from the others at 127.0.1.<r + 1>. */
export const MAX_GANG = 64;

/** The most bytes one argument of a task's command holds: Linux starts no process given an argument longer than
 *  MAX_ARG_STRLEN, 128 KiB with its terminating NUL. */
export const MAX_ARGUMENT_BYTES = 128 * 1024 - 1;

/** `text`'s size in UTF-8. A UTF-16 unit is at most 3 bytes of it, so a short text needs no encoding. */
function bytesOf(text: string): number {
  return text.length * 3 <= MAX_ARGUMENT_BYTES ? text.length : new TextEncoder().encode(text).byteLength;
}

/** Why a command's `argv` cannot start, or null: its first argument longer than `MAX_ARGUMENT_BYTES`. */
export function argumentRefusal(argv: readonly string[]): string | null {
  const sizes = argv.map(bytesOf);
  const long = sizes.findIndex((size) => size > MAX_ARGUMENT_BYTES);

  return long < 0 ? null : `argument ${String(long)} is ${String(sizes[long])} bytes, and Linux starts no process with one over ${String(MAX_ARGUMENT_BYTES)} (MAX_ARG_STRLEN): put that payload in a file the command reads`;
}

/** Why a task cannot start with `item`, or null: it must be JSON as it is, since NaN and Infinity would arrive as null,
 *  and every task's environment holds it as `ARMADA_ITEM=<its JSON>`, one string Linux bounds as it bounds an
 *  argument. */
export function itemRefusal(item: Json): string | null {
  if (!v.is(JsonValueSchema, item)) return 'item is not JSON as it is: a number in it is NaN or infinite, which JSON would send as null';
  const size = bytesOf(`ARMADA_ITEM=${JSON.stringify(item) ?? 'null'}`);

  return size > MAX_ARGUMENT_BYTES ? `item is ${String(size)} bytes as ARMADA_ITEM, and Linux starts no process with an environment string over ${String(MAX_ARGUMENT_BYTES)} (MAX_ARG_STRLEN): put that payload in a file the task reads` : null;
}

/** Why a job of at most `pool` containers refuses these tasks: a command's task carries its argv, each argument short
 *  enough to start, a pushed task's carries none, every item fits its `ARMADA_ITEM`, a gang is a whole number of
 *  containers the pool holds, and under a `budget` every run of an item, each of its gang's ranks, spends a whole cost
 *  the budget holds at once. A task names inputs only in a job that takes them by task, each among the job's. */
export function refusal(run: { readonly kind: 'command' | 'task' }, tasks: readonly Task[], { pool, slots = 1, budget, fresh = false, inputs = [], inputsAt = 'container' }: { readonly pool: number; readonly slots?: number; readonly budget?: number | undefined; readonly fresh?: boolean; readonly inputs?: readonly string[]; readonly inputsAt?: 'container' | 'task' }): string | null {
  const odd = tasks.findIndex((task) => (task.argv === undefined) === (run.kind === 'command'));

  if (odd >= 0) return `item ${String(odd)} ${run.kind === 'command' ? 'has no argv for its command' : 'has an argv, which a pushed task takes none of'}`;

  for (const [index, task] of tasks.entries()) {
    const long = argumentRefusal(task.argv ?? []);

    if (long !== null) return `item ${String(index)}'s ${long}`;
    const large = itemRefusal(task.item);

    if (large !== null) return `item ${String(index)} ${large.slice('item '.length)}`;
  }

  if (fresh && slots > 1) return 'a fresh job\'s container runs one task and retires: it holds one slot';

  if (slots > 1) {
    const ganged = tasks.findIndex((task) => gangOf(task.item) > 1);

    if (ganged >= 0) return `item ${String(ganged)}'s gang takes a whole container to itself: a slotted job's containers share each slot's view, so a gang runs only with 1 slot`;
  }

  const ganged = tasks.findIndex((task) => !Number.isInteger(gangOf(task.item)) || gangOf(task.item) < 1 || gangOf(task.item) > Math.min(MAX_GANG, pool));

  if (ganged >= 0) return `item ${String(ganged)}'s gang is a whole number of containers from 1 to ${String(Math.min(MAX_GANG, pool))}, the job's pool`;

  // A task's input is among its job's where the job takes all of that job's runs, or that run (`takes`).
  const covered = (input: string) => {
    const [, job = '', at] = INPUT.exec(input) ?? [];

    return at === undefined ? inputs.some((each) => INPUT.exec(each)?.[1] === job && INPUT.exec(each)?.[2] === undefined) : takes(inputs, job, Number(at));
  };

  const reading = tasks.findIndex((task) => task.inputs !== undefined && (inputsAt !== 'task' || !task.inputs.every(covered)));

  if (reading >= 0) {
    return inputsAt === 'task' ? `item ${String(reading)} names an input its job's inputs do not hold: a task reads among them` : `item ${String(reading)} names inputs, which only a job that takes them by task (inputsAt) reads`;
  }

  if (budget === undefined) return null;
  // A safe integer stays one through JSON: 1e21 is written 1e+21, which the job's SQL reads as a real, not a cost.
  const dear = tasks.findIndex((task) => !Number.isSafeInteger(costOf(task.item)) || costOf(task.item) < 1 || costOf(task.item) * gangOf(task.item) > budget);

  return dear < 0 ? null : `item ${String(dear)}'s cost is a whole number from 1 whose runs, one a rank of its gang, fit the job's budget of ${String(budget)} at once`;
}

/** What a push records: a project's bundle, the ids of the tasks in it, and the runtime that runs them (`node` when
 *  absent). */
export const PushSchema = v.object({ project: Project, bundle: Digest, ids: v.pipe(v.array(TaskId), v.minLength(1)), runtime: RuntimeSchema });

export type Push = v.InferOutput<typeof PushSchema>;

/** A task's output up to this size rides in its event; a larger one is read from R2. */
export const INLINE_BYTES = 32 * 1024;

/** When a task that failed by itself runs again: up to `attempts` runs in all, on one of these exit codes, or on one of
 *  these errors a pushed task's body threw, by name. Each retry waits `backoffSeconds`, doubled each time. */
/** `GET /jobs/<id>/tasks/<index>/runs`: each run of the task that kept a log, a vessel's attempt at it, and its rank in
 *  the task's gang (null for one not of a gang, or kept by an earlier Worker, which did not say), by attempt and rank. */
export const TaskRunsSchema = v.object({
  runs: v.array(v.object({ vessel: v.string(), attempt: v.pipe(v.number(), v.integer()), rank: v.nullable(v.pipe(v.number(), v.integer())) })),
});

export type TaskRun = v.InferOutput<typeof TaskRunsSchema>['runs'][number];

export const RetriesSchema = v.object({
  attempts: v.pipe(v.number(), v.integer(), v.minValue(2), v.maxValue(10)),
  backoffSeconds: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(3600)), 1),
  exitCodes: v.optional(v.array(v.pipe(v.number(), v.integer())), []),
  errors: v.optional(v.array(v.pipe(v.string(), v.minLength(1))), []),
});

export type Retries = v.InferInput<typeof RetriesSchema>;

/** A secret's name, as the environment variable a task gets it in. */
export const SecretName = v.pipe(v.string(), v.regex(/^[A-Z_][A-Z0-9_]{0,63}$/u, 'a secret name is upper-case letters, digits and _, at most 64'));

/** The most a secret's value may hold, in bytes: it rides in a task's environment. */
export const SECRET_BYTES = 32 * 1024;

/** General map jobs retain their six-hour limit: wheel builds and preflight runs can legitimately take hours. */
export const JOB_DEADLINE_SECONDS = 6 * 60 * 60;

/** How long a job whose client follows it (`JobSpec.lease`) runs on once that client stops renewing its lease: a
 *  client that died, or lost its network, holds the fleet no longer than this (#50). */
export const JOB_LEASE_SECONDS = 3 * 60;

/** How often a following client renews its lease: six times a lease, so a lease outlasts five renewals lost. */
export const JOB_RENEWAL_SECONDS = JOB_LEASE_SECONDS / 6;

/** CI reports its own deadline below a typical runner's 40-minute timeout, leaving time to report and clean up. */
export const CI_DEADLINE_SECONDS = 30 * 60;

/** The time a formed gang gets to launch all its ranks, from when the last one joined, even while they keep
 *  heartbeating. A gang still forming waits for its ranks' containers, however long they are busy. */
export const GANG_START_SECONDS = 5 * 60;

/** A task timeout explicitly requested must fit the whole job's limit. An implicit task timeout does not prevent a
 *  client from choosing a shorter whole-job bound, as CI does. A job with no deadline (null) runs only while its client
 *  follows it (`lease`). */
export function deadlineRefusal(timeout: number | null | undefined, deadline: number | null | undefined, lease: boolean | undefined): string | null {
  if (deadline === null) return lease === true ? null : 'JobDeadlineNone: a job with no deadline ends only through its client, so its client must follow it (lease)';
  const bound = deadline ?? JOB_DEADLINE_SECONDS;

  return timeout !== undefined && timeout !== null && bound < timeout ? `JobDeadlineTooShort: job deadline ${String(bound)} s is shorter than the task timeout ${String(timeout)} s` : null;
}

/** How a job places its tasks. `efficient` runs as many tasks in each container as their measured use fits, each in a
 *  slot of its own, so the job holds fewer containers; a task not measured yet runs alone, and one that fails beside
 *  others runs again alone. `fast` runs one task a container. */
export const ModeSchema = v.picklist(['efficient', 'fast']);

export type Mode = v.InferOutput<typeof ModeSchema>;

/** A host's CPU as /proc/cpuinfo has it: its vendor (`AuthenticAMD`), family and model. Hosts of one model compute a
 *  float operation alike, and of two models need not: an approximate one such as `vrsqrtps` differs between them,
 *  whatever the instructions XLA chose (#40). */
export const CpuSchema = v.object({ vendor: v.string(), family: v.pipe(v.number(), v.integer()), model: v.pipe(v.number(), v.integer()) });

export type Cpu = v.InferOutput<typeof CpuSchema>;

/** A host that ran a task: its CPU, the CPU's name, and its x86-64 level (`x86-64-v4` is 4; 0 below v2 or off x86). */
export const HostSchema = v.object({ ...CpuSchema.entries, name: v.string(), level: v.number() });

export type Host = v.InferOutput<typeof HostSchema>;

/** A host as a person reads it: `AMD EPYC 25/17 (x86-64-v4)`. */
export const hostLabel = ({ name, family, model, level }: Host): string => `${name} ${String(family)}/${String(model)}${level === 0 ? '' : ` (x86-64-v${String(level)})`}`;

/** The CPUs a job takes, any one of them (#48): one, as a client before wire 11 sends it, or a list. */
export const CpusSchema = v.pipe(v.union([CpuSchema, v.pipe(v.array(CpuSchema), v.minLength(1, 'cpu names at least one CPU'))]), v.transform((cpu) => [cpu].flat()));

/** CPUs as `--cpu` takes them and a person reads them: `AuthenticAMD/25/17 or AuthenticAMD/26/17`. */
export const cpuLabel = (cpus: readonly Cpu[]): string => cpus.map(({ vendor, family, model }) => `${vendor}/${String(family)}/${String(model)}`).join(' or ');

/** CPUs as `cpuLabel` writes them and `--cpu` takes them, a comma between two (`vendor/family/model`); `what` names
 *  where they were given, for the refusal of one that is not. */
export function cpusOf(given: string, what: string): Cpu[] {
  return given.split(',').map((each) => {
    const [vendor, family, model, ...extra] = each.split('/');

    if (vendor === undefined || vendor === '' || family === undefined || model === undefined || extra.length > 0 || !/^\d+$/u.test(family) || !/^\d+$/u.test(model)) {
      throw new Error(`${what} takes vendor/family/model as /proc/cpuinfo has them, such as AuthenticAMD/25/17, or several with a comma between, not ${given}`);
    }

    return { vendor, family: Number(family), model: Number(model) };
  });
}

/** Whether `host` has one of the CPUs `cpus`. */
export const hasCpu = (host: Host, cpus: readonly Cpu[]): boolean => cpus.some((cpu) => host.vendor === cpu.vendor && host.family === cpu.family && host.model === cpu.model);

/** For a repository recipe: the commit each container checks out, packed against `base`. `shallow` is the pack's
 *  boundary, the commits it holds whose parents it does not (`boundaryOf`): the commit itself for a `commit` history, a
 *  shallow clone's own boundary for a `full` one (#34). */
export const CommitSchema = v.object({ sha: Sha, base: PackBase, packer: Packer, shallow: v.optional(v.array(Sha)) });

export type Commit = v.InferOutput<typeof CommitSchema>;

/** The boundary a commit's checkout marks shallow, so git walks only what its repository holds. A commit an earlier
 *  client sent carries none, and its pack is what its history implies: a `commit` history's, the commit's tree alone. */
export function boundaryOf(commit: { readonly sha: string; readonly shallow?: readonly string[] | undefined }, history: 'full' | 'commit'): readonly string[] {
  return commit.shallow ?? (history === 'commit' ? [commit.sha] : []);
}

export const JobSpecSchema = v.object({
  recipe: RecipeSchema,
  commit: v.optional(CommitSchema),
  items: v.pipe(v.array(TaskSchema), v.maxLength(MAX_TASKS)),
  /** An open job takes more items until it is closed. */
  open: v.optional(v.boolean(), false),
  run: RunSchema,
  /** Whether a task's output file is kept (a function's result always is). */
  output: v.optional(v.boolean(), false),
  /** Small files every container gets under `{files}`, by name. */
  files: v.optional(v.record(v.pipe(v.string(), v.regex(/^[A-Za-z0-9._-]+$/u)), v.string()), {}),
  /** Ended jobs whose tasks' artifacts every container gets under `{inputs}/<job>/<index>`, as a reduce takes what a
   *  map's tasks wrote (#59): each job's every task, or one task's, `<job>/<index>`, as a judge takes its map tasks'
   *  (#65). */
  inputs: v.optional(v.pipe(
    v.array(v.pipe(v.string(), v.regex(INPUT, 'an input is a job id, or a job id and a task\'s index: <job>/<index>'))),
    v.maxLength(MAX_INPUT_RUNS, `a job takes the artifacts of ${String(MAX_INPUT_RUNS)} tasks at most`),
    v.check((inputs) => new Set(inputs.map((input) => input.split('/')[0])).size <= MAX_INPUT_JOBS, `a job takes the artifacts of ${String(MAX_INPUT_JOBS)} jobs at most`),
  ), []),
  /** Where the job's `inputs` are taken in: `container`, every one by each container at its boot; `task`, by a
   *  container only those its next task names (`Task.inputs`), before it starts, each once a container. A judges' job
   *  takes so only what its judges read, where every container took the union (Dew, 2026-11-25: 2.2M reads a day). */
  inputsAt: v.optional(v.picklist(['container', 'task']), 'container'),
  env: v.optional(v.record(v.string(), v.string()), {}),
  tmpfs: v.optional(v.array(v.pipe(v.string(), v.startsWith('/'))), ['/tmp', '/dev/shm']),
  /** The most tasks this job runs at once, and so the most containers; the deployment's vCPU ceiling and the item count
   *  bound it, no constant (Dew, 2026-10-29: a fixed 375 held a 725-container fleet's runs to half of it). With
   *  `slots`, the most containers, each running `slots` tasks. */
  pool: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)), 50),
  /** The tasks one container runs at once, each isolated in its own slot: the job's lanes are pool × slots. More than
   *  one fixes the count, whatever `mode`. */
  slots: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(16)), 1),
  /** The most the job's runs spend at once: each run of a task its item's `cost` (`costOf`), a gang's each rank, from
   *  when it is handed out, a rank from when it joins, until it ends. A vessel takes the heaviest queued task that fits
   *  what is left, so a task too dear for now waits while cheaper ones run. Absent, only `pool` bounds the runs. */
  budget: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  mode: v.optional(ModeSchema, 'efficient'),
  /** The CPUs a container's host may have (`CpusSchema`). A container on another host is replaced before it takes a task,
   *  its place held back first, 30 s after the first such start in a row and twice as long after each next, up to
   *  8 min, as the platform places containers by region alone; one that boots on a host of the job's CPU starts the
   *  rest at once. */
  cpu: v.optional(CpusSchema),
  /** Which job's containers start first while the fleet is full: a higher one waits ahead of lower ones, and has their
   *  newest containers end until it fits: a task they still run past RECALL_GRACE_MS runs again later, at no cost to its
   *  retries (#60, #63, #66). */
  priority: v.optional(v.pipe(v.number(), v.integer()), 0),
  /** A straggling task may be run again by an idle container, first answer kept. Only for tasks safe to repeat. */
  speculative: v.optional(v.boolean(), false),
  /** Each task (each run of it: a retry, a straggler's or hedge's copy) starts in a container no other task ran in:
   *  its /tmp, /dev/shm, home and processes as the snapshot left them, and its container retires once the task ends.
   *  For a task whose result must not depend on what an earlier one left behind (Dew's test records), which its
   *  environment's ARMADA_FRESH=1 tells it. Its containers pack nothing, whatever `mode`, and hold one slot. */
  fresh: v.optional(v.boolean(), false),
  /** The job's heaviest tasks, this many, each run twice from the start, first answer kept: a copy that drew a slow
   *  container holds the job up no longer than the other copy takes. Only for tasks safe to repeat. */
  hedge: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  /** A task's own bound, in seconds; null for none: the task runs until it ends, the job's deadline bounding it. */
  timeout: v.optional(v.nullable(v.pipe(v.number(), v.minValue(1))), 3600),
  /** The whole job's bound, including environment preparation and container starts, in seconds; null for none, for a
   *  job whose client follows it (`lease`): it ends when its tasks do, when it is cancelled, or once its client is gone. */
  deadline: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))), JOB_DEADLINE_SECONDS),
  /** A client follows the job and renews its lease (`POST /jobs/<id>/lease`) while it does: the job is cancelled once
   *  JOB_LEASE_SECONDS pass without a renewal. A job made to run on without its client, such as a webhook's, has none. */
  lease: v.optional(v.boolean(), false),
  /** A formed gang's bound to launch every rank, in seconds, independent of its task timeout. */
  gangStartTimeout: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)), GANG_START_SECONDS),
  retries: v.optional(RetriesSchema),
  /** The deployment's secrets each task gets in its environment, by name. Only names travel and are kept. */
  secrets: v.optional(v.array(SecretName), []),
  /** The deployment's own bearer joins the task's environment at claim (masked like a secret's value, never kept):
   *  a CI webhook's driver asks, and any bearer'd client could — it is the same token it called with. */
  deployToken: v.optional(v.boolean(), false),
  /** A pushed task's answers kept this many days, by its bundle, environment and item: an item answered before runs
   *  nothing. Only for a task whose answer those three decide. */
  cache: v.optional(v.object({ days: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(365)) })),
  label: v.optional(v.pipe(v.string(), v.maxLength(200)), ''),
  /** Which runs keep their log in R2: `all`, or `failed`, those that ended other than 0, each other run's tail in its
   *  outcome alone (Dew, 2026-11-25: 375k logs stored a day, 495 read). A gang's ranks keep theirs either way. */
  logs: v.optional(v.picklist(['all', 'failed']), 'all'),
});

export type JobSpec = v.InferOutput<typeof JobSpecSchema>;

/** What a container reports for one task, and what the job streams. */
export const OutcomeSchema = v.object({
  index: v.number(),
  /** `exited` with its code, or `failed` when it never finished. */
  kind: v.picklist(['exited', 'failed']),
  /** Why: past its timeout (exited 124), cancelled, or lost by the platform twice. */
  reason: v.optional(v.picklist(['timeout', 'cancelled', 'lost'])),
  exitCode: v.number(),
  seconds: v.number(),
  vessel: v.string(),
  attempt: v.number(),
  /** The slot of the vessel's container it ran in, only for a job of more than one slot a container. */
  slot: v.optional(v.number()),
  /** The last lines the task printed. */
  tail: v.string(),
  /** Whether the task's output is stored, at `/jobs/<id>/tasks/<index>/output`, and the output itself when it is text
   *  of at most INLINE_BYTES. */
  output: v.boolean(),
  value: v.optional(v.string()),
  /** Its output is `value` alone, kept in no R2 object: text of at most INLINE_BYTES. Absent for one stored. */
  inline: v.optional(v.literal(true)),
  /** Its log was not kept, as its job keeps only failed runs' (`JobSpec.logs`): its tail is all of it there is. */
  log: v.optional(v.literal(false)),
  /** Whether the task's artifacts directory was stored, at `/jobs/<id>/tasks/<index>/artifacts`, a tar.gz. */
  artifacts: v.optional(v.boolean()),
  /** Why a task that ran to its exit kept no artifacts though its directory held some: its packer's exit and what it said. */
  artifactsLost: v.optional(v.string()),
  /** A pushed task's answer, as its runner says: `value` is an envelope with the body's value or error, `command` the
   *  file the body's command wrote. */
  answer: v.optional(v.picklist(['value', 'command'])),
  /** The name of the error a pushed task's body threw. */
  error: v.optional(v.string()),
  /** It never ran to its end for want of capacity, not for its code: no host its job reaches has its CPU, its gang
   *  formed short of its ranks, or its job's deadline came while its containers waited for the fleet; a task running
   *  on a host of its CPU as such a job ended was cut short. Absent for any other end. */
  capacity: v.optional(v.literal(true)),
  /** The task's cgroup at its end: the most memory it held, file cache included, in bytes, and the CPU it used. */
  peakMemory: v.optional(v.number()),
  cpuSeconds: v.optional(v.number()),
  /** The most cores the run kept busy in one short window while it ran (its cgroup's CPU time read every few seconds):
   *  a pool of processes that work together reads as all of them, where `cpuSeconds` over the wall averages them down. */
  peakCores: v.optional(v.number()),
  /** The kernel killed a process of the task's for want of memory. */
  oomKilled: v.optional(v.boolean()),
  /** It ran beside other tasks in its container and ended other than green, so it ran again alone, and this is that run:
   *  how the run beside them ended. */
  aloneAfter: v.optional(v.string()),
  /** The bytes its writes left on the container's disk, for a task in a slot of its own: its overlays and task dir. */
  diskBytes: v.optional(v.number()),
  /** Answered from the job's cache: nothing ran. */
  cached: v.optional(v.boolean()),
  /** The host it ran on. */
  host: v.optional(HostSchema),
});

export type Outcome = v.InferOutput<typeof OutcomeSchema>;

/** A job's outcomes in the order they landed, `at` when each did, in ms: absent for one an earlier Worker recorded. */
export const EventsSchema = v.object({ events: v.array(v.object({ seq: v.number(), outcome: OutcomeSchema, at: v.optional(v.number()) })), done: v.boolean() });

/** Where a vessel's boot went (#32): waiting for the fleet's capacity, from the job asking for the vessel; the start,
 *  from the capacity granted to the container's first answer, which takes in the snapshot's restore and any start made
 *  again, each said in `restarts`; and the setup that follows, from the first answer to its first claim (the tmpfs
 *  mounts, the commit's pack and checkout, the job's files and its bundle). */
export const BootSchema = v.object({
  waitMs: v.number(),
  startMs: v.number(),
  restarts: v.array(v.string()),
  setupMs: v.number(),
  /** The host it started on; absent from an earlier Worker. */
  host: v.optional(HostSchema),
});

export type Boot = v.InferOutput<typeof BootSchema>;

const VesselSchema = v.object({
  name: v.string(),
  state: v.picklist(['waiting', 'booting', 'working', 'done', 'failed']),
  tasks: v.number(),
  /** From the fleet's capacity granted to the container's first answer: `boot`'s `startMs`. */
  bootMs: v.nullable(v.number()),
  /** Its boot by phase, once it booted; absent before, and from an earlier Worker. */
  boot: v.optional(BootSchema),
  busyMs: v.number(),
  error: v.nullable(v.string()),
});

export type VesselRow = v.InferOutput<typeof VesselSchema>;

export const JobStatusSchema = v.object({
  id: v.string(),
  label: v.string(),
  phase: v.picklist(['preparing', 'running', 'done']),
  key: v.string(),
  createdAt: v.number(),
  startedAt: v.nullable(v.number()),
  finishedAt: v.nullable(v.number()),
  tasks: v.object({ total: v.number(), queued: v.number(), running: v.number(), exited: v.number(), red: v.number(), failed: v.number() }),
  vessels: v.array(VesselSchema),
  problems: v.array(v.string()),
  environment: v.nullable(v.object({ key: v.string(), sha: v.nullable(v.string()), created: v.number(), seconds: v.record(v.string(), v.number()) })),
  /** The tasks running now, one row per container each runs on (every rank of a gang, a straggler's second run), with
   *  when it began there. Absent from an earlier Worker. */
  running: v.optional(v.array(v.object({ index: v.number(), vessel: v.string(), started: v.number(), slot: v.optional(v.number()) }))),
  /** A repository job's project (`recipe.repo.project`), null for any other. Null from an earlier Worker too. */
  project: v.optional(v.nullable(v.string()), null),
});

export type JobStatus = v.InferOutput<typeof JobStatusSchema>;

/** A task's status, as `GET /status/<job>/<index>` answers its job's status token and `GET /jobs/<job>/tasks/<index>`
 *  the deployment's bearer: the job's phase, the task's item and argv, its state and attempt, every run of it that may
 *  still be going, by the container its tasks know as ARMADA_VESSEL (every rank of a gang, each copy of a repeated one,
 *  one the job stopped until its process or container is gone), and once it ended, its last outcome's exit code,
 *  reason, seconds, and the container and host it ran on (#61). */
export const TaskStatusSchema = v.object({
  job: v.string(),
  phase: JobStatusSchema.entries.phase,
  index: v.number(),
  item: JsonSchema,
  argv: TaskSchema.entries.argv,
  state: v.picklist(['queued', 'running', 'exited', 'failed']),
  attempt: v.number(),
  running: v.array(v.object({ vessel: v.string(), slot: v.number(), attempt: v.number(), started: v.number() })),
  exitCode: v.optional(v.number()),
  reason: OutcomeSchema.entries.reason,
  seconds: v.optional(v.number()),
  vessel: v.optional(v.string()),
  host: OutcomeSchema.entries.host,
});

export type TaskStatus = v.InferOutput<typeof TaskStatusSchema>;

/** A job in its deployment's list of recent ones: its status less each container's and task's own rows. */
export const JobBriefSchema = v.object({
  ...v.pick(JobStatusSchema, ['id', 'label', 'phase', 'createdAt', 'startedAt', 'finishedAt', 'tasks', 'project']).entries,
  /** The containers it started, and those still up. */
  containers: v.number(),
  alive: v.number(),
  problems: v.array(v.string()),
});

export type JobBrief = v.InferOutput<typeof JobBriefSchema>;

export const JobsSchema = v.object({ jobs: v.array(JobBriefSchema) });

export function briefOf(status: JobStatus): JobBrief {
  const { id, label, phase, createdAt, startedAt, finishedAt, tasks, vessels, problems, project } = status;

  return {
    id, label, phase, createdAt, startedAt, finishedAt, tasks, problems, project,
    containers: vessels.length, alive: vessels.filter((vessel) => vessel.state === 'waiting' || vessel.state === 'booting' || vessel.state === 'working').length,
  };
}

/** An environment snapshot: what every container with its key starts from. */
export const GenerationSchema = v.object({
  key: v.string(),
  /** Its snapshot, and the host it was taken on: which hosts the platform places a snapshot's containers on is not
   *  ours to choose, and a pinned job of one taken on another CPU may find none of its own (Dew, 2026-11-13: one
   *  environment's 179 containers all landed on 25/1 while its jobs required 25/17). Absent from an earlier Worker's. */
  snapshot: v.object({ id: v.string(), size: v.number(), host: v.optional(HostSchema) }),
  /** The commit whose checkout and install it holds, for a repository recipe. */
  sha: v.nullable(v.string()),
  /** Its commit's history stops short of the root: prepared from a shallow pack, so never the base of a pack of `full`
   *  history, whose objects it may not hold (#34). Absent from an earlier Worker's, which recorded none. */
  shallow: v.optional(v.boolean(), false),
  created: v.number(),
  /** Seconds each preparation phase took. */
  seconds: v.record(v.string(), v.number()),
});

/** An environment in the deployment's registry: being prepared, ready, or failed a while ago. */
export const EnvironmentEntrySchema = v.variant('state', [
  /** A preparation: begun `since`, its preparer last heard from at `beat`, a job last asking for it at `wanted` (absent
   *  until one asks again), the `attempt`th the platform let fail (absent for the first). */
  v.object({
    state: v.literal('preparing'), sha: v.nullable(v.string()), shallow: v.optional(v.boolean(), false), since: v.number(), beat: v.optional(v.number()),
    wanted: v.optional(v.number()), attempt: v.optional(v.number()),
  }),
  v.object({ state: v.literal('ready'), generation: GenerationSchema, lastUsed: v.number() }),
  v.object({ state: v.literal('failed'), at: v.number(), reason: v.string() }),
]);

export const EnvironmentsSchema = v.array(v.object({ key: v.string(), entry: EnvironmentEntrySchema }));

/** The fleet now: its cap, the vCPUs and containers each job holds, and the tasks running and queued across every open
 *  job, however old. */
export const FleetSchema = v.object({
  cap: v.number(), jobs: v.array(v.object({ id: v.string(), vcpus: v.number(), containers: v.number() })),
  /** The most it holds now: its cap, or more while it borrows what the account leaves idle. Absent from an earlier
   *  Worker. */
  limit: v.optional(v.number()),
  tasks: v.optional(v.object({ running: v.number(), queued: v.number() })),
});

export type Fleet = v.InferOutput<typeof FleetSchema>;

/** The projects with a stored verdict, and one project's verdicts, newest first, each with its rows and its red ones. */
export const ProjectsSchema = v.object({ projects: v.array(Project) });

export const VerdictsSchema = v.object({ verdicts: v.array(v.object({ sha: Sha, uploaded: v.number(), rows: v.number(), reds: v.number() })) });

/** A project's GitHub webhook as the deployment answers it, never with its signing secret: the repo, the branches that
 *  build (absent: the repo's default branch), whether same-repo pull requests do, the secret holding the GitHub
 *  token, and the GitHub hook's id when the CLI made it. */
export const WebhookSchema = v.object({
  project: Project, repo: v.string(), branches: v.optional(v.array(v.string())), pullRequests: v.boolean(), tokenSecret: v.string(), hook: v.optional(v.number()),
});

export type Webhook = v.InferOutput<typeof WebhookSchema>;

/** A project's webhook: its GitHub repo, the branches that build (absent: the repo's default branch), whether
 *  same-repo pull requests do, the deployment secret holding a GitHub token, the secret GitHub signs deliveries with
 *  (kept only here, never answered back), and the GitHub hook's id when the CLI made it, so `remove` deletes it too. */
export const HookConfigSchema = v.object({
  repo: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u, 'a repo is owner/name')),
  branches: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  pullRequests: v.optional(v.boolean(), false),
  tokenSecret: v.optional(SecretName, 'GITHUB_TOKEN'),
  secret: v.pipe(v.string(), v.minLength(16)),
  hook: v.optional(v.number()),
});

export type HookConfig = v.InferOutput<typeof HookConfigSchema>;

export const WebhooksSchema = v.object({ webhooks: v.array(WebhookSchema) });

/** The environments a deployment keeps the snapshots of beyond those its open jobs use, unless its deploy names another
 *  count (`armada deploy --keep`): the most recently used ones. */
export const KEPT_ENVIRONMENTS = 3;

/** A deployment's state: its runner layer, its wire, the oldest wire it still serves (absent from a Worker that
 *  predates the field), the vCPUs its fleet holds, and the jobs not yet done, those waiting for an environment or
 *  for a container included. */
export const HealthSchema = v.object({
  ok: v.boolean(), driver: v.number(), protocol: v.number(), oldest: v.optional(v.number()), vcpus: v.number(), jobs: v.number(),
  /** The commit the deployed Worker was built from, `armada deploy`'s ARMADA_SHA var — absent on a Worker before it. */
  sha: v.optional(v.string()),
  /** The fingerprint of the interface its Durable Objects call each other by (`contractOf`), `armada deploy`'s
   *  ARMADA_CONTRACT var — absent on a Worker before it. */
  contract: v.optional(v.string()),
  /** The fingerprint of what a client and the Worker each derive (`derivedOf`), `armada deploy`'s ARMADA_DERIVED var
   *  — absent on a Worker before it. */
  derived: v.optional(v.string()),
  /** When the registry credentials a `--keep` deploy gave the Worker expire, an ISO date; absent without them. */
  keepUntil: v.optional(v.string()),
});

export type Health = v.InferOutput<typeof HealthSchema>;

/** The oldest wire the Worker of a `health` still serves: what it says, else the floor of one that predates the
 *  field — OLDEST_CLIENT has been 3 since protocol 4, and before that a Worker served only its own. */
export function servedFloor(health: Health): number {
  return health.oldest ?? (health.protocol >= 4 ? 3 : health.protocol);
}

/** Whether the deployed Worker of `health` is drained before one of interface `contract` (`contractOf`) replaces it:
 *  when the deploy is told so, when it cannot be asked what it serves, when this Worker would refuse a client it
 *  serves — its wire newer than this one's, or its floor older than this one's — when its containers run under another
 *  driver, or when its Durable Objects call each other by another interface, or one it does not say. Its objects keep
 *  running its code for minutes after the deploy, so they would read the new objects' calls by the old interface. */
export function mustDrain(health: Health | null, force: boolean, contract: string): boolean {
  return drainReasons(health, force, contract).length > 0;
}

/** Why the deployed Worker of `health` is drained before one of interface `contract` replaces it (`mustDrain`), each
 *  in words a deploy says before it drains; none where this Worker takes over its running jobs. */
export function drainReasons(health: Health | null, force: boolean, contract: string): string[] {
  if (health === null) return [...(force ? ['--drain asks it'] : []), 'the deployed Worker does not say what it serves'];

  return [
    ...(force ? ['--drain asks it'] : []),
    ...(health.protocol > PROTOCOL ? [`its wire ${String(health.protocol)} is newer than this one's ${String(PROTOCOL)}`] : []),
    ...(servedFloor(health) < OLDEST_CLIENT ? [`it serves clients from wire ${String(servedFloor(health))}, below this one's floor ${String(OLDEST_CLIENT)}`] : []),
    ...(health.driver !== DRIVER ? [`its containers run driver ${String(health.driver)}, not ${String(DRIVER)}`] : []),
    ...(health.contract !== contract ? [`its objects call each other by another interface (${health.contract ?? 'unsaid'})`] : []),
  ];
}

/** Why a version deriving `derived` (`derivedOf`) may not replace the deployed Worker of `health`: what a client
 *  derives changed while this wire still serves the clients that derive it the earlier way, whose jobs the new Worker
 *  would refuse mid-job (2026-11-18: a pinned job's environment re-keyed, every job of the pinned client refused).
 *  Raising OLDEST_CLIENT past the deployed Worker's floor has it refuse them at their first request, with an update;
 *  null where the deploy may go on, a deployed Worker that does not say what it derives among them. */
export function clientRefusal(health: Health | null, derived: string): string | null {
  if (health?.derived === undefined || health.derived === derived || servedFloor(health) < OLDEST_CLIENT) return null;

  return `what a client derives changed (${health.derived.slice(0, 12)} deployed, ${derived.slice(0, 12)} here) while this version still serves the clients of wire `
    + `${String(servedFloor(health))} and up that derive it the earlier way: raise OLDEST_CLIENT past ${String(servedFloor(health))}, so a client not moved with it is refused with an update before it makes a job`;
}

const UsageSchema = v.object({ memory: v.number(), cores: v.number() });

/** The timings a project's graded run reports back, and the medians a plan reads: `{rows, files}`. `usage` is the
 *  most one task of the run's own size used in the run reported, or in the last runs read; `tasks`, what each task
 *  used, by its name, which sizes it under `auto` (#64). */
export const TimingsSchema = v.object({
  rows: v.record(v.string(), v.number()), files: v.record(v.string(), v.number()), usage: v.optional(v.nullable(UsageSchema)),
  tasks: v.optional(v.record(v.string(), UsageSchema), {}),
});

export type Timings = v.InferOutput<typeof TimingsSchema>;

/** A full run's timings, with what its project keeps the timings of: the rows its plan named and its tasks reported,
 *  the files its commit holds, and the tasks its plan named. A client before wire 12 names none, and its rows and files
 *  join those kept; one before wire 15 names no tasks, and keeps every task kept so far. */
export const RecordedSchema = v.object({
  ...TimingsSchema.entries, keep: v.optional(v.object({ rows: v.array(v.string()), files: v.array(v.string()), tasks: v.optional(v.array(v.string())) })),
});

export type Recorded = v.InferOutput<typeof RecordedSchema>;

const JsonArraySchema = v.array(JsonSchema);

const JsonObjectSchema = v.record(v.string(), JsonSchema);

/** A JSON object: an object that is not an array. */
const isJsonObject = (value: Json): value is { readonly [key: string]: Json } => !v.is(JsonArraySchema, value) && v.is(JsonObjectSchema, value);

/** `value` with every object's keys sorted. */
function sortedKeys(value: Json): Json {
  if (v.is(JsonArraySchema, value)) return value.map(sortedKeys);

  return isJsonObject(value) ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)).map(([key, each]) => [key, sortedKeys(each)])) : value;
}

/** `bytes` in lowercase hex. */
export const hex = (bytes: ArrayBuffer | Uint8Array): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** SHA-256 of `text` as UTF-8, in hex, with WebCrypto, which both Bun and the Workers runtime have. */
export async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** JSON with every object's keys sorted, so two equal items read the same. */
export function canonical(value: Json): string {
  return JSON.stringify(sortedKeys(value));
}

/** The R2 key a pushed task's answer is cached under: its bundle, its id, its environment and its item decide it. A
 *  bundle holds every task of its project, so the id tells apart two tasks with the same recipe and item. */
export async function cacheKey(bundle: string, task: string, environment: string, item: Json): Promise<string> {
  return `cache/${await sha256(`${bundle}\n${task}\n${environment}\n${canonical(item)}`)}`;
}

/** One environment per driver and recipe: base, scripts, size and, for a repository, its key files. */
export async function environmentKey(recipe: Recipe, cpu?: readonly Cpu[]): Promise<string> {
  const repo = recipe.repo === undefined ? null : {
    ...recipe.repo,
    manifest: [...recipe.repo.manifest].sort((left, right) => left.path.localeCompare(right.path)).map((entry) => `${entry.path} ${entry.id}`),
  };

  // A snapshot starts at any size of its disk (one prepared on medium started on large, small and micro, 2026-10-28), so
  // sizes of one disk share an environment, keyed as the smallest of them by its instance type, as the instance type
  // did before sizes were named.
  const shared = SIZE_NAMES.find((size) => SIZES[size].diskGB === SIZES[recipe.size].diskGB) ?? recipe.size;
  // A job pinned to CPUs (`JobSpec.cpu`) has an environment of its own pin, prepared on one of them or not at all: the
  // platform may start a snapshot's containers only where it was taken, so one environment serves only the jobs its
  // snapshot's host serves (the armada audit, 2026-11-18: two pins sharing one key's generation each displaced the
  // other's, and a job packed against one was refused by the next). An unpinned job's is keyed as it always was.
  const pin = cpu === undefined ? [] : [cpu.map((one) => cpuLabel([one])).toSorted().join(',')];
  const inputs = [DRIVER, recipe.base, recipe.setup, recipe.install, SIZES[shared].instance, repo, ...pin];

  return await sha256(JSON.stringify(inputs));
}

/** The manifest id a recipe's lineage gives every file (`lineageKey`). */
const LINEAGE_ID = '0'.repeat(40);

/** The key of a recipe's lineage: its environment's (`environmentKey`) with every manifest file's content set aside, so
 *  a change to one (a dependency's lock bumped) keeps it. What a lineage's tasks used stands for an environment of it
 *  that has measured none yet (`estimates.ts`); its base, scripts, size, project and CPU pin keep it apart from any
 *  environment whose tasks run otherwise, and the driver too: a driver's bump rebuilds every environment, and their
 *  lineages begin again with it. The Worker's alone: no client derives it. */
export async function lineageKey(recipe: Recipe, cpu?: readonly Cpu[]): Promise<string> {
  const repo = recipe.repo === undefined ? undefined : { ...recipe.repo, manifest: recipe.repo.manifest.map((entry) => ({ ...entry, id: LINEAGE_ID })) };

  return await environmentKey(repo === undefined ? recipe : { ...recipe, repo }, cpu);
}

/** Where a job's commands run: the checkout, or the user's work directory. */
export function workdirOf(recipe: Recipe): string {
  return recipe.repo?.checkout ?? '/home/ci/work';
}

/** `{name}` in `template` from `values`; an unknown placeholder is an error, never an empty string. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{([a-zA-Z0-9_-]+)\}/gu, (whole, name: string) => {
    const value = values[name];

    if (value === undefined) throw new Error(`${whole} in ${JSON.stringify(template)} names nothing the task has`);

    return value;
  });
}

const ScalarSchema = v.union([v.string(), v.number(), v.boolean()]);

/** The values an item gives a command: `{index}`, `{item}` (its text, or its JSON), and an object item's scalar keys. */
export function itemValues(item: Json, index: number) {
  const scalars = isJsonObject(item) ? Object.entries(item).flatMap(([key, value]) => v.is(ScalarSchema, value) ? [[key, String(value)] as const] : []) : [];

  return { index: String(index), item: v.is(v.string(), item) ? item : JSON.stringify(item), ...Object.fromEntries(scalars) };
}

/** How many containers an item runs on at once: an object's `gang`, else 1; a `gang` that is no number is NaN, which a
 *  job refuses by name. Rank r of a gang of n runs with ARMADA_RANK=r and ARMADA_WORLD=n, as host `rank<r>`, and each
 *  rank reaches the others' ports at theirs. */
export function gangOf(item: Json): number {
  if (!isJsonObject(item) || !Object.hasOwn(item, 'gang')) return 1;
  const { gang } = item;

  return v.is(v.number(), gang) ? gang : Number.NaN;
}

/** What each run of an item spends of its job's `budget`: an object's `cost`, else 1; a `cost` that is no number is NaN,
 *  which a job with a budget refuses by name. A job without one reads no `cost`. */
export function costOf(item: Json): number {
  if (!isJsonObject(item) || !Object.hasOwn(item, 'cost')) return 1;
  const { cost } = item;

  return v.is(v.number(), cost) ? cost : Number.NaN;
}

/** An item's weight for longest-first dispatch: an object's finite `weight`, else 0. */
export function weightOf(item: Json): number {
  const weighed = v.safeParse(v.looseObject({ weight: v.pipe(v.number(), v.finite()) }), item);

  return weighed.success ? weighed.output.weight : 0;
}

/** The end of what a failed command printed, its stderr last and whole up to `limit`: the error a command dies with is
 *  on stderr, after whatever its stdout said, so stdout never pushes it out. */
export function failureTail(stdout: string, stderr: string, limit = 3000): string {
  const error = stderr.slice(-limit);

  return stdout.slice(Math.max(0, stdout.length - (limit - error.length))) + error;
}

/** What a job's tasks used at most: the highest peak memory, in bytes, and the most cores one task kept busy on average. */
export type Usage = v.InferOutput<typeof UsageSchema>;

/** The most any of these tasks used, or null when none was measured. */
export function usageOf(outcomes: readonly { readonly seconds: number; readonly peakMemory?: number; readonly cpuSeconds?: number }[]): Usage | null {
  const measured = outcomes.filter((outcome) => outcome.peakMemory !== undefined && outcome.cpuSeconds !== undefined && outcome.seconds > 0);

  if (measured.length === 0) return null;

  return {
    memory: Math.max(...measured.map((outcome) => outcome.peakMemory ?? 0)),
    cores: Math.max(...measured.map((outcome) => (outcome.cpuSeconds ?? 0) / outcome.seconds)),
  };
}

/** The memory a container keeps for itself beside its tasks: its main process, the runner's execs, a gang's relay, and
 *  the room its kernel and the platform's agent need while a task thrashes at its cap. 512 MiB did not hold: a medium
 *  container whose task sat at its 11.5 GiB cap, 600 MiB free, died to the platform's "internal error" (Dew,
 *  2026-11-16: the task's 33 MiB/s leak lost 64 vessels in 3.7 h). */
const SYSTEM_MEMORY = 2 * 2 ** 30;

/** The memory every task of a container holds together, at most: the cgroup over all of them is capped at it, so a
 *  container whose tasks outgrew their estimates has one of them killed, never its own processes (worker/src/container.ts); a lone task's own cap, and what `fitSize` sizes a task by. */
export const tasksMemoryOf = (size: Size): number => SIZES[size].memoryGiB * 2 ** 30 - SYSTEM_MEMORY;

/** The smallest size `from` to `to` whose task memory (`tasksMemoryOf`, the cap a task runs under) and vCPUs this usage
 *  fills to three quarters at most, else `to` (the armada audit, 2026-11-18: sized by the container's whole memory, a
 *  2.5 GiB task went to micro and its 2 GiB cap killed it). Measured
 *  on a smaller size, a task held to its vCPUs fills them, so the next run goes a size up. A run's sizes stop at medium;
 *  a task's own may go to large (#64). */
export function fitSize(usage: Usage, { from = SIZE_NAMES[0], to = 'medium' }: { readonly from?: Size; readonly to?: Size } = {}): Size {
  const sizes = SIZE_NAMES.slice(SIZE_NAMES.indexOf(from), SIZE_NAMES.indexOf(to) + 1);

  return sizes.find((size) => usage.memory <= tasksMemoryOf(size) * 0.75 && usage.cores <= SIZES[size].vcpus * 0.75) ?? to;
}

export const describeUsage = (usage: Usage): string => `${(usage.memory / 2 ** 30).toFixed(2)} GiB and ${usage.cores.toFixed(2)} cores`;

/** The samples an estimate keeps per row or file. */
const SAMPLES = 5;

/** Each key's last `SAMPLES` measurements, the newest last. */
export function recordSamples(history: Readonly<Record<string, readonly number[]>>, sample: Readonly<Record<string, number>>): Record<string, number[]> {
  const next: Record<string, number[]> = Object.fromEntries(Object.entries(history).map(([key, values]) => [key, [...values]]));

  for (const [key, seconds] of Object.entries(sample)) next[key] = [...next[key] ?? [], seconds].slice(-SAMPLES);

  return next;
}

/** The median of `values`, the mean of the middle two of an even count; 0 of none. */
export function median(values: readonly number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2 === 1 ? sorted[middle] ?? 0 : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Each key's median: one slow run moves no estimate. */
export function medians(history: Readonly<Record<string, readonly number[]>>): Record<string, number> {
  return Object.fromEntries(Object.entries(history).map(([key, values]) => [key, median(values)]));
}

/** `work` over each of `items`, at most `most` at once: its answers, in `items`' order. Where one fails, no lane
 *  takes another item, and that failure is the answer. */
export async function atOnce<I, A>(items: readonly I[], most: number, work: (item: I) => Promise<A>): Promise<A[]> {
  const answers: A[] = [];
  // One queue every lane takes its next item from.
  const queue = items.entries();
  let failed = false;

  const lane = async (): Promise<void> => {
    for (const [at, item] of queue) {
      try {
        answers[at] = await work(item);
      } catch (cause) {
        failed = true;

        throw cause;
      }

      if (failed) return;
    }
  };

  await Promise.all(Array.from({ length: Math.min(most, items.length) }, lane));

  return answers;
}
