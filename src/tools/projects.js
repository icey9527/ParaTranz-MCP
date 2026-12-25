import {z} from 'zod'
import {callTool} from './helpers.js'

const pageSchema = z.number().int().min(1).optional()
const pageSizeSchema = z.number().int().min(1).max(1000).optional()

export function registerProjectTools(server, client) {
  server.registerTool('list_projects', {
    title: 'List projects',
    description: 'List ParaTranz projects with optional filters. Returns a paginated result. ' +
      'Private projects are only visible to members unless a filter is provided. ' +
      'Archived projects are hidden by default; set archived=true to include them ' +
      '(project lists filtered by uid always include archived projects).',
    inputSchema: {
      page: pageSchema.describe('Page number, default 1'),
      pageSize: pageSizeSchema.describe('Page size, default 24, max 1000'),
      archived: z.boolean().optional().describe('Include archived projects (hidden by default)'),
      game: z.string().optional().describe('Filter by game/file format'),
      uid: z.number().int().positive().optional().describe('Filter by member user ID'),
      stage: z.number().int().optional().describe('Filter by project stage'),
      public: z.boolean().optional().describe('Only projects allowing direct join'),
      filter: z.string().max(100).optional().describe('Fuzzy search by project name, max 100 chars'),
      source: z.string().optional().describe('Filter by source language'),
      target: z.string().optional().describe('Filter by target language')
    }
  }, args => callTool(() => client.get('/projects', args)))

  server.registerTool('get_project', {
    title: 'Get project',
    description: 'Get a ParaTranz project by ID, including counts, settings, effective limits ' +
      '(stringsLimit/filesLimit/termsLimit), archive status (archivedAt/archivedBy) and the ' +
      'current string/file statistics.',
    inputSchema: {
      projectId: z.number().int().positive().describe('Project ID')
    }
  }, ({projectId}) => callTool(() => client.get(`/projects/${projectId}`)))

  server.registerTool('archive_project', {
    title: 'Archive project',
    description: 'Archive a project to make it read-only: string, file, term, task, announcement, ' +
      'finance, invitation and setting writes return 403, while discussions, reads, search, ' +
      'export and artifact download still work. May trigger a final full export build; poll it ' +
      'with get_job. Idempotent. Requires manager role or above.',
    inputSchema: {
      projectId: z.number().int().positive().describe('Project ID')
    }
  }, ({projectId}) => callTool(() => client.post(`/projects/${projectId}/archive`)))

  server.registerTool('unarchive_project', {
    title: 'Unarchive project',
    description: 'Unarchive a project to restore write operations and scheduled builds. ' +
      'Requires manager role or above. Returns an error when the project is not archived.',
    inputSchema: {
      projectId: z.number().int().positive().describe('Project ID')
    }
  }, ({projectId}) => callTool(() => client.delete(`/projects/${projectId}/archive`)))

  server.registerTool('list_files', {
    title: 'List files',
    description: 'List all files of a project (not paginated). Each file includes hash and ' +
      'lastImportHash (hash of the last imported translation file, null when never imported).',
    inputSchema: {
      projectId: z.number().int().positive().describe('Project ID'),
      orderBy: z.string().optional().describe('Order field, default name'),
      name: z.string().optional().describe('Fuzzy filter by file name'),
      size: z.number().int().positive().optional().describe('Limit the number of files'),
      list: z.boolean().optional().describe('Return lightweight file info'),
      task: z.number().int().positive().optional().describe('Only files linked to this task'),
      modifiedAt: z.string().optional().describe('Only files modified after this ISO datetime'),
      createdAt: z.string().optional().describe('Only files created after this ISO datetime')
    }
  }, ({projectId, ...query}) => callTool(() => client.get(`/projects/${projectId}/files`, query)))

  server.registerTool('get_file', {
    title: 'Get file',
    description: 'Get file metadata by ID.',
    inputSchema: {
      projectId: z.number().int().positive().describe('Project ID'),
      fileId: z.number().int().positive().describe('File ID')
    }
  }, ({projectId, fileId}) => callTool(() => client.get(`/projects/${projectId}/files/${fileId}`)))

  server.registerTool('get_file_strings', {
    title: 'Get file strings',
    description: 'Get every string of a file (original and translation) in one response. ' +
      'May be large; prefer list_strings with pagination for big files.',
    inputSchema: {
      projectId: z.number().int().positive().describe('Project ID'),
      fileId: z.number().int().positive().describe('File ID')
    }
  }, ({projectId, fileId}) => callTool(() => client.get(`/projects/${projectId}/files/${fileId}/translation`)))

  server.registerTool('trigger_project_export', {
    title: 'Trigger project export',
    description: 'Trigger a full project export (buildProject job). Requires manager role or above. ' +
      'Returns a job; poll it with get_job and fetch the archive with get_artifact_link.',
    inputSchema: {
      projectId: z.number().int().positive().describe('Project ID')
    }
  }, ({projectId}) => callTool(() => client.post(`/projects/${projectId}/artifacts`)))

  server.registerTool('project_overview', {
    title: 'Project overview',
    description: 'One-call compact overview: project name/languages, string counts by stage, ' +
      'task list with goals/deadlines, term count, file count, notification total. ' +
      'Use first to report what tasks exist before starting work. ' +
      'Task/notification sections are null when unavailable (feature off / no permission).',
    inputSchema: {
      projectId: z.number().int().positive().describe('Project ID')
    }
  }, ({projectId}) => callTool(async () => {
    const project = await client.get(`/projects/${projectId}`)
    const stages = {}
    for (const stage of [0, 1, 2, 3, 5, 9, -1]) {
      const data = await client.get(`/projects/${projectId}/strings`,
        {stage, page: 1, pageSize: 1})
      stages[stage] = data?.rowCount ??
        (Array.isArray(data?.results) ? data.results.length : null)
    }
    let tasks = null
    try {
      const data = await client.get(`/projects/${projectId}/tasks`, {list: true})
      const rows = Array.isArray(data) ? data : (data?.results || [])
      tasks = rows.map(t => ({
        id: t.id, title: t.title, deadline: t.deadline ?? null,
        bumped: t.bumped || undefined, goal: t.goal,
        finished: t.finished ?? t.extra?.finished ?? undefined
      }))
    } catch { tasks = null }
    let termCount = null
    try {
      const data = await client.get(`/projects/${projectId}/terms`, {page: 1, pageSize: 1})
      termCount = data?.rowCount ?? null
    } catch { termCount = null }
    let fileCount = null
    try {
      const data = await client.get(`/projects/${projectId}/files`, {list: true})
      fileCount = Array.isArray(data) ? data.length : (data?.rowCount ?? null)
    } catch { fileCount = null }
    let notificationTotal = null
    try {
      const data = await client.get('/messages', {page: 1, pageSize: 1})
      notificationTotal = data?.rowCount ?? null
    } catch { notificationTotal = null }
    return {
      projectId,
      name: project?.name, source: project?.source, target: project?.target,
      stageCounts: stages,
      totalStrings: Object.values(stages).every(v => Number.isFinite(v))
        ? Object.values(stages).reduce((a, b) => a + b, 0) : null,
      termCount, fileCount, notificationTotal,
      tasks
    }
  }))
}
