import { describe, expect, setSystemTime, test } from 'bun:test';
import { dlopen, FFIType } from 'bun:ffi';
import { appendFileSync, chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as v from 'valibot';
import { extractTar, judgeChunks, lanesFor, poolFor, remainingDeadline, sharesFor } from '../src/ci';
import { manifestOf, packBase, packTo } from '../src/git';
import { uploadPack } from '../src/packs';
import { parseConfig } from '../src/config';
import { deploymentConfig, fleetCap } from '../src/deploy';
import { grade, rowName, taskName, underExit, type TaskAnswer } from '../src/grade';
import { DRIVER, environmentKey, OLDEST_CLIENT, HostSchema, JsonSchema, PACKER, PROTOCOL, errorOf, fill, fitSize, itemValues, tasksMemoryOf, JobSpecSchema, MAX_ARGUMENT_BYTES, MAX_INPUT_JOBS, MAX_INPUT_RUNS, medians, mustDrain, RecipeSchema, recordSamples, refusal, servedFloor, usageOf, weightOf, type Health, type Host, type Json, type Outcome, type Recipe } from '../src/protocol';
import { Armada, PACK_PART, READ_OUTAGE_MS, Unreachable } from '../src/sdk';
import { fakeFetch, git, scratchEnv } from './fakes';

describe('a task\'s command', () => {
  test('fills from the item: a string as itself, an object\'s scalar keys, its JSON as {item}', () => {
    const object = { row: 'bun test a.test.ts', weight: 12.5, nested: { no: true } };

    expect({
      text: fill('echo {item} {index}', itemValues('hello', 3)),
      object: fill('suite --row={row} --weight={weight}', itemValues(object, 0)),
      json: fill('{item}', itemValues(object, 0)),
    }).toEqual({ text: 'echo hello 3', object: 'suite --row=bun test a.test.ts --weight=12.5', json: JSON.stringify(object) });
  });

  test('a placeholder the task does not have is refused, never left empty', () => {
    expect(() => fill('--part={part}', itemValues({ row: 'x' }, 0))).toThrow();
  });

  test('an item weighs its numeric `weight`, and anything else nothing', () => {
    expect([weightOf({ weight: 301 }), weightOf({ weight: '9' }), weightOf('a'), weightOf(null), weightOf([1])]).toEqual([301, 0, 0, 0, 0]);
  });
});

describe('an environment', () => {
  test('is keyed by the recipe\'s own text, the driver and its packs\' packer, so a fixed script is a new environment', async () => {
    const recipe: Recipe = { base: 'cloudflare/debian-trixie', setup: 'apt-get install -y git', install: '', size: 'medium' };
    const repo = { project: 'app', checkout: '/home/ci/work/app/app', history: 'full' as const, manifest: [{ path: 'bun.lock', id: 'a'.repeat(40) }, { path: 'package.json', id: 'b'.repeat(40) }] };
    const key = await environmentKey(recipe);

    const keys = {
      fixed: await environmentKey({ ...recipe, setup: 'apt-get install -y git strace' }),
      rebased: await environmentKey({ ...recipe, base: 'cloudflare/debian-trixie@sha256:' + 'c'.repeat(64) }),
      repo: await environmentKey({ ...recipe, repo }),
      reordered: await environmentKey({ ...recipe, repo: { ...repo, manifest: [...repo.manifest].reverse() } }),
      relocked: await environmentKey({ ...recipe, repo: { ...repo, manifest: [{ path: 'bun.lock', id: 'd'.repeat(40) }, ...repo.manifest.slice(1)] } }),
      // A client that sends its packs' boundary never shares an environment an earlier client prepared (#34), as the
      // Worker keys the recipe it parsed.
      packed: await environmentKey(v.parse(RecipeSchema, { ...recipe, repo: { ...repo, packer: PACKER } })),
      // A snapshot starts at any size of its disk (#64): large shares medium's 20 GB; small's 16 GB is its own.
      large: await environmentKey({ ...recipe, size: 'large' }),
      small: await environmentKey({ ...recipe, size: 'small' }),
    };

    expect({
      fixed: keys.fixed === key, rebased: keys.rebased === key, repo: keys.repo === key, reordered: keys.reordered === keys.repo, relocked: keys.relocked === keys.repo, packed: keys.packed === keys.repo,
      large: keys.large === key, small: keys.small === key,
    }).toEqual({ fixed: false, rebased: false, repo: false, reordered: true, relocked: false, packed: false, large: true, small: false });
  });

  test('a row\'s estimate is the median of its last five green runs: one slow run moves nothing, and old ones age out', () => {
    let history: Record<string, number[]> = {};

    for (const seconds of [900, 900, 900, 900, 1, 1, 1]) history = recordSamples(history, { aged: seconds });

    for (const seconds of [100, 100, 900, 100]) history = recordSamples(history, { row: seconds });

    expect(medians({ ...history, even: [1, 2, 3, 10] })).toEqual({ aged: 1, row: 100, even: 2.5 });
  });
});

describe('a project\'s CI config', () => {
  test('defaults what a project leaves out, and refuses a script outside the commit', () => {
    const base = { name: 'app', environment: { setup: 'ci/setup.sh' }, plan: { command: ['plan'] }, task: { command: ['run', '{row}'] } };
    const config = parseConfig(JSON.stringify(base));

    expect({ base: config.environment.base, history: config.history, pool: config.pool, deadline: config.deadline, verdict: config.task.verdict, speculative: config.task.speculative })
      .toEqual({ base: 'cloudflare/debian-trixie', history: 'full', pool: 40, deadline: 1800, verdict: true, speculative: false });
    expect(parseConfig(JSON.stringify({ ...base, deadline: 600 })).deadline).toBe(600);
    expect(() => parseConfig(JSON.stringify({ ...base, deadline: 0 }))).toThrow();
    expect(() => parseConfig(JSON.stringify({ ...base, environment: { setup: '../outside.sh' } }))).toThrow('a path inside the commit');
  });

  test('a base the runtime cannot start by name is refused before anything starts, by `run` and by `map --env`', async () => {
    const base = { name: 'app', environment: {}, plan: { command: ['plan'] }, task: { command: ['run'] } };

    expect(parseConfig(JSON.stringify(base)).environment.base).toBe('cloudflare/debian-trixie');
    expect(() => parseConfig(JSON.stringify({ ...base, environment: { base: 'ubuntu:26.04' } }))).toThrow('Cloudflare-managed image');
    const scratch = mkdtempSync(join(tmpdir(), 'armada-base-'));
    const requests: string[] = [];

    const server = Bun.serve({ port: 0, fetch: (request) => { requests.push(new URL(request.url).pathname);

 return Response.json({ id: 'j1' }); } });

    try {
      writeFileSync(join(scratch, 'recipe.json'), JSON.stringify({ base: 'ubuntu:26.04@sha256:' + 'f'.repeat(64) }));

      const cli = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'map', `--env=${join(scratch, 'recipe.json')}`, '--times=1', '--', 'true'], {
        env: { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      });

      expect({ exit: await cli.exited, said: (await new Response(cli.stderr).text()).includes('Cloudflare-managed image'), requests }).toEqual({ exit: 2, said: true, requests: [] });
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('keys its environment by the commit\'s files its globs match, * within a segment and ** across, any name as it is', () => {
    const repo = mkdtempSync(join(tmpdir(), 'armada-manifest-'));
    const paths = ['bun.lock', 'packages/core/package.json', 'packages/core/src/package.json', 'patches/a.patch', 'patches/deep/b.patch', 'package.json', 'env/café.lock', 'ci/setup.sh'];

    try {
      git(repo, 'init', '-q');

      for (const path of paths) {
        mkdirSync(join(repo, path, '..'), { recursive: true });
        writeFileSync(join(repo, path), path);
      }

      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'files');
      const config = parseConfig(JSON.stringify({ name: 'app', environment: { setup: 'ci/setup.sh', key: ['bun.lock', 'packages/*/package.json', 'patches/**', 'env/**'] }, plan: { command: ['plan'] }, task: { command: ['run'] } }));

      expect(manifestOf(repo, git(repo, 'rev-parse', 'HEAD'), config.environment).map(({ path }) => path).toSorted())
        .toEqual(['bun.lock', 'ci/setup.sh', 'env/café.lock', 'packages/core/package.json', 'patches/a.patch', 'patches/deep/b.patch']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('grading a CI run', () => {
  const row = (name: string, exitCode = 0, timings?: Record<string, number>) => ({ name, exitCode, seconds: 1, output: `${name} said this`, timings });

  test('a task is named by its configured key, else `name`, else its first string value, else its position', () => {
    expect([taskName({ row: 'a b', name: 'x' }, 'name', 0), taskName({ part: 'source-1' }, undefined, 1), taskName({ weight: 2 }, undefined, 2)]).toEqual(['x', 'source-1', 'task-3']);
  });

  test('every named row reported once by its task, a red one listed: graded, with the red', () => {
    const answers: TaskAnswer[] = [
      { name: 'a', entry: { rows: ['one', { name: 'two', files: ['x.test.ts', 'y.test.ts'] }] }, rows: [row('one'), row('two', 1, { 'x.test.ts': 2, 'y.test.ts': 3 })], artifacts: null },
      { name: 'b', entry: {}, rows: [{ run: 'bun scripts/three.ts', exitCode: 0, seconds: 0, output: '' }], artifacts: null },
    ];

    const graded = grade(answers);

    expect({ problems: graded.problems, rows: graded.rows.length, reds: graded.reds.map((each) => each.name) }).toEqual({ problems: [], rows: 3, reds: ['two'] });
  });

  test('a file is timed at what all its rows report for it, and not at all where a row of it, by its timings or its plan entry, was red or reused', () => {
    const split = (file: string) => ({ rows: [1, 2].map((part) => ({ name: `${file}#${String(part)}/2`, files: [file] })) });

    const graded = grade([
      { name: 'a', entry: split('a.test.ts'), rows: [row('a.test.ts#1/2', 0, { 'a.test.ts': 2 }), row('a.test.ts#2/2', 0, { 'a.test.ts': 3 })], artifacts: null },
      { name: 'b', entry: {}, rows: [row('b', 0, { 'b.test.ts': 4, 'c.test.ts': 1 }), row('c', 1, { 'c.test.ts': 5 }), { ...row('d', 0, { 'd.test.ts': 6 }), cached: 'abc123' }, row('e')], artifacts: null },
      // A row cut off before its verdict timed nothing, and its file's other row holds only part of the file (#36).
      { name: 'f', entry: split('f.test.ts'), rows: [row('f.test.ts#1/2', 0, { 'f.test.ts': 2 }), row('f.test.ts#2/2', 124)], artifacts: null },
    ]);

    expect({ problems: graded.problems, files: graded.files }).toEqual({ problems: [], files: { 'a.test.ts': 5, 'b.test.ts': 4 } });
  });

  test('a task that exits nonzero fails every row it reported green; one it reported red keeps its own exit', () => {
    const exited = underExit([row('one'), row('two', 1), { ...row('three', 1), output: '' }], { exitCode: 7, tail: 'Segmentation fault' }, 'a');

    expect(exited.map((each) => [rowName(each), each.exitCode, each.output])).toEqual([
      ['one', 7, 'the task exited 7 after reporting this row green\nSegmentation fault'],
      ['two', 1, 'two said this'],
      ['three', 1, 'Segmentation fault'],
    ]);
    expect(grade([{ name: 'a', entry: {}, rows: exited, artifacts: null }]).reds.map(rowName)).toEqual(['one', 'two', 'three']);
    expect(underExit([row('one')], { exitCode: 0, tail: '' }, 'a')).toEqual([row('one')]);
  });

  test('a task that exits its red exit having reported a red row keeps each row as reported; any other way it fails them', () => {
    const rows = [row('one'), row('two', 1), { ...row('three', 1), output: '' }];
    const red = underExit(rows, { exitCode: 3, tail: 'a test failed', redExit: 3 }, 'a');

    expect(red.map((each) => [rowName(each), each.exitCode, each.output])).toEqual([
      ['one', 0, 'one said this'], ['two', 1, 'two said this'], ['three', 1, 'a test failed'],
    ]);
    // Its red exit with every row green, another exit, or a kill for memory: every green row fails, as without one.
    expect(underExit([row('one')], { exitCode: 3, tail: 'no red', redExit: 3 }, 'a').map((each) => each.exitCode)).toEqual([3]);
    expect(underExit(rows, { exitCode: 4, tail: 'crashed', redExit: 3 }, 'a').map((each) => each.exitCode)).toEqual([4, 1, 1]);
    expect(underExit(rows, { exitCode: 3, tail: 'Killed', oomKilled: true, redExit: 3 }, 'a').map((each) => [rowName(each), each.exitCode]))
      .toEqual([['one', 3], ['two', 1], ['three', 1], ['a: killed for memory', 137]]);
  });

  test('a task its kernel killed a process of for want of memory has the kill as a red row of its own, its green rows green', () => {
    const killed = underExit([row('one'), row('two', 1)], { exitCode: 0, tail: 'Killed', oomKilled: true, peakMemory: 10 * 2 ** 30, seconds: 3 }, 'a', ['one', 'two']);

    expect(killed.map((each) => [rowName(each), each.exitCode])).toEqual([['one', 0], ['two', 1], ['a: killed for memory', 137]]);
    // It names the rows its plan entry names, whose tests the kill may have taken.
    expect(killed[2]?.['rows']).toEqual(['one', 'two']);
    expect(killed[2]?.output).toContain('10.00 GiB');
    expect(grade([{ name: 'a', entry: { rows: ['one', 'two'] }, rows: killed, artifacts: null }])).toMatchObject({ problems: [], reds: [killed[1], killed[2]] });
    // Two tasks of one name, each killed, own their rows and each its kill.
    const other = underExit([row('three')], { exitCode: 137, tail: 'Killed', oomKilled: true }, 'a', ['three']);
    const both = grade([{ name: 'a', entry: { rows: ['one', 'two'] }, rows: killed, artifacts: null }, { name: 'a', entry: { rows: ['three'] }, rows: other, artifacts: null }]);

    expect({ problems: both.problems, reds: both.reds.map((each) => [rowName(each), each.exitCode]) })
      .toEqual({ problems: [], reds: [['two', 1], ['a: killed for memory', 137], ['three', 137], ['a: killed for memory', 137]] });
  });

  test('a task that exits nonzero having reported no row is a red row of its own', () => {
    const exited = underExit([], { exitCode: 7, tail: 'Segmentation fault' }, 'a');

    expect(exited.map((each) => [rowName(each), each.exitCode, each.output])).toEqual([
      ['a', 7, 'the task exited 7 and reported no row\nSegmentation fault'],
    ]);
    expect(grade([{ name: 'a', entry: {}, rows: exited, artifacts: null }])).toMatchObject({ problems: [], reds: exited });
    expect(underExit([], { exitCode: 0, tail: '' }, 'a')).toEqual([]);
  });

  test('a task cut off before it reported a row is red in every row its entry names, graded, with its exit', () => {
    const expected = ['one', { name: 'two', files: ['two.test.ts'] }];
    const exited = underExit([], { exitCode: 124, tail: 'still running at the timeout', seconds: 1800 }, 'a', expected);

    expect(exited.map((each) => [rowName(each), each.exitCode, each.output])).toEqual([
      ['one', 124, 'the task exited 124 and reported no row\nstill running at the timeout'],
      ['two', 124, 'the task exited 124 and reported no row\nstill running at the timeout'],
    ]);
    expect(grade([{ name: 'a', entry: { rows: ['one', 'two'] }, rows: exited, artifacts: null }])).toMatchObject({ problems: [], reds: exited });
  });

  test('a missing verdict, a missing or extra row, a row twice, and an untimed file are each named, and none is green', () => {
    const graded = grade([
      { name: 'a', entry: { rows: ['one', 'two', { name: 'split', files: ['x.test.ts', 'y.test.ts'] }] }, rows: [row('one'), row('stray'), row('split', 0, { 'x.test.ts': 1 })], artifacts: null },
      { name: 'b', entry: {}, rows: [row('one')], artifacts: null },
      { name: 'c', entry: { rows: ['four'] }, rows: null, artifacts: null },
    ]);

    expect(graded.problems).toEqual([
      'a has no verdict for two; missing is not green',
      'a: split timed 1 of its 2 files',
      'a reported stray, which its plan entry does not name',
      'one was reported by both a and b',
      'c wrote no verdict',
    ]);
  });

  test('a task cut off before it reported is red in its named rows; one exiting 0 without a verdict is ungradable', () => {
    const graded = grade([
      { name: 'a', entry: { rows: ['one', 'two'] }, rows: ['one', 'two'].map((name) => ({ name, exitCode: 124, seconds: 1800, output: 'the task exited 124 and reported no row\nthe timeout killed it' })), artifacts: null },
      { name: 'c', entry: { rows: ['three'] }, rows: null, artifacts: null },
    ]);

    expect({ problems: graded.problems, reds: graded.rows.map((each) => [rowName(each), each.exitCode]) }).toEqual({ problems: ['c wrote no verdict'], reds: [['one', 124], ['two', 124]] });
  });

  test('a row may name the task\'s kept artifacts as evidence; one it did not keep is a problem', () => {
    const withFile = { name: 'a', entry: {}, rows: [{ ...row('x'), artifacts: ['shots/home.png'] }], artifacts: new Set(['shots/home.png']) };
    const without = { name: 'a', entry: {}, rows: [{ ...row('x'), artifacts: ['shots/home.png'] }], artifacts: null };

    const missing = grade([without]);

    expect({ graded: grade([withFile]).problems, missing: missing.problems, row: missing.rows.map((each) => [each.exitCode, each.problem]) })
      .toEqual({ graded: [], missing: ['a: x names evidence shots/home.png its task did not keep'], row: [[2, 'a: x names evidence shots/home.png its task did not keep']] });
  });
});

describe('a task\'s stored artifacts', () => {
  test('extract as the tar.gz lists them, refusing a member that is absolute or climbs out', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-artifacts-'));

    try {
      mkdirSync(join(scratch, 'src', 'shots'), { recursive: true });
      writeFileSync(join(scratch, 'src', 'shots', 'home.png'), 'png');
      const made = Bun.spawnSync(['tar', '-czf', '-', '-C', join(scratch, 'src'), '.'], { stdout: 'pipe' });
      const members = extractTar(new Uint8Array(made.stdout), join(scratch, 'out'));

      expect({ members, file: readFileSync(join(scratch, 'out', 'shots', 'home.png'), 'utf8') }).toEqual({ members: ['shots/home.png'], file: 'png' });

      const evil = Bun.spawnSync(['tar', '-czf', '-', '-C', join(scratch, 'src'), '--transform', 's|^\\./shots/home\\.png$|../evil|', '.'], { stdout: 'pipe' });
      const abs = Bun.spawnSync(['tar', '-czf', '-', '-C', join(scratch, 'src'), '--transform', 's|^\\./shots/home\\.png$|/etc/evil|', '.'], { stdout: 'pipe' });

      expect([() => extractTar(new Uint8Array(evil.stdout), join(scratch, 'x')), () => extractTar(new Uint8Array(abs.stdout), join(scratch, 'y'))].map((fn) => {
        try {
          fn();

          return null;
        } catch (error) {
          return String(error);
        }
      })).toEqual(['Error: the artifacts hold ../evil, which escapes ' + join(scratch, 'x'), 'Error: the artifacts hold /etc/evil, which escapes ' + join(scratch, 'y')]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('a deploy', () => {
  const health = (protocol: number, oldest?: number, driver = DRIVER, contract = 'this'): Health => ({ ok: true, driver, protocol, oldest, vcpus: 0, jobs: 0, contract });

  test('reads the oldest wire a Worker serves: said, else 3 since protocol 4, else only its own', () => {
    expect([servedFloor(health(7, 5)), servedFloor(health(6)), servedFloor(health(4)), servedFloor(health(2))]).toEqual([5, 3, 3, 2]);
  });

  test('drains only what this Worker could not take over: forced, unanswering, newer, below the floor, other driver, other interface', () => {
    expect([
      mustDrain(health(PROTOCOL, OLDEST_CLIENT), true, 'this'),
      mustDrain(null, false, 'this'),
      mustDrain(health(PROTOCOL + 1, OLDEST_CLIENT), false, 'this'),
      mustDrain(health(PROTOCOL - 1, OLDEST_CLIENT - 1), false, 'this'),
      mustDrain(health(PROTOCOL - 1, OLDEST_CLIENT), false, 'this'),
      mustDrain(health(PROTOCOL, OLDEST_CLIENT + 1), false, 'this'),
      mustDrain(health(PROTOCOL, OLDEST_CLIENT), false, 'this'),
      mustDrain(health(PROTOCOL - 1, OLDEST_CLIENT, 1), false, 'this'),
      // Serves every client this one does, but its objects call each other by another interface, or one it does not
      // say: armada-dew3's redeploy of 2026-10-12, taken over, lost its fleet's holds to the old objects.
      mustDrain(health(PROTOCOL - 1, OLDEST_CLIENT, DRIVER, 'earlier'), false, 'this'),
      mustDrain({ ...health(PROTOCOL - 1, OLDEST_CLIENT), contract: undefined }, false, 'this'),
      // Driver 2 wrote its containers' relay without 'f' (RELAY_PY, which the contract's fingerprint does not cover), and
      // its Durable Objects keep running for minutes after a takeover, so a gang's next join could mix old and new vessels.
      mustDrain(health(PROTOCOL, OLDEST_CLIENT, 2), false, 'this'),
    ]).toEqual([true, true, true, true, false, false, false, true, true, true, true]);
  });

  test('fingerprints the interface its Durable Objects call each other by, with only Bun installed: the same for a comment, a method\'s body or an export no call names, another for a public method\'s arguments or a type a call takes', () => {
    const copy = mkdtempSync(join(tmpdir(), 'armada-contract-'));
    const root = join(import.meta.dir, '..');

    // Asked of a Bun with nothing on its PATH: an install from install.sh has Bun and Git, and no Node.js.
    const contract = (): string => {
      const ran = Bun.spawnSync([process.execPath, '-e', `import { contractOf } from ${JSON.stringify(join(root, 'src', 'contract.ts'))}; console.log(contractOf(${JSON.stringify(copy)}));`], { env: { PATH: copy } });

      if (ran.exitCode !== 0) throw new Error(ran.stderr.toString());

      return ran.stdout.toString().trim();
    };

    try {
      for (const part of ['worker', 'src', 'package.json']) cpSync(join(root, part), join(copy, part), { recursive: true, filter: (from) => !from.includes('node_modules') && !from.includes('dashboard') && !from.includes('tests') });
      symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
      const fleet = join(copy, 'worker', 'src', 'fleet.ts');
      const original = readFileSync(fleet, 'utf8');
      const before = contract();

      writeFileSync(fleet, original.replace('  async used(): Promise<number> {', '  /** Edited. */\n  async used(): Promise<number> {\n    await this.ctx.storage.sync();'));
      const inner = contract();

      writeFileSync(fleet, original.replace('async release(holder: string, afterMs = 0): Promise<void> {', 'async release(holder: string, afterMs = 0, why = \'\'): Promise<void> {\n    void why;'));
      const outer = contract();

      writeFileSync(fleet, original);

      // Exports no call names, each of 2026-11-17's groups that drained by one alone (the armada audit of 2026-11-18): a
      // client's HTTP header (T), a webhook driver's constant (A), a deployment's setting (E), a client's helper (I).
      const edits: readonly (readonly [string, string, string])[] = [
        ['src/protocol.ts', 'export function drainReasons(', 'export const UNMADE = \'armada-unmade\';\nexport function drainReasons('],
        ['worker/src/hooks.ts', 'export const REPORT_SECONDS = 5 * 60;', 'export const REPORT_SECONDS = 6 * 60;\nexport const LATER_SECONDS = 600;'],
        ['worker/src/env.ts', 'export interface Env {', 'export interface Env {\n  readonly PREPARE_CPU?: string;'],
        ['src/protocol.ts', 'export function drainReasons(', 'export function drainFor(force: boolean): string[] {\n  return force ? [\'asked\'] : [];\n}\nexport function drainReasons('],
      ];

      const exported = edits.map(([file, from, to]) => {
        const path = join(copy, file);
        const was = readFileSync(path, 'utf8');

        writeFileSync(path, was.replace(from, to));
        const found = contract();

        writeFileSync(path, was);

        return found === before;
      });

      // A type a call takes: what a preparation begins from (Q's preparer input).
      const environments = join(copy, 'worker', 'src', 'environments.ts');

      writeFileSync(environments, readFileSync(environments, 'utf8').replace('type Inputs = Pick<Preparation, \'recipe\' | \'sha\' | \'packer\' | \'shallow\' | \'cpu\'>;', 'type Inputs = Pick<Preparation, \'recipe\' | \'sha\' | \'packer\' | \'shallow\' | \'cpu\'> & { readonly why?: string };'));

      const taken = contract() === before;

      // A second declaration of a type a call takes, merged into the first (the review: only the first was kept).
      const vessel = join(copy, 'worker', 'src', 'vessel.ts');

      writeFileSync(environments, readFileSync(join(root, 'worker', 'src', 'environments.ts'), 'utf8'));
      writeFileSync(vessel, `${readFileSync(vessel, 'utf8')}\nexport interface VesselSpec {\n  readonly why?: string;\n}\n`);

      const merged = contract() === before;

      // A type a call names by its module inline (`import('...').T`, as the compiler writes an inferred one).
      const protocol = join(copy, 'src', 'protocol.ts');
      const hub = join(copy, 'worker', 'src', 'hub.ts');

      writeFileSync(vessel, readFileSync(join(root, 'worker', 'src', 'vessel.ts'), 'utf8'));
      writeFileSync(protocol, `${readFileSync(protocol, 'utf8')}\nexport interface Probe {\n  readonly a: string;\n}\n`);
      writeFileSync(hub, readFileSync(hub, 'utf8').replace('export class ArmadaHub extends DurableObject<Env> {', 'export class ArmadaHub extends DurableObject<Env> {\n  async probe(given: import(\'../../src/protocol\').Probe): Promise<string> {\n    return await Promise.resolve(given.a);\n  }\n'));
      const inline = contract();

      writeFileSync(protocol, readFileSync(protocol, 'utf8').replace('  readonly a: string;\n}', '  readonly a: string;\n  readonly b: string;\n}'));

      expect({ inner: inner === before, outer: outer === before, exported, taken, merged, inline: contract() === inline })
        .toEqual({ inner: true, outer: false, exported: [true, true, true, true], taken: false, merged: false, inline: false });
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
    // Eight Bun processes, each a TypeScript program over the objects: 2 s on a desktop, past 10 s on an AMD 25/1 host.
  }, 60_000);
});

describe('a deployment\'s wrangler config', () => {
  test('is the template with the deployment\'s fields set, however the template is laid out, any path kept whole', () => {
    const template = readFileSync(join(import.meta.dir, '..', 'worker', 'wrangler.jsonc'), 'utf8');
    // The same template laid out otherwise: no comments, its keys in another order, one line.
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(v.parse(v.record(v.string(), JsonSchema), Bun.JSONC.parse(template))).reverse()));
    const deployment = { name: 'armada-x', account: 'a'.repeat(32), main: '/home/o\'brien/"armada"\\worker.ts', dashboard: '/tmp/dash', bucket: 'armada-x-artifacts', vcpus: 64, peakShare: 2, sha: 'b'.repeat(40), contract: 'c'.repeat(64), derived: 'd'.repeat(64) };
    const read = (text: string) => v.parse(v.looseObject({ name: v.string(), account_id: v.string(), main: v.string(), assets: v.looseObject({ directory: v.string() }), vars: v.record(v.string(), v.string()), r2_buckets: v.array(v.looseObject({ bucket_name: v.string() })), durable_objects: JsonSchema }), JSON.parse(deploymentConfig(text, deployment)));
    const [laid, other] = [read(template), read(reordered)];

    expect({ same: laid, name: laid.name, account: laid.account_id, main: laid.main, assets: laid.assets.directory, vars: laid.vars, buckets: laid.r2_buckets.map((each) => each.bucket_name), schema: '$schema' in laid })
      .toEqual({ same: other, name: 'armada-x', account: 'a'.repeat(32), main: deployment.main, assets: '/tmp/dash', vars: { FLEET_VCPUS: '64', PEAK_SHARE: '2', ARMADA_SHA: 'b'.repeat(40), ARMADA_CONTRACT: 'c'.repeat(64), ARMADA_DERIVED: 'd'.repeat(64), ARMADA_NAME: 'armada-x', ARMADA_ACCOUNT: 'a'.repeat(32) }, buckets: ['armada-x-artifacts'], schema: false });
  });
});

describe('a deployment\'s fleet cap', () => {
  test('is the one asked, else the deployed Worker\'s own, and a deploy with neither is refused', () => {
    expect([fleetCap('x', 64, 2900), fleetCap('x', undefined, 2900)]).toEqual([64, 2900]);
    // 2026-11-07 to 11-13: five redeploys without --vcpus each set the template's 1500, halving the owner's 2900.
    expect(() => fleetCap('armada-x', undefined, null)).toThrow('armada-x states no fleet cap of its own');
  });

  test('is in no template: the Worker\'s config holds none of its own', () => {
    const template = v.parse(v.looseObject({ vars: v.record(v.string(), v.string()) }), Bun.JSONC.parse(readFileSync(join(import.meta.dir, '..', 'worker', 'wrangler.jsonc'), 'utf8')));

    expect('FLEET_VCPUS' in template.vars).toBe(false);
  });
});

describe('armada deploy', () => {
  test('refuses a connection file of another account, before it reaches Cloudflare', async () => {
    const home = mkdtempSync(join(tmpdir(), 'armada-home-'));

    try {
      mkdirSync(join(home, '.config', 'armada'), { recursive: true });
      writeFileSync(join(home, '.config', 'armada', 'lab.json'), JSON.stringify({ url: 'https://lab.test', token: 't', account: 'A' }));
      const ran = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'deploy', '--name=lab', '--account=B'], { env: { ...scratchEnv(), HOME: home }, stdout: 'pipe', stderr: 'pipe' });

      expect({ exit: await ran.exited, said: (await new Response(ran.stderr).text()).includes('account A, not B') }).toEqual({ exit: 2, said: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('a size', () => {
  const GiB = 2 ** 30;

  test('fits the most a task used under its task memory cap with a quarter to spare, and goes up when a task filled its vCPUs', () => {
    expect([
      fitSize({ memory: 0.5 * GiB, cores: 0.3 }), fitSize({ memory: 0.5 * GiB, cores: 0.6 }), fitSize({ memory: 4 * GiB, cores: 0.3 }),
      fitSize({ memory: 2 * GiB, cores: 1.9 }), fitSize({ memory: 10 * GiB, cores: 1 }), fitSize({ memory: GiB, cores: 3.5 }),
    ]).toEqual(['micro', 'mini', 'small', 'medium', 'medium', 'medium']);
    // The audit's case: 2.5 GiB at 0.3 cores went to micro, whose task cap is 2 GiB; every fitted size's cap holds it.
    const used = [0.5, 1.5, 2.5, 3, 4.5, 7.5].map((memory) => ({ memory: memory * GiB, cores: 0.3 }));

    expect(fitSize({ memory: 2.5 * GiB, cores: 0.3 })).toBe('mini');
    expect(used.every((usage) => usage.memory <= tasksMemoryOf(fitSize(usage)))).toBe(true);
    // A task's own size goes up from its run's, as far as large: 8 vCPUs, and medium's 12 GiB (#64).
    expect([fitSize({ memory: GiB, cores: 3.5 }, { from: 'medium', to: 'large' }), fitSize({ memory: GiB, cores: 0.3 }, { from: 'medium', to: 'large' })]).toEqual(['large', 'medium']);
  });

  test('reads what tasks used from the outcomes that measured it', () => {
    const outcome = (seconds: number, peakMemory?: number, cpuSeconds?: number): Outcome => ({
      index: 0, kind: 'exited', exitCode: 0, seconds, vessel: 'v1', attempt: 1, tail: '', output: false, peakMemory, cpuSeconds,
    });

    expect([usageOf([outcome(10, GiB, 5), outcome(4, 2 * GiB, 1), outcome(3)]), usageOf([outcome(3)])]).toEqual([{ memory: 2 * GiB, cores: 0.5 }, null]);
  });
});

describe('a CI run\'s pool', () => {
  test('is the fewest containers that finish as soon as the most would, a container of more than one task a quarter over its estimate', () => {
    const tail = Array.from({ length: 89 }, (_, index) => 20 + index % 40);

    expect({
      oneLong: poolFor([500, ...tail], 60),
      even: poolFor(Array.from({ length: 30 }, () => 300), 60),
      // Twelve containers take three tasks on some; ten take three on each, and finish as soon.
      capped: poolFor(Array.from({ length: 30 }, () => 300), 12),
      pairs: poolFor([100, 40, 40, 40, 40], 5),
      // Four containers run two 60s on one, past the 100: three run two on two, and finish as soon.
      fewer: poolFor([100, 60, 60, 60, 60], 4),
    }).toEqual({ oneLong: 10, even: 30, capped: 10, pairs: 3, fewer: 3 });
  });

  test('sizes lanes for a slotted run and rounds them up into containers', () => {
    const ones = (count: number) => Array.from({ length: count }, () => 1);

    expect({
      even: lanesFor(Array.from({ length: 60 }, () => 300), ones(60), 40, 4),
      oneLong: lanesFor([500, ...Array.from({ length: 89 }, (_, index) => 20 + index % 40)], ones(90), 40, 4),
      unsized: lanesFor([undefined, 5], ones(2), 40, 4),
      gang: lanesFor([5, 5], [1, 4], 4, 1),
      // A gang's ranks start together: three 100 s gangs of two finish on four lanes as on five (250 s, a quarter
      // over), but on three only one at a time (375 s), where as six lanes apart three seemed enough.
      gangs: lanesFor([100, 100, 100], [2, 2, 2], 5, 1),
    }).toEqual({ even: { lanes: 60, pool: 15 }, oneLong: { lanes: 10, pool: 3 }, unsized: { lanes: 2, pool: 1 }, gang: { lanes: 4, pool: 4 }, gangs: { lanes: 4, pool: 4 } });
  });

  test('shares the pool among a run\'s jobs so the last to finish finishes soonest, a few long tasks given their containers', () => {
    const job = (count: number, seconds: number) => ({ estimates: Array.from({ length: count }, () => seconds), ranks: Array.from({ length: count }, () => 1) });

    // 60 tasks of 100 s beside 8 of 300 s on 20 containers: the long ones take one each (300 s) and 12 the rest, five
    // each (625 s, a quarter over); by their seconds alone the long ones had five, two on three of them (750 s), the
    // run's last (train 410's large job ran its 8 tasks on one container, 9 minutes past the suite's end).
    expect(sharesFor(20, 1, [job(60, 100), job(8, 300)])).toEqual([12, 8]);
    // A job no container can shorten (one 900 s task) takes one, and the rest go where they shorten a job.
    expect(sharesFor(10, 1, [job(20, 100), job(1, 900)])).toEqual([9, 1]);
    // A job its longest task holds to its time takes the containers that finish it so, and no more: the rest go
    // where they shorten a job (train 757: a job of one long task among short ones took 562 containers, used 122,
    // and the other job ran out its deadline on 125, 409 of its tasks unrun).
    const held = { estimates: [900, ...Array.from({ length: 10 }, () => 10)], ranks: Array.from({ length: 11 }, () => 1) };
    expect(sharesFor(20, 1, [held, job(40, 100)])).toEqual([2, 18]);
    // A fresh job holds one slot a container (`JobSpec.fresh`), so its two lanes take two containers where the run's
    // others hold four slots each; and a job that would finish no sooner on more takes none past it.
    expect(sharesFor(20, 4, [{ ...held, slots: 1 }, job(40, 100)])).toEqual([2, 10]);
    // Unknown estimates share by task count, as before: four tasks against two on four containers.
    expect(sharesFor(4, 1, [{ estimates: [undefined, 5, 5, 5], ranks: [1, 1, 1, 1] }, { estimates: [1000, 1000], ranks: [1, 1] }])).toEqual([3, 1]);
  });

  test('refuses a job a container could not start: an argument or an item too long for Linux, or a slotted gang', () => {
    const word = (text: string) => [{ item: 0, argv: ['sh', '-c', text] }];
    const item = (text: string) => [{ item: text, argv: ['true'] }];
    const gang = [{ item: { gang: 4 }, argv: ['true'] }];
    const ok = (refused: string | null) => refused === null;

    expect([
      ok(refusal({ kind: 'command' }, word('x'.repeat(MAX_ARGUMENT_BYTES)), { pool: 4 })), ok(refusal({ kind: 'command' }, word('é'.repeat(65_536)), { pool: 4 })),
      ok(refusal({ kind: 'task' }, item('x'.repeat(MAX_ARGUMENT_BYTES)), { pool: 4 })), ok(refusal({ kind: 'command' }, item('x'.repeat(MAX_ARGUMENT_BYTES)), { pool: 4 })),
      ok(refusal({ kind: 'command' }, gang, { pool: 4, slots: 1 })), ok(refusal({ kind: 'command' }, gang, { pool: 4, slots: 2 })),
    ]).toEqual([true, false, false, false, true, false]);
  });
});

describe('a repository recipe', () => {
  test('keys its environment by this client\'s packer, however its caller wrote it, as it resolves and as its job starts', async () => {
    const sent: unknown[] = [];
    const original = globalThis.fetch;

    globalThis.fetch = fakeFetch(async (request) => {
      sent.push(await request.json());

      return new URL(request.url).pathname === '/jobs' ? Response.json({ id: 'j1' }) : Response.json({ key: 'k', base: 'root' });
    });

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' });
      const recipe = v.parse(RecipeSchema, { repo: { project: 'app', checkout: '/home/ci/work', history: 'full', manifest: [] } });

      await armada.resolve(recipe);
      await armada.create({ recipe, items: [{ item: 1, argv: ['true'] }], run: { kind: 'command' } });
      const packers = sent.map((body) => v.parse(v.object({ recipe: v.object({ repo: v.object({ packer: v.optional(v.number()) }) }) }), body).recipe.repo.packer);

      expect(packers).toEqual([PACKER, PACKER]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('uploading a pack', () => {
  test('one no larger than a part goes in one PUT; a larger one in equal parts, then completes', async () => {
    const seen: string[] = [];
    const sent: number[] = [];
    const original = globalThis.fetch;

    globalThis.fetch = fakeFetch(async (request) => {
      const url = new URL(request.url);
      const { method } = request;

      seen.push(`${method} ${url.pathname.split('/').slice(-1)[0] ?? ''}${url.search}`);

      if (url.searchParams.has('part')) sent.push((await request.arrayBuffer()).byteLength);

      if (method === 'HEAD') return new Response(null, { status: 404 });

      if (url.searchParams.has('uploads')) return Response.json({ upload: 'u1' });

      if (url.searchParams.has('part')) return Response.json({ partNumber: Number(url.searchParams.get('part')), etag: `e${url.searchParams.get('part') ?? ''}` });

      return Response.json({ stored: 'key' });
    });

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' });

      expect(await uploadPack(armada, 'app', { sha: 'a'.repeat(40), base: 'root' }, async (file) => { await Bun.write(file, new Uint8Array(PACK_PART)); })).toBe(PACK_PART);
      expect(seen.splice(0)).toEqual([`HEAD root?packer=${String(PACKER)}`, `HEAD root?packer=${String(PACKER)}`, `PUT root?packer=${String(PACKER)}`]);
      expect(await uploadPack(armada, 'app', { sha: 'b'.repeat(40), base: 'root' }, async (file) => { await Bun.write(file, new Uint8Array(2 * PACK_PART + 5)); })).toBe(2 * PACK_PART + 5);
      expect(seen).toEqual([
        `HEAD root?packer=${String(PACKER)}`, `HEAD root?packer=${String(PACKER)}`, `POST root?packer=${String(PACKER)}&uploads`, `PUT root?packer=${String(PACKER)}&upload=u1&part=1`, `PUT root?packer=${String(PACKER)}&upload=u1&part=2`,
        `PUT root?packer=${String(PACKER)}&upload=u1&part=3`, `POST root?packer=${String(PACKER)}&upload=u1`,
      ]);
      expect(sent).toEqual([PACK_PART, PACK_PART, 5]);
    } finally {
      globalThis.fetch = original;
    }
  });

  // #62: a run lost every outcome when another run of its commit stored the same pack at that moment.
  test('one another client stores at the same moment is asked for again: taken once there, else stored', async () => {
    const seen: string[] = [];
    // What the runner answers each HEAD and PUT, in order: each submission asks once, and again on taking its lock.
    const heads = [404, 404, 200, 404, 404, 404];
    const puts = [429, 429, 200];
    const original = globalThis.fetch;

    globalThis.fetch = fakeFetch(async (request) => {
      seen.push(request.method);

      if (request.method === 'HEAD') return new Response(null, { status: heads.shift() ?? 500 });

      const status = puts.shift() ?? 500;

      return Response.json(status === 200 ? { stored: 'key' } : { error: 'another client is storing it at the same moment: ask again' }, { status });
    });

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' });
      let packed = 0;

      const pack = async (file: string) => {
        packed += 1;
        await Bun.write(file, new Uint8Array(5));
      };

      const taken = await uploadPack(armada, 'app', { sha: 'd'.repeat(40), base: 'root' }, pack);
      const stored = await uploadPack(armada, 'app', { sha: 'e'.repeat(40), base: 'root' }, pack);

      expect({ taken, stored, packed, seen }).toEqual({ taken: null, stored: 5, packed: 2, seen: ['HEAD', 'HEAD', 'PUT', 'HEAD', 'HEAD', 'HEAD', 'PUT', 'HEAD', 'PUT'] });
    } finally {
      globalThis.fetch = original;
    }
  });

  test('a part that fails aborts the upload, so its parts don\'t stay, and the failure is the error', async () => {
    const seen: string[] = [];
    const original = globalThis.fetch;

    globalThis.fetch = fakeFetch(async (request) => {
      const url = new URL(request.url);

      seen.push(`${request.method} ${url.search}`);

      if (request.method === 'HEAD') return new Response(null, { status: 404 });

      if (url.searchParams.has('uploads')) return Response.json({ upload: 'u1' });

      if (url.searchParams.get('part') === '2') return new Response('the part was cut off', { status: 400 });

      return url.searchParams.has('part') ? Response.json({ partNumber: 1, etag: 'e1' }) : Response.json({ aborted: 'u1' });
    });

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' });
      let failed = '';

      try {
        await uploadPack(armada, 'app', { sha: 'c'.repeat(40), base: 'root' }, async (file) => { await Bun.write(file, new Uint8Array(2 * PACK_PART + 5)); });
      } catch (cause) {
        failed = errorOf({ cause }).message;
      }

      expect({ failed: failed.includes('the part was cut off'), last: seen.at(-1) }).toEqual({ failed: true, last: `DELETE ?packer=${String(PACKER)}&upload=u1` });
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('a failed request', () => {
  test('says the Worker\'s own error, and an HTML error page by its status and title, even a 404 one', async () => {
    const page = '<!DOCTYPE html>\n<html>\n<head>\n<title>Service Unavailable</title>\n</head>\n<body>' + '<p>retry</p>'.repeat(500) + '</body>\n</html>\n';

    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const { pathname } = new URL(request.url);

        if (pathname === '/jobs') return Response.json({ error: 'upload the pack first' }, { status: 409 });

        if (pathname === '/jobs/j1') return Response.json({ error: 'no such job' }, { status: 404 });

        // A workers.dev name a Worker was just deployed to answers with this until it is live.
        if (pathname === '/health') return new Response('<html><head><title>There is nothing here yet</title></head></html>', { status: 404, headers: { 'content-type': 'text/html' } });

        return new Response(page, { status: 503, headers: { 'content-type': 'text/html' } });
      },
    });

    try {
      const armada = new Armada({ url: server.url.href, token: 't', account: 'a' });

      const failed = async (path: string, method = 'POST') => {
        try {
          return `answered ${String((await armada.call(path, { method })).status)}`;
        } catch (cause) {
          return String(errorOf({ cause }));
        }
      };

      expect([await failed('/jobs'), await failed('/environments/resolve'), await failed('/health', 'GET'), await failed('/jobs/j1', 'GET')]).toEqual([
        'RequestError: POST /jobs: 409 upload the pack first',
        'RequestError: POST /environments/resolve: 503 from the Worker (it may still be deploying): Service Unavailable',
        'RequestError: GET /health: 404 from the Worker (it may still be deploying): There is nothing here yet',
        'answered 404',
      ]);
    } finally {
      await server.stop(true);
    }
  });
});

describe('a request the Worker refuses while it is redeployed', () => {
  test('is asked again until the deploy is done, said once, and a gateway\'s 503 page still fails it', async () => {
    const drain = 'armada is being redeployed and takes no new job until that is done; run again in a few minutes';
    let asked = 0;

    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const { pathname } = new URL(request.url);

        if (pathname === '/jobs') {
          asked += 1;
          const body = await request.text();

          // The drain refuses the first two, and the deploy is done for the third, which carries the same body.
          return asked <= 2 ? Response.json({ error: drain }, { status: 503 }) : Response.json({ id: `job of ${body}` });
        }

        return new Response('<html><head><title>Service Unavailable</title></head></html>', { status: 503, headers: { 'content-type': 'text/html' } });
      },
    });

    const said: string[] = [];
    const error = console.error;

    console.error = (...words: unknown[]) => {
      said.push(words.map(String).join(' '));
    };

    try {
      const armada = new Armada({ url: server.url.href, token: 't', account: 'a' });
      const created = await armada.post('/jobs', { label: 'train' });
      let gateway = '';

      try {
        await armada.call('/environments/resolve', { method: 'POST' });
      } catch (cause) {
        gateway = String(errorOf({ cause }));
      }

      expect({ created, asked, said, gateway }).toEqual({
        created: { id: 'job of {"label":"train"}' }, asked: 3, said: [`POST /jobs: ${drain}; asked again until the deploy is done`],
        gateway: 'RequestError: POST /environments/resolve: 503 from the Worker (it may still be deploying): Service Unavailable',
      });
    } finally {
      console.error = error;
      await server.stop(true);
    }
  });
});

describe('packing a commit', () => {
  test('a clone without the environment\'s commit packs from the root, and that pack checks out where the environment is', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-pack-'));

    try {
      const origin = join(scratch, 'origin');

      git(scratch, 'init', '-q', origin);
      writeFileSync(join(origin, 'a.txt'), 'one\n');
      git(origin, 'add', '.');
      git(origin, 'commit', '-qm', 'environment');
      const environment = git(origin, 'rev-parse', 'HEAD');

      writeFileSync(join(origin, 'b.txt'), 'two\n');
      git(origin, 'add', '.');
      git(origin, 'commit', '-qm', 'head');
      const head = git(origin, 'rev-parse', 'HEAD');

      git(scratch, 'clone', '-q', '--depth=1', `file://${origin}`, 'shallow');
      const shallow = join(scratch, 'shallow');

      expect([packBase(origin, environment), packBase(shallow, environment), packBase(origin, 'root')]).toEqual([environment, 'root', 'root']);
      // A container's checkout (`receive`, `history: commit`): the environment's commit from its preparation's pack,
      // then the head, packed in the shallow clone.
      const checkout = join(scratch, 'checkout');

      git(scratch, 'init', '-q', checkout);

      for (const { sha, from, base } of [{ sha: environment, from: origin, base: 'root' }, { sha: head, from: shallow, base: packBase(shallow, environment) }]) {
        const packing = join(scratch, `${sha}.pack`);

        await packTo(from, { sha, base, history: 'commit' }, packing);
        const pack = new Uint8Array(await Bun.file(packing).arrayBuffer());

        expect(Bun.spawnSync(['git', 'index-pack', '--stdin'], { cwd: checkout, env: scratchEnv(), stdin: pack, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);
        appendFileSync(join(checkout, '.git', 'shallow'), `${sha}\n`);
        git(checkout, 'checkout', '-q', '-f', '-B', 'armada', sha);
      }

      expect({ head: git(checkout, 'rev-parse', 'HEAD'), status: git(checkout, 'status', '--porcelain'), files: git(checkout, 'ls-files') }).toEqual({ head, status: '', files: 'a.txt\nb.txt' });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('a commit checkout', () => {
  test('takes a commit whose parent is an ancestor of the environment\'s, sharing a tree with it the checkout never held', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-pack-'));
    const origin = join(scratch, 'origin');
    const checkout = join(scratch, 'checkout');

    const commit = (message: string, files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(origin, path, '..'), { recursive: true });
        writeFileSync(join(origin, path), text);
      }

      git(origin, 'add', '.');
      git(origin, 'commit', '-qm', message);

      return git(origin, 'rev-parse', 'HEAD');
    };

    try {
      git(scratch, 'init', '-q', origin);
      const fork = commit('fork', { 'apps/a.txt': 'one\n', 'b.txt': 'b\n' });
      const environment = commit('environment', { 'apps/a.txt': 'two\n' });
      // A commit on the fork point, as `git commit-tree -p <fork>` makes one: its `apps` is the fork's.
      git(origin, 'checkout', '-q', fork);
      const head = commit('overlay', { 'c.txt': 'c\n' });

      git(scratch, 'init', '-q', checkout);

      // The environment's own commit run again packs nothing, and the overlay's pack carries what the checkout lacks.
      for (const [sha, base] of [[environment, 'root'], [environment, environment], [head, environment]] as const) {
        const packing = join(scratch, `${sha}.pack`);

        await packTo(origin, { sha, base, history: 'commit' }, packing);
        const pack = new Uint8Array(await Bun.file(packing).arrayBuffer());

        expect(Bun.spawnSync(['git', 'index-pack', '--stdin'], { cwd: checkout, env: scratchEnv(), stdin: pack, stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);
        appendFileSync(join(checkout, '.git', 'shallow'), `${sha}\n`);
        git(checkout, 'checkout', '-q', '-f', '-B', 'armada', sha);
      }

      expect({ head: git(checkout, 'rev-parse', 'HEAD'), a: git(checkout, 'show', 'HEAD:apps/a.txt'), status: git(checkout, 'status', '--porcelain') }).toEqual({ head, a: 'one', status: '' });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('the CLI\'s arguments', () => {
  test('with no command, or with --help, are answered with the usage; a wrong option says what to give instead', async () => {
    const requests: string[] = [];

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        requests.push(new URL(request.url).pathname);

        return Response.json({ error: 'no route' }, { status: 404 });
      },
    });

    const cli = async (...words: string[]) => {
      const ran = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), ...words], { env: { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't'.repeat(32) }, stdout: 'pipe', stderr: 'pipe' });

      return { exit: await ran.exited, said: await new Response(ran.stdout).text() + await new Response(ran.stderr).text() };
    };

    try {
      expect([await cli(), await cli('map', '--help')].map(({ exit, said }) => [exit, said.includes('\nUsage:\n')])).toEqual([[0, true], [0, true]]);

      // Each otherwise a valid map but for the word it names, refused before any request reaches the deployment.
      const wrong = await Promise.all(([
        [['map', '--times', '3', '--', 'true'], '--times'], [['map', '--times=3', '--time=3', '--', 'true'], '--time'], [['map', '-pool=1', '--times=3', '--', 'true'], '-pool'],
        [['map', '--times=0', '--', 'true'], '--times'], [['map', '--mode=slow', '--times=1', '--', 'true'], 'slow'], [['deploy', 'garbage'], 'garbage'], [['toString'], 'toString'],
        [['--pool=1'], 'no command'],
      ] as const).map(async ([words, named]) => {
        const ran = await cli(...words);

        return [ran.exit, ran.said.includes(named)];
      }));

      expect({ wrong, requests }).toEqual({ wrong: Array.from({ length: 8 }, () => [2, true]), requests: [] });
    } finally {
      await server.stop(true);
    }
  });

  test('are its own before --, every word after -- is the command\'s, and --connection wins over ARMADA_URL', async () => {
    const jobs: unknown[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        if (pathname === '/jobs') {
          jobs.push(await request.json());

          return Response.json({ id: 'j1' });
        }

        if (pathname === '/jobs/j1/events') return Response.json({ events: [], done: true });

        return Response.json({
          id: 'j1', label: '', phase: 'done', key: 'k', createdAt: 0, startedAt: 0, finishedAt: 1, vessels: [], problems: [], environment: null,
          tasks: { total: 2, queued: 0, running: 0, exited: 2, red: 0, failed: 0 },
        });
      },
    });

    const scratch = mkdtempSync(join(tmpdir(), 'armada-connection-'));
    const named = join(scratch, 'named.json');

    writeFileSync(named, JSON.stringify({ url: server.url.href, token: 't', account: '' }));

    try {
      const map = async (args: readonly string[], url: string) => await Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'map', ...args, '--times=2', '--', 'tool', '--output', '--items=x'], {
        env: { ...scratchEnv(), ARMADA_URL: url, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      }).exited;

      const argv = ['tool', '--output', '--items=x'];
      // Nothing listens on port 9: the named connection's server is the only one that can answer.
      const exits = [await map([], server.url.href), await map([`--connection=${named}`, '--mode=fast', '--cpu=AuthenticAMD/25/17,AuthenticAMD/26/17', '--budget=20', '--deadline=none', '--timeout=none', '--priority=-2', '--inputs=20261026120000-0123abcd'], 'http://127.0.0.1:9')];
      const job = { items: [{ item: 1, argv }, { item: 2, argv }], run: { kind: 'command' }, output: false };
      const genoa = { vendor: 'AuthenticAMD', family: 25, model: 17 };

      expect({ exits, jobs }).toMatchObject({ exits: [0, 0], jobs: [job, job] });
      // Each job's lease ends it once map has gone (#50).
      expect(jobs.map((each) => v.parse(JobSpecSchema, each)).map(({ deadline, timeout, mode, cpu, lease, budget, priority, inputs }) => [deadline, timeout, mode, cpu, lease, budget, priority, inputs]))
        .toEqual([[21600, 3600, 'efficient', undefined, true, undefined, 0, []], [null, null, 'fast', [genoa, { ...genoa, family: 26 }], true, 20, -2, ['20261026120000-0123abcd']]]);
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('a map deadline', () => {
  test('shorter than an explicit task timeout is refused before any request', async () => {
    const requests: string[] = [];

    const server = Bun.serve({ port: 0, fetch: (request) => {
      requests.push(new URL(request.url).pathname);

      return Response.json({});
    } });

    try {
      const cli = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), 'map', '--times=1', '--timeout=1800', '--deadline=1799', '--', 'true'], {
        env: { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      });

      expect({ exit: await cli.exited, requests }).toEqual({ exit: 2, requests: [] });
    } finally {
      await server.stop(true);
    }
  });
});

describe('the CLI following a job', () => {
  test('interrupted, it cancels the job and exits 2, even when the job finishes green while the cancel is answered', async () => {
    const seen: string[] = [];
    let polled: () => void = () => undefined;
    const polling = new Promise<void>((resolve) => { polled = resolve; });
    let cancelled = false;
    const green = { index: 0, kind: 'exited', exitCode: 0, seconds: 1, vessel: 'v1', attempt: 1, tail: '', output: false };

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        seen.push(`${request.method} ${pathname}`);

        if (pathname === '/jobs') return Response.json({ id: 'j1' });

        if (pathname === '/jobs/j1/events') {
          polled();

          return Response.json(cancelled ? { events: [{ seq: 1, outcome: green }], done: true } : { events: [], done: false });
        }

        if (pathname === '/jobs/j1/cancel') {
          cancelled = true;
          await Bun.sleep(2_500);

          return Response.json({ cancelled: 'j1' });
        }

        return Response.json({
          id: 'j1', label: '', phase: 'done', key: 'k', createdAt: 0, startedAt: 0, finishedAt: 1, vessels: [], problems: [], environment: null,
          tasks: { total: 1, queued: 0, running: 0, exited: 1, red: 0, failed: 0 },
        });
      },
    });

    try {
      const cli = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'map', '--times=1', '--', 'true'], {
        env: { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      });

      await polling;
      cli.kill('SIGINT');
      expect({ exit: await cli.exited, cancelled: seen.includes('POST /jobs/j1/cancel') }).toEqual({ exit: 2, cancelled: true });
    } finally {
      await server.stop(true);
    }
  });
});

describe('the CLI printing a map\'s results', () => {
  test('names each result\'s item, as JSON, on its line, whatever order the tasks finished in', async () => {
    const finished = [1, 0].map((index) => ({ index, kind: 'exited', exitCode: index, seconds: 1, vessel: 'v1', attempt: 1, tail: '', output: false }));

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);

        if (pathname === '/jobs') return Response.json({ id: 'j1' });

        // The second item's task finishes first.
        if (pathname === '/jobs/j1/events') return Response.json({ events: finished.map((outcome, at) => ({ seq: at + 1, outcome })), done: true });

        return Response.json({
          id: 'j1', label: '', phase: 'done', key: 'k', createdAt: 0, startedAt: 0, finishedAt: 1, vessels: [], problems: [], environment: null,
          tasks: { total: 2, queued: 0, running: 0, exited: 2, red: 1, failed: 0 },
        });
      },
    });

    try {
      const cli = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'map', '--items=-', '--', 'echo', '{item}'], {
        env: { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdin: new TextEncoder().encode('first target\nsecond target\n'), stdout: 'pipe', stderr: 'pipe',
      });

      const lines = (await new Response(cli.stdout).text()).split('\n').filter((line) => /^\s+\d+\s/u.test(line));
      const named = (line: string) => ['first target', 'second target'].find((item) => line.endsWith(`  ${JSON.stringify(item)}`));

      expect({ exit: await cli.exited, lines: lines.map((line) => [line.trim().split(/\s+/u)[0], named(line)]) })
        .toEqual({ exit: 1, lines: [['1', 'second target'], ['0', 'first target']] });
    } finally {
      await server.stop(true);
    }
  });
});

describe('the CLI mapping over a commit', () => {
  test('at another size than its run\'s, packs against the base its own environment resolves to', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-map-size-'));
    const repo = join(scratch, 'repo');
    const green = { index: 0, kind: 'exited', exitCode: 0, seconds: 1, vessel: 'v1', attempt: 1, tail: '', output: false };
    // The commit's parent, at which the commit's environment at its run's size, medium, is ready.
    let parent = '';
    const jobs: { base: string | undefined; size: string; shared: boolean }[] = [];
    const resolved: string[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        if (pathname === '/timings/proj') return Response.json({ rows: {}, files: {} });

        if (pathname === '/environments/resolve') {
          const { recipe } = v.parse(v.object({ recipe: RecipeSchema }), await request.json());

          resolved.push(recipe.size);

          return Response.json({ key: await environmentKey(recipe), base: recipe.size === 'medium' ? parent : 'root' });
        }

        if (pathname === '/jobs') {
          const { recipe, commit } = v.parse(JobSpecSchema, await request.json());

          // Whether the job's environment is the medium one, whose snapshot a size of the same disk would share.
          jobs.push({ base: commit?.base, size: recipe.size, shared: await environmentKey(recipe) === await environmentKey({ ...recipe, size: 'medium' }) });

          return Response.json({ id: 'j1' });
        }

        if (pathname === '/jobs/j1/events') return Response.json({ events: [{ seq: 1, outcome: green }], done: true });

        if (pathname === '/jobs/j1') {
          return Response.json({
            id: 'j1', label: '', phase: 'done', key: 'k', createdAt: 0, startedAt: 0, finishedAt: 1, vessels: [], problems: [], environment: null,
            tasks: { total: 1, queued: 0, running: 0, exited: 1, red: 0, failed: 0 },
          });
        }

        return request.method === 'HEAD' ? new Response(null) : Response.json({ ok: true });
      },
    });

    try {
      mkdirSync(repo);
      git(repo, 'init', '-q');
      writeFileSync(join(repo, '.armada.json'), JSON.stringify({ name: 'proj', environment: {}, plan: { command: ['plan'] }, task: { command: ['task'] } }));
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'one');
      parent = git(repo, 'rev-parse', 'HEAD').trim();
      writeFileSync(join(repo, 'two'), '');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'two');

      const cli = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'map', '--commit=HEAD', '--size=small', '--times=1', '--', 'true'], {
        cwd: repo, env: { ...scratchEnv(), HOME: scratch, ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      });

      const exit = await cli.exited;

      // A small environment is not the medium one, which alone is ready, so its job packs from the root: a pack against
      // the medium one's commit is refused by the Worker as packed against a gone environment. It resolves that one alone.
      expect({ exit, jobs, resolved }).toEqual({ exit: 0, jobs: [{ base: 'root', size: 'small', shared: false }], resolved: ['small'] });
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('the CLI mapping over a project\'s commit', () => {
  // 2026-11-10: a project's maps that named no CPU landed on hosts its CI's pin leaves out (AMD 25/1, x86-64-v3), where a
  // dense sum and a float64 rsqrt round apart from its pinned models', and two lanes took the reds for its defects.
  test('runs on the CPUs its .armada.json pins its tasks to, unless --cpu names others', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-map-cpu-'));
    const repo = join(scratch, 'repo');
    const green = { index: 0, kind: 'exited', exitCode: 0, seconds: 1, vessel: 'v1', attempt: 1, tail: '', output: false };
    const cpus: unknown[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        if (pathname === '/timings/proj') return Response.json({ rows: {}, files: {} });

        if (pathname === '/environments/resolve') {
          const { recipe } = v.parse(v.object({ recipe: RecipeSchema }), await request.json());

          return Response.json({ key: await environmentKey(recipe), base: 'root' });
        }

        if (pathname === '/jobs') {
          cpus.push(v.parse(JobSpecSchema, await request.json()).cpu ?? null);

          return Response.json({ id: 'j1' });
        }

        if (pathname === '/jobs/j1/events') return Response.json({ events: [{ seq: 1, outcome: green }], done: true });

        if (pathname === '/jobs/j1') {
          return Response.json({
            id: 'j1', label: '', phase: 'done', key: 'k', createdAt: 0, startedAt: 0, finishedAt: 1, vessels: [], problems: [], environment: null,
            tasks: { total: 1, queued: 0, running: 0, exited: 1, red: 0, failed: 0 },
          });
        }

        return request.method === 'HEAD' ? new Response(null) : Response.json({ ok: true });
      },
    });

    try {
      mkdirSync(repo);
      git(repo, 'init', '-q');
      writeFileSync(join(repo, '.armada.json'), JSON.stringify({
        name: 'proj', environment: {}, plan: { command: ['plan'] },
        task: { command: ['task'], cpu: [{ vendor: 'AuthenticAMD', family: 25, model: 17 }, { vendor: 'AuthenticAMD', family: 26, model: 17 }] },
      }));
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'one');

      const mapped = async (...cpu: string[]) => await Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'map', '--commit=HEAD', '--times=1', ...cpu, '--', 'true'], {
        cwd: repo, env: { ...scratchEnv(), HOME: scratch, ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      }).exited;

      const exits = [await mapped(), await mapped('--cpu=AuthenticAMD/25/1')];

      expect({ exits, cpus }).toEqual({
        exits: [0, 0],
        cpus: [[{ vendor: 'AuthenticAMD', family: 25, model: 17 }, { vendor: 'AuthenticAMD', family: 26, model: 17 }], [{ vendor: 'AuthenticAMD', family: 25, model: 1 }]],
      });
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('the CLI cancelling on an interrupt', () => {
  test('a second interrupt while the cancel is answered ends nothing early: it exits 2 once the job is cancelled', async () => {
    let polled: () => void = () => undefined;
    const polling = new Promise<void>((resolve) => { polled = resolve; });
    let answered = false;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        if (pathname === '/jobs') return Response.json({ id: 'j1' });

        if (pathname === '/jobs/j1/events') {
          polled();

          return Response.json({ events: [], done: false });
        }

        if (pathname === '/jobs/j1/cancel') {
          await Bun.sleep(1_500);
          answered = true;

          return Response.json({ cancelled: 'j1' });
        }

        return Response.json({});
      },
    });

    try {
      // `timeout` forwards the SIGTERM its group took to the CLI under it (lint-gate.sh's), a second one.
      const cli = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'map', '--times=1', '--', 'true'], {
        env: { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      });

      await polling;
      cli.kill('SIGTERM');
      await Bun.sleep(200);
      cli.kill('SIGTERM');
      expect({ exit: await cli.exited, signal: cli.signalCode, answered }).toEqual({ exit: 2, signal: null, answered: true });
    } finally {
      await server.stop(true);
    }
  });
});

/** The CLI's `command` run against `server`, a stand-in for the Worker: its exit and what it printed. */
async function cliAgainst(server: Bun.Server<undefined>, command: string, ...words: string[]) {
  const cli = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), command, ...words], { env: { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe' });

  return { exit: await cli.exited, out: await new Response(cli.stdout).text() };
}

describe('armada status', () => {
  test('prints one task\'s item, seconds and container after its job id, and refuses an index that is not one (#61)', async () => {
    const task = { job: 'j1', phase: 'done', index: 3, item: { files: ['tests/test_slow.py'] }, argv: ['pytest'], state: 'exited', attempt: 1, running: [], exitCode: 0, seconds: 412.5, vessel: 'v7' };
    const asked: string[] = [];

    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        asked.push(new URL(request.url).pathname);

        return Response.json(task);
      },
    });

    try {
      const status = async (...words: string[]) => await cliAgainst(server, 'status', ...words);

      const printed = await status('j1', '3');
      const refused = await status('j1', 'x');

      expect({ printed: [printed.exit, JSON.parse(printed.out)], refused: refused.exit, asked }).toEqual({ printed: [0, task], refused: 2, asked: ['/jobs/j1/tasks/3'] });
    } finally {
      await server.stop(true);
    }
  });
});

describe('armada artifacts', () => {
  test('extracts one task\'s artifacts after its job and prints each file, and exits 2 for a task that kept none', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-artifacts-'));
    const kept = join(scratch, 'kept');
    mkdirSync(join(kept, 'stalls'), { recursive: true });
    writeFileSync(join(kept, 'stalls', '3.12-7_9.txt'), 'Thread 1 (idle): "MainThread"\n');
    const archive = Bun.spawnSync(['tar', '-czf', '-', '-C', kept, '.'], { stdout: 'pipe' }).stdout;
    const asked: string[] = [];

    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        asked.push(path);

        return path === '/jobs/j1/tasks/3/artifacts' ? new Response(archive) : Response.json({ error: 'not found' }, { status: 404 });
      },
    });

    try {
      const artifacts = async (...words: string[]) => await cliAgainst(server, 'artifacts', ...words);

      const into = join(scratch, 'out');
      const extracted = await artifacts('j1', '3', into);
      const none = await artifacts('j1', '4', join(scratch, 'none'));

      expect({
        extracted: [extracted.exit, extracted.out, readFileSync(join(into, 'stalls', '3.12-7_9.txt'), 'utf8')],
        none: [none.exit, none.out, existsSync(join(scratch, 'none'))],
        refused: (await artifacts('j1', 'x', into)).exit,
        asked,
      }).toEqual({
        extracted: [0, `${join(into, 'stalls', '3.12-7_9.txt')}\n`, 'Thread 1 (idle): "MainThread"\n'],
        none: [2, '', false],
        refused: 2,
        asked: ['/jobs/j1/tasks/3/artifacts', '/jobs/j1/tasks/4/artifacts'],
      });
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('armada verdict', () => {
  test('prints the verdict armada run stored for the commit, and exits 0 green, 1 red and 2 with none', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'armada-verdict-'));
    const repo = join(scratch, 'repo');
    const stored = new Map<string, unknown>();

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const found = stored.get(new URL(request.url).pathname);

        return found === undefined ? Response.json({ error: 'not found' }, { status: 404 }) : Response.json(found);
      },
    });

    const verdict = async (...words: string[]) => {
      const cli = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'verdict', 'HEAD', ...words], {
        cwd: repo, env: { ...scratchEnv(), HOME: scratch, ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      });

      return { exit: await cli.exited, said: (await new Response(cli.stdout).text() + await new Response(cli.stderr).text()).trim() };
    };

    try {
      mkdirSync(repo);
      git(repo, 'init', '-q');
      writeFileSync(join(repo, '.armada.json'), JSON.stringify({ name: 'proj', environment: {}, plan: { command: ['plan'] }, task: { command: ['task'] } }));
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'one');
      const sha = git(repo, 'rev-parse', 'HEAD');
      const none = await verdict();
      const noneJson = await verdict('--json');
      const rows = [{ run: 'unit', exitCode: 0, seconds: 1, output: '' }, { run: 'e2e', exitCode: 1, seconds: 2, output: 'a real failure' }];

      stored.set(`/verdicts/proj/${sha}`, { sha, part: 'all', rows });
      const red = await verdict();
      const json = await verdict('--json');

      stored.set(`/verdicts/proj/${sha}`, { sha, part: 'all', rows: rows.slice(0, 1) });

      expect({ none, noneJson: noneJson.said.split('\n')[0], red: [red.exit, red.said.includes('RED  e2e') && red.said.endsWith(`FAIL: 1 of 2 rows green, proj ${sha}`)], json: [json.exit, JSON.parse(json.said)], green: await verdict() }).toEqual({
        none: { exit: 2, said: `proj ${sha} has no verdict; armada run ${sha.slice(0, 12)} grades one` },
        noneJson: 'null',
        red: [1, true],
        json: [1, { sha, part: 'all', rows }],
        green: { exit: 0, said: `PASS: 1 of 1 rows green, proj ${sha}` },
      });
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

/** How a test's runner answers `armada run` beyond its plan and verdict: the task's and the plan's exits, the plan and task
 *  configuration, and the timings it holds. */
interface Runner {
  readonly deadline?: number;
  readonly planDelayMs?: number;
  readonly taskExit?: number;
  readonly planExit?: number;
  readonly planConfig?: Json;
  readonly taskConfig?: Readonly<Record<string, Json>>;
  readonly timings?: Json;
  /** Each task's artifacts archive, one task each: the task job then lands these, every one with its archive. */
  readonly artifacts?: readonly Uint8Array[];
  /** More of `.armada.json`, and files beside it in the commit. */
  readonly config?: Readonly<Record<string, Json>>;
  readonly files?: Readonly<Record<string, string>>;
  /** Each task job then lands every one of its tasks, exiting with this for its item. */
  readonly exitOf?: (item: Json) => number;
  /** The verdict each task of this item writes in the job of this id, read as its output. */
  readonly verdictOf?: (item: Json, job: string) => Json;
  /** Whether the task of this item still runs, given the items of each task job created so far: its job's other tasks
   *  land meanwhile, and it lands once this says no. */
  readonly heldOf?: (item: Json, created: readonly (readonly Json[])[]) => boolean;
  /** Whether the task of this item in the job of this id is lost, its container gone quiet, rather than exited. */
  readonly lostOf?: (item: Json, job: string) => boolean;
  /** How a task job's task of this item ended beside others before it landed alone; undefined for one that did not. */
  readonly aloneOf?: (item: Json) => string | undefined;
  /** The base the runner resolves the environment's pack against, by how many times it was asked before: the root
   *  for each when absent. */
  readonly baseOf?: (asked: number) => string;
  /** The task job, counted from 1, whose creation the runner refuses. */
  readonly refuse?: number;
  /** The task job, counted from 1, whose results the runner no longer has. */
  readonly lose?: number;
  /** The task job, counted from 1, whose events the CLI cannot reach: each read of them fails its connection, as a
   *  network down past a read's outage, on a clock each pause moves on by what it waits. */
  readonly unreachable?: number;
  /** Run from a bare clone, with no checkout, as the webhook driver fetches a commit. */
  readonly bare?: boolean;
  /** Run from this directory of the checkout. */
  readonly within?: string;
  /** The timings upload is refused, as #43's 500 SQLITE_TOOBIG was. */
  readonly timingsRefused?: boolean;
  /** What a task of this item used, which its outcome says. */
  readonly usage?: (item: Json) => { readonly cpuSeconds: number; readonly peakMemory: number };
  /** How a task of this item ended, beside its exit: the tail of what it said, and whether the kernel killed it for
   *  want of memory. */
  readonly endOf?: (item: Json) => { readonly tail?: string; readonly oomKilled?: boolean; readonly capacity?: true };
  /** How long each task's artifacts archive takes to answer. */
  readonly archiveMs?: number;
  /** Runs in the CLI's HOME before it starts: what an earlier run left there. */
  readonly seeded?: (home: string) => void;
}

/** The host most containers ran on (2026-10-13). */
const ZEN4: Host = { vendor: 'AuthenticAMD', family: 25, model: 17, name: 'AMD EPYC', level: 4 };

describe('armada run', () => {
  /** `armada run HEAD …` in a one-commit repository, against a runner that answers the plan and the one task with
   *  these outputs: what the CLI printed, how it exited, and what it asked of the runner. */
  async function run(args: readonly string[], plan: Json, verdict: Json, runner: Runner = {}) {
    const { deadline, planDelayMs = 0, taskExit = 0, planExit = 0, planConfig = { command: ['plan'] }, taskConfig = {}, timings = { rows: {}, files: {} }, artifacts, exitOf, verdictOf, heldOf, lostOf, aloneOf, baseOf = () => 'root', refuse, lose, timingsRefused, usage, endOf, archiveMs = 0 } = runner;
    const scratch = mkdtempSync(join(tmpdir(), 'armada-run-'));
    const repo = join(scratch, 'repo');
    const commands: string[][] = [];
    const bodies: unknown[] = [];
    // Each timings upload's body.
    const timed: unknown[] = [];
    const seen: string[] = [];
    const cancelled: string[] = [];
    // Each task job's items, by its id: the first is `tasks`, the next `tasks-2` and on.
    const tasked = new Map<string, Json[]>();
    // In order, each task job's creation and each archive asked for, and the most archives asked for at once.
    const order: string[] = [];
    const archiving = { now: 0, most: 0 };
    const outcome = { index: 0, kind: 'exited', exitCode: 0, seconds: 1, vessel: 'v1', attempt: 1, tail: '', output: true, host: ZEN4 };

    /** What job `id` lands, the one description its events and its status both read: each task's exit code. The plan
     *  lands one task; a task job, each of its items by `exitOf`, else each artifacts archive green, else one task. */
    const exitsOf = (id: string): number[] => {
      const items = tasked.get(id);

      if (items === undefined) return [planExit];

      if (exitOf !== undefined) return items.map(exitOf);

      return artifacts === undefined ? [taskExit] : artifacts.map(() => 0);
    };

    const status = (id: string) => {
      const exits = exitsOf(id);

      return {
        id, label: '', phase: 'done', key: 'k'.repeat(64), createdAt: 0, startedAt: 0, finishedAt: 1, vessels: [], problems: [], environment: null,
        tasks: { total: exits.length, queued: 0, running: 0, exited: exits.length, red: exits.filter((exit) => exit !== 0).length, failed: 0 },
      };
    };

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);

        seen.push(`${request.method} ${pathname.split('/').slice(0, 3).join('/')}`);

        if (pathname.endsWith('/cancel')) cancelled.push(pathname.split('/')[2] ?? '');

        if (pathname === '/environments/resolve') return Response.json({ key: 'k'.repeat(64), base: baseOf(seen.filter((each) => each === 'POST /environments/resolve').length - 1) });

        if (pathname === '/timings/proj' && request.method === 'GET') return Response.json(timings);

        if (pathname === '/timings/proj' && request.method === 'POST') {
          timed.push(await request.json());

          if (timingsRefused === true) return Response.json({ error: 'string or blob too big: SQLITE_TOOBIG' }, { status: 500 });
        }

        if (pathname === '/jobs') {
          const body: unknown = await request.json();
          const { items } = v.parse(v.object({ items: v.array(v.object({ item: JsonSchema, argv: v.array(v.string()) })) }), body);

          bodies.push(body);
          commands.push(items[0]?.argv ?? []);

          if (commands.at(-1)?.includes('task') !== true) return Response.json({ id: 'plan' });

          if (tasked.size + 1 === refuse) return Response.json({ error: 'refused' }, { status: 400 });
          const id = tasked.size === 0 ? 'tasks' : `tasks-${String(tasked.size + 1)}`;

          tasked.set(id, items.map(({ item }) => item));
          order.push(`job ${id}`);

          return Response.json({ id });
        }

        const job = pathname.split('/')[2] ?? '';

        if (lose !== undefined && job === (lose === 1 ? 'tasks' : `tasks-${String(lose)}`) && !pathname.endsWith('/cancel')) return Response.json({ error: 'no such job' }, { status: 404 });

        if (pathname.endsWith('/events')) {
          // A task job of artifacts lands each task with its archive.
          const archives = tasked.has(job) && artifacts !== undefined;

          const items = tasked.get(job) ?? [];
          const created = [...tasked.values()];
          const held = (item: Json | undefined) => item !== undefined && heldOf?.(item, created) === true;

          return Response.json({
            events: exitsOf(job).flatMap((exitCode, index) => {
              const item = items[index];

              if (held(item)) return [];
              const used = item === undefined ? undefined : usage?.(item);
              const ended = item === undefined ? undefined : endOf?.(item);
              const exited = { ...outcome, index, exitCode, artifacts: archives, ...used, ...ended };
              const landed = item !== undefined && lostOf?.(item, job) === true ? { ...exited, kind: 'failed', reason: 'lost', exitCode: -1, tail: 'the container went quiet', output: false } : exited;
              const aloneAfter = item === undefined ? undefined : aloneOf?.(item);

              return [{ seq: index + 1, outcome: aloneAfter === undefined ? landed : { ...landed, aloneAfter } }];
            }),
            done: !items.some(held),
          });
        }

        const archive = /^\/jobs\/[^/]+\/tasks\/(\d+)\/artifacts$/u.exec(pathname)?.[1];

        if (archive !== undefined) {
          order.push(`archive ${job}`);
          archiving.now += 1;
          archiving.most = Math.max(archiving.most, archiving.now);
          await Bun.sleep(archiveMs);
          archiving.now -= 1;

          return new Response(artifacts?.[Number(archive)]);
        }

        if (pathname === '/jobs/plan/tasks/0/output') {
          if (planDelayMs > 0) await Bun.sleep(planDelayMs);

          return new Response(JSON.stringify(plan));
        }

        const output = /^\/jobs\/([^/]+)\/tasks\/(\d+)\/output$/u.exec(pathname);
        const outputItem = output === null ? undefined : tasked.get(output[1] ?? '')?.[Number(output[2])];

        if (verdictOf !== undefined && output !== null && outputItem !== undefined) return new Response(JSON.stringify(verdictOf(outputItem, output[1] ?? '')));

        if (pathname === '/jobs/tasks/tasks/0/output') return new Response(JSON.stringify(verdict));

        if (pathname.startsWith('/jobs/')) return Response.json(status(pathname.split('/')[2] ?? ''));

        return request.method === 'HEAD' ? new Response(null) : Response.json({ ok: true });
      },
    });

    try {
      mkdirSync(repo);
      git(repo, 'init', '-q');

      for (const [file, text] of Object.entries(runner.files ?? {})) {
        mkdirSync(join(repo, file, '..'), { recursive: true });
        writeFileSync(join(repo, file), text);
      }

      writeFileSync(join(repo, '.armada.json'), JSON.stringify({ name: 'proj', deadline, environment: {}, plan: planConfig, task: { command: ['task', '{out}'], ...taskConfig }, ...runner.config }));
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'one');

      if (runner.bare === true) git(scratch, 'clone', '-q', '--bare', repo, 'repo.git');

      runner.seeded?.(scratch);

      // The CLI's own process given the unreachable job's failing reads and the clock its pauses move (`unreachable`).
      const cut = runner.unreachable === undefined ? [] : ['--preload', join(scratch, 'unreachable.ts')];

      if (runner.unreachable !== undefined) {
        const job = runner.unreachable === 1 ? 'tasks' : `tasks-${String(runner.unreachable)}`;

        writeFileSync(join(scratch, 'unreachable.ts'), `const fetched = globalThis.fetch;
const slept = Bun.sleep;
const now = Date.now;
let skipped = 0;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (new URL(input instanceof Request ? input.url : input).pathname.startsWith('/jobs/${job}/events')) throw new Error('certificate has expired');
  return await fetched(input, init);
}, { preconnect: fetched.preconnect });
Bun.sleep = async (ms: number | Date) => { skipped += ms instanceof Date ? 0 : ms; await slept(0); };
Date.now = () => now() + skipped;
`);
      }

      const cli = Bun.spawn(['bun', ...cut, join(import.meta.dir, '..', 'src', 'cli.ts'), 'run', 'HEAD', ...args], {
        cwd: runner.bare === true ? join(scratch, 'repo.git') : join(repo, runner.within ?? ''), env: { ...scratchEnv(), HOME: scratch, ARMADA_URL: server.url.href, ARMADA_TOKEN: 't' }, stdout: 'pipe', stderr: 'pipe',
      });

      const exit = await cli.exited;
      const stdout = await new Response(cli.stdout).text();
      const stderr = await new Response(cli.stderr).text();
      // The report it names, where `--json` leaves stdout to the result, and the evidence each artifact directory holds,
      // read before its home goes.
      const path = /^report: (.+)$/mu.exec(`${stdout}\n${stderr}`)?.[1];
      const report = path === undefined || !existsSync(path) ? '' : readFileSync(path, 'utf8');
      const directories = report === '' ? {} : v.parse(v.looseObject({ artifacts: v.optional(v.record(v.string(), v.string()), {}) }), JSON.parse(report)).artifacts;
      const evidence = Object.fromEntries(Object.entries(directories).map(([index, dir]) => [index, { dir, files: Object.fromEntries(readdirSync(dir).map((file) => [file, readFileSync(join(dir, file), 'utf8')])) }]));

      const records = existsSync(join(scratch, '.local', 'state', 'armada', 'runs')) ? readdirSync(join(scratch, '.local', 'state', 'armada', 'runs')).toSorted() : [];

      return { exit, stdout, stderr, commands, bodies, timed, seen, cancelled, report, evidence, order, archiving, records };
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** A commit with three environments: the project's, and py312 and py314 over it, each installing its own Python. */
  const environments = {
    config: { environment: { install: 'ci/install.sh' }, environments: { py312: { install: 'ci/py312.sh' }, py314: { install: 'ci/py314.sh' } } },
    files: { 'ci/install.sh': 'echo project', 'ci/py312.sh': 'echo 3.12', 'ci/py314.sh': 'echo 3.14' },
  };

  /** Each task job a run started: its environment's install, each task's argv, and its pool. */
  const taskJobs = (bodies: readonly unknown[]) => bodies.slice(1).map((body) => {
    const { recipe, items, pool } = v.parse(v.object({ recipe: v.object({ install: v.string() }), items: v.array(v.object({ argv: v.array(v.string()) })), pool: v.number() }), body);

    return { install: recipe.install, argv: items.map(({ argv }) => argv), pool };
  });

  const reportOf = (report: string) => v.parse(v.looseObject({
    graded: v.string(), problems: v.array(v.string()), verdicts: v.object({ rows: v.array(v.looseObject({ name: v.string(), exitCode: v.number() })) }),
    jobs: v.optional(v.array(v.looseObject({ environment: v.string(), job: v.string() }))),
  }), JSON.parse(report));

  const exitOf = (item: Json) => v.is(v.object({ name: v.literal('red') }), item) ? 1 : 0;

  test('runs each environment\'s entries in a task job of its own, {index} the plan\'s, and grades every row as one run (#31)', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'b', environment: 'py314' }, { name: 'red', environment: 'py314' }, { name: 'd', environment: 'py312' }] };
    const ran = await run([], plan, {}, { ...environments, config: { ...environments.config, pool: 6 }, taskConfig: { command: ['task', '{name}', '{index}'], verdict: false }, exitOf });
    const report = reportOf(ran.report);

    // The jobs are made at once, so the runner may get them in any order: each is told by its environment's install.
    const byInstall = Object.fromEntries(taskJobs(ran.bodies).map(({ install, argv, pool }) => [install, { argv, pool }]));

    expect({
      exit: ran.exit, jobs: byInstall, rows: report.verdicts.rows.map(({ name, exitCode }) => [name, exitCode]),
      each: report.jobs?.map(({ environment }) => environment), ids: report.jobs?.map(({ job }) => job).toSorted((left, right) => left.localeCompare(right)),
    }).toEqual({
      exit: 1,
      jobs: {
        'echo project': { argv: [['task', 'a', '0']], pool: 1 },
        'echo 3.14': { argv: [['task', 'b', '1'], ['task', 'red', '2']], pool: 2 },
        'echo 3.12': { argv: [['task', 'd', '3']], pool: 1 },
      },
      rows: [['a', 0], ['b', 0], ['red', 1], ['d', 0]],
      each: ['', 'py314', 'py312'],
      ids: ['tasks', 'tasks-2', 'tasks-3'],
    });
  });

  test('packs its task job against the environment as it is when the job opens, not as it was before its plan or its uploads (#39)', async () => {
    const plan: Json = { include: [{ name: 'a' }] };
    const planConfig = { command: ['sh', '-c', `echo '${JSON.stringify(plan)}'`], local: true };

    // The environment holds the commit when the run starts, and is gone once the local plan is done, or once the
    // uploads after it are.
    const bases = await Promise.all([1, 2].map(async (gone) => {
      const ran = await run([], plan, {}, { planConfig, taskConfig: { verdict: false }, baseOf: (asked) => asked < gone ? 'HEAD' : 'root' });

      return [ran.exit, ...ran.bodies.map((body) => v.parse(v.object({ commit: v.object({ base: v.string() }) }), body).commit.base)];
    }));

    expect(bases).toEqual([[0, 'root'], [0, 'root']]);
  });

  test('passes a row its task reported green only alone, after failing beside others, and says so in every row it reported (#38), each naming its host (#40)', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] };
    const aloneOf = (item: Json) => v.is(v.object({ name: v.literal('b') }), item) ? 'exit 1' : undefined;
    const rows = v.array(v.looseObject({ name: v.string(), exitCode: v.number(), aloneAfter: v.optional(v.string()), host: v.optional(HostSchema) }));
    const ran = await run(['--json'], plan, {}, { taskConfig: { command: ['task', '{name}'], verdict: false }, exitOf: () => 0, aloneOf });
    const said = v.parse(v.looseObject({ rows }), JSON.parse(ran.stdout)).rows;
    const reported = v.parse(v.looseObject({ verdicts: v.object({ rows }) }), JSON.parse(ran.report)).verdicts.rows;
    const shown = (each: v.InferOutput<typeof rows>) => each.map(({ name, exitCode, aloneAfter, host }) => [name, exitCode, aloneAfter ?? null, host]);
    const rowsOfRun = [['a', 0, null, ZEN4], ['b', 0, 'exit 1', ZEN4], ['c', 0, null, ZEN4]];

    expect({ exit: ran.exit, said: shown(said), reported: shown(reported) }).toEqual({ exit: 0, said: rowsOfRun, reported: rowsOfRun });
  });

  test('runs every environment at once within the pool, each job on at least its widest gang, and refuses a plan that needs more (#31)', async () => {
    const gang = await run([], { include: [{ name: 'a' }, { name: 'g', environment: 'py314', gang: 6 }] }, {}, { ...environments, config: { ...environments.config, pool: 8 }, taskConfig: { verdict: false }, exitOf });
    const three: Json = { include: [{ name: 'a' }, { name: 'b', environment: 'py314' }, { name: 'c', environment: 'py312' }] };
    const crowded = await run([], three, {}, { ...environments, config: { ...environments.config, pool: 2 }, taskConfig: { verdict: false }, exitOf });
    // A gang wider than the pool counts whole toward what the plan needs.
    const wide = await run([], { include: [{ name: 'a' }, { name: 'g', environment: 'py314', gang: 6 }] }, {}, { ...environments, config: { ...environments.config, pool: 4 }, taskConfig: { verdict: false }, exitOf });
    const said = [crowded, wide].map((ran) => reportOf(ran.report).problems.find((problem) => problem.includes('containers')) ?? '');

    expect({ gang: [gang.exit, taskJobs(gang.bodies).map(({ pool }) => pool).toSorted((left, right) => left - right)], refused: [crowded, wide].map((ran) => [ran.exit, taskJobs(ran.bodies).length, reportOf(ran.report).graded]), need: said.map((problem) => /need (\d+) containers/u.exec(problem)?.[1]) })
      .toEqual({ gang: [0, [1, 6]], refused: [[2, 0, 'not graded'], [2, 0, 'not graded']], need: ['3', '7'] });
  });

  test('a CLI pool bounds the run below the commit\'s, and its verdict is still the commit\'s', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }] };
    const bounded = await run(['--pool=2'], plan, {}, { config: { pool: 8 }, taskConfig: { verdict: false }, exitOf });
    const above = await run(['--pool=20'], plan, {}, { config: { pool: 3 }, taskConfig: { verdict: false }, exitOf });

    expect({ bounded: [bounded.exit, taskJobs(bounded.bodies).map(({ pool }) => pool)], above: [above.exit, taskJobs(above.bodies).map(({ pool }) => pool)] })
      .toEqual({ bounded: [0, [2]], above: [0, [3]] });
    expect(reportOf(bounded.report).graded).not.toBe('not graded');
  });

  test('is not graded, and leaves no task job running, when the plan names an unknown environment or a task job does not start (#31)', async () => {
    const unknown = await run([], { include: [{ name: 'a' }, { name: 'b', environment: 'py399' }] }, {}, { ...environments, taskConfig: { verdict: false }, exitOf });
    const refused = await run([], { include: [{ name: 'a' }, { name: 'b', environment: 'py314' }] }, {}, { ...environments, taskConfig: { verdict: false }, exitOf, refuse: 2 });
    // The runner loses the second job's results while it is followed.
    const lost = await run([], { include: [{ name: 'a' }, { name: 'b', environment: 'py314' }] }, {}, { ...environments, taskConfig: { verdict: false }, exitOf, lose: 2 });

    expect([unknown, refused].map((ran) => ({ exit: ran.exit, started: taskJobs(ran.bodies).length, cancelled: ran.cancelled, graded: reportOf(ran.report).graded })))
      .toEqual([{ exit: 2, started: 0, cancelled: [], graded: 'not graded' }, { exit: 2, started: 2, cancelled: ['tasks'], graded: 'not graded' }]);
    expect({ exit: lost.exit, cancelled: lost.cancelled.toSorted((left, right) => left.localeCompare(right)) }).toEqual({ exit: 2, cancelled: ['tasks', 'tasks-2'] });
    // The runner cannot be reached for the second job's results past a read's outage: the run is not graded, and its
    // jobs are left to finish, a cancel reaching nothing.
    const cut = await run([], { include: [{ name: 'a' }, { name: 'b', environment: 'py314' }] }, {}, { ...environments, taskConfig: { verdict: false }, exitOf, unreachable: 2 });

    expect({ exit: cut.exit, cancelled: cut.cancelled }).toEqual({ exit: 2, cancelled: [] });
    expect(reportOf(unknown.report).problems.some((problem) => problem.includes('py399'))).toBe(true);
  });

  test('names a task by its configured key, even its environment (#31)', async () => {
    const plan = { include: [{ name: 'smoke', environment: 'py312' }, { name: 'smoke', environment: 'py314' }] };
    const ran = await run([], plan, {}, { ...environments, taskConfig: { name: 'environment', verdict: false }, exitOf });

    expect({ exit: ran.exit, rows: reportOf(ran.report).verdicts.rows.map(({ name }) => name) }).toEqual({ exit: 0, rows: ['py312', 'py314'] });
  });

  test('defaults below GitHub\'s 40-minute timeout, and a CLI deadline overrides the commit\'s config', async () => {
    const plan = { include: [{ name: 'a', rows: ['x'] }] };
    const verdict = { rows: [{ name: 'x', exitCode: 0 }] };
    const defaults = await run([], plan, verdict);
    const override = await run(['--deadline=60'], plan, verdict, { deadline: 2100 });

    for (const [ran, most] of [[defaults, 1800], [override, 60]] as const) {
      expect(ran.exit).toBe(0);
      expect(ran.bodies).toHaveLength(2);

      for (const body of ran.bodies) {
        const { deadline: bound, timeout } = v.parse(v.object({ deadline: v.number(), timeout: v.number() }), body);

        expect(bound).toBeGreaterThan(0);
        expect(bound).toBeLessThanOrEqual(most);
        expect(timeout).toBeLessThanOrEqual(bound);
      }
    }
  });

  test('the plan and task jobs share one CI deadline rather than each getting a fresh one', async () => {
    const ran = await run([], { include: [{ name: 'a', rows: ['x'] }] }, { rows: [{ name: 'x', exitCode: 0 }] }, { deadline: 30, planDelayMs: 1100 });
    const bounds = ran.bodies.map((body) => v.parse(v.object({ deadline: v.number() }), body).deadline);

    expect(ran.exit).toBe(0);
    expect(bounds).toHaveLength(2);
    expect(bounds[0]).toBeLessThanOrEqual(30);
    expect(bounds[1]).toBeLessThan(bounds[0] ?? 0);
  });

  test('a local plan is bounded by the same CI deadline', async () => {
    const ran = await run(['--deadline=1'], null, null, { planConfig: { command: [process.execPath, '-e', 'await Bun.sleep(10000)'], local: true } });

    const report = v.parse(v.looseObject({ graded: v.string(), problems: v.array(v.string()) }), JSON.parse(ran.report));

    // Stopped at the deadline, not after the plan's 10 s, and said in the run's report.
    expect({ exit: ran.exit, commands: ran.commands.length, graded: report.graded, deadline: report.problems.some((problem) => problem.includes('CiDeadlineExceeded')) })
      .toEqual({ exit: 2, commands: 0, graded: 'not graded', deadline: true });
  });

  test('an invalid deadline is refused before submitting anything', async () => {
    const ran = await run(['--deadline=0'], null, null);

    expect(ran.exit).toBe(2);
    expect(ran.seen).toHaveLength(0);
    expect(ran.stderr).toContain('--deadline takes a positive whole number');
  });

  test('words after -- reach the plan, and a narrowed run stores neither the verdict nor its timings; a full one both', async () => {
    const full = await run([], { include: [{ name: 'a', rows: ['x'] }] }, { rows: [{ name: 'x', exitCode: 0, seconds: 2 }] });
    const ran = await run(['--priority=7', '--', '--tier', 'fast'], { include: [{ name: 'a', rows: ['x'] }] }, { rows: [{ name: 'x', exitCode: 0, seconds: 2 }] });
    const told = (each: typeof ran) => ({ verdicts: each.seen.filter((one) => one.startsWith('PUT /verdicts')), timings: each.seen.includes('POST /timings/proj') });
    const sent = (each: typeof ran) => each.bodies.map((body) => v.parse(JobSpecSchema, body)).map(({ lease, priority }) => [lease, priority]);

    // Every job of a run is leased (#50), and each carries the run's priority (#60).
    expect({ exit: ran.exit, plan: ran.commands[0]?.slice(-3), narrowed: told(ran), full: told(full), sent: [sent(full), sent(ran)] }).toEqual({
      exit: 0, plan: ['plan', '--tier', 'fast'], narrowed: { verdicts: [], timings: false }, full: { verdicts: ['PUT /verdicts/proj'], timings: true }, sent: [[[true, 0], [true, 0]], [[true, 7], [true, 7]]],
    });
  });

  // 2026-10-16: a project kept the timings of every row a run ever named, and the answer, which each job of a run
  // carries in its stored spec, outgrew what the platform stores: every `armada run` was refused SQLITE_TOOBIG.
  test('a full run names what its project keeps: the rows its plan named or its tasks reported, its commit\'s files, and its tasks', async () => {
    const plan = { include: [{ name: 'a', rows: [{ name: 'x', files: ['sub/x.py'] }, { name: 'y', files: ['y.py'] }] }] };
    const kept = { rows: { z: 2, old: 3 }, files: {} };
    // One task cut off before its second row, run from a directory of the checkout.
    const cut = await run([], plan, { rows: [{ name: 'x', exitCode: 0, seconds: 4, timings: { 'sub/x.py': 3 } }] }, { files: { 'sub/x.py': '', 'y.py': '' }, within: 'sub' });
    const unnamed = await run([], { include: [{ name: 'b' }] }, { rows: [{ name: 'z', exitCode: 0, seconds: 1 }] }, { timings: kept });
    // The same task, failed before it reported a row: the rows it owns are not known, so every one kept stays.
    const silent = await run([], { include: [{ name: 'b' }] }, null, { taskExit: 1, timings: kept });

    expect([...cut.timed, ...unnamed.timed, ...silent.timed].map((body) => v.parse(v.looseObject({ keep: v.unknown() }), body).keep)).toEqual([
      { rows: ['x', 'y'], files: ['.armada.json', 'sub/x.py', 'y.py'], tasks: ['a'] },
      { rows: ['b', 'z'], files: ['.armada.json'], tasks: ['b'] },
      { rows: ['b', 'z', 'old'], files: ['.armada.json'], tasks: ['b'] },
    ]);
  });

  // #43: the upload was refused after a green verdict, the run exited non-zero with no report line, and a release read it red.
  test('a green run whose timings are refused stays green, says so, and names its report', async () => {
    const ran = await run([], { include: [{ name: 'a', rows: ['x'] }] }, { rows: [{ name: 'x', exitCode: 0, seconds: 2 }] }, { timingsRefused: true });
    const said = ran.stdout + ran.stderr;

    expect({ exit: ran.exit, uploaded: ran.seen.includes('POST /timings/proj'), noted: said.includes('timings were not recorded'), pass: said.includes('PASS'), report: /report: \S+/u.test(said) })
      .toEqual({ exit: 0, uploaded: true, noted: true, pass: true, report: true });
  });

  // #46: two runs out of time posted nothing, and the next plan weighed its files as the runs before had.
  test('an ungraded run stores no verdict but records its green rows\' timings, without a file a missing row shares', async () => {
    const plan = { include: [{ name: 'a', rows: [{ name: 'x', files: ['x.py', 'shared.py'] }, { name: 'y', files: ['shared.py'] }] }] };
    const ran = await run([], plan, { rows: [{ name: 'x', exitCode: 0, seconds: 4, timings: { 'x.py': 3, 'shared.py': 1 } }] });

    expect({ exit: ran.exit, graded: ran.stdout.includes('NOT GRADED'), verdicts: ran.seen.filter((one) => one.startsWith('PUT /verdicts')), timed: ran.timed })
      .toEqual({ exit: 2, graded: true, verdicts: [], timed: [expect.objectContaining({ rows: { x: 4 }, files: { 'x.py': 3 } })] });
  });

  // Dew, 2026-11-07: base/kernels' groups ran past their deadline run after run, each plan packing them as before, as a
  // row its deadline cut short recorded no time; and its plan weighs a file by the file timings, which a red row leaves
  // out. A row its task never started (`unobserved`) has no time: it enters neither, and a file it shares with a timed
  // row is not timed whole.
  test('a row its task\'s deadline cut short is timed at the least it needs, in its rows and its file; a row never started, or red otherwise, not at all', async () => {
    const plan = { include: [{ name: 'a', rows: [{ name: 'x', files: ['x.py'] }, { name: 'g1', files: ['g.py'] }, { name: 'g2', files: ['g.py'] },
      { name: 'y', files: ['y.py'] }, { name: 'z', files: ['z.py'] }] }] };

    const ran = await run([], plan, { rows: [
      { name: 'x', exitCode: 1, seconds: 351, kind: 'deadline', timings: { 'x.py': 351 } },
      { name: 'g1', exitCode: 1, seconds: 300, kind: 'deadline', timings: { 'g.py': 300 } },
      { name: 'g2', exitCode: 1, seconds: 0, kind: 'deadline', unobserved: true, timings: { 'g.py': 0 } },
      { name: 'y', exitCode: 1, seconds: 2, timings: { 'y.py': 2 } },
      { name: 'z', exitCode: 0, seconds: 5, timings: { 'z.py': 5 } }] });

    expect(ran.timed.map((body) => v.parse(v.looseObject({ rows: v.unknown(), files: v.unknown() }), body)).map(({ rows, files }) => ({ rows, files })))
      .toEqual([{ rows: { x: 351, g1: 300, z: 5 }, files: { 'x.py': 351, 'z.py': 5 } }]);
  });

  // #64: one size served a whole run, the smallest its heaviest task fit, so a few tests that could use more cores ran
  // on 4 vCPUs beside the rest.
  test('runs each size\'s tasks in a job of its own: an entry\'s own size, else under auto the one its last runs needed, and records each task\'s use', async () => {
    const GIB = 2 ** 30;
    const plan: Json = { include: [{ name: 'heavy' }, { name: 'light' }, { name: 'declared', size: 'large' }, { name: 'new' }] };
    // The last runs: heavy kept 3.5 cores busy on a medium container, light under one; new has run on none.
    const timings = { rows: {}, files: {}, usage: { memory: GIB, cores: 3.5 }, tasks: { heavy: { memory: GIB, cores: 3.5 }, light: { memory: GIB, cores: 0.8 } } };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;

    const ran = await run([], plan, {}, {
      config: { size: 'auto' }, taskConfig: { verdict: false }, timings, exitOf: () => 0,
      usage: (item) => ({ cpuSeconds: nameOf(item) === 'heavy' ? 5 : 0.5, peakMemory: GIB }),
    });

    const jobs = ran.bodies.map((body) => v.parse(v.object({ recipe: v.object({ size: v.string() }), items: v.array(v.object({ item: JsonSchema })) }), body))
      .filter(({ items }) => items.length > 0 && JSON.stringify(items[0]?.item) !== '{}').map(({ recipe, items }) => [recipe.size, items.map(({ item }) => nameOf(item))]);

    const [recorded] = ran.timed.map((body) => v.parse(v.object({ tasks: v.record(v.string(), v.object({ cores: v.number(), memory: v.number() })), keep: v.object({ tasks: v.array(v.string()) }) }), body));

    expect({ exit: ran.exit, jobs, tasks: recorded?.tasks, keep: recorded?.keep.tasks }).toEqual({
      exit: 0, jobs: [['medium', ['light', 'new']], ['large', ['heavy', 'declared']]],
      tasks: { heavy: { cores: 5, memory: GIB }, light: { cores: 0.5, memory: GIB }, declared: { cores: 0.5, memory: GIB }, new: { cores: 0.5, memory: GIB } }, keep: ['heavy', 'light', 'declared', 'new'],
    });
  });

  // #65: a cell of Dew's accuracy gate pooled 512 to 2048 draws in one task of 12 to 35 minutes, as no task could wait on
  // others: the cell's wall was one container's.
  test('runs a judge after the map tasks it names, given their artifacts, its container taking only its own, its row the verdict; one whose map task failed fails naming it', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'plain' }, { name: 'j', after: ['a', 'b'] }, { name: 'k', after: ['c'] }] };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    writeFileSync(join(drawn, 'draws.json'), '[]');
    // Each task keeps its draws as its artifacts.
    const draws = Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json']).stdout;

    const ran = await run(['--json'], plan, {}, { taskConfig: { verdict: false, logs: 'failed' }, exitOf: (item) => nameOf(item) === 'c' ? 1 : 0, artifacts: [draws, draws, draws, draws] });

    rmSync(drawn, { recursive: true, force: true });

    const Body = v.object({
      items: v.array(v.object({ item: JsonSchema, inputs: v.optional(v.array(v.string())) })), inputs: v.optional(v.array(v.string())), inputsAt: v.optional(v.string()),
      files: v.optional(v.record(v.string(), v.string())), logs: v.optional(v.string()),
    });

    const jobs = ran.bodies.map((body) => v.parse(Body, body))
      .filter(({ items }) => items.length > 0 && JSON.stringify(items[0]?.item) !== '{}')
      .map(({ items, inputs, inputsAt, files, logs }) => ({
        items: items.map(({ item }) => nameOf(item)), inputs, inputsAt, own: items.map((task) => task.inputs), logs, after: files?.['after.json'] === undefined ? undefined : JSON.parse(files['after.json']),
      }));

    const { rows } = v.parse(v.object({ rows: v.array(v.object({ name: v.string(), exitCode: v.number(), output: v.string() })) }), JSON.parse(ran.stdout));

    const [recorded] = ran.timed.map((body) => v.parse(v.object({ rows: v.record(v.string(), v.number()) }), body).rows);

    expect({ exit: ran.exit, jobs, rows: rows.map(({ name, exitCode }) => [name, exitCode]), why: rows.find(({ name }) => name === 'k')?.output, recorded }).toEqual({
      exit: 1, recorded: { a: 1, b: 1, plain: 1, j: 1 },
      jobs: [{ items: ['plain'], inputs: undefined, inputsAt: undefined, own: [undefined], logs: 'failed', after: undefined },
        { items: ['a', 'b', 'c'], inputs: undefined, inputsAt: undefined, own: [undefined, undefined, undefined], logs: 'failed', after: undefined },
        { items: ['j'], inputs: ['tasks-2/0', 'tasks-2/1'], inputsAt: 'task', own: [['tasks-2/0', 'tasks-2/1']], logs: 'failed', after: { j: ['/armada/inputs/tasks-2/0', '/armada/inputs/tasks-2/1'] } }],
      rows: [['plain', 0], ['j', 0], ['k', 1]], why: 'its map tasks did not all pass: c RED (exit 1)',
    });
  });

  // Dew's base/kernels, 2026-11-09: a map task "exited 1 after 437 s", its judge's row saying only that its map tasks
  // did not all pass, and nothing kept to attribute it by.
  test('a judge whose map task failed names how it ended: the kernel\'s kill for memory, a signal, and the tail of what it said', async () => {
    const plan: Json = { include: [{ name: 'lost' }, { name: 'a' }, { name: 'b' }, { name: 'j', after: ['lost', 'a', 'b'] }] };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const said = Array.from({ length: 40 }, (_, line) => `line ${String(line)}`).join('\n');

    const ran = await run(['--json'], plan, {}, {
      taskConfig: { verdict: false }, exitOf: (item) => ({ a: 137, b: 143 })[nameOf(item)] ?? 0,
      endOf: (item) => nameOf(item) === 'a' ? { tail: `${said}\npytest exited -9 with no report`, oomKilled: true } : { tail: 'Terminated' },
      lostOf: (item) => nameOf(item) === 'lost',
    });

    const { rows } = v.parse(v.object({ rows: v.array(v.object({ name: v.string(), exitCode: v.number(), output: v.string() })) }), JSON.parse(ran.stdout));
    const why = rows.find(({ name }) => name === 'j')?.output ?? '';

    expect({
      exit: ran.exit, why: why.split('\n').slice(0, 2), tail: why.includes('line 39\n') && why.includes('pytest exited -9 with no report') && !why.includes('line 0\n'),
      signal: why.includes('b RED (exit 143, killed by signal 15)'), terminated: why.includes('Terminated'), lost: why.split('the container went quiet').length - 1,
    }).toEqual({
      exit: 1, why: ['its map tasks did not all pass: lost FAILED: the container went quiet, a RED (exit 137, killed by the kernel for want of memory), b RED (exit 143, killed by signal 15)', 'a said, last:'],
      tail: true, signal: true, terminated: true, lost: 1,
    });
  });

  // Dew's train 1583, 2026-12-01: a map task's abort kept its whole output and native stacks, and its judge's row, saying
  // nothing of them, read as a capture never armed, so the red could not be published as one that does not repeat.
  test('a judge whose map tasks failed carries the evidence each kept: its capture, its stacks read with a file of its own, its peak', async () => {
    const plan: Json = {
      include: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }, { name: 'e' }, { name: 'f' }, { name: 'g' }, { name: 'h' }, { name: 'i' },
        { name: 'j', after: ['a', 'b'] }, { name: 'k', after: ['c'] }, { name: 'm', after: ['d', 'f'] }, { name: 'n', after: ['e', 'b3'] }, { name: 'p', after: ['g'] },
        { name: 'q', after: ['h'] }, { name: 'r', after: ['i'] }, { name: 's', after: ['l', 'b2'] }, { name: 'l' }, { name: 'b2' }, { name: 'b3' }],
    };

    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    writeFileSync(join(drawn, 'draws.json'), '[]');
    writeFileSync(join(drawn, 'signalled.txt'), 'Fatal Python error: Aborted\n== native stacks\n');
    // A link to a file of the test's own outside the task's directory, once extracted.
    symlinkSync(join(drawn, 'signalled.txt'), join(drawn, 'linked.txt'));

    const archive = (...files: string[]) => Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json', ...files]).stdout;
    const draws = archive();
    const stacks = archive('signalled.txt');

    // b and f signalled, their stacks read and kept; c red with no evidence said; d armed and signalled, its stacks
    // unnamed; e lost beside b3, evidenced as b is; g's stacks named by a link out of its directory; h's armed red written before a SIGTERM ended
    // it (exit 143); i naming a file its archive does not hold beside one it does.
    const armed = { exitCode: 1, output: 'Fatal Python error: Aborted', capture: 'armed', natives: 'read', signal: 6, peak: 1770106880, artifacts: ['signalled.txt'] };

    const verdicts = new Map<string, Json>([
      ['b', armed], ['c', { exitCode: 1, output: '' }], ['d', { exitCode: 1, output: '', capture: 'armed', signal: 15 }], ['f', armed], ['g', { ...armed, artifacts: ['linked.txt'] }],
      ['h', { exitCode: 1, output: '', capture: 'armed' }], ['i', { ...armed, artifacts: ['signalled.txt', 'missing.txt'] }],
      ['l', { exitCode: 1, output: '', capture: 'armed' }], ['b2', armed], ['b3', armed],
    ]);

    const verdictOf = (item: Json): Json => ({ rows: [verdicts.get(nameOf(item)) ?? { exitCode: 0, output: '' }].map((row) => Object.assign({ name: nameOf(item) }, row)) });
    // h's runner saw it end by SIGTERM, after its red was written, and l's with no exit recorded (its wrapper gone),
    // beside b2, evidenced as b is; every other red task exited 1 itself.
    const exits = new Map([['h', 143], ['l', -1]]);

    const ran = await run(['--json'], plan, {}, {
      exitOf: (item) => exits.get(nameOf(item)) ?? (verdicts.has(nameOf(item)) ? 1 : 0), verdictOf, lostOf: (item) => nameOf(item) === 'e',
      artifacts: [draws, stacks, draws, draws, draws, stacks, archive('linked.txt'), draws, stacks, draws, stacks, stacks],
    });

    rmSync(drawn, { recursive: true, force: true });

    if (ran.stdout === '') throw new Error(`no verdict: ${ran.stderr.slice(-800)}`);
    const Row = v.looseObject({ name: v.string(), exitCode: v.number(), artifacts: v.optional(v.array(v.string())) });
    const { rows, problems } = v.parse(v.object({ rows: v.array(Row), problems: v.array(v.string()) }), JSON.parse(ran.stdout));

    const judged = (name: string) => {
      const row = rows.find((each) => each.name === name);

      return {
        capture: row?.['capture'], natives: row?.['natives'], signal: row?.['signal'], peak: row?.['peak'],
        artifacts: (row?.artifacts ?? []).map((path) => path.split('/').slice(-2).join('/')),
      };
    };

    expect({ exit: ran.exit, judges: Object.fromEntries(['j', 'k', 'm', 'n', 'p', 'q', 'r', 's'].map((name) => [name, judged(name)])), problems: problems.filter((problem) => problem.includes('evidence')) }).toEqual({
      exit: 1, problems: [],
      judges: {
        j: { capture: 'armed', natives: 'read', signal: '6', peak: 1770106880, artifacts: ['1-b/signalled.txt'] },
        k: { capture: 'c said nothing of one', natives: undefined, signal: undefined, peak: undefined, artifacts: [] },
        m: { capture: 'armed', natives: 'unread', signal: '15', peak: 1770106880, artifacts: ['5-f/signalled.txt'] },
        n: { capture: 'e ended lost', natives: 'unread', signal: '6', peak: 1770106880, artifacts: ['19-b3/signalled.txt'] },
        p: { capture: 'armed', natives: 'unread', signal: '6', peak: 1770106880, artifacts: [] },
        q: { capture: 'h was killed by signal 15', natives: 'unread', signal: undefined, peak: undefined, artifacts: [] },
        r: { capture: 'armed', natives: 'unread', signal: '6', peak: 1770106880, artifacts: ['8-i/signalled.txt'] },
        s: { capture: 'l was ended with no exit recorded', natives: 'unread', signal: '6', peak: 1770106880, artifacts: ['18-b2/signalled.txt'] },
      },
    });
    // Its evidence is printed where it was extracted, under the map task's directory.
    expect(ran.stderr.split('\n').some((line) => /evidence: \S+\/1-b\/signalled\.txt$/u.test(line.trim()))).toBe(true);
  });

  // Dew's base/kernels, 2026-11-16: a judge's draws waited for the fleet past their job's deadline, never ran, and the
  // judge went red for tests that never ran.
  test('a judge whose map tasks never ran for want of capacity leaves the run ungraded, never red', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'b' }, { name: 'j', after: ['a', 'b'] }] };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const starved = (item: Json) => nameOf(item) === 'a';

    const ran = await run(['--json'], plan, {}, { taskConfig: { verdict: false }, exitOf: () => 0, lostOf: starved, endOf: (item) => starved(item) ? { capacity: true } : {} });
    const { graded, rows, problems } = v.parse(v.object({ graded: v.string(), rows: v.array(v.unknown()), problems: v.array(v.string()) }), JSON.parse(ran.stdout));

    expect({ exit: ran.exit, graded, rows: rows.length, starved: problems.some((problem) => problem.includes('want of capacity')) })
      .toEqual({ exit: 2, graded: 'not graded', rows: 0, starved: true });
  });

  // Dew's check-1 sites, 2026-11-02: a site's second-stage draws were drawn every run, and read only by a judge whose
  // first stage found something, 327 of its 407 map tasks a Python drawn for nothing.
  test('a judge\'s later map tasks run only where its first judgement asks for them, and it judges again over them all', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'b', later: true }, { name: 'c' }, { name: 'd', later: true }, { name: 'plain' }, { name: 'j', after: ['a', 'b'] }, { name: 'k', after: ['c', 'd'] }] };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    writeFileSync(join(drawn, 'draws.json'), '[]');
    const draws = Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json']).stdout;
    // j's first judgement asks for its later draws; k's passes on its first.
    const judged = new Set<string>();

    const verdictOf = (item: Json): Json => {
      const name = nameOf(item);
      const again = judged.has(name);
      const row: Json = name === 'j' && !again ? { name, exitCode: 1, more: true, output: 'its second stage' } : { name, exitCode: 0 };

      judged.add(name);

      return { rows: [row] };
    };

    const ran = await run(['--json'], plan, {}, { exitOf: (item) => nameOf(item) === 'j' && !judged.has('j') ? 1 : 0, verdictOf, artifacts: Array.from({ length: 5 }, () => draws) });

    rmSync(drawn, { recursive: true, force: true });

    const jobs = ran.bodies.map((body) => v.parse(v.object({ items: v.array(v.object({ item: JsonSchema })), inputs: v.optional(v.array(v.string())) }), body))
      .filter(({ items }) => items.length > 0 && JSON.stringify(items[0]?.item) !== '{}')
      .map(({ items, inputs }) => ({ items: items.map(({ item }) => nameOf(item)), inputs }));

    if (ran.stdout === '') throw new Error(`no verdict: ${ran.stderr.slice(-800)}`);
    const { rows } = v.parse(v.object({ rows: v.array(v.object({ name: v.string(), exitCode: v.number() })) }), JSON.parse(ran.stdout));

    expect({ exit: ran.exit, jobs, rows: rows.map(({ name, exitCode }) => [name, exitCode]) }).toEqual({
      exit: 0,
      jobs: [{ items: ['plain'], inputs: undefined }, { items: ['a', 'c'], inputs: undefined }, { items: ['j', 'k'], inputs: ['tasks-2/0', 'tasks-2/1'] },
        { items: ['b'], inputs: undefined }, { items: ['j'], inputs: ['tasks-2/0', 'tasks-4/0'] }],
      rows: [['plain', 0], ['j', 0], ['k', 0]],
    });
    // Its first judgement's line says it asked, never RED (Dew, 2026-11-03: five check-1 sites read red mid-run).
    const said = ran.stderr.split('\n').filter((line) => /\sj\s/.test(line));
    expect(said.some((line) => line.includes('asks for its later map tasks: 1 of 1 rows (j)'))).toBe(true);
    expect(said.some((line) => line.includes('RED'))).toBe(false);
  });

  // A judge's second judgement is its answer, so one that still asks has none: its later map tasks already ran for it.
  test('a judge whose second judgement still asks for more is red, saying so, whatever its rows\' exits', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'b', later: true }, { name: 'j', after: ['a', 'b'] }, { name: 'k', after: [] }] };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    writeFileSync(join(drawn, 'draws.json'), '[]');
    const draws = Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json']).stdout;

    // j asks both times, its second row green; k, with no later map task, asks both times too.
    const verdictOf = (item: Json): Json => {
      const name = nameOf(item);

      return { rows: [{ name, exitCode: 0, more: name === 'j' || name === 'k', output: 'its second stage' }] };
    };

    const ran = await run(['--json'], plan, {}, { exitOf: () => 0, verdictOf, artifacts: Array.from({ length: 2 }, () => draws) });

    rmSync(drawn, { recursive: true, force: true });

    if (ran.stdout === '') throw new Error(`no verdict: ${ran.stderr.slice(-800)}`);
    const { rows } = v.parse(v.object({ rows: v.array(v.object({ name: v.string(), exitCode: v.number(), output: v.optional(v.string()) })) }), JSON.parse(ran.stdout));

    expect({ exit: ran.exit, rows: rows.map(({ name, exitCode, output }) => [name, exitCode, output?.includes('still asks') ?? false]) }).toEqual({
      exit: 1,
      rows: [['j', 1, true], ['k', 1, true]],
    });
  });

  // A judge's first judgement is no answer once it asked for more: a second that never landed leaves the run ungraded.
  test('a judge whose second judgement is lost leaves the run ungraded, its first judgement\'s ask no answer', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'b', later: true }, { name: 'j', after: ['a', 'b'] }] };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    writeFileSync(join(drawn, 'draws.json'), '[]');
    const draws = Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json']).stdout;

    // j's first judgement, the second task job, asks for b; its second, the fourth, is lost.
    const verdictOf = (item: Json): Json => ({ rows: [{ name: nameOf(item), exitCode: 1, more: true, output: 'its second stage' }] });
    const ran = await run([], plan, {}, { exitOf: () => 0, verdictOf, lostOf: (item, job) => nameOf(item) === 'j' && job === 'tasks-4', artifacts: Array.from({ length: 2 }, () => draws) });

    rmSync(drawn, { recursive: true, force: true });

    expect({ exit: ran.exit, graded: reportOf(ran.report).graded }).toEqual({ exit: 2, graded: 'not graded' });
  });

  // A judge begins once its own map tasks have landed, while the rest of the first wave runs on: beside a long task of
  // the first wave (Dew's train 484, 2026-11-02: a 28-minute test file held every judge to 37:05 of a 45-minute
  // deadline, and one ran past it), and beside another site's map job (Dew's trains of 2026-11-14: every check-1 judge
  // began once the last map job had ended, the CI's last minutes). The held task runs until j's judges' job exists, so
  // a run whose judges wait for it never ends.
  test.each([
    { case: 'a long task of the first wave', include: [{ name: 'a' }, { name: 'slow' }, { name: 'j', after: ['a'] }], heldName: 'slow', rows: ['j 0', 'slow 0'] },
    { case: 'another site\'s map job', include: [{ name: 'a' }, { name: 'b', size: 'large' }, { name: 'j', after: ['a'] }, { name: 'k', after: ['b'], size: 'large' }], heldName: 'b', rows: ['j 0', 'k 0'] },
  ])('a judge begins once its own map tasks have landed, beside $case', async ({ include, heldName, rows: expected }) => {
    const plan: Json = { include };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    writeFileSync(join(drawn, 'draws.json'), '[]');
    const draws = Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json']).stdout;

    const heldOf = (item: Json, created: readonly (readonly Json[])[]) => nameOf(item) === heldName && !created.some((items) => items.some((each) => nameOf(each) === 'j'));
    const verdictOf = (item: Json): Json => ({ rows: [{ name: nameOf(item), exitCode: 0 }] });
    const ran = await run(['--json', '--deadline=10'], plan, {}, { exitOf: () => 0, verdictOf, heldOf, artifacts: [draws, draws] });

    rmSync(drawn, { recursive: true, force: true });

    if (ran.stdout === '') throw new Error(`no verdict: ${ran.stderr.slice(-800)}`);
    const { rows } = v.parse(v.object({ rows: v.array(v.object({ name: v.string(), exitCode: v.number() })) }), JSON.parse(ran.stdout));
    const named = rows.map(({ name, exitCode }) => `${name} ${String(exitCode)}`).sort((one, other) => one.localeCompare(other));

    expect({ exit: ran.exit, rows: named }).toEqual({ exit: 0, rows: [...expected] });
  }, 30_000);

  // A judges' job begun while the first wave's tail runs takes the pool's rest, so the run holds no more than its pool.
  test('a judges\' job begun beside the first wave\'s tail takes the pool\'s rest', async () => {
    const maps = ['a', 'c', 'e', 'g'];
    const plan: Json = { include: [...maps.map((name) => ({ name })), { name: 'slow1' }, { name: 'slow2' }, { name: 'slow3' }, ...['j', 'k', 'l', 'm'].map((name, at) => ({ name, after: [maps[at] ?? ''] }))] };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    writeFileSync(join(drawn, 'draws.json'), '[]');
    const draws = Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json']).stdout;

    // The slow tasks run until the judges' job exists.
    const heldOf = (item: Json, created: readonly (readonly Json[])[]) => nameOf(item).startsWith('slow') && !created.some((items) => items.some((each) => nameOf(each) === 'j'));
    const verdictOf = (item: Json): Json => ({ rows: [{ name: nameOf(item), exitCode: 0 }] });
    const ran = await run(['--json', '--deadline=10', '--pool=4'], plan, {}, { exitOf: () => 0, verdictOf, heldOf, artifacts: [draws, draws, draws, draws] });

    rmSync(drawn, { recursive: true, force: true });

    const pools = Object.fromEntries(ran.bodies.slice(1).map((body) => v.parse(v.object({ items: v.array(v.object({ item: JsonSchema })), pool: v.number() }), body))
      .map(({ items, pool }) => [items.map(({ item }) => nameOf(item)).join(' '), pool]));

    const slow = pools['slow1 slow2 slow3'] ?? 0;
    const judging = pools['j k l m'] ?? 0;

    expect({ exit: ran.exit, held: slow + judging <= 4, judging: judging > 0 }).toEqual({ exit: 0, held: true, judging: true });
  }, 30_000);

  // A wave that waits on the first wave's tail for room starts within the run's one end as it stands then (#37): what
  // is left of the run's deadline when it starts, never what was left when it asked, and never more.
  test('a judges\' job that waits on the first wave\'s tail for room starts within what is left of the run', async () => {
    const plan: Json = { include: [{ name: 'a' }, { name: 'c' }, { name: 'slow1' }, { name: 'slow2' }, { name: 'slow3' }, { name: 'j', after: ['a'], size: 'large' }, { name: 'k', after: ['c'] }] };
    const nameOf = (item: Json) => v.parse(v.object({ name: v.string() }), item).name;
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    writeFileSync(join(drawn, 'draws.json'), '[]');
    const draws = Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json']).stdout;

    // The slow tasks hold two of the pool's three containers for 5 of the run's 8 s; the two judges' jobs need two.
    const from = Date.now();
    const heldOf = (item: Json) => nameOf(item).startsWith('slow') && Date.now() - from < 5_000;
    const verdictOf = (item: Json): Json => ({ rows: [{ name: nameOf(item), exitCode: 0 }] });
    // The judges' jobs start within what is left of the run's 900 s once the tail has run its 5 s: at most 895 s.
    const ran = await run(['--json', '--deadline=900', '--pool=3'], plan, {}, { exitOf: () => 0, verdictOf, heldOf, artifacts: [draws, draws, draws], taskConfig: { timeout: 1 } });

    rmSync(drawn, { recursive: true, force: true });

    const judging = ran.bodies.slice(1).map((body) => v.parse(v.object({ items: v.array(v.object({ item: JsonSchema })), deadline: v.number() }), body))
      .filter(({ items }) => items.some(({ item }) => ['j', 'k'].includes(nameOf(item))));

    expect({ jobs: judging.length, within: judging.every(({ deadline }) => deadline > 880 && deadline <= 895) }).toEqual({ jobs: 2, within: true });
  }, 30_000);

  // Dew's base/kernels, 2026-11-02: its check-1 sites' judges read 1,050 map tasks, past the 1,000 runs a job takes, and
  // the plan refused the run.
  test('judges whose map tasks together pass the inputs a job takes are cut into judges\' jobs, each within them', () => {
    const runs = (job: string, from: number, count: number) => Array.from({ length: count }, (_, at) => `${job}/${String(from + at)}`);

    const reads = new Map<number, readonly string[]>([
      [0, runs('a', 0, 600)], [1, runs('a', 600, 300)], [2, runs('a', 900, 200)], [3, runs('a', 0, 50)],
      [4, runs('b', 0, MAX_INPUT_RUNS + 5)],
      ...Array.from({ length: MAX_INPUT_JOBS + 1 }, (_, at) => [5 + at, [`j${String(at)}/0`]] as const),
    ]);

    const read = (index: number) => reads.get(index) ?? [];
    const chunks = judgeChunks([...reads.keys()], read);

    const within = (chunk: readonly number[]) => {
      const taken = new Set(chunk.flatMap(read));

      return taken.size <= MAX_INPUT_RUNS && new Set([...taken].map((each) => each.split('/')[0])).size <= MAX_INPUT_JOBS;
    };

    // Each judge once, in order; every job within the limits but one judge that alone reads more, a job of its own.
    expect(chunks.flat()).toEqual([...reads.keys()]);
    expect(chunks.map((chunk) => chunk.length === 1 && chunk[0] === 4 ? true : within(chunk))).toEqual(chunks.map(() => true));
    expect(chunks.slice(0, 3)).toEqual([[0, 1], [2, 3], [4]]);
  });

  // Dew's train 459: the run fetched 284 tasks' archives one at a time before its judges' job, two minutes the judges
  // waited on for nothing, as a judges' job takes its map tasks' artifacts from the runner.
  test('a judges\' job starts before any archive is fetched, and the archives come several at once, at most 16, each kept as its task\'s', async () => {
    const maps = Array.from({ length: 20 }, (_, at) => `m${String(at)}`);
    const plan: Json = { include: [...maps.map((name) => ({ name })), { name: 'plain' }, { name: 'j', after: maps }] };
    const drawn = mkdtempSync(join(tmpdir(), 'armada-draws-'));

    const archives = maps.map((name) => {
      writeFileSync(join(drawn, 'draws.json'), JSON.stringify(name));

      return Bun.spawnSync(['tar', '-czf', '-', '-C', drawn, 'draws.json']).stdout;
    });

    const ran = await run([], plan, {}, { taskConfig: { verdict: false }, exitOf: () => 0, artifacts: [...archives, archives[0] ?? new Uint8Array()], archiveMs: 20 });

    rmSync(drawn, { recursive: true, force: true });
    const kept = Object.fromEntries(Object.entries(ran.evidence).map(([index, { files }]) => [index, files['draws.json']]));

    expect({ exit: ran.exit, judged: ran.order.indexOf('job tasks-2') < ran.order.indexOf('archive tasks'), atOnce: ran.archiving.most > 1 && ran.archiving.most <= 16, kept: kept['7'] })
      .toEqual({ exit: 0, judged: true, atOnce: true, kept: JSON.stringify('m7') });
  });

  test('a CI deadline passed before the task jobs could start leaves the run ungraded, with its report and its --json object (#37)', async () => {
    // The plan job ends green, but its answer comes 1.5 s in, past the run's 1 s.
    const ran = await run(['--deadline=1', '--json'], { include: [{ name: 'a', rows: ['x'] }] }, { rows: [{ name: 'x', exitCode: 0, seconds: 2 }] }, { planDelayMs: 1500 });
    const result = v.parse(v.looseObject({ graded: v.string(), report: v.string(), problems: v.array(v.string()) }), JSON.parse(ran.stdout));

    expect({ exit: ran.exit, graded: result.graded, jobs: ran.bodies.length, passed: result.problems.some((problem) => problem.includes('before its task jobs could start')), report: result.report.endsWith('.json') })
      .toEqual({ exit: 2, graded: 'not graded', jobs: 1, passed: true, report: true });
  });

  /** What an earlier run left in the CLI's home: run records, each a report graded as given, last changed this many days ago. */
  const earlier = (records: readonly (readonly [name: string, days: number, graded: string])[], lock?: string) => (home: string): void => {
    const state = join(home, '.local', 'state', 'armada');

    mkdirSync(join(state, 'runs'), { recursive: true });

    for (const [name, days, graded] of records) {
      const path = join(state, 'runs', `${name}.json`);
      const when = (Date.now() - days * 86_400_000) / 1000;

      writeFileSync(path, JSON.stringify({ sha: 'a'.repeat(40), planJob: 'local', job: 'j', graded, problems: [], verdicts: { rows: [] } }, null, 2));
      utimesSync(path, when, when);
    }

    if (lock !== undefined) writeFileSync(join(state, 'retention.lock'), lock);
  };

  test('ends by pruning the run records past its bounds once its verdict is out, keeping the newest green of every project and its own report', async () => {
    const plan: Json = { include: [{ name: 'a', rows: ['x'] }] };

    const ran = await run(['--json'], plan, { rows: [{ name: 'x', exitCode: 0, seconds: 2 }] }, {
      seeded: earlier([['other-20261001000001-00000001', 30, 'pass'], ['other-20261001000002-00000002', 20, 'fail'], ['proj-20261001000003-00000003', 20, 'fail'], ['proj-20261001000004-00000004', 2, 'fail']]),
    });

    expect({ exit: ran.exit, graded: v.parse(v.looseObject({ graded: v.string() }), JSON.parse(ran.stdout)).graded, said: /^removed 2 of 5 run records/mu.test(ran.stderr), records: ran.records })
      .toEqual({ exit: 0, graded: 'pass', said: true, records: ['other-20261001000001-00000001.json', 'proj-20261001000004-00000004.json', 'proj-tasks.json'] });
  });

  test('leaves the pruning to an armada that holds the lock, and takes the lock a process that has died left', async () => {
    const plan: Json = { include: [{ name: 'a', rows: ['x'] }] };
    const verdict = { rows: [{ name: 'x', exitCode: 0, seconds: 2 }] };
    const old = [['proj-20261001000003-00000003', 20, 'fail']] as const;
    const libc = dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    let held = -1;

    // This process holds the lock (flock's, which the kernel lets go of when its holder exits) while the run ends.
    const holding = (home: string): void => {
      earlier(old, '')(home);
      held = openSync(join(home, '.local', 'state', 'armada', 'retention.lock'), 'a');
      libc.symbols.flock(held, 2);
    };

    const busy = await run([], plan, verdict, { seeded: holding });

    closeSync(held);

    // A lock file a process that died left, its lock gone with it.
    const stale = await run([], plan, verdict, { seeded: earlier(old, '12345\n') });

    expect({ busy: [busy.exit, busy.records], stale: [stale.exit, stale.records] }).toEqual({
      busy: [0, ['proj-20261001000003-00000003.json', 'proj-tasks.json']],
      stale: [0, ['proj-tasks.json']],
    });
  });

  test('a task cut off before its verdict makes its rows red, also rows that declare files (#36)', async () => {
    const rows = [{ name: 'unit-a', files: ['a.test.ts'] }, 'unit-b'];
    const ran = await run([], { include: [{ name: 'unit', rows }] }, null, { taskExit: 124 });

    expect({ exit: ran.exit, graded: ran.stdout.includes('NOT GRADED') ? 'not graded' : 'graded', red: ['unit-a', 'unit-b'].every((row) => ran.stdout.includes(`RED  ${row}`)) })
      .toEqual({ exit: 1, graded: 'graded', red: true });
  });

  test('a task gets the deployment secrets its config names, and the plan gets none', async () => {
    const ran = await run([], { include: [{ name: 'a', rows: ['x'] }] }, { rows: [{ name: 'x', exitCode: 0, seconds: 2 }] }, { taskConfig: { secrets: ['CACHE_TOKEN'] } });
    const secrets = ran.bodies.map((body) => v.parse(v.object({ secrets: v.optional(v.array(v.string())) }), body).secrets ?? []);

    expect({ exit: ran.exit, secrets }).toEqual({ exit: 0, secrets: [[], ['CACHE_TOKEN']] });
  });

  test('a local plan runs in the checkout of the commit, with its target and timings filled, and no plan job; a bare repository plans in a container (#33)', async () => {
    const plan = { include: [{ name: 'a', rows: ['x'] }] };
    // The plan checks what it was given: the timings file the runner answered, and the default target.
    const command = ['sh', '-c', `grep -q '"rows"' "$1" && [ "$2" = 300 ] && echo 'kept 1 of 1' >&2 && echo '${JSON.stringify(plan)}'`, 'plan', '{timings}', '{target}'];
    const verdict = { rows: [{ name: 'x', exitCode: 0, seconds: 2 }] };
    const ran = await Promise.all([false, true].map(async (bare) => await run([], plan, verdict, { planConfig: { command, local: true }, bare })));

    // A local plan's stderr is the run's own, as a plan job's log is.
    expect(ran.map(({ exit, commands, stderr }) => ({ exit, jobs: commands.length, task: commands.at(-1)?.slice(-2), said: stderr.split('\n').includes('kept 1 of 1') }))).toEqual([
      { exit: 0, jobs: 1, task: ['task', '/armada/task/out'], said: true },
      { exit: 0, jobs: 2, task: ['task', '/armada/task/out'], said: false },
    ]);
  });

  test('a task that exits 0 with a red row among its rows is named RED as it lands, with the row', async () => {
    const ran = await run([], { include: [{ name: 'part-1', rows: ['x.mjs', 'y.mjs'] }] }, {
      rows: [{ name: 'x.mjs', exitCode: 0, seconds: 2 }, { name: 'y.mjs', exitCode: 1, seconds: 1, output: 'AssertionError: y broke' }],
    });

    const line = ran.stdout.split('\n').find((each) => each.includes('part-1'));

    expect({ exit: ran.exit, line: line?.replace(/^\s*\d+:\d+\s+/u, ''), told: ran.stdout.includes('AssertionError: y broke') })
      .toEqual({ exit: 1, line: 'part-1         RED: 1 of 2 rows (y.mjs) in 0:01 on v1', told: true });
  });

  test('an entry with no weight of its own dispatches by its estimate; its own weight wins', async () => {
    const ran = await run([], { include: [{ name: 'a' }, { name: 'b' }, { name: 'c', weight: 7 }] }, '', { taskConfig: { verdict: false }, timings: { rows: { a: 42, b: 10 }, files: {} } });
    const items = v.parse(v.object({ items: v.array(v.looseObject({ item: v.looseObject({ name: v.optional(v.string()), weight: v.optional(v.number()) }) })) }), ran.bodies[1]).items;

    expect(items.map((task) => [task.item.name, task.item.weight])).toEqual([['a', 42], ['b', 10], ['c', 7]]);
  });

  test('a run\'s pool counts each rank of a gang, so a gang wider than the plan has entries is not refused', async () => {
    const ran = await run([], { include: [{ name: 'test' }, { name: 'relay', gang: 4 }] }, '', { taskConfig: { verdict: false } });
    // The plan job's pool, then the task job's: one container for `test` and four for the gang's ranks.
    expect(ran.bodies.map((body) => v.parse(v.looseObject({ pool: v.optional(v.number()) }), body).pool)).toEqual([1, 5]);
  });

  test('a run it cannot grade names its report, which says so and holds the rows that did report', async () => {
    const ran = await run([], { include: [{ name: 'part-1', rows: ['x.mjs', 'y.mjs'] }] }, { rows: [{ name: 'x.mjs', exitCode: 0, seconds: 2 }] });
    const path = /^report: (.+)$/mu.exec(ran.stdout)?.[1] ?? '';
    const report = v.parse(v.looseObject({ graded: v.string(), verdicts: v.object({ rows: v.array(v.looseObject({ name: v.string(), exitCode: v.number() })) }) }), JSON.parse(ran.report));

    expect({ exit: ran.exit, said: ran.stdout.includes('NOT GRADED'), named: path.endsWith('proj-tasks.json'), graded: report.graded, rows: report.verdicts.rows.map((row) => [row.name, row.exitCode]) })
      .toEqual({ exit: 2, said: true, named: true, graded: 'not graded', rows: [['x.mjs', 0]] });
  });

  test('a plan that fails, or prints no plan, ends the run ungraded with a report that says why, and starts no task', async () => {
    const reports = await Promise.all([
      run([], { include: [{ name: 'a', rows: ['x'] }] }, '', { planExit: 1 }),
      run([], 'not a plan', ''),
    ]);

    expect(reports.map((ran) => {
      const report = v.parse(v.looseObject({ graded: v.string(), planJob: v.string(), job: v.null(), problems: v.array(v.string()) }), JSON.parse(ran.report));

      return { exit: ran.exit, jobs: ran.commands.length, graded: report.graded, plan: report.planJob, problems: report.problems.length };
    })).toEqual([{ exit: 2, jobs: 1, graded: 'not graded', plan: 'plan', problems: 1 }, { exit: 2, jobs: 1, graded: 'not graded', plan: 'plan', problems: 1 }]);
  });

  test('two tasks of one name each keep their own evidence, under their index', async () => {
    const made: string[] = [];

    const tar = (file: string, text: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'armada-evidence-'));

      made.push(dir);
      writeFileSync(join(dir, file), text);

      return Bun.spawnSync(['tar', '-czf', '-', '-C', dir, file]).stdout;
    };

    try {
      const ran = await run([], { include: [{ name: 'unit', rows: ['x'] }, { name: 'unit', rows: ['y'] }] }, '', {
        taskConfig: { verdict: false },
        artifacts: [tar('evidence.txt', 'first'), tar('evidence.txt', 'second')],
      });

      expect({ apart: ran.evidence['0']?.dir !== ran.evidence['1']?.dir, files: [ran.evidence['0']?.files, ran.evidence['1']?.files] })
        .toEqual({ apart: true, files: [{ 'evidence.txt': 'first' }, { 'evidence.txt': 'second' }] });
    } finally {
      for (const dir of made) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a row a problem names reads red in the report, with the problem, though its task reported it green', async () => {
    const ran = await run([], { include: [{ name: 'part-1', rows: ['x.mjs'] }] }, { rows: [{ name: 'x.mjs', exitCode: 0, seconds: 2 }, { name: 'w.mjs', exitCode: 0, seconds: 1 }] });
    const report = v.parse(v.looseObject({ graded: v.string(), verdicts: v.object({ rows: v.array(v.looseObject({ name: v.string(), exitCode: v.number(), problem: v.optional(v.string()) })) }) }), JSON.parse(ran.report));

    expect({ exit: ran.exit, graded: report.graded, rows: report.verdicts.rows.map((row) => [row.name, row.exitCode, row.problem ?? null]) }).toEqual({
      exit: 2, graded: 'not graded', rows: [['x.mjs', 0, null], ['w.mjs', 2, 'part-1 reported w.mjs, which its plan entry does not name']],
    });
  });

  test('a task cut off before it wrote a verdict is graded red, each row its entry names with its exit', async () => {
    const ran = await run([], { include: [{ name: 'part-1', rows: ['x.mjs', 'y.mjs'] }] }, '', { taskExit: 124 });

    expect({ exit: ran.exit, graded: !ran.stdout.includes('NOT GRADED'), reds: ['x.mjs', 'y.mjs'].map((name) => ran.stdout.includes(`RED  ${name}  (exit 124`)) })
      .toEqual({ exit: 1, graded: true, reds: [true, true] });
  });

  test('with --json, prints its progress to stderr and one result to stdout, graded as its exit says', async () => {
    const ran = await run(['--json'], { include: [{ name: 'part-1', rows: ['x.mjs'] }] }, { rows: [{ name: 'x.mjs', exitCode: 1, seconds: 2, output: 'broke' }] });
    const result = v.parse(v.looseObject({ graded: v.string(), job: v.string(), report: v.string(), rows: v.array(v.looseObject({ name: v.string(), exitCode: v.number() })) }), JSON.parse(ran.stdout));

    expect({ exit: ran.exit, graded: result.graded, job: result.job, report: result.report.endsWith('proj-tasks.json'), rows: result.rows.map((row) => [row.name, row.exitCode]) })
      .toEqual({ exit: 1, graded: 'fail', job: 'tasks', report: true, rows: [['x.mjs', 1]] });
  });

  test('a task that wrote its verdict and then exited nonzero is graded, its green rows red with its exit', async () => {
    const ran = await run([], { include: [{ name: 'part-1', rows: ['x.mjs'] }] }, { rows: [{ name: 'x.mjs', exitCode: 0, seconds: 2 }] }, { taskExit: 7 });

    expect({ exit: ran.exit, graded: !ran.stdout.includes('NOT GRADED'), red: ran.stdout.includes('RED  x.mjs  (exit 7') }).toEqual({ exit: 1, graded: true, red: true });
  });
});

