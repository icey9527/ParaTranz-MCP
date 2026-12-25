import {z} from 'zod'
import {callTool, fileToForm} from './helpers.js'

const projectId = z.number().int().positive().describe('Project ID')
const pos = z.enum(['noun', 'verb', 'adj', 'adv']).optional().describe('Part of speech')
const variants = z.array(z.string()).optional().describe('Other forms of the term')
const dryRun = z.boolean().optional().describe('仅预演，不实际写入')

const MAX_PAGES = 1000

export function pageRows(data) {
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.results)) return data.results
  if (Array.isArray(data?.data)) return data.data
  return []
}

export async function fetchAllPages(client, path, pageSize, query = {}) {
  const rows = []
  let page = 1
  let pageCount
  let rowCount
  let truncated = false
  while (true) {
    const data = await client.get(path, {...query, page, pageSize})
    const batch = pageRows(data)
    rows.push(...batch)
    if (Number.isFinite(data?.pageCount)) pageCount = data.pageCount
    if (Number.isFinite(data?.rowCount)) rowCount = data.rowCount
    const done = batch.length === 0 ||
      (pageCount !== undefined ? page >= pageCount : batch.length < pageSize)
    if (done) break
    if (page >= MAX_PAGES) { truncated = true; break }
    page += 1
  }
  return {rows, pages: page, pageCount, rowCount, truncated}
}

function termForms(term) {
  const variants = Array.isArray(term?.variants)
    ? term.variants
    : (typeof term?.variants === 'string' && term.variants ? [term.variants] : [])
  return [term?.term, ...variants]
    .filter(v => typeof v === 'string' && v.length > 0)
}

export function createTermMatcher(terms) {
  const prepared = terms.map(term => ({
    compact: {id: term.id, term: term.term, translation: term.translation},
    caseSensitive: Boolean(term?.caseSensitive ?? term?.case_sensitive),
    forms: termForms(term)
  })).filter(t => t.forms.length)
  return original => {
    if (typeof original !== 'string' || !original) return []
    const lower = original.toLowerCase()
    return prepared
      .filter(t => t.forms.some(f => t.caseSensitive
        ? original.includes(f)
        : lower.includes(f.toLowerCase())))
      .map(t => t.compact)
  }
}

export async function attachMatchedTerms(client, projectId, rows) {
  const {rows: terms} = await fetchAllPages(client, `/projects/${projectId}/terms`, 1000)
  const match = createTermMatcher(terms)
  return rows.map(row => ({...row, terms: match(row?.original)}))
}

export function compactTerms(data) {
  return pageRows(data).map(term => ({
    id: term.id, term: term.term, translation: term.translation
  }))
}

export function findUnusedTerms(terms, originals) {
  const corpus = originals.filter(v => typeof v === 'string').join('\u0000')
  const lowerCorpus = corpus.toLowerCase()
  return terms.filter(term => {
    const caseSensitive = Boolean(term?.caseSensitive ?? term?.case_sensitive)
    const haystack = caseSensitive ? corpus : lowerCorpus
    return !termForms(term).some(form =>
      haystack.includes(caseSensitive ? form : form.toLowerCase()))
  })
}


