/**
 * The MongoDB row writer's range reads, its retirement of a row another write changed in between, and the citation
 * touch of a deleted chat, against a real MongoDB (strict queries on, as the app runs).
 *
 *   MONGO_IT_URI=mongodb://localhost:27017/?replicaSet=rs0 REPLICA_SET_AVAILABLE=true
 *   MONGO_IT_URI=mongodb://localhost:27017                 REPLICA_SET_AVAILABLE=false
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { expect } from 'chai';
import mongoose from 'mongoose';
import sinon from 'sinon';
import { ChatSession } from '../../src/modules/enterprise_search/schema/chat.session.schema';
import { ChatSessionMessage } from '../../src/modules/enterprise_search/schema/chat.session.message.schema';
import Citation from '../../src/modules/enterprise_search/schema/citation.schema';
import { MongoService } from '../../src/libs/services/mongo.service';
import { MongoConversationRepository } from '../../src/libs/repositories/conversation/mongo';
import { registerEditionCompilers } from '../../src/libs/repositories/conversation/scope';
import { rowConditionOnly } from './contract/conversation-scoped.contract';

type Row = Record<string, unknown>;

const newId = (): string => new mongoose.Types.ObjectId().toHexString();

describe('the MongoDB row writer against a real MongoDB', function () {
  this.timeout(60000);
  const uri = process.env.MONGO_IT_URI;
  const dbName = `pipeshub_it_rows_${randomUUID().slice(0, 8)}`;
  let mongo: MongoService;
  const repo = new MongoConversationRepository();

  before(async function () {
    if (!uri) this.skip();
    mongo = new MongoService({ uri: uri as string, db: dbName });
    await mongo.initialize(); // also sets strictQuery, as the app does
    for (const model of Object.values(mongoose.models)) await model.createCollection().catch(() => undefined);
    for (const model of Object.values(mongoose.models)) await model.syncIndexes();
  });

  after(async () => {
    if (mongo?.isConnected()) {
      await mongo.getConnection().dropDatabase();
      await mongo.destroy();
    }
  });

  /** A chat holding a question, an answer, a tool call and a second question, in that order. */
  const chatWithTurn = async (): Promise<{ org: string; sessionId: string; rows: Row[] }> => {
    const org = newId();
    const user = newId();
    const s = await repo.openSession(
      { orgId: org, userId: user, initiator: user, lastActivityAt: 1, status: 'Complete', sessionType: 'chat' },
      { messageType: 'user_query', content: 'q1' },
    );
    await repo.appendMessages(s._id, org, [
      { messageType: 'bot_response', content: 'a1' },
      { messageType: 'tool_call', content: 'n1' },
      { messageType: 'user_query', content: 'q2' },
    ] as never);
    const rows = await repo.listLiveRowsIn(s._id, org, {}, 1, 10);
    return { org, sessionId: s._id, rows };
  };

  const contents = (rows: Row[]): unknown[] => rows.map((r) => r.content);

  it('a range read keeps only the types it asks for, in every read that takes a range', async () => {
    const { org, sessionId, rows } = await chatWithTurn();
    expect(contents(rows)).to.deep.equal(['q1', 'a1', 'n1', 'q2']);
    const answer = rows[1] as Row;

    expect(contents(await repo.listLiveRowsIn(sessionId, org, { notMessageType: 'tool_call' }, 1, 10))).to.deep.equal([
      'q1',
      'a1',
      'q2',
    ]);
    expect(
      contents(
        await repo.listLiveRowsIn(sessionId, org, { messageType: ['user_query', 'tool_call'], notMessageType: 'tool_call' }, 1, 10),
      ),
    ).to.deep.equal(['q1', 'q2']);
    // A page limit counts only the rows the range keeps.
    expect(contents(await repo.listLiveRowsIn(sessionId, org, { notMessageType: 'user_query' }, -1, 1))).to.deep.equal(['n1']);

    expect(await repo.countLiveRowsIn(sessionId, { orgId: org, messageType: 'user_query' })).to.equal(2);
    expect(await repo.countLiveRowsIn(sessionId, { orgId: org, messageType: ['bot_response', 'tool_call'] })).to.equal(2);
    expect(await repo.countLiveRowsIn(sessionId, { orgId: org, messageType: 'tool_call', notMessageType: 'tool_call' })).to.equal(0);
    expect(await repo.findLiveRowIn(sessionId, String(answer._id), { messageType: 'user_query' })).to.equal(null);
    expect(await repo.findLiveRowIn(sessionId, String(answer._id), { messageType: 'bot_response' })).to.not.equal(null);
    expect(contents(await repo.listRowsToCopy(sessionId, { messageType: 'bot_response' }, 10))).to.deep.equal(['a1']);
  });

  it("a turn's history read applies the edition's conditions", async () => {
    const { org, sessionId } = await chatWithTurn();
    registerEditionCompilers('mongo', rowConditionOnly((e) => ({ content: { $ne: e.contentIsNot } })));
    try {
      expect(
        contents(await repo.listLiveRowsIn(sessionId, org, { edition: { contentIsNot: 'a1' } }, 1, 10)),
      ).to.deep.equal(['q1', 'n1', 'q2']);
    } finally {
      registerEditionCompilers('mongo', undefined);
    }
  });

  it('a row read without a label that another write labels before the removal still has that label archived', async () => {
    const { org, sessionId, rows } = await chatWithTurn();
    const target = rows[0] as Row;
    const stored = (await ChatSessionMessage.findOne({ _id: target._id as string })
      .select('+provenance +labelHistory')
      .lean()) as Row | null;
    expect(stored).to.not.have.property('labelVer');
    expect(stored).to.not.have.property('provenance');

    // Another write gives the row a label after the removal read it, before the removal writes.
    const provenance = { v: 5, ver: 'ver-late', direct: { records: ['rec-late'] } };
    const reserve = ChatSession.findOneAndUpdate.bind(ChatSession);
    let raced = false;
    const stub = sinon.stub(ChatSession, 'findOneAndUpdate').callsFake(((...args: unknown[]) => {
      if (!raced) {
        raced = true;
        return {
          then: (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
            ChatSessionMessage.collection
              .updateOne({ _id: new mongoose.Types.ObjectId(String(target._id)) }, { $set: { labelVer: 'ver-late', provenance } })
              .then(() => (reserve as (...a: unknown[]) => unknown)(...args))
              .then(ok, fail),
        };
      }
      return (reserve as (...a: unknown[]) => unknown)(...args);
    }) as never);
    try {
      expect(await repo.retireRows([String(target._id)], { sessionId, orgId: org })).to.equal(1);
    } finally {
      stub.restore();
    }
    expect(raced).to.equal(true);

    const after = (await ChatSessionMessage.findOne({ _id: target._id as string })
      .select('+provenance +labelHistory')
      .lean()) as unknown as Row;
    expect(after.content).to.equal('');
    expect(after).to.not.have.property('provenance');
    expect(after.labelVer).to.not.equal('ver-late');
    const [entry] = after.labelHistory as Row[];
    expect(entry).to.deep.include({ ver: 'ver-late', provenance });
    expect(entry?.retiredAt).to.be.instanceOf(Date);
  });

  it("a deleted chat's citation touch reaches only the citations of its org", async () => {
    const mine = newId();
    const theirs = newId();
    const citation = (org: string) => ({
      content: 'x',
      chunkIndex: 0,
      citationType: 't',
      metadata: { orgId: org, mimeType: 'm', recordId: 'r', recordName: 'n', origin: 'o' },
    });
    const [own] = await repo.createCitations([citation(mine)]);
    const [other] = await repo.createCitations([citation(theirs)]);
    const updatedAt = async (id: unknown): Promise<number> =>
      ((await Citation.findById(String(id)).lean()) as unknown as { updatedAt: Date }).updatedAt.getTime();
    const ownBefore = await updatedAt(own?._id);
    const otherBefore = await updatedAt(other?._id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    await repo.markCitationsDeleted([String(own?._id), String(other?._id)], mine, newId());

    expect(await updatedAt(own?._id)).to.be.greaterThan(ownBefore);
    expect(await updatedAt(other?._id)).to.equal(otherBefore);
    // The schema keeps no deleted flag, so a citation stays readable, as it did before.
    const raw = (await Citation.collection.findOne({ _id: new mongoose.Types.ObjectId(String(own?._id)) })) as Row;
    expect(raw).to.not.have.any.keys('isDeleted', 'deletedBy', 'orgId');
  });

  it('an updated chat asked for as JSON serialises its metadata as a response sends it, and as is otherwise', async () => {
    const { org, sessionId } = await chatWithTurn();
    await ChatSession.updateOne({ _id: sessionId }, { $set: { 'metadata.forkedFromConversationId': 'c-1' } });
    const ref = { id: sessionId, orgId: org };
    const plain = await repo.updateSession(ref, { set: { title: 't' } });
    expect(plain?.metadata).to.be.instanceOf(Map);
    const json = await repo.updateSession(ref, { set: { isDeleted: true } }, { json: true });
    // what the delete route answers: a Map would go out as {}
    expect(JSON.parse(JSON.stringify(json)).metadata).to.deep.equal({ forkedFromConversationId: 'c-1' });
  });
});
