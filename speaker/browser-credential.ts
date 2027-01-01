// agent-browser credential provider. The broker creates a private socket for this login only.
import { connect } from 'node:net'
import { json } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'

const { type, request } = (await json(process.stdin)) as { type: string; request: { itemRef: string } }
if (type !== 'credential.resolve') process.exit(1)
await pipeline(connect(request.itemRef), process.stdout)
