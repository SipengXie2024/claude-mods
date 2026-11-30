// A channel server in place of tg-channel for tg-router's end-to-end check: it pushes the messages a
// check writes to $FAKE_CHANNEL_CMDS (a JSON object a line: content, message_id, reply_to?) into the
// session as chat $FAKE_CHANNEL_CHAT, and logs what it pushed and every tool call to $FAKE_CHANNEL_LOG.
// No Telegram is involved. It pushes nothing for its first 10 s: a notification sent before the session
// has taken the channel is dropped.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { appendFileSync, existsSync, readFileSync } from 'fs'

const cmds = process.env.FAKE_CHANNEL_CMDS!
const logPath = process.env.FAKE_CHANNEL_LOG!
const chat = process.env.FAKE_CHANNEL_CHAT!
const log = (s: string) => appendFileSync(logPath, `${new Date().toISOString()} ${s}\n`)
const mcp = new Server({ name: 'telegram', version: '1.0.0' }, { capabilities: { tools: {}, experimental: { 'claude/channel': {} } }, instructions: 'Messages arrive as <channel ...>. Reply with the reply tool.' })
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'reply', description: 'Reply in the chat.', inputSchema: { type: 'object', properties: { chat_id: { type: 'string' }, text: { type: 'string' }, reply_to: { type: 'string' } }, required: ['chat_id', 'text'] } }] }))
mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  log(`tool ${req.params.name} ${JSON.stringify(req.params.arguments)}`)
  return { content: [{ type: 'text', text: 'sent (id: 9999)' }] }
})
await mcp.connect(new StdioServerTransport())
log('connected')
let seen = 0
setTimeout(() => setInterval(() => {
  if (!existsSync(cmds)) return
  const lines = readFileSync(cmds, 'utf8').split('\n').filter(Boolean)
  for (; seen < lines.length; seen++) {
    const c = JSON.parse(lines[seen]!)
    const meta: Record<string, string> = { chat_id: chat, message_id: String(c.message_id), user: 'V', user_id: '1', ts: new Date().toISOString() }
    if (c.reply_to) meta.reply_to_message_id = String(c.reply_to)
    void mcp.notification({ method: 'notifications/claude/channel', params: { content: c.content, meta } })
    log(`pushed ${JSON.stringify(c)}`)
  }
}, 500), 10_000)
