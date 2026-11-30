// A profile may contain a stored name or an alias instead of the organization ID.
export function organizationLineage(org, organizations = []) {
  const lineage = new Set(org ? [org] : [])
  if (!org) return lineage
  const byId = new Map(organizations.map(node => [node.orgId ?? node.id, node]))
  const matches = organizations.filter(node => node.name === org || node.aliases?.includes(org))
  // A name shared by two branches cannot identify which ancestors to inherit.
  let node = byId.get(org) ?? (matches.length === 1 ? matches[0] : null)
  const visited = new Set()
  while (node && !visited.has(node)) {
    visited.add(node)
    for (const key of [node.orgId ?? node.id, node.name, ...(node.aliases ?? [])]) {
      if (key) lineage.add(key)
    }
    if (Number(node.level) === 1 || !node.parentId) break
    node = byId.get(node.parentId)
  }
  return lineage
}

export function matchesOrganization(orgs, lineage) {
  return Array.isArray(orgs) && orgs.some(org => lineage.has(org))
}
