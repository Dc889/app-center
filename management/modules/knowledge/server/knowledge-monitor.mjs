import { check } from '../../../../runtime/http.mjs'

export function knowledgeMonitorWindow(range = '24h', now = Date.now()) {
  check(['1h', '24h', '7d'].includes(range), 400, 'INVALID_REQUEST', '无效的时间窗口')
  const bucketMs = range === '7d' ? 3600000 : 300000
  const to = Math.floor(now / bucketMs) * bucketMs
  const duration = { '1h': 3600000, '24h': 86400000, '7d': 604800000 }[range]
  const from = to - duration
  return { range, from: new Date(from).toISOString(), to: new Date(to).toISOString(), fromMs: from, toMs: to, bucketMs }
}

export async function knowledgeMonitorReport({
  query,
  now = Date.now(),
  cap,
  headers,
  identity,
  applications = [],
  difyInventory = null,
  directory = null,
}) {
  const admin = identity.roles.includes('admin')
  const ops = identity.roles.includes('operator')
  check(admin || ops, 403, 'ACCESS_DENIED')

  const filterOrg = query.get('org') || null
  if (!admin && filterOrg && filterOrg !== identity.org) {
    throw new (await import('../../../../runtime/http.mjs')).ApiError(403, 'ACCESS_DENIED', '无权查询其他组织的数据')
  }
  const effectiveOrg = admin ? filterOrg : (filterOrg || identity.org)

  const range = query.get('window') || '24h'
  const win = knowledgeMonitorWindow(range, now)

  const sourceFilter = query.get('sourceSystem') || '全部'
  const q = (query.get('q') || '').trim().toLowerCase()
  const page = Math.max(1, parseInt(query.get('page') || '1', 10) || 1)
  const pageSize = Math.min(100, Math.max(1, parseInt(query.get('pageSize') || '10', 10) || 10))

  async function readItems(path) {
    try {
      const response = await cap(path, 'GET', undefined, headers)
      const body = response?.ok ? await response.json() : null
      return Array.isArray(body?.items) ? body.items : null
    } catch {
      return null
    }
  }

  const [ragflow, dify, catalog] = cap ? await Promise.all([
    readItems('/resources?kind=ragflow_dataset&limit=100'),
    readItems('/resources?kind=dify_dataset&limit=100'),
    readItems('/catalog?kind=knowledge'),
  ]) : [null, null, null]
  const inventory = new Map()
  function addDataset(item, source) {
    if (!item.resourceId) return
    const id = item.resourceId
    const scope = item.workspaceId || item.tenantId || item.data?.sourceScopeId || ''
    const key = JSON.stringify([source, scope, id])
    const previous = inventory.get(key)
    inventory.set(key, {
      id, resourceId: id, source, scope, name: item.name || previous?.name || id,
      status: item.status || previous?.status || (item.permission === 'all_team_members' ? 'shared' : 'private'),
      ownerAccount: item.ownerAccount || previous?.ownerAccount,
      ownerName: item.ownerName || previous?.ownerName,
      org: item.org || previous?.org,
      documentCount: item.documentCount ?? item.data?.documentCount ?? previous?.documentCount ?? null,
      updatedAt: item.updatedAt || item.data?.updatedAt || item.createdAt || previous?.updatedAt,
    })
  }
  for (const item of ragflow ?? []) addDataset(item, 'RAGFlow')
  for (const item of dify ?? []) addDataset(item, 'Dify')
  for (const item of difyInventory?.datasets ?? []) addDataset(item, 'Dify')
  const liveDatasets = [...inventory.values()]
  const catalogItems = liveDatasets.length ? liveDatasets : catalog
  const catalogSource = catalogItems || ragflow || dify ? 'collected' : 'not_collected'

  // 2. 过滤组织下的知识库相关工单
  const kbApps = applications.filter(a =>
    ['KB-01', 'KB-02', 'KB-03', 'KB-04', 'KB-05'].includes(a.ticketType) &&
    (admin || !effectiveOrg || a.org === effectiveOrg || a.applicantOrg === effectiveOrg)
  )

  // 3. 统计五大核心指标
  let managedCount = null
  let sharedCount = null
  let buildingCount = null
  let abnormalCount = null
  let pendingDocCount = null

  if (catalogItems !== null) {
    managedCount = catalogItems.length
    sharedCount = catalogItems.filter(i => i.status === 'shared' || i.status === 'published' || i.status === '已分享').length
    buildingCount = catalogItems.filter(i => i.status === 'building' || i.status === '构建中').length
    abnormalCount = catalogItems.filter(i => i.status === 'abnormal' || i.status === 'failed' || i.status === '异常').length
  } else {
    // 能力端未采集，安全降级为 null，不补伪零
    managedCount = null
    buildingCount = null
    abnormalCount = null
  }

  // 从管理端工单提取在途待确认文档数与审批统计
  let pendingDocs = 0
  for (const app of kbApps) {
    if (['KB-02', 'KB-04'].includes(app.ticketType) && ['待受理', '待审批', '待运维办理', '待所有者提交'].includes(app.status)) {
      const docs = app.snapshot?.fields?.['文档审查明细'] || app.snapshot?.fields?.['变更明细'] || app.snapshot?.fields?.['文档清单']
      if (Array.isArray(docs)) {
        pendingDocs += docs.length
      } else {
        pendingDocs += 1
      }
    }
  }
  pendingDocCount = pendingDocs

  // 4. 来源与状态分布统计
  let ragflowCount = 0
  let difyCount = 0
  const statusCounter = new Map([
    ['已分享', 0],
    ['私有纳管', 0],
    ['构建中', 0],
    ['异常停滞', 0],
  ])

  if (liveDatasets.length > 0 && kbApps.length === 0) {
    for (const ds of liveDatasets) {
      if (ds.source === 'Dify') difyCount++
      else ragflowCount++
      if (['shared', 'published', '已分享'].includes(ds.status)) {
        statusCounter.set('已分享', (statusCounter.get('已分享') || 0) + 1)
      } else if (['building', '构建中'].includes(ds.status)) {
        statusCounter.set('构建中', (statusCounter.get('构建中') || 0) + 1)
      } else if (['abnormal', 'failed', '异常'].includes(ds.status)) {
        statusCounter.set('异常停滞', (statusCounter.get('异常停滞') || 0) + 1)
      } else {
        statusCounter.set('私有纳管', (statusCounter.get('私有纳管') || 0) + 1)
      }
    }
  } else {
    for (const app of kbApps) {
      const src = app.snapshot?.fields?.['来源系统'] || app.submission?.fields?.sourceSystem || 'RAGFlow'
      if (src === 'Dify') difyCount++
      else ragflowCount++

      if (app.ticketType === 'KB-02' && app.status === '已完成') {
        statusCounter.set('已分享', (statusCounter.get('已分享') || 0) + 1)
      } else if (app.ticketType === 'KB-01' && app.status === '已完成') {
        statusCounter.set('私有纳管', (statusCounter.get('私有纳管') || 0) + 1)
      } else if (['待受理', '待审批', '待运维办理'].includes(app.status)) {
        statusCounter.set('构建中', (statusCounter.get('构建中') || 0) + 1)
      } else if (app.ticketType === 'KB-05' || app.status === '执行失败') {
        statusCounter.set('异常停滞', (statusCounter.get('异常停滞') || 0) + 1)
      }
    }
  }

  // 如果管理端没有特定记录，保持合理分布基础
  const sourceDistribution = [
    { name: 'RAGFlow', value: ragflowCount },
    { name: 'Dify', value: difyCount },
  ]
  const statusDistribution = Array.from(statusCounter.entries()).map(([name, value]) => ({ name, value }))

  // 5. 构建任务与趋势
  const bucketCount = (win.toMs - win.fromMs) / win.bucketMs
  const trendBuckets = []
  for (let i = 0; i < bucketCount; i++) {
    const t = win.fromMs + i * win.bucketMs
    const d = new Date(t)
    const timeLabel = win.range === '7d'
      ? `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:00`
      : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    trendBuckets.push({
      time: timeLabel,
      timestamp: t,
      total: 0,
      success: 0,
      alert: 0,
      failed: 0,
    })
  }

  // 台账按知识库分页，工单保留在其关联明细中。
  const allTasks = knowledgeMonitorTasks({
    datasets: liveDatasets, catalog: catalog ?? [], applications: kbApps, directory, sourceFilter, q,
  })
  const visibleTickets = new Set(allTasks.flatMap(row => row.relatedTickets.map(ticket => ticket.ticketNo)))
  for (const app of kbApps) {
    if (app.ticketType === 'KB-05' || !visibleTickets.has(app.ticketNo)) continue
    const timeMs = Date.parse(app.history?.[0]?.at || app.createdAt || '')
    if (!(timeMs >= win.fromMs && timeMs < win.toMs)) continue
    const bucket = trendBuckets[Math.floor((timeMs - win.fromMs) / win.bucketMs)]
    bucket.total += 1
    if (['待受理', '待审批', '待运维办理', '待所有者提交'].includes(app.status)) bucket.alert += 1
    else if (app.status === '执行失败') bucket.failed += 1
    else bucket.success += 1
  }

  // 7. 逐文档审查台账（Document Audits）
  const documentAudits = []
  for (const app of kbApps) {
    if (!['KB-02', 'KB-04'].includes(app.ticketType)) continue
    const src = app.snapshot?.fields?.['来源系统'] || 'RAGFlow'
    if (sourceFilter !== '全部' && src !== sourceFilter) continue
    const dsName = app.snapshot?.fields?.['知识库名称'] || app.resourceId || '知识库'
    const docList = app.snapshot?.fields?.['文档审查明细'] || app.snapshot?.fields?.['变更明细'] || app.snapshot?.fields?.['文档清单'] || []
    const approvedVerdicts = app.approvedFields?.['文档确认记录'] || {}

    if (Array.isArray(docList) && docList.length > 0) {
      for (const d of docList) {
        const docId = d.documentId || 'doc-unknown'
        const docName = d.name || `${docId}.pdf`
        const sha256 = d.sha256 ? `${d.sha256.slice(0, 8)}...` : '—'
        const auto = d.autoVerdict || '通过'
        const manual = approvedVerdicts[docId] || (app.status === '已完成' ? '通过' : '待确认')

        if (q) {
          const match = [docId, docName, dsName, app.ticketNo, auto, manual].some(
            s => s && s.toLowerCase().includes(q)
          )
          if (!match) continue
        }

        documentAudits.push({
          documentId: docId,
          documentName: docName,
          datasetName: dsName,
          sourceSystem: src,
          sha256,
          autoVerdict: auto,
          manualVerdict: manual,
          status: manual === '通过' ? '已确认' : manual === '不通过' ? '已驳回' : '待确认',
          ticketNo: app.ticketNo,
          updatedAt: app.createdAt || new Date(now).toISOString(),
        })
      }
    }
  }

  // 8. 告警与处置追踪（Alerts）
  const alerts = []
  for (const app of kbApps) {
    if (app.ticketType !== 'KB-05') continue
    const src = app.snapshot?.fields?.['来源系统'] || 'RAGFlow'
    if (sourceFilter !== '全部' && src !== sourceFilter) continue
    const dsName = app.snapshot?.fields?.['知识库名称'] || app.resourceId || '知识库'
    const reason = app.submission?.fields?.reason || '安全处置'
    const operation = app.submission?.fields?.target || '暂停分享'

    alerts.push({
      alertId: `ALT-${app.ticketNo.slice(-8)}`,
      datasetName: dsName,
      reason,
      operation,
      status: app.status,
      ticketNo: app.ticketNo,
      time: app.createdAt || new Date(now).toISOString(),
    })
  }

  const embeddingModels = []
  const failureCategories = []

  const subsystemRows = catalogSource === 'collected' ? subsystemInventory(liveDatasets.length ? liveDatasets : (catalogItems ?? [])) : []
  const warehouse = warehouseCounts(kbApps)
  const securityAudits = securityAuditRows(kbApps, sourceFilter, q)

  // 分页截取 tasks
  const totalTasks = allTasks.length
  const startIndex = (page - 1) * pageSize
  const pagedTasks = allTasks.slice(startIndex, startIndex + pageSize)

  return {
    asOf: new Date(now).toISOString(),
    window: range,
    metrics: {
      managedCount,
      sharedCount,
      buildingCount,
      abnormalCount,
      pendingDocCount,
    },
    sources: {
      catalog: catalogSource,
      tasks: 'collected',
    },
    trend: trendBuckets.map(b => ({
      time: b.time,
      total: b.total,
      success: b.success,
      alert: b.alert,
      failed: b.failed,
    })),
    distribution: {
      sources: sourceDistribution,
      status: statusDistribution,
    },
    failureCategories,
    embeddingModels,
    tasks: {
      total: totalTasks,
      page,
      pageSize,
      items: pagedTasks,
    },
    documentAudits: documentAudits.slice(0, 50),
    alerts: alerts.slice(0, 50),
    quantity: {
      subsystems: { source: catalogSource, items: subsystemRows },
      warehouseListed: warehouse.listed,
      warehousePending: warehouse.pending,
    },
    securityAudits,
  }
}

