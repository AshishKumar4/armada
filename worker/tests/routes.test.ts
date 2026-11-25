import { describe, expect, spyOn, test } from 'bun:test';
import * as v from 'valibot';
import { JobSpecSchema, PROTOCOL, TaskStatusSchema } from '../../src/protocol';
import { runKey, taskKey } from '../src/env';
import { ArmadaJob } from '../src/job';
import worker from '../src/worker';
import { bucket, namespace, readyRegistry, state, world } from './harness';

const TOKEN = 't'.repeat(32);

/** A client of wire 7 asking the Worker of `env` for `path` under job `id`'s tasks. */
const askTask = (env: Parameters<typeof worker.fetch>[1], id: string) => async (path: string) => await worker.fetch(new Request(`https://armada.test/jobs/${id}/tasks/${path}`, { headers: { authorization: `Bearer ${TOKEN}`, 'armada-protocol': '7' } }), env);

describe('a task\'s files', () => {
  test('are its kept run\'s, served as stored, an earlier Worker\'s where it kept them, and 404 for a task with none', async () => {
    const id = '20261011120000-0123abcd';
    const artifacts = bucket();

    const env = world({
      ARMADA_TOKEN: TOKEN, VERSION: { id: 'v', tag: '', timestamp: '' }, ARTIFACTS: artifacts, ENVIRONMENTS: readyRegistry(),
      JOB: namespace(() => job), VESSEL: namespace(() => ({ begin: async () => undefined, stop: async () => true })),
    });

    const job = new ArmadaJob(state().ctx, env);

    await job.create(id, v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }, { item: 'c', argv: ['true'] }], run: { kind: 'command' } }));
    await job.alarm();

    for (const index of [0, 1, 2]) {
      await job.claim('v1');
      await job.accept('v1', index, 0, { slot: 0, attempt: 1 });
      await job.complete('v1', { index, kind: 'exited', exitCode: 0, seconds: 1, vessel: 'v1', attempt: 1, tail: '', output: false, artifacts: index === 1 ? undefined : true }, 1000);
    }

    await artifacts.put(runKey(id, 0, { vessel: 'v1', attempt: 1 }, 'artifacts'), 'packed', { httpMetadata: { contentType: 'application/gzip' } });
    await artifacts.put(taskKey(id, 2, 'artifacts'), 'earlier');
    const ask = async (path: string) => await worker.fetch(new Request(`https://armada.test${path}`, { headers: { authorization: `Bearer ${TOKEN}`, 'armada-protocol': '7' } }), env);
    const [kept, none, earlier, leaf, missing] = await Promise.all(['0/artifacts', '1/artifacts', '2/artifacts', '0/nothing', '3/artifacts'].map(async (path) => await ask(`/jobs/${id}/tasks/${path}`)));

    expect({ kept: [kept?.status, await kept?.text(), kept?.headers.get('content-type')], none: none?.status, earlier: await earlier?.text(), leaf: leaf?.status, missing: missing?.status })
      .toEqual({ kept: [200, 'packed', 'application/gzip'], none: 404, earlier: 'earlier', leaf: 404, missing: 404 });
  });

  test('serve an output its outcome carries alone as its bytes, and a log its job kept none of as none, R2 unread for either', async () => {
    const id = '20261011120000-0123abcd';
    const artifacts = bucket();
    const read: string[] = [];
    const get = artifacts.get.bind(artifacts);

    artifacts.get = async (key: string) => {
      read.push(key);

      return await get(key);
    };

    const env = world({
      ARMADA_TOKEN: TOKEN, VERSION: { id: 'v', tag: '', timestamp: '' }, ARTIFACTS: artifacts, ENVIRONMENTS: readyRegistry(),
      JOB: namespace(() => job), VESSEL: namespace(() => ({ begin: async () => undefined, stop: async () => true })),
    });

    const job = new ArmadaJob(state().ctx, env);

    await job.create(id, v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' }, output: true, logs: 'failed' }));
    await job.alarm();
    await job.claim('v1');
    await job.accept('v1', 0, 0, { slot: 0, attempt: 1 });
    await job.complete('v1', { index: 0, kind: 'exited', exitCode: 0, seconds: 1, vessel: 'v1', attempt: 1, tail: '', output: true, value: '{"n": 1}', inline: true, log: false }, 1000);
    const ask = askTask(env, id);
    const [output, log] = await Promise.all(['0/output', '0/log'].map(ask));

    expect({ output: [output?.status, await output?.text()], log: log?.status, read }).toEqual({ output: [200, '{"n": 1}'], log: 404, read: [] });
  });

  // A gang's red ends in one rank's answer, while its cause is often in another rank's log, or an earlier attempt's.
  test('list every run of a task that kept a log, each gang rank and attempt with its rank, and serve each run\'s log', async () => {
    const id = '20261011120000-0123abcd';
    const artifacts = bucket();
    // The runs are the bucket's: the job is never asked.
    const env = world({ ARMADA_TOKEN: TOKEN, VERSION: { id: 'v', tag: '', timestamp: '' }, ARTIFACTS: artifacts, JOB: namespace(() => ({ protects: async () => false,})) });
    const log = { httpMetadata: { contentType: 'text/plain; charset=utf-8' } };

    await artifacts.put(runKey(id, 0, { vessel: 'v2', attempt: 1 }, 'log'), 'rank one', { ...log, customMetadata: { rank: '1' } });
    await artifacts.put(runKey(id, 0, { vessel: 'v1', attempt: 1 }, 'log'), 'rank zero', { ...log, customMetadata: { rank: '0' } });
    await artifacts.put(runKey(id, 0, { vessel: 'v1', attempt: 1 }, 'output'), 'its answer');
    await artifacts.put(runKey(id, 0, { vessel: 'v3', attempt: 2 }, 'log'), 'again', { ...log, customMetadata: { rank: '0' } });
    // An earlier Worker's log says no rank.
    await artifacts.put(runKey(id, 0, { vessel: 'v4', attempt: 1 }, 'log'), 'earlier', log);
    await artifacts.put(runKey(id, 1, { vessel: 'v5', attempt: 1 }, 'log'), 'another task', log);
    const ask = askTask(env, id);
    const runs = await (await ask('0/runs'))?.json();
    const served = await Promise.all(['0/runs/v2.1/log', '0/runs/v3.2/log'].map(async (path) => await (await ask(path))?.text()));
    const absent = await Promise.all(['0/runs/v2.2/log', '0/runs/v1.1/output', '0/runs/x.1/log', '0/runs/v1/log'].map(async (path) => (await ask(path))?.status));

    expect({ runs, served, absent, none: await (await ask('7/runs'))?.json() }).toEqual({
      runs: { runs: [{ vessel: 'v4', attempt: 1, rank: null }, { vessel: 'v1', attempt: 1, rank: 0 }, { vessel: 'v2', attempt: 1, rank: 1 }, { vessel: 'v3', attempt: 2, rank: 0 }] },
      served: ['rank one', 'again'], absent: [404, 404, 404, 404], none: { runs: [] },
    });
  });
});

