// Web Push notifications for the /admin PWA (iOS 16.4+ Home Screen and desktop browsers). VAPID keys and device
// subscriptions live inside the encrypted vault in store.json, so endpoint credentials never sit in plain config.
import { HTTPException } from 'hono/http-exception'
import { generateVAPIDKeys, sendNotification } from 'web-push'
import { z } from 'zod'
import type { Engine } from './engine.ts'
import type { Feature } from './features.ts'
import type { PushSubscriptionRecord, Store } from './store.ts'

const pushSubscriptionSchema = z.object({
  endpoint: z.url(),
  keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
})

type PushPayload = { title: string; body: string; url: string; tag: string }

function requestAlert(card: ReturnType<Engine['cards']>[number]): PushPayload {
  const items = card.items.map((item) => item.item).join(', ')
  return {
    title: `${card.who.label} asks for access`,
    body: card.reason ? `${items} — ${card.reason}` : items,
    url: `/admin?request=${card.id}#request-${card.id}`,
    tag: `speaker-${card.id}`,
  }
}

const vapidSubject = (publicUrl: string) =>
  publicUrl.startsWith('https://') ? publicUrl : 'mailto:owner@speaker.local'

async function vapidKeys(store: Store) {
  if (!store.vault.vapid) {
    store.vault.vapid = generateVAPIDKeys()
    await store.save()
  }
  return store.vault.vapid
}

async function addSubscription(store: Store, sub: PushSubscriptionRecord) {
  const list = store.vault.pushSubscriptions ?? []
  const next = list.filter((s) => s.endpoint !== sub.endpoint)
  next.push(sub)
  store.vault.pushSubscriptions = next
  await store.save()
}

async function removeSubscription(store: Store, endpoint: string) {
  const list = store.vault.pushSubscriptions
  if (!list?.length) return
  const next = list.filter((s) => s.endpoint !== endpoint)
  if (next.length === list.length) return
  store.vault.pushSubscriptions = next
  await store.save()
}

async function sendPush(
  store: Store,
  publicUrl: string,
  payload: PushPayload,
  onError: (endpoint: string, error: string) => void,
) {
  const subs = store.vault.pushSubscriptions
  if (!subs?.length) return
  const { publicKey, privateKey } = await vapidKeys(store)
  const options = {
    vapidDetails: { subject: vapidSubject(publicUrl), publicKey, privateKey },
    urgency: 'high' as const,
    TTL: 300,
  }
  const body = JSON.stringify(payload)
  const expired = new Set<string>()
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await sendNotification(sub, body, options)
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode
        if (status === 404 || status === 410) expired.add(sub.endpoint)
        else onError(sub.endpoint, error instanceof Error ? error.message : String(error))
      }
    }),
  )
  if (expired.size) {
    store.vault.pushSubscriptions = (store.vault.pushSubscriptions ?? []).filter((s) => !expired.has(s.endpoint))
    await store.save()
  }
}

export function createPush(env: {
  enabled(): boolean
  publicUrl: string
  unlocked(): Store
  store(): Store | undefined
  cards(): ReturnType<Engine['cards']>
  audit(event: string, fields?: Record<string, unknown>): void
}): Feature {
  const failed = (endpoint: string, error: string) => env.audit('push_failed', { endpoint, error })
  const notify = (payload: PushPayload) => {
    const store = env.store()
    if (!env.enabled() || !store?.vault.pushSubscriptions?.length) return
    void sendPush(store, env.publicUrl, payload, failed).catch((error) =>
      env.audit('push_failed', { error: String(error) }),
    )
  }
  const request = (id: string) => {
    const card = env.cards().find((item) => item.id === id)
    if (card) notify(requestAlert(card))
  }
  return {
    hooks: {
      'request:created': request,
      'run:failed': ({ label, reason }) =>
        notify({
          title: `Scheduled run failed · ${label}`,
          body: reason,
          url: '/admin/log?type=scheduled_run_failed',
          tag: `speaker-run-${label}`,
        }),
      unlocked: () => {
        for (const card of env.cards()) notify(requestAlert(card))
      },
    },
    adminRoutes(admin) {
      admin.use('/push/*', (c, next) => (env.enabled() ? next() : Promise.resolve(c.notFound())))
      admin.get('/push/key', async (c) => {
        const { publicKey } = await vapidKeys(env.unlocked())
        return c.json({ publicKey, count: env.store()?.vault.pushSubscriptions?.length ?? 0 })
      })
      admin.post('/push/subscribe', async (c) => {
        await addSubscription(env.unlocked(), pushSubscriptionSchema.parse(await c.req.json()))
        env.audit('push_subscribed')
        return c.body(null, 204)
      })
      admin.post('/push/unsubscribe', async (c) => {
        const { endpoint } = z.object({ endpoint: z.url() }).parse(await c.req.json())
        await removeSubscription(env.unlocked(), endpoint)
        env.audit('push_unsubscribed')
        return c.body(null, 204)
      })
      admin.post('/push/test', async (c) => {
        const store = env.unlocked()
        if (!store.vault.pushSubscriptions?.length) throw new HTTPException(409, { message: 'No push devices enabled' })
        const errors: string[] = []
        const payload = {
          title: 'Speaker test notification',
          body: 'Push notifications are working on this device.',
          url: '/admin',
          tag: 'speaker-test',
        }
        await sendPush(store, env.publicUrl, payload, (endpoint, error) => {
          errors.push(error)
          failed(endpoint, error)
        })
        if (errors.length) throw new HTTPException(502, { message: `Push failed: ${errors[0]}` })
        env.audit('push_tested')
        return c.body(null, 204)
      })
    },
  }
}