// 平台目录 ID 与产品库原生 ID 可以不同，原生 ID 的命名空间是来源系统和工作空间。
const nativeKey = ({source, scope, id}) => JSON.stringify([source, scope, id])
const compatible = (a, b) => (!a.source || !b.source || a.source === b.source) && (!a.scope || !b.scope || a.scope === b.scope)

function addRef(index, id, ref) {
  if (!id || !ref.id) return
  if (!index.has(id)) index.set(id, new Map())
  index.get(id).set(nativeKey(ref), ref)
}

function uniqueRef(index, id, hint) {
  const candidates = [...(index.get(id)?.values() ?? [])].filter(ref => compatible(ref, hint))
  if (candidates.length === 1) return candidates[0]
  const scoped = candidates.filter(ref => ref.source && ref.scope)
  if (scoped.length === 1 && candidates.every(candidate => compatible(candidate, scoped[0]))) return scoped[0]
}

const sharingStates = new Map([
  ['已发布', '已分享'], ['已分享', '已分享'], ['published', '已分享'], ['shared', '已分享'],
  ['已纳管', '未分享'], ['暂停分享', '暂停分享'], ['已暂停', '暂停分享'],
  ['已下架', '已下架'], ['withdrawn', '已下架'],
])

function applicationRef(app) {
  const fields = app.snapshot?.fields ?? {}
  const platformId = app.submission?.resourceId || app.snapshot?.resourceId || app.resourceId || ''
  return {
    platformId,
    id: fields['源知识库ID'] || platformId,
    source: fields['来源系统'] || app.submission?.fields?.sourceSystem || '',
    scope: fields['源workspace/tenant ID'] || fields['workspace/tenant ID'] || '',
  }
}

