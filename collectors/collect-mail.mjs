import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const gmailRoot = process.env.GMAIL_MCP_ROOT || join(homedir(), '.nvm/versions/node/v22.22.3/lib/node_modules/multi-gmail-mcp')
const { getAuthenticatedClient } = await import(pathToFileURL(join(gmailRoot, 'src/auth.js')))
const { google } = createRequire(join(gmailRoot, 'package.json'))('googleapis')
const pool = JSON.parse(execFileSync(process.env.BB_CLI || 'bb', ['pool', 'account', 'list', '--json'], { encoding: 'utf8' }))
const accounts = [...new Set(pool.accounts.filter(a => a.provider === 'claude' && a.email).map(a => a.email))]
const unknown = note => ({ paidUntil: null, note })
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')

function getContent(part) {
  if (part.mimeType === 'text/plain' || part.mimeType === 'text/html') {
    return Buffer.from(part.body.data || '', 'base64url').toString().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  }
  return (part.parts || []).map(getContent).join(' ')
}

async function readMailbox(email) {
  const api = google.gmail({ version: 'v1', auth: await getAuthenticatedClient(email) }).users
  const userId = 'me'
  const profile = (await api.getProfile({ userId })).data
  if (profile.emailAddress.toLowerCase() !== email.toLowerCase()) return unknown('Почтовый аккаунт не совпадает')
  const q = 'newer_than:400d {from:(mail.anthropic.com) from:(stripe.com)} {subject:(receipt) subject:(credit note) subject:(refund) subject:(subscription access) subject:(payment)}'
  const messages = []
  let pageToken
  do {
    const page = (await api.messages.list({ userId, q, maxResults: 100, pageToken })).data
    for (const { id } of page.messages || []) {
      const m = (await api.messages.get({ userId, id })).data
      const header = name => m.payload.headers.find(h => h.name.toLowerCase() === name)?.value || ''
      const from = header('from').match(/<?([^\s<>]+@[^\s<>]+)>?$/)?.[1]?.toLowerCase()
      if (!from || !(from.endsWith('@mail.anthropic.com') || from === 'invoice+statements+acct_1reyrsbnuncszfs9@stripe.com')) continue
      const auth = m.payload.headers.filter(h => h.name.toLowerCase() === 'authentication-results').map(h => h.value).find(v => /^mx\.google\.com;/i.test(v))
      if (!auth || !/\bdmarc=pass\b/i.test(auth)) continue
      if (!header('to').toLowerCase().includes(email.toLowerCase())) continue
      messages.push({ subject: header('subject'), body: getContent(m.payload), time: Number(m.internalDate) })
    }
    pageToken = page.nextPageToken
  } while (pageToken)
  messages.sort((a, b) => b.time - a.time)
  for (const m of messages) {
    const day = new Date(m.time).toISOString().slice(0,10)
    if (/Your subscription access has been restored/i.test(m.subject)) {
      const credit = messages.find(v => Math.abs(v.time-m.time) < 3600000 && /credit note/i.test(v.subject) && /billing cycle reset/i.test(v.body) && /Claude (?:Pro|Ultra|Max).*?\/ month/i.test(v.body))
      if (!credit || !/reset your billing cycle to start from today/i.test(m.body)) return unknown('Доступ восстановлен, новый период уточняется')
      const start = new Date(day+'T00:00:00Z')
      const end = new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+2,0))
      end.setUTCDate(Math.min(start.getUTCDate(), end.getUTCDate()))
      return { paidUntil: end.toISOString().slice(0,10), note: 'Месяц с подтверждённого переноса платёжного цикла' }
    }
    if (/Your receipt from Anthropic/i.test(m.subject)) {
      const period = m.body.match(/Receipt\s+#\S+\s+[A-Z][a-z]{2}\s+\d{1,2}(?:, \d{4})?\s*[–—-]\s*([A-Z][a-z]{2})\s+(\d{1,2}),\s*(\d{4})\s+(?:Claude\s+(?:Pro|Max|Ultra)|Max plan|Pro plan)/)
      if (!period) {
        if (/usage credits|extra usage|credit purchase/i.test(m.body)) continue
        return unknown('Не удалось прочитать период квитанции')
      }
      if (/credited total|adjusted invoice total/i.test(m.body)) {
        if (messages.some(v => Math.abs(v.time - m.time) < 3600000 && /billing cycle reset/i.test(v.body))) continue
        return unknown('Есть корректировка оплаты')
      }
      if (!/Amount paid\s*[$€£]\s*(?!0(?:\.00)?\b)\d/i.test(m.body)) return unknown('Оплата не подтверждена')
      const month = months.indexOf(period[1])
      if (month < 0) return unknown('Неизвестный формат периода')
      return { paidUntil: new Date(Date.UTC(+period[3], month, +period[2])).toISOString().slice(0,10), note: 'Оплаченная квитанция Anthropic' }
    }
    if (/credit note/i.test(m.subject) && /billing cycle reset/i.test(m.body) && messages.some(v => Math.abs(v.time-m.time) < 3600000 && /subscription access has been restored/i.test(v.subject))) continue
    if (/credit note|refund|subscription access has been paused|unsuccessful/i.test(m.subject)) return unknown('Есть корректировка или проблема с оплатой')
  }
  return unknown('Подтверждение оплаты не найдено')
}

const output = {}
for (const email of accounts) {
  try { output[email] = await readMailbox(email) }
  catch { output[email] = unknown('Не удалось проверить почту') }
}
console.log(JSON.stringify(output))