export function registerTermTools(server, client) {
  server.registerTool('list_terms', {
    title: 'List terms',
    description: 'List project terms with pagination. Use text for fuzzy search across term, ' +
      'translation, variants and note.',
    inputSchema: {
      projectId,
      page: z.number().int().min(1).optional().describe('Page number, default 1'),
      pageSize: z.number().int().min(1).max(1000).optional().describe('Page size, max 1000'),
      text: z.string().optional().describe('Fuzzy search in term, translation, variants and note'),
      term: z.string().optional().describe('Exact match on term'),
      id: z.number().int().positive().optional().describe('Term ID'),
      orderBy: z.string().optional().describe('Order field, default term')
    }
  }, ({projectId, ...query}) => callTool(() => client.get(`/projects/${projectId}/terms`, query)))

  server.registerTool('get_term', {
    title: 'Get term',
    description: 'Get a project term by ID.',
    inputSchema: {
      projectId,
      termId: z.number().int().positive().describe('Term ID')
    }
  }, ({projectId, termId}) => callTool(() => client.get(`/projects/${projectId}/terms/${termId}`)))

  server.registerTool('list_term_history', {
    title: 'List term history',
    description: 'Get the full change history of a term (not paginated). Requires project membership.',
    inputSchema: {
      projectId,
      termId: z.number().int().positive().describe('Term ID')
    }
  }, ({projectId, termId}) => callTool(() =>
    client.get(`/projects/${projectId}/terms/${termId}/history`)))

  server.registerTool('create_term', {
    title: 'Create term',
    description: 'Create a project term. Requires project membership. Fails when the term already ' +
      'exists or the project reached its term limit.',
    inputSchema: {
      projectId,
      term: z.string().describe('Term original text'),
      translation: z.string().describe('Term translation'),
      pos,
      note: z.string().optional().describe('Term note'),
      variants,
      caseSensitive: z.boolean().optional().describe('Whether matching is case sensitive')
    }
  }, ({projectId, ...body}) => callTool(() => client.post(`/projects/${projectId}/terms`, body)))

  server.registerTool('update_term', {
    title: 'Update term',
    description: 'Update a project term. Requires project membership; both term and translation ' +
      'are required by the server.',
    inputSchema: {
      projectId,
      termId: z.number().int().positive().describe('Term ID'),
      term: z.string().describe('Term original text'),
      translation: z.string().describe('Term translation'),
      pos,
      note: z.string().optional().describe('Term note'),
      variants,
      caseSensitive: z.boolean().optional().describe('Whether matching is case sensitive')
    }
  }, ({projectId, termId, ...body}) => callTool(() =>
    client.put(`/projects/${projectId}/terms/${termId}`, body)))

  server.registerTool('delete_term', {
    title: 'Delete term',
    description: 'Delete a project term by ID. Only the term creator or a project manager ' +
      'can delete it. Irreversible; use dryRun to preview.',
    inputSchema: {
      projectId,
      termId: z.number().int().positive().describe('Term ID'),
      dryRun
    }
  }, ({projectId, termId, dryRun}) => callTool(() =>
    client.delete(`/projects/${projectId}/terms/${termId}`, undefined,
      dryRun ? {dryRun: true} : undefined)))


  server.registerTool('find_unused_terms', {
    title: 'Find unused terms',
    description: 'Find project terms (including variants) that do not appear in any string ' +
      'original. Fetches all terms and string originals page by page and matches locally ' +
      'honouring each term caseSensitive flag, instead of one request per string. ' +
      'Reports scanned counts; complete=false means a safety page cap was hit and the ' +
      'unused list is not authoritative.',
    inputSchema: {
      projectId,
      pageSize: z.number().int().min(1).max(1000).optional()
        .describe('Fetch page size for terms and strings, default 1000'),
      limit: z.number().int().min(1).max(500).optional()
        .describe('Max unused terms returned, default 50; counts still cover all'),
      offset: z.number().int().min(0).optional()
        .describe('Skip this many unused terms, default 0; page with limit')
    }
  }, ({projectId, pageSize = 1000, limit = 50, offset = 0}) => callTool(async () => {
    const termsPage = await fetchAllPages(client, `/projects/${projectId}/terms`, pageSize)
    const stringsPage = await fetchAllPages(client, `/projects/${projectId}/strings`, pageSize)
    const originals = stringsPage.rows.map(row => row?.original)
    const unused = findUnusedTerms(termsPage.rows, originals)
    const complete = !termsPage.truncated && !stringsPage.truncated
    return {
      projectId,
      complete,
      scanned: {
        terms: termsPage.rows.length,
        strings: stringsPage.rows.length,
        termPages: termsPage.pages,
        stringPages: stringsPage.pages,
        reportedTermCount: termsPage.rowCount,
        reportedStringCount: stringsPage.rowCount
      },
      counts: {
        totalTerms: termsPage.rows.length,
        usedTerms: termsPage.rows.length - unused.length,
        unusedTerms: unused.length,
        returnedUnused: Math.max(0, Math.min(unused.length - offset, limit))
      },
      truncated: offset + limit < unused.length,
      nextOffset: offset + limit < unused.length ? offset + limit : null,
      unusedTerms: unused.slice(offset, offset + limit).map(term => ({
        id: term.id,
        term: term.term,
        translation: term.translation
      }))
    }
  }))

  server.registerTool('import_terms', {
    title: 'Import terms',
    description: 'Import terms from a local JSON or CSV file. Requires manager role or above. ' +
      'Existing terms are updated; set overwrite to delete terms missing from the imported file. ' +
      'Fails when the project reached its term limit.',
    inputSchema: {
      projectId,
      filePath: z.string().describe('Local path of a .json or .csv file'),
      overwrite: z.boolean().optional().describe('Delete existing terms missing from the imported file')
    }
  }, ({projectId, filePath, overwrite}) => callTool(async () => {
    const form = await fileToForm(filePath)
    return client.request('PUT', `/projects/${projectId}/terms`, {
      formData: form,
      query: overwrite ? {overwrite: true} : undefined
    })
  }))
}
