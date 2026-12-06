// Shared by every page: data access, formatting, explorer links and motion.
export const api = path => fetch(path).then(r => (r.ok ? r.json() : Promise.reject(new Error(`${path} ${r.status}`))))

export const hashscan = {
  account: id => `https://hashscan.io/mainnet/account/${id}`,
  topic: id => `https://hashscan.io/mainnet/topic/${id}`,
  tx: ts => `https://hashscan.io/mainnet/transaction/${ts}`,
}
export const basescan = {
  address: a => `https://basescan.org/address/${a}`,
  tx: h => `https://basescan.org/tx/${h}`,
}
export const ensApp = name => `https://sepolia.app.ens.domains/${name}`
export const txLink = row => (row.chain === 'eip155:8453' ? basescan.tx(row.tx) : hashscan.tx(row.time))

export const usd = (x, digits = 4) => `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(digits)}`
export const short = s => (/^0x[0-9a-f]{20,}$/i.test(s) ? `${s.slice(0, 6)}…${s.slice(-4)}` : s)
export const when = ts =>
  new Date(Number(ts) * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'
export const ago = ts => {
  const s = Math.max(0, Date.now() / 1000 - Number(ts))
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`
}

export const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs))
    if (k === 'class') node.className = v
    else if (k === 'style') node.style.cssText = v
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v)
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : String(c))
  return node
}
export const ext = (href, text, cls = 'ext') => el('a', { href, target: '_blank', rel: 'noopener', class: cls }, text)

export const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches

// Splits a headline into words that rise out of a blur one after another.
export function splitWords(root = document) {
  for (const node of root.querySelectorAll('[data-words]')) {
    let k = 0
    const walk = parent => {
      for (const child of [...parent.childNodes]) {
        if (child.nodeType === Node.TEXT_NODE) {
          const parts = child.textContent.split(/(\s+)/)
          child.replaceWith(...parts.map(p => (/^\s*$/.test(p) ? document.createTextNode(p) : el('span', { class: 'w', style: `--k:${k++}` }, p))))
        } else walk(child)
      }
    }
    walk(node)
  }
}

export function reveal(root = document) {
  for (const group of root.querySelectorAll('[data-stagger]')) [...group.children].forEach((c, i) => (c.classList.add('reveal'), c.style.setProperty('--i', i)))
  const io = new IntersectionObserver(
    entries => {
      for (const e of entries)
        if (e.isIntersecting) {
          e.target.classList.add('in')
          io.unobserve(e.target)
        }
    },
    { rootMargin: '0px 0px -10% 0px', threshold: 0.05 },
  )
  for (const node of root.querySelectorAll('.reveal:not(.in)')) io.observe(node)
}

export function countUp(node, value, format, ms = 1400) {
  if (reducedMotion) return void (node.textContent = format(value))
  const start = performance.now()
  const step = now => {
    const t = Math.min(1, (now - start) / ms)
    node.textContent = format(value * (1 - (1 - t) ** 4))
    if (t < 1) requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
}

export function navShadow() {
  const nav = document.querySelector('.nav')
  const onScroll = () => nav?.classList.toggle('scrolled', scrollY > 8)
  addEventListener('scroll', onScroll, { passive: true })
  onScroll()
}

// A soft light follows the pointer across cards.
export function spotlight(selector) {
  for (const card of document.querySelectorAll(selector))
    card.addEventListener('pointermove', e => {
      const r = card.getBoundingClientRect()
      card.style.setProperty('--mx', `${e.clientX - r.left}px`)
      card.style.setProperty('--my', `${e.clientY - r.top}px`)
    })
}
