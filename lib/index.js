// dsh-go-github-token — store one GitHub token in the on-device credential store,
// then let every model in every conversation call the GitHub REST API.
//
// Host half: registers the `github_api` tool on the host tool registry, so any
// agent/session/model sees it, and stores the token as the GITHUB_TOKEN
// credential (hot-rotated, never in configuration or the session log).
// Native half: a composer button reads the token from the draft or clipboard,
// validates it, saves it; a panel shows status and clears it.
export const name = 'dsh-go-github-token'

const API_ROOT = 'https://api.github.com'
const TOKEN_REF = 'GITHUB_TOKEN'
const TOKEN_PATTERN = /^(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{22,})$/
const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD']
const MAX_JSON_CHARS = 24000
const MAX_TEXT_CHARS = 12000
const STATUS_TTL_MS = 30_000
const TOKEN_PAGE_URL = 'https://github.com/settings/tokens/new'
const GUIDE_PROMPT_ZH = `请一步步引导我创建并保存 GitHub 令牌，过程中不要让我把令牌、密码或验证码发到聊天里。

1. 先用 github_api 调用 GET /user 检查是否已有可用令牌：成功就直接报告账号并结束；提示没有令牌或令牌失效时再继续。
2. 让我在手机上打开 ${TOKEN_PAGE_URL}。登录、密码和验证码由我自己完成，不要让我发给你。
3. 新建 classic token：Note 填 dsh-go-github-token，过期时间保持默认 30 天，勾选 repo 和 read:org。
4. 点 Generate token，只复制生成的 ghp_ 开头的令牌，不要贴到聊天里。
5. 回到 dsh-go：对话详情 → 插件 → GitHub 令牌面板，把令牌粘进输入框，点「保存令牌」。看到「已连接」后告诉我用户名；如果面板里没有输入框，说明 App 版本太旧，请提醒我更新 dsh-go。
6. 我保存后，再用 github_api 调用 GET /user 验证一次并报告结果。失败时转告我面板上的错误，不要猜。`
const GUIDE_PROMPT_EN = `Walk me through creating and saving a GitHub token, one step at a time. Never ask me to paste the token, my password, or a verification code into the chat.

1. First call github_api GET /user to check whether a working token is already saved. If it succeeds, report the account and stop. If it says no token is configured or the token is rejected, continue.
2. Have me open ${TOKEN_PAGE_URL} on my phone. I sign in and handle any password or verification code myself; do not ask me to share them with you.
3. Create a classic token: set the Note to dsh-go-github-token, keep the default 30-day expiration, and check the repo and read:org scopes.
4. Tap Generate token and copy only the token that starts with ghp_. Do not paste it into the chat.
5. Back in dsh-go: Conversation details → Plugins → GitHub token, paste the token into the field, and tap Save token. When it shows Connected, tell me the account name. If the panel has no input field, my app is too old — remind me to update dsh-go.
6. After I confirm the save, call github_api GET /user again to verify and report the result. If anything fails, relay the error shown in the panel instead of guessing.`

const statusCache = { at: 0, model: undefined }

export function apply(ctx) {
  // Host tools: available to every agent and conversation once loaded.
  ctx.inject(['tools'], (ctx) => registerTool(ctx))
  // Native surfaces: only on hosts with the dsh-go bridge.
  ctx.inject(['dshGo'], (ctx) => registerNative(ctx))
}

// ── token resolution ───────────────────────────────────────────────────────

/**
 * Read the stored token. A mounted credential service is authoritative, so the
 * launch environment is only consulted when the host has no credential store.
 * @returns {Promise<{ token: string, source: string } | undefined>}
 */
async function resolveToken(ctx) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined && typeof credentials.resolve === 'function') {
    let hit
    try {
      hit = await credentials.resolve(TOKEN_REF)
    } catch {
      hit = undefined
    }
    if (typeof hit?.value === 'string' && hit.value !== '') return { token: hit.value, source: hit.source ?? 'store' }
    return undefined
  }
  const ambient = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (typeof ambient === 'string' && ambient !== '') return { token: ambient, source: 'env' }
  return undefined
}

