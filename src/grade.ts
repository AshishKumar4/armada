/**
 * One verdict from a CI run's tasks. A run grades a commit only when every task answered and, where the plan names
 * rows, every named row was reported exactly once by the task that owns it, with a timing for each file it declares.
 * Anything short of that is ungraded (exit 2), never green. Otherwise every red row is listed (exit 1), or none
 * (exit 0). The collected file keeps each row as its task wrote it, under `{sha, part: "all", rows}`, but for a row a
 * problem names: that one carries the `problem`, and exits 2 where it reported green, so no reader counts it green.
 */
import * as v from 'valibot';
import { HostSchema, JsonSchema, SizeSchema } from './protocol';

/** One row a task must report, and the files it must report a timing for, when the project splits rows by file. */
const ExpectedRow = v.union([v.string(), v.object({ name: v.string(), files: v.optional(v.array(v.string())) })]);

/** A row a plan entry names, as a name with the files it times, if it names them. */
export const expectedOf = (want: v.InferOutput<typeof ExpectedRow>): { readonly name: string; readonly files?: readonly string[] | undefined } => v.is(v.string(), want) ? { name: want } : want;

/** The plan: a GitHub-Actions-shaped matrix. */
export const PlanSchema = v.object({
  include: v.pipe(v.array(v.objectWithRest({
    rows: v.optional(v.array(ExpectedRow)), weight: v.optional(v.number()), environment: v.optional(v.string()),
    // The entry's container size, over its run's: a task that knows it needs more cores (#64).
    size: v.optional(SizeSchema),
    // The map tasks a judge waits on, by name: it runs once they have all passed, and reads their artifacts (#65).
    after: v.optional(v.array(v.string())),
    // A map task its judge asks for only once its first judgement says it needs more (a row's `more`): it runs then,
    // and the judge judges again over all its map tasks; otherwise it never runs.
    later: v.optional(v.boolean()),
    // The entry's task starts in a container no other task ran in (`JobSpec.fresh`): it runs in a fresh job of its
    // group's own.
    fresh: v.optional(v.boolean()),
  }, JsonSchema)), v.minLength(1)),
});

export type PlanEntry = v.InferOutput<typeof PlanSchema>['include'][number];

/** A row of a verdict file, named by `name`, or by `run`, the command it ran. */
const VerdictRowSchema = v.looseObject({
  name: v.optional(v.string()),
  run: v.optional(v.string()),
  exitCode: v.number(),
  seconds: v.optional(v.number(), 0),
  output: v.optional(v.string(), ''),
  timings: v.optional(v.record(v.string(), v.number())),
  /** Files in the task's artifacts directory the row points at as its evidence. */
  artifacts: v.optional(v.array(v.string())),
  /** The revision whose proof an unchanged row reused, where a project caches green rows. */
  cached: v.optional(v.string()),
  /** Why the run could not grade this row, which then reads red. */
  problem: v.optional(v.string()),
  /** How its task ended beside other tasks before it ran again alone and reported this row (`Outcome.aloneAfter`). */
  aloneAfter: v.optional(v.string()),
  /** A judge's: its judgement needs its later map tasks (`later`), which then run, and it judges again over all its map
   *  tasks, that row replacing this one. */
  more: v.optional(v.boolean()),
  /** The host its task ran on. */
  host: v.optional(HostSchema),
  /** How the row ended, in its task's word: `deadline` where the task ran out of its time with the row unfinished,
   *  its seconds then the least it needs (`timedShort`). */
  kind: v.optional(v.string()),
  /** Where the task ran out of its time (`kind`), that its file never started: the row has no seconds to time it by. */
  unobserved: v.optional(v.boolean()),
  /** Whether its run's capture of a signalled process's native stacks was armed: "armed", or why not (Dew's natives.py). */
  capture: v.optional(v.string()),
  /** Where a signal ended its run or a process of it, whether every such process's native stacks were read ("read"). */
  natives: v.optional(v.string()),
  /** The signal that ended it, where one did. */
  signal: v.optional(v.union([v.string(), v.number()])),
  /** The most memory its run held, in bytes, where its task measured it. */
  peak: v.optional(v.number()),
});

