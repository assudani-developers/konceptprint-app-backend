// Reports that tell what to do: best sellers, stock that sits, client tiers, clients who went quiet.
import { col, findById } from './db.js';
import { hydrateShowcase } from '../routes/showcases.js';

const day = 864e5;
const num = (v) => Number(v) || 0;
const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);

function sales() {
  const out = [];
  for (const s of col('showcases')) {
    if (s.quoteStatus !== 'approved' || s.cancelled) continue;
    const c = s.customerId ? findById('customers', s.customerId) : null;
    const h = hydrateShowcase(s);
    out.push({
      key: s.customerId || last10(s.phone) || String(s.company || s.clientName).toLowerCase(), client: c?.company || s.company || c?.name || s.clientName || 'Client', person: c?.name || s.clientName || '', phone: c?.mobile || s.phone || '', customerId: s.customerId || '',
      at: s.approvedAt || s.updatedAt || s.createdAt, total: num(h.quoteSummary?.total), lines: h.shortlist.map((l) => ({ productId: l.productId, name: l.productName, qty: num(l.qty), amount: num(l.total) })),
    });
  }
  for (const o of col('orders')) {
    if (o.status === 'cancelled') continue;
    const a = o.address || {};
    out.push({
      key: last10(a.phone || o.phone) || String(o.email || o.number).toLowerCase(), client: o.company || a.name || o.customerName || 'Client', person: a.name || '', phone: a.phone || o.phone || '', customerId: '',
      at: o.createdAt, total: num(o.total), lines: (o.items || []).map((i) => ({ productId: i.productId, name: i.name, qty: num(i.qty), amount: num(i.total ?? num(i.unit) * num(i.qty)) })),
    });
  }
  return out;
}

export function insights({ days = 90, now = Date.now() } = {}) {
  const all = sales();
  const since = now - days * day;
  const products = new Map();
  const lastSold = new Map();
  const clients = new Map();
  for (const o of all) {
    const at = new Date(o.at || 0).getTime();
    for (const l of o.lines) {
      if (l.productId && at > (lastSold.get(l.productId) || 0)) lastSold.set(l.productId, at);
      if (at < since) continue;
      const p = products.get(l.productId || l.name) || { productId: l.productId || '', name: findById('products', l.productId)?.name || l.name || 'Item', qty: 0, sales: 0, orders: new Set(), clients: new Set() };
      p.qty += l.qty; p.sales += l.amount; p.orders.add(o); p.clients.add(o.key);
      products.set(l.productId || l.name, p);
    }
    const c = clients.get(o.key) || { client: o.client, person: o.person, phone: o.phone, customerId: o.customerId, orders: 0, sales: 0, lastAt: 0 };
    c.orders += 1; c.sales += o.total; c.lastAt = Math.max(c.lastAt, at);
    clients.set(o.key, c);
  }
  const best = [...products.values()].map((p) => ({ ...p, orders: p.orders.size, clients: p.clients.size, sales: Math.round(p.sales) })).sort((a, b) => b.sales - a.sales || b.qty - a.qty).slice(0, 50);
  const slow = col('products').filter((p) => p.active !== false && p.unlimitedStock !== true && p.kind !== 'raw' && num(p.stock) > 0).map((p) => {
    const sold = lastSold.get(p.id) || 0;
    const from = sold || new Date(p.createdAt || 0).getTime();
    return { productId: p.id, name: p.name, sku: p.sku || '', stock: num(p.stock), value: Math.round(num(p.stock) * num(p.tiers?.[0]?.price)), lastSoldAt: sold ? new Date(sold).toISOString() : '', idleDays: Math.floor((now - from) / day) };
  }).filter((p) => p.idleDays >= days).sort((a, b) => b.value - a.value).slice(0, 100);
  // A: the clients who together bring the first 70% of sales. B: the next 20%. C: the rest.
  const ranked = [...clients.values()].sort((a, b) => b.sales - a.sales);
  const total = ranked.reduce((a, c) => a + c.sales, 0);
  let run = 0;
  const tiers = ranked.map((c) => {
    const tier = !total ? 'C' : run < total * 0.7 ? 'A' : run < total * 0.9 ? 'B' : 'C';
    run += c.sales;
    return { ...c, sales: Math.round(c.sales), tier, lastAt: new Date(c.lastAt).toISOString(), quietDays: Math.floor((now - c.lastAt) / day) };
  });
  const quiet = tiers.filter((c) => c.quietDays >= 30).sort((a, b) => b.sales - a.sales);
  return {
    days, bestSellers: best, slowStock: slow, slowValue: slow.reduce((a, p) => a + p.value, 0), clientTiers: tiers.slice(0, 300),
    tierCounts: { A: tiers.filter((c) => c.tier === 'A').length, B: tiers.filter((c) => c.tier === 'B').length, C: tiers.filter((c) => c.tier === 'C').length },
    quiet: quiet.slice(0, 300), quietCounts: { 30: quiet.length, 60: quiet.filter((c) => c.quietDays >= 60).length, 90: quiet.filter((c) => c.quietDays >= 90).length },
  };
}
