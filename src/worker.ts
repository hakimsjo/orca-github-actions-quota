/// <reference types="node" />
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseQuotaSnapshot, type RawBillingPayload } from './parser'
import type { ActionsQuotaSnapshot, QuotaResponse } from './protocol'

const execFileAsync = promisify(execFile)

const SELECTED_CONTEXT_KEY = 'quota:selectedContext'
const CACHE_PREFIX = 'quota:latest:'
const AUTO_REFRESH_AGE_MS = 60 * 60 * 1000 // 1 hour

// Orca hands workers the full path of its own CLI. On Windows that can be the
// .cmd shim, which execFile cannot run, so use the native launcher beside it.
export function resolveOrcaCli(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform
): string {
  const command = env.ORCA_CLI_COMMAND
  if (command) return platform === 'win32' ? command.replace(/\.cmd$/i, '.exe') : command
  // On Linux `orca` is usually the GNOME screen reader.
  return platform === 'linux' ? 'orca-ide' : 'orca'
}

async function runOrcaCli(args: string[], timeoutMs = 20_000): Promise<unknown> {
  const cli = resolveOrcaCli()
  try {
    const { stdout } = await execFileAsync(cli, [...args, '--json'], {
      cwd: tmpdir(),
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: { message?: string } }
    if (parsed && parsed.ok === false) {
      throw new Error(parsed.error?.message ?? 'Orca CLI returned an error')
    }
    return parsed?.result ?? parsed
  } catch (err) {
    const e = err as { code?: unknown; stdout?: string; stderr?: string; message?: string }
    if (e.code === 'ENOENT') {
      throw new Error('Could not find the Orca command line tool. Update Orca and restart the app.')
    }
    if (e.stdout) {
      try {
        const parsed = JSON.parse(e.stdout) as { error?: { message?: string } }
        if (parsed?.error?.message) throw new Error(parsed.error.message)
      } catch (inner) {
        if (inner instanceof Error && inner.message !== e.message && !inner.message.includes('JSON')) {
          throw inner
        }
      }
    }
    if (e.stderr?.trim()) {
      throw new Error(e.stderr.trim().split('\n')[0])
    }
    throw new Error(`The Orca command line tool failed (${args.slice(0, 2).join(' ')}).`)
  }
}

function billingUrlForContext(contextId: string): string {
  return contextId === 'personal'
    ? 'https://github.com/settings/billing'
    : `https://github.com/organizations/${encodeURIComponent(contextId)}/settings/billing`
}

export function buildBrowserEvalScript(contextId: string, month: number, year: number): string {
  const billingPath =
    contextId === 'personal' ? '/settings/billing' : `/organizations/${encodeURIComponent(contextId)}/settings/billing`

  return `(async () => {
    if (location.pathname.startsWith('/login') || location.pathname.startsWith('/sessions')) {
      return JSON.stringify({ authenticated: false, contextId: ${JSON.stringify(contextId)} });
    }

    const extractCustomer = (html) => {
      const re = /<script[^>]*type="application\\/json"[^>]*>([\\s\\S]*?)<\\/script>/g;
      let m;
      while ((m = re.exec(html)) !== null) {
        if (m[1].includes('"customer"') && m[1].includes('"displayId"')) {
          try {
            const data = JSON.parse(m[1]);
            if (data && data.payload && data.payload.customer) {
              return data.payload.customer;
            }
          } catch {}
        }
      }
      return null;
    };

    let customer = null;
    if (location.pathname === ${JSON.stringify(billingPath)}) {
      for (const script of document.querySelectorAll('script[type="application/json"]')) {
        const txt = script.textContent || '';
        if (txt.includes('"customer"') && txt.includes('"displayId"')) {
          try {
            const data = JSON.parse(txt);
            if (data && data.payload && data.payload.customer) {
              customer = data.payload.customer;
              break;
            }
          } catch {}
        }
      }
    }

    const [targetRes, orgsRes, personalRes] = await Promise.all([
      customer ? Promise.resolve(null) : fetch('https://github.com' + ${JSON.stringify(billingPath)}, { credentials: 'include' }),
      fetch('https://github.com/settings/organizations', { credentials: 'include' }),
      ${contextId === 'personal' ? 'Promise.resolve(null)' : "fetch('https://github.com/settings/billing', { credentials: 'include' })"}
    ]);

    const isLoginUrl = (url) => url.includes('/login') || url.includes('/sessions');
    const signedOut = () => JSON.stringify({ authenticated: false, contextId: ${JSON.stringify(contextId)} });
    if ((orgsRes && isLoginUrl(orgsRes.url)) || (targetRes && isLoginUrl(targetRes.url))) {
      return signedOut();
    }
    if (targetRes && targetRes.ok) {
      customer = extractCustomer(await targetRes.text());
    }

    let personalLogin = ${contextId === 'personal' ? 'customer.displayId' : 'null'};
    if (personalRes && personalRes.ok) {
      const personalCustomer = extractCustomer(await personalRes.text());
      if (personalCustomer && personalCustomer.displayId) {
        personalLogin = personalCustomer.displayId;
      }
    }

    const availableContexts = [
      {
        id: 'personal',
        label: personalLogin ? personalLogin + ' (Personal)' : 'Personal account',
        kind: 'personal'
      }
    ];

    if (orgsRes && orgsRes.ok) {
      const orgsHtml = await orgsRes.text();
      const seen = new Set();
      const orgRe = /href="\\/organizations\\/([^/"?#]+)\\/settings\\/profile"/g;
      let om;
      while ((om = orgRe.exec(orgsHtml)) !== null) {
        const slug = decodeURIComponent(om[1]);
        if (!seen.has(slug)) {
          seen.add(slug);
          availableContexts.push({ id: slug, label: slug, kind: 'organization' });
        }
      }
    }

    const failed = (status) => JSON.stringify({
      authenticated: true,
      contextId: ${JSON.stringify(contextId)},
      availableContexts,
      problem: status === 403 || status === 404 ? 'no-access' : 'error',
      status
    });

    if (targetRes && !targetRes.ok) return failed(targetRes.status);
    if (!customer) return failed(200);

    const headers = { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
    const [discRes, netRes] = await Promise.all([
      fetch(${JSON.stringify(billingPath)} + '/discounts?month=${month}&year=${year}&reloadKey=0&filter_included_usage=true', { credentials: 'include', headers }),
      fetch(${JSON.stringify(billingPath)} + '/net_usage?group=0&period=3&product=actions&sku=&query=', { credentials: 'include', headers })
    ]);
    for (const res of [discRes, netRes]) {
      if (isLoginUrl(res.url)) return signedOut();
      if (!res.ok) return failed(res.status);
    }
    let discJson, netJson;
    try {
      discJson = await discRes.json();
      netJson = await netRes.json();
    } catch {
      return failed(200);
    }

    return JSON.stringify({
      authenticated: true,
      contextId: ${JSON.stringify(contextId)},
      availableContexts,
      customer: {
        displayId: customer.displayId,
        name: customer.name,
        plan: customer.plan
      },
      discounts: Array.isArray(discJson.discounts) ? discJson.discounts : [],
      usage: Array.isArray(netJson.usage) ? netJson.usage : [],
      fetchedAt: Date.now()
    });
  })()`
}

export function pickPreferredWorktreeSelector(
  worktrees?: { worktreeId?: string; isActive?: boolean; identity?: { key?: string } }[]
): string {
  const preferred = worktrees?.find((w) => w.isActive) ?? worktrees?.[0]
  if (preferred?.identity?.key) return `identity:${preferred.identity.key}`
  if (preferred?.worktreeId) return `id:${preferred.worktreeId}`
  return 'active'
}

async function resolveWorkspaceSelector(): Promise<string> {
  const ps = (await runOrcaCli(['worktree', 'ps'])) as {
    worktrees?: { worktreeId?: string; isActive?: boolean; identity?: { key?: string } }[]
  }
  return pickPreferredWorktreeSelector(ps?.worktrees)
}

async function fetchRawFromOrcaBrowser(orca: OrcaWorkerApi, contextId: string): Promise<RawBillingPayload> {
  const selector = await resolveWorkspaceSelector()
  const tabListResult = (await runOrcaCli(['tab', 'list', '--worktree', selector])) as {
    tabs?: { browserPageId?: string; url?: string }[]
  }
  const existingGitHubTab = tabListResult?.tabs?.find(
    (t) =>
      typeof t.url === 'string' &&
      t.url.startsWith('https://github.com/') &&
      !t.url.includes('/login') &&
      !t.url.includes('/sessions')
  )

  let pageId = existingGitHubTab?.browserPageId
  let createdTempTab = false

  if (!pageId) {
    const targetUrl = billingUrlForContext(contextId)
    orca.log(`Opening temporary GitHub tab (${targetUrl}) with selector=${selector}`)
    const created = (await runOrcaCli(
      ['tab', 'create', '--worktree', selector, '--url', targetUrl],
      25_000
    )) as {
      browserPageId?: string
    }
    pageId = created?.browserPageId
    createdTempTab = true
  }

  if (!pageId) {
    throw new Error('Could not open a GitHub tab in Orca\'s browser.')
  }

  try {
    const now = new Date()
    const script = buildBrowserEvalScript(contextId, now.getUTCMonth() + 1, now.getUTCFullYear())
    const evalResult = (await runOrcaCli(['eval', '--page', pageId, '--expression', script], 20_000)) as {
      result?: string
    }
    if (!evalResult?.result) {
      throw new Error('Got no response from the GitHub session in Orca.')
    }
    return JSON.parse(evalResult.result) as RawBillingPayload
  } finally {
    if (createdTempTab) {
      await runOrcaCli(['tab', 'close', '--page', pageId]).catch((err) => {
        orca.log(`Failed to close temporary tab ${pageId}: ${String(err)}`)
      })
    }
  }
}

export function describeProblem(raw: RawBillingPayload): string {
  const account = !raw.contextId || raw.contextId === 'personal' ? 'your account' : raw.contextId
  if (raw.problem === 'no-access') {
    return `You do not have access to billing for ${account}. Organizations require the owner or billing manager role.`
  }
  if (raw.status && raw.status !== 200) {
    return `GitHub returned error ${raw.status} for ${account}. Try again in a moment.`
  }
  return `Could not read GitHub's billing data for ${account}. The page may have changed, or you may not have access.`
}

export async function updateStatusBar(orca: OrcaWorkerApi, snapshot: ActionsQuotaSnapshot | null): Promise<void> {
  if (!orca.host.has('statusBar.update')) return

  if (!snapshot) {
    await orca.host.call('statusBar.update', {
      id: 'quota',
      text: 'Actions: —',
      icon: 'zap',
      tone: 'neutral',
      tooltip: 'Open the GitHub Actions panel to fetch'
    })
    return
  }

  if (!snapshot.authenticated && !snapshot.problem) {
    await orca.host.call('statusBar.update', {
      id: 'quota',
      text: 'Actions: Signed out',
      icon: 'warning',
      tone: 'warning',
      tooltip: 'Sign in to GitHub in Orca\'s browser to see your Actions minutes'
    })
    return
  }

  if (snapshot.problem || snapshot.quotaUnknown) {
    await orca.host.call('statusBar.update', {
      id: 'quota',
      text: 'Actions: unknown',
      icon: 'warning',
      tone: 'warning',
      tooltip: 'Open the GitHub Actions panel for more information'
    })
    return
  }

  const { remainingMinutes, includedMinutes, percentUsed, percentRemaining } = snapshot.compute
  const tone = percentUsed >= 90 ? 'danger' : percentUsed >= 75 ? 'warning' : 'success'
  const label = snapshot.account?.login ?? 'GitHub'
  await orca.host.call('statusBar.update', {
    id: 'quota',
    text: `${label}: ${remainingMinutes.toLocaleString('en-US')}m left`,
    icon: 'zap',
    tone,
    tooltip: `GitHub Actions (${label}): ${remainingMinutes.toLocaleString('en-US')} of ${includedMinutes.toLocaleString('en-US')} min left (${percentRemaining}%)`
  })
}

async function readSelectedContext(orca: OrcaWorkerApi): Promise<string> {
  const stored = await orca.storage.get(SELECTED_CONTEXT_KEY)
  return typeof stored === 'string' && stored.length > 0 ? stored : 'personal'
}

async function readCachedSnapshot(orca: OrcaWorkerApi, contextId: string): Promise<ActionsQuotaSnapshot | null> {
  const stored = await orca.storage.get(`${CACHE_PREFIX}${contextId}`)
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    return stored as unknown as ActionsQuotaSnapshot
  }
  return null
}

