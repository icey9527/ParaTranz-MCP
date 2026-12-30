import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {registerTools} from '../src/tools/index.js'
import {createSerialQueue} from '../src/serial-queue.js'

function createFakeServer() {
  const tools = new Map()
  return {
    tools,
    registerTool(name, config, handler) {
      tools.set(name, {config, handler})
    }
  }
}

function createFakeClient() {
  const calls = []
  const client = {
    calls,
    get: async (path, query) => {
      calls.push({path, query})
      return {ok: true}
    },
    getRedirect: async (path, query) => {
      calls.push({path, query, redirect: true})
      return {status: 302, location: 'https://oss.example.test/archive.zip'}
    },
    put: async (path, body) => {
      calls.push({path, body})
      return {ok: true}
    },
    post: async (path, body, query, options) => {
      calls.push({method: 'POST', path, body, query, options})
      return {ok: true}
    },
    delete: async (path, query, options) => {
      calls.push({method: 'DELETE', path, query, options})
      return {ok: true}
    },
    postForm: async (path, form) => {
      calls.push({path, form})
      return {ok: true}
    }
  }
  return client
}

test('registers the full tool set', () => {
  const server = createFakeServer()
  registerTools(server, createFakeClient())

  assert.deepEqual([...server.tools.keys()].sort(), [
    'add_announcement_comment',
    'add_comment',
    'add_files_to_task',
    'add_term_comment',
    'archive_project',
    'batch_update_strings',
    'create_announcement',
    'create_issue',
    'create_task',
    'create_term',
    'delete_announcement',
    'delete_comment',
    'delete_term',
    'find_unused_terms',
    'get_announcement',
    'get_artifact_link',
    'get_file',
    'get_file_content',
    'get_file_strings',
    'get_issue',
    'get_job',
    'get_latest_artifact',
    'get_mt_suggestion',
    'get_project',
    'get_string',
    'get_string_context',
    'get_string_terms',
    'get_suggestions',
    'get_task',
    'get_task_artifact',
    'get_task_artifact_link',
    'get_term',
    'import_file_translation',
    'import_terms',
    'list_announcements',
    'list_artifacts',
    'list_comments',
    'list_file_labels',
    'list_file_revisions',
    'list_files',
    'list_history',
    'list_issues',
    'list_jobs',
    'list_members',
    'list_notifications',
    'list_projects',
    'list_strings',
    'list_tasks',
    'list_term_history',
    'list_terms',
    'operate_file',
    'operate_task',
    'project_overview',
    'qa_check',
    'remove_files_from_task',
    'reply_issue',
    'sync_file_stats',
    'trigger_project_export',
    'trigger_task_export',
    'unarchive_project',
    'update_announcement',
    'update_string',
    'update_task',
    'update_task_strings',
    'update_term'
  ])
})

test('list_strings maps tool arguments to API query parameters', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)

  const {handler} = server.tools.get('list_strings')
  const result = await handler({
    projectId: 1,
    page: 2,
    pageSize: 100,
    detailed: false,
    excludeUid: [7],
    fileLabelExclude: [3],
    wordsLt: 5,
    lengthGt: true,
    filters: {'key@=': 'ui.'}
  })

  assert.equal(result.isError, undefined)
  const {path, query} = client.calls[0]
  assert.equal(path, '/projects/1/strings')
  assert.equal(query.page, 2)
  assert.equal(query.pageSize, 100)
  assert.equal(query.detailed, undefined)
  assert.deepEqual(query['uid!'], [7])
  assert.deepEqual(query['fileLabel!'], [3])
  assert.equal(query['words<'], 5)
  assert.equal(query.lengthGt, '1')
  assert.equal(query['key@='], 'ui.')
})

test('serial queue preserves call order', async () => {
  const serial = createSerialQueue()
  const events = []
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

  const first = serial(async () => {
    events.push('first:start')
    await delay(20)
    events.push('first:end')
  })
  const second = serial(async () => {
    events.push('second:start')
  })

  await Promise.all([first, second])
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start'])
})