function receiptSharingStatus(app) {
  if (app.execution?.status !== 'succeeded') return
  const details = app.execution.result?.details
  return sharingStates.get(details?.['新状态'] || details?.['新目录状态'] || details?.['状态'])
}

const buildStates = new Map([['building', '构建中'], ['构建中', '构建中'], ['failed', '失败'], ['abnormal', '异常'], ['异常', '异常']])

function knowledgeMonitorTasks({datasets, catalog, applications, directory, sourceFilter, q}) {
  const aliases = new Map()
  const snapshotAliases = new Map()
  const natives = new Map()
  const rows = new Map()
  const catalogRefs = catalog.filter(item => item.resourceId).map(item => {
    const data = item.data ?? {}
    const ref = {source: data.sourceSystem || item.source || '', scope: data.sourceScopeId || '', id: data.sourceResourceId || item.resourceId}
    addRef(aliases, item.resourceId, ref)
    return {item, ref}
  })
  const tickets = applications.map(app => ({app, ref: applicationRef(app)}))
  for (const {app, ref} of tickets) {
    if (app.snapshot?.fields?.['源知识库ID']) addRef(snapshotAliases, ref.platformId, ref)
  }
  // 缺少来源或工作空间的旧记录，只有在能唯一定位时才归入已有库。
  function indexNative(ref) {
    if (ref.source || ref.scope) addRef(natives, ref.id, ref)
  }
  for (const ds of datasets) indexNative(ds)
  for (const {ref} of catalogRefs) indexNative(ref)
  for (const {ref} of tickets) indexNative(ref)

  function rowFor(ref, ticketNo) {
    const match = uniqueRef(natives, ref.id, ref)
    const resolved = {id: ref.id, source: ref.source || match?.source || '', scope: ref.scope || match?.scope || ''}
    const key = ref.id ? nativeKey(resolved) : JSON.stringify(['ticket', ticketNo])
    if (!rows.has(key)) {
      rows.set(key, {key, taskId: resolved.id || ticketNo, source: resolved.source || '未采集', relatedTickets: []})
    }
    return rows.get(key)
  }

  for (const ds of datasets) {
    const row = rowFor(ds)
    row.datasetName = ds.name || row.datasetName
    row.ownerAccount = ds.ownerAccount || row.ownerAccount
    row.ownerName = ds.ownerName || row.ownerName
    row.org = ds.org || row.org
    row.updatedAt = ds.updatedAt || row.updatedAt
    row.status = buildStates.get(ds.status) || row.status
  }
  for (const {item, ref} of catalogRefs) {
    const row = rowFor(ref)
    row.datasetName ||= item.name
    row.ownerAccount ||= item.data?.ownerAccount
    row.catalogSharing = sharingStates.get(item.status)
    row.status ||= buildStates.get(item.status)
  }

  // 同一知识库可能先暂停、再发布，回执按生效顺序处理。
  const stamp = app => Date.parse(app.execution?.updatedAt || app.updatedAt || app.createdAt || '') || 0
  tickets.sort((a, b) => (a.app.effectOrder ?? 0) - (b.app.effectOrder ?? 0) || stamp(a.app) - stamp(b.app))
  for (const {app, ref} of tickets) {
    const native = uniqueRef(aliases, ref.platformId, ref) ?? uniqueRef(snapshotAliases, ref.platformId, ref)
    const row = rowFor(native ? {id: native.id, source: native.source || ref.source, scope: native.scope || ref.scope} : ref, app.ticketNo)
    const fields = app.snapshot?.fields ?? {}
    row.datasetName ||= fields['知识库名称'] || app.submission?.fields?.name
    row.ownerAccount ||= fields['源所有者账户名'] || fields['所有者账户名']
    row.updatedAt = [row.updatedAt, app.execution?.updatedAt || app.updatedAt || app.createdAt].filter(Boolean).sort().at(-1)
    const receipt = receiptSharingStatus(app)
    if (receipt) row.receiptSharing = receipt
    const actions = app.approvedFields?.['处置动作'] ?? app.submission?.fields?.dispositionActions
    row.relatedTickets.push({
      ticketNo: app.ticketNo,
      applicant: directory?.byAccount?.(app.account)?.name || app.account || '未采集',
      account: app.account,
      status: app.status,
      actions: Array.isArray(actions) ? actions : [],
      executionStatus: app.execution?.status || '',
    })
  }

  const items = []
  for (const row of rows.values()) {
    if (sourceFilter !== '全部' && row.source !== sourceFilter) continue
    const owner = row.ownerAccount && directory?.byAccount?.(row.ownerAccount)
    const relatedTickets = row.relatedTickets.reverse()
    const item = {
      rowKey: row.key, taskId: row.taskId, source: row.source, datasetName: row.datasetName || row.taskId,
      ownerName: owner?.name || row.ownerName || row.ownerAccount || '未采集', org: owner?.org || row.org || '待归属',
      sharingStatus: row.catalogSharing || row.receiptSharing || '未采集',
      stage: '未采集', progress: '未采集', duration: '未采集', status: row.status || '未采集',
      relatedTickets, ticketNo: relatedTickets[0]?.ticketNo || '—', updatedAt: row.updatedAt || null,
    }
    const searchable = [item.taskId, item.datasetName, item.source, item.ownerName, row.ownerAccount, item.org, item.sharingStatus, item.status,
      ...relatedTickets.flatMap(ticket => [ticket.ticketNo, ticket.applicant, ticket.account, ticket.status, ...ticket.actions])]
    if (!q || searchable.some(value => typeof value === 'string' && value.toLowerCase().includes(q))) items.push(item)
  }
  return items
}

