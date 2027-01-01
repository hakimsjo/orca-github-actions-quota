import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { parseQuotaSnapshot } from './parser'
import * as main from './worker'

test('parseQuotaSnapshot computes remaining minutes and storage from GitHub billing payload', () => {
  const now = new Date('2026-11-19T12:00:00Z')
  const snapshot = parseQuotaSnapshot(
    {
      authenticated: true,
      contextId: 'acme-org',
      availableContexts: [
        { id: 'personal', label: 'octocat (Personal)', kind: 'personal' },
        { id: 'acme-org', label: 'acme-org', kind: 'organization' }
      ],
      customer: { displayId: 'acme-org', name: 'Acme Org', plan: 'free_organization' },
      discounts: [
        { currentAmount: 5.308, targetAmount: 12, targets: [{ id: 'actions_linux' }] },
        { currentAmount: 0, targetAmount: 0.125, targets: [{ id: 'actions_storage' }] }
      ],
      usage: [
        {
          sku: 'actions_linux',
          friendlySkuName: 'Actions Linux',
          unitType: 'Minutes',
          quantity: 100,
          grossAmount: 0.6,
          discountAmount: 0.6,
          netAmount: 0,
          appliedCostPerQuantity: 0.006,
          usageAt: '2026-11-19T03:44:28.247Z'
        }
      ],
      fetchedAt: now.getTime()
    },
    now
  )

  assert.equal(snapshot.authenticated, true)
  assert.equal(snapshot.contextId, 'acme-org')
  assert.equal(snapshot.account?.login, 'acme-org')
  assert.equal(snapshot.account?.plan, 'GitHub Free (Org)')
  assert.equal(snapshot.compute.includedMinutes, 2000)
  assert.equal(snapshot.compute.remainingMinutes, 1115)
  assert.equal(snapshot.storage.includedGb, 0.5)
  assert.equal(snapshot.daysUntilReset, 12)
  assert.equal(snapshot.bySku.length, 1)
})

