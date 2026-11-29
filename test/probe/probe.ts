// The zero-trust format probe: writes every bank fixture to a Linear document,
// reads it back, writes the readback and reads again, decodes the stored Yjs
// state, and measures the limits the engine depends on. Linear's refusals are
// findings, recorded in the result, never hidden.

import {
  DocumentTooLongError,
  LINEAR_FACTS,
  LinearClient,
  LinearGraphQLError,
  LinearHttpError,
  LinearStoppedError,
  LinearUploadError,
  type LinearFacts,
  type RateLimitSnapshot,
} from '../../src/linear/index.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contentTypeOf } from '../../src/initial-sync/uploads.ts';
import {
  type Copies,
  fromLinear,
  linkedAssets,
  probedFixtures,
  readFixture,
  sentForm,
  toLinear,
  type AssetMap,
  type Bank,
  type BankFixture,
} from './bank.ts';
import { summarizeContentState, type YjsSummary } from './yjs-summary.ts';

/** Probe projects are named with this prefix and the run id; neutral work text. */
export const PROJECT_PREFIX = 'Format probe ';
/** The full name of a probe project: the prefix and a run id (date and six hex digits). */
export const PROJECT_NAME = /^Format probe \d{8}-[0-9a-f]{6}$/;
/** Leftover probe projects older than this are removed at the start of a run. */
export const SWEEP_AGE_MS = 2 * 60 * 60 * 1000;
/**
 * The facts the probe's client works with. The probe measures Linear rather
 * than trusting what was measured before: it sends every title and content,
 * however long, so Linear's own refusals are the findings, and it compares
 * each write's raw payload with its own read-back.
 */
export const PROBE_FACTS: LinearFacts = Object.freeze({
  ...LINEAR_FACTS,
  // Pinned, not inherited: a read-back inside the client would hide the raw
  // payload the probe compares, whatever the last measurement said.
  mutationsReturnStoredContent: true,
  maxTitleLength: Number.POSITIVE_INFINITY,
  maxContentLength: Number.POSITIVE_INFINITY,
});
/** Documents per read-back request; content state is several times the Markdown's size. */
export const READ_PAGE_SIZE = 20;

export interface FixtureResult {
  file: string;
  group: string;
  construct: string;
  class: BankFixture['class'];
  rule?: string | undefined;
  basis: BankFixture['basis'];
  /** The fixture as stored in the bank. */
  source: string;
  /** Linear refused the first write, or the client did before sending it; the error code and message. */
  refused?: string;
  /** The client refused the first write itself, before sending it: over Linear's known limit. */
  refusedBeforeSending?: true;
  /** Linear's form after the first write, asset URLs mapped back to bank paths. */
  first?: string;
  /** Linear's form after writing `first` back. */
  second?: string;
  /** The second readback equals the first byte for byte. */
  fixedPoint?: boolean;
  /** Whether `documentCreate`'s payload held the content the read returned. */
  createReturnedStored?: boolean;
  /** Whether `documentUpdate`'s payload held the content the read returned. */
  updateReturnedStored?: boolean;
  /** Linear refused writing the first readback back. */
  secondRefused?: string;
  yjs?: YjsSummary;
  /** The first direct lookup could only read Markdown for this fixture. */
  yjsBlocked?: string;
  /** Why the Yjs state could not be read or decoded. */
  yjsError?: string;
  /** The decoded state is the same after the second write. */
  yjsStable?: boolean;
}

export interface LimitFact {
  /** Largest accepted value, or the largest tried when nothing was refused. */
  accepted: number;
  /** Smallest refused value, when one was found. */
  refused?: number;
  refusal?: string;
  tries: number;
}

export interface ProbeFacts {
  titleLength?: LimitFact;
  contentLength?: LimitFact;
  /** How the content limit counts: tried with characters of different widths at the limit. */
  contentUnit?: { utf8BytesOnly: string; utf16AndBytes: string; allCounts: string };
  uploads?: Array<{ declaredBytes: number; outcome: string }>;
  mutationsReturnStoredContent?: { create: { same: number; different: number }; update: { same: number; different: number } };
  trashed?: Record<string, string>;
  teamFilterIncludesProjectDocuments?: boolean;
  projectDocumentHasTeam?: boolean;
  complexity?: Array<{ query: string; first: number; complexity: number | undefined; outcome: string }>;
  rateLimitHeaders?: Record<string, string>;
  rateLimitStatus?: unknown;
}