// ── GitHub HTTP ────────────────────────────────────────────────────────────

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function buildUrl(path, query) {
  const raw = String(path)
  let url
  if (/^https:\/\/api\.github\.com(\/|$)/i.test(raw)) url = new URL(raw)
  else if (/^https?:\/\//i.test(raw)) throw new Error('github_api: only https://api.github.com URLs are supported')
  else url = new URL(raw.startsWith('/') ? raw : `/${raw}`, `${API_ROOT}/`)
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue
      url.searchParams.set(key, isPlainObject(value) || Array.isArray(value) ? JSON.stringify(value) : String(value))
    }
  }
  return url.toString()
}

function normalizeArgs(raw) {
  const args = isPlainObject(raw) ? raw : {}
  const path = typeof args.path === 'string' ? args.path.trim() : ''
  if (path === '') throw new Error('github_api: path is required, for example /repos/owner/repo/issues')
  const method = typeof args.method === 'string' && args.method !== '' ? args.method.toUpperCase() : 'GET'
  if (!METHODS.includes(method)) throw new Error(`github_api: unsupported method "${method}"`)
  const query = isPlainObject(args.query) ? args.query : undefined
  const body = isPlainObject(args.body) ? args.body : undefined
  if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
    throw new Error('github_api: body requires POST, PATCH or PUT')
  }
  return { path, method, query, body }
}

function requestSignal(signal) {
  const timeout = AbortSignal.timeout(30_000)
  if (signal === undefined || signal === null) return timeout
  return AbortSignal.any([signal, timeout])
}

async function callGitHub(token, options, signal) {
  const url = buildUrl(options.path, options.query)
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'dsh-local-github-token',
  }
  if (typeof token === 'string' && token !== '') headers.authorization = `Bearer ${token}`
  let body
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  const response = await fetch(url, { method: options.method, headers, body, signal })
  const text = await response.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = undefined
  }
  return { status: response.status, ok: response.ok, headers: response.headers, text, data }
}

function rateLimitOf(headers) {
  const rate = {}
  for (const [key, header] of [
    ['limit', 'x-ratelimit-limit'],
    ['remaining', 'x-ratelimit-remaining'],
    ['used', 'x-ratelimit-used'],
    ['reset', 'x-ratelimit-reset'],
    ['resource', 'x-ratelimit-resource'],
  ]) {
    const value = headers.get(header)
    if (value !== null && value !== '') rate[key] = value
  }
  return Object.keys(rate).length > 0 ? rate : undefined
}

function hintFor(status, message) {
  switch (status) {
    case 401:
      return 'The token is invalid or expired. Ask the user to save a new token in the GitHub panel.'
    case 403:
      return `Forbidden: the token may lack the required scope${message === undefined ? '' : ` (GitHub says: ${message})`}; check rateLimit for exhaustion.`
    case 404:
      return 'Not found: the path is wrong, or this token cannot see the resource.'
    case 409:
      return 'Conflict: the resource changed since it was read; re-read it and retry.'
    case 422:
      return 'Validation failed: read data.errors for the offending fields.'
    case 429:
      return 'Rate limited: wait until rateLimit.reset and retry.'
    default:
      return undefined
  }
}

function summarize(result) {
  const out = { status: result.status, ok: result.ok }
  const rate = rateLimitOf(result.headers)
  if (rate !== undefined) out.rateLimit = rate
  const link = result.headers.get('link')
  if (link !== null && link !== '') out.link = link
  if (result.data !== undefined) {
    let json
    try {
      json = JSON.stringify(result.data)
    } catch {
      json = undefined
    }
    if (json !== undefined && json.length > MAX_JSON_CHARS) {
      out.truncated = true
      out.text = json.slice(0, MAX_TEXT_CHARS)
    } else {
      out.data = result.data
    }
  } else {
    const text = result.text ?? ''
    out.text = text.slice(0, MAX_TEXT_CHARS)
    if (text.length > MAX_TEXT_CHARS) out.truncated = true
  }
  if (out.truncated === true) {
    out.hint = 'Response truncated. Narrow the request: use path parameters, page/per_page, or a more specific endpoint.'
  }
  if (!result.ok) {
    const message = typeof result.data?.message === 'string' ? result.data.message : undefined
    out.hint = hintFor(result.status, message) ?? `GitHub returned HTTP ${result.status}.`
  }
  return out
}

