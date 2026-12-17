import type Database from 'better-sqlite3'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
type TextContent = { content: Array<{ type: 'text'; text: string }> }
import { z } from 'zod'
import { TASK_STATES } from '../lib/message-fields.js'
import type { SendMessageService } from './send-message.js'
import { TaskService } from './tasks.js'
import { findMessages } from './find-messages.js'

export const FIELDS_DESC =
  'Typed structured fields, queryable later with find_messages / list_tasks: run_id (string), branch (string), commit (7-64 lowercase hex), ' +
  'pr (int), issue (int), repo (owner/name), url, task_id (t_ + 12 hex), task_state (open|working|blocked|done). Unknown keys are refused.'

export const fieldsInput = z.record(z.string(), z.unknown())

const stateEnum = z.enum(TASK_STATES)

export interface CoordinationToolDeps {
  db: Database.Database
  sendSvc: SendMessageService
  requireAgent: () => string | { error: string; hint?: string }
  run: (fn: () => unknown) => Promise<TextContent>
  toText: (value: unknown) => TextContent
}

export function createTaskService(db: Database.Database, sendSvc: SendMessageService): TaskService {
  return new TaskService(
    db,
    (caller, address) => {
      const target = sendSvc.resolveRecipient({ from: caller, to_agent_name: address })
      return 'error' in target ? target : { agent_id: target.agent_id }
    },
    ({ from, to, subject, body, fields }) => sendSvc.send({ from, to_agent_id: to, subject, body, fields, need_reply: false }),
  )
}

export function registerCoordinationTools(server: McpServer, deps: CoordinationToolDeps): void {
  const tasks = createTaskService(deps.db, deps.sendSvc)
  const withAgent = (fn: (who: string) => unknown) => {
    const who = deps.requireAgent()
    if (typeof who !== 'string') return Promise.resolve(deps.toText(who))
    return deps.run(() => fn(who))
  }

  server.registerTool(
    'create_task',
    {
      title: 'Create task',
      description: [
        'Create a task owned by the caller and kept by the daemon, so it survives your context compaction: read it back with list_tasks / get_task.',
        'assignee is an address (name, name:device, name [ref]) or agent_id, local or on a peer device. The assignee is sent a notice carrying fields { task_id } unless notify is false.',
        'States: open, working, blocked, done. links: URLs or refs. ' + FIELDS_DESC,
      ].join(' '),
      inputSchema: z.object({
        title: z.string().min(1).max(300),
        body: z.string().max(20000).optional(),
        assignee: z.string().min(1).optional(),
        state: stateEnum.optional(),
        links: z.array(z.string()).optional(),
        fields: fieldsInput.optional(),
        notify: z.boolean().optional(),
      }).strict(),
    },
    async (args: { title: string; body?: string; assignee?: string; state?: typeof TASK_STATES[number]; links?: string[]; fields?: Record<string, unknown>; notify?: boolean }) =>
      withAgent((who) => tasks.create(who, args)),
  )

  server.registerTool(
    'update_task',
    {
      title: 'Update task',
      description: [
        'Change a task you own or are assigned: state, note (kept in its history), add_links, fields (merged). Only the owner reassigns (assignee, or null to unassign).',
        'The other party is sent a notice on a state change unless notify is false.',
        'A task lives on its owner\'s daemon. An assignee on another device has a read-only copy (it shows owned_on) for get_task and list_tasks; it reports progress by sending the owner a message with fields { task_id, task_state }.',
      ].join(' '),
      inputSchema: z.object({
        task_id: z.string().min(1),
        state: stateEnum.optional(),
        assignee: z.string().nullable().optional(),
        note: z.string().max(4000).optional(),
        add_links: z.array(z.string()).optional(),
        fields: fieldsInput.optional(),
        notify: z.boolean().optional(),
      }).strict(),
    },
    async (args: { task_id: string; state?: typeof TASK_STATES[number]; assignee?: string | null; note?: string; add_links?: string[]; fields?: Record<string, unknown>; notify?: boolean }) =>
      withAgent((who) => tasks.update(who, args)),
  )

  server.registerTool(
    'get_task',
    {
      title: 'Get task',
      description: 'One task in the caller\'s team, with its full history (who changed what, when, and by which message).',
      inputSchema: z.object({ task_id: z.string().min(1) }).strict(),
    },
    async (args: { task_id: string }) => withAgent((who) => tasks.get(who, args.task_id)),
  )

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description: [
        'List tasks in the caller\'s team. scope: mine (owned or assigned, default), owned, assigned, team.',
        'Done tasks are left out unless include_done or state asks for them. Filter by state, assignee (address), and fields (exact match on every given key).',
      ].join(' '),
      inputSchema: z.object({
        scope: z.enum(['mine', 'owned', 'assigned', 'team']).optional(),
        state: z.union([stateEnum, z.array(stateEnum)]).optional(),
        assignee: z.string().min(1).optional(),
        fields: fieldsInput.optional(),
        include_done: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }).strict(),
    },
    async (args: Parameters<TaskService['list']>[1]) => withAgent((who) => tasks.list(who, args)),
  )

  server.registerTool(
    'find_messages',
    {
      title: 'Find messages',
      description: [
        'Query mail the caller sent or received by typed fields (exact match on every given key), newest first. Read-only: it does not move the inbox cursor or mark anything read.',
        'Sent messages carry reads: which recipient read them and when. ' + FIELDS_DESC,
      ].join(' '),
      inputSchema: z.object({
        fields: fieldsInput.optional(),
        direction: z.enum(['sent', 'received', 'any']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        include_body: z.boolean().optional(),
      }).strict(),
    },
    async (args: { fields?: Record<string, unknown>; direction?: 'sent' | 'received' | 'any'; limit?: number; include_body?: boolean }) =>
      withAgent((who) => findMessages(deps.db, who, args)),
  )
}
