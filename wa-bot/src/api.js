import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { config, normalizePhone } from './config.js'
import * as store from './db.js'
import { kick } from './queue.js'
import { wa } from './whatsapp.js'
import { newMediaPath } from './handlers.js'
import { extensionFor } from './parse.js'
import { checkApiKey } from './settings.js'

/**
 * External API so other systems can post to groups automatically.
 *
 *   Authorization: Bearer <key>      (the key is created in the website: חיבור > הגדרות)
 *
 *   GET    /api/v1/groups            -> [{ id, name }]
 *   POST   /api/v1/posts             -> create a post (JSON or multipart), sent now or at sendAt
 *   GET    /api/v1/posts/:id         -> status of a post
 *   DELETE /api/v1/posts/:id         -> cancel what hasn't been sent yet
 *   GET    /api/v1/replies?since=<id> -> what the owner wrote in the groups the API posts to, newest last:
 *                                       [{ id, group: {id, name}, text, postId, at }]  (postId: the post it answers)
 *
 *   Edit clients: customers whose videos are kept for editing (they get "received", nothing is posted)
 *   GET    /api/v1/edit-clients      -> [{ phone, name, active }]
 *   POST   /api/v1/edit-clients      -> { phone, name } adds one
 *   DELETE /api/v1/edit-clients/:phone
 *   GET    /api/v1/uploads?since=<id> -> the videos they sent: [{ id, phone, name, caption, size, seconds, at }]
 *   GET    /api/v1/uploads/:id/file  -> the video itself
 *   DELETE /api/v1/uploads/:id       -> taken: the bot deletes its copy
 *
 * Errors are JSON: { "error": "..." } with a 4xx/5xx status.
 */

const API_CUSTOMER = 'api'

