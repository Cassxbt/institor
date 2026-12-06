import { ago, api, basescan, countUp, el, ensApp, ext, hashscan, navShadow, reducedMotion, reveal, short, splitWords, spotlight, txLink, usd, when } from './site.js'

splitWords()
navShadow()
reveal()

const cap = s => s[0].toUpperCase() + s.slice(1)
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x))

// The hero panel starts tilted back and settles flat as it scrolls into view.
function tilt() {
  const panel = document.getElementById('panel')
  if (reducedMotion || !panel) return
  let queued = false
  const update = () => {
    queued = false
    const r = panel.getBoundingClientRect()
    const t = clamp((innerHeight - r.top) / (innerHeight * 0.85))
    const e = 1 - (1 - t) ** 3
    panel.style.transform = `rotateX(${(1 - e) * 22}deg) scale(${0.92 + 0.08 * e}) translateY(${(1 - e) * 30}px)`
  }
  addEventListener('scroll', () => queued || ((queued = true), requestAnimationFrame(update)), { passive: true })
  update()
}

// The rule, scrubbed by scroll: an illustrative agent from seed to shutdown.
function story() {
  const box = document.getElementById('story')
  const steps = [...box.querySelectorAll('.step')]
  const bars = [...document.querySelectorAll('#progress i')]
  const rows = [...document.querySelectorAll('#sim-rows > div')]
  const net = document.getElementById('sim-net')
  const fill = document.getElementById('sim-fill')
  const pill = document.getElementById('sim-pill')
  const sim = document.getElementById('sim')
  const LIMIT = 0.158
  const path = [0, 0, -0.046, -0.071, -0.171, -0.171]
  let last = -1
  const update = () => {
    const r = box.getBoundingClientRect()
    const p = clamp(-r.top / (r.height - innerHeight))
    const f = p * 5
    const i = Math.min(4, Math.floor(f))
    const local = f - i
    const value = path[i] + (path[i + 1] - path[i]) * (i >= 3 ? clamp(local * 1.6) : local)
    net.textContent = usd(value)
    net.classList.toggle('neg', value < -LIMIT)
    fill.style.width = `${clamp(-value / (LIMIT * 1.5)) * 100}%`
    sim.style.setProperty('--danger', clamp(-value / LIMIT).toFixed(3))
    const dead = value < -LIMIT
    sim.classList.toggle('dead', i === 4)
    pill.className = `pill ${dead ? 'insolvent' : 'solvent'}`
    pill.lastChild.textContent = dead ? 'insolvent' : 'solvent'
    pill.firstChild.className = `pulse ${dead ? 'down' : ''}`
    // Rows 4 and 5 only light up once the figure has actually crossed the limit.
    const reached = k => (k >= 3 ? dead && k <= i : k <= i)
    rows.forEach((row, k) => {
      row.classList.toggle('pending', !reached(k))
      row.classList.toggle('done', k >= 3 && reached(k))
    })
    if (i === last) return
    last = i
    steps.forEach((s, k) => s.classList.toggle('on', k === i))
    bars.forEach((b, k) => b.classList.toggle('on', k === i))
  }
  if (matchMedia('(max-width: 960px)').matches) {
    net.textContent = usd(-0.171)
    net.classList.add('neg')
    fill.style.width = `${clamp(0.171 / (LIMIT * 1.5)) * 100}%`
    sim.style.setProperty('--danger', '1')
    sim.classList.add('dead')
    pill.className = 'pill insolvent'
    pill.lastChild.textContent = 'insolvent'
    pill.firstChild.className = 'pulse down'
    rows.forEach((r, k) => {
      r.classList.remove('pending')
      r.classList.toggle('done', k >= 3)
    })
    return
  }
  addEventListener('scroll', () => requestAnimationFrame(update), { passive: true })
  update()
}