test('archive, artifact history and file sync tools map to API endpoints', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)

  await server.tools.get('archive_project').handler({projectId: 1})
  await server.tools.get('unarchive_project').handler({projectId: 1})
  await server.tools.get('sync_file_stats').handler({projectId: 1, fileId: 2})
  await server.tools.get('list_artifacts').handler({projectId: 1, page: 2, pageSize: 20})
  await server.tools.get('get_artifact_link').handler({projectId: 1, id: 9})
  await server.tools.get('list_projects').handler({archived: true})

  assert.deepEqual(client.calls[0], {method: 'POST', path: '/projects/1/archive', body: undefined, query: undefined, options: undefined})
  assert.deepEqual(client.calls[1], {method: 'DELETE', path: '/projects/1/archive', query: undefined, options: undefined})
  assert.deepEqual(client.calls[2], {method: 'POST', path: '/projects/1/files/2/sync', body: undefined, query: undefined, options: undefined})
  assert.deepEqual(client.calls[3], {path: '/projects/1/artifacts', query: {page: 2, pageSize: 20}})
  assert.deepEqual(client.calls[4], {
    path: '/projects/1/artifacts/download',
    query: {id: 9},
    redirect: true
  })
  assert.deepEqual(client.calls[5], {path: '/projects', query: {archived: true}})
})

test('import_file_translation records hash without server-side skip', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)

  const {config, handler} = server.tools.get('import_file_translation')
  assert.equal(config.inputSchema.skip, undefined)

  const result = await handler({
    projectId: 1,
    fileId: 2,
    filename: 'a.csv.json',
    items: [{key: 'a'}],
    hash: 'abc',
    force: true
  })
  assert.equal(result.isError, undefined)
  assert.deepEqual(client.calls[0], {
    method: 'POST',
    path: '/projects/1/files/2/translation',
    body: {items: [{key: 'a'}], filename: 'a.csv.json', hash: 'abc', force: true},
    query: undefined,
    options: undefined
  })
})

test('import_file_translation forwards hash in multipart mode', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)

  const dir = await mkdtemp(join(tmpdir(), 'paratranz-mcp-'))
  try {
    const filePath = join(dir, 'a.csv')
    await writeFile(filePath, 'key,translation\na,b\n')
    const result = await server.tools.get('import_file_translation').handler({
      projectId: 1,
      fileId: 2,
      filePath,
      filename: 'a.csv',
      hash: 'abc'
    })
    assert.equal(result.isError, undefined)
    assert.equal(client.calls[0].path, '/projects/1/files/2/translation')
    assert.equal(client.calls[0].form.get('hash'), 'abc')
    assert.equal(client.calls[0].form.get('filename'), 'a.csv')
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
})

test('write tools validate required fields', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)

  const updateString = await server.tools.get('update_string').handler({projectId: 1, stringId: 2})
  assert.equal(updateString.isError, true)
  assert.match(updateString.content[0].text, /at least one field/)

  const importTranslation = await server.tools.get('import_file_translation').handler({
    projectId: 1,
    fileId: 2,
    items: [{key: 'a'}]
  })
  assert.equal(importTranslation.isError, true)
  assert.match(importTranslation.content[0].text, /filename is required/)

  assert.equal(client.calls.length, 0)
})

test('operate_file maps both operations to PUT /files', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)
  const operateFile = server.tools.get('operate_file').handler

  const renamed = await operateFile({
    projectId: 1,
    op: 'renameFolder',
    source: 'old/path/',
    target: 'new/path/'
  })
  assert.equal(renamed.isError, undefined)
  assert.deepEqual(client.calls[0], {
    path: '/projects/1/files',
    body: {op: 'renameFolder', source: 'old/path/', target: 'new/path/'}
  })

  const merged = await operateFile({projectId: 1, op: 'mergeFiles', source: 2, target: 3, mode: 1})
  assert.equal(merged.isError, undefined)
  assert.deepEqual(client.calls[1], {
    path: '/projects/1/files',
    body: {op: 'mergeFiles', source: 2, target: 3, mode: 1}
  })

  const missingMode = await operateFile({projectId: 1, op: 'mergeFiles', source: 2, target: 3})
  assert.equal(missingMode.isError, true)
  assert.match(missingMode.content[0].text, /mode is required/)

  const wrongSource = await operateFile({projectId: 1, op: 'renameFolder', source: 2, target: 3})
  assert.equal(wrongSource.isError, true)
  assert.match(wrongSource.content[0].text, /directory prefixes/)

  assert.equal(client.calls.length, 2)
})