export async function handleApi(req, res, url, { send, readJson, parseMultipart, createPost, HttpError }) {
  const auth = String(req.headers.authorization || '')
  const key = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : req.headers['x-api-key']
  if (!checkApiKey(key)) return send(res, 401, { error: 'invalid or missing API key' })

  const p = url.pathname.replace(/\/+$/, '')
  const postId = /^\/api\/v1\/posts\/(\d+)$/.exec(p)?.[1]

  // connection health, so whoever runs the bot can check it from outside
  if (req.method === 'GET' && p === '/api/v1/status') {
    return send(res, 200, {
      state: wa.state,
      connected: wa.connected,
      me: wa.me?.id?.split(':')[0] || null,
      connectedSince: wa.connected && wa.openedAt ? new Date(wa.openedAt).toISOString() : null,
      lastClose: wa.lastClose ? { ...wa.lastClose, at: new Date(wa.lastClose.at).toISOString() } : null,
      failures: wa.failures,
      uptimeSeconds: Math.round(process.uptime()),
      version: process.env.GIT_SHA || null,
      deliveries: store.deliveryStats(),
    })
  }

  if (req.method === 'GET' && p === '/api/v1/groups') {
    return send(res, 200, store.listGroups().map((g) => ({ id: g.jid, name: g.subject })))
  }

  if (req.method === 'POST' && p === '/api/v1/posts') {
    const isMultipart = String(req.headers['content-type'] || '').startsWith('multipart/form-data')
    let body
    let files = []
    if (isMultipart) {
      const form = await parseMultipart(req)
      files = form.files
      body = { ...form.fields, groups: [].concat(form.fields.groups ?? form.fields.group ?? []).flatMap((g) => String(g).split(',')) }
    } else {
      body = await readJson(req)
    }

    try {
      const groups = resolveGroups(body.groups, HttpError)
      const sendAt = parseSendAt(body.sendAt, HttpError)
      for (const m of [].concat(body.media || [])) files.push(await downloadMedia(m, HttpError))

      if (!store.getCustomer(API_CUSTOMER)) store.saveCustomer(API_CUSTOMER, { name: 'API' })
      const sub = createPost(API_CUSTOMER, 'api', files, String(body.text || '').trim())
      store.tx(() => { for (const g of groups) store.addDelivery(sub.id, g.jid, sendAt) })
      kick()
      return send(res, 201, postView(sub.id))
    } catch (err) {
      for (const f of files) if (!store.isPathInUse(f.file)) fs.rmSync(f.file, { force: true })
      throw err
    }
  }

  if (req.method === 'GET' && p === '/api/v1/replies') {
    const since = Number(url.searchParams.get('since') || 0)
    return send(res, 200, store.groupRepliesSince(Number.isFinite(since) ? since : 0).map((r) => ({
      id: r.id,
      group: { id: r.group_jid, name: r.group_name || null },
      text: r.text,
      postId: r.post_id ?? null,
      at: new Date(r.created_at).toISOString(),
    })))
  }

  const clientPhone = /^\/api\/v1\/edit-clients\/([^/]+)$/.exec(p)?.[1]
  const uploadId = /^\/api\/v1\/uploads\/(\d+)(\/file)?$/.exec(p)

  if (req.method === 'GET' && p === '/api/v1/edit-clients') return send(res, 200, store.listEditClients())

  if (req.method === 'POST' && p === '/api/v1/edit-clients') {
    const body = await readJson(req)
    const phone = normalizePhone(body.phone)
    if (!phone) throw new HttpError(400, 'phone is required')
    store.saveCustomer(phone, { name: body.name ? String(body.name).trim() : undefined, active: true })
    store.setEditClient(phone, true)
    return send(res, 201, store.listEditClients().find((c) => c.phone === phone))
  }

  if (clientPhone && req.method === 'DELETE') {
    const phone = normalizePhone(decodeURIComponent(clientPhone))
    if (!store.getCustomer(phone)?.edit_client) throw new HttpError(404, 'not an edit client')
    store.setEditClient(phone, false)
    // added only for editing (no posts, no time slots): removed altogether
    if (!store.listSlots(phone).length && !store.listSubmissions({ phone, limit: 1 }).length) store.deleteCustomer(phone)
    return send(res, 200, { ok: true })
  }

  if (req.method === 'GET' && p === '/api/v1/uploads') {
    const since = Number(url.searchParams.get('since') || 0)
    return send(res, 200, store.editUploadsSince(Number.isFinite(since) ? since : 0).map((u) => ({
      id: u.id, phone: u.phone, name: u.name || null, caption: u.caption || null, mimetype: u.mimetype || null,
      filename: u.filename || null, size: u.size, seconds: u.seconds, at: new Date(u.created_at).toISOString(),
    })))
  }

  if (uploadId) {
    const u = store.getEditUpload(Number(uploadId[1]))
    if (!u) throw new HttpError(404, 'upload not found')
    if (req.method === 'GET' && uploadId[2]) {
      if (!fs.existsSync(u.path)) throw new HttpError(404, 'file is gone')
      res.writeHead(200, { 'Content-Type': u.mimetype || 'video/mp4', 'Content-Length': fs.statSync(u.path).size })
      return fs.createReadStream(u.path).pipe(res)
    }
    if (req.method === 'DELETE' && !uploadId[2]) {
      store.deleteEditUpload(u.id)
      fs.rmSync(u.path, { force: true })
      return send(res, 200, { ok: true })
    }
  }

  if (postId && req.method === 'GET') {
    const sub = store.getSubmission(Number(postId))
    if (!sub || sub.source !== 'api') throw new HttpError(404, 'post not found')
    return send(res, 200, postView(sub.id))
  }

  if (postId && req.method === 'DELETE') {
    const sub = store.getSubmission(Number(postId))
    if (!sub || sub.source !== 'api') throw new HttpError(404, 'post not found')
    store.cancelPendingDeliveries(sub.id)
    return send(res, 200, postView(sub.id))
  }

  throw new HttpError(404, 'unknown endpoint. See GET /api/v1/groups and POST /api/v1/posts')
}