function namer(fleet) {
  const names = new Map([
    [fleet.parent.hedera, 'institor.eth'],
    [fleet.parent.base.toLowerCase(), 'institor.eth'],
    ['0xe9030014f5dae217d0a152f02a043567b16c1abf', 'BlockRun'],
    ['0.0.10976418', 'Rhizo'],
    ['0.0.10571514', 'Blocky402'],
  ])
  for (const a of [...fleet.agents, ...(fleet.testAgents ?? [])]) {
    if (a.hedera) names.set(a.hedera, a.ens.name)
    if (a.base) names.set(a.base.toLowerCase(), a.ens.name)
  }
  return id => names.get(String(id).toLowerCase()) ?? names.get(id) ?? short(id)
}

const CHAIN_NAMES = { 1: 'Ethereum', 295: 'Hedera', 8453: 'Base', 11155111: 'Sepolia' }
const NATIVE_ASSET = { 1: 'ETH', 295: 'HBAR', 8453: 'ETH', 11155111: 'ETH' }
const KNOWN_TOKENS = {
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 'USDC',
  '0x000000000000000000000000000000000006f89a': 'USDC',
}

function formatPaymentPreference(prefs) {
  if (!Array.isArray(prefs) || !prefs.length) return 'no payment preference set'
  return prefs
    .map(p => {
      if (p.chainId != null) {
        const chain = CHAIN_NAMES[p.chainId] ?? `chain ${p.chainId}`
        const asset = p.token ? (KNOWN_TOKENS[p.token.toLowerCase()] ?? short(p.token)) : (NATIVE_ASSET[p.chainId] ?? 'native')
        return `${asset} on ${chain}`
      }
      return p.token ? short(p.token) : `${p.chainType ?? 'custom'}:${p.chainRef ?? ''}`
    })
    .join(', then ')
}

const amountOf = r => {
  const n = Number(r.amount)
  const isUsdc = r.asset === '0.0.456858' || /USDC/i.test(String(r.asset))
  return isUsdc ? `${(n / 1e6).toFixed(4)} USDC` : `${(n / 1e8).toFixed(4)} ℏ`
}

const normTx = id => {
  const s = String(id ?? '').trim()
  const m = /^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d+)$/.exec(s)
  return m ? `${m[1]}-${m[2]}-${m[3].padStart(9, '0')}` : s.toLowerCase()
}

const logicalParentEntries = entries => {
  const out = []
  const shutdownAgents = new Set()
  const seenSweepOps = new Set()
  const seenPartialOps = new Set()
  const covered = new Map()
  const bagOf = agent => {
    let bag = covered.get(agent)
    if (!bag) {
      bag = { hedera: new Set(), tokens: new Set(), base: new Set(), restricted: new Set() }
      covered.set(agent, bag)
    }
    return bag
  }
  const addReceipts = (bag, e) => {
    for (const tx of [e.hedera_sweep, ...(e.hedera_sweeps ?? [])]) if (tx) bag.hedera.add(normTx(tx))
    for (const t of e.token_sweeps ?? []) if (t?.token && t?.tx) bag.tokens.add(`${t.token}:${normTx(t.tx)}`)
    for (const tx of [e.base_sweep, ...(e.base_sweeps ?? [])]) if (tx) bag.base.add(normTx(tx))
    for (const t of e.restricted_tokens ?? []) if (t?.token) bag.restricted.add(t.token)
  }
  const isCoveredBy = (bag, e) => {
    const hTxs = [e.hedera_sweep, ...(e.hedera_sweeps ?? [])].filter(Boolean).map(normTx)
    const tKeys = (e.token_sweeps ?? []).filter(t => t?.token && t?.tx).map(t => `${t.token}:${normTx(t.tx)}`)
    const bTxs = [e.base_sweep, ...(e.base_sweeps ?? [])].filter(Boolean).map(normTx)
    const rToks = (e.restricted_tokens ?? []).filter(t => t?.token).map(t => t.token)
    const hasReceipts = hTxs.length + tKeys.length + bTxs.length + rToks.length > 0
    return (
      !e.failed_tokens?.length &&
      hasReceipts &&
      hTxs.every(x => bag.hedera.has(x)) &&
      tKeys.every(x => bag.tokens.has(x)) &&
      bTxs.every(x => bag.base.has(x)) &&
      rToks.every(x => bag.restricted.has(x))
    )
  }
  for (const e of entries ?? []) {
    if (e?.type === 'shutdown') {
      if (shutdownAgents.has(e.agent)) continue
      shutdownAgents.add(e.agent)
      addReceipts(bagOf(e.agent), e)
      out.push(e)
      continue
    }
    if (e?.type === 'sweep' && e.partial) {
      const bag = bagOf(e.agent)
      if (e.op_id) {
        const key = `${e.agent}:${e.op_id}`
        if (seenPartialOps.has(key)) continue
        seenPartialOps.add(key)
      }
      if (shutdownAgents.has(e.agent) && isCoveredBy(bag, e)) continue
      addReceipts(bag, e)
      out.push(e)
      continue
    }
    if (e?.type === 'sweep' && !e.partial) {
      if (e.op_id) {
        const key = `${e.agent}:${e.op_id}`
        if (seenSweepOps.has(key)) continue
        seenSweepOps.add(key)
      }
      const bag = bagOf(e.agent)
      if (isCoveredBy(bag, e)) continue
      addReceipts(bag, e)
      out.push(e)
      continue
    }
    out.push(e)
  }
  return out
}

