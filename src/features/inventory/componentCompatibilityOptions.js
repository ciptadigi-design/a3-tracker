// Presentation helpers for the "Compatible components" picker. Selection is always keyed by the
// canonical catalog id; nothing here infers compatibility from names or codes.

const clean = (value) => String(value ?? '').trim()

// Primary label = human name when it adds information, otherwise the code once (never "CODE · CODE").
export function componentOptionLabel(component) {
  const name = clean(component?.name)
  const code = clean(component?.code)
  const sameAsCode = name.toLowerCase() === code.toLowerCase()
  return { title: name || code, code: name && code && !sameAsCode ? code : '' }
}

// Builds sorted, de-ambiguated options. Two catalog rows that would read identically get a scope
// suffix (Global / Account) so a manager can tell them apart; ids stay distinct either way.
export function buildComponentOptions(components = []) {
  const options = components.map((component) => ({ id: component.id, ...componentOptionLabel(component), scope: component.account_id ? 'Account' : 'Global' }))
  const seen = new Map()
  for (const option of options) { const key = `${option.title}|${option.code}`.toLowerCase(); seen.set(key, (seen.get(key) ?? 0) + 1) }
  return options
    .map((option) => (seen.get(`${option.title}|${option.code}`.toLowerCase()) > 1 ? { ...option, hint: option.scope } : option))
    .sort((a, b) => a.title.localeCompare(b.title) || a.code.localeCompare(b.code))
}

export function filterComponentOptions(options, query) {
  const needle = clean(query).toLowerCase()
  return needle ? options.filter((o) => `${o.title} ${o.code}`.toLowerCase().includes(needle)) : options
}

// Toggling one id never touches any other id.
export function toggleComponentId(selected = [], id) {
  return selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id]
}