export type VerdictRow = v.InferOutput<typeof VerdictRowSchema>;

/** How many of `rows` are green, and how many of those only alone, after their task failed beside other tasks. */
export function greenOf(rows: readonly VerdictRow[]): string {
  const green = rows.filter((row) => row.exitCode === 0);
  const alone = green.filter((row) => row.aloneAfter !== undefined).length;

  return `${String(green.length)} of ${String(rows.length)} rows green${alone === 0 ? '' : `, ${String(alone)} only alone after failing beside other tasks`}`;
}

export const VerdictFileSchema = v.looseObject({ rows: v.array(VerdictRowSchema) });

/** Whether a row's task ran out of its time with the row's file running or done, so its seconds are the least it needs
 *  and the next plan weighs it by them, as by a green row's: not a row it never started (`unobserved`), which has none,
 *  nor one the run graded a problem or whose proof was reused. */
export const timedShort = (row: VerdictRow): boolean => row.kind === 'deadline' && row.unobserved !== true && row.cached === undefined && row.problem === undefined;

export const rowName = (row: VerdictRow): string => row.name ?? row.run ?? '';

/** A task's name: the configured matrix key, else `name`, else the first string-valued key but the entry's
 *  `environment`, which names where it runs, else its position. */
export function taskName(entry: PlanEntry, key: string | undefined, index: number): string {
  const strings = Object.entries(entry).flatMap(([name, value]) => v.is(v.string(), value) ? [[name, value] as const] : []);
  const named = strings.find(([name]) => name === (key ?? 'name'))?.[1] ?? strings.find(([name]) => name !== 'environment')?.[1];

  return named !== undefined && /^[A-Za-z0-9._-]{1,80}$/u.test(named) ? named : `task-${String(index + 1)}`;
}

/** How a task's own command ended. */
export interface TaskExit {
  readonly exitCode: number;
  /** The end of its output. */
  readonly tail: string;
  readonly seconds?: number;
  /** The kernel killed a process of the task's for want of memory (`Outcome.oomKilled`), its cgroup's peak then. */
  readonly oomKilled?: boolean;
  readonly peakMemory?: number;
  /** The exit its config names for "a row it reported is red" (`task.redExit`), where it names one. */
  readonly redExit?: number;
}

/** A verdict row's `kind` for its task's kill for memory (`underExit`): its own red, which no plan entry names. */
export const MEMORY_KILL = 'memory';

/** A verdict file's rows under its task's exit: a task that exited nonzero failed, so every row it reported green is
 *  red with that exit; a row it already reported red keeps its own. A red row that kept no output shows the task's.
 *  A task that exits `redExit` (its config's `task.redExit`) having reported a red row says only that: each row stands
 *  as reported, so a packed run's red reruns it alone (`packedFailure`) and its green siblings stay green.
 *  A task that exited nonzero having reported no row, cut off at its timeout or killed before it wrote one, is red in
 *  every row its plan entry names (`expected`), or in a row of its own under its name when the entry names none.
 *  A task its kernel killed a process of for want of memory has that kill as a red row of its own beside its rows: a
 *  test the kill took may have reported none, and a red row of another's must not hide why it is missing. It names
 *  the rows its plan entry names (`rows`), where it names any, so a reader knows whose tests the kill took (Dew,
 *  2026-11-17: a reader found no file in the row's task name and could not read the verdict). */
