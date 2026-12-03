// Edit clients: their videos are kept for another system (read over the API), never posted.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.TZ = 'Asia/Jerusalem'
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-edit-'))
process.env.ADMIN_PASSWORD = 'secret'
process.env.OWNER_PHONES = '972500000001'
process.env.SEND_DELAY_MIN = '0'
process.env.SEND_DELAY_MAX = '0'
process.env.PORT = '0'
process.env.LOG_LEVEL = 'silent'

const store = await import('../src/db.js')
const { wa } = await import('../src/whatsapp.js')
const { startQueue, stopQueue } = await import('../src/queue.js')
const { startWeb } = await import('../src/web.js')
const { handleMessage } = await import('../src/handlers.js')

const sent = []
let n = 0
wa.state = 'open'
wa.sock = {}
wa.me = { id: '972599999999:3@s.whatsapp.net' }
wa.send = async (jid, content) => {
  sent.push({ jid, content })
  return { key: { id: `OUT${++n}` } }
}
wa.phoneOf = async (jid) => (jid ? jid.split('@')[0] : null)
startQueue()

const server = startWeb()
await new Promise((r) => server.once('listening', r))
const base = `http://127.0.0.1:${server.address().port}`
after(() => {
  stopQueue()
  server.close()
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let key = ''
const call = async (method, url, body) => {
  const res = await fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const buf = Buffer.from(await res.arrayBuffer())
  let data = null
  try { data = JSON.parse(buf.toString()) } catch { data = buf }
  return { status: res.status, data }
}
const privateMsg = (phone, message) =>
  handleMessage({ key: { remoteJid: `${phone}@s.whatsapp.net`, id: `IN${Math.random()}`, fromMe: false }, message, pushName: 'לקוח' })
const textsTo = (phone) => sent.filter((s) => s.jid.startsWith(phone)).map((s) => s.content.text)

test('setup: API key', async () => {
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"secret"}' })
  const cookie = login.headers.get('set-cookie').split(';')[0]
  key = (await (await fetch(base + '/api/api-key', { method: 'POST', headers: { cookie } })).json()).key
  assert.ok(key)
})

test('an edit client is added over the API, with a local phone number', async () => {
  const { status, data } = await call('POST', '/api/v1/edit-clients', { phone: '050-1234567', name: 'משה' })
  assert.equal(status, 201)
  assert.equal(data.phone, '972501234567')
  const list = await call('GET', '/api/v1/edit-clients')
  assert.deepEqual(list.data.map((c) => [c.phone, c.name]), [['972501234567', 'משה']])
})

test('a text from an edit client is not a post: they are told to send a video', async () => {
  await privateMsg('972501234567', { conversation: 'שלום' })
  for (let i = 0; i < 40 && !textsTo('972501234567').length; i++) await sleep(50)
  assert.match(textsTo('972501234567')[0], /סרטון לעריכה/)
  assert.equal(store.listSubmissions({ phone: '972501234567' }).length, 0)
})

test('the videos they sent are listed, downloaded and taken over the API; a text right after is a note', async () => {
  const file = path.join(process.env.DATA_DIR, 'media', 'v1.mp4')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'VIDEO')
  const id = store.addEditUpload({ phone: '972501234567', name: 'משה', path: file, mimetype: 'video/mp4', size: 5, seconds: 40 })
  assert.ok(store.isPathInUse(file)) // the orphan-media sweep keeps it

  const before = sent.length
  await privateMsg('972501234567', { conversation: 'זה מהשיעור של אתמול' })
  await sleep(200)
  assert.equal(sent.length, before) // taken as a note, no answer

  const list = await call('GET', '/api/v1/uploads?since=0')
  assert.equal(list.data.length, 1)
  assert.equal(list.data[0].id, id)
  assert.equal(list.data[0].caption, 'זה מהשיעור של אתמול')
  assert.equal((await call('GET', `/api/v1/uploads?since=${id}`)).data.length, 0)

  const got = await call('GET', `/api/v1/uploads/${id}/file`)
  assert.equal(got.status, 200)
  assert.equal(got.data.toString(), 'VIDEO')

  assert.equal((await call('DELETE', `/api/v1/uploads/${id}`)).status, 200)
  assert.ok(!fs.existsSync(file))
  assert.equal((await call('GET', '/api/v1/uploads?since=0')).data.length, 0)
})

test('removing an edit client who was added only for editing removes the customer', async () => {
  assert.equal((await call('DELETE', '/api/v1/edit-clients/0501234567')).status, 200)
  assert.equal((await call('GET', '/api/v1/edit-clients')).data.length, 0)
  assert.equal(store.getCustomer('972501234567'), undefined)
})