test('delete_term maps to DELETE term endpoint with dryRun passthrough', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)

  const preview = await server.tools.get('delete_term').handler({
    projectId: 7,
    termId: 42,
    dryRun: true
  })
  assert.equal(preview.isError, undefined)
  assert.deepEqual(client.calls[0], {
    method: 'DELETE',
    path: '/projects/7/terms/42',
    query: undefined,
    options: {dryRun: true}
  })

  const real = await server.tools.get('delete_term').handler({projectId: 7, termId: 42})
  assert.equal(real.isError, undefined)
  assert.equal(client.calls[1].options, undefined)
})

test('create_term and update_term pass variants through', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)

  await server.tools.get('create_term').handler({
    projectId: 7,
    term: 'apple',
    translation: '苹果',
    variants: ['apples']
  })
  assert.equal(client.calls[0].method, 'POST')
  assert.equal(client.calls[0].path, '/projects/7/terms')
  assert.deepEqual(client.calls[0].body.variants, ['apples'])

  await server.tools.get('update_term').handler({
    projectId: 7,
    termId: 42,
    term: 'apple',
    translation: '苹果',
    variants: ['apples', 'Apple']
  })
  assert.equal(client.calls[1].path, '/projects/7/terms/42')
  assert.deepEqual(client.calls[1].body.variants, ['apples', 'Apple'])
})

test('batch_update_strings rejects duplicates and empty items', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)
  const handler = server.tools.get('batch_update_strings').handler
  const dup = await handler({projectId: 1, items: [{id: 2, stage: 1}, {id: 2, stage: 2}]})
  assert.equal(dup.isError, true)
  assert.match(dup.content[0].text, /duplicate string id/)
  const empty = await handler({projectId: 1, items: [{id: 3}]})
  assert.equal(empty.isError, true)
  assert.match(empty.content[0].text, /no field to update/)
  assert.equal(client.calls.length, 0)
})

test('batch_update_strings reports partial application', async () => {
  const server = createFakeServer()
  let calls = 0
  const client = createFakeClient()
  client.put = async () => {
    calls += 1
    if (calls === 2) throw new Error('boom')
    return {ok: true}
  }
  registerTools(server, client)
  const items = Array.from({length: 101}, (_, i) => ({id: i + 1, stage: 1}))
  const result = await server.tools.get('batch_update_strings').handler({projectId: 1, items})
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /partially applied: 1\/2 chunks/)
})

test('find_unused_terms matches variants and case sensitivity locally', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  const terms = [
    {id: 1, term: 'Apple', translation: '苹果', variants: ['apples']},
    {id: 2, term: 'Banana', translation: '香蕉', caseSensitive: true},
    {id: 3, term: 'Cherry', translation: '樱桃', variants: ['cherries']},
    {id: 4, term: 'Date', translation: '枣'}
  ]
  client.get = async (path, query) => {
    client.calls.push({path, query})
    if (path.endsWith('/terms')) {
      return {results: query.page === 1 ? terms.slice(0, 3) : terms.slice(3),
        pageCount: 2, rowCount: 4}
    }
    return {results: [{original: 'I ate apples and banana today.'}], pageCount: 1, rowCount: 1}
  }
  registerTools(server, client)
  const result = await server.tools.get('find_unused_terms').handler({projectId: 7, pageSize: 3})
  assert.equal(result.isError, undefined)
  const data = JSON.parse(result.content[0].text)
  // Apple hit via variant (case-insensitive), Banana missed (case-sensitive),
  // Cherry/Date absent.
  assert.deepEqual(data.unusedTerms.map(t => t.id), [2, 3, 4])
  assert.equal(data.complete, true)
  assert.deepEqual(data.scanned, {terms: 4, strings: 1, termPages: 2, stringPages: 1,
    reportedTermCount: 4, reportedStringCount: 1})
  assert.equal(data.counts.usedTerms, 1)
  assert.equal(client.calls.length, 3)
  const paged = JSON.parse((await server.tools.get('find_unused_terms')
    .handler({projectId: 7, pageSize: 3, limit: 2, offset: 2})).content[0].text)
  assert.deepEqual(paged.unusedTerms, [{id: 4, term: 'Date', translation: '枣'}])
  assert.equal(paged.counts.returnedUnused, 1)
  assert.equal(paged.nextOffset, null)
})