export function underExit(rows: readonly VerdictRow[], exit: TaskExit, task: string, expected?: PlanEntry['rows']): VerdictRow[] {
  const graded = gradedUnderExit(rows, exit, task, expected);

  if (exit.oomKilled !== true) return graded;
  const peak = exit.peakMemory === undefined ? '' : `, its peak ${(exit.peakMemory / 2 ** 30).toFixed(2)} GiB`;

  const killed: VerdictRow = {
    name: `${task}: killed for memory`, exitCode: 137, seconds: exit.seconds ?? 0, kind: MEMORY_KILL,
    output: `the kernel killed a process of the task for want of memory${peak}; a test it took may have reported no row\n${exit.tail}`,
  };

  if (expected === undefined) return [...graded, killed];

  return [...graded, { ...killed, rows: expected.map((want) => expectedOf(want).name) }];
}

function gradedUnderExit(rows: readonly VerdictRow[], exit: TaskExit, task: string, expected?: PlanEntry['rows']): VerdictRow[] {
  // The exit a task's config names for "a row I reported is red" (`task.redExit`): its rows stand as reported, each its
  // own. Only where a row is red and no kill for memory came: that exit with every row green, or a kill, is a failure.
  if (exit.redExit !== undefined && exit.exitCode === exit.redExit && exit.oomKilled !== true && rows.some((row) => row.exitCode !== 0)) {
    return rows.map((row) => row.exitCode !== 0 && row.output === '' ? { ...row, output: exit.tail } : row);
  }

  if (rows.length === 0 && exit.exitCode !== 0) {
    const output = `the task exited ${String(exit.exitCode)} and reported no row\n${exit.tail}`;
    const names = expected === undefined || expected.length === 0 ? [task] : expected.map((want) => expectedOf(want).name);

    return names.map((name) => ({ name, exitCode: exit.exitCode, seconds: exit.seconds ?? 0, output }));
  }

  return rows.map((row) => {
    if (row.exitCode === 0 && exit.exitCode !== 0) {
      return { ...row, exitCode: exit.exitCode, output: `the task exited ${String(exit.exitCode)} after reporting this row green\n${exit.tail}` };
    }

    return row.exitCode !== 0 && row.output === '' ? { ...row, output: exit.tail } : row;
  });
}

export interface TaskAnswer {
  readonly name: string;
  readonly entry: PlanEntry;
  /** The task's verdict rows, or null when it wrote no verdict file. */
  readonly rows: readonly VerdictRow[] | null;
  /** The relative paths the task's artifacts directory kept, or null when it kept none. */
  readonly artifacts: ReadonlySet<string> | null;
}

export interface Graded {
  readonly problems: readonly string[];
  /** Every answer's rows, in order, one for one. */
  readonly rows: readonly VerdictRow[];
  readonly reds: readonly VerdictRow[];
  /** Each file's seconds in the run (`fileTimings`). */
  readonly files: Readonly<Record<string, number>>;
}

/** How a run ended: not graded when anything was short, else failed when a row is red, else passed. */
export function outcomeOf({ problems, reds }: Graded): 'pass' | 'fail' | 'not graded' {
  if (problems.length > 0) return 'not graded';

  return reds.length === 0 ? 'pass' : 'fail';
}

/** The exit of a row a problem names that reported green: the run's own when it cannot grade. */
const UNGRADED_EXIT = 2;

/** Records a problem, and the row it names, if any; a row keeps the first that names it. */
type Flag = (problem: string, row?: VerdictRow) => void;

/** Each file's seconds in a run: the sum of the timings its rows report for it, so a file a plan splits over several
 *  rows is timed whole. A file of a red row, of a row whose proof was reused, or of a row no task reported (`missing`)
 *  is left out, whether the row timed it or only its plan entry declared it: its other rows hold only part of its time.
 *  A row its task's deadline cut short (`timedShort`) is no such red row: its timings are the least its files took, which
 *  weigh them in the next plan, so the plan cuts them finer. */
