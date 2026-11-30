import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {knowledgeWarehouseReport} from '../../server/knowledge-warehouse.mjs'
import {startManagement} from '../../../../app/server/service.mjs'
import {json, listen} from '../../../../../runtime/http.mjs'

const now = Date.parse('2026-11-23T02:00:00Z')
const user = {account: 'chen.yu', org: '业务一部', roles: ['user']}
const outsider = {account: 'sun.ning', org: '治安支队', roles: ['user']}
const operator = {account: 'zhou.min', org: '平台运营组', roles: ['operator']}

const published = {
  ticketNo: 'KB-02-1001',
  ticketType: 'KB-02',
  status: '已完成',
  account: 'chen.yu',
  org: '业务一部',
  createdAt: '2026-11-23T01:00:00Z',
  submission: {resourceId: 'kb-shared', fields: {name: '反诈话术资料库', sourceSystem: 'Dify', description: '共享话术', shareMode: '共享目录', boundaryOrgs: ['业务一部']}},
}

test('没有办结发布工单时，知识库仓库不展示演示知识库', () => {
  const report = knowledgeWarehouseReport({query: new URLSearchParams(), now, identity: outsider})
  assert.equal(report.metrics.total, 0)
  assert.equal(report.items.length, 0)
  assert.equal(report.ranking.length, 0)
  assert.equal(report.metrics.downloadCount, null)
})

test('共享目录可直接使用，指定组织对范围外用户显示待申请，目录下架后普通用户不可见', () => {
  const restricted = {
    ticketNo: 'KB-02-1002',
    ticketType: 'KB-02',
    status: '已完成',
    account: 'li.jie',
    org: '刑侦',
    createdAt: '2026-11-23T01:10:00Z',
    submission: {resourceId: 'kb-org', fields: {name: '刑侦卷宗库', sourceSystem: 'RAGFlow', shareMode: '指定组织', targetOrgs: ['刑侦'], description: '限组织'}},
  }
  const own = knowledgeWarehouseReport({query: new URLSearchParams(), now, identity: user, applications: [published, restricted]})
  assert.equal(own.items.find(item => item.id === 'kb-shared').directlyUsable, true)
  assert.equal(own.items.find(item => item.id === 'kb-org').directlyUsable, false)
  assert.deepEqual(own.items.find(item => item.id === 'kb-org').methods, ['检索使用', '编排绑定'])

  const withdrawn = knowledgeWarehouseReport({
    query: new URLSearchParams(),
    now,
    identity: user,
    applications: [published, {ticketNo: 'KB-05-9', ticketType: 'KB-05', status: '已完成', createdAt: '2026-11-23T01:20:00Z', submission: {resourceId: 'kb-shared', fields: {target: '整个知识库'}}, approvedFields: {'处置动作': ['目录下架']}}],
  })
  assert.equal(withdrawn.items.length, 0)

  const staff = knowledgeWarehouseReport({
    query: new URLSearchParams(),
    now,
    identity: operator,
    applications: [published, {ticketNo: 'KB-05-9', ticketType: 'KB-05', status: '已完成', createdAt: '2026-11-23T01:20:00Z', submission: {resourceId: 'kb-shared', fields: {target: '整个知识库'}}, approvedFields: {'处置动作': ['目录下架']}}],
  })
  assert.equal(staff.items[0].unavailable, true)
  assert.equal(staff.items[0].ticketNo, 'KB-05-9')
  assert.equal(staff.items[0].directlyUsable, false)
})

test('下载次数只采用已采集数字，缺失保持未采集且不参与名次', () => {
  const second = {...published, ticketNo: 'KB-02-1003', submission: {resourceId: 'kb-plain', fields: {name: '无统计库', sourceSystem: 'Dify', shareMode: '共享目录'}}}
  const report = knowledgeWarehouseReport({
    query: new URLSearchParams(),
    now,
    identity: user,
    applications: [published, second],
    catalogItems: [{resourceId: 'kb-shared', name: '反诈话术资料库', status: 'published', data: {downloadCount: 8}}],
  })
  assert.equal(report.ranking[0].id, 'kb-shared')
  assert.equal(report.ranking[0].count, 8)
  assert.equal(report.ranking[1].count, null)
  assert.equal(report.metrics.downloadCount, 8)
  const filtered = knowledgeWarehouseReport({query: new URLSearchParams('q=无统计&method=编排绑定'), now, identity: user, applications: [published, second]})
  assert.deepEqual(filtered.items.map(item => item.id), ['kb-plain'])
})

