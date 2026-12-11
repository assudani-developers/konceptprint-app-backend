import { CATEGORIES, PRODUCTS, DEFAULT_SETTINGS as BASE_SETTINGS, buildSeed as baseBuildSeed } from './baseSeed.js';

export const DEFAULT_SETTINGS = {
  ...BASE_SETTINGS,
  retailEnabled: true,
  workspaceName: 'Koncept Print Studio',
  workspaceInitials: 'KP',
  brandColor: '#6B1D2F',
  contactPerson: '',
  whatsapp: '',
  email: 'konceptprinters@gmail.com',
  gstin: '',
  address: '',
  country: 'India',
  currency: 'INR — ₹',
  numberStyle: 'Indian · 1,00,000',
  taxLabel: 'GSTIN',
  taxName: 'GST',
  gstRate: 18,
  cgstSgst: true,
  quoteValidityDays: 7,
  quoteTerms: '• Prices are per piece and exclude taxes unless stated.\n• 50% advance with order, balance before dispatch.\n• Delivery 10–15 working days after artwork approval.\n• Branding/engraving as per approved mockup.',
  roundOff: true,
  trackStock: false,
  productionTracking: false,
  samplePickupDays: 15,
  sampleOverdueDays: 3,
  combineVariantsForSlabs: true,
  variantOptions: [
    { name: 'Size', values: ['Small', 'Medium', 'Large'] },
    { name: 'Colour', values: ['Black', 'White', 'Silver', 'Gold', 'Blue', 'Red'] },
    { name: 'Capacity', values: ['500 ml', '750 ml', '1 litre'] },
    { name: 'Finish', values: ['Matte', 'Glossy'] },
  ],
  brandingMethods: [
    'Laser engraving',
    'UV print',
    'Screen print',
    'Pad print',
    'Embroidery',
    'Sublimation',
    'DTF print',
    'Digital print',
    'Embossing',
    'Debossing',
  ],
  bankDetails: '',
  upiId: '',
  paymentDueDays: 15,
  invoiceTerms: '',
};

export function workspaceDefaults(now = new Date().toISOString()) {
  return {
    suppliers: [],
    giftBoxes: [],
    samples: [],
    purchaseOrders: [],
    dispatches: [],
    payments: [],
    mockups: [],
    team: [
      { id: 'tm-1', name: 'Koncept Owner', email: 'admin@konceptprint.in', phone: '', role: 'Owner', canSeeSupplierCost: true, active: true, createdAt: now },
    ],
    whatsapp: {
      enabled: true,
      businessNumber: '',
      welcomeReply: 'Hi! Thanks for messaging Koncept Print. Share your budget & qty and we will send a curated Showkase link right away.',
      triggers: [
        { id: 'wa-1', keyword: 'catalogue', reply: 'Browse our corporate gifting & print showcase here: ', showcaseSlug: '', active: true },
        { id: 'wa-2', keyword: 'welcome kit', reply: 'Here is our Onboarding Welcome Kit shortlist with MOQ pricing: ', showcaseSlug: '', active: true },
        { id: 'wa-3', keyword: 'sample', reply: 'Happy to dispatch physical samples to your office! Share delivery address & pincode.', showcaseSlug: '', active: true },
      ],
    },
  };
}

export function buildSeed() {
  const now = new Date().toISOString();
  return {
    ...baseBuildSeed(),
    ...workspaceDefaults(now),
  };
}
export { CATEGORIES, PRODUCTS };
