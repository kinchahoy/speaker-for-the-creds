import { readFileSync, writeFileSync } from 'node:fs'

// First match wins. Keep cross-cutting files together instead of guessing percentages.
const areas = {
  Tests: /\/test\/|\.test\.ts$/,
  'Runtime instructions': /\.md$/,
  'Developer tools': /^tools\//,
  'Setup, packs and Speaker image': /^speaker\/Dockerfile$|(^|\/)(init|packs)\.ts$/,
  Herdr: /^herdr\/|\/plugins\/herdr\.ts$/,
  'Admin, web UI and alerts': /^speaker\/(admin|ui|push)\.ts$/,
  'Castle animations': /^speaker\/castle/,
  'Browser sessions and sign-in': /\/browser[^/]*\.ts$/,
  'HTTP, MCP and provider authentication': /^speaker\/(proxy|http-|kinds\/http)/,
  'SSH, SFTP and shared folders': /\/(jump|sshkey|sftp-relay)\.ts$|^plugins\/local-shared-folder\//,
  'Vault and secret release': /^speaker\/(store|unlock|kinds\/secret)/,
  'Grants and host connections': /\/(engine|grants|host-link|host-kinds|speaker)\.ts$/,
  'Agent API and catalog': /^speaker\/(api|catalog|messages|notes-curl|kinds\/agent-routes|speaker-creds\/)/,
  'Shared Speaker code': /^speaker\/(core|features|lifecycle|server|kinds\/(index|types))\.ts$/,
  'Model providers': /^bottle\/src\/plugins\/(hosted-models|local-)/,
  'Guest image and Pi': /^bottle\/(guest\/|src\/pi\.ts)/,
  'VM isolation and networking': /^bottle\/src\/sandbox\.ts$/,
  'Agent runs, schedules and events': /^bottle\/src\/(agents|standing|plugins\/(transcript-export|home-assistant-events))\.ts$/,
  'Bottle CLI and service': /^bottle\/src\/(cli|config|plugin|server)\.ts$/,
}

const source = /\.(ts|m?js|sh)$|\/Dockerfile$|^bottle\/guest\/rootfs\/usr\/local\/bin\/|^plugins\/[^/]+\/start$/
const instructions =
  /^(speaker\/(messages|speaker-creds\/SKILL)|bottle\/(prompts|guest\/locally-available-tools)|packs\/[^/]+\/agents\/[^/]+)\.md$/
const counts = readFileSync(0, 'utf8')
const groups = new Map()
for (const [, file, count] of counts.matchAll(/([^\0]+)\0(\d+)\n/g)) {
  if (!source.test(file) && !instructions.test(file)) continue
  const name = Object.keys(areas).find((key) => areas[key].test(file)) ?? 'Unclassified'
  const row = groups.get(name) ?? { name, lines: 0, files: [] }
  row.lines += Number(count)
  row.files.push(`[${file}](${file}) (${count})`)
  groups.set(name, row)
}

const rows = [...groups.values()].sort((a, b) => b.lines - a.lines)
const support = ['Tests', 'Runtime instructions', 'Developer tools']
const app = rows.filter((r) => !support.includes(r.name))
if (!app.length) throw Error('No tracked source files found. Run mise run feature-cost from the repository.')
const total = app.reduce((sum, r) => sum + r.lines, 0)
const report = [
  '# Feature cost',
  '',
  'Run `mise run feature-cost` to refresh. Counts include nonblank lines in tracked TypeScript, JavaScript, shell scripts and Dockerfiles, including comments and local edits. Each file counts once under its primary purpose. Configuration, dependencies and ordinary docs are excluded. See the [file rules](tools/feature-cost.mjs).',
  '',
  '| Feature | Files | Lines | Share of code |',
  '| --- | ---: | ---: | ---: |',
]
for (const r of app)
  report.push(`| ${r.name} | ${r.files.length} | ${r.lines} | ${((100 * r.lines) / total).toFixed(1)}% |`)
report.push(
  `| **Application total** | **${app.reduce((n, r) => n + r.files.length, 0)}** | **${total}** | **100%** |`,
  '',
  '## Outside the application total',
  '',
)
for (const r of rows.filter((r) => support.includes(r.name)))
  report.push(`- ${r.name} — ${r.lines} lines in ${r.files.length} ${r.files.length === 1 ? 'file' : 'files'}`)
report.push('', '<details><summary>Files by area</summary>', '')
for (const r of rows) report.push(`- **${r.name}** — ${r.files.join(', ')}`)
writeFileSync('FEATURE-COST.md', [...report, '', '</details>', ''].join('\n'))
