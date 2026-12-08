// The HTTPS proxy: agents send HTTPS through it via HTTP CONNECT, authenticated by their speaker token. For a host
// covered by one of the agent's live `http` grants (matched by per-grant `proxyPlaceholder`), speaker terminates TLS
// with its CA, enforces `matchHttpCall()`, swaps the placeholder for the real credential in memory, and forwards to the
// real host. Unauthenticated requests carrying no placeholder pass through when the agent holds `site:<host>` (after
// verifying public DNS via BlockList). Built on Node's http, https, tls, net, and @peculiar/x509.
import { createPrivateKey, KeyObject } from 'node:crypto'
import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
  STATUS_CODES,
} from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction, type Socket } from 'node:net'
import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { z } from 'zod'
import { coversAny } from './grants.ts'
import { type HttpConfig, httpNeedsBody, matchHttpCall } from './kinds/http.ts'
import type { Approval, ResolvedAuth } from './kinds/types.ts'
import { say } from './messages.ts'

// `Proxy-Authorization: Basic base64(<user>:<token>)`; the user part is ignored, so the token is all after the first colon.
const basicPassword = z
  .string()
  .regex(/^Basic +\S+$/i)
  .transform((value) => Buffer.from(value.split(/ +/)[1], 'base64').toString('utf8'))
  .pipe(z.string().regex(/^[^:]*:.+$/s))
  .transform((pair) => pair.slice(pair.indexOf(':') + 1))

const { subtle } = globalThis.crypto
const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
const exportKey = (key: CryptoKey) => KeyObject.from(key).export({ type: 'pkcs8', format: 'pem' }) as string
const year = 365 * 86_400_000
const maxBufferedBody = 1_048_576

const privateIps = new BlockList()
privateIps.addSubnet('0.0.0.0', 8, 'ipv4')
privateIps.addSubnet('10.0.0.0', 8, 'ipv4')
privateIps.addSubnet('100.64.0.0', 10, 'ipv4')
privateIps.addSubnet('127.0.0.0', 8, 'ipv4')
privateIps.addSubnet('169.254.0.0', 16, 'ipv4')
privateIps.addSubnet('172.16.0.0', 12, 'ipv4')
privateIps.addSubnet('192.168.0.0', 16, 'ipv4')
privateIps.addSubnet('224.0.0.0', 4, 'ipv4')
privateIps.addSubnet('240.0.0.0', 4, 'ipv4')
privateIps.addAddress('::', 'ipv6')
privateIps.addAddress('::1', 'ipv6')
privateIps.addSubnet('fc00::', 7, 'ipv6')
privateIps.addSubnet('fe80::', 10, 'ipv6')
privateIps.addSubnet('ff00::', 8, 'ipv6')

const isBlockedIp = (ip: string): boolean => {
  const norm = ip.replace(/^::ffff:/i, '')
  const family = isIP(norm)
  return !family || privateIps.check(norm, family === 6 ? 'ipv6' : 'ipv4')
}

async function resolvePublicAddrs(host: string): Promise<LookupAddress[] | undefined> {
  const family = isIP(host)
  if (family) return isBlockedIp(host) ? undefined : [{ address: host, family }]
  const addrs = await lookup(host, { all: true })
  if (!addrs.length || addrs.some((a) => isBlockedIp(a.address))) return undefined
  return addrs
}

export type Ca = { cert: string; key: string }
export type ProxyGrant = {
  approval: Approval
  cfg: HttpConfig
  hosts: string[]
  placeholder: string
  headerName?: string
  resolveAuth: () => Promise<ResolvedAuth>
  readOnlyTools: (body?: unknown) => Promise<ReadonlySet<string> | undefined>
}

export class Refusal extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type ProxyHooks = {
  authenticate(token: string, source: string | undefined): { agent: string }
  grants(agent: string): ProxyGrant[]
  allowsSite(agent: string, host: string): boolean
  ca(): Promise<Ca>
  log(event: string, fields: Record<string, unknown>): void
  onGrantUsed?(approval: Approval, agentId: string): void
}

