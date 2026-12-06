// The sweeper removes what runs left behind: run branches and state refs,
// open pull requests of run branches, run projects and team-zone documents
// of runs. It removes a run's leftovers when the run is known to be dead
// (registered on this host, process gone) or when they are older than two
// hours and the run is not live. It never touches a live run, and it only
// ever matches names of the run patterns, so it is safe to run at any time.
//
// A dead run with an ownership record is recovered from that record, not by
// name patterns: exactly what it created, checked before and after (see
// ownership.ts). Team-zone documents with its prefix that the record lacks (an
// engine that ran in Actions, outside the proxy) are added to that recovery. Its registration and record are forgotten only once its
// refs, open pull requests and projects read back gone and every document it
// created reads back archived and not trashed.

import type { SharedAdmission } from './shared-state.ts';
import { RUN_ID_PATTERN, runNames } from './isolation.ts';
import type { LinearDocument } from '../../../src/linear/index.ts';
import type { LinearWorld } from './linear-world.ts';
import { deadLocalRuns, forgetRun, liveRuns } from './locks.ts';
import { OwnershipLedger, ownedRuns, readOwnership, recoverOwned, type Recovery } from './ownership.ts';
import type { SandboxRest } from './github.ts';
import type { Sandbox } from './sandbox.ts';

export const SWEEP_AGE_MS = 2 * 3_600_000;

export interface SweepTargets {
  /** Required by the live CLI; omitted only by isolated offline tests. */
  shared?: SharedAdmission;
  /** Explicit stopped-writer recovery, after rotating shared ownership. */
  recovering?: string;
  sandbox: Sandbox;
  rest: SandboxRest;
  world: LinearWorld;
  /** Team ids whose team-zone documents may hold run documents. */
  teamIds: string[];
}

export interface SweepReport {
  removedRefs: string[];
  closedPullRequests: number[];
  deletedProjects: string[];
  archivedDocuments: number;
  /** Dead runs recovered from their ownership records. */
  recovered: Recovery[];
  keptLive: string[];
  errors: string[];
}

export function shouldSweep(runId: string, createdAt: number | null, now: number, live: ReadonlySet<string>, dead: ReadonlySet<string>): boolean {
  if (!RUN_ID_PATTERN.test(runId) || live.has(runId)) return false;
  if (dead.has(runId)) return true;
  return createdAt !== null && now - createdAt > SWEEP_AGE_MS;
}