describe('a CI deadline', () => {
  test('each later job gets only the remaining time, and none can start at or after the deadline', () => {
    const began = Date.now();

    try {
      setSystemTime(began);
      expect(remainingDeadline(began + 1800_000)).toBe(1800);
      setSystemTime(began + 300_000);
      expect(remainingDeadline(began + 1800_000)).toBe(1500);
      setSystemTime(began + 1800_000);
      expect(remainingDeadline(began + 1800_000)).toBe(null);
    } finally {
      setSystemTime();
    }
  });
});

describe('asking the runner', () => {
  test('asks a read again past a gateway error or the Worker\'s own 500, and never a write', async () => {
    const original = globalThis.fetch;
    const sleep = Bun.sleep;
    const seen: string[] = [];
    let failures = 2;

    Bun.sleep = (async () => undefined);
    globalThis.fetch = fakeFetch((request) => {
      seen.push(`${request.method} ${new URL(request.url).pathname}`);

      if (failures > 0) {
        failures -= 1;

        // A gateway's page, then the Worker's own exception, as a Durable Object restarted under a read gives.
        return failures === 1 ? new Response('<title>502 Bad Gateway</title>', { status: 502 })
          : new Response('Worker threw exception', { status: 500 });
      }

      return Response.json({ ok: true });
    });

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' });

      expect(await (await armada.call('/health')).json()).toEqual({ ok: true });
      expect(seen.splice(0)).toEqual(['GET /health', 'GET /health', 'GET /health']);
      failures = 1;
      expect(armada.post('/jobs', {})).rejects.toThrow('POST /jobs: 500');
      await Promise.resolve();
      expect(seen).toEqual(['POST /jobs']);
    } finally {
      globalThis.fetch = original;
      Bun.sleep = sleep;
    }
  });
});

