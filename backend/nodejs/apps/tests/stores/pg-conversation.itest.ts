/**
 * The conversation and saved-search repositories on PostgreSQL (Alembic head, row-level security,
 * through PgBouncer): the same contract suites the Mongo stores meet.
 *
 *   PG_TEST_BINS=… PG_TEST_PGBOUNCER=… PG_TEST_MIGRATE_PYTHON=… npm run test:pg-stores
 */
import 'reflect-metadata';
import { expect } from 'chai';
import { PgConversationRepository } from '../../src/libs/repositories/conversation/pg';
import { PgSemanticSearchRepository } from '../../src/libs/repositories/semantic-search/pg';
import { describeConversationContract } from './contract/conversation.contract';
import { describeScopedConversationContract, rowConditionOnly } from './contract/conversation-scoped.contract';
import { registerEditionCompilers } from '../../src/libs/repositories/conversation/scope';
import type { PgFragment } from '../../src/libs/repositories/conversation/scoped/pg';
import { describeSemanticSearchContract } from './contract/semantic-search.contract';
import { OrgLedger, PG_BINS, PgStack, haveStack, newId, scoped, scopedUow, startPgStack } from './pg-store-harness';

const suite = haveStack ? describe : describe.skip;

for (const bin of PG_BINS.length ? PG_BINS : ['none']) {
  suite(`PostgreSQL conversation stores (${bin}) behind PgBouncer`, function () {
    this.timeout(120_000);
    let stack: PgStack;
    const ledger = new OrgLedger();

    before(async () => {
      stack = await startPgStack(bin, undefined, { jobs: true }); // the jobs login reads the harness sweeps across orgs
    });
    after(async () => {
      await stack?.stop();
    });

    const conversations = scoped(new PgConversationRepository(), ledger, {
      findIdsByContent: 0, listArtifactMarkerContents: 1, updateUserQueryContent: 1, listVisibleSummaries: 0, appendMessages: 1, replaceMessage: 1, deleteMessages: 1,
      appendFeedback: 1, findMessage: 1, findOpeningMessage: 1, replaceTitle: 1, countMessages: 1, getCitations: 1, listMessageLabels: 0, listMessagesOfRuns: 0,
      listAnswerClosures: 0, saveAnswerClosures: 0, listShareMarks: 0, insertRows: 1, replaceRow: 1, rewriteQuestion: 3, putFeedback: 1, listLiveRowsIn: 1,
      listLiveRowsOfSessions: 1, countLiveRows: 1, markCitationsDeleted: 1, findAccessFields: 1, discardSession: 1,
      findLatestQuestionBefore: 1, findAnswers: 1, deleteCitations: 1,
      findHarnessSession: 1, setHarnessFields: 1, listIdleSessions: 0, expireIdleSession: 0, sessionDeletionStates: 0,
      listUserSessionsAfter: 0, markAttachmentsRemoved: 0, findAttachmentCarriers: 0,
      listOwnedForHandover: 0, transferOwners: 0, markDeletedForErasure: 0, listSessionIdsAfter: 0, deleteOrgCitations: 0,
      softDeleteByAgent: 0, softDeleteByProject: 0, softDeleteByOwner: 0, citationIdsInUse: 0, markAccessRevoked: 0, markEphemeral: 0,
      listSessionAttachmentRefs: 0, listCarriedAttachments: 0,
    });

    describe('ConversationRepository contract', () => {
      describeConversationContract({
        repo: conversations,
        uow: scopedUow(),
        transactional: true,
        stripsNul: true,
        newId,
      });
    });

    describe('ConversationRepository contract: the chat handlers\' use cases', () => {
      describeScopedConversationContract({
        repo: conversations,
        newId,
        withRowCondition: () => {
          registerEditionCompilers<PgFragment>(
            'postgres',
            rowConditionOnly((e): PgFragment => (p) => `m.content IS DISTINCT FROM ${p.add(e.contentIsNot)}`),
          );
          return () => registerEditionCompilers('postgres', undefined);
        },
      });
    });

    describe('a discarded chat', () => {
      it('is locked before its messages: a write that holds the chat first is never kept waiting by its messages', async () => {
        const org = newId(), user = newId();
        const s = await conversations.openSession(
          { orgId: org, userId: user, initiator: user, title: 'chat', lastActivityAt: Date.now(), status: 'Complete', sessionType: 'chat' },
          { messageType: 'user_query', content: 'q' },
        );
        await stack.admin(async (c) => {
          await c.query('BEGIN');
          let discard: Promise<unknown> | undefined;
          try {
            // what a write that takes the chat's stamp holds before it writes a message
            await c.query('SELECT id FROM conversation.chat_sessions WHERE org_id = $1 AND id = $2 FOR UPDATE', [org, s._id]);
            discard = conversations.discardSession(s._id, org);
            await new Promise((resolve) => setTimeout(resolve, 500));
            // the discard waits on the chat, so it holds none of its messages yet
            const { rowCount } = await c.query(
              'SELECT id FROM conversation.chat_messages WHERE org_id = $1 AND session_id = $2 FOR UPDATE NOWAIT',
              [org, s._id],
            );
            expect(rowCount).to.equal(1);
            await c.query('COMMIT');
          } catch (e) {
            await c.query('ROLLBACK');
            await discard?.catch(() => undefined);
            throw e;
          }
          expect(await discard).to.deep.equal({ sessions: 1, messages: 1 });
        });
      });

      it('takes the closures of its answers with it, also those saved without a chat id', async () => {
        const org = newId(), user = newId();
        const open = () =>
          conversations.openSession(
            { orgId: org, userId: user, initiator: user, title: 'chat', lastActivityAt: Date.now(), status: 'Complete', sessionType: 'chat' },
            { messageType: 'user_query', content: 'q' },
          );
        const gone = await open();
        const kept = await open();
        const firstRowOf = (sessionId: string) =>
          stack.admin(async (c) =>
            String((await c.query('SELECT id FROM conversation.chat_messages WHERE org_id = $1 AND session_id = $2', [org, sessionId])).rows[0].id),
          );
        const goneRow = await firstRowOf(gone._id);
        const keptRow = await firstRowOf(kept._id);
        const closure = (rowId: string, ver: string, sessionId?: string) => ({
          _id: `${rowId}@${ver}`, orgId: org, ...(sessionId ? { sessionId } : {}), rowId, ver, rev: 1, size: 0, digest: 'd', at: new Date(),
        });
        await conversations.saveAnswerClosures(org, [
          closure(goneRow, 'v1', gone._id),
          closure(goneRow, 'v2'), // saved without its chat id: found by its answer's row
          closure(keptRow, 'v1'), // another chat's: stays
        ] as never);
        await conversations.discardSession(gone._id, org);
        const left = await stack.admin(async (c) =>
          (await c.query('SELECT id FROM conversation.answer_closures WHERE org_id = $1 ORDER BY id', [org])).rows.map((r) => String(r.id)),
        );
        expect(left).to.deep.equal([`${keptRow}@v1`]);
      });
    });

    describe("an edition's conditions", () => {
      it('are grouped where they join the base conditions, so an OR of their own cannot reach past them', async () => {
        const org = newId(), user = newId();
        const first = { messageType: 'user_query' as const, content: 'q' };
        const session = { orgId: org, userId: user, initiator: user, title: 'chat', lastActivityAt: Date.now(), status: 'Complete', sessionType: 'chat' as const };
        const gone = await conversations.openSession(session, first);
        const other = await conversations.openSession(session, first);
        await conversations.insertRows(other._id, org, [{ messageType: 'user_query', content: 'more' } as never]);
        await conversations.updateSession({ id: gone._id, orgId: org }, { set: { isDeleted: true, deletedBy: user } });
        const refused = (): never => {
          throw new Error('not compiled here');
        };
        const either: PgFragment = () => 'FALSE OR TRUE';
        registerEditionCompilers<PgFragment>('postgres', {
          readScope: refused, kind: refused, archivedState: refused, condition: () => either, rowCondition: () => either,
        });
        try {
          expect(await conversations.findSession({ id: gone._id, orgId: org, condition: { edition: {} } })).to.equal(null);
          expect(await conversations.countLiveRowsIn(gone._id, { orgId: org, edition: {} })).to.equal(1);
        } finally {
          registerEditionCompilers('postgres', undefined);
        }
      });
    });

    describe('SemanticSearchRepository contract', () => {
      describeSemanticSearchContract({
        repo: scoped(new PgSemanticSearchRepository(), ledger, {
          findVisible: 0, listVisible: 0, unarchive: 0, delete: 0, deleteVisible: 0, findCitations: 0,
        }),
        uow: scopedUow(),
        newId,
        countHits: (ids) =>
          stack.admin(async (c) => Number((await c.query('SELECT count(*)::int AS n FROM conversation.citations WHERE id = ANY($1::text[])', [ids])).rows[0].n)),
        setCreatedAt: (id, at) =>
          stack.admin(async (c) => { await c.query('UPDATE conversation.semantic_searches SET created_at = $2 WHERE id = $1', [id, at]) }),
      });
    });
  });
}
