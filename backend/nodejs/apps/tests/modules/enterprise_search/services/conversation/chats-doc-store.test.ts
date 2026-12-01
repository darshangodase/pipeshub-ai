import 'reflect-metadata'
import { expect } from 'chai'
import { defaultConversationEdition } from '../../../../../src/modules/enterprise_search/services/conversation/conversation-edition'

// Chats read and write through the repositories DOC_STORE selects, so the default edition starts on every document
// store and binds nothing of its own.
describe('the default conversation edition and the document store', () => {
  const saved = { store: process.env.DOC_STORE, mongoRepos: process.env.DOC_STORE_MONGO_REPOS }
  const bind = () => defaultConversationEdition.bind({} as never, {} as never, {} as never)

  afterEach(() => {
    for (const [name, value] of [['DOC_STORE', saved.store], ['DOC_STORE_MONGO_REPOS', saved.mongoRepos]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  for (const store of [undefined, 'mongo', '', 'postgres', 'shadow', ' Postgres ']) {
    it(`starts with DOC_STORE=${JSON.stringify(store)}, and binds nothing`, () => {
      if (store === undefined) delete process.env.DOC_STORE
      else process.env.DOC_STORE = store
      expect(bind()).to.equal(undefined)
    })
  }

  it('starts on PostgreSQL with repositories kept on MongoDB too', () => {
    process.env.DOC_STORE = 'postgres'
    process.env.DOC_STORE_MONGO_REPOS = '*'
    expect(bind()).to.equal(undefined)
  })
})
