// Every text speaker sends an agent is a part of messages.md.
import { readFileSync } from 'node:fs'
import { Liquid } from 'liquidjs'

const options = { strictVariables: true, strictFilters: true, greedy: false, jsTruthy: true, lenientIf: true }
const liquid = new Liquid(options)
const messages = liquid.parse(readFileSync(new URL('./messages.md', import.meta.url), 'utf8'))

export const say = (part: string, values: object = {}): string => {
  const text = liquid.renderSync(messages, { part, ...values }).trim()
  if (!text) throw new Error(`messages.md has no part "${part}"`)
  return text
}