const describe = e =>
  e.type === 'spec' ? [el('b', {}, 'Rules anchored'), ` sha256 ${e.sha256.slice(0, 10)}…`]
  : e.type === 'verdict' ? [el('b', {}, e.agent.split('.')[0]), ` ${e.status}, net ${usd(Number(e.net_usd))}, headroom ${usd(Number(e.headroom_usd))}`]
  : e.type === 'shutdown' ? [el('b', {}, e.agent.split('.')[0]), ' shut down: ENS revoked, funds swept']
  : e.type === 'sweep' ? [el('b', {}, e.agent.split('.')[0]), e.partial ? ' shutdown in progress: partial sweep recorded' : ' late funds swept']
  : e.type === 'note' ? ['Note: ', e.text]
  : [e.type]

function panel(fleet, books, parent) {
  const solvent = fleet.agents.filter(a => a.ens.status === 'solvent').length
  document.getElementById('hero-status').textContent = `Live on Hedera mainnet · ${solvent} of ${fleet.agents.length} agents solvent`
  document.getElementById('panel-time').textContent = `updated ${ago(Date.parse(fleet.at) / 1000)}`
  document.getElementById('agents-rows').replaceChildren(
    ...fleet.agents.map(a => {
      const b = books[a.label]
      const limit = b?.verdict?.lossLimitUsd
      const seeded = Boolean(b && Number.isFinite(limit) && limit > 0)
      const used = seeded ? clamp(Math.max(0, -b.verdict.netUsd) / limit) : 0
      const ok = a.ens.status === 'solvent'
      return el(
        'tr',
        {},
        el('td', {}, el('div', { class: 'agent-name' }, el('span', { class: 'sigil' }, a.label[0].toUpperCase()), el('div', {}, el('b', {}, cap(a.label)), el('small', {}, a.ens.name)))),
        el('td', {}, el('span', { class: `pill ${ok ? 'solvent' : 'insolvent'}` }, el('span', { class: `pulse ${ok ? '' : 'down'}` }), a.ens.status ?? 'unset')),
        el('td', { class: `num ${b && b.totals.netUsd < 0 ? 'neg' : ''}` }, b ? usd(b.totals.netUsd) : el('span', { class: 'skeleton' }, '0.0000')),
        el('td', { class: 'hide-sm' }, el('div', { class: 'headroom' }, el('div', { class: 'track' }, el('div', { class: 'fill', 'data-w': `${used * 100}%` })), el('small', {}, !b ? 'computing' : seeded ? `${(used * 100).toFixed(1)}% of ${usd(limit, 3)}` : (b.verdict?.status ?? 'unseeded')))),
      )
    }),
  )
  requestAnimationFrame(() => document.querySelectorAll('.headroom .fill').forEach(f => (f.style.width = f.dataset.w)))
  if (parent) {
    const topic = document.getElementById('feed-topic')
    topic.href = hashscan.topic(parent.ledger)
    topic.textContent = parent.ledger
    document.getElementById('feed').replaceChildren(
      ...logicalParentEntries(parent.entries).filter(e => e.type !== 'note').reverse().slice(0, 6).map((e, k) => el('li', { style: `--k:${k}` }, el('span', { class: 'seq' }, `#${e.sequence}`), el('span', { class: 'what' }, ...describe(e)), el('span', { class: 'when' }, e.at ? ago(e.at) : ''))),
    )
  }
}

