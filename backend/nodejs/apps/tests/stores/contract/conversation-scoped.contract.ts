/**
 * The conversation repository's use cases behind the chat handlers, every store alike: reads and writes of one
 * conversation and of lists through the store-neutral scopes (`scope.ts`), the run claim of a granted conversation,
 * archives and a project's conversations, and the row writer with its change stamps, labels, shares and closures.
 * Store-neutral: the store under test supplies the repository.
 */
import { expect } from 'chai';
import type {
  ConversationRepository,
  EditionCompilers,
  MessageDto,
  NewMessage,
  NewSession,
  SessionFields,
  SessionReadScope,
  SessionSelection,
} from '../../../src/libs/repositories/conversation';
import { sealAnswerForStorage } from '../../../src/modules/enterprise_search/services/conversation/privacy/label';

export interface ScopedConversationFixture {
  repo: ConversationRepository;
  newId(): string;
  /**
   * Registers this store's compiler of one edition row condition, `{ contentIsNot: text }` (rows whose text is not
   * `text`), as an edition registers its own; returns what takes it away again.
   */
  withRowCondition(): () => void;
}

/** The edition row condition the contract reads rows under (`ScopedConversationFixture.withRowCondition`). */
export interface ContentIsNot {
  contentIsNot: string;
}

/** Compilers of a store that compile a row condition only: every other edition part is refused. */
export function rowConditionOnly<Q>(rowCondition: (edition: ContentIsNot) => Q): EditionCompilers<Q> {
  const refused = (): never => {
    throw new Error('only a row condition is compiled here');
  };
  return {
    readScope: refused,
    kind: refused,
    archivedState: refused,
    condition: refused,
    rowCondition: (edition) => rowCondition(edition as ContentIsNot),
  };
}

type Row = Record<string, unknown>;

const HEX = /^[0-9a-f]{24}$/;
const LIST: SessionFields = { exclude: ['__v'] };
// An answer that read record R; the strings are unique so any copy of them in a returned row is found.
const LABEL = {
  v: 5,
  ver: '',
  contentHash: '',
  direct: { records: ['rec-CANARY-S'], vrids: [], nodes: [], saVrids: [], personal: [], agents: [], chat: [], projects: [], marks: [] },
  parents: [],
  complete: true,
  tagset: 1,
  pub: false,
};

