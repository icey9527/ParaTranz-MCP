import {z} from 'zod'
import {createHash} from 'node:crypto'
import {callTool} from './helpers.js'
import {createSerialQueue} from '../serial-queue.js'
import {attachMatchedTerms, compactTerms, createTermMatcher, fetchAllPages} from './terms.js'

const projectId = z.number().int().positive().describe('Project ID')
const stringId = z.number().int().positive().describe('String ID')
const idList = description => z.array(z.number().int().positive()).optional().describe(description)
const dryRun = z.boolean().optional().describe('仅预演，不实际写入')
const terms = z.boolean().optional().describe(
  'Attach matched project terms (compact id/term/translation) to each string; ' +
  'opt-in, default off. list_strings fetches terms once and matches locally; ' +
  'get_string uses the per-string terms endpoint.')

const FILTER_OPERATORS = 'Field suffix operators: "=" fuzzy (default), "!=", "@=" prefix, ' +
  '"^=" starts with, "$=" ends with, "~=" regex, "!@=", "!^=", "!$=", "!~=", ">=", "<=". ' +
  'Searchable fields: key, original, translation, context, text, createdAt, updatedAt.'


export function stringFingerprint(row) {
  const basis = JSON.stringify([
    row?.translation ?? '',
    row?.stage ?? null,
    row?.updatedAt ?? row?.updated_at ?? ''
  ])
  return createHash('sha256').update(basis).digest('hex').slice(0, 16)
}

function withFp(row) {
  return row && typeof row === 'object' ? {...row, fp: stringFingerprint(row)} : row
}

const expect = z.string().optional().describe(
  'Optimistic lock: fp fingerprint from list_strings/get_string/qa_check/context; ' +
  'write is refused if the string changed since')
const expectStage = z.number().int().optional().describe('Optimistic lock: expected current stage')
const expectTranslation = z.string().optional()
  .describe('Optimistic lock: expected current translation')

function checkExpect(row, item) {
  if (item.expect !== undefined && item.expect !== stringFingerprint(row)) return false
  if (item.expectStage !== undefined && item.expectStage !== row?.stage) return false
  if (item.expectTranslation !== undefined &&
    item.expectTranslation !== (row?.translation ?? '')) return false
  return true
}

async function verifyExpectations(client, projectId, items) {
  const guarded = items.filter(i =>
    i.expect !== undefined || i.expectStage !== undefined || i.expectTranslation !== undefined)
  if (!guarded.length) return 0
  const ids = guarded.map(i => i.id)
  const {rows} = await fetchAllPages(client, `/projects/${projectId}/strings`, 1000, {id: ids})
  const byId = new Map(rows.map(r => [r.id, r]))
  const conflicts = []
  for (const item of guarded) {
    const row = byId.get(item.id)
    if (!row || !checkExpect(row, item)) {
      conflicts.push({id: item.id, currentFp: row ? stringFingerprint(row) : null,
        stage: row?.stage ?? null})
    }
  }
  if (conflicts.length) {
    throw new Error('optimistic lock conflict, nothing written; re-read and retry: ' +
      JSON.stringify(conflicts))
  }
  return guarded.length
}

function truncate(text, max = 120) {
  if (typeof text !== 'string') return text ?? ''
  return text.length > max ? text.slice(0, max) + '…' : text
}

function tokens(text, re) {
  return (String(text ?? '').match(re) || []).sort()
}

export function qaIssues(row, matchTerms) {
  const original = row?.original ?? ''
  const translation = row?.translation ?? ''
  const stage = row?.stage ?? 0
  const issues = []
  if (!translation) {
    if (stage >= 1) issues.push('empty_translation_stage')
    return issues
  }
  if (stage === 0) issues.push('translated_stage0')
  const placeholders = /\{[^}]+\}|%\d+\$[sdif]|%[sdif]|<\/?[A-Za-z][^>]*>/g
  if (JSON.stringify(tokens(original, placeholders)) !==
    JSON.stringify(tokens(translation, placeholders))) issues.push('placeholder_mismatch')
  const numbers = /\d+(?:\.\d+)?/g
  if (JSON.stringify(tokens(original, numbers)) !==
    JSON.stringify(tokens(translation, numbers))) issues.push('number_mismatch')
  const nl = t => (String(t).match(/\n/g) || []).length
  if (nl(original) !== nl(translation)) issues.push('newline_mismatch')
  if (translation === original && /[A-Za-z\u3040-\u30ff\u4e00-\u9fff]/.test(original)) {
    issues.push('same_as_original')
  }
  if (original.length >= 20) {
    const ratio = translation.length / original.length
    if (ratio > 3 || ratio < 0.25) issues.push('length_ratio')
  }
  if (matchTerms) {
    for (const term of matchTerms(original)) {
      if (term.translation && !translation.includes(term.translation)) {
        issues.push(`term_not_used:${term.term}->${term.translation}`)
      }
    }
  }
  return issues
}

