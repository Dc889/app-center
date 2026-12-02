import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {startManagement} from '../../management/app/server/service.mjs'
import {listCatalog as listSkills} from '../../capability/modules/skills/queries/catalog.mjs'
import {json, ledger, listen} from '../../runtime/http.mjs'
import {organizationLineage} from '../../runtime/organization-lineage.mjs'

const organizations = [
  {orgId: 'hq', level: 1, name: '市局总队'},
  {orgId: 'econ', level: 2, name: '经侦支队', parentId: 'hq'},
  {orgId: 'team', level: 3, name: '经侦一队', parentId: 'econ', aliases: ['经一队']},
  {orgId: 'sibling', level: 2, name: '刑侦支队', parentId: 'hq'},
  {orgId: 'other', level: 1, name: '其他总队'},
]

test('组织路径支持旧名称和 ID，遇到一级、断链或循环时停止', () => {
  const tree = organizations.map(row => row.orgId === 'hq' ? {...row, parentId: 'other'} : row)
  const lineage = organizationLineage('经一队', tree)
  assert.deepEqual(lineage, organizationLineage('team', tree))
  assert.deepEqual([...lineage].filter(key => tree.some(row => row.name === key)), ['经侦一队', '经侦支队', '市局总队'])
  assert.deepEqual([...organizationLineage('旧组织', tree)], ['旧组织'])
  assert.deepEqual([...organizationLineage('econ', [{orgId:'econ', name:'经侦支队', parentId:'missing'}])], ['econ','经侦支队'])
  const cycle = [{orgId:'a', name:'A', parentId:'b'}, {orgId:'b', name:'B', parentId:'a'}]
  assert.equal(organizationLineage('A', cycle).size, 4)
})

test('普通用户通过五个仓库接口看到本级和所有祖先开放的条目', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'warehouse-orgs-'))
  let cap, mgmt
  t.after(async () => {
    await mgmt?.close()
    await cap?.close()
    await rm(dir, {recursive: true, force: true})
  })
  const hierarchy = ledger(dir, 'org-hierarchy')
  for (const row of organizations) hierarchy.put(row.orgId, row)
  hierarchy.close()
  const publications = ledger(dir, 'applications')
  const types = {knowledge:'KB-02', agent:'AG-02', plugin:'PLG-01', mcp:'MCP-01', skill:'SKL-01'}
  for (const [kind, ticketType] of Object.entries(types)) {
    for (const {orgId, name} of organizations) {
      const id = kind + '-' + orgId
      const fields = {
        name, shareMode:'共享目录', scope:kind === 'agent' ? 'orgs' : '指定组织',
        boundaryOrgs:[name], targetOrgs:[name], accessMode:'受限安装', visibleOrgs:[name],
      }
      if (kind === 'agent') publications.put('sync-' + id, {
        ticketType:'AG-01', status:'已完成', account:'publisher', submission:{resourceId:id, fields:{}},
      })
      publications.put(id, {
        ticketNo:id, ticketType, status:'已完成', account:'publisher', catalogId:id,
        submission:{resourceId:['plugin','mcp'].includes(kind) ? 'original-upload' : id, fields},
      })
    }
  }
  publications.close()
  cap = await listen(async (req, res) => {
    const query = new URL(req.url, 'http://localhost').searchParams
    const kind = query.get('kind')
    const items = organizations.map(org => ({
      resourceId: kind + '-' + org.orgId, name:org.name, status:'available', orgs:[org.name],
    }))
    if (kind === 'skill') {
      return listSkills({req, res, query, skill:async () => Response.json({items}),
        clients:{management:async () => Response.json({items:organizations})}})
    }
    return json(res, {items:['plugin','mcp'].includes(kind) ? items : [], nextCursor:null})
  })
  mgmt = await startManagement({dir, token:'test-token', executor:cap.url,
    initialSubjects:[{subjectId:'reader-id', account:'reader', roles:['user'], org:'经侦一队'}]})
  const login = await fetch(mgmt.url + '/api/demo-session', {method:'POST',
    headers:{'content-type':'application/json'}, body:JSON.stringify({account:'reader'})})
  assert.equal(login.status, 200)
  const headers = {cookie:login.headers.get('set-cookie').split(';')[0]}
  for (const kind of Object.keys(types)) {
    const path = ['knowledge','agent'].includes(kind) ? '/api/' + kind + '-warehouse' : '/api/catalog?kind=' + kind
    const response = await fetch(mgmt.url + path, {headers})
    assert.equal(response.status, 200, kind)
    const report = await response.json()
    const ids = report.items.map(item => item.resourceId ?? item.id)
    assert.deepEqual(ids.sort(), ['econ','hq','team'].map(suffix => kind + '-' + suffix), kind)
    if (report.metrics) assert.equal(report.metrics.total, 3)
    if (kind === 'skill') {
      assert.ok(report.items.find(item => item.resourceId === 'skill-team').actions.includes('download'))
      assert.ok(!report.items.find(item => item.resourceId === 'skill-hq').actions.includes('download'))
    }
  }
})