export interface ProbeRun {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  fixtures: FixtureResult[];
  facts: ProbeFacts;
  uploads: Array<{ file: string; outcome: string }>;
  /** Yjs reading was unavailable for the whole run (the field disappeared). */
  yjsBlocked?: string;
  cleanup: string[];
  requests?: unknown;
}

export interface ProbeOptions {
  client: LinearClient;
  bank: Bank;
  runId: string;
  teamKey?: string | undefined;
  /** Probe only fixtures whose path contains this text. */
  only?: string | undefined;
  /** Measure limits and query costs as well (about 60 requests). */
  facts?: boolean;
  /** Complexity per response, filled by the caller's transport hook. */
  complexityLog?: Map<string, number | undefined>;
  log?: (line: string) => void;
  now?: () => number;
}

interface ReadDocument {
  id: string;
  content: string | null;
  contentState?: string | null;
  yjsBlocked?: string;
  trashed: boolean | null;
  archivedAt: string | null;
  team: { id: string } | null;
}

export async function runProbe(options: ProbeOptions): Promise<ProbeRun> {
  const { client, bank, runId } = options;
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const run: ProbeRun = { runId, startedAt: new Date(now()).toISOString(), fixtures: [], facts: {}, uploads: [], cleanup: [] };

  const teamId = await findTeam(client, options.teamKey);
  await sweepLeftovers(client, now(), run, log);
  const projectId = await createProject(client, `${PROJECT_PREFIX}${runId}`, teamId);
  log(`project created for run ${runId}`);
  try {
    const fixtures = probedFixtures(bank).filter((f) => options.only === undefined || f.file.includes(options.only));
    const sources = fixtures.map((fixture) => sentForm(readFixture(bank, fixture)));
    const assets = await uploadAssets(client, bank, sources, run, log);
    await probeFixtures(client, projectId, fixtures, sources, assets, run, log);
    if (options.facts !== false) {
      await measureFacts(client, projectId, teamId, run, options.complexityLog, log);
    }
  } finally {
    try {
      run.cleanup.push(await deleteProject(client, projectId) ? 'run project deleted' : 'run project NOT deleted: Linear did not confirm');
    } catch (error) {
      run.cleanup.push(`run project NOT deleted: ${describe(error)}`);
    }
    run.finishedAt = new Date(now()).toISOString();
  }
  return run;
}

/** Deletes a project; true when Linear confirms. */
async function deleteProject(client: LinearClient, id: string): Promise<boolean> {
  const data = await client.request<{ projectDelete: { success: boolean } }>(
    'DeleteProject',
    'mutation',
    'mutation DeleteProject($id: String!) { projectDelete(id: $id) { success } }',
    { id },
  );
  return data.projectDelete.success === true;
}

async function findTeam(client: LinearClient, key: string | undefined): Promise<string> {
  const data = await client.request<{ teams: { nodes: Array<{ id: string; key: string }> } }>(
    'Teams',
    'query',
    'query Teams { teams { nodes { id key } } }',
  );
  const team = key ? data.teams.nodes.find((t) => t.key === key) : data.teams.nodes[0];
  if (!team) throw new Error(key ? `no team with key ${key}` : 'the workspace has no team');
  return team.id;
}

/**
 * Removes probe projects left by killed runs: only projects with the probe's
 * exact name pattern, created by this app's own user, and older than two hours.
 */
async function sweepLeftovers(client: LinearClient, now: number, run: ProbeRun, log: (line: string) => void): Promise<void> {
  const data = await client.request<{
    viewer: { id: string };
    projects: { nodes: Array<{ id: string; name: string; createdAt: string; creator: { id: string } | null }> };
  }>(
    'ProbeLeftovers',
    'query',
    `query ProbeLeftovers($prefix: String!) {
      viewer { id }
      projects(first: 50, filter: { name: { startsWith: $prefix } }) { nodes { id name createdAt creator { id } } }
    }`,
    { prefix: PROJECT_PREFIX },
  );
  for (const project of data.projects.nodes) {
    if (!isLeftover(project, data.viewer.id, now)) continue;
    const deleted = await deleteProject(client, project.id);
    run.cleanup.push(deleted ? 'leftover probe project deleted' : 'leftover probe project NOT deleted: Linear did not confirm');
    log(deleted ? 'deleted a leftover probe project' : 'a leftover probe project was not deleted');
  }
}

