import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  KeyValue,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import type { ActionsQuotaSnapshot } from './protocol'

const snapshotAtom = atom<ActionsQuotaSnapshot | null>(null)
const selectedContextAtom = atom<string>('personal')
const refreshingAtom = atom<boolean>(false)
const loginErrorAtom = atom<string | null>(null)
const activeTabAtom = atom<'overview' | 'history'>('overview', 'overview', { persist: 'plugin' })

function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}

function formatDollars(n: number): string {
  if (n > 0 && n < 0.01) return `<$0.01`
  return `$${n.toFixed(2)}`
}

function quotaTone(percentUsed: number): Tone {
  if (percentUsed >= 90) return 'danger'
  if (percentUsed >= 75) return 'warning'
  return 'success'
}

async function handleRefresh(): Promise<void> {
  if (read(refreshingAtom)) return
  set(refreshingAtom, true)
  try {
    const res = await plugin.request('quota.refresh', { contextId: read(selectedContextAtom) })
    set(snapshotAtom, res.snapshot)
    set(selectedContextAtom, res.selectedContextId)
    set(refreshingAtom, res.refreshing)
  } catch {
    set(refreshingAtom, false)
  }
}

async function handleSelectContext(contextId: string): Promise<void> {
  set(selectedContextAtom, contextId)
  try {
    const res = await plugin.request('quota.selectContext', { contextId })
    set(snapshotAtom, res.snapshot)
    set(selectedContextAtom, res.selectedContextId)
    set(refreshingAtom, res.refreshing)
  } catch {
    set(refreshingAtom, false)
  }
}

async function handleOpenLogin(): Promise<void> {
  set(loginErrorAtom, null)
  try {
    const res = await plugin.request('quota.openLogin')
    if (!res.opened) {
      set(loginErrorAtom, 'Could not open the GitHub sign-in page in Orca\'s browser.')
    }
  } catch (err) {
    set(loginErrorAtom, err instanceof Error ? err.message : 'Could not open the GitHub sign-in page.')
  }
}

async function handleOpenBilling(): Promise<void> {
  const ctx = read(selectedContextAtom)
  const url =
    ctx === 'personal'
      ? 'https://github.com/settings/billing'
      : `https://github.com/organizations/${encodeURIComponent(ctx)}/settings/billing`
  await shell.openExternal(url)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('quota.updated', (payload) => {
      if (payload.selectedContextId === read(selectedContextAtom)) {
        set(snapshotAtom, payload.snapshot)
        set(refreshingAtom, payload.refreshing)
      }
    })
  )

  void plugin.request('quota.get').then((res) => {
    set(selectedContextAtom, res.selectedContextId)
    set(snapshotAtom, res.snapshot)
    set(refreshingAtom, res.refreshing)
  })
}

function HeaderBar({ snapshot, refreshing }: { snapshot: ActionsQuotaSnapshot | null; refreshing: boolean }) {
  return (
    <Row justify="between" align="center" gap="sm">
      <Stack gap="none">
        <Row gap="xs" align="center">
          <Heading level={2}>GitHub Actions</Heading>
          {snapshot?.account ? <Badge tone="neutral">{snapshot.account.plan}</Badge> : null}
        </Row>
        {snapshot?.account ? (
          <Text muted size="xs">
            {snapshot.account.name} (@{snapshot.account.login})
          </Text>
        ) : (
          <Text muted size="xs">
            Orca GitHub session
          </Text>
        )}
      </Stack>
      <Row gap="xs" align="center">
        {refreshing ? <Spinner label="Loading..." labelHidden /> : null}
        <IconButton
          icon="refresh"
          label="Refresh"
          tooltip="Fetch current usage from GitHub"
          variant="ghost"
          size="sm"
          disabled={refreshing}
          onPress={handleRefresh}
        />
        <IconButton
          icon="open-external"
          label="Open GitHub Billing"
          tooltip="Open GitHub Billing in the browser"
          variant="ghost"
          size="sm"
          onPress={handleOpenBilling}
        />
      </Row>
    </Row>
  )
}

function ContextSelector({
  snapshot,
  selectedContextId
}: {
  snapshot: ActionsQuotaSnapshot | null
  selectedContextId: string
}) {
  const contexts = snapshot?.availableContexts ?? []
  if (contexts.length <= 1) return null

  return (
    <Select
      label="Account / organization"
      labelHidden
      value={selectedContextId}
      options={contexts.map((c) => ({
        value: c.id,
        label: c.kind === 'organization' ? `Org: ${c.label}` : c.label
      }))}
      onChange={handleSelectContext}
    />
  )
}

