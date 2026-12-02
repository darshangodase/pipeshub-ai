/**
 * The fields a build's own schema adds to a chat, a message or a project, on PostgreSQL (`ext`), against a real server:
 * what a new row starts with, what a read returns (a hidden field only when named, or from an insert or an archive
 * search, as the document store returns it there), and every operator a patch, a field write or an increment applies, as
 * the document store applies them to the document. And the share rows: a build that keeps its own names a writer, and a
 * patch of `sharedWith` reaches it.
 *
 *   PG_TEST_BINS=… PG_TEST_PGBOUNCER=… PG_TEST_MIGRATE_PYTHON=… npm run test:pg-stores
 */
import 'reflect-metadata';
import { expect } from 'chai';
import { PgConversationRepository } from '../../src/libs/repositories/conversation/pg';
import { PgProjectRepository } from '../../src/libs/repositories/project/pg';
import { registerExtensionFields } from '../../src/libs/repositories/extension-fields';
import { registerShareRowsWriter } from '../../src/libs/repositories/conversation/share-rows';
import type { IMessage } from '../../src/modules/enterprise_search/types/conversation.interfaces';
import { OrgLedger, PG_BINS, PgStack, haveStack, newId, scoped, startPgStack } from './pg-store-harness';

const suite = haveStack ? describe : describe.skip;

