/**
 * `armada run <commit|worktree>`: a project's CI as two maps. The commit's `.armada.json` names the recipe; the
 * commit is packed into R2 (its history from the root the first time its environment is prepared, otherwise only what
 * it adds). One task runs the project's plan command, which prints the tasks; a second job maps the task command over
 * them, longest first, on a pool of containers that each pull task after task. Every task's verdict file is graded
 * (`grade.ts`), every red row printed with its output's tail, and the collected verdict and the timings of the green
 * rows, and of the rows its tasks' deadlines cut short (`timedShort`), stored on the runner. Exits 0 when every planned
 * row ran once and passed, 1 when one was red, 2 when not graded.
 */
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import * as v from 'valibot';
import { checkoutOf, CONFIG_FILE, environmentOf, parseConfig, type Config } from './config';
import { git, manifestOf, packBase, packTo, resolveCommit, shallowOf } from './git';
import { uploadPack } from './packs';
import { gangSchedule, listSchedule } from './dispatch';
import { expectedOf, grade, greenOf, outcomeOf, PlanSchema, rowName, taskName, timedShort, underExit, VerdictFileSchema, type PlanEntry, type TaskAnswer, type VerdictRow } from './grade';
import { ARTIFACTS_PATH, atOnce, describeUsage, errorOf, FILES_DIR, fill, INPUTS_DIR, fitSize, gangOf, itemValues, jsonOf, MAX_INPUT_JOBS, MAX_INPUT_RUNS, OUT_PATH, PACKER, SIZE_NAMES, TimingsSchema, usageOf, workdirOf, type Cpu, type JobStatus, type Size, type Timings } from './protocol';
import { describeSummary, producing, retainRuns, RUNS, type Bounds } from './runs';
import { describeBoots, Unreachable, type Armada, type Summary } from './sdk';
import { commandTask, type Job, type Json, type Meta, type Recipe, type Result } from './task';

/** Lines of a red row's output printed; the whole of it is in the report. */
const TAIL_LINES = 60;

const TIMINGS_FILE = 'timings.json';

/** The file under `{files}` where each judge of a judges' job finds the map tasks' artifacts it reads, by its name (#65). */
const AFTER_FILE = 'after.json';

/** The tasks' archives a run fetches at once, once its jobs have ended. */
const ARCHIVES_AT_ONCE = 16;

/** A plan run on this machine: the checkout and commit it runs in, its command, the run's target and timings, and the
 *  config's env. */
interface LocalPlan {
  readonly repo: string;
  readonly sha: string;
  readonly command: readonly string[];
  readonly target: number;
  readonly timings: Timings;
  readonly env: Readonly<Record<string, string>>;
  readonly deadlineAt?: number;
}

/** Each job gets only what remains of the CI run's deadline, in whole seconds: a slow plan must not reset the task
 *  job's clock. Null once it has passed, when no job may start, and the run is ungraded (#37). */
export function remainingDeadline(deadlineAt: number): number | null {
  const remaining = Math.ceil((deadlineAt - Date.now()) / 1000);

  return remaining > 0 ? remaining : null;
}

/** Why a run that could start no further job is ungraded. */
const PASSED = (next: string) => `CiDeadlineExceeded: the CI run passed its deadline before its ${next} could start`;

/** The plan's stdout, run in `repo` where it is a checkout of `sha`, clean, its stderr passed on, with `{target}` and `{timings}` filled here;
 *  undefined where it is not, and the plan runs in a container. A container's start, cold on a new machine, was 61 of
 *  the 70 seconds Dew's plan took. A bare repository has no checkout: the webhook driver fetches the commit into one, so
 *  no code of it runs where the deployment's bearer is (#33). */
export function localPlan({ repo, sha, command, target, timings, env, deadlineAt }: LocalPlan): string | undefined {
  const here = (args: readonly string[]) => git(repo, args).toString().trim();

  if (here(['rev-parse', '--is-inside-work-tree']) !== 'true' || here(['rev-parse', 'HEAD']) !== sha || here(['status', '--porcelain']) !== '') return undefined;
  const scratch = mkdtempSync(join(tmpdir(), 'armada-plan-'));

  try {
    writeFileSync(join(scratch, TIMINGS_FILE), JSON.stringify(timings));
    const argv = command.map((word) => word.replaceAll('{target}', String(target)).replaceAll('{timings}', join(scratch, TIMINGS_FILE)));
    const filled = Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value.replaceAll('{workdir}', repo)]));
    const left = deadlineAt === undefined ? undefined : remainingDeadline(deadlineAt);

    if (left === null) throw new Error(PASSED('plan'));
    const ran = Bun.spawnSync(argv, { cwd: repo, env: { ...process.env, ...filled }, stdout: 'pipe', stderr: 'pipe', timeout: left === undefined ? undefined : left * 1000, killSignal: 'SIGKILL' });

    if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw new Error('CiDeadlineExceeded: the local plan passed the CI run\'s deadline');

    if (ran.exitCode !== 0) throw new Error(`the plan exited ${String(ran.exitCode)}: ${ran.stderr.toString().slice(-2000)}`);

    // What it said besides its plan is the run's to show, as a plan job's log shows a container's (Dew's plan states
    // there why each row it did not reuse was not).
    process.stderr.write(ran.stderr);

    return ran.stdout.toString();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