function HeroQuotaCard({ snapshot }: { snapshot: ActionsQuotaSnapshot }) {
  const { compute, daysUntilReset } = snapshot
  const tone = quotaTone(compute.percentUsed)
  const resetText = daysUntilReset === 1 ? 'Resets tomorrow' : `Resets in ${daysUntilReset} days`

  return (
    <Box border={tone} background={tone} padding="md" radius="lg" gap="sm">
      <Row justify="between" align="center">
        <Text size="xs" weight="medium" muted>
          Remaining compute time
        </Text>
        <Badge tone={tone}>{compute.percentRemaining}% left</Badge>
      </Row>

      <Row justify="between" align="end" gap="sm">
        <Row gap="xs" align="end">
          <Heading level={1}>{formatNumber(compute.remainingMinutes)} min</Heading>
          <Text muted size="sm">
            / {formatNumber(compute.includedMinutes)} min
          </Text>
        </Row>
      </Row>

      <Progress label="Used Actions quota" labelHidden value={compute.percentUsed} />

      <Row justify="between" align="center">
        <Text size="xs" muted>
          {formatDollars(compute.usedDollars)} of {formatDollars(compute.includedDollars)} used
        </Text>
        <Text size="xs" muted>
          {resetText}
        </Text>
      </Row>
    </Box>
  )
}

function QuickStats({ snapshot }: { snapshot: ActionsQuotaSnapshot }) {
  const { compute, storage } = snapshot
  return (
    <Grid columns={2} gap="sm">
      <Box border background="card" padding="sm" radius="md" gap="xs">
        <Text size="xs" muted>
          Time used
        </Text>
        <Text size="md" weight="semibold">
          {formatNumber(compute.usedMinutes)} min
        </Text>
        <Text size="xs" muted>
          {compute.percentUsed}% of monthly quota
        </Text>
      </Box>

      <Box border background="card" padding="sm" radius="md" gap="xs">
        <Text size="xs" muted>
          Actions storage
        </Text>
        <Text size="md" weight="semibold">
          {storage.usedGb} / {storage.includedGb} GB
        </Text>
        <Text size="xs" muted>
          {storage.percentUsed}% used
        </Text>
      </Box>
    </Grid>
  )
}

function OverviewTab({ snapshot }: { snapshot: ActionsQuotaSnapshot }) {
  const { compute, bySku, account } = snapshot
  return (
    <Stack gap="md">
      <Card title="This month">
        <KeyValue
          label="Billing summary"
          items={[
            { label: 'Account', value: account ? `${account.name} (@${account.login})` : '—' },
            { label: 'Plan', value: account?.plan ?? '—' },
            { label: 'Gross usage', value: formatDollars(compute.grossDollars) },
            { label: 'Included discount', value: `-${formatDollars(compute.discountDollars)}`, tone: 'success' },
            {
              label: 'Amount due',
              value: formatDollars(compute.billableDollars),
              tone: compute.billableDollars > 0 ? 'warning' : 'neutral'
            }
          ]}
        />
      </Card>

      {bySku.length > 0 ? (
        <Card title="By runner type">
          <Table
            label="Usage by runner"
            columns={[
              { key: 'label', label: 'Runner', width: 'auto' },
              { key: 'minutes', label: 'Min', align: 'end', width: 'xs' },
              { key: 'gross', label: 'Cost', align: 'end', width: 'xs' }
            ]}
            rows={bySku.map((item) => ({
              key: item.sku,
              cells: {
                label: item.label,
                minutes: `${formatNumber(item.minutes)} m`,
                gross: formatDollars(item.grossAmount)
              }
            }))}
          />
        </Card>
      ) : (
        <Callout tone="neutral" icon="info" title="No minutes logged yet">
          <Text size="xs" muted>
            No included Actions minutes have been used yet this month.
          </Text>
        </Callout>
      )}
    </Stack>
  )
}