function summary(books) {
  const all = Object.values(books).filter(Boolean)
  if (!all.length) return
  const sum = f => all.reduce((a, b) => a + f(b), 0)
  const set = (id, v, fmt) => {
    const n = document.getElementById(id)
    n.classList.remove('skeleton')
    countUp(n, v, fmt)
  }
  set('s-seed', sum(b => b.verdict.seedUsd ?? 0), x => usd(x, 2))
  set('s-rev', sum(b => b.totals.revenueUsd), x => usd(x, 2))
  set('s-cost', sum(b => -b.rows.filter(r => r.kind === 'cost' && r.note?.startsWith('inference')).reduce((a, r) => a + r.usd, 0)), x => usd(x, 4))
}

// The reaper is scheduled at minute 17 of every hour (GitHub Actions, best effort).
function reaperClock() {
  const n = document.getElementById('s-reap')
  const tick = () => {
    const now = new Date()
    const next = new Date(now)
    next.setUTCMinutes(17, 0, 0)
    if (next <= now) next.setUTCHours(next.getUTCHours() + 1)
    const s = Math.floor((next - now) / 1000)
    n.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  }
  tick()
  setInterval(tick, 1000)
}

function market(m) {
  if (!m) return
  const set = (id, text, cls) => {
    const n = document.getElementById(id)
    if (!n) return
    n.classList.remove('skeleton')
    n.textContent = text
    if (cls) n.className = cls
  }
  const poolPrice = m.pool?.hbarUsd
  const oraclePrice = m.oracle?.hbarUsd
  set('m-pool', Number.isFinite(poolPrice) ? `$${poolPrice.toFixed(5)}` : '—')
  set('m-oracle', Number.isFinite(oraclePrice) ? `$${oraclePrice.toFixed(5)}` : '—')
  set('m-age', m.oracle?.updatedAt ? ago(m.oracle.updatedAt) : '—')
  set('m-verdict', 'Scout sells the verdict · 0.2 ℏ')
}

function card(agent, b) {
  const t = b?.totals
  const seeded = Boolean(b && Number.isFinite(b.verdict?.seedUsd) && Number.isFinite(b.verdict?.lossLimitUsd))
  const verifiedCount = Object.values(agent.ens.accounts ?? {}).flat().filter(a => a.verified).length
  const pref = formatPaymentPreference(agent.ens.paymentPreference)
  const baseEndpoint = agent.ens.endpoints?.x402 || agent.service.route.replace(/^GET\s+/i, '')
  const endpointText = !agent.ens.endpoints?.x402 && agent.ens.status !== 'solvent'
    ? 'endpoint cleared on ENS'
    : `GET ${baseEndpoint}${agent.service.id === 'censor.check' && !baseEndpoint.includes('?') ? '?account=0.0.<id>' : ''}`
  const node = el(
    'article',
    { class: 'card reveal' },
    el('div', { class: 'head' }, el('div', {}, el('h3', {}, cap(agent.label)), ext(ensApp(agent.ens.name), `${agent.ens.name} ↗`, 'ens')), el('span', { class: `pill ${agent.ens.status === 'solvent' ? 'solvent' : 'insolvent'}` }, el('span', { class: `pulse ${agent.ens.status === 'solvent' ? '' : 'down'}` }), agent.ens.status ?? 'unset')),
    el('p', { class: 'what' }, agent.service.description),
    el(
      'div',
      { class: 'figs' },
      el('div', {}, el('span', {}, 'Revenue'), el('b', { 'data-n': t?.revenueUsd ?? 0 }, usd(0))),
      el('div', {}, el('span', {}, 'Costs'), el('b', { 'data-n': t ? -t.costUsd : 0 }, usd(0))),
      el('div', {}, el('span', {}, 'Net'), el('b', { 'data-n': t?.netUsd ?? 0, class: t && t.netUsd < 0 ? 'neg' : '' }, usd(0))),
    ),
    el(
      'dl',
      { class: 'facts' },
      el('dt', {}, 'Account'), el('dd', {}, ext(hashscan.account(agent.hedera), agent.hedera)),
      el('dt', {}, 'Ledger'), el('dd', {}, ext(hashscan.topic(agent.ledger), `HCS ${agent.ledger}`)),
      el('dt', {}, 'Wallet'), el('dd', {}, ext(basescan.address(agent.base), `Base ${short(agent.base)}`)),
      el('dt', {}, 'Seed'), el('dd', {}, !b ? '…' : seeded ? `${usd(b.verdict.seedUsd, 2)} · loss limit ${usd(b.verdict.lossLimitUsd, 3)}` : (b.verdict?.status ?? 'unseeded')),
      el('dt', {}, 'ENS'), el('dd', {}, `${pref} (ENSIP-31) · ${verifiedCount} owned accounts signed (ENSIP-28)`),
    ),
    el('div', { class: 'endpoint' }, el('code', {}, endpointText), el('span', { class: 'price' }, `${agent.service.priceHbar} ℏ`)),
  )
  return node
}