export function describeScopedConversationContract(fx: ScopedConversationFixture): void {
  const { repo } = fx;
  const userMsg = (content = 'hi'): NewMessage => ({ messageType: 'user_query', content, createdAt: new Date(), updatedAt: new Date() });
  const botMsg = (content = 'ok', over: Partial<NewMessage> = {}): NewMessage => ({
    messageType: 'bot_response',
    content,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  });
  /** An answer sealed as the chat handlers store it: a version id, its label bound to that version and its text. */
  const sealed = (content: string, over: Row = {}): never =>
    sealAnswerForStorage({
      ...botMsg(content),
      provenance: LABEL,
      parts: [{ type: 'text', content }],
      ...over,
    } as never) as never;
  const open = (org: string, user: string, over: Partial<NewSession> = {}, first = userMsg()) =>
    repo.openSession(
      {
        orgId: org,
        userId: user,
        initiator: user,
        title: 'chat',
        lastActivityAt: Date.now(),
        status: 'Complete',
        sessionType: 'chat',
        ...over,
      },
      first,
    );
  const own = (org: string, user: string, over: Partial<SessionReadScope> = {}): SessionReadScope => ({
    orgId: org,
    userId: user,
    target: { kind: 'chat' },
    owned: true,
    shared: false,
    shareRows: false,
    projectIds: [],
    ...over,
  });
  const ids = (rows: Row[]): string[] => rows.map((r) => String(r._id));
  const page = (selection: SessionSelection, over: Partial<Parameters<ConversationRepository['listSelected']>[0]> = {}) =>
    repo.listSelected({ selection, sort: { lastActivityAt: -1, _id: -1 }, skip: 0, limit: 50, fields: LIST, ...over });
  const carriesNoLabel = (row: object | null | undefined): void => {
    expect(row).to.be.an('object');
    expect(row).to.not.have.any.keys('provenance', 'labelHistory');
    expect(JSON.stringify(row)).to.not.include('CANARY');
  };

  describe('lists through a read scope', () => {
    it('reads the owner\'s chats newest first, leaves archived ones out, and counts up to a cap', async () => {
      const org = fx.newId(), owner = fx.newId();
      const older = await open(org, owner, { title: 'older', lastActivityAt: 1000 });
      const newer = await open(org, owner, { title: 'newer', lastActivityAt: 2000 });
      const archived = await open(org, owner, { title: 'archived', lastActivityAt: 3000 });
      await repo.updateSession({ id: archived._id, orgId: org }, { set: { isArchived: true, archivedBy: owner } });
      await open(fx.newId(), owner, { title: 'another org' });
      const selection: SessionSelection = { scope: own(org, owner), state: { archived: 'no', plainChatsOnly: true } };
      const rows = await page(selection);
      expect(ids(rows)).to.deep.equal([newer._id, older._id]);
      expect(rows[0]).to.not.have.any.keys('__v', 'sessionType', 'nextSeq');
      expect(await repo.countSelected(selection)).to.equal(2);
      expect(await repo.countSelected(selection, undefined, 1)).to.equal(1);
      expect(ids(await page(selection, { skip: 1, limit: 1 }))).to.deep.equal([older._id]);
      const titled = await page(selection, { fields: { include: ['title'] } });
      expect(Object.keys(titled[0] as Row).sort()).to.deep.equal(['_id', 'title']);
    });

    it('puts the caller\'s pinned chats first, page by page', async () => {
      const org = fx.newId(), owner = fx.newId();
      const a = await open(org, owner, { lastActivityAt: 1000 });
      const b = await open(org, owner, { lastActivityAt: 2000 });
      const c = await open(org, owner, { lastActivityAt: 3000 });
      await repo.updateSession({ id: a._id, orgId: org }, { set: { isPinned: true } });
      const selection: SessionSelection = { scope: own(org, owner), state: { archived: 'no' } };
      const sort = { isPinned: -1 as const, lastActivityAt: -1 as const, _id: -1 as const };
      const pinnedFirst = { userId: owner, ownPinIds: [] };
      expect(ids(await page(selection, { sort, pinnedFirst }))).to.deep.equal([a._id, c._id, b._id]);
      expect(ids(await page(selection, { sort, pinnedFirst, skip: 1, limit: 1 }))).to.deep.equal([c._id]);
      expect(ids(await page(selection, { sort, pinnedFirst: { userId: owner, ownPinIds: [b._id] } }))).to.deep.equal([a._id, b._id, c._id]);
    });

    it('reads a chat shared with the caller only while it is shared, and project chats through the caller\'s projects', async () => {
      const org = fx.newId(), owner = fx.newId(), viewer = fx.newId(), project = fx.newId();
      const shared = await open(org, owner, { title: 'shared' });
      const inProject = await open(org, owner, { title: 'project', projectId: project, projectVisibility: 'project' });
      await repo.updateSession(
        { id: shared._id, orgId: org },
        { set: { isShared: true, sharedWith: [{ userId: viewer, accessLevel: 'read' }] } },
      );
      const byShare: SessionSelection = { scope: own(org, viewer, { owned: false, shared: true, shareRows: true }) };
      expect(ids(await page(byShare))).to.deep.equal([shared._id]);
      const byProject: SessionSelection = { scope: own(org, viewer, { owned: false, shared: true, projectIds: [project] }) };
      expect(ids(await page(byProject))).to.deep.equal([inProject._id]);
      expect(await page({ scope: own(org, viewer, { owned: false, shared: false }) })).to.deep.equal([]);
      await repo.updateSession({ id: shared._id, orgId: org }, { set: { isShared: false } });
      expect(await page(byShare)).to.deep.equal([]);
    });

    it('narrows a list by title search, content matches, project, sharing and creation time', async () => {
      const org = fx.newId(), owner = fx.newId(), project = fx.newId();
      const budget = await open(org, owner, { title: 'Budget review', lastActivityAt: 1000 });
      const other = await open(org, owner, { title: 'Hiring', lastActivityAt: 2000 });
      const filed = await open(org, owner, { title: 'Filed', projectId: project, projectVisibility: 'private', lastActivityAt: 3000 });
      const scope = own(org, owner);
      expect(ids(await page({ scope }, { search: { escaped: 'budget' } }))).to.deep.equal([budget._id]);
      expect(ids(await page({ scope }, { search: { escaped: 'budget', contentMatchIds: [other._id] } }))).to.deep.equal([other._id, budget._id]);
      expect(ids(await page({ scope }, { search: { escaped: 'b\\.r' } }))).to.deep.equal([]);
      expect(ids(await page({ scope, params: { projectFilter: { kind: 'project', id: project } } }))).to.deep.equal([filed._id]);
      expect(ids(await page({ scope, params: { projectFilter: { kind: 'unassigned' } } }))).to.deep.equal([other._id, budget._id]);
      await repo.updateSession({ id: other._id, orgId: org }, { set: { isShared: true } });
      expect(ids(await page({ scope, params: { isSharedFilter: true } }))).to.deep.equal([other._id]);
      expect(await page({ scope, params: { startDate: new Date(Date.now() + 60_000) } })).to.deep.equal([]);
      expect(ids(await page({ scope, params: { endDate: new Date(Date.now() + 60_000) } }))).to.have.length(3);
      expect(ids(await page({ scope, state: { id: filed._id } }))).to.deep.equal([filed._id]);
    });

    it('reads the caller\'s own agent chats of every agent but the excluded ones', async () => {
      const org = fx.newId(), owner = fx.newId();
      const kept = await open(org, owner, { sessionType: 'agent', agentKey: 'kept', conversationSource: 'agent_chat' });
      await open(org, owner, { sessionType: 'agent', agentKey: 'gone', conversationSource: 'agent_chat' });
      await open(org, owner, { title: 'plain' });
      const rows = await page({ scope: { kind: 'ownAgentChats', orgId: org, userId: owner, excludeAgentKeys: ['gone'] } });
      expect(ids(rows)).to.deep.equal([kept._id]);
    });
  });

  describe('one conversation by reference', () => {
    it('finds it only as the reference names it: kind, owner, agent, liveness and the archive flag', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner);
      const ref = { id: s._id, orgId: org };
      expect((await repo.findSession({ ...ref, kind: { kind: 'chat' } }))?._id).to.equal(s._id);
      expect(await repo.findSession({ ...ref, kind: { kind: 'agent' } })).to.equal(null);
      expect(await repo.findSession({ ...ref, userId: fx.newId() })).to.equal(null);
      expect(await repo.findSession({ ...ref, agentKey: 'any' })).to.equal(null);
      expect(Object.keys((await repo.findSession(ref, { fields: { include: ['title'] } })) as object).sort()).to.deep.equal(['_id', 'title']);
      await repo.updateSession(ref, { set: { isArchived: true, archivedBy: owner } });
      expect(await repo.findSession({ ...ref, archived: false })).to.equal(null);
      expect(await repo.findSession({ ...ref, archived: 'notTrue' })).to.equal(null);
      await repo.updateSession(ref, { set: { isDeleted: true, deletedBy: owner } });
      expect(await repo.findSession(ref)).to.equal(null);
      expect((await repo.findSession({ ...ref, live: false }))?._id).to.equal(s._id);
      expect(await repo.findSession({ id: fx.newId(), orgId: org })).to.equal(null);
    });

    it('a dotted field names only that part of the field, to read and to leave out', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner, { metadata: { forkOrigin: { from: 'a', at: 1 }, note: 'n' } });
      const ref = { id: s._id, orgId: org };
      // a store may give the field as a map, as the document schema keeps it
      const plain = (v: unknown): unknown => (v instanceof Map ? Object.fromEntries(v) : v);
      const named = (await repo.findSession(ref, { fields: { include: ['metadata.forkOrigin.from', 'title'] } })) as Record<string, unknown>;
      expect(Object.keys(named).sort()).to.deep.equal(['_id', 'metadata', 'title']);
      expect(plain(named.metadata)).to.deep.equal({ forkOrigin: { from: 'a' } });
      const two = (await repo.findSession(ref, { fields: { include: ['metadata.forkOrigin', 'metadata.note'] } })) as Record<string, unknown>;
      expect(plain(two.metadata)).to.deep.equal({ forkOrigin: { from: 'a', at: 1 }, note: 'n' });
      const without = (await repo.findSession(ref, { fields: { exclude: ['metadata.note', 'metadata.none.deeper'] } })) as Record<string, unknown>;
      expect(plain(without.metadata)).to.deep.equal({ forkOrigin: { from: 'a', at: 1 } });
      expect(without.title).to.equal('chat');
    });

    it('reads a detail\'s fields before its rows, with the newest saved failure only', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner, { sessionType: 'agent', agentKey: 'ag', conversationSource: 'agent_chat' });
      for (const message of ['first', 'second'])
        await repo.patchTurnSession(s._id, { lastActivityAt: Date.now(), error: { message, errorType: 'x', timestamp: new Date() } });
      const detail = (await repo.findSessionDetail({ id: s._id, orgId: org }, { withAgentKey: true })) as unknown as Row;
      expect(detail._id).to.equal(s._id);
      expect(detail.agentKey).to.equal('ag');
      expect((detail.conversationErrors as Row[]).map((e) => e.message)).to.deep.equal(['second']);
      expect(detail).to.not.have.any.keys('userId', 'lastActivityAt', 'isDeleted', 'updatedAt', '__v', 'sessionType');
      const without = (await repo.findSessionDetail({ id: s._id, orgId: org }, { withAgentKey: false })) as unknown as Row;
      expect(without).to.not.have.property('agentKey');
    });

    it('a patch sets, removes and counts; an archivist set to null reads back as null; members are replaced whole', async () => {
      const org = fx.newId(), owner = fx.newId(), a = fx.newId(), b = fx.newId();
      const s = await open(org, owner);
      const ref = { id: s._id, orgId: org };
      await repo.updateSession(ref, { set: { isPinned: true } });
      const archived = (await repo.updateSession(ref, {
        set: { isArchived: true, archivedBy: owner, lastActivityAt: 5000 },
        unset: ['isPinned'],
      })) as unknown as Row;
      expect(archived).to.include({ isArchived: true, archivedBy: owner, lastActivityAt: 5000 });
      expect(archived).to.not.have.property('isPinned');
      const restored = (await repo.updateSession(ref, { set: { isArchived: false, archivedBy: null } })) as unknown as Row;
      expect(restored.archivedBy).to.equal(null);
      const before = ((await repo.findSession(ref)) as unknown as Row).rev as number;
      const renamed = (await repo.renameSession(ref, 'Renamed')) as unknown as Row;
      expect(renamed).to.include({ title: 'Renamed', rev: before + 1 });
      const shared = (await repo.updateSession(ref, {
        set: { isShared: true, shareLink: 'link', sharedWith: [{ userId: a, accessLevel: 'write' }, { userId: b }] },
      })) as unknown as Row;
      expect((shared.sharedWith as Row[]).map((m) => [m.userId, m.accessLevel])).to.deep.equal([[a, 'write'], [b, 'read']]);
      const kept = (await repo.updateSession(ref, { set: { shareLink: undefined, title: 'Kept' } })) as unknown as Row;
      expect(kept).to.include({ shareLink: 'link', title: 'Kept' });
      const narrowed = (await repo.updateSession(ref, { set: { sharedWith: [{ userId: b, accessLevel: 'read' }] } })) as unknown as Row;
      expect((narrowed.sharedWith as Row[]).map((m) => m.userId)).to.deep.equal([b]);
      expect(await repo.updateSession({ ...ref, kind: { kind: 'agent' } }, { set: { title: 'no' } })).to.equal(null);
    });

    it('patchTurnSession writes only what the turn changed, keeps the newest 50 failures, and never touches a deleted chat', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner, { title: 'Before' });
      expect(
        await repo.patchTurnSession(s._id, {
          status: 'Failed',
          failReason: 'boom',
          failedRunBy: owner,
          lastActivityAt: 7000,
          modelInfo: { modelKey: 'm1' },
          error: { message: 'e0', errorType: 't', timestamp: new Date(), requestedBy: owner },
        }),
      ).to.equal(true);
      const failed = (await repo.findSession({ id: s._id, orgId: org })) as unknown as Row;
      expect(failed).to.include({ status: 'Failed', failReason: 'boom', failedRunBy: owner, lastActivityAt: 7000, title: 'Before' });
      expect((failed.modelInfo as Row).modelKey).to.equal('m1');
      const [first] = failed.conversationErrors as Row[];
      expect(first).to.include({ message: 'e0', errorType: 't', requestedBy: owner });
      expect(String(first?._id)).to.match(HEX);
      for (let i = 1; i <= 50; i++)
        await repo.patchTurnSession(s._id, { lastActivityAt: 7000 + i, error: { message: `e${String(i)}`, timestamp: new Date() } });
      const errors = ((await repo.findSession({ id: s._id, orgId: org })) as unknown as Row).conversationErrors as Row[];
      expect(errors).to.have.length(50);
      expect(errors[0]?.message).to.equal('e1');
      expect(errors[49]?.message).to.equal('e50');
      await repo.patchTurnSession(s._id, { lastActivityAt: 9000, status: 'Complete', clearFailReason: true });
      expect((await repo.findSession({ id: s._id, orgId: org })) as unknown as Row).to.not.have.property('failReason');
      await repo.updateSession({ id: s._id, orgId: org }, { set: { isDeleted: true } });
      expect(await repo.patchTurnSession(s._id, { lastActivityAt: 9500, status: 'Failed' })).to.equal(false);
    });

    it('reserveRunOn claims a live chat once: a second claim waits, then conflicts; a missing chat is null', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner);
      const ref = { id: s._id, orgId: org, kind: { kind: 'chat' as const } };
      const run = await repo.reserveRunOn(ref, 0);
      expect(run).to.include({ sessionId: s._id, previousStatus: 'Complete' });
      const second = await repo.reserveRunOn(ref, 300).then(() => undefined, (e: unknown) => e);
      expect((second as Error)?.message).to.match(/still being generated/);
      await repo.releaseRun(run!);
      expect((await repo.reserveRunOn(ref, 0))?.sessionId).to.equal(s._id);
      expect(await repo.reserveRunOn({ id: fx.newId(), orgId: org }, 0)).to.equal(null);
      expect(await repo.reserveRunOn({ ...ref, kind: { kind: 'agent' } }, 0)).to.equal(null);
    });

    it('softDeleteAgentChat runs its hook before the write, keeps the chat when the hook fails, and finds only that agent\'s live chats', async () => {
      const org = fx.newId(), owner = fx.newId();
      const a = await open(org, owner, { sessionType: 'agent', agentKey: 'k1', conversationSource: 'agent_chat' });
      expect(await repo.softDeleteAgentChat({ id: a._id, agentKey: 'other', orgId: org }, owner)).to.equal(null);
      const refused = await repo
        .softDeleteAgentChat({ id: a._id, agentKey: 'k1', orgId: org }, owner, () => Promise.reject(new Error('hook refused')))
        .then(() => undefined, (e: unknown) => e);
      expect((refused as Error).message).to.equal('hook refused');
      expect(await repo.findSession({ id: a._id, orgId: org })).to.not.equal(null);
      let ran = false;
      const deleted = (await repo.softDeleteAgentChat({ id: a._id, agentKey: 'k1', orgId: org }, owner, () => {
        ran = true;
        return Promise.resolve();
      })) as unknown as Row;
      expect(ran).to.equal(true);
      expect(deleted).to.include({ isDeleted: true, deletedBy: owner });
      expect(await repo.findSession({ id: a._id, orgId: org })).to.equal(null);
      expect(await repo.softDeleteAgentChat({ id: 'not-an-id', agentKey: 'k1', orgId: org }, owner)).to.equal(null);
    });

    it('findAccessFields reads what a guard decides on, of a live session of the kind', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner, { title: 'secret title' });
      const row = await repo.findAccessFields(s._id, org, { kind: 'chat' });
      expect(row).to.include({ _id: s._id, orgId: org, userId: owner });
      expect(row).to.not.have.property('title');
      expect(await repo.findAccessFields(s._id, org, { kind: 'agent' })).to.equal(null);
    });
  });

  describe('archives and projects', () => {
    it('a search of the archive merges archived chats and agent chats, counting each', async () => {
      const org = fx.newId(), user = fx.newId();
      const c = await open(org, user, { title: 'budget chat' });
      const a = await open(org, user, { title: 'budget agent', sessionType: 'agent', agentKey: 'k1', conversationSource: 'agent_chat' });
      const gone = await open(org, user, { title: 'budget old', sessionType: 'agent', agentKey: 'k2', conversationSource: 'agent_chat' });
      await open(org, user, { title: 'budget live' });
      for (const s of [c, a, gone]) await repo.updateSession({ id: s._id, orgId: org }, { set: { isArchived: true, archivedBy: user } });
      const res = await repo.searchArchivedSelected({
        assistant: { scope: own(org, user), state: { archived: { kind: 'flag' } } },
        agent: { scope: { kind: 'ownAgentChats', orgId: org, userId: user, excludeAgentKeys: ['k2'] }, state: { archived: { kind: 'flag' } } },
        search: { escaped: 'budget' },
        skip: 0,
        limit: 10,
        fields: LIST,
      });
      expect(res.assistantCount).to.equal(1);
      expect(res.agentCount).to.equal(1);
      expect(res.rows.map((r) => [r._id, r.source]).sort()).to.deep.equal([[a._id, 'agent'], [c._id, 'assistant']].sort());
      expect(res.rows[0]).to.not.have.any.keys('sessionType', 'nextSeq', '__v');
    });

    it('grouped agent archives: one page of agents, newest first, each with its newest chats and its count', async () => {
      const org = fx.newId(), user = fx.newId();
      const made: Record<string, string> = {};
      for (const [k, t] of [['g1', 10], ['g1', 20], ['g2', 30]] as const) {
        const s = await open(org, user, { sessionType: 'agent', agentKey: k, conversationSource: 'agent_chat', lastActivityAt: t });
        made[`${k}:${String(t)}`] = s._id;
        await repo.updateSession({ id: s._id, orgId: org }, { set: { isArchived: true, archivedBy: user } });
      }
      const res = await repo.listArchivedAgentGroupsOf({
        orgId: org,
        userId: user,
        archived: { kind: 'flag' },
        excludeAgentKeys: null,
        agentSkip: 0,
        agentLimit: 10,
        chatsPerAgent: 1,
        fields: LIST,
      });
      expect(res.totalAgentCount).to.equal(2);
      expect(res.groups.map((g) => g.agentKey)).to.deep.equal(['g2', 'g1']);
      const g1 = res.groups[1]!;
      expect(g1.totalCount).to.equal(2);
      expect(ids(g1.conversations)).to.deep.equal([made['g1:20']]);
      const excluded = await repo.listArchivedAgentGroupsOf({
        orgId: org, userId: user, archived: { kind: 'flag' }, excludeAgentKeys: ['g2'], agentSkip: 0, agentLimit: 10, chatsPerAgent: 5, fields: LIST,
      });
      expect(excluded.groups.map((g) => g.agentKey)).to.deep.equal(['g1']);
      expect(excluded.groups[0]!.conversations).to.have.length(2);
    });

    it('a project\'s conversations: its list and count, counts per project, every id, and one patch for several', async () => {
      const org = fx.newId(), owner = fx.newId(), project = fx.newId(), other = fx.newId();
      const one = await open(org, owner, { projectId: project, projectVisibility: 'project', lastActivityAt: 1000 });
      const two = await open(org, owner, { projectId: project, projectVisibility: 'project', lastActivityAt: 2000 });
      const elsewhere = await open(org, owner, { projectId: other, projectVisibility: 'project' });
      await repo.updateSession({ id: one._id, orgId: org }, { set: { isDeleted: true } });
      const scope = own(org, owner, { target: { kind: 'any' } });
      const listed = await repo.listProjectSessions({ scope, projectId: project, skip: 0, limit: 10, fields: LIST });
      expect(ids(listed.rows)).to.deep.equal([two._id]);
      expect(listed.total).to.equal(1);
      const counts = await repo.countProjectSessionsIn(scope, [project, other]);
      expect([...counts.entries()].sort()).to.deep.equal([[other, 1], [project, 1]].sort());
      expect((await repo.listSessionIdsOfProject(project)).sort()).to.deep.equal([one._id, two._id].sort());
      await repo.patchSessions([two._id, elsewhere._id], { set: { projectVisibility: 'private' } });
      expect(((await repo.findSession({ id: elsewhere._id, orgId: org })) as unknown as Row).projectVisibility).to.equal('private');
    });

    it('titles of the chats a scope reaches, an archived one only where the archive opens it', async () => {
      const org = fx.newId(), owner = fx.newId(), viewer = fx.newId();
      const visible = await open(org, owner, { title: 'Visible' });
      const archived = await open(org, owner, { title: 'Archived' });
      for (const s of [visible, archived])
        await repo.updateSession({ id: s._id, orgId: org }, { set: { isShared: true, sharedWith: [{ userId: viewer, accessLevel: 'read' }] } });
      await repo.updateSession({ id: archived._id, orgId: org }, { set: { isArchived: true, archivedBy: owner } });
      const titles = await repo.listTitlesIn(own(org, viewer, { owned: false, shared: true, shareRows: true }), [visible._id, archived._id, 'bad'], viewer);
      expect(titles.map((t) => t.title).sort()).to.deep.equal(['Archived', 'Visible']);
      expect(titles.find((t) => t.title === 'Visible')).to.include({ sessionType: 'chat', isArchived: false });
    });
  });

  describe('content search', () => {
    it('finds the owner\'s own words in their own chats, and their answers for the reader check', async () => {
      const org = fx.newId(), owner = fx.newId(), stranger = fx.newId();
      const s = await open(org, owner, {}, userMsg('alpha question'));
      const [answer] = (await repo.insertRows(s._id, org, [sealed('alpha answer', { requestedBy: owner })])).rows as [MessageDto];
      await repo.insertRows(s._id, org, [{ messageType: 'tool_call', content: 'alpha tool output' } as never]);
      const found = await repo.contentMatchCandidates({ orgId: org, ownerId: owner, escapedSearch: 'ALPHA', limit: 10, answersChecked: 10 });
      expect(found?.sessionIds).to.deep.equal([s._id]);
      expect(found?.answers.map((a) => [a._id, a.sessionId, a.messageType, a.content, a.requestedBy, a.labelVer])).to.deep.equal([
        [answer._id, s._id, 'bot_response', 'alpha answer', owner, answer.labelVer],
      ]);
      expect(await repo.contentMatchCandidates({ orgId: org, ownerId: stranger, escapedSearch: 'alpha', limit: 10, answersChecked: 10 })).to.equal(null);
      const none = await repo.contentMatchCandidates({
        orgId: org, ownerId: owner, escapedSearch: 'alpha', limit: 10, answersChecked: 10,
        within: [{ scope: own(org, owner), state: { id: fx.newId() } }],
      });
      expect(none).to.equal(null);
    });
  });

  describe('the row writer', () => {
    it('appends rows with their places and change stamps from the chat\'s rev, and returns them without labels', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner, { lastActivityAt: 1000 });
      const before = ((await repo.findSession({ id: s._id, orgId: org })) as unknown as Row).rev as number;
      const { rows, stored } = await repo.insertRows(s._id, org, [userMsg('q') as never, sealed('a', { requestedBy: owner, runId: 'run-1' })]);
      const [q, a] = rows as [MessageDto, MessageDto];
      expect(a.seq).to.equal(q.seq + 1);
      expect([q.changeRev, a.changeRev]).to.deep.equal([before + 1, before + 2]);
      expect(a.labelVer).to.match(HEX);
      expect(a).to.include({ requestedBy: owner, runId: 'run-1' });
      for (const row of rows) carriesNoLabel(row);
      expect(stored.map((r) => String(r._id))).to.deep.equal([q._id, a._id]);
      expect((stored[1]!.provenance as Row).ver).to.equal(a.labelVer);
      const after = (await repo.findSession({ id: s._id, orgId: org })) as unknown as Row;
      expect(after.rev).to.equal(before + 2);
      expect(after.lastActivityAt as number).to.be.greaterThan(1000);
      const first = await repo.reserveChangeRevs(s._id, 3);
      expect(first).to.equal(before + 3);
      const end = await repo.allocateSeq(s._id, 2);
      expect(end).to.equal(a.seq + 2);
      const missing = await repo.insertRows(fx.newId(), org, [userMsg() as never]).then(() => undefined, (e: unknown) => e);
      expect((missing as Error).message).to.match(/not found/i);
    });

    it('replaces a row in place with a fresh stamp, archiving the label of the version it replaced', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner);
      const [a] = (await repo.insertRows(s._id, org, [sealed('One.', { runId: 'run-1' })])).rows as [MessageDto];
      const { rows, stored } = await repo.replaceRow(a._id, org, sealed('Two.', { runId: 'run-2' }));
      const [b] = rows as [MessageDto];
      expect(b).to.include({ _id: a._id, seq: a.seq, content: 'Two.', runId: 'run-2' });
      expect(b.changeRev as number).to.be.greaterThan(a.changeRev as number);
      expect(b.labelVer).to.not.equal(a.labelVer);
      carriesNoLabel(b);
      expect(String(stored[0]?._id)).to.equal(a._id);
      const label = (await repo.listMessageLabels(org, [a._id])).get(a._id)!;
      const history = label.labelHistory as Row[];
      expect(history[history.length - 1]).to.include({ ver: a.labelVer, runId: 'run-1' });
      expect((await repo.listMessagesOfRuns(org, [s._id], ['run-1'])).map((r) => r._id)).to.deep.equal([a._id]);
      expect((await repo.listMessagesOfRuns(org, [s._id], ['run-2'])).map((r) => r._id)).to.deep.equal([a._id]);
      expect((await repo.replaceRow(fx.newId(), org, sealed('Three.'))).rows).to.deep.equal([]);
    });

    it('rewrites a live question of the chat, its files only when given', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner);
      const files = [{ recordId: 'r1', recordName: 'a.pdf', mimeType: 'application/pdf', extension: 'pdf' }];
      const [q, a] = (await repo.insertRows(s._id, org, [{ ...userMsg('before'), attachments: files } as never, sealed('answer')])).rows as [MessageDto, MessageDto];
      const edited = await repo.rewriteQuestion(q._id, 'after', s._id, org);
      expect(edited).to.include({ _id: q._id, content: 'after' });
      expect((edited!.attachments ?? []).map((f) => f.recordId)).to.deep.equal(['r1']);
      expect(edited!.changeRev as number).to.be.greaterThan(q.changeRev as number);
      const refiled = await repo.rewriteQuestion(q._id, 'again', s._id, org, undefined, []);
      expect(refiled!.attachments).to.deep.equal([]);
      expect(await repo.rewriteQuestion(a._id, 'not a question', s._id, org)).to.equal(null);
      expect(await repo.rewriteQuestion(q._id, 'elsewhere', (await open(org, owner))._id, org)).to.equal(null);
    });

    it('sets fields of a live row while what it was read at still holds, and removes rows as stamped markers live reads skip', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner);
      const [q, a] = (await repo.insertRows(s._id, org, [userMsg('q') as never, sealed('a')])).rows as [MessageDto, MessageDto];
      expect(await repo.setRowFields(s._id, { id: a._id, sameVersionAs: { labelVer: a.labelVer } }, { status: 'stopped' })).to.equal(true);
      expect(await repo.setRowFields(s._id, { id: a._id, sameVersionAs: { labelVer: fx.newId() } }, { status: 'stopped' })).to.equal(false);
      expect(await repo.setRowFields(s._id, { id: a._id, messageType: 'user_query' }, { status: 'stopped' })).to.equal(false);
      expect((await repo.findLiveRow(s._id, a._id))?.status).to.equal('stopped');
      const live = await repo.countLiveRows(s._id, org);
      expect(await repo.retireRows([a._id, fx.newId()], { sessionId: s._id, orgId: org }, undefined, owner)).to.equal(1);
      expect(await repo.countLiveRows(s._id, org)).to.equal(live - 1);
      expect(await repo.findLiveRow(s._id, a._id)).to.equal(null);
      expect(ids(await repo.listLiveRows(s._id, { orgId: org }))).to.not.include(a._id);
      expect(await repo.setRowFields(s._id, { id: a._id }, { status: 'stopped' })).to.equal(false);
      const label = (await repo.listMessageLabels(org, [a._id])).get(a._id)!;
      expect(label.removedAt).to.be.instanceOf(Date);
      expect(label.labelVer).to.not.equal(a.labelVer);
      expect(label).to.not.have.property('provenance');
      const archived = (label.labelHistory as Row[])[(label.labelHistory as Row[]).length - 1]!;
      expect(archived.ver).to.equal(a.labelVer);
      expect(archived).to.have.property('retiredAt');
      expect(await repo.retireRows([q._id], { sessionId: s._id, orgId: org })).to.equal(1);
      expect(await repo.retireRows([q._id], { sessionId: s._id, orgId: org })).to.equal(0);
    });

    it('a copy of a chat\'s rows (a fork, a compare branch) is sealed afresh on every store: each copied answer gets a version of its own, its label bound to it', async () => {
      const org = fx.newId(), owner = fx.newId();
      const source = await open(org, owner);
      const [answer] = (await repo.insertRows(source._id, org, [sealed('copied answer')])).rows as [MessageDto];
      const rows = await repo.listRowsToCopy(source._id, {}, 10);
      // What a fork copies of a row: everything but its place, its stamps and a share made in the source chat.
      const notCopied = new Set(['_id', 'sessionId', 'orgId', 'seq', 'createdAt', 'updatedAt', 'consent', 'changeRev']);
      const copyOf = (row: Row): NewMessage =>
        Object.fromEntries(Object.entries(row).filter(([key]) => !notCopied.has(key))) as unknown as NewMessage;
      const target = await open(org, owner);
      const copied = await repo.appendMessages(target._id, org, rows.map(copyOf));
      const copy = copied.find((r) => r.messageType === 'bot_response')!;
      expect(copy.labelVer).to.match(HEX);
      expect(copy.labelVer).to.not.equal(answer.labelVer);
      carriesNoLabel(copy);
      const label = (await repo.listMessageLabels(org, [copy._id])).get(copy._id)!;
      expect((label.provenance as Row).ver).to.equal(copy.labelVer);
      expect(((label.provenance as Row).direct as Row).records).to.deep.equal(['rec-CANARY-S']);
      expect(label).to.not.have.property('consent');
    });

    it('records one person\'s feedback on a message, replacing what they gave before', async () => {
      const org = fx.newId(), owner = fx.newId(), other = fx.newId();
      const s = await open(org, owner);
      const [a] = (await repo.insertRows(s._id, org, [sealed('a')])).rows as [MessageDto];
      await repo.putFeedback(a._id, org, { isHelpful: true, feedbackProvider: owner });
      await repo.putFeedback(a._id, org, { isHelpful: false, feedbackProvider: other });
      const row = await repo.putFeedback(a._id, org, { isHelpful: false, feedbackProvider: owner });
      const given = (row!.feedback ?? []) as unknown as Row[];
      expect(given.map((f) => [String(f.feedbackProvider), f.isHelpful])).to.deep.equal([[other, false], [owner, false]]);
      expect(await repo.putFeedback(fx.newId(), org, { isHelpful: true, feedbackProvider: owner })).to.equal(null);
    });

    it('reads live rows by range: types, places, a type left out, artifact markers, copies with labels, several chats, the history before a place', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner, {}, userMsg('first'));
      const [cit] = await repo.createCitations([{ content: 'c', chunkIndex: 1, citationType: 't', metadata: { orgId: org, mimeType: 'm', recordId: 'rec', recordName: 'n', origin: 'o' } }]);
      const { rows } = await repo.insertRows(s._id, org, [
        sealed('see ::artifact[a1] here', { citations: [{ citationId: cit!._id }] }),
        userMsg('second') as never,
        { messageType: 'tool_call', content: 'tool' } as never,
        sealed('last'),
      ]);
      const [marked, second, tool, last] = rows as [MessageDto, MessageDto, MessageDto, MessageDto];
      const base = marked.seq - 1;
      expect(ids(await repo.listLiveRowsIn(s._id, org, { messageType: 'user_query' }, 1, 0))).to.have.length(2);
      expect(ids(await repo.listLiveRowsIn(s._id, org, { messageType: ['bot_response', 'tool_call'] }, -1, 2))).to.deep.equal([last._id, tool._id]);
      expect(ids(await repo.listLiveRowsIn(s._id, org, { seq: { $gt: base, $lte: second.seq } }, 1, 10))).to.deep.equal([marked._id, second._id]);
      expect((await repo.findLiveRowIn(s._id, tool._id, { notMessageType: 'tool_call' }))).to.equal(null);
      expect((await repo.findLiveRowIn(s._id, tool._id, { seq: { $gte: tool.seq } }))?._id).to.equal(tool._id);
      expect(await repo.countLiveRowsIn(s._id, { notMessageType: 'tool_call' })).to.equal(4);
      expect(await repo.countLiveRowsIn(s._id, { seq: { $lt: second.seq } })).to.equal(2);
      // every condition of a range holds on every read: the types asked for, and a type left out on a page
      expect(await repo.findLiveRowIn(s._id, second._id, { messageType: 'bot_response' })).to.equal(null);
      expect((await repo.findLiveRowIn(s._id, last._id, { messageType: ['bot_response'] }))?._id).to.equal(last._id);
      expect(await repo.countLiveRowsIn(s._id, { messageType: 'user_query' })).to.equal(2);
      expect(await repo.countLiveRowsIn(s._id, { messageType: ['user_query', 'tool_call'], notMessageType: 'tool_call' })).to.equal(2);
      expect(ids(await repo.listLiveRowsIn(s._id, org, { notMessageType: 'user_query' }, -1, 2))).to.deep.equal([last._id, tool._id]);
      expect(await repo.listLiveMarkerContents(s._id, { seq: { $lte: second.seq } })).to.deep.equal(['see ::artifact[a1] here']);
      const copies = await repo.listRowsToCopy(s._id, { seq: { $gte: marked.seq } }, 2);
      expect(ids(copies)).to.deep.equal([marked._id, second._id]);
      expect((copies[0]!.provenance as Row).ver).to.equal(marked.labelVer);
      expect(copies[1]).to.not.have.property('provenance');
      const other = await open(org, owner, {}, userMsg('other chat'));
      expect((await repo.listLiveRowsOfSessions([s._id, other._id], org)).length).to.equal(6);
      expect(ids(await repo.listLiveRowsBefore(s._id, second.seq))).to.deep.equal([ids(await repo.listLiveRows(s._id, { orgId: org, limit: 1 }))[0], marked._id]);
      expect(await repo.listCitationIdsOf(s._id)).to.deep.equal([cit!._id]);
      const populated = await repo.listLiveRows(s._id, { orgId: org, withCitations: true });
      const ref = ((populated[1]!.citations as Row[])[0]!.citationId) as Row;
      expect(ref._id).to.equal(cit!._id);
      expect(ref).to.not.have.property('__v');
      expect(ids(await repo.listLiveRows(s._id, { orgId: org, sort: -1, skip: 1, limit: 2 }))).to.deep.equal([tool._id, second._id]);
      expect(await repo.listLiveRows(s._id, { orgId: org, limit: 0 })).to.deep.equal([]);
    });

    it('reads live rows under an edition\'s row conditions, on a page, a count, one row and a copy, and refuses them with no compiler', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner, {}, userMsg('first'));
      const { rows } = await repo.insertRows(s._id, org, [sealed('kept'), sealed('withheld'), userMsg('later') as never]);
      const [kept, withheld, later] = rows as [MessageDto, MessageDto, MessageDto];
      const edition: ContentIsNot = { contentIsNot: 'withheld' };
      const off = fx.withRowCondition();
      try {
        expect(await repo.countLiveRowsIn(s._id, { orgId: org })).to.equal(4);
        expect(await repo.countLiveRowsIn(s._id, { orgId: org, edition })).to.equal(3);
        const page = ids(await repo.listLiveRows(s._id, { orgId: org, edition }));
        expect(page).to.have.length(3);
        expect(page).to.not.include(withheld._id);
        expect(page.slice(1)).to.deep.equal([kept._id, later._id]);
        expect(ids(await repo.listLiveRows(s._id, { orgId: org, edition, sort: -1, skip: 1, limit: 1 }))).to.deep.equal([kept._id]);
        expect(await repo.findLiveRowIn(s._id, withheld._id, { edition })).to.equal(null);
        expect((await repo.findLiveRowIn(s._id, kept._id, { edition }))?._id).to.equal(kept._id);
        expect(ids(await repo.listRowsToCopy(s._id, { notMessageType: 'user_query', edition }, 10))).to.deep.equal([kept._id]);
      } finally {
        off();
      }
      // A store with no compiler for the condition refuses the read rather than read past it.
      let refused: unknown;
      await repo.countLiveRowsIn(s._id, { orgId: org, edition }).catch((e: unknown) => { refused = e; });
      expect(refused).to.be.instanceOf(Error);
      refused = undefined;
      await repo.listLiveRows(s._id, { orgId: org, edition }).catch((e: unknown) => { refused = e; });
      expect(refused).to.be.instanceOf(Error);
    });
  });

  describe('shares, closures and citations the reader check keeps', () => {
    it('marks the rows that carry a share, now or on an archived version, and reads labels with who asked and wrote', async () => {
      const org = fx.newId(), owner = fx.newId(), writer = fx.newId();
      const s = await open(org, owner);
      const { rows } = await repo.insertRows(s._id, org, [
        { ...userMsg('q'), authorUserId: writer } as never,
        sealed('a', { requestedBy: owner, runId: 'run-1' }),
      ]);
      const [q, a] = rows as [MessageDto, MessageDto];
      expect(await repo.listShareMarks(org, [s._id])).to.deep.equal([]);
      const ref = { orgId: org, sessionId: s._id, messageId: a._id };
      const consent = { by: owner, at: new Date(), ver: a.labelVer as string, scope: 'everyone' as const };
      expect(await repo.setAnswerConsent(ref, { labelVer: a.labelVer, expected: null, consent, covers: 'everyone' })).to.not.equal(null);
      const marks = await repo.listShareMarks(org, [s._id]);
      expect(marks.map((m) => m._id)).to.deep.equal([a._id]);
      expect((marks[0]!.consent as Row).ver).to.equal(a.labelVer);
      expect((marks[0]!.consent as Row).at).to.be.instanceOf(Date);
      await repo.replaceRow(a._id, org, sealed('a2', { requestedBy: owner }));
      const archived = await repo.listShareMarks(org, [s._id]);
      expect(archived.map((m) => m._id)).to.deep.equal([a._id]);
      const entry = (archived[0]!.labelHistory ?? []).find((h) => h.ver === a.labelVer);
      expect((entry?.consent as Row | undefined)?.at).to.be.instanceOf(Date);
      const labels = await repo.listMessageLabels(org, [q._id, a._id]);
      expect(labels.get(q._id)).to.include({ authorUserId: writer });
      expect(labels.get(a._id)).to.include({ requestedBy: owner });
      expect(await repo.listShareMarks(fx.newId(), [s._id])).to.deep.equal([]);
    });

    it('keeps the reader check\'s closures by key, one org\'s each, replacing a stored one, and drops them with their chat', async () => {
      const org = fx.newId(), owner = fx.newId();
      const s = await open(org, owner);
      const key = `${fx.newId()}@${fx.newId()}`;
      const closure = (rev: number) => ({
        _id: key, orgId: org, sessionId: s._id, rowId: key.split('@')[0]!, ver: key.split('@')[1]!, rev,
        self: { askers: { [owner]: { ids: ['r1'] } } }, add: {}, chain: [{ key: 'k', digest: 'd' }], folded: [], size: 2,
        spans: [s._id], pub: { self: false, below: false, rows: [], chats: [] }, shares: {}, digest: `digest-${String(rev)}`,
        at: new Date(1_700_000_000_000),
      });
      await repo.saveAnswerClosures(org, [closure(1)]);
      await repo.saveAnswerClosures(org, [closure(2)]);
      await repo.saveAnswerClosures(fx.newId(), [closure(3)]);
      const kept = (await repo.listAnswerClosures(org, [key])).get(key);
      expect(kept).to.deep.equal(closure(2));
      expect((await repo.listAnswerClosures(fx.newId(), [key])).size).to.equal(0);
      // a batch that names the same key twice keeps the last one, and writes the rest of the batch too
      const otherKey = `${fx.newId()}@${fx.newId()}`;
      await repo.saveAnswerClosures(org, [closure(4), { ...closure(1), _id: otherKey }, closure(5)]);
      expect((await repo.listAnswerClosures(org, [key])).get(key)).to.deep.equal(closure(5));
      expect((await repo.listAnswerClosures(org, [otherKey])).get(otherKey)?.digest).to.equal('digest-1');
      await repo.discardSession(s._id, org);
      expect((await repo.listAnswerClosures(org, [key])).size).to.equal(0);
    });

    it('drafts citations with their ids first and writes them under those ids', async () => {
      const org = fx.newId();
      const drafts = repo.draftCitations([
        { content: 'x', chunkIndex: 0, citationType: 't', metadata: { orgId: org, mimeType: 'm', recordId: 'r', recordName: 'n', origin: 'o' } },
      ]);
      expect(String(drafts[0]?._id)).to.match(HEX);
      expect(drafts[0]).to.not.have.any.keys('createdAt', 'updatedAt');
      const stored = await repo.insertDraftedCitations(drafts);
      expect(stored.map((c) => c._id)).to.deep.equal(drafts.map((c) => c._id));
      expect((await repo.getCitations(drafts.map((c) => c._id), org)).map((c) => c._id)).to.deep.equal([String(drafts[0]?._id)]);
      await repo.markCitationsDeleted([String(drafts[0]?._id)], org, fx.newId());
      expect(await repo.getCitations([String(drafts[0]?._id)], org)).to.have.length(1);
    });
  });
}