function HistoryTab({ snapshot }: { snapshot: ActionsQuotaSnapshot }) {
  if (snapshot.dailyUsage.length === 0) {
    return (
      <EmptyState
        icon="calendar"
        title="No minute log this month"
        description="Daily usage appears here once GitHub Actions runs in your repositories."
      />
    )
  }

  return (
    <Table
      label="Daily Actions usage"
      maxHeight="md"
      columns={[
        { key: 'date', label: 'Date', width: 'sm' },
        { key: 'label', label: 'Runner', width: 'auto' },
        { key: 'minutes', label: 'Min', align: 'end', width: 'xs' },
        { key: 'gross', label: 'Gross', align: 'end', width: 'xs', hideBelow: 'sm' }
      ]}
      rows={snapshot.dailyUsage.map((item, index) => ({
        key: `${item.date}-${item.sku}-${index}`,
        cells: {
          date: item.date,
          label: item.label,
          minutes: `${formatNumber(item.quantity)} m`,
          gross: formatDollars(item.grossAmount)
        }
      }))}
    />
  )
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const selectedContextId = read(selectedContextAtom)
  const refreshing = read(refreshingAtom)
  const loginError = read(loginErrorAtom)
  const activeTab = read(activeTabAtom)

  return (
    <Stack gap="md">
      <HeaderBar snapshot={snapshot} refreshing={refreshing} />
      <ContextSelector snapshot={snapshot} selectedContextId={selectedContextId} />

      {snapshot?.error ? (
        <Callout tone="warning" icon="warning" title="Could not update from GitHub">
          <Stack gap="sm">
            <Text size="xs">{snapshot.error}</Text>
            {!snapshot.authenticated ? (
              <Row gap="xs">
                {!snapshot.problem ? (
                  <Button size="sm" icon="link" onPress={handleOpenLogin}>
                    Sign in to GitHub
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" icon="refresh" onPress={handleRefresh} disabled={refreshing}>
                  Try again
                </Button>
              </Row>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      {loginError ? (
        <Callout tone="danger" icon="warning" title="Could not open sign-in">
          <Text size="xs">{loginError}</Text>
        </Callout>
      ) : null}

      {!snapshot ? (
        <Box border background="card" padding="lg" radius="lg" align="center" gap="sm">
          {refreshing ? (
            <>
              <Spinner label="Loading GitHub Actions data..." />
              <Text muted size="xs">
                Reading your quota from Orca's GitHub session...
              </Text>
            </>
          ) : (
            <EmptyState
              icon="zap"
              title="No data yet"
              description="Select Fetch now to read your GitHub Actions quota from Orca's GitHub session."
            >
              <Button icon="refresh" onPress={handleRefresh}>
                Fetch now
              </Button>
            </EmptyState>
          )}
        </Box>
      ) : !snapshot.authenticated ? (
        snapshot.error ? null : (
          <Callout tone="warning" icon="warning" title="Not signed in to GitHub in Orca">
            <Stack gap="sm">
              <Text size="xs">
                Orca's built-in browser has no active GitHub session. Sign in once and your Actions quota is fetched
                automatically.
              </Text>
              <Row gap="xs">
                <Button size="sm" icon="link" onPress={handleOpenLogin}>
                  Sign in to GitHub
                </Button>
                <Button size="sm" variant="ghost" icon="refresh" onPress={handleRefresh} disabled={refreshing}>
                  Try again
                </Button>
              </Row>
            </Stack>
          </Callout>
        )
      ) : (
        <>
          {snapshot.quotaUnknown ? (
            <Callout tone="neutral" icon="info" title="Unknown monthly quota">
              <Text size="xs" muted>
                GitHub reports no included quota for this account's plan.
              </Text>
            </Callout>
          ) : (
            <HeroQuotaCard snapshot={snapshot} />
          )}
          <QuickStats snapshot={snapshot} />

          <Tabs
            label="Actions details"
            value={activeTab}
            onChange={(val) => set(activeTabAtom, val === 'history' ? 'history' : 'overview')}
          >
            <Tab value="overview" label="Overview" icon="gauge">
              <OverviewTab snapshot={snapshot} />
            </Tab>
            <Tab value="history" label="History" icon="calendar">
              <HistoryTab snapshot={snapshot} />
            </Tab>
          </Tabs>

          <Separator />
          <Row justify="between" align="center">
            <Text muted size="xs">
              Updated <RelativeTime at={snapshot.fetchedAt} format="short" muted />
            </Text>
            <Text muted size="xs">
              {snapshot.quotaUnknown
                ? ''
                : `${snapshot.compute.includedDollars} USD ≈ ${formatNumber(snapshot.compute.includedMinutes)} Linux min`}
            </Text>
          </Row>
        </>
      )}
    </Stack>
  )
}
