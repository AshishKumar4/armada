import { DurableObject } from 'cloudflare:workers';
import { errorOf, hex, sha256 } from '../../src/protocol';
import type { ArmadaEnvironments, ArmadaPreparer } from './environments';
import type { ArmadaEstimates } from './estimates';
import type { ArmadaFleet } from './fleet';
import type { ArmadaWebhooks } from './hooks';
import type { ArmadaSecrets } from './secrets';
import type { ArmadaTasks } from './tasks';
import type { ArmadaJob } from './job';
import type { ArmadaTimings } from './timings';
import type { ArmadaVessel } from './vessel';
import type { ArmadaHub } from './hub';

export interface Env {
  readonly JOB: DurableObjectNamespace<ArmadaJob>;
  readonly VESSEL: DurableObjectNamespace<ArmadaVessel>;
  readonly ENVIRONMENTS: DurableObjectNamespace<ArmadaEnvironments>;
  readonly PREPARER: DurableObjectNamespace<ArmadaPreparer>;
  readonly TIMINGS: DurableObjectNamespace<ArmadaTimings>;
  readonly FLEET: DurableObjectNamespace<ArmadaFleet>;
  readonly TASKS: DurableObjectNamespace<ArmadaTasks>;
  readonly SECRETS: DurableObjectNamespace<ArmadaSecrets>;
  readonly WEBHOOKS: DurableObjectNamespace<ArmadaWebhooks>;
  /** What each class of task used, by class (`estimates.ts`). */
  readonly ESTIMATES: DurableObjectNamespace<ArmadaEstimates>;
  /** Each gang rank's end of its gang's network (`hub.ts`). */
  readonly HUB: DurableObjectNamespace<ArmadaHub>;
  /** Packs, task outputs and logs, verdicts. */
  readonly ARTIFACTS: R2Bucket;
  /** The bearer the SDK presents (`~/.config/armada/connection.json`). */
  readonly ARMADA_TOKEN: string;
  /** Concurrent vCPUs across every job of this deployment. */
  readonly FLEET_VCPUS: string;
  /** Concurrent memory, in MiB, across every job of this deployment: `armada deploy` gives the account's memory in
   *  FLEET_VCPUS's share of its vCPUs. An earlier deploy gave none, and its fleet counted vCPUs alone. */
  readonly FLEET_MEMORY_MIB?: string;
  /** The commit `armada deploy` built this Worker from, written into the deployed vars. */
  readonly ARMADA_SHA?: string;
  /** The interface its Durable Objects call each other by (`contractOf`), written into the deployed vars. */
  readonly ARMADA_CONTRACT?: string;
  /** What a client and this Worker each derive (`derivedOf`), as `armada deploy` gives it; empty or absent before. */
  readonly ARMADA_DERIVED?: string;
  /** The deployment's name and its account, written into the deployed vars: its own container apps are named for it. */
  readonly ARMADA_NAME?: string;
  readonly ARMADA_ACCOUNT?: string;
  /** A read-only token for the account's Containers API, which `armada deploy` gives from ARMADA_ACCOUNT_TOKEN, empty
   *  without one; the fleet lends past its cap only with it (`readAccount`). */
  readonly ACCOUNT_TOKEN?: string;
  /** The deployed version, which a drain names. */
  readonly VERSION: WorkerVersionMetadata;
  /** How many of the most recently used environments keep their snapshots beyond those open jobs use
   *  (`armada deploy --keep`, 3 by default). */
  readonly KEEP_ENVIRONMENTS?: string;
  /** How many times its vCPUs a container's packed tasks' busiest windows may add to (`roomOf`): `armada deploy
   *  --peak-share`, kept across deploys; 1, none past its vCPUs, where absent. */
  readonly PEAK_SHARE?: string;
  /** `user:password` for the account's registry, which deletes the snapshots past those kept; `armada deploy` mints
   *  it. */
  readonly REGISTRY_CREDENTIALS?: string;
  /** When those credentials expire, an ISO date, which `/health` reports. */
  readonly REGISTRY_CREDENTIALS_EXPIRE?: string;
}

/** The R2 key of a commit's pack: from the root, or what it adds to an environment's commit, under its packer
 *  (`PACKER`), or under the key an earlier client's pack has always had; and its shallow boundary as sent, so a pack
 *  of a shallow clone is never served for one with more history (#34). */
export async function packKey(project: string, { sha, base, packer, shallow = [] }: { readonly sha: string; readonly base: string; readonly packer?: number | undefined; readonly shallow?: readonly string[] | undefined }): Promise<string> {
  const boundary = shallow.length === 0 ? '' : `.s${(await sha256([...shallow].sort().join(','))).slice(0, 16)}`;

  return `packs/${project}/${sha}.${base}${packer === undefined ? '' : `.p${String(packer)}`}${boundary}.pack`;
}

