# @paratranz/mcp

English | [简体中文](./README.md)

An MCP (Model Context Protocol) server for [ParaTranz](https://paratranz.cn). It runs over stdio and lets MCP-capable AI clients query and edit ParaTranz projects directly.

## Requirements

- Node.js >= 20
- A ParaTranz API token: Profile → Settings

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `PARATRANZ_TOKEN` | Yes | - | ParaTranz API token |
| `PARATRANZ_API_BASE` | No | `https://paratranz.cn/api` | API base URL (`http://localhost:3002/api` for local development) |
| `PARATRANZ_TIMEOUT_MS` | No | `60000` | Request timeout in milliseconds |

## Client configuration

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "paratranz": {
      "command": "npx",
      "args": ["-y", "@paratranz/mcp"],
      "env": {
        "PARATRANZ_TOKEN": "your-token"
      }
    }
  }
}
```

For Cursor and other MCP clients, start `paratranz-mcp` over stdio and inject `PARATRANZ_TOKEN`.

## Local development

```bash
yarn
PARATRANZ_TOKEN=xxx yarn start
yarn test
```

## Tools

### Read-only

Projects and files:

- `list_projects`: list projects (game/uid/stage/source/target/filter/archived; archived projects are hidden by default)
- `get_project`: project details (including effective limits and archive status)
- `list_files` / `get_file`: file list and metadata
- `get_file_strings`: all strings of a file (may be large)
- `get_file_content`: archived original content, by revision or string
- `list_file_revisions`: file upload/import/delete history
- `list_file_labels`: file labels
- `list_jobs` / `get_job`: export jobs and polling
- `list_artifacts` / `get_latest_artifact` / `get_artifact_link`: build history, latest export artifact and signed download URL (pass `id` for a specific historical artifact)

Strings and translation:

- `list_strings`: strings with file/task/stage/editor/translator/reviewer/label/word-count/field-operator filters
- `get_string`: string details with history and comments
- `list_history`: project history (strings/terms/imports/comments, time range uses begin/end)
- `get_suggestions`: translation memory suggestions (serialized by this server)
- `get_string_terms`: project terms matched in a string; `list_strings` / `get_string` accept opt-in `terms: true` to attach matched terms (compact id/term/translation, default off; list fetches terms once and matches locally, single string uses the terms endpoint)
- `get_mt_suggestion`: machine translation suggestion (credentials passed per call)
- `project_overview`: one-call project name/languages, per-stage string counts, tasks, term/file/notification counts
- `qa_check`: read-only QA candidates (placeholder/number/newline mismatch, same-as-original, length ratio, term translation not used, stage inconsistency), compact paginated, verify manually
- `get_string_context`: neighbouring strings in the same file (compact, current marked)
- Strings carry an `fp` fingerprint; `update_string`/`batch_update_strings` accept `expect`/`expectStage`/`expectTranslation` optimistic locks — stale expectations refuse the whole write

Terms:

- `list_terms` / `get_term` / `list_term_history` / `find_unused_terms` (pages through all terms and string originals, matches locally incl. variants and caseSensitive, reports unused terms with scanned counts)

Tasks:

- `list_tasks` / `get_task`
- `get_task_artifact` / `get_task_artifact_link`

Collaboration:

- `list_members` / `list_announcements` / `get_announcement`
- `list_issues` / `get_issue`

### Write

- Files: `operate_file` (folder rename via renameFolder, file merge via mergeFiles), `sync_file_stats` (recalculate file and task progress from string data)
- Strings: `update_string`, `batch_update_strings` (up to 1000 per call; prefer batch for multiple updates; deletion is not exposed)
- Translation import: `import_file_translation` (JSON items or multipart file; `hash` is recorded only, duplicate imports are no longer skipped)
- Terms: `create_term`, `update_term` (both support `variants`), `delete_term` (creator/manager only, supports `dryRun`), `import_terms` (JSON/CSV, optional overwrite)
- Tasks: `create_task`, `update_task`, `operate_task`, `update_task_strings`, `add_files_to_task` / `remove_files_from_task` (select by fileIds, name search, or recursive folder prefix; `dryRun` previews matches), `trigger_task_export`
- Project: `archive_project` / `unarchive_project` (make read-only / restore writes), `trigger_project_export`
- Discussions: `create_issue`, `reply_issue`
- Announcements: `create_announcement`, `update_announcement`, `delete_announcement` (`dryRun` supported)
- Comments: `add_comment` (string), `add_term_comment` (term), `add_announcement_comment` (announcement)

Write operations check project roles: file writes, translation imports, tasks and file labels require manager; string writes require translator or above; term creation requires project membership; term deletion is creator/manager only. Archived projects are read-only and reject writes with 403 until unarchived. String deletion and site-internal endpoints (join password, application tests) are not exposed.

## Publishing

Publishing uses Trusted Publishing (OIDC) and is triggered by a tag (`.github/workflows/publish.yml`):

1. Configure a Trusted Publisher on npmjs.com for `@paratranz/mcp`: GitHub repository
   `paratranz/mcp`, workflow `publish.yml`, empty Environment
2. Bump the version in `package.json` and commit
3. Push a tag: `git tag v0.1.0 && git push origin v0.1.0`

The workflow verifies that the tag matches the package version, runs the tests, then
publishes with `--provenance` via OIDC. No long-lived token is required. You can also
trigger it manually from Actions → Publish → Run workflow.

> First release: if npm does not allow pre-configuring a Trusted Publisher for an
> unpublished package, run `npm login` and publish once manually with
> `npm publish --access public --registry=https://registry.npmjs.org`, then add the
> Trusted Publisher configuration.

