import assert from 'node:assert/strict'
import test from 'node:test'
import { notesForDirect } from '../notes-curl.ts'

const out = (s: string) => notesForDirect(s)
const H = `curl -sS -H @"$H"`

test('notes lines become curl for direct agents', () => {
  assert.equal(out('- Read: `speaker notes/a.md` > a.md'), `- Read: \`${H} "$SPEAKER_URL/notes/a.md"\` > a.md`)
  assert.equal(
    out('- Save: speaker PUT notes/<path>.md @a.md'),
    `- Save: ${H} -X PUT -H 'Content-Type: text/markdown' --data-binary @a.md "$SPEAKER_URL/notes/<path>.md"`,
  )
  assert.equal(
    out(`speaker POST homeassistant-todo/get_items?return_response '{"entity_id":"todo.<list>"}' | jq .`),
    `${H} -X POST -H 'Content-Type: application/json' --data-binary '{"entity_id":"todo.<list>"}' "$SPEAKER_URL/homeassistant-todo/get_items?return_response" | jq .`,
  )
  assert.equal(
    out('speaker -H "Content-Type: text/x-y" PUT a/b -d hi'),
    `${H} -H 'Content-Type: text/x-y' -X PUT --data-binary hi "$SPEAKER_URL/a/b"`,
  )
})

test('prose and non-commands are left alone', () => {
  const s = 'The speaker refuses a call. Ask the speaker for access.'
  assert.equal(out(s), s)
})