describe('a task\'s status token', () => {
  test('reads its job\'s tasks at /status/<job>/<index>, each run until its container is gone, and nothing else', async () => {
    const id = '20261010120000-0123abcd';

    const env = world({
      JOB: namespace((name) => (name === id ? running : undefined)),
      ENVIRONMENTS: readyRegistry(),
      // v2's container cannot be destroyed, so its task may still run after the job ends.
      VESSEL: namespace((name) => ({ begin: async () => undefined, stop: async () => !name.endsWith('/v2') })),
    });

    const running = new ArmadaJob(state().ctx, env);

    await running.create(id, v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }, { item: 'c', argv: ['true'] }], run: { kind: 'command' } }), 'https://armada.test');
    await running.alarm();
    const claim = await running.claim('v1');

    if (claim === null || 'waitMs' in claim) throw new Error('v1 got no task');
    const token = claim.env['ARMADA_STATUS_TOKEN'] ?? '';

    const ask = async (path: string, as = token, method = 'GET') => {
      const answer = await worker.fetch(new Request(path.startsWith('https:') ? path : `https://armada.test${path}`, { method, headers: { authorization: `Bearer ${as}` } }), env);

      return { status: answer.status, body: answer.status === 200 ? v.parse(TaskStatusSchema, await answer.json()) : undefined };
    };

    const runs = (asked: Awaited<ReturnType<typeof ask>>) => asked.body?.running.map((run) => [run.vessel, run.slot, run.attempt]);
    const during = await ask(`${claim.env['ARMADA_STATUS_URL'] ?? ''}/${claim.env['ARMADA_INDEX'] ?? ''}`);

    await running.accept('v1', 0, 3, { slot: 0, attempt: 1 });
    await running.complete('v1', { index: 0, kind: 'exited', exitCode: 3, seconds: 1, vessel: 'v1', attempt: 1, tail: '', output: false }, 1000);
    await running.claim('v2');
    await running.claim('v3');
    await running.cancel('cancelled by its client', 'cancelled');
    const landed = await ask(`/status/${id}/0`);
    const stuck = await ask(`/status/${id}/1`);
    const stopped = await ask(`/status/${id}/2`);
    const refused = await Promise.all([ask(`/jobs/${id}`), ask(`/status/20261010120000-ffffffff/0`), ask(`/status/${id}/0`, 'guess'), ask(`/status/${id}/0`, token, 'POST'), ask(`/status/${id}/3`)]);

    expect({
      identity: [claim.env['ARMADA_JOB_ID'], claim.env['ARMADA_VESSEL'], 'ARMADA_TOKEN' in claim.env],
      during: [during.body?.phase, during.body?.state, during.body?.attempt, runs(during)],
      landed: [landed.body?.state, landed.body?.exitCode, runs(landed)],
      stuck: [stuck.body?.phase, stuck.body?.state, stuck.body?.reason, runs(stuck)],
      stopped: [stopped.body?.state, runs(stopped)],
      refused: refused.map((each) => each.status),
    }).toEqual({
      identity: [id, 'v1', false],
      during: ['running', 'running', 1, [['v1', 0, 1]]],
      landed: ['exited', 3, []],
      stuck: ['done', 'failed', 'cancelled', [['v2', 0, 1]]],
      stopped: ['failed', []],
      refused: [403, 403, 403, 404, 404],
    });
  });
});