## Notes

- Tool permissions follow the token user; write endpoints check project roles (for example, file writes require manager)
- The suggestions endpoint is expensive; requests are serialized by this server

## License

[MIT](./LICENSE)

## Fork enhancements (icey9527, vs upstream paratranz/mcp)

### Attribution & safety
- Writes exchange the token for a sid session (Cookie only, no Authorization), so edits are attributed, not anonymous imports.
- Write gate: writes off by default, enable with `PARATRANZ_ALLOW_WRITE=1`; main write tools support `dryRun`.
- `PARATRANZ_SESSION_PATH` session cache shared across processes; on 401 re-reads a peer-refreshed sid, atomic writes, mitigating concurrent-subagent 401s.
- Global serial queue, tunable `PARATRANZ_MIN_INTERVAL_MS` (default 200ms); 429 retried once per Retry-After, capped at 30s.
- Errors carry method/path, 401 distinguishes token vs sid; compact JSON responses save context.

### New tools
- Comments: `list_comments` / `add_comment` / `add_term_comment` / `add_announcement_comment` / `delete_comment` (string, term and announcement comments).
- Announcement writes: `create_announcement` / `update_announcement` / `delete_announcement`.
- Task files: `add_files_to_task` / `remove_files_from_task` with file-ID, name-search or recursive folder-prefix selection and `dryRun` preview; file search via `list_files` `name` (server-side fuzzy match).
- `list_notifications`: site notifications.
- `delete_term` (creator/manager, dryRun); term create/update support `variants`.
- `find_unused_terms`: scans all terms vs string originals, paginated compact unused list.
- `project_overview`: languages, per-stage counts, tasks, term/file/notification counts in one call.
- `qa_check`: read-only placeholder/number/newline/term-usage candidates.
- `get_string_context`: neighbouring strings in the same file.

### String enhancements
- `list_strings` / `get_string` accept `terms:true` to attach matched terms.
- Optimistic lock: strings carry `fp` fingerprint; updates accept `expect`, refusing stale writes.
- `update_string` uses the effective collection path; batch auto-chunks, rejects duplicates/empties, reports partial progress.