describe('a read that is not answered', () => {
  test('is asked again once its ask waits past its bound, its headers or its body, and a task\'s artifacts come whole', async () => {
    const original = globalThis.fetch;
    const sleep = Bun.sleep;
    const error = console.error;
    const said: string[] = [];
    let asked = 0;

    Bun.sleep = async () => { await Promise.resolve(); };

    console.error = (line: string) => { said.push(line); };

    // Each ask waits for its abort: the first never answers, the second answers its headers and never its body, the
    // third answers whole (2026-11-17: an artifacts read waited five minutes on a connection that never answered).
    globalThis.fetch = fakeFetch(async (request: Request) => {
      asked += 1;

      if (asked === 1) {
        return await new Promise<Response>((_, refused) => {
          request.signal.addEventListener('abort', () => { refused(request.signal.reason); });
        });
      }

      if (asked === 2) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1]));
            request.signal.addEventListener('abort', () => { controller.error(request.signal.reason); });
          },
        }));
      }

      return new Response(new Uint8Array([1, 2, 3]));
    });

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' }, 50);

      expect(await armada.artifacts('j', 3)).toEqual(new Uint8Array([1, 2, 3]));
      expect(asked).toBe(3);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('GET /jobs/j/tasks/3/artifacts');
      // A redeploy's refusals, each answered within the bound and longer than it together, are waited out as a
      // redeploy, never cut short as an outage (review).
      said.length = 0;
      let refusals = 0;

      globalThis.fetch = fakeFetch(async () => {
        refusals += 1;
        await new Promise((resolve) => { setTimeout(resolve, 30); });

        return refusals <= 3 ? Response.json({ error: 'redeploying' }, { status: 503 }) : Response.json({ ok: true });
      });
      expect(await (await armada.call('/health')).json()).toEqual({ ok: true });
      expect([refusals, said.some((line) => line.includes('asked again for up to'))]).toEqual([4, false]);
    } finally {
      globalThis.fetch = original;
      Bun.sleep = sleep;
      console.error = error;
    }
  });
});