// #61: finding which of Dew's test files made its suite slow meant matching verdict rows to timings for 15 minutes.
describe('a job\'s task', () => {
  test('says at /jobs/<job>/tasks/<index> what it ran, how long its last run took, and where, as its status token reads it', async () => {
    const id = '20261026120000-0123abcd';
    const host = { vendor: 'AuthenticAMD', family: 25, model: 17, name: 'AMD EPYC', level: 4 };
    const env = world({ JOB: namespace(() => job), ENVIRONMENTS: readyRegistry(), VESSEL: namespace(() => ({ begin: async () => undefined, stop: async () => true })) });
    const job = new ArmadaJob(state().ctx, env);
    const slow = { item: { files: ['tests/test_slow.py'] }, argv: ['pytest', 'tests/test_slow.py'] };
    const items = [slow, { item: 'b', argv: ['true'] }];

    await job.create(id, v.parse(JobSpecSchema, { recipe: {}, items, run: { kind: 'command' }, mode: 'fast' }), 'https://armada.test');
    await job.alarm();
    const claim = await job.claim('v1');

    if (claim === null || 'waitMs' in claim) throw new Error('v1 got no task');
    await job.accept('v1', 0, 0, { slot: 0, attempt: 1 });
    await job.complete('v1', { index: 0, kind: 'exited', exitCode: 0, seconds: 412.5, vessel: 'v1', attempt: 1, tail: '', output: false, host }, 1000);

    const ask = async (path: string, as: string) => {
      const answer = await worker.fetch(new Request(`https://armada.test${path}`, { headers: { authorization: `Bearer ${as}`, 'armada-protocol': String(PROTOCOL) } }), env);

      return answer.status === 200 ? v.parse(TaskStatusSchema, await answer.json()) : answer.status;
    };

    const [landed, queued, absent, token] = [await ask(`/jobs/${id}/tasks/0`, TOKEN), await ask(`/jobs/${id}/tasks/1`, TOKEN), await ask(`/jobs/${id}/tasks/2`, TOKEN), await ask(`/status/${id}/0`, claim.env['ARMADA_STATUS_TOKEN'] ?? '')];

    expect({ landed, queued, absent, token }).toEqual({
      landed: { job: id, phase: 'running', index: 0, state: 'exited', attempt: 1, running: [], exitCode: 0, item: slow.item, argv: slow.argv, seconds: 412.5, vessel: 'v1', host },
      queued: { job: id, phase: 'running', index: 1, state: 'queued', attempt: 0, running: [], item: 'b', argv: ['true'] }, absent: 404, token: landed,
    });
  });
});