/** The R2 key of a pushed bundle, by the digest of its bytes. It is kept while a task id points to it, and for a week
 *  after, for the jobs still running it (`sweepBundles`). */
export const bundleKey = (digest: string): string => `code/${digest}.mjs`;

/** The R2 key of the artifacts task `index` of `job` left when the fleet recalled its container while it ran: its next
 *  attempt starts with them (ARMADA_RESUME), so a task that keeps its progress there goes on from it, not from zero
 *  (#4544). Replaced by each later recall, and deleted once the task's answer is kept. */
export const resumeKey = (job: string, index: number): string => `jobs/${job}/tasks/${String(index)}/resume.tar.gz`;

/** Each of a task's stored files, by the name its route has. */
const LEAVES = { output: 'output', log: 'log.gz', artifacts: 'artifacts.tar.gz' } as const;

/** The R2 keys of one run's output, log and artifacts archive: a run is a vessel's attempt at the task, so two copies
 *  of a task, or two ranks of a gang, never write over each other's, and the task's files are its kept run's. */
export const runKey = (job: string, index: number, { vessel, attempt }: { readonly vessel: string; readonly attempt: number }, leaf: keyof typeof LEAVES): string =>
  `jobs/${job}/tasks/${String(index)}/${vessel}.${String(attempt)}/${LEAVES[leaf]}`;

/** The run whose log `key` is under task `index` of `job` (`runKey`), or null for any other key. */
export function logRun(job: string, index: number, key: string): { readonly vessel: string; readonly attempt: number } | null {
  const [prefix, suffix] = [`jobs/${job}/tasks/${String(index)}/`, `/${LEAVES.log}`];

  if (!key.startsWith(prefix) || !key.endsWith(suffix)) return null;
  const run = /^([^/]+)\.(\d+)$/u.exec(key.slice(prefix.length, -suffix.length));

  return run?.[1] === undefined || run[2] === undefined ? null : { vessel: run[1], attempt: Number(run[2]) };
}

/** Where an earlier Worker kept a task's files, under the task itself. */
export const taskKey = (job: string, index: number, leaf: keyof typeof LEAVES): string => `jobs/${job}/tasks/${String(index)}/${LEAVES[leaf]}`;

/** Bytes as text, or undefined when they are not UTF-8. */
export function textOf(bytes: ArrayBuffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch (cause) {
    // A fatal decoder throws a TypeError on bytes that are not UTF-8.
    if (cause instanceof TypeError) return undefined;

    throw cause;
  }
}

/** Whether `bytes` are text an outcome carries whole (`Outcome.inline`): UTF-8 whose text (`textOf`, which drops a
 *  leading byte-order mark) is every one of them. */
export function carried(bytes: ArrayBuffer): boolean {
  const text = textOf(bytes);

  return text !== undefined && new TextEncoder().encode(text).byteLength === bytes.byteLength;
}

/** The one instance of a deployment-wide object. */
export const SINGLE = 'all';

/** A deployment-wide object. It says which interface its code runs (`ARMADA_CONTRACT`): an object keeps running its
 *  earlier code for minutes after a deploy, and the fleet admits a version's first job once each runs that version's
 *  (`ArmadaFleet.admitJob`). */
export class ArmadaSingle extends DurableObject<Env> {
  contract(): string | undefined {
    return this.env.ARMADA_CONTRACT;
  }
}

/** An error and every cause under it, on one line. */
function chain(error: Error): string {
  if (error.cause instanceof Error) return `${error.message}: ${chain(error.cause)}`;

  return error.cause === undefined ? error.message : `${error.message}: ${JSON.stringify(error.cause)}`;
}

/** A caught value on one line, its causes after it. */
export const said = ({ cause }: { readonly cause: unknown }): string => chain(errorOf({ cause }));

/** Whether `supplied` is `expected`, compared in constant time. */
export function equal(expected: string, supplied: string): boolean {
  const want = new TextEncoder().encode(expected);
  const got = new TextEncoder().encode(supplied);

  return want.length === got.length && crypto.subtle.timingSafeEqual(want, got);
}

/** HMAC-SHA256 of `message` under `key`, in hex. */
export async function hmac(key: string, message: string): Promise<string> {
  const imported = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

  return hex(await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(message)));
}

/** What a job's tasks get as ARMADA_STATUS_TOKEN: it reads that job's tasks at `/status/<job>/<index>` and nothing else.
 *  Derived from the bearer, so no object stores it, and a fixture that keeps it keeps no deployment-wide secret. */
export const statusToken = async (bearer: string, job: string): Promise<string> => await hmac(bearer, `status/${job}`);

/** What a gang attempt's relays present to its ranks' hubs (`ArmadaHub`). Derived from the bearer, so the job hands it
 *  out and a hub checks it without either storing it. */
export const gangToken = async (bearer: string, job: string, index: number, attempt: number): Promise<string> =>
  await hmac(bearer, `gang/${job}/${String(index)}/${String(attempt)}`);