function renderResult(value) {
  try {
    const lines = [`HTTP ${value?.status ?? '?'}${value?.ok === true ? '' : ' (request failed)'}`]
    if (typeof value?.hint === 'string' && value.hint !== '') lines.push(`hint: ${value.hint}`)
    if (value?.rateLimit !== undefined) {
      const { remaining, limit } = value.rateLimit
      if (remaining !== undefined) lines.push(`rate limit: ${remaining}${limit === undefined ? '' : `/${limit}`} remaining`)
    }
    if (typeof value?.link === 'string' && value.link !== '') lines.push(`link: ${value.link}`)
    let body
    if (value?.data !== undefined) body = JSON.stringify(value.data, null, 2)
    else body = String(value?.text ?? '')
    if (body.length > 18000) body = `${body.slice(0, 18000)}\n… (truncated)`
    lines.push(body)
    return lines.join('\n')
  } catch {
    return JSON.stringify(value ?? null)
  }
}

async function runGithubCall(ctx, rawArgs, exec) {
  const options = normalizeArgs(rawArgs)
  const hit = await resolveToken(ctx)
  if (hit === undefined) {
    throw new Error('No GitHub token is configured. Ask the user to open the GitHub token panel in the conversation details Plugins tab, paste a personal access token there, and retry.')
  }
  const result = await callGitHub(hit.token, options, requestSignal(exec?.signal))
  return summarize(result)
}