describe('a read through an outage', () => {
  test('is asked again while the runner cannot be reached, for READ_OUTAGE_MS from its first failure, said once, and a write is not', async () => {
    const original = globalThis.fetch;
    const sleep = Bun.sleep;
    const now = Date.now;
    const error = console.error;
    const said: string[] = [];
    let clock = 0;
    let down = 0;
    let asked = 0;

    // Each pause moves the clock on by what it waits, so the outage is measured in wall time, not in asks.
    Bun.sleep = async (ms: number | Date) => { clock += ms instanceof Date ? ms.getTime() - clock : ms; };

    Date.now = () => clock;

    console.error = (line: string) => { said.push(line); };

    globalThis.fetch = fakeFetch(() => {
      asked += 1;

      if (clock < down) throw new Error('certificate has expired');

      return Response.json({ ok: true });
    });

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' });

      // Down 35 s: answered once it is back, the failure said once with its cause.
      down = 35_000;
      expect(await (await armada.call('/health')).json()).toEqual({ ok: true });
      expect(clock).toBeGreaterThanOrEqual(35_000);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('certificate has expired');
      said.length = 0;
      // Down past READ_OUTAGE_MS: the read ends with the failure, within the budget its first ask began (the armada
      // audit, 2026-11-18: a pause could pass its end, and a full ask start after it).
      clock = 0;
      down = READ_OUTAGE_MS + 60_000;
      await expect(armada.call('/health')).rejects.toBeInstanceOf(Unreachable);
      expect(clock).toBeGreaterThanOrEqual(READ_OUTAGE_MS);
      expect(clock).toBeLessThanOrEqual(READ_OUTAGE_MS + 1_000);
      // A write is asked once.
      clock = 0;
      down = 1_000;
      asked = 0;
      await expect(armada.post('/jobs', {})).rejects.toThrow('certificate has expired');
      expect(asked).toBe(1);
      // A write the Worker says it made nothing of (UNMADE_HEADER) is asked again until it is taken; one the Worker
      // failed otherwise, its runtime's overload among them, once.
      clock = 0;
      down = 0;
      asked = 0;
      let refusing = 2;
      globalThis.fetch = fakeFetch(() => {
        asked += 1;

        if (refusing > 0) {
          refusing -= 1;

          return Response.json({ error: 'the fleet took no new job, loaded' }, { status: 503, headers: { 'armada-unmade': '1' } });
        }

        return Response.json({ id: 'made' });
      });
      expect(await armada.post('/jobs', {})).toEqual({ id: 'made' });
      expect(asked).toBe(3);
      // Refused so past READ_OUTAGE_MS, the write ends with the refusal, said once, never as a deploy's.
      clock = 0;
      said.length = 0;
      refusing = Infinity;
      await expect(armada.post('/jobs', {})).rejects.toThrow('the fleet took no new job, loaded');
      expect(clock).toBeGreaterThanOrEqual(READ_OUTAGE_MS);
      expect(clock).toBeLessThanOrEqual(READ_OUTAGE_MS + 1_000);
      expect(said.filter((line) => line.includes('nothing made'))).toHaveLength(1);
      expect(said.some((line) => line.includes('until the deploy is done'))).toBe(false);
      asked = 0;
      globalThis.fetch = fakeFetch(() => {
        asked += 1;

        return new Response('Durable Object is overloaded. Requests queued for too long.', { status: 500 });
      });
      await expect(armada.post('/jobs', {})).rejects.toThrow('Durable Object is overloaded');
      expect(asked).toBe(1);
    } finally {
      globalThis.fetch = original;
      Bun.sleep = sleep;
      Date.now = now;
      console.error = error;
    }
  });
});