function testAgentCard(agent, b, parent) {
  const t = b?.totals
  const seeded = Boolean(b && Number.isFinite(b.verdict?.seedUsd) && Number.isFinite(b.verdict?.lossLimitUsd))
  const shutdown = logicalParentEntries(parent?.entries).find(e => e.type === 'shutdown' && e.agent === agent.ens.name) ?? null
  const ok = agent.ens.status === 'solvent'
  const sepoliaTx = h => `https://sepolia.etherscan.io/tx/${h}`
  const hederaTxId = id => `https://hashscan.io/mainnet/transaction/${id.replace('@', '-').replace(/\.(?=\d+$)/, '-')}`

  const facts = [
    el('dt', {}, 'Account'), el('dd', {}, ext(hashscan.account(agent.hedera), agent.hedera)),
    el('dt', {}, 'Ledger'), el('dd', {}, ext(hashscan.topic(agent.ledger), `HCS ${agent.ledger}`)),
    el('dt', {}, 'Seed'), el('dd', {}, !b ? '…' : seeded ? `${usd(b.verdict.seedUsd, 2)} · loss limit ${usd(b.verdict.lossLimitUsd, 3)}` : (b.verdict?.status ?? 'unseeded')),
  ]
  if (shutdown) {
    if (Array.isArray(shutdown.ens) && shutdown.ens.length) {
      facts.push(el('dt', {}, 'ENS tx'), el('dd', {}, ...shutdown.ens.flatMap((h, i) => (i ? [' · ', ext(sepoliaTx(h), `${short(h)} ↗`)] : [ext(sepoliaTx(h), `${short(h)} ↗`)]))))
    }
    const hbarTxs = shutdown.hedera_sweeps?.length ? shutdown.hedera_sweeps : (shutdown.hedera_sweep ? [shutdown.hedera_sweep] : [])
    if (hbarTxs.length) {
      facts.push(el('dt', {}, 'Sweep'), el('dd', {}, ...hbarTxs.flatMap((tx, i) => (i ? [' · ', ext(hederaTxId(tx), `${tx} ↗`)] : [ext(hederaTxId(tx), `${tx} ↗`)]))))
    }
    if (Array.isArray(shutdown.token_sweeps) && shutdown.token_sweeps.length) {
      facts.push(el('dt', {}, 'HTS sweeps'), el('dd', {}, ...shutdown.token_sweeps.flatMap((t, i) => (i ? [' · ', ext(hederaTxId(t.tx), `${t.token} ↗`)] : [ext(hederaTxId(t.tx), `${t.token} ↗`)]))))
    }
    const baseTxs = shutdown.base_sweeps?.length ? shutdown.base_sweeps : (shutdown.base_sweep ? [shutdown.base_sweep] : [])
    if (baseTxs.length) {
      facts.push(el('dt', {}, 'Base sweep'), el('dd', {}, ...baseTxs.flatMap((h, i) => (i ? [' · ', ext(basescan.tx(h), `${short(h)} ↗`)] : [ext(basescan.tx(h), `${short(h)} ↗`)]))))
    }
    if (shutdown.at) facts.push(el('dt', {}, 'Statement'), el('dd', {}, ext(hashscan.tx(shutdown.at), `parent ledger #${shutdown.sequence} ↗`)))
  }

  return el(
    'div',
    { class: 'test-wrap reveal' },
    el('div', { class: 'test-head' }, el('span', { class: 'label' }, 'Test agent · Live shutdown proof'), el('span', { class: 'test-note' }, 'Excluded from production fleet totals, solvent count and outside revenue')),
    el(
      'article',
      { class: 'card test-card' },
      el('div', { class: 'head' }, el('div', {}, el('h3', {}, `${cap(agent.label)} (test)`), ext(ensApp(agent.ens.name), `${agent.ens.name} ↗`, 'ens')), el('span', { class: `pill ${ok ? 'solvent' : 'insolvent'}` }, el('span', { class: `pulse ${ok ? '' : 'down'}` }), agent.ens.status ?? 'unset')),
      el('p', { class: 'what' }, agent.service.description),
      el(
        'div',
        { class: 'figs' },
        el('div', {}, el('span', {}, 'Revenue'), el('b', { 'data-n': t?.revenueUsd ?? 0 }, usd(0))),
        el('div', {}, el('span', {}, 'Costs'), el('b', { 'data-n': t ? -t.costUsd : 0 }, usd(0))),
        el('div', {}, el('span', {}, 'Net'), el('b', { 'data-n': t?.netUsd ?? 0, class: t && t.netUsd < 0 ? 'neg' : '' }, usd(0))),
      ),
      el('dl', { class: 'facts' }, ...facts),
      el('div', { class: 'endpoint' }, el('code', {}, ok ? `GET ${agent.ens.endpoints?.x402 || agent.service.route.replace(/^GET\s+/i, '')}` : `GET /canary/ping → 410 Gone (cleared on ENS)`), el('span', { class: 'price' }, `${agent.service.priceHbar} ℏ`)),
    ),
  )
}

