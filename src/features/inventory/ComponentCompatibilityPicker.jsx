import { useId, useMemo, useState } from 'react'
import { buildComponentOptions, filterComponentOptions, toggleComponentId } from './componentCompatibilityOptions.js'

const SEARCH_THRESHOLD = 8

export function ComponentCompatibilityPicker({ components, selectedIds, onChange }) {
  const baseId = useId()
  const [query, setQuery] = useState('')
  const options = useMemo(() => buildComponentOptions(components), [components])
  const visible = filterComponentOptions(options, query)
  return <fieldset className="compat-picker">
    <legend>Compatible components</legend>
    {options.length > SEARCH_THRESHOLD && <input type="search" className="compat-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search components" aria-label="Search components" />}
    <div className="compat-list">
      {visible.map((option) => {
        const inputId = `${baseId}-${option.id}`
        const checked = selectedIds.includes(option.id)
        return <label key={option.id} htmlFor={inputId} className={`compat-option${checked ? ' selected' : ''}`}>
          <input id={inputId} type="checkbox" checked={checked} onChange={() => onChange(toggleComponentId(selectedIds, option.id))} />
          <span className="compat-option-text"><strong>{option.title}</strong>{(option.code || option.hint) && <small>{[option.code, option.hint].filter(Boolean).join(' · ')}</small>}</span>
        </label>
      })}
      {!visible.length && <span className="compat-empty">No matching components.</span>}
    </div>
  </fieldset>
}