export function isLeftover(project: { name: string; createdAt: string; creator: { id: string } | null }, viewerId: string, now: number): boolean {
  return PROJECT_NAME.test(project.name) && project.creator?.id === viewerId && now - Date.parse(project.createdAt) >= SWEEP_AGE_MS;
}

async function createProject(client: LinearClient, name: string, teamId: string): Promise<string> {
  const data = await client.request<{ projectCreate: { project: { id: string } } }>(
    'CreateProject',
    'mutation',
    'mutation CreateProject($input: ProjectCreateInput!) { projectCreate(input: $input) { project { id } } }',
    { input: { name, teamIds: [teamId] } },
  );
  return data.projectCreate.project.id;
}

async function uploadAssets(
  client: LinearClient,
  bank: Bank,
  sources: readonly string[],
  run: ProbeRun,
  log: (line: string) => void,
): Promise<AssetMap> {
  const urls = new Map<string, string>();
  for (const file of linkedAssets(bank, sources)) {
    const bytes = Uint8Array.from(readFileSync(join(bank.dir, file)));
    try {
      const { assetUrl } = await client.uploadFile({ filename: file.split('/').pop()!, contentType: contentTypeOf(file), bytes });
      urls.set(file, assetUrl);
      run.uploads.push({ file, outcome: 'uploaded' });
    } catch (error) {
      if (error instanceof LinearStoppedError) throw error;
      if (!(error instanceof LinearGraphQLError || error instanceof LinearUploadError)) throw error;
      run.uploads.push({ file, outcome: `refused: ${describe(error)}` });
    }
  }
  log(`uploaded ${urls.size} assets`);
  return { urls };
}

async function probeFixtures(
  client: LinearClient,
  projectId: string,
  fixtures: readonly BankFixture[],
  sources: readonly string[],
  assets: AssetMap,
  run: ProbeRun,
  log: (line: string) => void,
): Promise<void> {
  const created: Array<{ result: FixtureResult; id: string; returned: string | null | undefined }> = [];
  for (const [index, fixture] of fixtures.entries()) {
    const source = sources[index]!;
    const result: FixtureResult = {
      file: fixture.file,
      group: fixture.group,
      construct: fixture.construct,
      class: fixture.class,
      rule: fixture.rule,
      basis: fixture.basis,
      source,
    };
    run.fixtures.push(result);
    try {
      const document = await client.createDocument(
        { projectId },
        { title: `Sample ${index + 1} ${fixture.canary}`, content: toLinear(source, assets) },
      );
      created.push({ result, id: document.id, returned: document.content });
    } catch (error) {
      if (error instanceof DocumentTooLongError) result.refusedBeforeSending = true;
      else if (!isRefusal(error)) throw error;
      result.refused = describe(error);
    }
  }
  log(`created ${created.length} of ${fixtures.length} documents`);

  const firstRead = await readBack(client, created.map((c) => c.id), run);
  const rawFirst = new Map<string, string>();
  const updated: Array<{ result: FixtureResult; id: string; returned: string | null | undefined }> = [];
  for (const entry of created) {
    const document = firstRead.get(entry.id)!;
    const content = document.content ?? '';
    rawFirst.set(entry.id, content);
    const copies: Copies = new Map();
    entry.result.first = fromLinear(content, assets, copies);
    entry.result.createReturnedStored = entry.returned === document.content;
    decodeInto(entry.result, document, assets, run, copies);
    try {
      const after = await client.updateDocument(entry.id, { content });
      updated.push({ result: entry.result, id: entry.id, returned: after.content });
    } catch (error) {
      if (!(error instanceof DocumentTooLongError || isRefusal(error))) throw error;
      entry.result.secondRefused = describe(error);
    }
  }
  log(`wrote ${updated.length} readbacks back`);

  const secondRead = await readBack(client, updated.map((u) => u.id), run);
  for (const entry of updated) {
    const document = secondRead.get(entry.id)!;
    const content = document.content ?? '';
    const copies: Copies = new Map();
    entry.result.second = fromLinear(content, assets, copies);
    entry.result.fixedPoint = content === rawFirst.get(entry.id);
    entry.result.updateReturnedStored = entry.returned === document.content;
    if (entry.result.yjs && !run.yjsBlocked && !document.yjsBlocked) {
      const again: FixtureResult = { ...entry.result };
      delete again.yjs;
      decodeInto(again, document, assets, run, copies);
      entry.result.yjsStable = again.yjs !== undefined && JSON.stringify(again.yjs) === JSON.stringify(entry.result.yjs);
    }
  }
}