function countCards() {
  const io = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting) continue
      for (const b of e.target.querySelectorAll('b[data-n]')) countUp(b, Number(b.dataset.n), x => usd(x))
      io.unobserve(e.target)
    }
  }, { threshold: 0.35 })
  for (const c of document.querySelectorAll('.card')) io.observe(c)
}

function book(b, name) {
  const rows = [...b.rows].sort((x, y) => Number(y.time) - Number(x.time))
  document.getElementById('book').replaceChildren(
    el('thead', {}, el('tr', {}, el('th', {}, 'When'), el('th', {}, 'Kind'), el('th', {}, 'Counterparty'), el('th', {}, 'Chain'), el('th', { class: 'num' }, 'Amount'), el('th', { class: 'num' }, 'USD'), el('th', { class: 'num' }, 'Receipt'))),
    el(
      'tbody',
      {},
      rows.map((r, k) =>
        el(
          'tr',
          { class: 'enter', style: `--k:${k}` },
          el('td', { class: 't-mono' }, when(r.time)),
          el('td', {}, el('span', { class: `kind ${r.kind}` }, r.kind)),
          el('td', {}, el('div', { class: 'cell-main' }, name(r.counterparty)), r.note ? el('div', { class: 'cell-note' }, r.note) : null),
          el('td', { class: 't-mono' }, r.chain === 'eip155:8453' ? 'Base' : 'Hedera'),
          el('td', { class: 'num' }, amountOf(r)),
          el('td', { class: `num ${r.usd < 0 ? 'neg' : ''}` }, usd(r.usd)),
          el('td', { class: 'num' }, ext(txLink(r), r.chain === 'eip155:8453' ? 'BaseScan ↗' : 'HashScan ↗', 'receipt')),
        ),
      ),
    ),
    el(
      'tfoot',
      {},
      el('tr', {}, el('td', { colspan: 5 }, 'Revenue from outside the fleet'), el('td', { class: 'num' }, usd(b.totals.revenueUsd)), el('td', {})),
      el('tr', {}, el('td', { colspan: 5 }, 'Costs'), el('td', { class: 'num neg' }, usd(-b.totals.costUsd)), el('td', {})),
      el('tr', {}, el('td', { colspan: 5 }, `Net income · ${b.verdict.status}`), el('td', { class: `num ${b.totals.netUsd < 0 ? 'neg' : 'pos'}` }, usd(b.totals.netUsd)), el('td', {})),
    ),
  )
}

