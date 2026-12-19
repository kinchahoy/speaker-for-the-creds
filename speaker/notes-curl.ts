// Resource notes are written once as `speaker <service>/<path>` lines (the in-VM command).
// An agent that calls speaker directly gets each such line as the equivalent curl.
const types: Record<string, string> = {
  md: 'text/markdown',
  txt: 'text/plain',
  json: 'application/json',
  html: 'text/html',
  csv: 'text/csv',
}
const word = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`)
const unquote = (token: string) => token.replace(/'([^']*)'|"([^"]*)"/g, (_, a, b) => a ?? b)

function toCurl(line: string): string | undefined {
  const tokens = (line.match(/(?:[^\s'"]|'[^']*'|"[^"]*")+/g) ?? []).map(unquote)
  const headers: string[] = []
  const rest: string[] = []
  let body: string | undefined
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t === '--all') continue
    if (t === '-H') headers.push(tokens[++i] ?? '')
    else if (t === '-d' || t === '--data-binary') body = tokens[++i]
    else rest.push(t)
  }
  const method = /^(GET|POST|PUT|PATCH|DELETE)$/.test(rest[0] ?? '') ? rest.shift() : undefined
  const target = rest.shift()
  if (!target || !/^[\w.<>-]+\/./.test(target)) return undefined
  if (rest.length > 1 || (rest.length === 1 && body !== undefined)) return undefined
  body ??= rest[0]
  const args = ['curl -sS -H @"$H"', ...headers.map((h) => `-H ${word(h)}`)]
  if (method && method !== 'GET') args.push(`-X ${method}`)
  if (body !== undefined) {
    if (!headers.some((h) => /^content-type:/i.test(h)))
      args.push(
        `-H 'Content-Type: ${(body.startsWith('@') && types[body.split('.').pop()!.toLowerCase()]) || 'application/json'}'`,
      )
    args.push(`--data-binary ${word(body)}`)
  }
  return `${args.join(' ')} "$SPEAKER_URL/${target.replace(/^\//, '')}"`
}

/** Rewrites every `speaker …` command in the text (in backticks or running to a `>`, `|`, `;` or line end); other text is left alone. */
export const notesForDirect = (notes: string) =>
  notes.replace(/\bspeaker[ \t]+((?:<[^>\s]*>|'[^']*'|"[^"]*"|[^`>|;'"\n])+)/g, (all, command: string) => {
    const curl = toCurl(command.trimEnd())
    return curl ? curl + (command.endsWith(' ') ? ' ' : '') : all
  })