test('terms attaches compact matched terms to list_strings and get_string', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  client.get = async (path, query) => {
    client.calls.push({path, query})
    if (path === '/projects/7/strings') {
      return {results: [{id: 1, original: 'Eat apples'}, {id: 2, original: 'Nothing'}],
        pageCount: 1, rowCount: 2}
    }
    if (path === '/projects/7/terms') {
      return {results: [{id: 9, term: 'Apple', translation: '苹果', variants: ['apples'],
        note: 'dropped'}], pageCount: 1, rowCount: 1}
    }
    if (path === '/projects/7/strings/1') return {id: 1, original: 'Eat apples'}
    if (path === '/projects/7/strings/1/terms') {
      return [{id: 9, term: 'Apple', translation: '苹果', note: 'dropped'}]
    }
    throw new Error(path)
  }
  registerTools(server, client)
  const list = JSON.parse((await server.tools.get('list_strings')
    .handler({projectId: 7, terms: true})).content[0].text)
  assert.deepEqual(list.results[0].terms, [{id: 9, term: 'Apple', translation: '苹果'}])
  assert.deepEqual(list.results[1].terms, [])
  const one = JSON.parse((await server.tools.get('get_string')
    .handler({projectId: 7, stringId: 1, terms: true})).content[0].text)
  assert.deepEqual(one.terms, [{id: 9, term: 'Apple', translation: '苹果'}])
  // default off: no terms fetch
  const before = client.calls.length
  await server.tools.get('list_strings').handler({projectId: 7})
  assert.equal(client.calls.length, before + 1)
})

test('qa_check returns compact candidates with counts', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  client.get = async (path, query) => {
    client.calls.push({path, query})
    if (path.endsWith('/terms')) {
      return {results: [{id: 9, term: 'Apple', translation: '苹果'}], pageCount: 1, rowCount: 1}
    }
    return {results: [
      {id: 1, original: 'Apple {name} has 3', translation: '香蕉', stage: 1},
      {id: 2, original: 'Hello world this is fine', translation: '你好世界这很好', stage: 1},
      {id: 3, original: 'Untranslated', translation: '', stage: 2}
    ], pageCount: 1, rowCount: 3}
  }
  registerTools(server, client)
  const data = JSON.parse((await server.tools.get('qa_check')
    .handler({projectId: 7})).content[0].text)
  assert.equal(data.counts.candidates, 2)
  assert.ok(data.candidates[0].issues.includes('placeholder_mismatch'))
  assert.ok(data.candidates[0].issues.includes('number_mismatch'))
  assert.ok(data.candidates[0].issues.some(i => i.startsWith('term_not_used:')))
  assert.ok(data.candidates[0].fp)
  assert.deepEqual(data.candidates[1].issues, ['empty_translation_stage'])
})

test('optimistic lock refuses stale expect and strips it from payload', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  client.get = async (path, query) => {
    client.calls.push({path, query})
    return {results: [{id: 2, translation: '旧', stage: 1, updatedAt: 't1'}],
      pageCount: 1, rowCount: 1}
  }
  registerTools(server, client)
  const stale = await server.tools.get('update_string').handler({
    projectId: 1, stringId: 2, translation: '新', expectTranslation: '别的'})
  assert.equal(stale.isError, true)
  assert.match(stale.content[0].text, /optimistic lock conflict/)
  assert.equal(client.calls.filter(c => c.body).length, 0)
  const ok = await server.tools.get('batch_update_strings').handler({
    projectId: 1, items: [{id: 2, translation: '新', expectStage: 1, expectTranslation: '旧'}]})
  assert.equal(ok.isError, undefined)
  const put = client.calls.find(c => c.body)
  assert.deepEqual(put.body.items, [{id: 2, translation: '新'}])
  assert.equal(JSON.parse(ok.content[0].text).checked, 1)
})

test('get_string_context returns neighbours marked current', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  client.get = async (path, query) => {
    client.calls.push({path, query})
    if (path === '/projects/7/strings/2') return {id: 2, file: {id: 5}}
    return {results: [1, 2, 3, 4].map(id =>
      ({id, original: 'o' + id, translation: 't' + id, stage: 1})),
      pageCount: 1, rowCount: 4}
  }
  registerTools(server, client)
  const data = JSON.parse((await server.tools.get('get_string_context')
    .handler({projectId: 7, stringId: 2, before: 1, after: 1})).content[0].text)
  assert.deepEqual(data.context.map(r => r.id), [1, 2, 3])
  assert.equal(data.context[1].current, true)
  assert.ok(data.context[1].fp)
})