for (const bin of PG_BINS.length ? PG_BINS : ['none']) {
  suite(`a build's extension fields on PostgreSQL (${bin})`, function () {
    this.timeout(120_000);
    let stack: PgStack;
    const ledger = new OrgLedger();
    const repo = scoped(new PgConversationRepository(), ledger, { insertRows: 1, listMessageLabels: 0, transferOwners: 0 });
    const projects = scoped(new PgProjectRepository(), ledger, { create: 0 });
    before(async () => {
      stack = await startPgStack(bin);
      registerExtensionFields({
        session: {
          tag: { initial: () => 'new' },
          count: { initial: () => 0 },
          list: { initial: () => [] },
          when: {},
          secret: { hidden: true },
          nested: {},
        },
        message: { note: {}, at: {}, card: { hidden: true }, answersCard: {}, agentUsersOnly: {} },
        project: { level: { initial: () => 'low' }, version: { initial: () => 0 } },
      });
    });
    after(async () => {
      registerExtensionFields(undefined);
      registerShareRowsWriter(undefined);
      await stack?.stop();
    });

    const newSession = (org: string, fields: Record<string, unknown> = {}) => {
      const owner = newId();
      return repo.createSession({
        orgId: org,
        userId: owner,
        initiator: owner,
        title: 'Plan',
        lastActivityAt: Date.now(),
        status: 'Complete',
        sessionType: 'chat',
        edition: fields,
      });
    };

    it('a new chat holds the initial values and what it was given; a read leaves the hidden field out unless it names it', async () => {
      const org = newId();
      const when = new Date('2026-05-01T10:00:00.000Z');
      const made = (await newSession(org, { when, secret: 's1' })) as unknown as Record<string, unknown>;
      expect(made).to.include({ tag: 'new', count: 0, secret: 's1' });
      expect(made.list).to.deep.equal([]);
      expect(made.when).to.be.instanceOf(Date);
      expect((made.when as Date).toISOString()).to.equal(when.toISOString());
      const read = (await repo.findById(String(made._id))) as unknown as Record<string, unknown>;
      expect(read).to.include({ tag: 'new', count: 0 });
      expect(read).to.not.have.property('secret');
      expect((read.when as Date).getTime()).to.equal(when.getTime());
      const named = (await repo.findSession(
        { id: String(made._id), orgId: org },
        { fields: { alsoHidden: ['secret'] } },
      )) as unknown as Record<string, unknown>;
      expect(named.secret).to.equal('s1');
    });

    it('a patch sets, removes, increments, adds to a list once and takes from it, also at a dotted path', async () => {
      const org = newId();
      const made = await newSession(org, { when: new Date(), list: ['a'] });
      const ref = { id: made._id, orgId: org };
      await repo.updateSession(ref, {
        set: { tag: 'kept', 'nested.depth.n': 2 },
        unset: ['when'],
        inc: { count: 3 },
        addToSet: { list: 'b' },
      });
      await repo.updateSession(ref, { addToSet: { list: 'b' }, inc: { count: -1 } });
      let row = (await repo.findById(ref.id)) as unknown as Record<string, unknown>;
      expect(row).to.include({ tag: 'kept', count: 2 });
      expect(row.list).to.deep.equal(['a', 'b']);
      expect(row.nested).to.deep.equal({ depth: { n: 2 } });
      expect(row).to.not.have.property('when');
      await repo.updateSession(ref, { pull: { list: 'a' }, unset: ['nested.depth'] });
      row = (await repo.findById(ref.id)) as unknown as Record<string, unknown>;
      expect(row.list).to.deep.equal(['b']);
      expect(row.nested).to.deep.equal({});
    });

    it('a list add compares whole elements: a list that holds [1, 2] still takes [1], and an equal element is not added twice', async () => {
      const org = newId();
      const made = await newSession(org, { list: [[1, 2], { a: 1, b: 2 }] });
      const ref = { id: made._id, orgId: org };
      await repo.updateSession(ref, { addToSet: { list: [1] } });
      await repo.updateSession(ref, { addToSet: { list: { a: 1 } } });
      await repo.updateSession(ref, { addToSet: { list: [1, 2] } });
      await repo.updateSession(ref, { addToSet: { list: [1] } });
      const row = (await repo.findById(ref.id)) as unknown as Record<string, unknown>;
      expect(row.list).to.deep.equal([[1, 2], { a: 1, b: 2 }, [1], { a: 1 }]);
    });

    it('a patch of many list adds applies each of them, and a take from a list that is not there leaves it out', async () => {
      const org = newId();
      const made = await newSession(org, { nested: { l0: ['x'] } });
      const ref = { id: made._id, orgId: org };
      const adds: Record<string, unknown> = {};
      for (let i = 0; i < 14; i += 1) adds[`nested.l${i}`] = 'x';
      await repo.updateSession(ref, { addToSet: adds, inc: { count: 1, 'nested.n': 2 } });
      let row = (await repo.findById(ref.id)) as unknown as Record<string, unknown>;
      const nested = row.nested as Record<string, unknown>;
      for (let i = 0; i < 14; i += 1) expect(nested[`l${i}`]).to.deep.equal(['x']);
      expect(nested.n).to.equal(2);
      expect(row.count).to.equal(1);
      await repo.updateSession(ref, { pull: { 'nested.none': 'x', when: 'x', 'nested.l1': 'x' } });
      row = (await repo.findById(ref.id)) as unknown as Record<string, unknown>;
      expect(row.nested).to.not.have.property('none');
      expect(row).to.not.have.property('when');
      expect((row.nested as Record<string, unknown>).l1).to.deep.equal([]);
    });

    it('a field this store does not keep is still refused', async () => {
      const org = newId();
      const made = await newSession(org);
      let error: unknown;
      try {
        await repo.updateSession({ id: made._id, orgId: org }, { set: { notAField: 1 } });
      } catch (e) {
        error = e;
      }
      expect(String(error)).to.include('notAField');
    });

    it('a message keeps its extension fields, and a field write sets and removes them', async () => {
      const org = newId();
      const made = await newSession(org);
      const at = new Date('2026-06-01T08:00:00.000Z');
      const { rows } = await repo.insertRows(made._id, org, [
        { messageType: 'user_query', content: 'q', note: 'n1', at, card: 'c1' } as unknown as IMessage,
      ]);
      // An insert hands back the row it built, the hidden field too, as the document store's insert does.
      const stored = rows[0] as unknown as Record<string, unknown>;
      expect(stored).to.include({ note: 'n1', card: 'c1' });
      expect((stored.at as Date).toISOString()).to.equal(at.toISOString());
      expect(await repo.setRowFields(made._id, { id: String(stored._id) }, { note: 'n2' }, undefined, ['at'])).to.equal(true);
      const after = (await repo.findLiveRowIn(made._id, String(stored._id), {})) as Record<string, unknown>;
      expect(after).to.include({ note: 'n2' });
      expect(after).to.not.have.property('at');
      expect(after).to.not.have.property('card');
    });

    it("the reader check reads with a row's labels the fields it needs that a build keeps: the card a question answers, the agents it is kept to", async () => {
      const org = newId();
      const made = await newSession(org);
      const card = newId();
      const { rows } = await repo.insertRows(made._id, org, [
        { messageType: 'user_query', content: 'kept', answersCard: card, agentUsersOnly: ['sales-bot'] } as unknown as IMessage,
        { messageType: 'user_query', content: 'plain' } as unknown as IMessage,
      ]);
      const [kept, plain] = rows.map((r) => String((r as unknown as Record<string, unknown>)._id)) as [string, string];
      const labels = await repo.listMessageLabels(org, [kept, plain]);
      expect(labels.get(kept)).to.include({ answersCard: card });
      expect(labels.get(kept)!.agentUsersOnly).to.deep.equal(['sales-bot']);
      expect(labels.get(plain)).to.not.have.property('answersCard');
      expect(labels.get(plain)).to.not.have.property('agentUsersOnly');
    });

    it('an archive search returns the hidden fields too, as the document store aggregate does', async () => {
      const org = newId();
      const made = await newSession(org, { secret: 's2' });
      const owner = made.userId;
      await repo.updateSession({ id: made._id, orgId: org }, { set: { isArchived: true, archivedBy: owner } });
      const found = await repo.searchArchived({
        orgId: org,
        userId: owner,
        escapedSearch: 'Plan',
        contentMatchIds: [],
        deletedAgentKeys: null,
        skip: 0,
        limit: 10,
      });
      expect(found.rows.map((r) => (r as unknown as Record<string, unknown>).secret)).to.deep.equal(['s2']);
      expect(await repo.findById(made._id)).to.not.have.property('secret');
    });

    it('a project holds the initial values, an update sets and removes a field, an increment counts it', async () => {
      const org = newId();
      const made = (await projects.create(org, newId(), { name: 'Plan', tools: [] })) as unknown as Record<string, unknown>;
      expect(made).to.include({ level: 'low', version: 0 });
      const id = String(made._id);
      await projects.incrementFields([id], { version: 2 });
      await projects.incrementFields([id], { version: 1 });
      let row = (await projects.update(id, { level: 'high' } as never)) as unknown as Record<string, unknown>;
      expect(row).to.include({ name: 'Plan', level: 'high', version: 3 });
      row = (await projects.update(id, { level: undefined } as never)) as unknown as Record<string, unknown>;
      expect(row).to.not.have.property('level');
      expect((await projects.getLive(id)) as unknown as Record<string, unknown>).to.include({ version: 3 });
      let error: unknown;
      try {
        await projects.incrementFields([id], { notAField: 1 });
      } catch (e) {
        error = e;
      }
      expect(String(error)).to.include('notAField');
    });

    it('a patch of sharedWith goes to the writer a build names', async () => {
      const org = newId();
      const made = await newSession(org);
      const seen: unknown[][] = [];
      registerShareRowsWriter(async (_k, _session, rows) => {
        seen.push([...rows]);
      });
      try {
        const reader = newId();
        await repo.updateSession({ id: made._id, orgId: org }, { set: { sharedWith: [{ userId: reader, accessLevel: 'read' }] } });
        expect(seen).to.deep.equal([[{ userId: reader, accessLevel: 'read' }]]);
      } finally {
        registerShareRowsWriter(undefined);
      }
    });

    it('a handover takes the new owner out of the share rows through the writer a build names', async () => {
      const org = newId();
      const made = await newSession(org);
      const [reader, admin] = [newId(), newId()];
      await repo.setSharing({ kind: 'chat' }, made._id, {
        isShared: true,
        sharedWith: [{ userId: reader, accessLevel: 'read' }, { userId: admin, accessLevel: 'write' }],
      });
      const seen: unknown[][] = [];
      registerShareRowsWriter(async (_k, session, rows) => {
        seen.push([session, ...rows.map((r) => (r as { userId: string }).userId)]);
      });
      try {
        expect(await repo.transferOwners(org, [made._id], made.userId, admin)).to.equal(1);
        expect(seen).to.deep.equal([[made._id, reader]]);
      } finally {
        registerShareRowsWriter(undefined);
      }
    });
  });
}
