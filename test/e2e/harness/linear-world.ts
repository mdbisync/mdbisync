// The run's world in Linear: teams, the run's projects (created as an
// editor with neutral names and deleted afterwards), the editors' clients
// for scripted human edits, and cleanup that touches only what a run made.
// Fixture projects and anything else that is no run's are never written.

import { randomUUID } from 'node:crypto';
import { LinearClient, GraphQLTransport, LinearGraphQLError, type LinearDocument } from '../../../src/linear/index.ts';
import { runOfProject, runOfTeamTitle } from './isolation.ts';
import { observingFetch, type OwnershipLedger, type WriteObserver } from './ownership.ts';
import { retryCleanup } from './cleanup-retry.ts';

/** Pages Linear nests below a top-level document, which bounds an ancestor walk. */
const MAX_PAGE_LEVELS = 5;

/**
 * The run documents of a team zone (documents without a project), each with its run id:
 *
 * - a document titled `<run>/…` (folders encoded as title paths);
 * - a top-level page titled exactly with the id of a run in `roots`: the run's folder once folders are nested
 *   pages. A bare id is no evidence of its own (any six hex characters read as one), so only runs known from
 *   their refs, projects or records count;
 * - every page below one of those, found by parent: its title carries no run id.
 *
 * Trashed documents count only `withTrash`, and so do pages archived (not trashed) below a trashed ancestor,
 * which Linear restores with it. Ancestors come first, so cleanup restores and moves a parent before its pages.
 */
export function runZoneDocuments<T extends Pick<LinearDocument, 'id' | 'title' | 'trashed' | 'archivedAt'>>(
  documents: readonly T[],
  parents: ReadonlyMap<string, string | null>,
  roots: ReadonlySet<string>,
  withTrash: boolean,
): Array<T & { runId: string }> {
  const byId = new Map(documents.map((document) => [document.id, document]));
  const ancestors = (document: T): T[] => {
    const chain: T[] = [];
    for (let parent = parents.get(document.id) ?? null; parent !== null && chain.length < MAX_PAGE_LEVELS; parent = parents.get(parent) ?? null) {
      const found = byId.get(parent);
      if (found === undefined) break;
      chain.push(found);
    }
    return chain;
  };
  const ownRun = (document: T): string | null => {
    const byTitle = runOfTeamTitle(document.title);
    if (byTitle !== null) return byTitle;
    return roots.has(document.title) && (parents.get(document.id) ?? null) === null ? document.title : null;
  };
  const found: Array<{ document: T & { runId: string }; depth: number }> = [];
  for (const document of documents) {
    const chain = ancestors(document);
    const runId = [document, ...chain].map(ownRun).find((id) => id !== null);
    if (runId === undefined) continue;
    if (document.trashed && !withTrash) continue;
    if (!document.trashed && document.archivedAt !== null && !(withTrash && chain.some((ancestor) => ancestor.trashed))) continue;
    found.push({ document: { ...document, runId }, depth: chain.length });
  }
  return found.sort((a, b) => a.depth - b.depth).map((entry) => entry.document);
}

/** Personal API keys go in the Authorization header as they are, without "Bearer". */
export function apiKeyFetch(base: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    const value = headers.get('authorization');
    if (value?.startsWith('Bearer ')) headers.set('authorization', value.slice('Bearer '.length));
    return base(input, { ...init, headers });
  };
}

/** An editor's client; with an `observer`, every write it sends and Linear's answer are shown to it (a run's ownership record). */
export function editorClient(apiKey: string, baseUrl?: string, observer?: WriteObserver): LinearClient {
  return new LinearClient(new GraphQLTransport({ token: apiKey, baseUrl, fetch: apiKeyFetch(observingFetch(fetch, observer)) }));
}

export interface Team {
  id: string;
  key: string;
  name: string;
}

export interface Project {
  id: string;
  name: string;
  createdAt: string;
}

export class RunWorldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunWorldError';
  }
}

export class LinearWorld {
  readonly client: LinearClient;

  constructor(client: LinearClient) {
    this.client = client;
  }

  async teams(): Promise<Team[]> {
    const data = await this.client.request<{ teams: { nodes: Team[] } }>('Teams', 'query', 'query Teams { teams(first: 50) { nodes { id key name } } }');
    return data.teams.nodes;
  }

  async teamByKey(key: string): Promise<Team> {
    const team = (await this.teams()).find((candidate) => candidate.key === key);
    if (team === undefined) throw new RunWorldError(`the test workspace has no team with key ${key}`);
    return team;
  }

