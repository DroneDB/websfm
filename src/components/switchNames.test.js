import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { parse } from '@vue/compiler-sfc'

// A switch reads "Enabled" beside its box, which names no setting: a screen reader needs
// the setting's name, and a click on that name should turn the switch. So a switch with
// the common word has either an aria-label of its own (a step's switch, named by its
// step) or an id that the label of its SettingsField points to. Such an id is written
// once in all components, as dialogs can share a page.
const FILES = execFileSync('git', ['ls-files', '-co', '--exclude-standard', 'src/*.vue'], { encoding: 'utf8' })
  .trim()
  .split('\n')

const ELEMENT = 1,
  INTERPOLATION = 5,
  ATTRIBUTE = 6,
  DIRECTIVE = 7
const COMMON = 'common.enabled'

// An attribute as written: `x="a"` → 'a', `:x="b"` → ':b', absent → null.
function attr(node, name) {
  for (const p of node?.props ?? []) {
    if (p.type === ATTRIBUTE && p.name === name) return p.value?.content ?? ''
    if (p.type === DIRECTIVE && p.name === 'bind' && p.arg?.content === name) return `:${p.exp?.content}`
  }
  return null
}

// `label-for="a"` points at `id="a"`, `:label-for="b"` at `:id="b"`.
function namedByField(input, field) {
  const id = attr(input, 'id')
  if (!id || attr(field, 'label-for') !== id) return false
  const slot = (c) => c.props?.some((p) => p.name === 'slot' && p.arg?.content === 'label')
  return attr(field, 'label') !== null || field.children.some(slot)
}

const checkboxIn = (node) =>
  node?.tag === 'input' && attr(node, 'type') === 'checkbox'
    ? node
    : (node?.children ?? []).map(checkboxIn).find(Boolean)

describe('switches', () => {
  it("carry their setting's name, not only the common word", () => {
    const ids = new Map() // static id → how often the components write it
    const switches = []
    for (const file of FILES) {
      const ast = parse(readFileSync(file, 'utf8'), { filename: file }).descriptor.template?.ast
      const walk = (node, above) => {
        if (node.type === ELEMENT) {
          const id = attr(node, 'id')
          if (id && !id.startsWith(':')) ids.set(id, (ids.get(id) ?? 0) + 1)
        }
        if (node.type === INTERPOLATION && node.content.content.includes(COMMON)) {
          const outer = (tag) => above.findLast((a) => a.tag === tag)
          const input = checkboxIn(outer('label'))
          switches.push({ at: `${file}:${node.loc.start.line}`, input, field: outer('SettingsField') })
        }
        for (const child of node.children ?? []) walk(child, [...above, node])
      }
      if (ast) walk(ast, [])
    }

    const unnamed = switches.filter(({ input, field }) => {
      const label = attr(input, 'aria-label')
      if (label) return label.includes(COMMON)
      return !namedByField(input, field) || ids.get(attr(input, 'id')) > 1
    })
    expect(switches.length).toBeGreaterThan(0)
    expect(unnamed.map((s) => s.at)).toEqual([])
  })
})
