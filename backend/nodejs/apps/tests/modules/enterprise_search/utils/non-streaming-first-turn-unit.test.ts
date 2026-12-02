import 'reflect-metadata'
import { expect } from 'chai'
import sinon from 'sinon'
import { AIServiceCommand } from '../../../../src/libs/commands/ai_service/ai.service.command'
import * as docStoreModule from '../../../../src/libs/repositories/doc-store'
import * as utils from '../../../../src/modules/enterprise_search/utils/utils'
import { completeTurn } from '../../../../src/modules/enterprise_search/utils/non-streaming-chat'

/**
 * A first turn holds no lease. On PostgreSQL its answer, citations and the chat's status are saved in one unit inside the
 * save, so a status write that fails takes the answer with it and only the error row the failure writes remains; the
 * real rollback is covered on PostgreSQL in tests/stores/pg-non-streaming-turn.itest.ts. MongoDB saves with no unit,
 * as before.
 */
describe('the save of a non-streaming first turn', () => {
  const env = process.env.DOC_STORE
  const conversation = { _id: 'f00000000000000000000001', orgId: 'a00000000000000000000001' } as never
  const options = () => ({
    target: { kind: 'assistant' as const },
    conversation,
    aiBackend: 'http://ai',
    request: { path: '/api/v1/chat', payload: {} } as never,
    headers: {},
    modelInfo: {} as never,
  })
  let units: Array<{ tx: object; outcome?: 'commit' | 'rollback' }>

  beforeEach(() => {
    units = []
    sinon.stub(AIServiceCommand.prototype, 'execute').resolves({ statusCode: 200, data: { answer: 'It is 4.2M.', citations: [] } } as never)
    sinon.stub(docStoreModule, 'createUnitOfWork').returns({
      run: async <T>(work: (tx: never) => Promise<T>): Promise<T> => {
        const unit: { tx: object; outcome?: 'commit' | 'rollback' } = { tx: { store: 'postgres' } }
        units.push(unit)
        try {
          const out = await work(unit.tx as never)
          unit.outcome = 'commit'
          return out
        } catch (error) {
          unit.outcome = 'rollback'
          throw error
        }
      },
    } as never)
  })
  afterEach(() => {
    sinon.restore()
    if (env === undefined) delete process.env.DOC_STORE
    else process.env.DOC_STORE = env
  })

  it('on PostgreSQL, asks the save for a unit of its own, and opens none around it', async () => {
    process.env.DOC_STORE = 'postgres'
    const save = sinon.stub(utils, 'saveCompleteConversation').resolves({})
    await completeTurn(options())
    // The unit wraps only the answer's writes, inside the save: the response is built after it commits.
    expect(units).to.have.length(0)
    expect(save.firstCall.args[3]).to.equal(undefined)
    expect(save.firstCall.args[7]).to.equal(true)
  })

  it('on PostgreSQL, a save that fails is recorded as a failure', async () => {
    process.env.DOC_STORE = 'postgres'
    sinon.stub(utils, 'saveCompleteConversation').rejects(new Error('Failed to update conversation'))
    const failed = sinon.stub(utils, 'markConversationFailed').resolves(undefined as never)
    let thrown: unknown
    await completeTurn(options()).catch((error: unknown) => (thrown = error))
    expect(thrown).to.be.instanceOf(Error)
    expect(failed.calledOnce).to.equal(true)
  })

  it('on MongoDB, saves with no unit, as before', async () => {
    delete process.env.DOC_STORE
    const save = sinon.stub(utils, 'saveCompleteConversation').resolves({})
    await completeTurn(options())
    expect(units).to.have.length(0)
    expect(save.firstCall.args[3]).to.equal(undefined)
    expect(save.firstCall.args[7]).to.equal(false)
  })
})