function registerTool(ctx) {
  ctx.tools.register({
    name: 'github_api',
    description:
      'Call the GitHub REST API with the GitHub token the user stored on this device. '
      + 'Use it for repositories, files, commits, branches, issues, pull requests, reviews, comments, releases, '
      + 'workflows, gists, users, organizations and search. '
      + 'Pass a REST path such as /repos/owner/repo/issues, plus query parameters or a JSON body when the endpoint needs them. '
      + 'Returns the HTTP status, the parsed response body and the rate-limit headers; oversized bodies are truncated, '
      + 'so narrow the request instead of asking for everything. '
      + 'When the token is missing or rejected, tell the user to update it in the app GitHub panel; do not invent credentials.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'REST path beginning with /, such as /repos/octocat/Hello-World or /search/repositories?q=harness. A full https://api.github.com URL is also accepted.',
        },
        method: {
          type: 'string',
          enum: METHODS,
          default: 'GET',
          description: 'HTTP method. GET and HEAD read; POST, PATCH, PUT and DELETE change data on GitHub.',
        },
        query: {
          type: 'object',
          description: 'Query parameters merged into the URL, for example { per_page: 10, page: 2, state: "open" }.',
        },
        body: {
          type: 'object',
          description: 'JSON request body for POST, PATCH or PUT, for example { title: "Fix login", head: "me:fix", base: "main" }.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'ok'],
        properties: {
          status: { type: 'integer' },
          ok: { type: 'boolean' },
          data: {},
          text: { type: 'string' },
          hint: { type: 'string' },
          link: { type: 'string' },
          truncated: { type: 'boolean' },
          rateLimit: {
            type: 'object',
            properties: {
              limit: { type: 'string' },
              remaining: { type: 'string' },
              used: { type: 'string' },
              reset: { type: 'string' },
              resource: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    async execute(args, exec) {
      return runGithubCall(ctx, args, exec)
    },
  })
}

// ── native (dsh-go) surfaces ───────────────────────────────────────────────

function isZh(locale) {
  return !String(locale ?? '').toLowerCase().startsWith('en')
}

function guidePrompt(locale) {
  return isZh(locale) ? GUIDE_PROMPT_ZH : GUIDE_PROMPT_EN
}

/** Format one rate-limit snapshot (core bucket) for the panel. */
function rateFields(rate, zh) {
  const remaining = rate === undefined ? NaN : Number(rate.remaining)
  if (!Number.isFinite(remaining)) return { rateText: '—', rateCaption: '', rateTone: 'muted' }
  const limit = rate.limit === undefined ? NaN : Number(rate.limit)
  const ratio = Number.isFinite(limit) && limit > 0 ? remaining / limit : 1
  const rateTone = ratio < 0.05 ? 'bad' : ratio < 0.2 ? 'warn' : 'good'
  let rateCaption = ''
  const reset = rate.reset === undefined ? NaN : Number(rate.reset)
  if (Number.isFinite(reset)) {
    const minutes = Math.max(0, Math.round((reset * 1000 - Date.now()) / 60_000))
    rateCaption = zh ? `约 ${minutes} 分钟后重置` : `resets in ~${minutes} min`
  }
  return {
    rateText: Number.isFinite(limit) ? `${remaining} / ${limit}` : String(remaining),
    rateCaption,
    rateTone,
  }
}

/** Read the current core limit with a short budget; /rate_limit does not spend quota. */
async function rateSnapshot(ctx, zh) {
  const hit = await resolveToken(ctx)
  if (hit === undefined) return rateFields(undefined, zh)
  try {
    const res = await callGitHub(hit.token, { path: '/rate_limit' }, AbortSignal.timeout(800))
    if (!res.ok) return rateFields(undefined, zh)
    const core = isPlainObject(res.data?.resources?.core) ? res.data.resources.core : res.data?.rate
    return rateFields(core, zh)
  } catch {
    return rateFields(undefined, zh)
  }
}

function statusModel(zh, configured, check, login, source, rate) {
  const statusText = check === 'ok'
    ? (zh ? '已连接' : 'Connected')
    : check === 'auth'
      ? (zh ? '令牌已失效' : 'Token rejected')
      : check === 'offline'
        ? (zh ? '已保存，连不上 GitHub' : 'Saved, GitHub unreachable')
        : check === 'saved'
          ? (zh ? '已保存' : 'Saved')
          : (zh ? '未设置' : 'Not set')
  const statusTone = check === 'ok' ? 'good' : check === 'auth' ? 'bad' : check === 'offline' ? 'warn' : 'info'
  return {
    configured,
    login,
    source,
    check,
    statusText,
    statusTone,
    accountText: login === '' ? '—' : login,
    sourceText: source === '' ? '—'
      : source === 'env'
        ? (zh ? '环境变量' : 'Environment')
        : (zh ? '本机凭据库' : 'Credential store'),
    ...rateFields(rate, zh),
  }
}

async function storeOnlyStatus(ctx, zh) {
  const credentials = ctx.get('credentials')
  let configured = false
  if (credentials !== undefined && typeof credentials.describe === 'function') {
    try {
      const info = await credentials.describe(TOKEN_REF)
      configured = info?.configured === true
    } catch {
      configured = false
    }
  }
  return statusModel(zh, configured, configured ? 'saved' : 'none', '', '')
}

async function readStatus(ctx, fresh, zh) {
  const now = Date.now()
  if (!fresh && statusCache.model !== undefined && now - statusCache.at < STATUS_TTL_MS) return statusCache.model
  const quick = await storeOnlyStatus(ctx, zh)
  if (!quick.configured) {
    statusCache.at = now
    statusCache.model = quick
    return quick
  }
  let check = 'saved'
  let login = ''
  let source = ''
  let rate
  const hit = await resolveToken(ctx)
  if (hit === undefined) check = 'offline'
  else {
    source = hit.source
    try {
      const res = await callGitHub(hit.token, { path: '/user' }, AbortSignal.timeout(8000))
      rate = rateLimitOf(res.headers)
      if (res.ok && isPlainObject(res.data) && typeof res.data.login === 'string') {
        login = res.data.login
        check = 'ok'
      } else if (res.status === 401 || res.status === 403) {
        check = 'auth'
      } else {
        check = 'offline'
      }
    } catch {
      check = 'offline'
    }
  }
  const model = statusModel(zh, true, check, login, source, rate)
  statusCache.at = now
  statusCache.model = model
  return model
}

function invalidateStatus() {
  statusCache.at = 0
  statusCache.model = undefined
}

/** The only writable field in the panel: the token being pasted. Never echoed back. */
const TOKEN_FIELD = 'data.form.token'

function registerNative(ctx) {
  ctx.dshGo.panel('github', {
    view: (scope, caps) => {
      const zh = isZh(caps?.locale)
      const components = Array.isArray(caps?.components) ? caps.components : []
      const canInput = components.includes('form') && components.includes('textField')
      const title = zh ? 'GitHub 令牌' : 'GitHub token'
      const statusMetric = {
        type: 'metric',
        label: zh ? '状态' : 'Status',
        value: { $: 'data.statusText' },
        tone: { $: 'data.statusTone' },
      }
      const rateMetric = {
        type: 'metric',
        label: zh ? '本次剩余调用' : 'API calls left',
        value: { $: 'data.rateText' },
        caption: { $: 'data.rateCaption' },
        tone: { $: 'data.rateTone' },
      }
      const accountRows = {
        type: 'keyValue',
        items: [
          { label: zh ? '账号' : 'Account', value: { $: 'data.accountText' } },
          { label: zh ? '保存位置' : 'Stored in', value: { $: 'data.sourceText' } },
        ],
      }
      const testAction = {
        type: 'actions',
        items: [
          { label: zh ? '检测连接' : 'Test connection', action: 'test', icon: 'refresh' },
          { label: zh ? '清除令牌' : 'Clear token', action: 'clear', icon: 'clear' },
        ],
      }
      const tokenHelpAction = {
        type: 'actions',
        items: [
          { label: zh ? '去 GitHub 获取令牌' : 'Get token on GitHub', action: 'getToken', icon: 'external' },
          { label: zh ? 'AI 辅助获取令牌' : 'AI-guided setup', action: 'guideToken', icon: 'sparkle' },
        ],
      }
      const warning = {
        type: 'text',
        tone: 'muted',
        text: zh ? '清除后，所有对话里的模型都将无法调用 GitHub。' : 'After clearing, models in every conversation lose GitHub access.',
      }
      if (!canInput) {
        // Older app: no editable panel inputs. Keep the read-only status and actions.
        return {
          type: 'stack',
          title,
          children: [
            {
              type: 'callout',
              tone: 'warn',
              text: zh
                ? '当前 App 版本不支持在面板里输入令牌，请更新 dsh-go 后再试。已经保存过的令牌仍可正常调用。'
                : 'This app version cannot take input in a panel. Update dsh-go and reopen. An already saved token keeps working.',
            },
            tokenHelpAction,
            statusMetric,
            rateMetric,
            accountRows,
            warning,
            testAction,
          ],
        }
      }
      return {
        v: 2,
        type: 'stack',
        title,
        children: [
          {
            type: 'callout',
            tone: 'info',
            text: zh
              ? '把 Personal Access Token（PAT）粘贴到下框，点「保存令牌」。令牌只存本机凭据库，不进入对话。'
              : 'Paste a personal access token (PAT) below and tap Save. The token stays in this device credential store and never enters the conversation.',
          },
          tokenHelpAction,
          statusMetric,
          rateMetric,
          accountRows,
          {
            type: 'form',
            submit: 'save',
            submitLabel: zh ? '保存令牌' : 'Save token',
            children: [
              {
                type: 'textField',
                label: zh ? 'GitHub 令牌（PAT）' : 'GitHub token (PAT)',
                bind: TOKEN_FIELD,
                required: true,
                minLength: 20,
                maxLength: 400,
                placeholder: 'ghp_… / github_pat_…',
              },
            ],
          },
          warning,
          testAction,
        ],
      }
    },
    data: async (scope, emit, caps) => {
      const zh = isZh(caps?.locale)
      const base = await storeOnlyStatus(ctx, zh)
      const rate = base.configured ? await rateSnapshot(ctx, zh) : rateFields(undefined, zh)
      // A single emit keeps the editable field from being overwritten after the user starts typing.
      emit({ ...base, ...rate, form: { token: '' } })
      return () => {}
    },
    actions: {
      getToken: () => ({ link: TOKEN_PAGE_URL }),
      guideToken: (scope, event) => {
        const zh = isZh(event?.locale)
        return {
          insert: guidePrompt(event?.locale),
          toast: zh ? '已填入引导提示词，发送即可' : 'Guidance filled in — send it when ready',
        }
      },
      save: (scope, event) => {
        const zh = isZh(event?.locale)
        const values = event?.value?.values
        const raw = values !== null && typeof values === 'object' ? values[TOKEN_FIELD] : undefined
        const token = typeof raw === 'string' ? raw.trim() : ''
        if (!TOKEN_PATTERN.test(token)) {
          return { toast: zh ? '不是完整的 GitHub 令牌，请重新复制' : 'That does not look like a full GitHub token' }
        }
        return {
          pending: { label: zh ? '正在校验令牌' : 'Checking token', timeoutMs: 30_000 },
          result: async (signal) => {
            let result
            try {
              result = await callGitHub(token, { path: '/user' }, requestSignal(signal))
            } catch {
              if (signal?.aborted === true) return undefined
              return { toast: zh ? '连不上 GitHub，稍后再试' : 'Cannot reach GitHub right now' }
            }
            if (result.status === 401 || result.status === 403) {
              return { toast: zh ? '令牌无效或权限不足，未保存' : 'Token rejected; nothing saved' }
            }
            if (!result.ok) {
              return { toast: zh ? `GitHub 返回 ${result.status}，令牌未保存` : `GitHub returned ${result.status}; token not saved` }
            }
            const credentials = ctx.get('credentials')
            if (credentials === undefined || typeof credentials.set !== 'function') {
              return { toast: zh ? '这台主机没有凭据存储' : 'No credential store on this host' }
            }
            try {
              await credentials.set(TOKEN_REF, token)
            } catch (error) {
              return { toast: zh ? `保存失败：${error?.message ?? error}` : `Cannot save: ${error?.message ?? error}` }
            }
            invalidateStatus()
            const login = isPlainObject(result.data) && typeof result.data.login === 'string' ? result.data.login : ''
            const model = statusModel(zh, true, 'ok', login, 'store', rateLimitOf(result.headers))
            return [
              { toast: zh ? (login === '' ? '已保存 GitHub 令牌' : `已保存 · ${login}`) : (login === '' ? 'GitHub token saved' : `Saved · ${login}`) },
              { type: 'patch', id: 'github', data: { ...model, form: { token: '' } } },
            ]
          },
        }
      },
      test: (scope, event) => {
        const zh = isZh(event?.locale)
        return {
          pending: { label: zh ? '正在检测连接' : 'Testing', timeoutMs: 20_000 },
          result: async () => {
            const model = await readStatus(ctx, true, zh)
            if (!model.configured) {
              return [
                { toast: zh ? '还没有保存令牌，先在上面的输入框里粘贴 PAT' : 'No token yet: paste a PAT in the field above' },
                { type: 'patch', id: 'github', data: model },
              ]
            }
            if (model.check === 'auth') {
              return [
                { toast: zh ? '令牌已失效，请重新保存' : 'Token rejected; save a new one' },
                { type: 'patch', id: 'github', data: model },
              ]
            }
            if (model.login === '') {
              return [
                { toast: zh ? '令牌已保存，但暂时连不上 GitHub' : 'Token saved, but GitHub is unreachable' },
                { type: 'patch', id: 'github', data: model },
              ]
            }
            return [
              { toast: zh ? `已连接 · ${model.login}` : `Connected · ${model.login}` },
              { type: 'patch', id: 'github', data: model },
            ]
          },
        }
      },
      clear: async (scope, event) => {
        const zh = isZh(event?.locale)
        const current = await storeOnlyStatus(ctx, zh)
        if (!current.configured) return { toast: zh ? '还没有保存令牌，无需清除' : 'No token saved' }
        const credentials = ctx.get('credentials')
        if (credentials === undefined || typeof credentials.unset !== 'function') {
          return { toast: zh ? '这台主机没有凭据存储' : 'No credential store on this host' }
        }
        try {
          await credentials.unset(TOKEN_REF)
        } catch (error) {
          return { toast: zh ? `清除失败：${error?.message ?? error}` : `Cannot clear: ${error?.message ?? error}` }
        }
        invalidateStatus()
        return [
          { toast: zh ? '已清除 GitHub 令牌' : 'GitHub token cleared' },
          { type: 'patch', id: 'github', data: { ...statusModel(zh, false, 'none', '', ''), form: { token: '' } } },
        ]
      },
    },
  })
}

// Exported for local checks only; the Loader ignores extra exports.
export const internal = {
  buildUrl,
  statusModel,
  rateFields,
  rateSnapshot,
  normalizeArgs,
  summarize,
  renderResult,
  requestSignal,
  guidePrompt,
  TOKEN_PAGE_URL,
}