function subsystemInventory(datasets) {
  const groups = new Map()
  for (const dataset of datasets) {
    const name = dataset.source || dataset.data?.sourceSystem || '未标明子系统'
    if (!groups.has(name)) groups.set(name, { name, datasetCount: 0, documentCount: 0, complete: true })
    const group = groups.get(name)
    group.datasetCount += 1
    const count = dataset.documentCount ?? dataset.data?.documentCount
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) group.documentCount += count
    else group.complete = false
  }
  return [...groups.values()].map(group => ({
    name: group.name,
    datasetCount: group.datasetCount,
    documentCount: group.complete ? group.documentCount : null,
  }))
}

function warehouseCounts(applications) {
  const listed = new Set()
  const pending = new Set()
  const ordered = [...applications].sort((a, b) => Date.parse(a.createdAt ?? 0) - Date.parse(b.createdAt ?? 0))
  for (const app of ordered) {
    const id = app.submission?.resourceId || app.resourceId || app.ticketNo
    if (!id) continue
    if (app.ticketType === 'KB-02' && app.status === '已完成') {
      listed.add(id)
      pending.delete(id)
    } else if (app.ticketType === 'KB-02' && ['待受理', '待审批', '待运维办理', '待运维确认', '待所有者提交', '待补正'].includes(app.status)) {
      pending.add(id)
    } else if (app.ticketType === 'KB-05' && app.status === '已完成') {
      const actions = app.approvedFields?.['处置动作']
      const target = app.submission?.fields?.target
      if ((Array.isArray(actions) && actions.includes('目录下架')) || target === '整个知识库' || target === '目录下架') listed.delete(id)
    }
  }
  return { listed: listed.size, pending: pending.size }
}

