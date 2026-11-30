import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {listen, json, body, ledger} from '../../../../runtime/http.mjs'
import {kb05Context} from '../queries/execution-contexts.mjs'
import {execute as disposeDataset} from '../handlers/dispose_dataset.mjs'
import {grantDifySameWorkspaceAccess, revokeDifyDatasetAccess, copyDifyDatasetCrossWorkspace, createDifyExternalBinding} from '../adapters/dify-datasets.mjs'

async function setup(t) {
  let dataset = {id: 'ds-real', name: 'Keep name', description: 'Keep description', provider: 'vendor', permission: 'partial_members',
    partial_member_list: ['member-existing'], retrieval_model_dict: {search_method: 'hybrid_search', top_k: 7, reranking_enable: true}}
  const writes = []
  const documents = [{id: 'doc-A', enabled: true}, {id: 'doc-B', enabled: true}]
  let ignoreWrites = false
  const server = await listen(async (req, res, path) => {
    if (path === '/console/api/datasets/ds-real/documents') return json(res, {data: documents})
    if (req.method === 'PATCH' && path === '/console/api/datasets/ds-real/documents/status/disable/batch') {
      const id = new URL(req.url, 'http://localhost').searchParams.get('document_id')
      documents.find(doc => doc.id === id).enabled = false
      return json(res, {result: 'success'})
    }
    if (path === '/console/api/workspaces/current/members') return json(res, {accounts: [
      {id: 'member-new', email: 'new@test.invalid', status: 'active'},
      {id: 'member-existing', email: 'existing@test.invalid', status: 'active'},
    ]})
    assert.equal(path, '/console/api/datasets/ds-real')
    if (req.method === 'PATCH') {
      const payload = await body(req); writes.push(payload)
      assert.ok(!Object.hasOwn(payload, 'name') && !Object.hasOwn(payload, 'description'))
      assert.deepEqual(payload.retrieval_model, dataset.retrieval_model_dict)
      if (!ignoreWrites) dataset = {...dataset, permission: payload.permission,
        partial_member_list: payload.partial_member_list.map(item => item.user_id)}
    }
    return json(res, dataset)
  })
  const values = {DIFY_API_BASE: server.url, DIFY_CONSOLE_TOKEN: 'test', DIFY_WORKSPACE_ID: 'real-ws',
    DIFY_OWNER_ACCOUNT_MAP: JSON.stringify({'member-new': 'new.user', 'member-existing': 'existing.user'})}
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  t.after(async () => {
    await server.close()
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  return {writes, documents, get dataset() {return dataset}, set dataset(value) {dataset = value}, ignore() {ignoreWrites = true}}
}
const command = {datasetId: 'ds-real', workspaceId: 'real-ws', granteeAccount: 'new.user', permission: '检索使用'}

test('人工 KB-05 的四个处置动作分别生效，按执行时的授权有效期撤权', async t => {
  const product = await setup(t)
  const dir = await mkdtemp(join(tmpdir(), 'kb05-disposition-'))
  const stores = {datasets: ledger(dir, 'datasets'), bindings: ledger(dir, 'bindings')}
  const openLedger = name => stores[name]
  const resourceId = 'test-catalog'
  stores.datasets.put(resourceId, {resourceId, name: '测试知识库', sourceResourceId: 'ds-real', sourceSystem: 'Dify',
    sourceScopeId: 'real-ws', status: '已发布', revision: 1})
  const productRef = await grantDifySameWorkspaceAccess(command)
  const future = new Date(Date.now() + 86400000).toISOString()
  const past = new Date(Date.now() - 86400000).toISOString()
  for (const [bindingId, expiresAt] of [['valid', future], ['expired', past], ['expires-after-approval', future]]) {
    stores.bindings.put(bindingId, {bindingId, catalogResourceId: resourceId, sourceResourceId: 'ds-real',
      targetWorkspaceId: 'real-ws', productRef, status: 'active', expiresAt})
  }
  const api = await listen((req, res) => kb05Context({res, openLedger, identity: {account: 'operator'},
    query: new URLSearchParams({action: 'dispose_dataset', resourceId})}))
  t.after(async () => {
    await api.close()
    for (const store of Object.values(stores)) store.close()
    await rm(dir, {recursive: true, force: true})
  })
  async function run(action, select = () => true, beforeExecution) {
    const response = await fetch(api.url)
    assert.equal(response.status, 200)
    const context = await response.json()
    const targets = context.fields['处置目标清单'].filter(node => node.action === action && select(node))
    assert.ok(targets.length)
    beforeExecution?.(targets)
    const cmd = {ticketType: 'KB-05', action: 'dispose_dataset', resourceId, executionId: 'exec', payload: {decisionRef: 'approved'}}
    const clients = {management: async () => Response.json({...cmd, decisionRef: 'approved',
      fields: {'处置动作': [action], 'API执行对象清单': targets}, preconditions: context.preconditions})}
    const state = {}
    await disposeDataset({command: cmd, state, clients, openLedger})
    assert.equal(state.status, 'succeeded')
    return state.result.details
  }
  await run('停用文档', target => target.documentId === 'doc-A')
  assert.deepEqual(product.documents.map(doc => doc.enabled), [false, true])
  assert.equal(stores.datasets.get(resourceId).status, '已发布')
  const result = await run('撤销未到期授权', undefined, targets => {
    assert.deepEqual(targets.map(node => node.objectId).sort(), ['expires-after-approval', 'valid'])
    const expiring = stores.bindings.get('expires-after-approval')
    stores.bindings.put(expiring.bindingId, {...expiring, expiresAt: past})
  })
  assert.equal(result['已执行节点数'], 1)
  assert.equal(result['执行节点对账'].find(node => node.objectId === 'expires-after-approval').status, 'skipped')
  assert.equal(stores.bindings.get('valid').status, 'revoked')
  assert.equal(stores.bindings.get('expired').status, 'active')
  assert.equal(stores.bindings.get('expires-after-approval').status, 'active')
  assert.deepEqual(product.dataset.partial_member_list, ['member-existing'])
  assert.equal(stores.datasets.get(resourceId).status, '已发布')
  await run('暂停分享')
  assert.equal(stores.datasets.get(resourceId).status, '暂停分享')
  await run('目录下架')
  assert.equal(stores.datasets.get(resourceId).status, '已下架')
  assert.deepEqual(product.documents.map(doc => doc.enabled), [false, true])
})

test('原生指定成员授权保留原成员和检索配置；撤销只移除本次新增对象', async t => {
  const app = await setup(t)
  const grant = await grantDifySameWorkspaceAccess(command)
  assert.deepEqual(app.dataset.partial_member_list, ['member-existing', 'member-new'])
  assert.deepEqual(grant.addedMemberIds, ['member-new'])
  assert.equal(app.writes[0].permission, 'partial_members')
  await revokeDifyDatasetAccess({...command, grantRef: grant})
  assert.deepEqual(app.dataset.partial_member_list, ['member-existing'])
  assert.equal(app.dataset.permission, 'partial_members')
  assert.equal(app.writes.length, 2)
})

test('既有指定成员或工作区共享访问不归本次绑定所有，撤销不能收走旧权限', async t => {
  const app = await setup(t)
  for (const permission of ['partial_members', 'all_team_members']) {
    app.dataset = {...app.dataset, permission}
    const grant = await grantDifySameWorkspaceAccess({...command, granteeAccount: 'existing.user'})
    assert.deepEqual(grant.addedMemberIds, [])
    await revokeDifyDatasetAccess({...command, grantRef: grant})
    assert.equal(app.writes.length, 0)
  }
})

test('移除最后一个本次成员恢复only_me；产品范围外部改变时不能覆盖成更窄范围', async t => {
  const app = await setup(t)
  app.dataset = {...app.dataset, permission: 'only_me', partial_member_list: []}
  const grant = await grantDifySameWorkspaceAccess(command)
  await revokeDifyDatasetAccess({...command, grantRef: grant})
  assert.equal(app.dataset.permission, 'only_me')
  assert.deepEqual(app.dataset.partial_member_list, [])
  app.dataset = {...app.dataset, permission: 'all_team_members'}
  await assert.rejects(() => revokeDifyDatasetAccess({...command, grantRef: grant}), error => error.code === 'PERMISSION_SCOPE_CHANGED')
  assert.equal(app.writes.length, 2)
})

test('缺少成员映射、错误工作区、应用编排与跨区复制在任何写入之前拒绝', async t => {
  const app = await setup(t)
  await assert.rejects(() => grantDifySameWorkspaceAccess({...command, granteeAccount: 'unknown.user'}), error => error.code === 'DIFY_GRANTEE_UNRESOLVED')
  await assert.rejects(() => grantDifySameWorkspaceAccess({...command, workspaceId: 'other-ws'}), error => error.status === 501)
  await assert.rejects(() => grantDifySameWorkspaceAccess({...command, permission: '编排绑定', targetAppId: 'app-a'}), error => error.status === 501)
  await assert.rejects(() => copyDifyDatasetCrossWorkspace({targetWorkspaceId: 'other-ws'}), error => error.status === 501)
  await assert.rejects(() => revokeDifyDatasetAccess(command), error => error.status === 501)
  assert.equal(app.writes.length, 0)
})

test('HTTP成功但产品未实际写入权限时失败，不登记虚假授权成功', async t => {
  const app = await setup(t); app.ignore()
  await assert.rejects(() => grantDifySameWorkspaceAccess(command), error => error.code === 'PERMISSION_READBACK_FAILED')
  assert.deepEqual(app.dataset.partial_member_list, ['member-existing'])
})

test('RAGFlow外部知识库绑定创建后读回校验、失败清理孤立API模板、拒绝伪造应用绑定并支持删除撤回读回', async t => {
  const apis = new Map()
  const datasets = new Map()
  let failCreateDataset = false
  const server = await listen(async (req, res, path) => {
    if (req.method === 'POST' && path === '/console/api/datasets/external-knowledge-api') {
      const payload = await body(req)
      const id = `api-${apis.size + 1}`
      apis.set(id, {id, ...payload})
      return json(res, {id}, 201)
    }
    const apiMatch = /^\/console\/api\/datasets\/external-knowledge-api\/([\w-]+)$/.exec(path)
    if (apiMatch && req.method === 'GET') {
      const row = apis.get(apiMatch[1])
      return row ? json(res, row) : json(res, {code: 'not_found'}, 404)
    }
    if (apiMatch && req.method === 'DELETE') {
      apis.delete(apiMatch[1])
      return json(res, {result: 'success'})
    }
    if (req.method === 'POST' && path === '/console/api/datasets/external') {
      if (failCreateDataset) return json(res, {code: 'fail', message: 'boom'}, 500)
      const payload = await body(req)
      const id = `ext-ds-${datasets.size + 1}`
      datasets.set(id, {
        id,
        provider: 'external',
        external_knowledge_info: {
          external_knowledge_api_id: payload.external_knowledge_api_id,
          external_knowledge_id: payload.external_knowledge_id,
        },
      })
      return json(res, {id}, 201)
    }
    const dsMatch = /^\/console\/api\/datasets\/([\w-]+)$/.exec(path)
    if (dsMatch && req.method === 'GET') {
      const row = datasets.get(dsMatch[1])
      return row ? json(res, row) : json(res, {code: 'not_found'}, 404)
    }
    if (dsMatch && req.method === 'DELETE') {
      datasets.delete(dsMatch[1])
      return json(res, {result: 'success'})
    }
    return json(res, {code: 'not_found'}, 404)
  })
  const env = {
    DIFY_API_BASE: server.url, DIFY_CONSOLE_TOKEN: 'dify-tok', DIFY_WORKSPACE_ID: 'ws-a',
    RAGFLOW_API_BASE: server.url, RAGFLOW_API_KEY: 'rag-tok',
  }
  const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  Object.assign(process.env, env)
  t.after(async () => {
    await server.close()
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  await assert.rejects(
    () => createDifyExternalBinding({name: 'rag-kb', targetWorkspaceId: 'ws-a', endpoint: 'http://host/api/v1/dify', externalKnowledgeId: 'rag-1', targetAppId: 'app-1'}),
    error => error.status === 501,
  )

  failCreateDataset = true
  await assert.rejects(
    () => createDifyExternalBinding({name: 'rag-kb', targetWorkspaceId: 'ws-a', endpoint: 'http://host/api/v1/dify', externalKnowledgeId: 'rag-1'}),
    error => error.status === 502,
  )
  assert.equal(apis.size, 0)

  failCreateDataset = false
  const created = await createDifyExternalBinding({name: 'rag-kb', targetWorkspaceId: 'ws-a', endpoint: 'http://host/api/v1/dify', externalKnowledgeId: 'rag-1'})
  assert.equal(datasets.size, 1)
  assert.equal(apis.size, 1)

  const revoked = await revokeDifyDatasetAccess({
    datasetId: created.externalDatasetId,
    workspaceId: 'ws-a',
    grantRef: created,
  })
  assert.deepEqual(revoked, {revoked: true, changed: true})
  assert.equal(datasets.size, 0)
  assert.equal(apis.size, 0)
})