  /**
   * Creates a run project. Its name must be a run project's name. The id is
   * chosen here, so a run's record holds the project before Linear sees the
   * request, even when its answer is lost.
   */
  async createProject(name: string, teamIds: readonly string[], record?: Pick<OwnershipLedger, 'project'>): Promise<Project> {
    if (runOfProject(name) === null) throw new RunWorldError(`refusing to create a project that is no run's: ${name}`);
    const id = randomUUID();
    // On record before Linear sees the request, for a client that does not record its writes itself.
    record?.project({ id, name });
    const data = await this.client.request<{ projectCreate: { success: boolean; project: Project } }>(
      'CreateProject',
      'mutation',
      'mutation CreateProject($input: ProjectCreateInput!) { projectCreate(input: $input) { success project { id name createdAt } } }',
      { input: { id, name, teamIds } },
    );
    if (!data.projectCreate.success) throw new RunWorldError(`Linear did not create project ${name}`);
    return data.projectCreate.project;
  }

  /** Every project whose name is a run project's, with the run id. */
  async runProjects(): Promise<Array<Project & { runId: string }>> {
    return (await this.projects()).flatMap((project) => {
      const runId = runOfProject(project.name);
      return runId === null ? [] : [{ ...project, runId }];
    });
  }

  /** Every project of the workspace, whatever its name. */
  async projects(): Promise<Project[]> {
    const result: Project[] = [];
    let after: string | null = null;
    for (;;) {
      const data: { projects: { nodes: Project[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await this.client.request(
        'RunProjects',
        'query',
        'query RunProjects($after: String) { projects(first: 100, after: $after) { nodes { id name createdAt } pageInfo { hasNextPage endCursor } } }',
        { after },
      );
      result.push(...data.projects.nodes);
      if (!data.projects.pageInfo.hasNextPage) return result;
      after = data.projects.pageInfo.endCursor;
    }
  }

  /** Deletes a run project (its documents go with it). Refuses any other project. */
  async deleteProject(project: Pick<Project, 'id' | 'name'>, runId: string): Promise<void> {
    if (runOfProject(project.name) !== runId) throw new RunWorldError(`refusing to delete project ${project.name}: not a project of run ${runId}`);
    let attempts = 0;
    const data = await retryCleanup(async () => {
      attempts += 1;
      try {
        return await this.client.request<{ projectDelete: { success: boolean } }>('DeleteProject', 'mutation', 'mutation DeleteProject($id: String!) { projectDelete(id: $id) { success } }', { id: project.id });
      } catch (error) {
        // A server error can arrive after the delete was applied. Only a retry's
        // not-found confirms that the project is now gone; the first still fails.
        if (attempts > 1 && error instanceof LinearGraphQLError && error.notFound) return { projectDelete: { success: true } };
        throw error;
      }
    }, undefined, () => this.client.stopped === undefined);
    if (data.projectDelete?.success !== true) throw new RunWorldError(`Linear did not delete project ${project.name}`);
  }

  /**
   * Team-zone documents (no project) of a team that belong to a run
   * (`runZoneDocuments`): titled `<run>/…`, the top-level page of a run in
   * `roots`, and the pages below either. With `trashed`, trashed ones are listed
   * too, and so are pages archived with a trashed ancestor, which come back
   * when cleanup restores it. Cleanup asks for them for its own run only; the
   * sweeper does not, so it never touches trash that runs left before the
   * archive cleanup (freeing that is left to a workspace admin).
   */
  async runTeamDocuments(teamId: string, options: { trashed?: boolean; roots?: ReadonlySet<string> } = {}): Promise<Array<LinearDocument & { runId: string }>> {
    const withTrash = options.trashed === true;
    const documents = (await this.client.listDocuments({ teamId }, { includeArchived: withTrash })).filter((document) => document.projectId === null);
    return runZoneDocuments(documents, await this.parentsInTeam(teamId, withTrash), options.roots ?? new Set(), withTrash);
  }

  /** The parent of every document of a team: id → parent id, null at the top level. */
  private async parentsInTeam(teamId: string, includeArchived: boolean): Promise<Map<string, string | null>> {
    const parents = new Map<string, string | null>();
    let after: string | null = null;
    do {
      const data: { documents: { nodes: Array<{ id: string; parentDocument: { id: string } | null }>; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await this.client.request(
        'TeamDocumentParents', 'query',
        'query TeamDocumentParents($team: ID!, $after: String, $archived: Boolean) { documents(first: 250, after: $after, includeArchived: $archived, filter: { team: { id: { eq: $team } } }) { nodes { id parentDocument { id } } pageInfo { hasNextPage endCursor } } }',
        { team: teamId, after, archived: includeArchived },
      );
      for (const node of data.documents.nodes) parents.set(node.id, node.parentDocument?.id ?? null);
      after = data.documents.pageInfo.hasNextPage ? data.documents.pageInfo.endCursor : null;
    } while (after !== null);
    return parents;
  }

  /**
   * Archives a run's team-zone documents instead of trashing them: per team, it
   * moves them into a run project of that team and deletes the project, which
   * archives them, as Linear does for project documents. Documents come in
   * parents-first order (`runTeamDocuments`). Trashed ones are restored first,
   * and put back in the trash if they are not moved, so a failure never leaves
   * a live document in the zone. Moves go pages before their parents and stop
   * at a team's first failure, so a parent stays while a page below it does.
   * Trashed documents count against a team zone's cap of about 1,000
   * documents and the API cannot purge them; archived ones do not count.
   * Refuses any document that is not one of the run's. Every team is tried;
   * the failures are thrown together at the end.
   */
  async archiveRunTeamDocuments(
    documents: ReadonlyArray<Pick<LinearDocument, 'id' | 'title' | 'projectId' | 'teamId' | 'trashed'> & { runId?: string }>,
    runId: string,
    projectName: string,
    /** Whether a document is the run's; one `runTeamDocuments` found for the run always is. */
    isRuns: (document: Pick<LinearDocument, 'id' | 'title'>) => boolean = (document) => runOfTeamTitle(document.title) === runId,
    /** The run's ownership record, for a client that does not record its writes itself. */
    record?: Pick<OwnershipLedger, 'project' | 'projectDeleted'>,
  ): Promise<number> {
    const byTeam = new Map<string, Array<(typeof documents)[number]>>();
    const problems: string[] = [];
    for (const document of documents) {
      if (document.projectId !== null) continue;
      if (document.runId !== runId && !isRuns(document)) throw new RunWorldError(`refusing to archive a document that is not a team-zone document of run ${runId}`);
      if (document.teamId === null) {
        problems.push(`document ${document.id} has neither a project nor a team`);
        continue;
      }
      const list = byTeam.get(document.teamId) ?? [];
      list.push(document);
      byTeam.set(document.teamId, list);
    }
    let archived = 0;
    for (const [teamId, teamDocuments] of byTeam) {
      let project: Project;
      try {
        project = await this.createProject(projectName, [teamId], record);
      } catch (error) {
        problems.push(`team ${teamId}: ${(error as Error).message}`);
        continue;
      }
      // Trashed documents come back first, parents before their pages: restoring a page brings back the pages
      // Linear archived with it. Then the moves go pages before their parents, and stop at the first failure: a
      // parent stays in the zone while a page below it does, so the next sweep finds the page by its parent again.
      const restored: string[] = [];
      let failed = false;
      for (const document of teamDocuments) {
        if (!document.trashed) continue;
        try {
          await this.client.restoreDocument(document.id);
          restored.push(document.id);
        } catch (error) {
          problems.push(`document ${document.id}: ${(error as Error).message}`);
          failed = true;
          break;
        }
      }
      const moved = new Set<string>();
      for (const document of failed ? [] : [...teamDocuments].reverse()) {
        try {
          await this.client.updateDocument(document.id, { projectId: project.id });
          moved.add(document.id);
          archived += 1;
        } catch (error) {
          problems.push(`document ${document.id}: ${(error as Error).message}`);
          break;
        }
      }
      // What was restored and not moved goes back to the trash, as it was.
      for (const id of restored) if (!moved.has(id)) await this.client.trashDocument(id).catch(() => {});
      try {
        await this.deleteProject(project, runId);
        record?.projectDeleted(project.id);
      } catch (error) {
        problems.push(`project of team ${teamId}: ${(error as Error).message}`);
      }
    }
    if (problems.length > 0) throw new RunWorldError(`archived ${archived}; not archived: ${problems.join('; ')}`);
    return archived;
  }

  /** Active and trashed documents that consume a team's document-zone capacity. */
  async zoneUsage(teamId: string): Promise<{ active: number; trashed: number }> {
    const documents = await this.client.listDocuments({ teamId }, { includeArchived: true });
    const zone = documents.filter((document) => document.projectId === null);
    return { active: zone.filter((document) => !document.trashed && document.archivedAt === null).length, trashed: zone.filter((document) => document.trashed).length };
  }

  /** Trashed documents in a team's zone (not in a project): the count that runs into the zone's cap. */
  async trashedInZone(teamId: string): Promise<number> {
    const documents = await this.client.listDocuments({ teamId }, { includeArchived: true });
    return documents.filter((document) => document.trashed && document.projectId === null).length;
  }

}
