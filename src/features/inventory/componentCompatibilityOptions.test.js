import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { buildComponentOptions, componentOptionLabel, filterComponentOptions, toggleComponentId } from './componentCompatibilityOptions.js'

const catalog = [
  { id: 'id-y', code: 'TONER_Y', name: 'Toner Yellow', account_id: 'a' },
  { id: 'id-m', code: 'TONER_M', name: 'Toner Magenta', account_id: 'a' },
  { id: 'id-k', code: 'TONER_K', name: 'Toner Black', account_id: null },
  { id: 'id-c', code: 'TONER_C', name: 'Toner Cyan', account_id: 'a' },
]

test('options carry the canonical id, sorted by readable name', () => {
  const options = buildComponentOptions(catalog)
  assert.deepEqual(options.map((o) => o.id), ['id-k', 'id-c', 'id-m', 'id-y'])
  assert.equal(options.find((o) => o.id === 'id-m').title, 'Toner Magenta')
  assert.equal(options.find((o) => o.id === 'id-m').code, 'TONER_M')
})

test('a name identical to the code is shown once, never "CODE · CODE"', () => {
  assert.deepEqual(componentOptionLabel({ name: 'TONER_M', code: 'TONER_M' }), { title: 'TONER_M', code: '' })
  assert.deepEqual(componentOptionLabel({ name: '', code: 'TONER_M' }), { title: 'TONER_M', code: '' })
})

test('rows that would read identically get a scope hint but keep distinct ids', () => {
  const options = buildComponentOptions([{ id: 'g', code: 'TONER_M', name: 'TONER_M', account_id: null }, { id: 'o', code: 'TONER_M', name: 'TONER_M', account_id: 'a' }])
  assert.deepEqual(options.map((o) => [o.id, o.hint]).sort(), [['g', 'Global'], ['o', 'Account']])
})

test('selecting Magenta never selects Yellow; multiple selections and removal affect only the intended id', () => {
  let selected = toggleComponentId([], 'id-m')
  assert.deepEqual(selected, ['id-m'])
  selected = toggleComponentId(selected, 'id-c')
  assert.deepEqual(selected, ['id-m', 'id-c'])
  selected = toggleComponentId(selected, 'id-m')
  assert.deepEqual(selected, ['id-c'])
})

test('search filters by name or code only', () => {
  const options = buildComponentOptions(catalog)
  assert.deepEqual(filterComponentOptions(options, 'magenta').map((o) => o.id), ['id-m'])
  assert.deepEqual(filterComponentOptions(options, 'toner_y').map((o) => o.id), ['id-y'])
  assert.equal(filterComponentOptions(options, '').length, 4)
})

const picker = fs.readFileSync(new URL('./ComponentCompatibilityPicker.jsx', import.meta.url), 'utf8')
const dialogs = fs.readFileSync(new URL('./InventoryDialogs.jsx', import.meta.url), 'utf8')
const css = fs.readFileSync(new URL('../../App.css', import.meta.url), 'utf8')

test('picker binds each checkbox to its label by id, keys rows by canonical id and avoids the generic form-field input rule', () => {
  assert.match(picker, /htmlFor=\{inputId\}/)
  assert.match(picker, /<input id=\{inputId\} type="checkbox"/)
  assert.match(picker, /key=\{option\.id\}/)
  assert.match(picker, /onChange=\{\(\) => onChange\(toggleComponentId\(selectedIds, option\.id\)\)\}/)
  assert.doesNotMatch(picker, /form-field/)
})

test('checkbox is sized explicitly to ~18px and the dialog saves the selected ids', () => {
  assert.match(css, /\.compat-option input\[type="checkbox"\] \{[^}]*width: 18px; height: 18px/)
  assert.match(dialogs, /<ComponentCompatibilityPicker components=\{components\} selectedIds=\{draft\.value\.compatibleComponentIds/)
  assert.match(dialogs, /compatibilities\.filter\(\(row\) => row\.inventory_item_id === item\.id\)\.map\(\(row\) => row\.component_id\)/)
})
