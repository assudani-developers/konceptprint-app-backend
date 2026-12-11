export const round2 = (n) => Math.round(n * 100) / 100;

export function unitPrice(product, qty, selections = {}, mode = 'print') {
  const blank = mode === 'blank' && product.blankTiers?.length;
  const list = blank ? product.blankTiers : product.tiers || [];
  const tiers = [...list].sort((a, b) => b.min - a.min);
  const tier = tiers.find((t) => qty >= t.min) || tiers[tiers.length - 1] || { price: 0 };
  let unit = Number(tier.price) || 0;
  for (const opt of product.options || []) {
    if (blank && opt.printOnly) continue;
    const v = opt.values.find((x) => x.label === selections[opt.name]) || opt.values[0];
    if (v) unit += Number(v.add) || 0;
  }
  return round2(Math.max(0, unit));
}

export const minQtyFor = (product, mode = 'print') => {
  const list = mode === 'blank' && product.blankTiers?.length ? product.blankTiers : product.tiers || [];
  return list.length ? Math.min(...list.map((t) => t.min)) : 1;
};

export function normaliseSelections(product, selections = {}, mode = 'print') {
  const out = {};
  for (const opt of product.options || []) {
    if (mode === 'blank' && opt.printOnly) continue;
    const v = opt.values.find((x) => x.label === selections[opt.name]) || opt.values[0];
    if (v) out[opt.name] = v.label;
  }
  return out;
}

export function priceView(product, user, settings) {
  const blank = product.blankEnabled && product.blankTiers?.length ? product.blankTiers : [];
  if (user?.accountType !== 'reseller') return { tiers: product.tiers, blankTiers: blank, options: product.options, priceMode: 'retail' };
  const f = 1 - (Number(settings.resellerDiscount) || 0) / 100;
  const cut = (list) => list.map((t) => ({ min: t.min, price: round2(t.price * f) }));
  if (product.resellerTiers?.length) {
    return { tiers: product.resellerTiers, blankTiers: cut(blank), retailBlankTiers: blank, options: product.options, retailTiers: product.tiers, priceMode: 'reseller' };
  }
  return {
    tiers: cut(product.tiers),
    blankTiers: cut(blank),
    retailBlankTiers: blank,
    options: (product.options || []).map((o) => ({ ...o, values: o.values.map((v) => ({ ...v, add: round2(v.add * f) })) })),
    retailTiers: product.tiers,
    priceMode: 'reseller',
  };
}

export function accountDiscount(user, settings) {
  if (user?.accountType === 'business') return { pct: Number(settings.businessDiscount) || 0, label: 'Business discount' };
  if (user?.accountType === 'reseller') return { pct: Number(user.resellerDiscount) || 0, label: 'Reseller discount' };
  return { pct: 0, label: '' };
}