export async function sweep(targets: SweepTargets, stateDir: string, now = Date.now()): Promise<SweepReport> {
  const live = liveRuns(stateDir, now);
  // Any shared read error stops before the first remote cleanup mutation.
  const shared = await targets.shared?.store.read();
  for (const entry of shared?.runs ?? []) live.add(entry.runId);
  const recovering = targets.recovering;
  if (recovering !== undefined) {
    if (!shared?.runs.some((entry) => entry.runId === recovering && entry.recovering)) throw new Error('recovery requires a fenced shared reservation');
    live.delete(recovering);
  }
  const dead = deadLocalRuns(stateDir, now);
  for (const runId of live) dead.delete(runId);
  if (recovering !== undefined) { dead.clear(); dead.add(recovering); }
  const canSweep = (runId: string, createdAt: number | null) => (recovering === undefined || recovering === runId) && shouldSweep(runId, createdAt, now, live, dead);
  const report: SweepReport = { removedRefs: [], closedPullRequests: [], deletedProjects: [], archivedDocuments: 0, recovered: [], keptLive: [...live].sort(), errors: [] };
  // Dead runs whose Linear side is recovered from their records, not by name.
  const recorded = new Set(ownedRuns(stateDir).filter((runId) => dead.has(runId)));
  const named = new Map<string, Array<LinearDocument & { runId: string }>>();
  const attempt = async (what: string, action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      report.errors.push(`${what}: ${(error as Error).message}`);
    }
  };

  await attempt('pull requests', async () => {
    for (const pr of await targets.rest.pullRequests('t/', 'open')) {
      const runId = /^t\/([0-9a-f]{6})\//.exec(pr.head.ref)?.[1];
      if (runId === undefined || !canSweep(runId, Date.parse(pr.created_at))) continue;
      await targets.rest.closePullRequest(pr.number);
      report.closedPullRequests.push(pr.number);
    }
  });

  // Evidence first. A run's refs and projects are what tie its top-level team-zone page, titled with the bare run
  // id, to the run (`runZoneDocuments`): they are read before anything is removed, and removed only once the
  // run's team-zone documents are archived, so a failed archive leaves the next sweep what it needs.
  // Git: group refs by run; a run's age is its tracked branch's (or any ref's) newest commit time.
  const refs = await targets.sandbox.runRefs();
  const byRun = new Map<string, Array<{ ref: string; oid: string }>>();
  for (const ref of refs) byRun.set(ref.runId, [...(byRun.get(ref.runId) ?? []), ref]);
  const projects: Awaited<ReturnType<typeof targets.world.runProjects>> = [];
  await attempt('projects', async () => {
    projects.push(...(await targets.world.runProjects()));
  });
  // Runs known by their refs, projects or records: only these can own a top-level team-zone page titled with
  // the bare run id.
  const known = new Set<string>([...byRun.keys(), ...recorded, ...dead, ...projects.map((project) => project.runId)]);

  // Leftover team-zone documents are archived through a run project, never trashed: trashed documents count
  // against a team zone's cap and cannot be purged.
  let zonesRead = true;
  const unarchived = new Set<string>();
  for (const teamId of targets.teamIds) {
    let listed: Awaited<ReturnType<typeof targets.world.runTeamDocuments>>;
    try {
      listed = await targets.world.runTeamDocuments(teamId, { roots: known });
    } catch (error) {
      zonesRead = false;
      report.errors.push(`team-zone documents: ${(error as Error).message}`);
      continue;
    }
    const zoneByRun = new Map<string, typeof listed>();
    // A run's pages go together or not at all: a young page left behind under an archived run page could no
    // longer be found through it.
    const young = new Set(listed.filter((document) => !canSweep(document.runId, Date.parse(document.createdAt))).map((document) => document.runId));
    for (const unswept of young) unarchived.add(unswept);
    for (const document of listed) {
      if (young.has(document.runId)) continue;
      // A recorded run's documents found by name (an engine that ran outside the proxy, in Actions) go to its
      // recovery, which checks its record first.
      if (recorded.has(document.runId)) {
        named.set(document.runId, [...(named.get(document.runId) ?? []), document]);
        continue;
      }
      zoneByRun.set(document.runId, [...(zoneByRun.get(document.runId) ?? []), document]);
    }
    for (const [runId, documents] of zoneByRun) {
      await attempt(`team-zone documents of run ${runId}`, async () => {
        try {
          report.archivedDocuments += await targets.world.archiveRunTeamDocuments(documents, runId, runNames(runId).helperProject('archive'));
        } catch (error) {
          unarchived.add(runId);
          throw error;
        }
      });
    }
  }
  // A zone that could not be read may hold any run's pages: every run keeps its evidence until a later sweep.
  const keepEvidence = (runId: string) => !zonesRead || unarchived.has(runId);

  for (const [runId, runRefs] of byRun) {
    if (live.has(runId) || (recovering !== undefined && recovering !== runId) || keepEvidence(runId)) continue;
    let newest: number | null = null;
    if (!dead.has(runId)) {
      for (const ref of runRefs) {
        const time = await targets.sandbox.commitTime(ref.oid);
        if (time !== null) newest = Math.max(newest ?? 0, time);
      }
    }
    if (!canSweep(runId, newest)) continue;
    await attempt(`refs of run ${runId}`, async () => {
      await targets.sandbox.deleteRunRefs(runId, runRefs.map((ref) => ref.ref));
      report.removedRefs.push(...runRefs.map((ref) => ref.ref));
    });
  }

  await attempt('projects', async () => {
    for (const project of projects) {
      if (recorded.has(project.runId) || keepEvidence(project.runId) || !canSweep(project.runId, Date.parse(project.createdAt))) continue;
      await targets.world.deleteProject(project, project.runId);
      report.deletedProjects.push(project.name);
    }
  });

  for (const runId of [...recorded].sort()) {
    await attempt(`recovery of run ${runId}`, async () => {
      const owned = readOwnership(stateDir, runId);
      if (owned === null) return;
      const recovery = await recoverOwned(targets.world, owned, new OwnershipLedger(stateDir, runId), named.get(runId) ?? []);
      report.recovered.push(recovery);
      report.deletedProjects.push(...recovery.deletedProjects);
      report.archivedDocuments += recovery.archivedDocuments;
      if (recovery.problems.length > 0) throw new Error(recovery.problems.join('; '));
    });
  }

  // A dead run is forgotten only once its refs and open pull requests read back gone.
  if (dead.size > 0) await attempt('refs read back', async () => {
    const left = (await targets.sandbox.runRefs()).filter((ref) => dead.has(ref.runId)).map((ref) => ref.ref);
    if (left.length > 0) throw new Error(`still on the sandbox: ${left.join(', ')}`);
  });
  if (dead.size > 0) await attempt('pull requests read back', async () => {
    const open = (await targets.rest.pullRequests('t/', 'open')).filter((pr) => dead.has(/^t\/([0-9a-f]{6})\//.exec(pr.head.ref)?.[1] ?? ''));
    if (open.length > 0) throw new Error(`still open: ${open.map((pr) => pr.number).join(', ')}`);
  });

  if (report.errors.length === 0) for (const runId of dead) if (runId !== recovering) forgetRun(stateDir, runId);
  return report;
}
