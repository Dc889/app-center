import {matchesOrganization, organizationLineage} from '../../../runtime/organization-lineage.mjs'

const publicationTypes = {plugin: 'PLG-01', mcp: 'MCP-01', skill: 'SKL-01'}

// Plugin and MCP catalog rows do not store the scope. The original approved
// ticket also supplies it for entries published before hierarchy support.
export function catalogVisibility(kind, identity, organizations, applications) {
  const lineage = organizationLineage(identity.org, organizations)
  const publications = new Map()
  for (const row of applications) {
    if (row.ticketType !== publicationTypes[kind]) continue
    const id = row.catalogId ?? row.command?.resourceId ?? row.submission?.resourceId
    const previous = publications.get(id)
    if (!previous || (row.effectOrder ?? 0) > (previous.effectOrder ?? 0) ||
        (row.effectOrder ?? 0) === (previous.effectOrder ?? 0) && row.status === '已完成') publications.set(id, row)
  }
  return resourceId => {
    const row = publications.get(resourceId)
    if (!row) return true // Existing catalog entries without a platform publication retain their upstream visibility.
    if (row.status !== '已完成' && row.execution?.status !== 'succeeded') return false
    const approved = row.approvedFields ?? {}
    const fields = row.submission?.fields ?? {}
    if (kind === 'mcp') return matchesOrganization(row.policy?.boundaryOrgs ?? approved['组织边界'] ?? fields.boundaryOrgs, lineage)
    if (kind === 'plugin') {
      return (approved['公开方式'] ?? fields.accessMode) !== '受限安装' ||
        matchesOrganization(approved['可见组织'] ?? fields.visibleOrgs, lineage)
    }
    const scope = approved['公开方式'] ?? fields.scope
    if (scope === '指定人员') return (approved['目标人员'] ?? fields.targetAccounts ?? []).includes(identity.account)
    return scope !== '指定组织' || matchesOrganization(approved['目标组织'] ?? fields.targetOrgs, lineage)
  }
}
