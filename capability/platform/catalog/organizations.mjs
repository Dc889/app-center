export async function fetchOrgItems(clients) {
  if (!clients?.management) return []
  try {
    const res = await clients.management('/organizations')
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data?.items) ? data.items : []
  } catch {
    return []
  }
}