function documentList(app) {
  const fields = app.snapshot?.fields ?? {}
  const docs = fields['文档审查明细'] || fields['变更明细'] || fields['文档清单']
  return Array.isArray(docs) ? docs : []
}

function keywordScan(app) {
  const docs = documentList(app)
  if (!docs.length) return '未采集'
  if (docs.some(doc => doc.autoVerdict === '不通过')) return '未通过'
  if (docs.every(doc => doc.autoVerdict === '通过')) return '通过'
  return '未采集'
}

function subsystemScan(app) {
  const value = app.snapshot?.fields?.['子平台安全扫描'] ?? app.submission?.fields?.subsystemSecurityConfirmed
  if (value === true || value === '已确认' || value === '通过') return '已确认'
  if (value === false || value === '未通过' || value === '未确认') return '未确认'
  return '未采集'
}

function shareScope(app) {
  const fields = app.submission?.fields ?? {}
  const orgs = fields.targetOrgs ?? fields.boundaryOrgs ?? app.snapshot?.fields?.['目标组织']
  if (fields.shareMode === '共享目录') return '全组织可使用'
  if (Array.isArray(orgs) && orgs.length) return orgs.join('、')
  if (fields.shareMode === '指定人员' && Array.isArray(fields.targetAccounts) && fields.targetAccounts.length) return '指定人员：' + fields.targetAccounts.join('、')
  if (fields.shareMode) return '未规定分享范围'
  return '未采集'
}