test('暂停、下架与局部处置按执行顺序投影，普通用户和运营看到对应状态', () => {
  const report = (identity, applications, catalogItems) => knowledgeWarehouseReport({
    query: new URLSearchParams(), now, identity, applications, catalogItems,
  })
  const disposition = actions => ({
    ticketNo: 'KB-05-dispose', ticketType: 'KB-05', status: '已完成', effectOrder: 2,
    submission: {resourceId: 'kb-shared', fields: {target: '整库'}}, approvedFields: {'处置动作': actions},
  })
  for (const [actions, expected] of [
    [['暂停分享'], '暂停分享'], [['目录下架', '暂停分享'], '已下架'],
    [['停用文档'], ''], [['撤销未到期授权'], ''],
  ]) {
    const apps = [disposition(actions), published]
    const staff = report(operator, apps)
    assert.equal(staff.items[0].unavailableStatus, expected)
    assert.equal(staff.items[0].directlyUsable, !expected)
    assert.equal(staff.metrics.usableCount, expected ? 0 : 1)
    assert.equal(staff.ranking.length, expected ? 0 : 1)
    assert.equal(report(user, apps).items.length, expected ? 0 : 1)
  }
  const pause = disposition(['暂停分享'])
  assert.equal(report(user, [published, {...pause, status: '执行失败'}]).items[0].directlyUsable, true)
  assert.equal(report(user, [pause, {...published, effectOrder: 3}]).items[0].directlyUsable, true)
  const catalog = [{resourceId: 'kb-shared', name: '目录知识库', status: '暂停分享'}]
  assert.equal(report(operator, [published], catalog).items[0].unavailableStatus, '暂停分享')
  assert.equal(report(user, [], catalog).items.length, 0)
})

test('仅撤销获批目标的绑定，保留另一用户的绑定和已发布目录', () => {
  const restricted = {...published, submission: {resourceId: 'kb-shared', fields: {shareMode: '指定人员'}}}
  const grant = account => ({
    ticketNo: 'KB-03-' + account, ticketType: 'KB-03', account, effectOrder: 1, status: '已完成',
    execution: {status: 'succeeded', result: {resultId: 'binding-' + account}}, submission: {resourceId: 'kb-shared'},
  })
  const revoke = {
    ticketNo: 'KB-05-revoke', ticketType: 'KB-05', effectOrder: 2, status: '已完成',
    submission: {resourceId: 'kb-shared', fields: {target: '整库'}},
    approvedFields: {'处置动作': ['撤销未到期授权'], 'API执行对象清单': [{action: '撤销未到期授权', objectId: 'binding-' + outsider.account}]},
  }
  const applications = [restricted, grant(outsider.account), grant(operator.account), revoke]
  for (const [identity, usable] of [[outsider, false], [operator, true]]) {
    const report = knowledgeWarehouseReport({query: new URLSearchParams(), now, identity, applications})
    assert.equal(report.items[0].directlyUsable, usable)
    assert.equal(report.items[0].unavailable, false)
  }
})

test('知识库仓库接口按会话鉴权，未登录拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-warehouse-'))
  let cap, mgmt
  try {
    cap = await listen((req, res) => json(res, {items: []}))
    mgmt = await startManagement({dir, token: 'secret-token', executor: cap.url})
    assert.equal((await fetch(mgmt.url + '/api/knowledge-warehouse')).status, 403)
    const login = await fetch(mgmt.url + '/api/demo-session', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({account: 'chen.yu'})})
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const report = await fetch(mgmt.url + '/api/knowledge-warehouse', {headers: {cookie}})
    assert.equal(report.status, 200)
    const body = await report.json()
    assert.equal(body.role, 'user')
    assert.equal(body.items.length, 0)
  } finally {
    await mgmt?.close()
    await cap?.close()
    await rm(dir, {recursive: true, force: true})
  }
})