describe('an idempotent write and a long answer', () => {
  // Row 8848: one dropped connection under a pack's part, and one artifact past a minute, each failed a whole CI run
  // ungraded.
  test('a pack\'s part is put again through a dropped connection and a 5xx, its answer read within its ask; a job is asked once', async () => {
    const original = globalThis.fetch;
    const sleep = Bun.sleep;
    const error = console.error;
    const parts: string[] = [];
    let failing = 4;
    let jobs = 0;

    Bun.sleep = async () => undefined;

    console.error = () => undefined;

    globalThis.fetch = fakeFetch(async (request) => {
      const url = new URL(request.url);

      if (request.method === 'HEAD') return new Response(null, { status: 404 });

      if (url.pathname === '/jobs') {
        jobs += 1;
        throw new Error('ECONNRESET');
      }

      if (url.searchParams.has('uploads')) return Response.json({ upload: 'u1' });

      if (!url.searchParams.has('part')) return Response.json({ stored: 'key' });
      parts.push(url.searchParams.get('part') ?? '');
      await request.arrayBuffer();
      failing -= 1;

      if (failing === 3) throw new Error('ECONNRESET');

      if (failing === 2) return new Response('Network connection lost', { status: 500 });

      // Its headers answered, its body cut off.
      if (failing === 1) return new Response(new ReadableStream({ start(controller) { controller.error(new Error('ECONNRESET')); } }), { status: 200 });

      return Response.json({ partNumber: Number(url.searchParams.get('part')), etag: 'e' });
    });

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' });

      expect(await uploadPack(armada, 'app', { sha: 'd'.repeat(40), base: 'root' }, async (file) => { await Bun.write(file, new Uint8Array(PACK_PART + 1)); })).toBe(PACK_PART + 1);
      expect(parts).toEqual(['1', '1', '1', '1', '2']);
      // A job's POST, which no Worker makes once of two asks, is asked once.
      await expect(armada.post('/jobs', {})).rejects.toThrow('ECONNRESET');
      expect(jobs).toBe(1);
    } finally {
      globalThis.fetch = original;
      Bun.sleep = sleep;
      console.error = error;
    }
  });

  test('a whole answer slower than its bound in all is read to its end while its bytes keep coming, and fails once they stop', async () => {
    const original = globalThis.fetch;
    const sleep = Bun.sleep;
    const now = Date.now;
    const error = console.error;
    let stalls = false;
    let clock = 0;

    console.error = () => undefined;

    // Each pause moves the clock on by what it waits, so the stalled read's outage is measured in waits, not in asks.
    Bun.sleep = async (ms: number | Date) => { clock += ms instanceof Date ? 0 : ms; };

    Date.now = () => clock;

    // Five chunks 40 ms apart: 200 ms in all against a 100 ms bound; or a first chunk, then nothing, its stream erred
    // by the ask's abort as a fetch's is.
    globalThis.fetch = fakeFetch((request) => new Response(new ReadableStream({
      async start(controller) {
        request.signal.addEventListener('abort', () => { controller.error(request.signal.reason); });

        for (let chunk = 0; chunk < (stalls ? 1 : 5); chunk += 1) {
          await new Promise((resolve) => { setTimeout(resolve, 40); });
          controller.enqueue(new Uint8Array([chunk]));
        }

        if (!stalls) controller.close();
      },
    })));

    try {
      const armada = new Armada({ url: 'https://armada.test', token: 't', account: 'a' }, 100);

      expect([...(await armada.whole('/jobs/j/tasks/0/artifacts')) ?? []]).toEqual([0, 1, 2, 3, 4]);
      stalls = true;
      await expect(armada.whole('/jobs/j/tasks/0/artifacts')).rejects.toBeInstanceOf(Unreachable);
    } finally {
      globalThis.fetch = original;
      Bun.sleep = sleep;
      Date.now = now;
      console.error = error;
    }
  }, 30_000);
});