describe('a run its vessel lost track of', () => {
  test('stays in its task\'s status until its container is gone; the ambiguous slot cannot silently take another task', async () => {
    const id = '20261010120000-4567abcd';

    const env = world({
      JOB: namespace(() => restarted),
      ENVIRONMENTS: readyRegistry(),
      VESSEL: namespace(() => ({ begin: async () => undefined, stop: async () => true })),
    });

    const restarted = new ArmadaJob(state().ctx, env);

    // One task a container: the vessel asks again because it lost its slot's record, not to pack another task.
    await restarted.create(id, v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }, { item: 'b', argv: ['true'] }], run: { kind: 'command' }, pool: 1, mode: 'fast' }), 'https://armada.test');
    await restarted.alarm();
    const first = await restarted.claim('v1');

    if (first === null || 'waitMs' in first) throw new Error('v1 got no task');
    const token = first.env['ARMADA_STATUS_TOKEN'] ?? '';
    const ask = async (index: number) => v.parse(TaskStatusSchema, await (await worker.fetch(new Request(`https://armada.test/status/${id}/${String(index)}`, { headers: { authorization: `Bearer ${token}` } }), env)).json());

    // A reset with no Current cannot safely repeat a launch or overwrite it with another. The job refuses the
    // claim; the vessel's alarm then reports a loss. A stop not confirmed keeps the first run in status.
    await expect(restarted.claim('v1')).rejects.toThrow('before task 0 attempt 1 ended');
    await restarted.vesselFailed('v1', 'the slot lost its claim', { gone: false });
    await restarted.claim('v2');
    const both = await ask(0);

    await restarted.retired('v1', true);
    const gone = await ask(0);

    expect([both, gone].map((status) => status.running.map((run) => [run.vessel, run.attempt])))
      .toEqual([[['v1', 1], ['v2', 2]], [['v2', 2]]]);
  });
});

describe('a job an earlier Worker made', () => {
  test('refuses its tasks\' status, since none of its runs were recorded', async () => {
    const id = '20261010120000-89abcdef';
    const stored = state();
    const env = world({ JOB: namespace(() => earlier), ENVIRONMENTS: readyRegistry(), VESSEL: namespace(() => ({ begin: async () => undefined, stop: async () => true })) });
    const earlier = new ArmadaJob(stored.ctx, env);

    await earlier.create(id, v.parse(JobSpecSchema, { recipe: {}, items: [{ item: 'a', argv: ['true'] }], run: { kind: 'command' } }), 'https://armada.test');
    await stored.ctx.storage.delete('recorded');
    await earlier.alarm();
    const claim = await earlier.claim('v1');

    if (claim === null || 'waitMs' in claim) throw new Error('v1 got no task');
    const answer = await worker.fetch(new Request(`https://armada.test/status/${id}/0`, { headers: { authorization: `Bearer ${claim.env['ARMADA_STATUS_TOKEN'] ?? ''}` } }), env);

    expect(answer.status).toBe(409);
  });
});