export async function createCa(): Promise<Ca> {
  const keys = await subtle.generateKey(algorithm, true, ['sign', 'verify'])
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: '01',
    name: 'CN=Speaker secrets proxy CA',
    notBefore: new Date(Date.now() - 3600_000),
    notAfter: new Date(Date.now() + 10 * year),
    signingAlgorithm: algorithm,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
    ],
  })
  return { cert: cert.toString('pem'), key: exportKey(keys.privateKey) }
}

export const hopAndOverrideHeaders = new Set([
  'connection',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'trailers',
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
])

function cleanHeaders(incoming: IncomingMessage['headers'], hostHeader: string): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...incoming, host: hostHeader }
  const conn = typeof incoming.connection === 'string' ? incoming.connection : ''
  for (const name of conn
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean))
    delete headers[name]
  for (const name of hopAndOverrideHeaders) delete headers[name]
  return headers
}

function extractAuthTokens(auth?: string): string[] {
  if (!auth) return []
  const bearer = /^Bearer\s+(\S+)$/i.exec(auth)?.[1]
  if (bearer) return [bearer]
  const basic = /^Basic\s+(\S+)$/i.exec(auth)?.[1]
  if (!basic) return []
  const decoded = Buffer.from(basic, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon === -1) return [decoded]
  return [decoded.slice(colon + 1), decoded.slice(0, colon)].filter(Boolean)
}

function matchesGrant(reqHeaders: IncomingMessage['headers'], grant: ProxyGrant): boolean {
  const authHeader = typeof reqHeaders.authorization === 'string' ? reqHeaders.authorization : undefined
  if (extractAuthTokens(authHeader).includes(grant.placeholder)) return true
  if (grant.headerName) {
    const val = reqHeaders[grant.headerName]
    if (typeof val === 'string') {
      const prefix = grant.cfg.auth.type === 'header' ? grant.cfg.auth.prefix : ''
      if (val === grant.placeholder || (prefix && val === `${prefix}${grant.placeholder}`)) return true
    }
  }
  return false
}

const spkTokenRe = /\bspk_[0-9a-f]{32}\b/
function hasSpeakerPlaceholder(reqHeaders: IncomingMessage['headers']): boolean {
  const authHeader = typeof reqHeaders.authorization === 'string' ? reqHeaders.authorization : undefined
  if (extractAuthTokens(authHeader).some((t) => t.startsWith('spk_'))) return true
  return Object.values(reqHeaders).some((v) =>
    Array.isArray(v) ? v.some((x) => spkTokenRe.test(x)) : typeof v === 'string' && spkTokenRe.test(v),
  )
}

const swapInAuth = (value: string, placeholder: string, secret: string) => {
  const basic = /^Basic +(\S+)$/i.exec(value)?.[1]
  return basic === undefined
    ? value.replaceAll(placeholder, secret)
    : `Basic ${Buffer.from(Buffer.from(basic, 'base64').toString('utf8').replaceAll(placeholder, secret)).toString('base64')}`
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > maxBufferedBody) throw new Refusal(413, say('mcp_too_large'))
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