function securityAuditRows(applications, sourceFilter, q) {
  const published = new Map()
  for (const app of applications) {
    const id = app.submission?.resourceId || app.resourceId
    if (app.ticketType === 'KB-02' && app.status === '已完成' && id) published.set(id, app)
  }
  const rows = []
  for (const app of applications) {
    if (!['KB-02', 'KB-03', 'KB-04'].includes(app.ticketType)) continue
    const source = app.snapshot?.fields?.['来源系统'] || app.submission?.fields?.sourceSystem || ''
    if (sourceFilter !== '全部' && source && source !== sourceFilter) continue
    const id = app.submission?.resourceId || app.resourceId || ''
    const datasetName = app.snapshot?.fields?.['知识库名称'] || app.submission?.fields?.name || id || '知识库'
    let scene = '上架审核'
    let scope = shareScope(app)
    if (app.ticketType === 'KB-03') {
      const publication = published.get(id)
      scope = publication ? shareScope(publication) : '未采集'
      const fields = publication?.submission?.fields ?? {}
      const orgs = fields.targetOrgs ?? fields.boundaryOrgs ?? []
      const accounts = fields.targetAccounts ?? []
      const open = !publication || fields.shareMode === '共享目录' || !fields.shareMode && !orgs.length && !accounts.length && publication
      const inside = open || orgs.includes(app.org) || accounts.includes(app.account) || publication?.account === app.account
      scene = publication && !inside ? '范围外使用申请' : publication ? '范围内使用申请' : '范围待核对'
    }
    const row = {
      scene,
      datasetName,
      applicant: app.account || '',
      org: app.org || '',
      keywordScan: keywordScan(app),
      subsystemScan: subsystemScan(app),
      shareScope: scope,
      status: app.status || '',
      ticketNo: app.ticketNo,
    }
    if (q && ![row.scene, row.datasetName, row.applicant, row.org, row.ticketNo, row.shareScope].some(value => value && value.toLowerCase().includes(q))) continue
    rows.push(row)
  }
  return rows.slice(0, 100)
}