describe('a gang rank\'s hub', () => {
  test('reaches the hub of the rank, task and attempt it names, its control socket or a link\'s, and nothing else', async () => {
    const reached: string[] = [];

    const env = world({
      ARMADA_TOKEN: TOKEN,
      HUB: namespace((name: string) => ({
        fetch: async () => {
          reached.push(name);

          return new Response('hubbed');
        },
      })),
    });

    const id = '20261011120000-0123abcd';
    const ask = async (path: string) => (await worker.fetch(new Request(`https://armada.test/hub/${id}/${path}`), env)).status;

    const statuses = [await ask('3/1/2/control'), await ask('3/1/0/link?id=0123456789abcdef&port=1'), await ask('3/1/2/other'),
      await ask('x/1/2/control'), await ask('3/1/control'), await ask('3/1/2/control/more'), await ask('03/1/2/control'), await ask('3/1/2/control')];

    expect({ statuses, reached }).toEqual({ statuses: [200, 200, 404, 404, 404, 404, 404, 200], reached: [`${id}/3/1/2`, `${id}/3/1/0`, `${id}/3/1/2`] });
  });

  test('logs each open when it arrives, before its hub answers, and its status and duration when it does or fails', async () => {
    const id = '20261011120000-0123abcd';
    const logged: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => { logged.push(line); });
    const error = spyOn(console, 'error').mockImplementation((line: string) => { logged.push(line); });

    const env = world({
      ARMADA_TOKEN: TOKEN,
      HUB: namespace(() => ({
        fetch: async (request: Request) => {
          if (request.url.includes('/control')) return new Response('hubbed');

          if (request.url.includes('accept')) throw new Error('Durable Object reset because its code was updated');

          return new Response('forbidden', { status: 403 });
        },
      })),
    });

    try {
      const link = '0123456789abcdef';
      const ask = async (path: string) => await worker.fetch(new Request(`https://armada.test/hub/${id}/${path}`, { headers: { 'armada-relay': 'secret' } }), env);

      await ask('3/1/2/control?from=2&n=1');
      await ask(`3/1/0/link?id=${link}&port=1&from=2&n=4`);
      await expect(ask(`3/1/1/link?id=${link}&accept=1&from=1`)).rejects.toThrow('Durable Object reset because its code was updated');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }

    // Each line as it parsed, its duration said only to have been taken.
    const lines = logged.map((line) => {
      const { ms, ...rest } = v.parse(v.looseObject({ ms: v.optional(v.number()) }), JSON.parse(line));

      return ms === undefined ? rest : { ...rest, ms: 'taken' };
    });

    expect(lines).toEqual([
      { hub: `${id}/3/1/2`, open: 'control', from: '2', n: '1', phase: 'arrived' },
      { hub: `${id}/3/1/2`, open: 'control', from: '2', n: '1', phase: 'answered', status: 200, ms: 'taken' },
      { hub: `${id}/3/1/0`, open: 'link', id: '0123456789abcdef', port: '1', from: '2', n: '4', phase: 'arrived' },
      { hub: `${id}/3/1/0`, open: 'link', id: '0123456789abcdef', port: '1', from: '2', n: '4', phase: 'answered', status: 403, ms: 'taken' },
      { hub: `${id}/3/1/1`, open: 'accept', id: '0123456789abcdef', from: '1', phase: 'arrived' },
      { hub: `${id}/3/1/1`, open: 'accept', id: '0123456789abcdef', from: '1', phase: 'failed', error: 'Durable Object reset because its code was updated', ms: 'taken' },
    ]);
    // What the relay presents is never logged.
    expect(logged.join('\n')).not.toContain('secret');
  });
});