describe('the webhook command', () => {
  test('add stores a secret, has GitHub sign with it, then stores it again with the hook; add again updates that hook; list shows no secret; remove deletes both', async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    // The deployment's configs, as its route keeps them: the list answers what the last POST stored, secret out.
    let stored: { repo: string; pullRequests: boolean; hook?: number } | null = null;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        const body: unknown = request.method === 'GET' || request.method === 'DELETE' ? undefined : await request.json();

        calls.push({ method: request.method, path: pathname, body });

        if (request.method === 'POST' && pathname === '/webhooks/armada') {
          stored = v.parse(v.object({ repo: v.string(), pullRequests: v.boolean(), hook: v.optional(v.number()) }), body);

          return Response.json({ configured: 'armada' });
        }

        if (request.method === 'GET' && pathname === '/webhooks') {
          return Response.json({ webhooks: stored === null ? [] : [{ project: 'armada', repo: stored.repo, pullRequests: stored.pullRequests, tokenSecret: 'GITHUB_TOKEN', hook: stored.hook }] });
        }

        if (request.method === 'DELETE' && pathname === '/webhooks/armada') return Response.json({ removed: 'armada' });

        return Response.json({ error: 'no route' }, { status: 404 });
      },
    });

    const scratch = mkdtempSync(join(tmpdir(), 'armada-hook-'));

    // A stub `gh`: signed in; a hook create or update answers id 77, and the repo's hooks list it once it was made; every
    // call is remembered.
    const bin = join(scratch, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "$@" >> ${scratch}/gh-calls
case "$*" in
  "api repos/owner/armada/hooks --jq"*) [ -e ${scratch}/made ] && echo 77 ;;
  *config*) touch ${scratch}/made; echo 77 ;;
