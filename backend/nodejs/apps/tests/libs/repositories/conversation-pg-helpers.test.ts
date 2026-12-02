/**
 * The PostgreSQL conversation helpers no repository test reaches without a database: citation rows, a chat's share
 * rows and an edition's compilers. Judged by the queries they send through a fake unit (the same behaviour against a
 * real PostgreSQL is tests/stores/pg-conversation.itest.ts).
 */
import { expect } from 'chai';
import sinon from 'sinon';
import { schemaExtensions } from '../../../src/edition-schemas';
import type { Tx as PgKernelTx } from '../../../src/libs/db';
import {
  citationDocs,
  citationIdsOf,
  draftCitation,
  insertCitation,
} from '../../../src/libs/repositories/conversation/pg-citations';
import { orderBy } from '../../../src/libs/repositories/conversation/pg-sql';
import {
  editionCompilers,
  registerEditionCompilers,
  type EditionCompilers,
} from '../../../src/libs/repositories/conversation/scope';
import {
  registerShareRowsWriter,
  writeShareRows,
} from '../../../src/libs/repositories/conversation/share-rows';
import type { NewCitation } from '../../../src/libs/repositories/conversation/types';

const org = '650000000000000000000001';
const cid = '650000000000000000000011';
const rid = '650000000000000000000021';

interface Sent {
  sql: string;
  params: unknown[];
}

/** A unit of the org that records what it is sent and answers each query with the next of `answers`. */
function fakeUnit(answers: Array<Array<Record<string, unknown>>> = []): {
  k: PgKernelTx;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const k = {
    orgId: org,
    query: (sql: string, params: unknown[] = []) => {
      sent.push({ sql, params });
      return Promise.resolve({ rows: answers.shift() ?? [] });
    },
  } as unknown as PgKernelTx;
  return { k, sent };
}

const citationRow = (id: string) => ({
  id,
  content: 'text',
  chunk_index: 2,
  citation_type: 'vectordb|document',
  metadata: { recordId: rid },
  created_at: new Date(0),
  updated_at: new Date(0),
  version: 0,
});

const newCitation = (): NewCitation =>
  ({
    content: 'text',
    chunkIndex: 2,
    citationType: 'vectordb|document',
    metadata: { recordId: rid, recordName: 'Doc', orgId: 'from-the-service' },
  }) as unknown as NewCitation;