function decodeInto(result: FixtureResult, document: ReadDocument, assets: AssetMap, run: ProbeRun, copies: Copies): void {
  if (run.yjsBlocked) return;
  if (document.yjsBlocked) {
    result.yjsBlocked = document.yjsBlocked;
    return;
  }
  if (typeof document.contentState !== 'string' || document.contentState === '') {
    result.yjsError = 'no content state returned';
    return;
  }
  try {
    result.yjs = summarizeContentState(document.contentState, { mapString: (value) => fromLinear(value, assets, copies) });
  } catch (error) {
    result.yjsError = `decode failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const READ_FIELDS = 'id content trashed archivedAt team { id }';

/**
 * Reads every requested document or stops the run. Try the direct lookup for
 * any freshly written document that Linear omits from the collection.
 */
async function readBack(client: LinearClient, ids: readonly string[], run: ProbeRun): Promise<Map<string, ReadDocument>> {
  const result = new Map<string, ReadDocument>();
  // When Linear no longer serves its internal contentState field, keep
  // reading Markdown. A direct lookup can fail for just one document.
  const read = async <T>(
    query: (withState: boolean) => Promise<T>,
    markBlocked: (reason: string, data: T) => void,
  ): Promise<T> => {
    if (run.yjsBlocked) return query(false);
    try {
      return await query(true);
    } catch (error) {
      if (!(error instanceof LinearGraphQLError) || !/contentState/i.test(error.detail ?? '')) throw error;
      const data = await query(false);
      markBlocked(describe(error), data);
      return data;
    }
  };
  for (let start = 0; start < ids.length; start += READ_PAGE_SIZE) {
    const chunk = ids.slice(start, start + READ_PAGE_SIZE);
    const data = await read((withState) => {
      const operation = withState ? 'ReadBack' : 'ReadBackMarkdown';
      return client.request<{ documents: { nodes: ReadDocument[] } }>(
        operation,
        'query',
        `query ${operation}($ids: [ID!]!, $first: Int!) {
          documents(first: $first, includeArchived: true, filter: { id: { in: $ids } }) {
            nodes { ${READ_FIELDS}${withState ? ' contentState' : ''} }
          }
        }`,
        { ids: chunk, first: chunk.length },
      );
    }, (reason) => { run.yjsBlocked = reason; });
    for (const document of data.documents.nodes) result.set(document.id, document);

    for (const id of chunk) {
      if (result.has(id)) continue;
      let document: ReadDocument | null = null;
      try {
        const direct = await read((withState) => {
          const operation = withState ? 'ReadBackDocument' : 'ReadBackDocumentMarkdown';
          return client.request<{ document: ReadDocument | null }>(
            operation,
            'query',
            `query ${operation}($id: String!) {
              document(id: $id) { ${READ_FIELDS}${withState ? ' contentState' : ''} }
            }`,
            { id },
          );
        }, (reason, data) => {
          if (data.document) data.document.yjsBlocked = reason;
        });
        document = direct.document;
      } catch (error) {
        if (!(error instanceof LinearGraphQLError) || !error.notFound) throw error;
      }
      if (document?.id !== id) {
        throw new Error('Linear readback could not find a document written by the probe by either list or direct lookup');
      }
      result.set(id, document);
    }
  }
  return result;
}

async function measureFacts(
  client: LinearClient,
  projectId: string,
  teamId: string,
  run: ProbeRun,
  complexityLog: Map<string, number | undefined> | undefined,
  log: (line: string) => void,
): Promise<void> {
  const facts = run.facts;
  const done = run.fixtures.filter((f) => f.createReturnedStored !== undefined);
  const updatedCount = run.fixtures.filter((f) => f.updateReturnedStored !== undefined);
  facts.mutationsReturnStoredContent = {
    create: { same: done.filter((f) => f.createReturnedStored).length, different: done.filter((f) => !f.createReturnedStored).length },
    update: {
      same: updatedCount.filter((f) => f.updateReturnedStored).length,
      different: updatedCount.filter((f) => !f.updateReturnedStored).length,
    },
  };

  const scratch = await client.createDocument({ projectId }, { title: 'Limits', content: 'Short text.' });

  const titleTry = async (length: number) => attempt(() => client.updateDocument(scratch.id, { title: 'T'.repeat(length) }));
  facts.titleLength = await findLimit(titleTry, 255, 100_000);
  log(`title limit: ${JSON.stringify(facts.titleLength)}`);

  const contentTry = async (length: number) => attempt(() => client.updateDocument(scratch.id, { content: 'a'.repeat(length) }));
  facts.contentLength = await findLimit(contentTry, 200_000, 2_000_000);
  log(`content limit: ${JSON.stringify(facts.contentLength)}`);

  if (facts.contentLength.refused !== undefined) {
    const limit = facts.contentLength.accepted;
    const outcome = async (content: string) => {
      const refusal = await attempt(() => client.updateDocument(scratch.id, { content }));
      return refusal === undefined ? 'accepted' : `refused (${refusal})`;
    };
    // Two-byte letters at the limit are over it only in UTF-8 bytes. Emoji at
    // half the limit plus one are over it in UTF-16 units and bytes, within it
    // in code points. Emoji at the limit plus one are over it in every count:
    // the control that the limit applies to emoji at all.
    facts.contentUnit = {
      utf8BytesOnly: await outcome('\u00e9'.repeat(limit)),
      utf16AndBytes: await outcome('\u{1F600}'.repeat(Math.floor(limit / 2) + 1)),
      allCounts: await outcome('\u{1F600}'.repeat(limit + 1)),
    };
  }

  facts.uploads = [];
  for (const declaredBytes of [10 * 1024 * 1024, 10 * 1024 * 1024 + 1, 100 * 1024 * 1024]) {
    const refusal = await attempt(() =>
      client.request('FileUploadLimit', 'mutation', `mutation FileUploadLimit($size: Int!) {
        fileUpload(contentType: "application/octet-stream", filename: "large.bin", size: $size) { success uploadFile { assetUrl } }
      }`, { size: declaredBytes }),
    );
    facts.uploads.push({ declaredBytes, outcome: refusal === undefined ? 'upload target issued' : `refused (${refusal})` });
  }

  const trashedDoc = await client.createDocument({ projectId }, { title: 'Old notes', content: 'Kept for reference.' });
  await client.trashDocument(trashedDoc.id);
  const seen = async (operation: string, filter: unknown, includeArchived: boolean) => {
    const data = await client.request<{ documents: { nodes: ReadDocument[] } }>(
      operation,
      'query',
      `query ${operation}($filter: DocumentFilter, $includeArchived: Boolean!) {
        documents(first: 50, filter: $filter, includeArchived: $includeArchived) { nodes { ${READ_FIELDS} } }
      }`,
      { filter, includeArchived },
    );
    const found = data.documents.nodes.find((d) => d.id === trashedDoc.id);
    return found ? `listed (trashed: ${found.trashed}, archivedAt set: ${found.archivedAt !== null})` : 'not listed';
  };
  facts.trashed = {
    'project filter': await seen('TrashedByProject', { project: { id: { eq: projectId } } }, false),
    'project filter, includeArchived': await seen('TrashedByProjectArchived', { project: { id: { eq: projectId } } }, true),
    'id filter': await seen('TrashedById', { id: { in: [trashedDoc.id] } }, false),
    'id filter, includeArchived': await seen('TrashedByIdArchived', { id: { in: [trashedDoc.id] } }, true),
  };

  const teamData = await client.request<{ documents: { nodes: ReadDocument[] } }>(
    'TeamFilter',
    'query',
    `query TeamFilter($teamId: ID!, $id: ID!) {
      documents(first: 5, filter: { and: [{ team: { id: { eq: $teamId } } }, { id: { eq: $id } }] }) { nodes { ${READ_FIELDS} } }
    }`,
    { teamId, id: scratch.id },
  );
  facts.teamFilterIncludesProjectDocuments = teamData.documents.nodes.some((d) => d.id === scratch.id);
  const scratchRead = (await readBack(client, [scratch.id], run)).get(scratch.id)!;
  facts.projectDocumentHasTeam = scratchRead.team !== null;

  facts.complexity = [];
  for (const first of [50, 100, 250]) {
    for (const withContent of [false, true]) {
      const operation = `CostList${withContent ? 'Content' : 'Meta'}${first}`;
      const refusal = await attempt(() =>
        client.request(operation, 'query', `query ${operation}($filter: DocumentFilter, $first: Int!) {
          documents(first: $first, filter: $filter) { nodes { id title updatedAt ${withContent ? 'content' : ''} project { id } } pageInfo { hasNextPage endCursor } }
        }`, { filter: { project: { id: { eq: projectId } } }, first }),
      );
      facts.complexity.push({ query: `documents list${withContent ? ' with content' : ''}`, first, complexity: complexityLog?.get(operation), outcome: refusal ?? 'ok' });
    }
  }
  for (const operation of ['ReadBack', 'CreateDocument', 'UpdateDocument', 'FileUpload', 'TrashDocument']) {
    if (complexityLog?.has(operation)) {
      facts.complexity.push({ query: operation, first: operation === 'ReadBack' ? READ_PAGE_SIZE : 1, complexity: complexityLog.get(operation), outcome: 'ok' });
    }
  }

  facts.rateLimitStatus = await client.rateLimitStatus();
  facts.rateLimitHeaders = Object.fromEntries(Object.keys(client.transport.lastRateLimit?.headers ?? {}).sort().map((name) => [name, describeHeader(client.transport.lastRateLimit, name)]));
}

function describeHeader(snapshot: RateLimitSnapshot | undefined, name: string): string {
  const value = snapshot?.headers[name] ?? '';
  return /reset$/.test(name) ? 'epoch milliseconds' : value;
}

/** Runs a write; returns undefined when Linear accepts it, the refusal when it refuses. */
async function attempt(write: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await write();
    return undefined;
  } catch (error) {
    if (isRefusal(error)) return describe(error);
    throw error;
  }
}

/**
 * Finds the largest accepted value: doubles from `start` until Linear refuses
 * or `max` is accepted, then halves the gap.
 */
export async function findLimit(refusalAt: (value: number) => Promise<string | undefined>, start: number, max: number): Promise<LimitFact> {
  let tries = 0;
  const tryValue = async (value: number) => {
    tries += 1;
    return refusalAt(value);
  };
  let low = 0;
  let high: number | undefined;
  let refusal: string | undefined;
  for (let value = start; ; value = Math.min(max, value * 2)) {
    const outcome = await tryValue(value);
    if (outcome === undefined) {
      low = value;
      if (value >= max) return { accepted: value, tries };
    } else {
      high = value;
      refusal = outcome;
      break;
    }
  }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const outcome = await tryValue(middle);
    if (outcome === undefined) low = middle;
    else {
      high = middle;
      refusal = outcome;
    }
  }
  return refusal === undefined ? { accepted: low, refused: high, tries } : { accepted: low, refused: high, refusal, tries };
}

/**
 * Linear answered that the input is not acceptable: a GraphQL error, or an
 * HTTP client error without one (for example 413 for a very large body). A
 * server error (5xx), a network error or a stopped client says nothing about
 * the input: the run ends as unfinished instead of recording a finding.
 *
 * A client with Linear's known limits (the test harness's) refuses an
 * over-limit fixture itself, before sending (`DocumentTooLongError`); the
 * fixture writes record that as the fixture's refusal. It is not Linear's
 * answer, so a limit measurement never counts it and stops instead.
 */
export function isRefusal(error: unknown): boolean {
  if (error instanceof LinearGraphQLError || error instanceof LinearHttpError) {
    return error.httpStatus < 500;
  }
  return false;
}

function describe(error: unknown): string {
  if (error instanceof LinearGraphQLError) {
    // The message names the operation and Linear's code; Linear's text is added
    // here, as the probe writes only its own scratch content. Linear's request id
    // changes on every call and says nothing about the refusal.
    const code = error.message.replace(/^[^:]*: /, '').replace(/ \(HTTP \d+, request [^)]*\)/, '');
    return error.detail === undefined || error.detail === '' ? code : `${code}: ${error.detail}`;
  }
  // Only the status: the request id differs on every call.
  if (error instanceof LinearHttpError) return `HTTP ${error.httpStatus}`;
  if (error instanceof DocumentTooLongError) return `refused before sending: ${error.message.replace(/^[^:]*: /, '')}`;
  return error instanceof Error ? error.message : String(error);
}