export function registerStringTools(server, client) {
  const serial = createSerialQueue()

  server.registerTool('list_strings', {
    title: 'List strings',
    description: 'List project strings with pagination and filters. Supports filtering by file, ' +
      'task, stage, editor/translator/reviewer, file label, word count and field operators. ' +
      'Returns page, pageSize, rowCount, pageCount and results.',
    inputSchema: {
      projectId,
      page: z.number().int().min(1).optional().describe('Page number, default 1'),
      pageSize: z.number().int().min(1).max(1000).optional().describe('Page size, max 1000'),
      file: idList('File IDs; returns strings in any of these files'),
      task: z.number().int().positive().optional().describe('Only strings tracked by this task'),
      stage: z.number().int().optional().describe('Filter by stage (0/1/2/3/5/9/-1)'),
      detailed: z.boolean().optional().describe('Include history, comments and file details'),
      uid: z.union([z.array(z.number().int().positive()), z.literal('null')]).optional()
        .describe('Filter by last editor user ID, or "null" for never-edited strings'),
      excludeUid: idList('Exclude strings last edited by these user IDs'),
      filename: z.string().optional().describe('Fuzzy filter by file name; overrides file'),
      fileLabel: idList('Only strings in files of these file label IDs'),
      fileLabelExclude: idList('Exclude strings in files of these file label IDs'),
      translateBy: idList('Only strings translated by these user IDs'),
      translateByExclude: idList('Exclude strings translated by these user IDs'),
      editBy: idList('Only strings edited by these user IDs'),
      editByExclude: idList('Exclude strings edited by these user IDs'),
      reviewBy: idList('Only strings reviewed by these user IDs'),
      reviewByExclude: idList('Exclude strings reviewed by these user IDs'),
      anchor: z.number().int().positive().optional().describe('String ID to locate; requires file and no page'),
      mode: z.number().int().optional().describe('Bitmask: 1 case-insensitive, 4 include hidden strings'),
      id: idList('Only these string IDs'),
      orderBy: z.string().optional().describe('Order field; prefix "-" for descending'),
      words: z.number().int().optional().describe('Only strings with word count >= this value'),
      wordsLt: z.number().int().optional().describe('Only strings with word count < this value'),
      lengthGt: z.union([z.boolean(), z.literal('char')]).optional()
        .describe('Only strings whose translation is longer than the original; "char" compares characters'),
      terms,
      filters: z.record(z.string(), z.string()).optional()
        .describe(`Field-operator filters, e.g. {"key@=": "ui.", "translation~=": "^[A-Z]"}. ${FILTER_OPERATORS}`)
    }
  }, ({projectId, detailed, excludeUid, fileLabelExclude, translateByExclude, editByExclude, reviewByExclude,
    wordsLt, lengthGt, filters, terms, ...rest}) => callTool(async () => {
    const query = {...rest, ...filters}
    if (detailed) {
      query.detailed = 1
    }
    if (excludeUid) {
      query['uid!'] = excludeUid
    }
    if (fileLabelExclude) {
      query['fileLabel!'] = fileLabelExclude
    }
    if (translateByExclude) {
      query['translateBy!'] = translateByExclude
    }
    if (editByExclude) {
      query['editBy!'] = editByExclude
    }
    if (reviewByExclude) {
      query['reviewBy!'] = reviewByExclude
    }
    if (wordsLt !== undefined) {
      query['words<'] = wordsLt
    }
    if (lengthGt === 'char' || lengthGt === true) {
      query.lengthGt = lengthGt === 'char' ? 'char' : '1'
    }
    const data = await client.get(`/projects/${projectId}/strings`, query)
    if (Array.isArray(data)) {
      const rows = data.map(withFp)
      return terms ? attachMatchedTerms(client, projectId, rows) : rows
    }
    if (Array.isArray(data?.results)) {
      const rows = data.results.map(withFp)
      return {...data, results: terms ? await attachMatchedTerms(client, projectId, rows) : rows}
    }
    return data
  }))

  server.registerTool('get_string', {
    title: 'Get string',
    description: 'Get a single string with file details, history and comments. ' +
      'terms:true attaches matched terms via the per-string terms endpoint.',
    inputSchema: {projectId, stringId, terms}
  }, ({projectId, stringId, terms}) => callTool(async () => {
    const data = withFp(await client.get(`/projects/${projectId}/strings/${stringId}`))
    if (!terms) return data
    const matched = await client.get(`/projects/${projectId}/strings/${stringId}/terms`)
    return {...data, terms: compactTerms(matched)}
  }))

  server.registerTool('list_history', {
    title: 'List history',
    description: 'List project history. type defaults to string history (translate/edit/check/review); ' +
      'term/import/comment return term, import and comment history. Time filters use begin/end. ' +
      'tid disables pagination and supports multiple string IDs.',
    inputSchema: {
      projectId,
      page: z.number().int().min(1).optional().describe('Page number'),
      pageSize: z.number().int().min(1).max(1000).optional().describe('Page size, max 1000'),
      type: z.enum(['translate', 'edit', 'check', 'review', 'term', 'import', 'comment']).optional()
        .describe('History type; omit for string history'),
      tid: z.union([z.number().int().positive(), z.array(z.number().int().positive())]).optional()
        .describe('String ID(s); returns all history of these strings and disables pagination'),
      uid: z.number().int().positive().optional().describe('User ID, only effective for type=comment'),
      begin: z.string().optional().describe('Only records at/after this ISO datetime'),
      end: z.string().optional().describe('Only records before this ISO datetime'),
      keyword: z.string().optional().describe('Fuzzy search on from/to content; string history only'),
      orderBy: z.string().optional().describe('Order field; prefix "-" for descending')
    }
  }, ({projectId, ...query}) => callTool(() => client.get(`/projects/${projectId}/history`, query)))

  server.registerTool('get_suggestions', {
    title: 'Get translation suggestions',
    description: 'Get translation memory suggestions for a string from Elasticsearch. ' +
      'This endpoint is expensive: requests are serialized by this MCP server, do not ' +
      'poll in parallel and avoid force=true. Returns up to 30 suggestions with matching scores.',
    inputSchema: {
      projectId,
      stringId,
      scope: z.enum(['self', 'my']).optional().describe('Source scope: self (current project, default) or my (projects I joined)'),
      rate: z.number().int().min(0).max(100).optional().describe('Minimum match rate (0-100), default 70'),
      ignore: z.string().optional().describe('Project IDs to ignore, separated by non-digit characters'),
      force: z.boolean().optional().describe('Bypass caches, for troubleshooting only')
    }
  }, ({projectId, stringId, ...query}) => callTool(() =>
    serial(() => client.get(`/projects/${projectId}/strings/${stringId}/suggestions`, query))))

  server.registerTool('get_string_terms', {
    title: 'Get matched terms',
    description: 'Get project terms matched in a string original text, ordered by term length.',
    inputSchema: {
      projectId,
      stringId,
      force: z.boolean().optional().describe('Rebuild the term cache, for troubleshooting only')
    }
  }, ({projectId, stringId, ...query}) => callTool(() =>
    client.get(`/projects/${projectId}/strings/${stringId}/terms`, query)))

  server.registerTool('get_mt_suggestion', {
    title: 'Get machine translation',
    description: 'Translate a string original with a machine translation service. ' +
      'Credentials are passed per call and are not stored. Cached for 7 days.',
    inputSchema: {
      projectId,
      stringId,
      service: z.enum(['google', 'youdao', 'baidu', 'deepl']).optional().describe('MT service, default google'),
      apiKey: z.string().optional().describe('API key for google/deepl'),
      appKey: z.string().optional().describe('App ID for youdao/baidu'),
      appSecret: z.string().optional().describe('App secret for youdao/baidu'),
      model: z.string().optional().describe('Model parameter for some services'),
      isPro: z.boolean().optional().describe('Use the Pro endpoint for deepl'),
      action: z.string().optional().describe('Optional action parameter for baidu'),
      force: z.boolean().optional().describe('Bypass the cache')
    }
  }, ({projectId, stringId, ...query}) => callTool(() =>
    client.get(`/projects/${projectId}/strings/${stringId}/suggestions/mt`, query)))

  server.registerTool('update_string', {
    title: 'Update string',
    description: 'Update a single string via the collection edit endpoint; the single-string path ' +
      'does not take effect, so this tool uses PUT /strings with op=edit. ' +
      'Prefer batch_update_strings when updating multiple strings. ' +
      'Requires translator role or above. ' +
      'Changing key/original/context, hiding or locking a string requires manager. ' +
      'Pass fileId to move the string to another file of the same project.',
    inputSchema: {
      projectId,
      stringId,
      translation: z.string().optional().describe('Translation text; empty string marks the string untranslated'),
      stage: z.number().int().optional().describe('Target stage (0/1/2/3/5/9/-1)'),
      context: z.string().optional().describe('String context; manager only'),
      key: z.string().optional().describe('String key; manager only'),
      original: z.string().optional().describe('Original text; manager only'),
      fileId: z.number().int().positive().optional().describe('Move the string to this file'),
      expect, expectStage, expectTranslation,
      dryRun
    }
  }, ({projectId, stringId, dryRun, expect, expectStage, expectTranslation, ...raw}) =>
    callTool(async () => {
      const fields = Object.fromEntries(
        Object.entries(raw).filter(([, value]) => value !== undefined))
      if (!Object.keys(fields).length) {
        throw new Error('Provide at least one field to update')
      }
      const checked = await verifyExpectations(client, projectId,
        [{id: stringId, expect, expectStage, expectTranslation}])
      const result = await client.put(
        `/projects/${projectId}/strings`,
        {op: 'edit', items: [{id: stringId, ...fields}]},
        undefined,
        dryRun ? {dryRun: true} : undefined
      )
      return checked ? {checked, result} : result
    }))

  server.registerTool('batch_update_strings', {
    title: 'Batch update strings',
    description: 'Batch update strings. Server accepts at most 100 items per request; larger inputs ' +
      'are automatically split into chunks and sent sequentially. Prefer this over update_string ' +
      'for multiple strings. Requires translator role or above. ' +
      'Changing key/original/context requires manager; marking strings as checked/reviewed or ' +
      'editing checked strings requires reviewer role. Deletion is not exposed.',
    inputSchema: {
      projectId,
      items: z.array(z.object({
        id: z.number().int().positive().describe('String ID'),
        translation: z.string().optional().describe('Translation text'),
        stage: z.number().int().optional().describe('Target stage'),
        key: z.string().optional().describe('String key; manager only'),
        original: z.string().optional().describe('Original text; manager only'),
        context: z.string().optional().describe('String context; manager only'),
        expect, expectStage, expectTranslation
      })).min(1).max(1000).describe('Strings to update; expect* are optimistic locks, not sent'),
      dryRun
    }
  }, ({projectId, items, dryRun}) => callTool(async () => {
    const seen = new Set()
    for (const item of items) {
      if (seen.has(item.id)) {
        throw new Error(`duplicate string id in batch: ${item.id}`)
      }
      seen.add(item.id)
      const {expect, expectStage, expectTranslation, ...fields} = item
      if (Object.keys(fields).length < 2) {
        throw new Error(`batch item ${item.id} has no field to update`)
      }
    }
    const checked = await verifyExpectations(client, projectId, items)
    items = items.map(({expect, expectStage, expectTranslation, ...fields}) => fields)
    const chunkSize = 100
    const chunks = []
    for (let i = 0; i < items.length; i += chunkSize) {
      chunks.push(items.slice(i, i + chunkSize))
    }

    const path = `/projects/${projectId}/strings`

    if (dryRun) {
      const preview = await client.put(
        path,
        {op: 'edit', items: chunks[0]},
        undefined,
        {dryRun: true}
      )
      return {
        dryRun: true,
        checked,
        totalItems: items.length,
        chunks: chunks.length,
        preview
      }
    }

    const results = []
    for (const chunk of chunks) {
      try {
        results.push(await client.put(path, {op: 'edit', items: chunk}))
      } catch (err) {
        const done = Math.min(results.length * chunkSize, items.length)
        throw new Error(
          `batch_update_strings partially applied: ${results.length}/${chunks.length} chunks ` +
          `(up to ${done}/${items.length} items) succeeded before chunk ` +
          `${results.length + 1} failed; do not blindly retry the whole batch. ` +
          `Cause: ${err?.message || err}`,
          {cause: err}
        )
      }
    }
    return checked ? {checked, results} : {results}
  }))

  server.registerTool('get_string_context', {
    title: 'Get string context',
    description: 'Neighbouring strings in the same file (compact original/translation/stage/fp), ' +
      'current one marked. Read context before translating isolated strings.',
    inputSchema: {
      projectId, stringId,
      before: z.number().int().min(0).max(10).optional().describe('Strings before, default 3'),
      after: z.number().int().min(0).max(10).optional().describe('Strings after, default 3')
    }
  }, ({projectId, stringId, before = 3, after = 3}) => callTool(async () => {
    const current = await client.get(`/projects/${projectId}/strings/${stringId}`)
    const fileId = current?.file?.id ?? current?.fileId ?? current?.file_id
    if (!fileId) throw new Error('string has no file id; cannot locate neighbours')
    const {rows, truncated} = await fetchAllPages(
      client, `/projects/${projectId}/strings`, 1000, {file: [fileId]})
    const index = rows.findIndex(r => r.id === stringId)
    if (index < 0) throw new Error('string not found in its file listing')
    const slice = rows.slice(Math.max(0, index - before), index + after + 1)
    return {
      projectId, stringId, fileId, complete: !truncated,
      index, totalInFile: rows.length,
      context: slice.map(r => ({
        id: r.id, key: r.key, stage: r.stage, fp: stringFingerprint(r),
        current: r.id === stringId || undefined,
        original: truncate(r.original, 500),
        translation: truncate(r.translation, 500)
      }))
    }
  }))

  server.registerTool('qa_check', {
    title: 'QA check strings',
    description: 'Read-only QA scan returning candidates only (human/AI must verify): ' +
      'placeholder/number/newline mismatch, same-as-original, length ratio, ' +
      'matched term translation not used, stage/translation inconsistency. ' +
      'Compact paginated candidates with fp for optimistic-lock fixes.',
    inputSchema: {
      projectId,
      file: idList('Only these file IDs'),
      task: z.number().int().positive().optional().describe('Only strings in this task'),
      stage: z.number().int().optional().describe('Only this stage'),
      pageSize: z.number().int().min(1).max(1000).optional().describe('Fetch page size, default 1000'),
      limit: z.number().int().min(1).max(500).optional().describe('Candidates returned, default 50'),
      offset: z.number().int().min(0).optional().describe('Skip candidates, default 0')
    }
  }, ({projectId, file, task, stage, pageSize = 1000, limit = 50, offset = 0}) =>
    callTool(async () => {
      const query = {}
      if (file) query.file = file
      if (task) query.task = task
      if (stage !== undefined) query.stage = stage
      const stringsPage = await fetchAllPages(
        client, `/projects/${projectId}/strings`, pageSize, query)
      const termsPage = await fetchAllPages(client, `/projects/${projectId}/terms`, 1000)
      const match = createTermMatcher(termsPage.rows)
      const byCheck = {}
      const candidates = []
      for (const row of stringsPage.rows) {
        const issues = qaIssues(row, match)
        if (!issues.length) continue
        for (const issue of issues) {
          const name = issue.split(':')[0]
          byCheck[name] = (byCheck[name] || 0) + 1
        }
        candidates.push({
          id: row.id, stage: row.stage, fp: stringFingerprint(row), issues,
          original: truncate(row.original), translation: truncate(row.translation)
        })
      }
      return {
        projectId,
        complete: !stringsPage.truncated && !termsPage.truncated,
        scanned: {strings: stringsPage.rows.length, terms: termsPage.rows.length,
          reportedStringCount: stringsPage.rowCount},
        counts: {candidates: candidates.length, byCheck,
          returned: Math.max(0, Math.min(candidates.length - offset, limit))},
        truncated: offset + limit < candidates.length,
        nextOffset: offset + limit < candidates.length ? offset + limit : null,
        candidates: candidates.slice(offset, offset + limit)
      }
    }))
}
