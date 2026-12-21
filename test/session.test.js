import test from 'node:test'
import assert from 'node:assert/strict'
import {ParatranzClient} from '../src/client.js'

const jsonResponse = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: {'content-type': 'application/json', ...headers}
})

test('write requests use sid cookie only, never Authorization', async () => {
  const calls = []
  const client = new ParatranzClient({
    baseUrl: 'https://paratranz.cn/api', token: 'tok', allowWrite: true, minIntervalMs: 0,
    fetchImpl: async (url, init) => {
      calls.push({url: String(url), init})
      if (String(url).endsWith('/oauth/token')) {
        return jsonResponse({}, 200, {'set-cookie': 'sid=abc123; Path=/; Max-Age=3600'})
      }
      return jsonResponse({ok: true})
    }
  })
  await client.put('/projects/1/strings', {op: 'edit', items: [{id: 2, stage: 1}]})
  const write = calls.find(c => c.init.method === 'PUT')
  assert.equal(write.init.headers.Cookie, 'sid=abc123')
  assert.equal(write.init.headers.Authorization, undefined)
})

test('dryRun sends nothing and write gate blocks writes', async () => {
  let fetched = 0
  const client = new ParatranzClient({
    baseUrl: 'https://paratranz.cn/api', token: 'tok', minIntervalMs: 0,
    fetchImpl: async () => { fetched++; return jsonResponse({}) }
  })
  const r = await client.post('/comments', {tid: 1, content: 'x'}, undefined, {dryRun: true})
  assert.equal(r.dryRun, true)
  assert.equal(fetched, 0)
  await assert.rejects(() => client.post('/comments', {tid: 1, content: 'x'}), /PARATRANZ_ALLOW_WRITE/)
})
