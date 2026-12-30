import {z} from 'zod'
import {callTool} from './helpers.js'

const commentType = z.enum(['text', 'term', 'announcement']).optional()
  .describe('评论类型：text 词条（默认）/ term 术语 / announcement 公告（站内接口实测）')
const dryRun = z.boolean().optional().describe('仅预演，不实际写入')

export function registerCommentTools(server, client) {
  server.registerTool('list_comments', {
    title: 'List comments',
    description: 'List comments. type 与 tid 必须一起传。all=true 时自动分页拉全并返回按 id 升序的数组；' +
      '否则返回原始分页结果。',
    inputSchema: {
      tid: z.number().int().positive().describe('词条 ID，必须与 type 一起传'),
      type: commentType,
      page: z.number().int().min(1).optional().describe('页码'),
      pageSize: z.number().int().min(1).max(1000).optional().describe('每页数量'),
      all: z.boolean().optional().describe('拉取全部评论')
    }
  }, ({tid, type, page, pageSize, all}) => callTool(async () => {
    const typeValue = type ?? 'text'

    if (!all) {
      return client.get('/comments', {type: typeValue, tid, page, pageSize})
    }

    const pageSizeAll = 100
    const maxPages = 300
    const rows = []
    let currentPage = 1

    while (currentPage <= maxPages) {
      const res = await client.get('/comments', {
        type: typeValue,
        tid,
        page: currentPage,
        pageSize: pageSizeAll
      })
      const results = Array.isArray(res) ? res : (res?.results || [])
      rows.push(...results)

      if (!results.length) {
        break
      }
      if (res?.pageCount && currentPage >= res.pageCount) {
        break
      }
      if (!res?.pageCount && results.length < pageSizeAll) {
        break
      }
      currentPage += 1
    }

    return rows
      .filter(row => row && String(row.tid) === String(tid))
      .sort((a, b) => Number(a.id) - Number(b.id))
  }))

  server.registerTool('add_comment', {
    title: 'Add comment',
    description: 'Add a comment: type=text tid=string ID (default), type=term tid=term ID, ' +
      'type=announcement tid=announcement ID. Requires login.',
    inputSchema: {
      tid: z.number().int().positive().describe('词条 ID'),
      content: z.string().describe('评论内容'),
      type: commentType,
      replyTo: z.number().int().positive().optional().describe('回复的评论 ID'),
      dryRun
    }
  }, ({tid, content, type, replyTo, dryRun}) => callTool(() => {
    const body = {
      type: type ?? 'text',
      tid,
      content,
      images: []
    }
    if (replyTo !== undefined) {
      body.replyTo = replyTo
    }
    return client.post('/comments', body, undefined, dryRun ? {dryRun: true} : undefined)
  }))

  for (const [name, type, label] of [
    ['add_term_comment', 'term', 'term'],
    ['add_announcement_comment', 'announcement', 'announcement']
  ]) {
    server.registerTool(name, {
      title: `Add ${label} comment`,
      description: `Add a comment to a ${label} (POST /comments type=${type}). Requires login.`,
      inputSchema: {
        tid: z.number().int().positive().describe(`${label} ID`),
        content: z.string().describe('评论内容'),
        replyTo: z.number().int().positive().optional().describe('回复的评论 ID'),
        dryRun
      }
    }, ({tid, content, replyTo, dryRun}) => callTool(() => {
      const body = {type, tid, content, images: []}
      if (replyTo !== undefined) body.replyTo = replyTo
      return client.post('/comments', body, undefined, dryRun ? {dryRun: true} : undefined)
    }))
  }

  server.registerTool('delete_comment', {
    title: 'Delete comment',
    description: 'Delete a comment by ID. Requires login and permission.',
    inputSchema: {
      commentId: z.number().int().positive().describe('评论 ID'),
      dryRun
    }
  }, ({commentId, dryRun}) => callTool(() =>
    client.delete(`/comments/${commentId}`, undefined, dryRun ? {dryRun: true} : undefined)))

  server.registerTool('list_notifications', {
    title: 'List notifications',
    description: 'List site notifications/messages.',
    inputSchema: {
      page: z.number().int().min(1).optional().describe('页码'),
      pageSize: z.number().int().min(1).max(1000).optional().describe('每页数量')
    }
  }, ({page, pageSize}) => callTool(() =>
    client.get('/messages', {page, pageSize})))
}