esac
exit 0
`);
    chmodSync(join(bin, 'gh'), 0o755);

    try {
      const env = { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't'.repeat(32), PATH: `${bin}:${process.env.PATH}` };

      const cli = async (...words: string[]) => {
        const ran = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), ...words], { env, stdout: 'pipe', stderr: 'pipe' });

        return { exit: await ran.exited, said: await new Response(ran.stdout).text() + await new Response(ran.stderr).text() };
      };

      const added = await cli('webhook', 'add', 'armada', '--repo=owner/armada', '--pull-requests');
      const again = await cli('webhook', 'add', 'armada', '--repo=owner/armada', '--pull-requests');
      const listed = await cli('webhook', 'list');
      const removed = await cli('webhook', 'remove', 'armada');
      const ghCalls = existsSync(join(scratch, 'gh-calls')) ? readFileSync(join(scratch, 'gh-calls'), 'utf8') : '';
      const posted = calls.filter(({ method, path }) => method === 'POST' && path === '/webhooks/armada').map(({ body }) => v.parse(v.object({ secret: v.string(), hook: v.optional(v.number()) }), body));

      expect({ added: added.exit, again: again.exit }).toEqual({ added: 0, again: 0 });
      expect(added.said).toContain('created GitHub hook 77');
      expect(again.said).toContain('updated GitHub hook 77');
      // Each add stored its secret, the hook it knew of with it, before GitHub signed with it, and again after, with the
      // hook's id: the second add found the hook at the deployment's URL.
      expect(posted.map(({ hook }) => hook)).toEqual([undefined, 77, 77, 77]);
      expect([posted[0]?.secret === posted[1]?.secret, posted[2]?.secret === posted[3]?.secret, posted[1]?.secret === posted[2]?.secret]).toEqual([true, true, false]);
      expect(posted.every(({ secret }) => /^[0-9a-f]{48}$/u.test(secret) && ghCalls.includes(`config[secret]=${secret}`))).toBe(true);
      expect(ghCalls).toContain('repos/owner/armada/hooks/77 -X PATCH');
      expect(listed.said).toContain('armada  owner/armada');
      expect(listed.said).not.toContain('secret');
      expect(removed.said).toContain('removed armada');
      expect(removed.said).toContain('deleted GitHub hook 77');
      expect(ghCalls).toContain('repos/owner/armada/hooks/77 -X DELETE');
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('changes GitHub only for a config the deployment takes, keeps a project whose GitHub hook could not be deleted, and adds by hand where gh is not installed', async () => {
    const calls: string[] = [];

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);

        calls.push(`${request.method} ${pathname}`);

        if (request.method === 'GET' && pathname === '/webhooks') return Response.json({ webhooks: [{ project: 'armada', repo: 'owner/armada', pullRequests: false, tokenSecret: 'GITHUB_TOKEN', hook: 77 }] });

        return Response.json({ configured: 'armada' });
      },
    });

    const scratch = mkdtempSync(join(tmpdir(), 'armada-hook-'));
    const bin = join(scratch, 'bin');

    mkdirSync(bin);
    // Signed in; every hook change GitHub refuses, and each call is kept.
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" >> ${scratch}/gh-calls\nif [ "$1" = "auth" ]; then exit 0; fi\necho "HTTP 403" >&2\nexit 1\n`, { mode: 0o755 });

    try {
      const cli = async (path: string, ...words: string[]) => {
        const ran = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), ...words], { env: { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't'.repeat(32), PATH: path }, stdout: 'pipe', stderr: 'pipe' });

        return await ran.exited;
      };

      const withGh = bin;
      const badSecret = await cli(withGh, 'webhook', 'add', 'armada', '--repo=owner/armada', '--token-secret=github-token');
      const ghAfterBadSecret = existsSync(join(scratch, 'gh-calls')) ? readFileSync(join(scratch, 'gh-calls'), 'utf8').includes('PATCH') : false;
      const removed = await cli(withGh, 'webhook', 'remove', 'armada');
      const deletedHere = calls.includes('DELETE /webhooks/armada');
      // A remove that deleted GitHub's hook and stopped before the deployment's config: GitHub now answers 404.
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\nif [ "$1" = "auth" ]; then exit 0; fi\necho "gh: Not Found (HTTP 404)" >&2\nexit 1\n`, { mode: 0o755 });
      const again = await cli(withGh, 'webhook', 'remove', 'armada');
      // No gh on the PATH, nor anything else: a new project's hook is printed to add by hand.
      const noGh = await cli('', 'webhook', 'add', 'other', '--repo=owner/other');

      expect({ badSecret, ghAfterBadSecret, removed, deletedHere, again, deletedAfter: calls.includes('DELETE /webhooks/armada'), noGh })
        .toEqual({ badSecret: 2, ghAfterBadSecret: false, removed: 2, deletedHere: false, again: 0, deletedAfter: true, noGh: 0 });
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('add without gh, or with an update gh could not make, refuses to change a hook GitHub already signs for; a new one is printed to add by hand', async () => {
    const posted: string[] = [];
    let hooked = false;

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);

        if (request.method === 'POST' && pathname === '/webhooks/armada') posted.push(pathname);

        if (request.method === 'POST' && pathname === '/webhooks/armada') return Response.json({ configured: 'armada' });

        if (request.method === 'GET' && pathname === '/webhooks') {
          return Response.json({ webhooks: hooked ? [{ project: 'armada', repo: 'owner/armada', pullRequests: false, tokenSecret: 'GITHUB_TOKEN', hook: 77 }] : [] });
        }

        return Response.json({ error: 'no route' }, { status: 404 });
      },
    });

    const scratch = mkdtempSync(join(tmpdir(), 'armada-hook-'));
    const bin = join(scratch, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'gh'), 0o755);

    try {
      const env = { ...scratchEnv(), ARMADA_URL: server.url.href, ARMADA_TOKEN: 't'.repeat(32), PATH: `${bin}:${process.env.PATH}` };

      const add = async () => {
        const ran = Bun.spawn(['bun', join(import.meta.dir, '..', 'src', 'cli.ts'), 'webhook', 'add', 'armada', '--repo=owner/armada'], { env, stdout: 'pipe', stderr: 'pipe' });

        return { exit: await ran.exited, said: await new Response(ran.stdout).text() + await new Response(ran.stderr).text() };
      };

      const fresh = await add();

      hooked = true;
      const refused = await add();

      expect({ exit: fresh.exit, hasUrl: fresh.said.includes('/webhooks/github/armada'), hasSecret: /secret: [0-9a-f]{48}/u.test(fresh.said), steps: fresh.said.includes('add the hook by hand') })
        .toEqual({ exit: 0, hasUrl: true, hasSecret: true, steps: true });
      expect({ exit: refused.exit, said: refused.said.includes('updating its secret needs gh signed in'), posts: posted.length }).toEqual({ exit: 2, said: true, posts: 1 });

      // Signed in, but GitHub refuses the update: the deployment took the new secret beside the one GitHub still signs
      // with, and keeps both until an add ends the change.
      writeFileSync(join(bin, 'gh'), '#!/bin/sh\nif [ "$1" = "auth" ]; then exit 0; fi\necho "HTTP 404: Not Found" >&2\nexit 1\n');
      const unmade = await add();

      expect({ exit: unmade.exit, said: unmade.said.includes('updating GitHub hook 77 on owner/armada failed'), posts: posted.length }).toEqual({ exit: 2, said: true, posts: 2 });
    } finally {
      await server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