function postView(id) {
  const v = store.submissionView(store.getSubmission(id))
  const iso = (ts) => (ts ? new Date(ts).toISOString() : null)
  return {
    id: v.id,
    // scheduled | sent | failed | cancelled
    status: v.status === 'unscheduled' && v.deliveries.length ? 'cancelled' : v.status,
    createdAt: iso(v.created_at),
    items: v.items.map((i) => ({ type: i.kind, filename: i.filename || undefined, caption: i.caption || undefined })),
    deliveries: v.deliveries.map((d) => ({
      id: d.id,
      group: { id: d.group_jid, name: d.group_name || null },
      status: d.status, // pending | sent | failed | cancelled
      sendAt: iso(d.send_at),
      sentAt: iso(d.sent_at),
      error: d.error || undefined,
    })),
  }
}

// groups by id ("...@g.us") or by exact name (case-insensitive)
function resolveGroups(input, HttpError) {
  const wanted = [].concat(input || []).map((g) => String(g).trim()).filter(Boolean)
  if (!wanted.length) throw new HttpError(400, 'groups is required: group ids or names, see GET /api/v1/groups')
  const all = store.listGroups()
  const found = []
  const missing = []
  for (const w of wanted) {
    const g = all.find((x) => x.jid === w) || all.find((x) => x.subject.toLowerCase() === w.toLowerCase())
    if (g) found.push(g)
    else missing.push(w)
  }
  if (missing.length) throw new HttpError(400, `unknown group(s): ${missing.join(', ')}`)
  return [...new Map(found.map((g) => [g.jid, g])).values()]
}

// ISO date ("2026-11-12T10:00:00+02:00"), epoch milliseconds, or nothing / "now"
function parseSendAt(v, HttpError) {
  if (v === undefined || v === null || v === '' || v === 'now') return Date.now()
  const ts = typeof v === 'number' || /^\d+$/.test(String(v)) ? Number(v) : Date.parse(String(v))
  if (!Number.isFinite(ts)) throw new HttpError(400, 'sendAt must be an ISO date (with time zone) or epoch milliseconds')
  if (ts < Date.now() - 5 * 60_000) throw new HttpError(400, 'sendAt is in the past')
  return Math.max(ts, Date.now())
}

// media: "https://..." or { url, filename? }
async function downloadMedia(m, HttpError) {
  const src = typeof m === 'string' ? m : m?.url
  let u
  try {
    u = new URL(String(src))
  } catch {
    throw new HttpError(400, `bad media url: ${src}`)
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(400, `media url must be http(s): ${src}`)

  let r
  try {
    r = await fetch(u, { signal: AbortSignal.timeout(120_000), redirect: 'follow' })
  } catch (err) {
    throw new HttpError(400, `could not download ${src}: ${err.message}`)
  }
  if (!r.ok || !r.body) throw new HttpError(400, `could not download ${src}: HTTP ${r.status}`)
  if (Number(r.headers.get('content-length')) > config.maxFileBytes) {
    throw new HttpError(413, `media larger than ${config.maxFileBytes / 1048576}MB: ${src}`)
  }
  const mimetype = (r.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim()
  const filename = (typeof m === 'object' && m.filename) || decodeURIComponent(path.basename(u.pathname)) || 'file'
  const file = newMediaPath(extensionFor(mimetype, filename))
  let size = 0
  const limited = Readable.fromWeb(r.body).on('data', (c) => {
    size += c.length
    if (size > config.maxFileBytes) limited.destroy(new Error('too big'))
  })
  try {
    await pipeline(limited, fs.createWriteStream(file))
  } catch (err) {
    fs.rmSync(file, { force: true })
    if (size > config.maxFileBytes) throw new HttpError(413, `media larger than ${config.maxFileBytes / 1048576}MB: ${src}`)
    throw new HttpError(400, `could not download ${src}: ${err.message}`)
  }
  return { file, mimetype, filename }
}