test('project_overview aggregates stages tasks and counts', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  client.get = async (path, query) => {
    client.calls.push({path, query})
    if (path === '/projects/7') return {name: 'P', source: 'ja', target: 'zh'}
    if (path.endsWith('/strings')) return {results: [], rowCount: query.stage === 0 ? 5 : 1}
    if (path.endsWith('/tasks')) return [{id: 1, title: 'T', goal: {translate: 1}}]
    if (path.endsWith('/terms')) return {results: [], rowCount: 9}
    if (path.endsWith('/files')) return [{id: 1}, {id: 2}]
    if (path === '/messages') return {results: [], rowCount: 3}
    throw new Error(path)
  }
  registerTools(server, client)
  const data = JSON.parse((await server.tools.get('project_overview')
    .handler({projectId: 7})).content[0].text)
  assert.equal(data.name, 'P')
  assert.equal(data.stageCounts[0], 5)
  assert.equal(data.totalStrings, 11)
  assert.equal(data.termCount, 9)
  assert.equal(data.fileCount, 2)
  assert.equal(data.tasks[0].title, 'T')
})

test('term/announcement comments and announcement CRUD map to captured endpoints', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  registerTools(server, client)

  await server.tools.get('add_term_comment').handler({tid: 2012689, content: '评论内容'})
  await server.tools.get('add_announcement_comment').handler({tid: 5663, content: '公告评论测试。'})
  await server.tools.get('create_announcement').handler(
    {projectId: 20296, title: '公告测试', content: '正文测试#', internal: true})
  await server.tools.get('update_announcement').handler(
    {projectId: 20296, announcementId: 5663, bumped: true})
  await server.tools.get('delete_announcement').handler(
    {projectId: 20296, announcementId: 5663, dryRun: true})

  assert.deepEqual(client.calls[0].body,
    {type: 'term', tid: 2012689, content: '评论内容', images: []})
  assert.equal(client.calls[0].path, '/comments')
  assert.deepEqual(client.calls[1].body,
    {type: 'announcement', tid: 5663, content: '公告评论测试。', images: []})
  assert.equal(client.calls[2].path, '/projects/20296/announcements')
  assert.deepEqual(client.calls[2].body, {
    category: 'announcement', bumped: false,
    title: '公告测试', content: '正文测试#', internal: true
  })
  assert.equal(client.calls[3].path, '/projects/20296/announcements/5663')
  assert.deepEqual(client.calls[3].body, {bumped: true})
  assert.deepEqual(client.calls[4].options, {dryRun: true})
})

test('add_files_to_task resolves folder recursively, dryRun previews, serial add/remove', async () => {
  const server = createFakeServer()
  const client = createFakeClient()
  client.get = async (path, query) => {
    client.calls.push({path, query})
    return [
      {id: 11, name: '剧情/第一章/a.json'},
      {id: 12, name: '剧情/第一章/子/b.json'},
      {id: 13, name: '剧情/第二章/c.json'}
    ]
  }
  registerTools(server, client)

  const preview = await server.tools.get('add_files_to_task').handler(
    {projectId: 10058, taskId: 4769, folder: '剧情/第一章/', dryRun: true})
  const previewData = JSON.parse(preview.content[0].text)
  assert.equal(previewData.matched, 2)
  assert.deepEqual(previewData.files.map(f => f.id), [11, 12])
  assert.equal(client.calls.filter(c => c.method === 'POST').length, 0)
  assert.deepEqual(client.calls[0].query, {name: '剧情/第一章/', list: true, size: undefined})

  await server.tools.get('add_files_to_task').handler(
    {projectId: 10058, taskId: 4769, fileIds: [3448355]})
  const post = client.calls.find(c => c.method === 'POST')
  assert.equal(post.path, '/projects/10058/tasks/4769/files')
  assert.deepEqual(post.body, {mode: 1, fileId: 3448355})

  await server.tools.get('remove_files_from_task').handler(
    {projectId: 10058, taskId: 4769, fileIds: [3448355]})
  const del = client.calls.find(c => c.method === 'DELETE')
  assert.equal(del.path, '/projects/10058/tasks/4769/files')
  assert.deepEqual(del.query, {file: 3448355})

  const noSelector = await server.tools.get('add_files_to_task').handler(
    {projectId: 1, taskId: 2})
  assert.equal(noSelector.isError, true)
})