function timeline(parent) {
  const link = document.getElementById('ledger-link')
  link.href = hashscan.topic(parent.ledger)
  document.getElementById('timeline').replaceChildren(
    ...logicalParentEntries(parent.entries).filter(e => e.type !== 'note').reverse().map((e, k) =>
      el('li', { class: `t-${e.type} reveal`, style: `--i:${Math.min(k, 6)}` }, el('div', { class: 'meta' }, `#${e.sequence} · ${e.at ? when(e.at) : ''}`), e.at ? el('a', { class: 'body', href: hashscan.tx(e.at), target: '_blank', rel: 'noopener' }, ...describe(e)) : el('div', { class: 'body' }, ...describe(e))),
    ),
  )
}

// Real hashes from the books and the ledger drift upward; the anchored rules are marked in ember.
function hashrain(books, parent) {
  const box = document.getElementById('hashrain')
  const specs = new Set(parent?.entries.filter(e => e.type === 'spec').map(e => e.sha256) ?? [])
  const hashes = [...specs, ...Object.values(books).flatMap(b => b?.rows.filter(r => r.tx.startsWith('0x')).map(r => r.tx.slice(2)) ?? [])]
  if (!hashes.length) return
  const lines = Array.from({ length: 40 }, (_, i) => hashes[i % hashes.length])
  const rows = [...lines, ...lines].map(h => el('div', { class: specs.has(h) ? 'hit' : '' }, h))
  box.replaceChildren(el('div', { class: 'track' }, rows))
}

tilt()
story()
reaperClock()

try {
  const [fleet, mkt, parent] = await Promise.all([api('/api/fleet'), api('/api/market').catch(() => null), api('/api/parent').catch(() => null)])
  const name = namer(fleet)
  market(mkt)
  panel(fleet, {}, parent)
  if (parent) timeline(parent)

  const books = Object.fromEntries(await Promise.all(fleet.agents.map(async a => [a.label, await api(`/api/books/${a.label}`).catch(() => null)])))
  panel(fleet, books, parent)
  summary(books)
  document.getElementById('cards').replaceChildren(...fleet.agents.map(a => card(a, books[a.label])))

  const testBox = document.getElementById('test-agent')
  if (testBox && fleet.testAgents?.length) {
    const testBooks = Object.fromEntries(await Promise.all(fleet.testAgents.map(async a => [a.label, await api(`/api/books/${a.label}`).catch(() => null)])))
    testBox.hidden = false
    testBox.replaceChildren(...fleet.testAgents.map(a => testAgentCard(a, testBooks[a.label], parent)))
  }

  spotlight('.card')
  hashrain(books, parent)

  const tabs = document.getElementById('tabs')
  const select = label => {
    for (const t of tabs.children) t.setAttribute('aria-selected', String(t.dataset.label === label))
    if (books[label]) book(books[label], name)
  }
  tabs.replaceChildren(...fleet.agents.map(a => el('button', { role: 'tab', 'data-label': a.label }, cap(a.label))))
  tabs.addEventListener('click', e => e.target.dataset.label && select(e.target.dataset.label))
  select(fleet.agents[0].label)

  reveal()
  countCards()
} catch (e) {
  document.getElementById('hero-pulse')?.classList.add('down')
  document.getElementById('panel-time').textContent = 'load failed'
  document.getElementById('agents-rows').replaceChildren(el('tr', {}, el('td', { colspan: 4, class: 'neg' }, `Could not load live fleet data: ${e.message}`)))
}