describe('PostgreSQL conversation helpers', () => {
  describe('citations', () => {
    it('reads no row for no valid id', async () => {
      const { k, sent } = fakeUnit();
      const out = await citationDocs(k, ['not-an-id']);
      expect(out.size).to.equal(0);
      expect(sent).to.have.length(0);
    });

    it("reads the cited rows in the unit's org, by id", async () => {
      const { k, sent } = fakeUnit([[citationRow(cid)]]);
      const out = await citationDocs(k, [cid]);
      expect(sent).to.have.length(1);
      expect(sent[0]?.sql).to.contain('citations_for_messages');
      expect(sent[0]?.params).to.deep.equal([org, [cid]]);
      expect(out.get(cid)?._id).to.equal(cid);
    });

    it('lists the citation ids rows carry, a malformed one as empty', () => {
      expect(
        citationIdsOf([
          { citations: [{ citationId: cid }, { citationId: 7 }] },
          { citations: [] },
        ] as never),
      ).to.deep.equal([cid, '']);
    });

    it('drafts a citation with a fresh id and no timestamps', () => {
      const d = draftCitation(newCitation());
      expect(d._id).to.match(/^[0-9a-f]{24}$/);
      expect(d).to.not.have.property('createdAt');
      expect(d.chunkIndex).to.equal(2);
    });

    it("writes a citation in the unit's org, under the id an answer named it by", async () => {
      const { k, sent } = fakeUnit([[citationRow(cid)]]);
      const c = await insertCitation(k, newCitation(), cid);
      expect(sent[0]?.sql).to.contain('create_citation');
      const params = sent[0]?.params ?? [];
      expect(params[0]).to.equal(org);
      expect(params[1]).to.equal(cid);
      expect(params[5]).to.equal(rid);
      expect(params[6]).to.equal('Doc');
      expect(c._id).to.equal(cid);
    });

    it('writes a citation under a new id when none is named, and no name when there is none', async () => {
      const { k, sent } = fakeUnit([[citationRow(cid)]]);
      const raw = newCitation();
      delete (raw.metadata as { recordName?: unknown }).recordName;
      await insertCitation(k, raw);
      const params = sent[0]?.params ?? [];
      expect(params[1]).to.match(/^[0-9a-f]{24}$/);
      expect(params[1]).to.not.equal(cid);
      expect(params[6]).to.equal(null);
    });

    it('refuses a named id that is not a valid id, rather than store the citation under a new one', async () => {
      const { k, sent } = fakeUnit([[citationRow(cid)]]);
      let error: unknown;
      try {
        await insertCitation(k, newCitation(), 'not-an-id');
      } catch (e) {
        error = e;
      }
      expect(error).to.be.instanceOf(Error);
      expect((error as Error).message).to.equal('Invalid citation id');
      expect(sent).to.have.length(0);
    });

    it('refuses a citation without a record id, rather than store the text "undefined"', async () => {
      const { k, sent } = fakeUnit([[citationRow(cid)]]);
      const raw = newCitation();
      delete (raw.metadata as { recordId?: unknown }).recordId;
      let error: unknown;
      try {
        await insertCitation(k, raw, cid);
      } catch (e) {
        error = e;
      }
      expect((error as Error | undefined)?.message).to.equal(
        'A citation needs a record id',
      );
      expect(sent).to.have.length(0);
    });
  });

  describe('list order', () => {
    it('breaks ties by the first key it uses, not by a key it leaves out', () => {
      expect(orderBy({ title: -1 }, 's.')).to.equal(
        's.title DESC NULLS LAST, s.id DESC',
      );
      expect(orderBy({ ignored: 1, title: -1 }, 's.')).to.equal(
        's.title DESC NULLS LAST, s.id DESC',
      );
      expect(orderBy({ ignored: 1 }, 's.')).to.equal('s.id DESC');
    });

    it('leaves out a key that is only a name every object has', () => {
      expect(orderBy({ constructor: 1, title: 1 }, 's.')).to.equal(
        's.title ASC NULLS FIRST, s.id ASC',
      );
      expect(orderBy({ toString: -1 }, '')).to.equal('id DESC');
    });
  });

  describe('share rows', () => {
    afterEach(() => {
      registerShareRowsWriter(undefined);
      sinon.restore();
    });

    it('goes through a registered writer, and back to the build’s when it is taken away', async () => {
      const seen: unknown[][] = [];
      registerShareRowsWriter((_k, sessionId, rows) => {
        seen.push([sessionId, rows]);
        return Promise.resolve();
      });
      const { k, sent } = fakeUnit();
      await writeShareRows(k, 's1', [{ userId: rid }]);
      expect(seen).to.deep.equal([['s1', [{ userId: rid }]]]);
      expect(sent).to.have.length(0);

      registerShareRowsWriter(undefined);
      await writeShareRows(k, 's1', []);
      expect(sent.length).to.be.greaterThan(0);
    });

    it("writes the default build's rows as members: a person and read unless write is named", async () => {
      // This edition's schema names its own writer; the default is what a build without one writes.
      if ('shareRowsWriter' in schemaExtensions) {
        sinon.stub(schemaExtensions, 'shareRowsWriter').value(undefined);
      }
      const { k, sent } = fakeUnit([[], [], []]);
      await writeShareRows(k, 's1', [
        { _id: cid, userId: rid, accessLevel: 'write' },
        { userId: 'team-1', accessLevel: 'owner' },
        null,
      ]);
      const all = JSON.stringify(sent.map((s) => s.params));
      expect(all).to.contain(rid);
      expect(all).to.contain('team-1');
      expect(all).to.contain('write');
      expect(all).to.contain('read');
      expect(all).to.not.contain('owner');
    });
  });

  describe("an edition's compilers", () => {
    afterEach(() => registerEditionCompilers('postgres', undefined));

    it('a store without them refuses an edition part', () => {
      registerEditionCompilers('postgres', undefined);
      expect(() => editionCompilers('postgres')).to.throw(
        /not available on the postgres document store/,
      );
    });

    it('a store with them gives them back, until they are taken away', () => {
      const c = {} as EditionCompilers<string>;
      registerEditionCompilers('postgres', c);
      expect(editionCompilers('postgres')).to.equal(c);
      registerEditionCompilers('postgres', undefined);
      expect(() => editionCompilers('postgres')).to.throw();
    });
  });
});
