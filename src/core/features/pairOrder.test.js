import { expect, it } from 'vitest'
import { runOrder } from './pairOrder.js'

const store = (...ids) => ids.map((id) => [id, { status: id.startsWith('!') ? 'error' : 'done' }])

it.each([
  // [name, the store, the run's list, the pairs in front at the first start, the order, pairs in front, pairs added]
  ['a first run', store(), ['a', 'b', 'c'], null, ['a', 'b', 'c'], 0],
  ['a continued run whose pairs ended out of order', store('c', 'a'), ['a', 'b', 'c'], 0, ['a', 'b', 'c'], 0],
  ['new photos: the list decides, not the age', store('a', 'c'), ['a', 'b', 'c', 'd'], null, ['a', 'b', 'c', 'd'], 0],
  ['pairs of no list of the run stay in front', store('x', 'y'), ['a', 'b'], null, ['x', 'y', 'a', 'b'], 2],
  ['and behind', store('x', 'b', 'y'), ['a', 'b'], null, ['x', 'a', 'b', 'y'], 1],
  ['a continued run that lost all its pairs', store('x', 'y'), ['a', 'b'], 1, ['x', 'a', 'b', 'y'], 1],
  ['a failed pair is not saved, so it does not count', store('!x', 'y', 'z'), ['a'], 1, ['!x', 'y', 'a', 'z'], 1],
  ['pairs that bridge repair added come last', store('b', 'n', 'x'), ['a', 'b'], 0, ['a', 'b', 'x', 'n'], 0, ['n']],
])('%s', (_name, entries, ids, before, order, inFront, added = []) => {
  expect(runOrder(entries, ids, before, added)).toEqual({ order, before: inFront })
})