export default function activate(orca: OrcaWorkerApi): void {
  const inFlightByContext = new Map<string, Promise<QuotaResponse>>()

  async function refreshQuota(contextId: string): Promise<QuotaResponse> {
    const existing = inFlightByContext.get(contextId)
    if (existing) return existing

    const task = (async () => {
      const cached = await readCachedSnapshot(orca, contextId)
      orca.panels.post('quota.updated', {
        snapshot: cached,
        refreshing: true,
        selectedContextId: contextId
      })

      try {
        const raw = await fetchRawFromOrcaBrowser(orca, contextId)
        if (raw.problem) {
          const message = describeProblem(raw)
          const snapshot: ActionsQuotaSnapshot = cached?.authenticated
            ? { ...cached, error: message }
            : {
                ...parseQuotaSnapshot({ authenticated: false, contextId, availableContexts: raw.availableContexts }),
                problem: raw.problem,
                error: message
              }
          if (!cached?.authenticated && (await readSelectedContext(orca)) === contextId) {
            await updateStatusBar(orca, snapshot)
          }
          const response: QuotaResponse = { snapshot, refreshing: false, selectedContextId: contextId }
          orca.panels.post('quota.updated', response)
          return response
        }
        const snapshot = parseQuotaSnapshot(raw)
        await orca.storage.set(`${CACHE_PREFIX}${contextId}`, snapshot as unknown as import('orca/worker').JsonValue)
        const activeContext = await readSelectedContext(orca)
        if (activeContext === contextId) {
          await updateStatusBar(orca, snapshot)
        }
        const response: QuotaResponse = {
          snapshot,
          refreshing: false,
          selectedContextId: contextId
        }
        orca.panels.post('quota.updated', response)
        return response
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        orca.log(`Refresh failed (${contextId}): ${message}`)
        const fallback: ActionsQuotaSnapshot = cached
          ? { ...cached, error: message }
          : {
              ...parseQuotaSnapshot({ authenticated: false, contextId }),
              problem: 'error',
              error: message
            }
        const response: QuotaResponse = {
          snapshot: fallback,
          refreshing: false,
          selectedContextId: contextId
        }
        orca.panels.post('quota.updated', response)
        return response
      } finally {
        inFlightByContext.delete(contextId)
      }
    })()

    inFlightByContext.set(contextId, task)
    return task
  }

  orca.panels.handle('quota.get', async (input) => {
    const contextId = input?.contextId ?? (await readSelectedContext(orca))
    const cached = await readCachedSnapshot(orca, contextId)
    const isStale = !cached || Date.now() - cached.fetchedAt > AUTO_REFRESH_AGE_MS
    if (isStale && !inFlightByContext.has(contextId)) {
      void refreshQuota(contextId)
    }
    return {
      snapshot: cached,
      refreshing: inFlightByContext.has(contextId) || isStale,
      selectedContextId: contextId
    }
  })

  orca.panels.handle('quota.refresh', async (input) => {
    const contextId = input?.contextId ?? (await readSelectedContext(orca))
    return refreshQuota(contextId)
  })

  orca.panels.handle('quota.selectContext', async ({ contextId }) => {
    await orca.storage.set(SELECTED_CONTEXT_KEY, contextId)
    const cached = await readCachedSnapshot(orca, contextId)
    await updateStatusBar(orca, cached)
    const isStale = !cached || Date.now() - cached.fetchedAt > AUTO_REFRESH_AGE_MS
    if (isStale && !inFlightByContext.has(contextId)) {
      void refreshQuota(contextId)
    }
    const response: QuotaResponse = {
      snapshot: cached,
      refreshing: inFlightByContext.has(contextId) || isStale,
      selectedContextId: contextId
    }
    orca.panels.post('quota.updated', response)
    return response
  })

  orca.panels.handle('quota.openLogin', async () => {
    const selector = await resolveWorkspaceSelector()
    const tabList = (await runOrcaCli(['tab', 'list', '--worktree', selector])) as {
      tabs?: { browserPageId?: string; url?: string }[]
    }
    let pageId = tabList?.tabs?.find((t) => typeof t.url === 'string' && t.url.includes('github.com/login'))
      ?.browserPageId

    if (!pageId) {
      const created = (await runOrcaCli(
        ['tab', 'create', '--worktree', selector, '--url', 'https://github.com/login'],
        25_000
      )) as { browserPageId?: string }
      pageId = created?.browserPageId
    }

    if (pageId) {
      await runOrcaCli(['tab', 'switch', '--worktree', selector, '--page', pageId, '--focus']).catch((err) => {
        orca.log(`Failed to focus GitHub login tab ${pageId}: ${String(err)}`)
      })
    }
    return { opened: Boolean(pageId) }
  })

  void (async () => {
    const contextId = await readSelectedContext(orca)
    const cached = await readCachedSnapshot(orca, contextId)
    await updateStatusBar(orca, cached)
  })()
}