const refuse = (socket: Socket, status: number, message: string) =>
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(message) + 1}\r\nconnection: close\r\n${
      status === 407 ? 'proxy-authenticate: Basic realm="speaker"\r\n' : ''
    }\r\n${message}\n`,
  )

export function createProxy(hooks: ProxyHooks): Server {
  let signer: Promise<{ ca: x509.X509Certificate; key: CryptoKey }> | undefined
  const leaves = new Map<string, Promise<{ key: string; cert: string }>>()
  const leaf = (host: string) => {
    let made = leaves.get(host)
    if (!made) {
      made = (async () => {
        signer ??= hooks.ca().then(({ cert, key }) => ({
          ca: new x509.X509Certificate(cert),
          key: createPrivateKey(key).toCryptoKey(algorithm, false, ['sign']) as CryptoKey,
        }))
        const { ca, key } = await signer.catch((error) => {
          signer = undefined
          throw error
        })
        const keys = await subtle.generateKey(algorithm, true, ['sign', 'verify'])
        const cert = await x509.X509CertificateGenerator.create({
          serialNumber: Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex'),
          subject: `CN=${host}`,
          issuer: ca.subject,
          notBefore: new Date(Date.now() - 3600_000),
          notAfter: new Date(Date.now() + year),
          signingAlgorithm: algorithm,
          signingKey: key,
          publicKey: keys.publicKey,
          extensions: [
            new x509.BasicConstraintsExtension(false, undefined, true),
            new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
            new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
            new x509.SubjectAlternativeNameExtension([{ type: isIP(host) ? 'ip' : 'dns', value: host }]),
          ],
        })
        return { key: exportKey(keys.privateKey), cert: cert.toString('pem') }
      })()
      leaves.set(host, made)
      made.catch(() => leaves.delete(host))
    }
    return made
  }

  const tunnelHandler =
    (agent: string, host: string, port: string) => async (req: IncomingMessage, res: ServerResponse) => {
      const rawUrl = req.url ?? '/'
      const qIdx = rawUrl.indexOf('?')
      const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
      const query = Object.fromEntries(new URLSearchParams(qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)).entries())
      const method = (req.method ?? 'GET').toUpperCase()
      const answer = (status: number, message: string, event = 'secret_proxy') => {
        hooks.log(event, { agent, host, method, path: rawPath, status, reason: message })
        res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' }).end(`${message}\n`)
      }
      const answerJson = (status: number, body: Record<string, unknown>, event = 'secret_proxy_refused') => {
        hooks.log(event, { agent, host, method, path: rawPath, status, ...body })
        res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(body))
      }

      const forward = (path: string, headers: OutgoingHttpHeaders, buffered?: Buffer, pinned?: LookupAddress[]) => {
        const pinnedLookup: LookupFunction | undefined = pinned
          ? (_hostname, opts, cb) => {
              if (opts.all) cb(null, pinned)
              else cb(null, pinned[0].address, pinned[0].family)
            }
          : undefined
        const upstream = httpsRequest(
          {
            host,
            port: Number(port),
            method,
            path,
            headers,
            servername: isIP(host) ? undefined : host,
            ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
          },
          (reply) => {
            hooks.log('secret_proxy', { agent, host, method, path: rawPath, status: reply.statusCode })
            const { connection, 'keep-alive': _, ...replyHeaders } = reply.headers
            res.writeHead(reply.statusCode ?? 502, replyHeaders)
            reply.pipe(res)
          },
        )
        upstream.on('error', (error) => {
          if (res.headersSent) return void res.destroy()
          hooks.log('secret_proxy_upstream_failed', { agent, host, error: error.message })
          answer(502, say('proxy_unreachable', { host, why: error.message }))
        })
        res.on('close', () => upstream.destroy())
        if (buffered !== undefined) upstream.end(buffered)
        else req.pipe(upstream)
      }

      try {
        const liveGrants = hooks.grants(agent).filter((g) => coversAny(g.hosts, host))
        const matched = liveGrants.find((g) => matchesGrant(req.headers, g))
        const hostHeader = port === '443' ? host : `${host}:${port}`
        const headers = cleanHeaders(req.headers, hostHeader)

        if (!matched) {
          if (hasSpeakerPlaceholder(req.headers))
            return answer(403, say('proxy_access_ended', { host }), 'secret_proxy_refused')
          if (!hooks.allowsSite(agent, host))
            return answer(
              403,
              say(liveGrants.length ? 'proxy_no_grant' : 'proxy_access_ended', { host }),
              'secret_proxy_refused',
            )
          const addrs = await resolvePublicAddrs(host).catch(() => undefined)
          if (!addrs) return answer(403, say('proxy_no_grant', { host }), 'secret_proxy_refused')
          return forward(rawUrl, headers, undefined, addrs)
        }

        let buffered: Buffer | undefined
        let jsonBody: unknown
        if (httpNeedsBody(matched.cfg, matched.approval)) {
          if (req.headers['content-encoding']) return answerJson(403, { error: 'denied', message: say('encoded_body') })
          buffered = await readBody(req)
          if (buffered.length) {
            try {
              jsonBody = JSON.parse(buffered.toString('utf8'))
            } catch {
              jsonBody = undefined
            }
          }
        }

        const auth = await matched.resolveAuth()
        const mcpReadOnlyTools = matched.cfg.mcp ? await matched.readOnlyTools(jsonBody) : undefined
        const result = matchHttpCall(
          matched.cfg,
          matched.approval,
          {
            method,
            host,
            path: rawPath,
            query,
            ...(buffered !== undefined ? { body: { json: jsonBody } } : {}),
            mcp: matched.cfg.mcp,
            mcpReadOnlyTools,
          },
          { nativelyScoped: auth.nativelyScoped },
        )
        if (!result.ok) {
          return answerJson(403, {
            error: 'denied',
            held: matched.approval.grant,
            ...(result.failed ? { failed: result.failed } : {}),
            ...(result.need ? { need: result.need } : {}),
            ...(result.hint ? { hint: result.hint } : {}),
          })
        }

        if (!result.ambient && matched.approval.remaining !== undefined) matched.approval.remaining--
        hooks.onGrantUsed?.(matched.approval, agent)

        const targetUrl = new URL(rawUrl, `https://${hostHeader}`)
        const authHeaders = new Headers()
        auth.apply(authHeaders, targetUrl)
        if (matched.headerName) delete headers[matched.headerName]
        const authHadPlaceholder =
          typeof headers.authorization === 'string' &&
          extractAuthTokens(headers.authorization).includes(matched.placeholder)
        if (authHadPlaceholder && auth.proxySecret && matched.cfg.auth.type !== 'header') {
          headers.authorization = swapInAuth(headers.authorization as string, matched.placeholder, auth.proxySecret)
        } else {
          if (authHadPlaceholder) delete headers.authorization
          for (const [k, v] of authHeaders.entries()) headers[k] = v
        }
        const outPath = `${targetUrl.pathname}${targetUrl.search}`
        if (buffered !== undefined) delete headers['transfer-encoding']
        forward(outPath, headers, buffered)
      } catch (error) {
        if (error instanceof Refusal) return answer(error.status, error.message, 'secret_proxy_refused')
        if (!res.headersSent) answer(502, say('proxy_failed', { why: (error as Error).message }))
      }
    }

  const proxy = createServer((_req, res) =>
    res.writeHead(405, { 'content-type': 'text/plain' }).end(`${say('proxy_connect_only')}\n`),
  )
  proxy.on('connect', async (req, socket: Socket, head) => {
    socket.on('error', () => undefined)
    let host = '',
      port = '',
      agent: string | undefined
    try {
      ;({ hostname: host, port } = new URL(`http://${req.url}`))
      host = host.replace(/^\[|\]$/g, '')
      port ||= '443'
      const token = basicPassword.safeParse(req.headers['proxy-authorization']).data
      if (!token) throw new Refusal(407, say('proxy_credentials'))
      ;({ agent } = hooks.authenticate(token, socket.remoteAddress?.replace(/^::ffff:/, '')))
      const hasHttp = hooks.grants(agent).some((g) => coversAny(g.hosts, host))
      const hasSite = hooks.allowsSite(agent, host)
      if (!hasHttp && !hasSite) throw new Refusal(403, say('proxy_no_grant', { host }))
      const { key, cert } = await leaf(host)
      const tunnel = createHttpsServer({ key, cert }, tunnelHandler(agent, host, port))
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) socket.unshift(head)
      tunnel.emit('connection', socket)
    } catch (error) {
      const refusal =
        error instanceof Refusal ? error : new Refusal(502, say('proxy_failed', { why: (error as Error).message }))
      hooks.log('secret_proxy_refused', { agent, host, status: refusal.status, reason: refusal.message })
      refuse(socket, refusal.status, refusal.message)
    }
  })
  return proxy
}
