import {z} from 'zod'
import {callTool} from './helpers.js'

const commentType = z.string().optional().describe('评论类型，默认 text（词条评论）；' +
  'ParaTranz 官方 OpenAPI 未公开评论接口，术语评论类型值未经实测，不要臆测传 term')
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
    description: 'Add a comment to a string entry (type=text, tid=string ID). Requires login. ' +
      'Term comments are not a documented ParaTranz API; do not assume type=term works.',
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