function fileTimings(rows: readonly { readonly row: VerdictRow; readonly declared: readonly string[] }[], missing: readonly string[]): Record<string, number> {
  const files: Record<string, number> = {};
  const partial = new Set(missing);

  for (const { row, declared } of rows) {
    const timed = Object.entries(row.timings ?? {});

    if ((row.exitCode !== 0 && !timedShort(row)) || row.cached !== undefined) for (const file of [...declared, ...timed.map(([each]) => each)]) partial.add(file);

    for (const [file, seconds] of timed) files[file] = (files[file] ?? 0) + seconds;
  }

  return Object.fromEntries(Object.entries(files).filter(([file]) => !partial.has(file)));
}

export function grade(answers: readonly TaskAnswer[]): Graded {
  const problems: string[] = [];
  const named = new Map<VerdictRow, string>();
  // Each row reported, with the files its plan entry declares for it.
  const reported: { readonly row: VerdictRow; readonly declared: readonly string[] }[] = [];
  const seen = new Map<string, string>();

  const flag: Flag = (problem, row) => {
    problems.push(problem);

    if (row !== undefined && !named.has(row)) named.set(row, problem);
  };

  for (const answer of answers) {
    if (answer.rows === null) {
      flag(`${answer.name} wrote no verdict`);
      continue;
    }

    const files = new Map((answer.entry.rows ?? []).map((want) => expectedOf(want)).map(({ name, files: each }) => [name, each ?? []]));

    for (const row of answer.rows) {
      const name = rowName(row);
      const owner = seen.get(name);

      // A kill for memory is its task's, named by its task, which another task may share: no row of a test's to own.
      const owned = row.kind !== MEMORY_KILL;

      if (name === '') flag(`${answer.name} reported a row with no name`, row);
      else if (owned && owner !== undefined) flag(`${name} was reported by both ${owner} and ${answer.name}`, row);
      else if (owned) seen.set(name, answer.name);
      reported.push({ row, declared: files.get(name) ?? [] });

      for (const path of row.artifacts ?? []) {
        if (answer.artifacts?.has(path) !== true) flag(`${answer.name}: ${rowName(row)} names evidence ${path} its task did not keep`, row);
      }
    }

    coverage(answer, flag);
  }

  const graded = reported.map(({ row, declared }) => {
    const problem = named.get(row);

    return { row: problem === undefined ? row : { ...row, exitCode: row.exitCode === 0 ? UNGRADED_EXIT : row.exitCode, problem }, declared };
  });

  const rows = graded.map(({ row }) => row);

  // The files of each row a plan entry names that its task did not report: a run that cannot grade still times the rest.
  const missing = answers.flatMap((answer) => {
    const names = new Set((answer.rows ?? []).map(rowName));

    return (answer.entry.rows ?? []).map(expectedOf).filter(({ name }) => !names.has(name)).flatMap(({ files }) => files ?? []);
  });

  return { problems, rows, reds: rows.filter((row) => row.exitCode !== 0), files: fileTimings(graded, missing) };
}

/** A task whose plan entry names its rows reported exactly those, and each green one exactly its declared files'
 *  timings: a green row timing fewer may have skipped some. A red row is red whatever it timed, such as each row a task
 *  cut off before its verdict is given (`underExit`, #36). */
function coverage(answer: TaskAnswer, flag: Flag): void {
  const expected = answer.entry.rows;

  if (expected === undefined || answer.rows === null) return;
  const reported = new Map(answer.rows.map((row) => [rowName(row), row]));

  for (const want of expected.map(expectedOf)) {
    const { name, files } = want;
    const row = reported.get(name);

    if (row === undefined) {
      flag(`${answer.name} has no verdict for ${name}; missing is not green`);
      continue;
    }

    reported.delete(name);
    const timed = Object.keys(row.timings ?? {});

    if (row.exitCode === 0 && files !== undefined && (timed.length !== files.length || files.some((file) => !timed.includes(file)))) {
      flag(`${answer.name}: ${name} timed ${String(timed.length)} of its ${String(files.length)} files`, row);
    }
  }

  for (const [extra, row] of reported) {
    if (row.kind !== MEMORY_KILL) flag(`${answer.name} reported ${extra}, which its plan entry does not name`, row);
  }
}
