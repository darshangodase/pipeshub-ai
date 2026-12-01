import { expect } from 'chai'
import { MongoUnitOfWork, mapMongoError, sessionOf } from '../../../src/libs/repositories/mongo'
import { UniqueConstraintError, VersionConflictError } from '../../../src/libs/repositories/errors'

describe('Mongo repository seam', () => {
  describe('mapMongoError', () => {
    it('maps 11000 to UniqueConstraintError with the key names only', () => {
      const e = mapMongoError({ code: 11000, keyPattern: { orgId: 1, name: 1 }, keyValue: { name: 'secret@x.com' } }) as UniqueConstraintError
      expect(e).to.be.instanceOf(UniqueConstraintError)
      expect(e.statusCode).to.equal(409)
      expect(e.metadata).to.deep.equal({ key: 'orgId,name' })
    })
    it('names the index a bulk write hit from its first write error, or from its message, never the values', () => {
      const viaErr = mapMongoError({ code: 11000, writeErrors: [{ err: { keyPattern: { sessionId: 1, clientMessageId: 1 } } }] }) as UniqueConstraintError
      expect(viaErr.metadata).to.deep.equal({ key: 'sessionId,clientMessageId' })
      const viaWriteError = mapMongoError({ code: 11000, writeErrors: [{ keyPattern: { creationKey: 1 } }] }) as UniqueConstraintError
      expect(viaWriteError.metadata).to.deep.equal({ key: 'creationKey' })
      const message = 'E11000 duplicate key error collection: app.messages index: sessionId_1_clientMessageId_1 dup key: { clientMessageId: "secret@x.com" }'
      const viaMessage = mapMongoError({ code: 11000, message }) as UniqueConstraintError
      expect(viaMessage.metadata).to.deep.equal({ key: 'sessionId_1_clientMessageId_1' })
      expect(mapMongoError({ code: 11000, message: 'E11000 duplicate key' }) as UniqueConstraintError).to.have.nested.property('metadata.key', '')
    })
    it('maps a mongoose VersionError', () => {
      expect(mapMongoError({ name: 'VersionError' })).to.be.instanceOf(VersionConflictError)
    })
    it('passes anything else through unchanged', () => {
      const e = new Error('x')
      expect(mapMongoError(e)).to.equal(e)
      expect(mapMongoError(null)).to.equal(null)
    })
  })

  describe('MongoUnitOfWork without a replica set', () => {
    it('runs the callback directly, with no session', async () => {
      const out = await new MongoUnitOfWork(false).run(async (tx) => (sessionOf(tx) === undefined ? 'no-session' : 'session'))
      expect(out).to.equal('no-session')
    })
    it('maps a duplicate key thrown by the callback', async () => {
      let caught: unknown
      try {
        await new MongoUnitOfWork(false).run(async () => {
          throw Object.assign(new Error('E11000 duplicate key'), { code: 11000, keyPattern: { email: 1 } })
        })
      } catch (e) {
        caught = e
      }
      expect(caught).to.be.instanceOf(UniqueConstraintError)
    })
  })
})