const clock = (ms: number): string => `${String(Math.floor(ms / 60_000))}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

/** A followed job's interruption: the cancel it started, which the CLI's exit waits on. */
interface Interruption {
  cancelling: Promise<never> | null;
}

/** A job the CLI follows: its id, once its creation answers, and its cancel. */
interface Followed {
  readonly id: Promise<string>;
  cancel(): Promise<void>;
}

/** Cancels each of `jobs` that was created, saying which and why, and saying any a cancel did not reach, whose
 *  containers then run on to their deadline. */
async function cancelEach(jobs: readonly Followed[], why: string): Promise<void> {
  await Promise.all(jobs.map(async (job) => {
    const [created] = await Promise.allSettled([job.id]);

    if (created.status === 'rejected') return;
    console.error(`armada: ${why}: cancelling job ${created.value}`);

    try {
      await job.cancel();
    } catch (cause) {
      console.error(`armada: cancelling job ${created.value} failed: ${errorOf({ cause }).message}`);
    }
  }));
}

/** `body`, while it follows `jobs`: interrupting the CLI (Ctrl-C, or a CI job cancelled) cancels every one of them,
 *  rather than leaving their containers to run for an answer nobody reads, and exits 2 once all are cancelled. `jobs`
 *  is read when the interrupt comes, so a body that starts jobs adds each as it starts it, its creation still in
 *  flight; one whose creation failed has nothing to cancel. */
export async function cancelOnInterrupt<T>(jobs: readonly Followed[], body: () => Promise<T>): Promise<T> {
  // Once interrupted, the cancel's end is the CLI's: a job that finishes meanwhile does not answer for it. Held in an
  // object the handler sets, so the read after `body` is not narrowed to the null it starts as.
  const interruption: Interruption = { cancelling: null };

  const cancel = async (signal: NodeJS.Signals): Promise<never> => {
    await cancelEach(jobs, signal);
    process.exit(2);
  };

  const interrupted = (signal: NodeJS.Signals): void => {
    interruption.cancelling ??= cancel(signal);
  };

  // Held until `body` ends: a second signal while the cancel is answered (`timeout` forwards its group's SIGTERM to
  // the CLI under it) is the same interrupt, which `??=` keeps one, never the default that ends the CLI mid-cancel.
  process.on('SIGINT', interrupted).on('SIGTERM', interrupted);

  try {
    const result = await body();

    if (interruption.cancelling !== null) return await interruption.cancelling;

    return result;
  } finally {
    process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
  }
}

/** A result's word by its exit: green, RED with the exit code, or FAILED with why it never finished. */
function exitWord(result: Result<Json, string | null>): string {
  switch (result.kind) {
    case 'ok': return 'green';
    case 'lost':
    case 'cancelled': return `FAILED: ${result.reason.slice(-300)}`;
    case 'error':
    case 'timeout': return `RED (exit ${String(result.meta.exitCode)}${endedBy(result.meta)})`;
  }
}

/** What ended a task beside its own exit, as its runner saw it (`terminationOf`), for its exit's word. */
function endedBy(meta: Meta): string {
  const termination = terminationOf(meta);

  return termination === undefined ? '' : `, ${termination}`;
}

/** How a task's runner saw it end where it did not exit on its own: the kernel's kill for want of memory, else the
 *  signal a shell's exit code above 128 says killed it, else no exit recorded at all (the worker's -1, its wrapper
 *  gone); undefined for an exit of its own. Its exit's word (`endedBy`) and its judge's evidence (`childEvidence`:
 *  a verdict it wrote before such an end cannot say how it ended) read it alike. */
function terminationOf({ exitCode, oomKilled }: Meta): string | undefined {
  if (oomKilled === true) return 'killed by the kernel for want of memory';

  if (exitCode > 128 && exitCode < 128 + 65) return `killed by signal ${String(exitCode - 128)}`;

  return exitCode < 0 ? 'ended with no exit recorded' : undefined;
}

/** The last lines of what failed map tasks said, each named (`MAP_TAIL_LINES` a task, the first `TAILS` that said
 *  anything), for their judge's red row: a map task's failure is attributed from its run's report alone (Dew's
 *  base/kernels, 2026-11-09: a map task "exited 1 after 437 s", its judge's row naming nothing more). A lost or
 *  cancelled task's tail is its reason, which `exitWord` says already. */
function tailsOf(failed: readonly (readonly [string, Result<Json, string | null> | undefined])[]): string {
  return failed.flatMap(([name, result]) => {
    const tail = result === undefined || result.kind === 'ok' || result.kind === 'lost' || result.kind === 'cancelled' ? '' : result.meta.tail.trimEnd();

    return tail === '' ? [] : [`${name} said, last:\n${tail.split('\n').slice(-MAP_TAIL_LINES).map((line) => `  | ${line.slice(0, 300)}`).join('\n')}`];
  }).slice(0, TAILS).join('\n');
}

/** Why a judge is red without judging, and its map tasks that did not pass (none where its second judgement still
 *  asks for more). */
interface Unjudged {
  readonly why: string;
  readonly failed: readonly number[];
}

/** A red row's evidence fields as Dew's tasks write them (natives.py's `Capture.evidence`, ci.py's rows), read off a
 *  map task's row where they parse (`childEvidence`); a verdict's rows are otherwise read loose. */
const RowEvidenceSchema = v.looseObject({
  capture: v.optional(v.string()),
  natives: v.optional(v.string()),
  signal: v.optional(v.union([v.string(), v.number()])),
  peak: v.optional(v.number()),
});

/** Whether `path` under a task's extracted directory `dir` is a regular file inside it: no link, none outside, and
 *  none gone (ENOENT); any other failure to read it is thrown. */
function keptFile(dir: string, path: string): boolean {
  const full = join(dir, path);

  try {
    return lstatSync(full).isFile() && realpathSync(full).startsWith(`${realpathSync(dir)}${sep}`);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return false;

    throw cause;
  }
}

/** What a judge's red row says of the evidence its map tasks that did not pass kept (`childEvidence`). */
interface JudgeEvidence {
  readonly capture: string | undefined;
  readonly natives: string | undefined;
  readonly signal: string | undefined;
  readonly peak: number | undefined;
  readonly artifacts: readonly string[];
}

/** "read" where every word of its map tasks' rows says their native stacks were read, else "unread". */
function nativesWord(words: readonly string[]): string {
  return words.every((word) => word === 'read') ? 'read' : 'unread';
}

/** The evidence files a judge's answer keeps, null where none. */
function keptOf(paths: readonly string[]): ReadonlySet<string> | null {
  return paths.length === 0 ? null : new Set(paths);
}

/** A judge's red row, `name`'s, saying `why`, with the evidence its map tasks kept: each field where they said it. */
function judgeRow(name: string, why: string, evidence: JudgeEvidence): VerdictRow {
  const row: VerdictRow = { name, exitCode: 1, seconds: 0, output: why };

  if (evidence.capture !== undefined) row['capture'] = evidence.capture;

  if (evidence.natives !== undefined) row['natives'] = evidence.natives;

  if (evidence.signal !== undefined) row['signal'] = evidence.signal;

  if (evidence.peak !== undefined) row['peak'] = evidence.peak;

  if (evidence.artifacts.length > 0) row.artifacts = [...evidence.artifacts];

  return row;
}

/** The lines of a failed map task's output its judge's row keeps (`tailsOf`). */
const MAP_TAIL_LINES = 20;

/** The failed map tasks whose output a judge's row keeps, the first that said anything (`tailsOf`). */
const TAILS = 5;

/** A command template's argv for one item: `{item}`, an object item's scalar keys, `{index}`, `{out}`, `{files}`,
 *  `{inputs}`, `{artifacts}`, `{workdir}` and `{commit}` filled; any other placeholder is an error, never an empty string. */
export function argvOf(template: readonly string[], recipe: Recipe): (item: Json, at: { readonly index: number }) => string[] {
  const fixed = { out: OUT_PATH, files: FILES_DIR, inputs: INPUTS_DIR, artifacts: ARTIFACTS_PATH, workdir: workdirOf(recipe), commit: recipe.commit?.sha ?? '' };

  return (item, { index }) => template.map((word) => fill(word, { ...itemValues(item, index), ...fixed }));
}

/** How a followed job is said: each task's name, the words for its outcome, and where each line goes. */
interface Following<O> {
  readonly name: (index: number) => string;
  readonly say: (result: Result<Json, O>) => Promise<string> | string;
  readonly note: (line: string) => void;
}

/** Follows a job to its end, saying each phase once, a status it cannot read once, and each outcome as it lands. Its
 *  caller cancels it on an interrupt (`cancelOnInterrupt`). */
async function follow<O extends string | null>(job: Job<Json, O>, began: number, { name, say, note }: Following<O>): Promise<Result<Json, O>[]> {
  const results: Result<Json, O>[] = [];
  let said = '';
  let polled: Promise<void> | null = null;

  const poll = async (): Promise<void> => {
    let line: string;

    try {
      const status = await job.status();

      line = status.phase === 'preparing' ? `preparing environment ${status.key.slice(0, 12)}` : status.phase;
    } catch (cause) {
      line = `its status is not answering: ${errorOf({ cause }).message}`;
    }

    if (line === said) return;
    said = line;
    note(`${clock(Date.now() - began).padStart(6)}  ${line}`);
  };

  const watcher = setInterval(() => { polled ??= poll().finally(() => { polled = null; }); }, 3_000);

  try {
    for await (const result of job) {
      results.push(result);
      const alone = result.meta.aloneAfter === undefined ? '' : ` alone, after it failed beside other tasks (${result.meta.aloneAfter}),`;

      note(`${clock(Date.now() - began).padStart(6)}  ${name(result.index).padEnd(14)} ${await say(result)}${alone} in ${clock(result.meta.seconds * 1000)} on ${result.meta.container}`);

      if (result.meta.artifactsLost !== undefined) note(`        ${name(result.index)} kept no artifacts: ${result.meta.artifactsLost}`);
    }

    return results;
  } finally {
    clearInterval(watcher);
  }
}

/** `archive`, a task's stored tar.gz, extracted under `dir` with the system tar: a member that is absolute or climbs
 *  out of `dir` is refused, so a task's archive cannot write outside where it lands. The members' relative paths,
 *  directories out. */
export function extractTar(archive: Uint8Array, dir: string): string[] {
  const listed = Bun.spawnSync(['tar', '-tzf', '-'], { stdin: archive, stdout: 'pipe', stderr: 'pipe' });

  if (listed.exitCode !== 0) throw new Error(`listing the artifacts: ${listed.stderr.toString().trim()}`);
  const members = listed.stdout.toString().split('\n').map((member) => member.startsWith('./') ? member.slice(2) : member).filter((member) => member !== '');

  for (const member of members) {
    if (member.startsWith('/') || member.split('/').includes('..')) throw new Error(`the artifacts hold ${member}, which escapes ${dir}`);
  }

  mkdirSync(dir, { recursive: true });
  const ran = Bun.spawnSync(['tar', '-xzf', '-', '-C', dir], { stdin: archive, stdout: 'pipe', stderr: 'pipe' });

  if (ran.exitCode !== 0) throw new Error(`extracting the artifacts: ${ran.stderr.toString().trim()}`);

  return members.filter((member) => !member.endsWith('/'));
}

/** Each red row, with the end of its output and its evidence, then each row green only alone. */
function printRows(rows: readonly VerdictRow[], evidence: ReadonlyMap<VerdictRow, string>, note: (line: string) => void = console.log): void {
  for (const row of rows.filter((each) => each.exitCode !== 0)) {
    note(`\nRED  ${rowName(row)}  (exit ${String(row.exitCode)}, ${seconds(row.seconds * 1000)})`);
    note(row.output.split('\n').slice(-TAIL_LINES).map((line) => `  | ${line}`).join('\n'));
    const dir = evidence.get(row);

    if (dir !== undefined) for (const path of row.artifacts ?? []) note(`  evidence: ${join(dir, path)}`);
  }

  // A row green only alone may hide a race the packed run met: it is named, though it grades green.
  for (const row of rows.filter((each) => each.exitCode === 0 && each.aloneAfter !== undefined)) note(`ALONE  ${rowName(row)}: green alone, after it failed beside other tasks (${row.aloneAfter ?? ''})`);
}

/** The verdict `armada run` stored for a commit: 0 when every row is green, 1 when a row is red, and 2 when the commit
 *  has none. `json` prints the verdict file itself, `{sha, part, rows}`, or `null` for none, so a caller tells none
 *  from an error, which exits 2 too. */
export async function verdictCI(armada: Armada, target: string, json: boolean): Promise<number> {
  const { sha, repo } = resolveCommit(target);
  const config = parseConfig(git(repo, ['show', `${sha}:${CONFIG_FILE}`]).toString());
  const answer = await armada.call(`/verdicts/${config.name}/${sha}`);

  if (answer.status === 404) {
    if (json) console.log('null');
    console.error(`${config.name} ${sha} has no verdict; armada run ${sha.slice(0, 12)} grades one`);

    return 2;
  }

  const text = await answer.text();
  const { rows } = v.parse(VerdictFileSchema, JSON.parse(text));
  const reds = rows.filter((row) => row.exitCode !== 0);

  if (json) console.log(text);
  else {
    printRows(rows, new Map());
    console.log(`${reds.length === 0 ? 'PASS' : 'FAIL'}: ${greenOf(rows)}, ${config.name} ${sha}`);
  }

  return reds.length === 0 ? 0 : 1;
}

/** What runs a command on a commit: its recipe, the env and tmpfs its `.armada.json` names, and the CPUs it pins its
 *  tasks to (`task.cpu`), where it pins any: a map over the commit runs on them as its CI's tasks do. */
interface OnCommit {
  readonly recipe: Recipe;
  readonly env: Readonly<Record<string, string>>;
  readonly tmpfs: readonly string[];
  readonly cpu: readonly Cpu[] | undefined;
}

/** A run's container size: the config's, or with `auto` the smallest the last runs' usage fits, medium until a run has
 *  measured its tasks. */
function sizeOf(config: Config, timings: Timings): Size {
  if (config.size !== 'auto') return config.size;

  return timings.usage === null || timings.usage === undefined ? 'medium' : fitSize(timings.usage);
}

/** A commit and its `.armada.json`: its environment at `sized`, else at its run's size, its job fields, and the upload
 *  of its pack, which sends nothing when the runner has it. */
async function commitOf(armada: Armada, target: string, sized?: Size, cpu?: readonly Cpu[]) {
  const { sha, repo } = resolveCommit(target);
  const config = parseConfig(git(repo, ['show', `${sha}:${CONFIG_FILE}`]).toString());
  const timings = v.parse(TimingsSchema, await (await armada.call(`/timings/${config.name}`)).json());
  const base = sized ?? sizeOf(config, timings);
  const of = async (name: string | undefined, size = base) => await prepared(armada, { repo, sha, config, size, name, cpu });

  return { sha, repo, config, timings, base, of, ...await of(undefined) };
}

/** One of the commit's environments, the project's or one `environments` names: its key and base as the deployment
 *  resolves them, its job fields, and the upload of its pack against that base, which sends nothing when the runner has
 *  it. */
async function prepared(armada: Armada, { repo, sha, config, size, name, cpu = config.task.cpu }: { readonly repo: string; readonly sha: string; readonly config: Config; readonly size: Size; readonly name: string | undefined; readonly cpu?: readonly Cpu[] | undefined }) {
  const environment = environmentOf(config, name);
  // The recipe, its scripts read from the commit as text.
  const text = (path: string | undefined) => path === undefined ? '' : git(repo, ['show', `${sha}:${path}`]).toString();

  const recipe: Omit<Recipe, 'commit'> = {
    base: environment.base, setup: text(environment.setup), install: text(environment.install),
    size, repo: { project: config.name, checkout: checkoutOf(config), history: config.history, manifest: manifestOf(repo, sha, environment) },
  };

  // Its jobs' pin (the command line's over the project's), so an environment snapshot taken off it is packed against
  // from the root (environments.ts `base`).
  const resolved = await armada.resolve(recipe, cpu);
  const base = packBase(repo, resolved.base);
  const commit = { sha, base, packer: PACKER, shallow: shallowOf(repo, sha, config.history) };
  const spec: OnCommit = { recipe: { ...recipe, commit }, env: config.env, tmpfs: config.tmpfs, cpu };

  return { environment: resolved, spec, upload: async () => await uploadPack(armada, config.name, commit, async (file, held) => { await packTo(repo, { sha, base, history: config.history }, file, held); }) };
}

/** A commit's job fields at `size`, else at its run's size, its pack uploaded against that environment's base: a job
 *  resized after its environment was resolved packs against another environment's base, which its own never had. */
export async function onCommit(armada: Armada, target: string, size?: Size, cpu?: readonly Cpu[]): Promise<OnCommit> {
  const commit = await commitOf(armada, target, size, cpu);

  await commit.upload();

  return commit.spec;
}

/** The containers each of a run's environments' task jobs runs on, all at once within the pool: each on at least its
 *  widest gang (and 1), and the rest of the pool given, a container at a time up to what each can use, to the job
 *  that would finish last (`finishOn` its lanes, a gang's ranks at once), so the run's last job finishes soonest:
 *  shared by their seconds, a job of a few long tasks took one container beside a suite of many short ones and ran
 *  them in turn past the suite's end (train 410's 8 large tasks, 9 minutes). Where any task has no estimate, the
 *  rest goes in proportion to their tasks' count, D'Hondt. One job gets the pool as `lanesFor` would. When more than
 *  one job's widest gangs together pass the pool, how many containers they need instead. */
export function sharesFor(pool: number, slots: number, groups: readonly { readonly estimates: readonly (number | undefined)[]; readonly ranks: readonly number[]; readonly slots?: number }[]): number[] | { readonly need: number } {
  const known = groups.every(({ estimates }) => estimates.every((estimate) => estimate !== undefined));

  const sized = groups.map(({ estimates, ranks, slots: held = slots }) => {
    const widest = Math.max(1, ...ranks);
    const least = Math.min(pool, widest);
    const total = ranks.reduce((sum, each) => sum + each, 0);
    const queue = queueOf(estimates.map((estimate) => estimate ?? 0), ranks);

    // With its estimates known, a job takes no more containers than finish it as soon as all it could hold would
    // (`poolFor` within the pool's lanes, as `lanesFor` sizes it after): those past them shorten another job instead
    // (train 757: a job one long task held to its time took 562 containers and used 122, the other ran out its
    // deadline on 125). A fresh job's container holds one slot (`JobSpec.fresh`), its `slots` here.
    const useful = known
      ? Math.ceil(poolFor(estimates.map((estimate) => estimate ?? 0), Math.min(total, pool * held), ranks) / held)
      : Math.ceil(total / held);

    return { widest, least, most: Math.max(least, useful), total, queue, slots: held };
  });

  const need = sized.reduce((sum, job) => sum + job.widest, 0);

  // One job's gang past the pool is the Worker's to refuse, by name, as in a run of one environment.
  if (sized.length > 1 && need > pool) return { need };
  const shares = sized.map((job) => job.least);

  // Each job's rank for the next container: known, when it would finish on what it holds; else its tasks' count for
  // each container it would then hold.
  const rank = (at: number): number => {
    const job = sized[at];
    const held = shares[at] ?? 0;

    if (job === undefined) return 0;

    return known ? finishOn(job.queue, held * job.slots) : job.total / (held + 1);
  };

  const ranks = sized.map((_, at) => rank(at));

  for (let left = pool - shares.reduce((sum, each) => sum + each, 0); left > 0; left -= 1) {
    const next = sized.reduce((best, job, at) => (shares[at] ?? job.least) < job.most && (best < 0 || (ranks[at] ?? 0) > (ranks[best] ?? 0)) ? at : best, -1);

    if (next < 0) break;
    shares[next] = (shares[next] ?? 0) + 1;
    ranks[next] = rank(next);
  }

  return shares;
}

/** A run's task jobs' summaries as one: its counts and containers summed, its times the longest. One job's is its own. */
function together(summaries: readonly Summary[]): Summary {
  const [only] = summaries;

  if (only !== undefined && summaries.length === 1) return only;
  const sum = (field: 'tasks' | 'green' | 'red' | 'failed' | 'vessels') => summaries.reduce((total, summary) => total + summary[field], 0);
  const mapMs = Math.max(0, ...summaries.map((summary) => summary.mapMs));
  const done = sum('green') + sum('red') + sum('failed');

  return {
    tasks: sum('tasks'), green: sum('green'), red: sum('red'), failed: sum('failed'), wallMs: Math.max(0, ...summaries.map((summary) => summary.wallMs)), mapMs, vessels: sum('vessels'),
    bootMs: summaries.flatMap((summary) => summary.bootMs).toSorted((left, right) => left - right), boots: summaries.flatMap((summary) => summary.boots),
    tasksPerSecond: mapMs > 0 ? done / (mapMs / 1000) : 0,
  };
}

/** A task's seconds: its plan entry's `weight`, else the last runs' medians of the rows it names, or of the task. */
function estimateOf(entry: PlanEntry, name: string, timings: Timings): number | undefined {
  const rows = entry.rows?.map((row) => timings.rows[expectedOf(row).name]) ?? [timings.rows[name]];

  return entry.weight ?? (rows.every((estimate) => estimate !== undefined) ? rows.reduce((sum, estimate) => sum + estimate, 0) : undefined);
}

/** How far past its tasks' estimates a container that runs more than one is planned to run: 88% of rows, and 89% of
 *  pairs of rows, ran within a quarter of their estimate (252,742 rows of armada's and Kinu's runs on this machine,
 *  2026-10-04 to 2026-10-12). */
const ESTIMATE_ERROR = 1.25;

/** A task's estimated seconds and its gang's ranks (1 for a task alone), which start together, a lane each. */
interface Sized {
  readonly duration: number;
  readonly ranks: number;
}

/** When tasks `queue`, longest first, finish on `pool` lanes (`listSchedule`, or `gangSchedule` where a gang's ranks
 *  start together): a lane that runs one task finishes at its estimate, one that runs more `ESTIMATE_ERROR` past their
 *  sum, and a gang wider than the lanes never. */
function finishOn(queue: readonly Sized[], pool: number): number {
  if (queue.some(({ ranks }) => ranks > pool)) return Number.POSITIVE_INFINITY;

  const releases = Array.from({ length: pool }, () => 0);

  const { lanes, loads } = queue.every(({ ranks }) => ranks === 1) ? listSchedule(queue.map(({ duration }) => duration), releases) : gangSchedule(queue, releases);

  return Math.max(0, ...loads.map((load, lane) => (lanes[lane]?.length ?? 0) > 1 ? load * ESTIMATE_ERROR : load));
}

/** Tasks of `estimates` seconds, a gang of `ranks` each (1 where none is given), longest first. */
function queueOf(estimates: readonly number[], ranks: readonly number[] = []): Sized[] {
  return estimates.map((duration, at) => ({ duration, ranks: ranks[at] ?? 1 })).toSorted((left, right) => right.duration - left.duration);
}

/** The fewest lanes, up to `most`, that finish these tasks (each a gang of its `ranks`), queued longest first, as soon
 *  as `most` would (`finishOn`). */
export function poolFor(estimates: readonly number[], most: number, ranks: readonly number[] = []): number {
  const queue = queueOf(estimates, ranks);
  const soonest = finishOn(queue, most);

  for (let pool = 1; pool < most; pool += 1) if (finishOn(queue, pool) <= soonest) return pool;

  return most;
}

/** A run's lanes and the containers that carry them: `poolFor` sizes the lanes, and each container carries `slots`
 *  of them. */
export function lanesFor(estimates: readonly (number | undefined)[], weights: readonly number[], containers: number, slots: number) {
  const most = Math.min(containers * slots, weights.reduce((sum, each) => sum + each, 0));
  // A gang's every rank takes a container at once: it weighs as many lanes, and the pool holds the widest it can.
  const widest = Math.min(most, Math.max(0, ...weights));

  const lanes = estimates.every((estimate) => estimate !== undefined)
    ? Math.max(widest, poolFor(estimates.map((estimate) => estimate ?? 0), most, weights))
    : most;

  return { lanes, pool: Math.max(widest, Math.ceil(lanes / slots)) };
}

/** What `armada run` was asked: its label, the plan's narrowing args, its own secrets, and whether it answers as JSON. */
export interface RunOptions {
  /** The whole run's bound in seconds; the commit's config (1800 by default) when absent. */
  readonly deadline?: number;
  /** When, in seconds since the epoch, whoever runs it needs its answer: the run, every wave of it, ends by then. */
  readonly by?: number;
  /** The most containers the run takes at once, within the commit's config `pool`: a run beside others on one
   *  deployment, bounded so they share its fleet. What it runs, and so its verdict, is the commit's either way. */
  readonly pool?: number;
  /** The priority of each of the run's jobs at the fleet (`MapOptions.priority`): a land queue's run goes first. */
  readonly priority?: number;
  readonly label: string;
  readonly planArgs: readonly string[];
  readonly secrets: readonly string[];
  readonly json: boolean;
  /** The bounds on the run records under `~/.local/state/armada/runs`, which every run that wrote a report ends by pruning to. */
  readonly retention: Bounds;
}

/** A failed task's verdict file, which it may have written before it failed, as text; null when it wrote none. */
async function verdictText(job: Job<Json, string | null>, index: number): Promise<string | null> {
  const written = await job.output(index);

  return written === null ? null : new TextDecoder().decode(written);
}

/** A task's rows: none for a task that never finished, its verdict file's (`verdict`, null for none it can be graded
 *  by) when the config grades by verdict, else one row of its own exit. */
function rowsOf(result: Result<Json, string | null> | undefined, name: string, verdict: VerdictRow[] | null | undefined): VerdictRow[] | null {
  if (result === undefined || result.kind === 'lost' || result.kind === 'cancelled') return null;
  const rows = verdict === undefined ? [{ name, exitCode: result.meta.exitCode, seconds: result.meta.seconds, output: result.meta.tail }] : verdict;
  const { aloneAfter, host } = result.meta;

  // Each row says the host its task ran on (#40), and, where its task ran again alone after failing beside others, how
  // the packed run ended (#38).
  return rows?.map((row) => ({ ...row, aloneAfter, host })) ?? null;
}

/** What `armada run --json` prints when it ends: one object, whose `graded` is what its exit code says. */
interface RunResult {
  readonly sha: string;
  readonly planJob: string | null;
  /** The task job, or the first of a run of more than one environment, which `jobs` names each of. */
  readonly job: string | null;
  readonly jobs?: readonly string[];
  readonly report: string | null;
  readonly graded: 'pass' | 'fail' | 'not graded';
  readonly problems: readonly string[];
  readonly rows: readonly VerdictRow[];
}

const EXITS = { pass: 0, fail: 1, 'not graded': 2 } as const;

/** What a run's report file holds beside its commit: written for every run that knows its commit, graded or not. */
interface Report {
  readonly planJob: string;
  readonly job: string | null;
  readonly graded: RunResult['graded'];
  readonly status: JobStatus | null;
  readonly summary: Summary | null;
  readonly problems: readonly string[];
  readonly rows: readonly VerdictRow[];
  /** Each task's extracted artifacts, by the task's index in the plan. */
  readonly artifacts: Readonly<Record<string, string>>;
  /** Each environment's task job and its status, in a run of more than one (#31); `job` and `status` are the first's. */
  readonly jobs?: readonly { readonly environment: string; readonly job: string; readonly status: JobStatus }[];
}

/** `armada run`: progress as it goes, and with `json` one {@link RunResult} on stdout at the end, the progress then on
 *  stderr. Exits 0 when every row is green, 1 when one is red, and 2 when the run cannot be graded. */
export async function runCI(armada: Armada, target: string, options: RunOptions): Promise<number> {
  const note = (line: string) => { (options.json ? console.error : console.log)(line); };

  const result = await runGraded(armada, target, options, note);

  if (options.json) console.log(JSON.stringify(result));

  // After the verdict is out, so a prune never holds a reader of it up; its failure is said, never the run's.
  if (result.report !== null) {
    try {
      const pruned = await retainRuns(options.retention);

      if (pruned !== null && pruned.removed.length > 0) note(describeSummary(pruned, false));
    } catch (cause) {
      note(`the run records were not pruned: ${errorOf({ cause }).message}`);
    }
  }

  return EXITS[result.graded];
}

/** `planArgs` narrow the run: they follow the plan command (a tier, a few files), and the verdict of a narrowed run is
 *  printed and reported but never stored as the commit's. */
async function runGraded(armada: Armada, target: string, { deadline, by, pool: bound, priority, label, planArgs, secrets }: RunOptions, note: (line: string) => void): Promise<RunResult> {
  const began = Date.now();
  const { sha, repo, config, timings, base, environment, spec, upload, of } = await commitOf(armada, target);
  // Its one end, by which every wave ends, never past when its caller needs the answer (`by`): a later wave (judges',
  // later map tasks') starts as its inputs are ready and gets what remains of it.
  const byAt = by === undefined ? undefined : by * 1000;
  const deadlineAt = Math.min(began + (deadline ?? config.deadline) * 1000, byAt ?? Infinity);

  note(`${config.name} ${sha}, environment ${environment.key.slice(0, 12)}${environment.base === 'root' ? ' (to prepare)' : ''}`);

  if (config.size === 'auto') {
    note(`size ${spec.recipe.size}${timings.usage === null || timings.usage === undefined ? ', until a run has measured its tasks' : `: the last runs' tasks used at most ${describeUsage(timings.usage)}`}`);
  }

  const uploaded = await upload();

  if (uploaded !== null) note(`uploaded its pack, ${(uploaded / 1e6).toFixed(1)} MB`);
  const placed = (word: string) => word.replaceAll('{target}', String(config.target)).replaceAll('{timings}', `{files}/${TIMINGS_FILE}`);
  // Each job ends with this run, however it ends: its lease lapses once this process has gone (#50).
  const options = { env: spec.env, tmpfs: spec.tmpfs, files: { [TIMINGS_FILE]: JSON.stringify(timings) }, label, armada, slots: config.task.slots, mode: config.task.mode, lease: true, priority };

  let planId = 'local';
  // The plan's job, when it ran in a container: an ungraded run reports its status.
  let planJob: Job<Json, string> | null = null;
  let printed: string;

  /** Writes the report, named by the task job, or by the plan when no task job started, and says where. */
  const writeReport = (contents: Report): string => {
    const path = join(RUNS, `${config.name}-${contents.job ?? (planId === 'local' ? `local-${String(began)}` : planId)}.json`);
    const { rows, ...rest } = contents;

    mkdirSync(RUNS, { recursive: true });
    writeFileSync(path, JSON.stringify({ sha, ...rest, verdicts: { sha, part: 'all', rows } }, null, 2));

    return path;
  };

  /** A run that ended before it had tasks to grade: its plan failed, or printed no plan. */
  const ungraded = async (problem: string): Promise<RunResult> => {
    const report = writeReport({ planJob: planId, job: null, graded: 'not graded', status: planJob === null ? null : await planJob.status(), summary: null, problems: [problem], rows: [], artifacts: {} });

    note(`\nNOT GRADED: ${problem}`);
    note(`report: ${report}`);

    return { sha, planJob: planId, job: null, report, graded: 'not graded', problems: [problem], rows: [] };
  };

  let here: string | undefined;

  try {
    here = config.plan.local ? localPlan({ repo, sha, command: [...config.plan.command, ...planArgs], target: config.target, timings, env: config.env, deadlineAt }) : undefined;
  } catch (cause) {
    return await ungraded(`the plan command failed here: ${errorOf({ cause }).message}`);
  }

  // The plan's own usage, which a container's plan reports and a local one does not.
  const planRun: { readonly meta: Parameters<typeof usageOf>[0][number] }[] = [];

  if (here === undefined) {
    // The plan's stdout is its output; its stderr stays in its log.
    const planDeadline = remainingDeadline(deadlineAt);

    if (planDeadline === null) return await ungraded(PASSED('plan job'));
    const planTask = commandTask(spec.recipe, argvOf(['sh', '-c', '"$@" > "$0"', '{out}', ...config.plan.command.map(placed), ...planArgs], spec.recipe), { output: 'text', timeout: Math.min(900, planDeadline) });
    const remote = planTask.stream([{}], { ...options, deadline: planDeadline, pool: 1 });

    planJob = remote;

    const [planned] = await cancelOnInterrupt([remote], async () => {
      planId = await remote.id;
      note(`plan job ${planId}`);

      return await follow(remote, began, { name: () => 'plan', say: exitWord, note });
    });

    if (planned?.kind !== 'ok') return await ungraded(`the plan command did not print a plan\n${planned === undefined ? (await remote.status()).problems.join('\n') : planned.meta.tail}`);

    printed = planned.value;
    planRun.push(planned);
  } else {
    note(`plan run here, on this checkout of ${sha.slice(0, 12)}`);
    printed = here;
  }

  const printedPlan = v.safeParse(PlanSchema, jsonOf(printed));

  if (!printedPlan.success) return await ungraded(`the plan printed no plan: ${v.summarize(printedPlan.issues)}`);
  const plan = printedPlan.output;
  const names = plan.include.map((entry, index) => taskName(entry, config.task.name, index));
  const nameOf = (index: number) => names[index] ?? String(index);
  const slots = config.task.slots;
  // The environments the plan's entries name: each runs its entries in a task job of its own (#31).
  const named = [...new Set(plan.include.flatMap((entry) => entry.environment === undefined ? [] : [entry.environment]))];
  const unknown = named.filter((name) => !Object.hasOwn(config.environments, name));

  if (unknown.length > 0) return await ungraded(`the plan names ${unknown.join(', ')} as an environment, which .armada.json's environments do not`);

  // Each rank of a gang takes a container at once, so the ranks count toward the lanes the pool carries; a gang that
  // is no whole number counts as one, for the Worker to refuse it by name.
  const ranks = plan.include.map((entry) => {
    const gang = gangOf(entry);

    return Number.isInteger(gang) && gang > 0 ? gang : 1;
  });

  const estimates = plan.include.map((entry, index) => estimateOf(entry, nameOf(index), timings));
  // A judge waits on the map tasks its entry names (`after`), runs once they have all passed, and reads their artifacts.
  // It alone is graded: the map tasks count only as its inputs (#65).
  const judges = new Set(plan.include.flatMap((entry, index) => entry.after === undefined ? [] : [index]));
  // The map tasks run only where their judge asks for them (`later`).
  const later = new Set(plan.include.flatMap((entry, index) => entry.later === true && !judges.has(index) ? [index] : []));
  const mapsOf = plan.include.map((entry) => (entry.after ?? []).flatMap((name) => names.flatMap((each, index) => each === name && !judges.has(index) ? [index] : [])));
  const waiting = plan.include.flatMap((entry, index) => (entry.after ?? []).filter((name) => !names.some((each, at) => each === name && !judges.has(at))).map((name) => `${nameOf(index)} on ${name}`));

  if (waiting.length > 0) return await ungraded(`the plan's judges wait on tasks it has no map entry of: ${waiting.join(', ')}`);
  const maps = new Set(mapsOf.flat());

  // Each entry's size: its own, else its run's; under auto, a size up from its run's, as far as large, where its own
  // last runs used more (#64). A light task never goes down: packing shares a container among light tasks.
  const sizes = plan.include.map((entry, index) => {
    const used = timings.tasks[nameOf(index)];

    return entry.size ?? (config.size === 'auto' && used !== undefined ? fitSize(used, { from: base, to: 'large' }) : base);
  });

  const containers = Math.min(config.pool, bound ?? config.pool);
  // The containers the first wave's jobs that run beside the judges hold, by job id (`tasked`): the rest of the pool
  // is the judges'.
  const tail = new Map<string, number>();

  /** The containers each of `wave`'s jobs takes, all at once within the pool, less what the first wave's tail holds, or
   *  how many they need for it. */
  // A wave's group is a group (its `fresh` said) or a launch's, named by its place among the groups (`at`); a fresh
  // job's container holds one slot (`JobSpec.fresh`).
  const sharesOf = (wave: readonly { readonly indexes: readonly number[]; readonly fresh?: boolean; readonly at?: number }[]) => sharesFor(containers - [...tail.values()].reduce((sum, each) => sum + each, 0), slots, wave.map(({ indexes, fresh, at }) => ({
    estimates: indexes.map((index) => estimates[index]), ranks: indexes.map((index) => ranks[index] ?? 1),
    slots: (fresh ?? (at === undefined ? false : groups[at]?.fresh ?? false)) ? 1 : slots,
  })));

  // The first wave's map tasks: its judges begin once these have all landed.
  const drawn = new Set([...maps].filter((map) => !later.has(map)));

  // The tasks first, then the judges; of each, the project's environment first, then each named one in the plan's order,
  // each size smallest first, by their entries' plan indexes: each runs in a task job of its own (#31, #64, #65).
  // Entries marked fresh run in fresh jobs of their own (`JobSpec.fresh`), beside the rest.
  // Later map tasks are groups of their own, which run only as far as their judges ask for them. The first wave's map
  // tasks are too where the pool holds their jobs beside the rest (`split`): a judge reads its map tasks' artifacts,
  // which the Worker admits from an ended job alone, so their own jobs end as they land, however long the first
  // wave's other tasks run.
  const grouped = (split: boolean) => [false, true].flatMap((judging) => (judging ? [{ asked: false, drawing: false }] : [{ asked: false, drawing: false }, { asked: false, drawing: true }, { asked: true, drawing: false }]).flatMap(({ asked, drawing }) => [undefined, ...named].flatMap((name) => SIZE_NAMES.flatMap((size) => [false, true].map((fresh) => ({
    name, size, judging, later: asked, drawing, fresh, indexes: plan.include.flatMap((entry, index) => judges.has(index) === judging && later.has(index) === asked && (split && drawn.has(index)) === drawing && entry.environment === name && sizes[index] === size && (entry.fresh === true) === fresh ? [index] : []),
  })))))).filter((group) => group.indexes.length > 0);

  const firstOf = (each: ReturnType<typeof grouped>) => each.filter((group) => !group.judging && !group.later);
  const groups = grouped(!('need' in sharesOf(firstOf(grouped(true)))));

  // How a group is said: its environment's name, and its size where that is not the run's.
  const labelOf = ({ name, size }: { readonly name: string | undefined; readonly size: Size }): string => [name, size === base ? undefined : size].filter((word) => word !== undefined).join(', ');
  // Its own secrets join the config's only for this run.
  const taskSecrets = [...new Set([...config.task.secrets, ...secrets])];

  // A base resolved before the plan, or before the uploads ended, may have been rebuilt or deleted since (#39). Every
  // environment is resolved again and its pack goes up; then each is resolved alone, with nothing between those
  // resolves and the jobs' start, as resolving counts as a use that keeps it until they open. One whose base moved is
  // packed again and the check repeats. Each before any task job starts: one that fails leaves none running.
  const owns = await Promise.all(groups.map(async ({ name, size }) => await of(name, size)));
  let built = owns.map((_, at) => at);

  for (;;) {
    await Promise.all(built.map(async (at) => {
      const sent = await owns[at]?.upload() ?? null;
      const said = labelOf(groups[at] ?? { name: undefined, size: base });

      if (sent !== null) note(`uploaded its pack${said === '' ? ' again' : ` for ${said}`}, ${(sent / 1e6).toFixed(1)} MB`);
    }));

    const moved = (await Promise.all(owns.map(async (own, at) => (await armada.resolve(own.spec.recipe, own.spec.cpu)).base === own.environment.base ? [] : [at]))).flat();

    if (moved.length === 0) break;

    if (remainingDeadline(deadlineAt) === null) return await ungraded(PASSED('task jobs'));

    for (const at of moved) {
      const group = groups[at];

      if (group !== undefined) owns[at] = await of(group.name, group.size);
    }

    built = moved;
  }

  for (const [at, group] of groups.entries()) {
    const own = owns[at];
    const said = labelOf(group);

    if (own !== undefined && said !== '') note(`environment ${said} ${own.environment.key.slice(0, 12)}${own.environment.base === 'root' ? ' (to prepare)' : ''}`);
  }

  // Each wave's jobs, one for each environment and size, run at once, so none of them waits on another's end, deadline or
  // cancel.
  for (const wave of [firstOf(groups), groups.filter((group) => group.judging), groups.filter((group) => group.later)]) {
    const shares = sharesOf(wave);

    if ('need' in shares) {
      return await ungraded(`the plan's ${String(wave.length)} task jobs, one for each environment and size, run at once and need ${String(shares.need)} containers for it, one each or their widest gang, past the pool of ${String(containers)}: raise pool in .armada.json, or the run's --pool`);
    }
  }

  // What is left of the run's deadline, read once for every task job, so all of them start or none does.
  const left = remainingDeadline(deadlineAt);

  if (left === null) return await ungraded(PASSED('task jobs'));

  /** Group `at`'s task job of its plan indexes `indexes`, started on `share` containers within `within` seconds of the
   *  run's deadline, which bound its tasks' timeout; a judges' job with the map tasks' artifacts it reads (`more`). */
  const start = ({ at, indexes }: { readonly at: number; readonly indexes: readonly number[] }, share: number, within: number, more: { readonly inputs?: readonly string[]; readonly taskInputs?: (index: number) => readonly string[]; readonly files?: Readonly<Record<string, string>> } = {}) => {
    const group = { ...groups[at] ?? { name: undefined, size: base, judging: false, later: false, drawing: false, fresh: false }, indexes };
    const own = owns[at] ?? { environment, spec };
    const groupRanks = group.indexes.map((index) => ranks[index] ?? 1);
    // A fresh job's container holds one slot (`JobSpec.fresh`).
    const held = group.fresh ? 1 : slots;
    const most = Math.min(share * held, groupRanks.reduce((sum, each) => sum + each, 0));
    const { lanes, pool } = lanesFor(group.indexes.map((index) => estimates[index]), groupRanks, share, held);
    const local = argvOf(config.task.command.map(placed), own.spec.recipe);
    // A task's `{index}` is its plan index, as in a run of one environment, not its place in its environment's job.
    const argv = (item: Json, { index }: { readonly index: number }) => local(item, { index: group.indexes[index] ?? index });

    // An entry with no weight of its own dispatches by its estimate.
    const entries = group.indexes.map((index) => {
      const entry = plan.include[index] ?? {};
      const estimate = estimates[index];

      return entry.weight === undefined && estimate !== undefined ? { ...entry, weight: estimate } : entry;
    });

    const taskOptions = { timeout: Math.min(config.task.timeout ?? within, within), speculative: config.task.speculative, fresh: group.fresh, hedge: config.task.hedge, secrets: taskSecrets };
    const jobOptions = { ...options, slots: held, deadline: within, pool, cpu: config.task.cpu, logs: config.task.logs, inputs: more.inputs, taskInputs: more.taskInputs, files: { ...options.files, ...more.files } };
    const job = config.task.verdict ? commandTask(own.spec.recipe, argv, { ...taskOptions, output: 'text' }).stream(entries, jobOptions) : commandTask(own.spec.recipe, argv, taskOptions).stream(entries, jobOptions);

    return { ...group, job, lanes, most, pool, tasks: entries.length };
  };

  // Each task's rows, by its plan index, read from its verdict file as its result lands, and graded as read: a task
  // that reports many rows exits 0 with red ones among them, so its exit alone would say green. Null for a file missing
  // or malformed.
  const verdicts = new Map<number, VerdictRow[] | null>();
  // The tasks that reported rows of their own: an entry that names none owns those, whatever their names (`keep`).
  const wrote = new Set<number>();

  /** A started job followed to its end: its results, by their plan indexes. */
  const followed = async ({ job, indexes }: { readonly job: Job<Json, string | null>; readonly indexes: readonly number[] }) => {
    const indexOf = (local: number): number => indexes[local] ?? local;

    const say = async (result: Result<Json, string | null>): Promise<string> => {
      if (!config.task.verdict || result.kind === 'lost' || result.kind === 'cancelled') return exitWord(result);
      const index = indexOf(result.index);
      // A task that exited nonzero may still have written its verdict, whose rows its exit then fails.
      const text = result.kind === 'ok' ? result.value : await verdictText(job, result.index);
      const parsed = text === null ? null : v.safeParse(VerdictFileSchema, jsonOf(text));
      // A task that failed before it wrote a verdict reported no row; one that exited 0 without a verdict is ungradable.
      const ungradable = result.meta.exitCode === 0 ? null : [];
      const reported = parsed?.success === true ? parsed.output.rows : ungradable;

      if (reported !== null && reported.length > 0) wrote.add(index);
      // Its exit as the config reads it: under its red exit (`task.redExit`), where it names one, never for a run its
      // timeout ended, whatever code that left.
      const exit = config.task.redExit === undefined || result.kind === 'timeout' ? result.meta : { ...result.meta, redExit: config.task.redExit };
      const rows = reported === null ? null : underExit(reported, exit, nameOf(index), plan.include[index]?.rows);

      verdicts.set(index, rows);

      if (rows === null) return `${exitWord(result)}, with no verdict it can be graded by`;
      // A row that asks for its judge's later map tasks (`more`) is no red: its judge judges again over them.
      const reds = rows.filter((row) => row.exitCode !== 0 && row.more !== true).map(rowName);
      const asks = rows.filter((row) => row.more === true).map(rowName);
      const listed = (shown: readonly string[]) => `${String(shown.length)} of ${String(rows.length)} rows (${shown.slice(0, 3).join(', ')}${shown.length > 3 ? ', …' : ''})`;

      if (reds.length > 0) return `RED: ${listed(reds)}`;

      return asks.length === 0 ? exitWord(result) : `asks for its later map tasks: ${listed(asks)}`;
    };

    const results = await follow(job, began, { name: (local) => nameOf(indexOf(local)), say, note });

    return results.map((result) => ({ ...result, index: indexOf(result.index) }));
  };

  // Every job started, its creation perhaps in flight, for an interrupt to cancel; and those started and followed.
  const started: Job<Json, string | null>[] = [];
  const jobs: { readonly name: string | undefined; readonly size: Size; readonly id: string; readonly job: Job<Json, string | null>; readonly indexes: readonly number[] }[] = [];

  // Why the run stopped starting jobs, once one could not be followed: a part of the run still going starts none after.
  let stopped: string | null = null;
  // A running job ending (`released`): a wave the rest of the pool cannot hold waits for one, then looks again.
  let freed: () => void = () => undefined;
  let tailFreed = new Promise<void>((resolve) => { freed = resolve; });

  // The keys under which each started job's containers are counted off the pool's rest (`tail`), one a job.
  let reserving = 0;

  /** Job `each`, started by `launch` (which counted its containers off the pool's rest under `each.held`: `tail`,
   *  `sharesOf`), followed to its end (`ending`), its containers given back as it ends, and any wave waiting for room
   *  woken (`tailFreed`): every job of the run holds what it took while it runs, so waves begun beside each other
   *  (a judges' job beside map jobs, two judges' jobs) never pass the pool. */
  const following = async (each: Parameters<typeof followed>[0] & { readonly held: string }) => {
    try {
      return await ending(each);
    } finally {
      released([each.held]);
    }
  };

  /** The containers held under `keys` given back to the pool's rest, and every wave waiting for room woken to look
   *  again, or to find the run stopped. */
  const released = (keys: readonly string[]) => {
    for (const key of keys) tail.delete(key);

    freed();
    tailFreed = new Promise<void>((resolve) => { freed = resolve; });
  };

  /** A job followed to its end, as `followed`; one that cannot be leaves the run without an answer and none started
   *  after. Its jobs are cancelled, but where the runner could not be reached through a read's outage (`Unreachable`):
   *  those are left to finish, each named, since a cancel would not reach it and its results stay readable
   *  (2026-11-16: a 35 s outage cancelled 3,580 tasks that ran on to green, the cancels unanswered). */
  const ending = async (each: Parameters<typeof followed>[0]) => {
    try {
      return await followed(each);
    } catch (cause) {
      stopped ??= 'a task job could not be followed';

      if (!(cause instanceof Unreachable)) {
        await cancelEach(started, stopped);
      } else {
        const ids = await Promise.allSettled(started.map(async (job) => await job.id));

        for (const id of ids) {
          if (id.status === 'fulfilled') console.error(`armada: ${stopped}: job ${id.value} left to finish; read it with \`armada status ${id.value}\``);
        }
      }

      throw cause;
    }
  };

  /** A wave's jobs (`what`), each a group's `indexes` given `more`, started at once within the seconds `within`
   *  gives as they start (null: none may): those started, or why one did not start, the others then cancelled. */
  const launch = async (groupsOf: readonly { readonly at: number; readonly indexes: readonly number[]; readonly more?: Parameters<typeof start>[3] }[], within: () => number | null, what: string): Promise<{ readonly refused: string } | { readonly these: (ReturnType<typeof start> & { readonly id: string; readonly held: string })[] }> => {
    let shares = sharesOf(groupsOf);
    let bounded = within();

    // A wave the pool's rest cannot hold waits for running jobs to end, each end a look again, then starts within its
    // bound as it stands then: what is left of the run's deadline (#37), or not at all.
    // Room for each job's widest gang among the containers no running job holds, or the wait goes on.
    const fits = () => groupsOf.reduce((sum, { indexes }) => sum + Math.max(1, ...indexes.map((index) => ranks[index] ?? 1)), 0)
      <= containers - [...tail.values()].reduce((sum, each) => sum + each, 0);

    while (('need' in shares || !fits()) && tail.size > 0 && stopped === null) {
      await tailFreed;
      shares = sharesOf(groupsOf);
      bounded = within();
    }

    if (stopped !== null) return { refused: stopped };

    if (bounded === null) return { refused: PASSED(what) };

    // Each job's containers counted off the pool's rest as it starts, before any other wave can look (`following`).
    const starting = groupsOf.map((each, place) => {
      const begun = start(each, 'need' in shares ? 1 : shares[place] ?? 1, bounded, each.more);
      const key = `held-${String(reserving++)}`;

      tail.set(key, begun.pool);

      return { ...begun, held: key };
    });

    started.push(...starting.map(({ job }) => job));
    const created = await Promise.allSettled(starting.map(async ({ job }) => await job.id));
    const refused = created.find((each) => each.status === 'rejected');

    // A job that did not start leaves the run ungraded, and the others, started with it and not yet followed, end.
    if (refused !== undefined) {
      stopped ??= 'a task job did not start';
      released(starting.map(({ held: key }) => key));
      await cancelEach(started, stopped);

      return { refused: errorOf({ cause: refused.reason }).message };
    }

    const these = starting.map((each, place) => ({ ...each, id: created[place]?.status === 'fulfilled' ? created[place].value : '' }));

    for (const each of these) {
      const said = labelOf(each);

      note(`${each.judging ? 'judges\' job' : 'task job'} ${each.id}${said === '' ? '' : ` (${said})`}: ${String(each.tasks)} tasks on ${String(each.pool)} containers${slots > 1 ? ` of ${String(slots)} slots` : ''}`
        + `${each.lanes < each.most ? `, which the plan's estimates say finish as soon as ${String(Math.ceil(each.most / slots))} would` : ''}`);
      jobs.push(each);
    }

    return { these };
  };

  /** A wave's jobs started (`launch`) and followed to their ends: their results, by their plan indexes; or why one did
   *  not start. */
  const wave = async (...args: Parameters<typeof launch>) => {
    const launched = await launch(...args);

    return 'refused' in launched ? launched : { landed: (await Promise.all(launched.these.map(following))).flat() };
  };

  // Why each judge whose map tasks did not all pass fails, and those of them that did not, by its plan index: its red
  // row carries their evidence (`childEvidence`).
  const unjudged = new Map<number, Unjudged>();

  /** The judges' part of a run, given the first wave's map tasks' jobs (`mapJobs`, each its results once it ends): each
   *  judge's judgements, its later map tasks between them where it asks for them; the results it landed, or why one of
   *  its jobs did not start. A judge's first judgement starts as the job that lands its last first-stage map task
   *  ends, beside the map jobs still running, never after them all (Dew's trains of 2026-11-14: every judge began at
   *  the map wave's end, its last 1.5 to 3 minutes of the CI's wall). */
  const judgesPart = async (mapJobs: readonly Promise<readonly Result<Json, string | null>[]>[]) => {
    let landed: Result<Json, string | null>[] = [];
    const drawnLanded: Result<Json, string | null>[] = [];

    /** `asked` judges (all where undefined) judged over their map tasks that ran, those of `maps` in `among` (its first
     *  judgement its map tasks but the later ones, its second all of them): each judges' job takes the artifacts its
     *  judges read, and names where each judge finds its own; a judge whose map tasks did not all pass fails, saying
     *  which. A group whose judges together read more runs or jobs than one job takes (MAX_INPUT_RUNS, MAX_INPUT_JOBS) is
     *  cut into several judges' jobs in its order, each within them, all in the one wave (Dew's base/kernels,
     *  2026-11-02: 1,050 map tasks); a judge that alone reads more is a job of its own, which its creation refuses by
     *  name. */
    const judgedOver = async (asked: ReadonlySet<number> | undefined, among: (map: number) => boolean) => {
      // Each map task's run, as a judge's inputs name it: its job, and its place in that job.
      const runOf = new Map(jobs.flatMap(({ id, indexes }) => indexes.map((index, local) => [index, `${id}/${String(local)}`] as const)));
      const resultOf = new Map([...drawnLanded, ...landed].map((result) => [result.index, result]));
      const mine = (index: number) => (mapsOf[index] ?? []).filter(among);

      for (const index of judges) {
        if (asked !== undefined && !asked.has(index)) continue;

        const failed = mine(index).flatMap((map) => {
          const result = resultOf.get(map);

          return result?.kind === 'ok' ? [] : [[map, result] as const];
        });

        const said = failed.map(([map, result]) => `${nameOf(map)} ${result === undefined ? 'never ran' : exitWord(result)}`);
        const tails = tailsOf(failed.map(([map, result]) => [nameOf(map), result] as const));

        // Map tasks that never ran for want of capacity (their job's deadline came while they waited for the fleet)
        // judged nothing: the run has no verdict, never a red judge for a test that never ran (Main, 2026-11-16: base
        // d04750ec6's judges went red, every draw still waiting under the fleet's cap at 2499 s).
        if (failed.length > 0 && failed.every(([, result]) => result?.kind === 'lost' && result.capacity === true)) {
          stopped ??= `${nameOf(index)}'s map tasks never ran for want of capacity: ${said.join(', ')}`;
          await cancelEach(started, stopped);

          return { refused: stopped };
        }

        if (failed.length > 0) unjudged.set(index, { why: `its map tasks did not all pass: ${said.join(', ')}${tails === '' ? '' : `\n${tails}`}`, failed: failed.map(([map]) => map) });
      }

      const read = (index: number) => mine(index).flatMap((map) => {
        const run = runOf.get(map);

        return run === undefined || resultOf.get(map)?.meta.artifacts !== true ? [] : [run];
      });

      const judging = groups.flatMap((group, at) => (group.judging ? judgeChunks(group.indexes.filter((index) => !unjudged.has(index) && (asked?.has(index) ?? true)), read) : []).map((indexes) => {
        const after = Object.fromEntries(indexes.map((index) => [nameOf(index), read(index).map((run) => `${INPUTS_DIR}/${run}`)]));

        // Each judge's container takes only the archives that judge reads, by its place in the job (`JobSpec.inputsAt`).
        const taskInputs = (local: number) => read(indexes[local] ?? -1);

        return { at, indexes, more: { inputs: [...new Set(indexes.flatMap(read))], taskInputs, files: { [AFTER_FILE]: JSON.stringify(after) } } };
      }));

      if (judging.length === 0) return null;

      return await wave(judging, () => remainingDeadline(deadlineAt), 'judges\' jobs');
    };

    // Each judge judged first once its first-stage map tasks have all landed, as each map job ends; any whose did not
    // all land (a job that lost one) with the rest once every map job has ended, failing as `judgedOver` says.
    const firstly = (map: number) => !later.has(map);
    const judgedFirst = new Set<number>();

    const judgedReady = async (all: boolean) => {
      const have = new Set(drawnLanded.map((result) => result.index));
      const ready = new Set([...judges].filter((index) => !judgedFirst.has(index) && (all || (mapsOf[index] ?? []).filter(firstly).every((map) => have.has(map)))));

      for (const index of ready) judgedFirst.add(index);

      return ready.size === 0 ? null : await judgedOver(ready, firstly);
    };

    const firsts = [...await Promise.all(mapJobs.map(async (job) => {
      drawnLanded.push(...await job);

      return await judgedReady(false);
    })), await judgedReady(true)];

    const refusedFirst = firsts.find((each) => each !== null && 'refused' in each);

    if (refusedFirst !== undefined && refusedFirst !== null && 'refused' in refusedFirst) return refusedFirst;
    landed = firsts.flatMap((each) => each === null || 'refused' in each ? [] : each.landed);

    if (firsts.every((each) => each === null)) return { landed: drawnLanded };
    // The judges whose first judgement asks for their later map tasks (a row's `more`): those run, then each judges
    // again over all its map tasks, that judgement its answer.
    const asking = new Set([...judges].filter((index) => !unjudged.has(index) && (verdicts.get(index) ?? []).some((row) => row.more === true)));
    const wanted = new Set([...asking].flatMap((index) => (mapsOf[index] ?? []).filter((map) => later.has(map))));

    if (wanted.size > 0) {
      const drawnLater = await wave(groups.flatMap((group, at) => {
        const indexes = group.later ? group.indexes.filter((index) => wanted.has(index)) : [];

        return indexes.length === 0 ? [] : [{ at, indexes }];
      }), () => remainingDeadline(deadlineAt), 'later map tasks\' jobs');

      if ('refused' in drawnLater) return drawnLater;
      landed = [...landed, ...drawnLater.landed];
    }

    if (asking.size === 0) return { landed: [...drawnLanded, ...landed] };

    // A first judgement that asked is no answer: the second's rows are, or none where it never landed.
    for (const index of asking) verdicts.delete(index);
    const second = await judgedOver(asking, () => true);

    if (second === null) return { landed: [...drawnLanded, ...landed] };

    if ('refused' in second) return second;

    // A second judgement is the judge's answer, so one that still asks has none: what it asked for already ran for it.
    for (const index of asking) {
      const still = unjudged.has(index) ? [] : (verdicts.get(index) ?? []).filter((row) => row.more === true);

      if (still.length > 0) unjudged.set(index, { why: `its second judgement still asks for more, past its last map tasks: ${still.map(rowName).join(', ')}`, failed: [] });
    }

    return { landed: [...drawnLanded, ...landed, ...second.landed] };
  };

  const tasked = await cancelOnInterrupt(started, async () => {
    const first = groups.flatMap((group, at) => group.judging || group.later ? [] : [{ at, indexes: group.indexes, drawing: group.drawing }]);

    if (judges.size === 0 || !first.some(({ drawing }) => drawing)) {
      const mapped = await wave(first, () => left, 'task jobs');

      if ('refused' in mapped || judges.size === 0) return mapped;

      return await judgesPart([Promise.resolve(mapped.landed)]);
    }

    // The first wave's map tasks in jobs of their own (`grouped`): its judges begin as those jobs end, while its other
    // tasks run on, the pool's rest theirs (`tail`). One long task (Dew's train 484, 2026-11-02: a 28-minute test
    // file) held every check-1 judge to its run's last 475 s; one ran past them, and the run had no verdict.
    const launched = await launch(first, () => left, 'task jobs');

    if ('refused' in launched) return launched;
    const firstJobs = launched.these.map((each, place) => ({ each, drawing: first[place]?.drawing === true }));

    // Every first-wave job holds its containers off the pool's rest until it ends (`following`), the map tasks' jobs too, so
    // judges' jobs begun beside them take only what is free.
    const tailLanded = Promise.all(firstJobs.filter(({ drawing }) => !drawing).map(async ({ each }) => await following(each)));

    // The judges' part, each map job's results as it ends: a judge's first judgement waits for its own map tasks'
    // job, not every one (`judgesPart`).
    const judged = judgesPart(firstJobs.filter(({ drawing }) => drawing).map(async ({ each }) => await following(each)));

    // Both parts end before the run answers: a failure in either stops the other starting jobs (`stopped`) and cancels
    // its own.
    const [judging, tailing] = await Promise.allSettled([judged, tailLanded]);

    if (tailing.status === 'rejected') throw tailing.reason;

    if (judging.status === 'rejected') throw judging.reason;

    return 'refused' in judging.value ? judging.value : { landed: [...tailing.value.flat(), ...judging.value.landed] };
  });

  if ('refused' in tasked) return await ungraded(`a task job did not start, so the run's task jobs were cancelled: ${tasked.refused}`);
  // A judge that judged again answers with its last judgement.
  const results = [...new Map(tasked.landed.map((result) => [result.index, result])).values()];
  const resultOf = new Map(results.map((result) => [result.index, result]));

  // Each task's artifacts beside the report, under the task's plan index and name, since two tasks may share a name; a
  // row names one as its evidence. Fetched once every job has ended, ARCHIVES_AT_ONCE at a time: a judges' job takes
  // its map tasks' artifacts from the runner (`inputs`), so none waits on these (fetched one at a time before the
  // judges' job, Dew's train 459 held it 2 minutes for 284 archives).
  const archived = jobs.flatMap(({ job, id, indexes }) => indexes.flatMap((index, local) => {
    const result = resultOf.get(index);

    return result === undefined || result.kind === 'lost' || result.kind === 'cancelled' || result.meta.artifacts !== true ? [] : [{ job, id, index, local }];
  }));

  // Each job's artifacts directory named in a marker from before the first extraction until the report is written, so a
  // prune meanwhile, however long the extraction takes, leaves them (`producing`).
  const produced = producing(jobs.map(({ id }) => `${config.name}-${id}`));

  // Each archive extracted as it arrives, so no more than ARCHIVES_AT_ONCE are held in memory at once.
  const extracted = await atOnce(archived, ARCHIVES_AT_ONCE, async ({ job, id, index, local }) => {
    const archive = await job.artifacts(local);
    const dir = join(RUNS, `${config.name}-${id}`, `${String(index)}-${nameOf(index)}`);

    return archive === null ? [] : [[index, { dir, paths: new Set(extractTar(archive, dir)) }] as const];
  });

  const kept = new Map(extracted.flat());

  const statuses = await Promise.all(jobs.map(async ({ job }) => await job.status()));
  const [first] = jobs;
  const [status] = statuses;

  if (first === undefined || status === undefined) throw new Error('a graded run has a task job');

  /** What a judge's red row says of the evidence its map tasks that did not pass kept (`Unjudged.failed`), as their
   *  own red rows say it, so its row is held to the evidence a red that does not repeat needs, which its map tasks kept
   *  and it never ran to keep (Dew's train 1583, 2026-12-01: a map task's abort kept its whole output and native
   *  stacks, and its judge's row, saying nothing of them, read as a capture never armed). Each row's evidence is its
   *  own: `capture` "armed" where every such task exited on its own (its runner's timeout, a loss, a cancel, a signal
   *  its runner saw, the kernel's kill for memory or no exit recorded leaves a verdict that predates its end, and no
   *  stacks read of it, `terminationOf`) and every red
   *  row of each says so, else the first other word; `natives` "read" where every row a signal ended, or that names
   *  its stacks, says so and names files its task kept, every one of them (a regular file inside its extracted
   *  directory, `keptFile`), else "unread"; the first `signal`; the most memory any
   *  held (`peak`); and those files, by their paths under RUNS (`evidenceDir`). */
  const childEvidence = (failed: readonly number[]): JudgeEvidence => {
    const words: string[] = [];
    const natives: string[] = [];
    const signals: string[] = [];
    const peaks: number[] = [];
    const artifacts: string[] = [];

    for (const map of failed) {
      const result = resultOf.get(map);
      const name = nameOf(map);
      const reds = (verdicts.get(map) ?? []).filter((row) => row.exitCode !== 0 && row.more !== true);
      // An end its runner saw (a signal's exit, the kernel's kill for memory, no exit recorded) came after any verdict
      // it wrote, which cannot say how it ended: no evidence of it, and no stacks read of it.
      const killed = result?.kind === 'error' ? terminationOf(result.meta) : undefined;

      if (result?.kind !== 'error') {
        // Its runner's timeout (a TERM, then a KILL), a loss or a cancel: an end no stacks were read of either.
        words.push(`${name} ${result === undefined ? 'never ran' : `ended ${result.kind}`}`);
        natives.push('unread');
      } else if (killed !== undefined) {
        words.push(`${name} was ${killed}`);
        natives.push('unread');
      }
      else if (reds.length === 0) words.push(`${name} said nothing of one`);

      for (const row of reds) {
        const parsed = v.safeParse(RowEvidenceSchema, row);
        const said = parsed.success ? parsed.output : undefined;
        const held = kept.get(map);
        const listed = row.artifacts ?? [];
        const own = held === undefined ? [] : listed.filter((path) => held.paths.has(path) && keptFile(held.dir, path)).map((path) => relative(RUNS, join(held.dir, path)));

        if (result?.kind === 'error' && killed === undefined) words.push(said?.capture ?? `${name} said nothing of one`);

        // Its stacks read only where it says so and every file it names is kept, one at least.
        if (said?.signal !== undefined || said?.natives !== undefined) natives.push(said.natives === 'read' && listed.length > 0 && own.length === listed.length ? 'read' : 'unread');

        if (said?.signal !== undefined) signals.push(String(said.signal));

        if (said?.peak !== undefined) peaks.push(said.peak);

        artifacts.push(...own);
      }
    }

    return {
      capture: words.length > 0 && words.every((word) => word === 'armed') ? 'armed' : words.find((word) => word !== 'armed'),
      natives: natives.length === 0 ? undefined : nativesWord(natives),
      signal: signals[0],
      peak: peaks.length === 0 ? undefined : Math.max(...peaks),
      artifacts: [...new Set(artifacts)],
    };
  };

  // Each task's answer but a map task's, which only its judge's answers for; a judge whose map tasks did not all pass
  // answers red, saying which, with the evidence they kept (`childEvidence`).
  const answered = plan.include.flatMap((entry, index) => {
    if (maps.has(index)) return [];
    const name = nameOf(index);
    const why = unjudged.get(index)?.why;
    const result = results.find((each) => each.index === index);
    const evidence = why === undefined ? undefined : childEvidence(unjudged.get(index)?.failed ?? []);

    const rows: readonly VerdictRow[] | null = why === undefined || evidence === undefined
      ? rowsOf(result, name, config.task.verdict ? verdicts.get(index) ?? null : undefined)
      : [judgeRow(name, why, evidence)];

    const artifacts = evidence === undefined ? kept.get(index)?.paths ?? null : keptOf(evidence.artifacts);

    return [{ index, answer: { name, entry, rows, artifacts } satisfies TaskAnswer }];
  });

  /** Where a row's evidence files are, by its task's plan index: a red judge's, RUNS, under which its map tasks'
   *  evidence is named (`childEvidence`), though an earlier judgement of it kept a directory; else its run's. */
  const evidenceDir = (index: number): string | undefined => (unjudged.has(index) ? RUNS : kept.get(index)?.dir);

  for (const [index, { why }] of unjudged) note(`${nameOf(index)}: RED: ${why}`);
  const answers = answered.map(({ answer }) => answer);
  const graded = grade(answers);
  // `grade` keeps each answer's rows in order, one for one, so each row's evidence is its own task's directory.
  const dirs = answered.flatMap(({ index, answer }) => (answer.rows ?? []).map(() => evidenceDir(index)));

  const evidence = new Map(graded.rows.flatMap((row, at) => {
    const dir = dirs[at];

    return dir === undefined ? [] : [[row, dir] as const];
  }));

  const outcome = outcomeOf(graded);
  const file = { sha, part: 'all', rows: graded.rows };
  const summary = together(await Promise.all(jobs.map(async ({ job }) => await job.summary())));
  const problems = statuses.flatMap((each) => each.problems);
  // A run of more than one environment names each job: the report's `job` and `status` are the first's.
  const each = jobs.length === 1 ? undefined : jobs.map(({ name, size, id }, at) => ({ environment: name ?? '', size, job: id, status: statuses[at] ?? status }));

  const report = writeReport({
    planJob: planId, job: first.id, graded: outcome, status, summary, problems: graded.problems, rows: graded.rows,
    artifacts: Object.fromEntries([...kept].map(([index, held]) => [String(index), held.dir])), jobs: each,
  });

  produced();

  const ran = { sha, planJob: planId, job: first.id, jobs: each?.map(({ job }) => job), report, graded: outcome };

  for (const problem of problems) note(`problem: ${problem}`);

  const green = graded.rows.filter((row) => row.exitCode === 0 && row.cached === undefined);
  // A row its task's deadline cut short took at least its seconds (`timedShort`): they weigh it in the next plan, as a
  // green row's do, in its row timings and in the file timings the plan packs by, so a task that ran out of time is cut
  // finer next time, not packed again as the test times it ran under were (Dew, 2026-11-07: groups of base/kernels'
  // files ran past their deadline run after run, timed at another branch's times). A row its task never started has
  // none, and enters no sample.
  const outOfTime = graded.rows.filter(timedShort);

  // The most one task of each size used, the run's own with its plan's, which sizes the next run (`sizeOf`); and what
  // each task used, by its name, which sizes it in the next run under auto (#64).
  const usages = SIZE_NAMES.map((size) => [size, usageOf([...size === base ? planRun : [], ...results.filter((result) => sizes[result.index] === size)].map((result) => result.meta))] as const);
  const usage = usages.find(([size]) => size === base)?.[1] ?? null;

  const tasks = Object.fromEntries([...new Set(names)].flatMap((name) => {
    const used = usageOf(results.filter((result) => nameOf(result.index) === name).map((result) => result.meta));

    return used === null ? [] : [[name, used]];
  }));

  // The usage of a narrowed run is not the commit's either: it would size the next full run down to a part's needs.
  // A run that cannot grade still records what its green rows took: one out of time is planned anew from them (#46).
  // Timings only weigh the next plan, so one that is not recorded is said and the run's answer stands: a refused upload
  // (500 SQLITE_TOOBIG, #43) ended a green run non-zero, with no report line, and a release read it as red.
  // It names what the project keeps the timings of, as the next plan reads them all and its jobs carry them: the rows
  // the plan named and the tasks reported, and the files the commit holds. Where an entry that names no rows had its
  // task report none, the rows that task owns are not known, and every row kept so far stays.
  if (planArgs.length === 0) {
    const planned = plan.include.flatMap((entry, index) => entry.rows?.map((row) => expectedOf(row).name) ?? [nameOf(index)]);
    const unowned = config.task.verdict && plan.include.some((entry, index) => entry.rows === undefined && !wrote.has(index));
    const files = git(repo, ['ls-tree', '-r', '-z', '--full-tree', '--name-only', sha]).toString().split('\0').filter((path) => path !== '');

    try {
      // A map task has no row, but its seconds, under its name, weigh it in the next plan as a row's would (#65).
      const mapped = results.flatMap((result) => maps.has(result.index) && result.kind === 'ok' ? [[nameOf(result.index), result.meta.seconds] as const] : []);

      await armada.post(`/timings/${config.name}`, {
        rows: Object.fromEntries([...mapped, ...[...green, ...outOfTime].map((row) => [rowName(row), row.seconds] as const)]), files: graded.files, usage, tasks,
        keep: { rows: [...new Set([...planned, ...graded.rows.map(rowName), ...unowned ? Object.keys(timings.rows) : []])], files, tasks: [...new Set(names)] },
      });
    } catch (cause) {
      note(`this run's timings were not recorded, so the next plan weighs its rows without them: ${errorOf({ cause }).message}`);
    }
  }

  if (graded.problems.length > 0) {
    note(`\nNOT GRADED:\n${graded.problems.map((problem) => `  ${problem}`).join('\n')}`);
    printRows(graded.rows, evidence, note);
    note(`report: ${report}`);

    return { ...ran, problems: [...problems, ...graded.problems], rows: graded.rows };
  }

  if (planArgs.length === 0) {
    await armada.call(`/verdicts/${config.name}/${sha}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(file) });
  } else {
    note(`the plan was narrowed (${planArgs.join(' ')}), so this verdict is not stored as ${sha.slice(0, 12)}'s`);
  }

  printRows(graded.rows, evidence, note);
  note(`\n${graded.reds.length === 0 ? 'PASS' : 'FAIL'}: ${greenOf(graded.rows)}, wall ${clock(Date.now() - began)} (tasks ${clock(summary.mapMs)})`);
  note(describeBoots(summary));

  for (const [size, used] of usages) if (used !== null) note(`one task used at most ${describeUsage(used)} on size ${size}`);
  note(`report: ${report}`);

  return { ...ran, problems, rows: graded.rows };
}


/** `indexes` (judges, in their order) cut into runs of consecutive judges, each a judges' job whose judges together read
 *  (`read`: each judge's map runs, `job/index`) at most MAX_INPUT_RUNS runs of at most MAX_INPUT_JOBS jobs; a judge that
 *  alone reads more is a run of its own. */
export function judgeChunks(indexes: readonly number[], read: (index: number) => readonly string[]): number[][] {
  const chunks: number[][] = [];
  let runs = new Set<string>();

  for (const index of indexes) {
    const more = new Set([...runs, ...read(index)]);
    const jobs = new Set([...more].map((run) => run.split('/')[0]));
    const last = chunks.at(-1);

    if (last !== undefined && last.length > 0 && (more.size > MAX_INPUT_RUNS || jobs.size > MAX_INPUT_JOBS)) {
      chunks.push([index]);
      runs = new Set(read(index));
    } else {
      if (last === undefined) chunks.push([index]); else last.push(index);
      runs = more;
    }
  }

  return chunks;
}