test('worker returns fresh cached snapshot and switches context on quota.selectContext', async () => {
  const orgSnapshot = parseQuotaSnapshot(
    {
      authenticated: true,
      contextId: 'acme-org',
      availableContexts: [
        { id: 'personal', label: 'octocat (Personal)', kind: 'personal' },
        { id: 'acme-org', label: 'acme-org', kind: 'organization' }
      ],
      customer: { displayId: 'acme-org', name: 'Acme Org', plan: 'free_organization' },
      discounts: [{ currentAmount: 5.308, targetAmount: 12, targets: [{ id: 'actions_linux' }] }],
      usage: [],
      fetchedAt: Date.now()
    },
    new Date()
  )

  const host = mockHost({
    storage: {
      'quota:selectedContext': 'personal',
      'quota:latest:acme-org': orgSnapshot
    }
  })
  const worker = await mountWorker(main, { host })
  const switched = await worker.request('quota.selectContext', { contextId: 'acme-org' })
  assert.equal(switched.selectedContextId, 'acme-org')
  assert.equal(switched.refreshing, false)
  assert.equal(switched.snapshot?.compute.remainingMinutes, 1115)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('pickPreferredWorktreeSelector prefers active worktree over inactive first entry', () => {
  assert.equal(
    main.pickPreferredWorktreeSelector([
      { worktreeId: 'repo::/repo', isActive: false },
      { worktreeId: 'repo::/repo::workspace:123', isActive: true }
    ]),
    'id:repo::/repo::workspace:123'
  )
  assert.equal(
    main.pickPreferredWorktreeSelector([
      { worktreeId: 'repo::/repo', isActive: false, identity: { key: 'k1' } }
    ]),
    'identity:k1'
  )
  assert.equal(main.pickPreferredWorktreeSelector([]), 'active')
})

const emptyAccount = (plan: string) => ({
  authenticated: true,
  customer: { displayId: 'octocat', name: 'Octocat', plan },
  discounts: [],
  usage: []
})

test('an account without usage gets the allowance of its plan', () => {
  assert.equal(parseQuotaSnapshot(emptyAccount('free_user')).compute.remainingMinutes, 2000)
  assert.equal(parseQuotaSnapshot(emptyAccount('pro')).compute.remainingMinutes, 3000)
  assert.equal(parseQuotaSnapshot(emptyAccount('pro')).storage.includedGb, 1)
  assert.equal(parseQuotaSnapshot(emptyAccount('something_new')).quotaUnknown, true)
})

test('missing billing access is not reported as signed out', () => {
  const message = main.describeProblem({ authenticated: true, contextId: 'acme-org', problem: 'no-access' })
  assert.ok(message.includes('do not have access'))
  assert.ok(message.includes('acme-org'))
})

test('resolveOrcaCli works on macOS, Linux and Windows', () => {
  assert.equal(main.resolveOrcaCli({ ORCA_CLI_COMMAND: '/x/orca' }, 'darwin'), '/x/orca')
  assert.equal(main.resolveOrcaCli({ ORCA_CLI_COMMAND: 'C:\\x\\orca.cmd' }, 'win32'), 'C:\\x\\orca.exe')
  assert.equal(main.resolveOrcaCli({}, 'linux'), 'orca-ide')
  assert.equal(main.resolveOrcaCli({}, 'darwin'), 'orca')
})

async function runBrowserScript(contextId: string, respond: (url: string) => { status: number; body: string; url?: string }) {
  const page = (async (input: string) => {
    const url = input.startsWith('/') ? `https://github.com${input}` : input
    const r = respond(url)
    return {
      ok: r.status < 400,
      status: r.status,
      url: r.url ?? url,
      text: async () => r.body,
      json: async () => JSON.parse(r.body)
    }
  }) as unknown
  const run = new Function('fetch', 'location', 'document', `return ${main.buildBrowserEvalScript(contextId, 1, 2027)}`)
  return JSON.parse(await run(page, { pathname: '/' }, { querySelectorAll: () => [] }))
}

const billingPage = `<script type="application/json">${JSON.stringify({
  payload: { customer: { displayId: 'octocat', name: 'Octocat', plan: 'free_user' } }
})}</script>`

test('browser script tells apart signed out, no access, server errors and success', async () => {
  const signedOut = await runBrowserScript('acme-org', () => ({
    status: 200,
    body: '',
    url: 'https://github.com/login'
  }))
  assert.equal(signedOut.authenticated, false)

  const noAccess = await runBrowserScript('acme-org', (url) =>
    url.includes('/organizations/acme-org/') ? { status: 404, body: '' } : { status: 200, body: billingPage }
  )
  assert.equal(noAccess.problem, 'no-access')
  assert.equal(noAccess.availableContexts[0].id, 'personal')

  const broken = await runBrowserScript('personal', (url) =>
    url.includes('/discounts') ? { status: 500, body: '' } : { status: 200, body: billingPage }
  )
  assert.equal(broken.problem, 'error')
  assert.equal(broken.status, 500)

  const ok = await runBrowserScript('personal', (url) => {
    if (url.includes('/discounts')) return { status: 200, body: '{"discounts":[]}' }
    if (url.includes('/net_usage')) return { status: 200, body: '{"usage":[]}' }
    return { status: 200, body: billingPage }
  })
  assert.equal(ok.authenticated, true)
  assert.equal(ok.problem, undefined)
  assert.equal(ok.customer.plan, 'free_user')
})

test('status bar does not call a missing access or a failed fetch "signed out"', async () => {
  const texts: string[] = []
  const orca = {
    host: {
      has: () => true,
      call: async (_method: string, item: { text: string }) => void texts.push(item.text)
    }
  } as unknown as Parameters<typeof main.updateStatusBar>[0]
  const signedOut = parseQuotaSnapshot({ authenticated: false })
  await main.updateStatusBar(orca, { ...signedOut, problem: 'no-access' })
  await main.updateStatusBar(orca, { ...signedOut, problem: 'error' })
  await main.updateStatusBar(orca, signedOut)
  assert.deepEqual(texts, ['Actions: unknown', 'Actions: unknown', 'Actions: Signed out'])
})
