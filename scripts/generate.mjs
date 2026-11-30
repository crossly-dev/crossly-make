#!/usr/bin/env node
// Generates the Make custom app definition (src/** + makecomapp.json) from
//   - scripts/data/operations.json  (the operations this app exposes)
//   - scripts/data/events.json      (the webhook events + sample payloads, from crossly.net/docs/api-webhooks)
//   - the public OpenAPI spec       (output field names/types), passed with --spec <file>
//
//   curl -sSL -o seller.json https://crossly.net/openapi/seller.json
//   node scripts/generate.mjs --spec seller.json
//
// Zero dependencies. Every generated file is strict JSON so it also passes scripts/validate.mjs.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const argSpec = process.argv.indexOf('--spec');
if (argSpec === -1) {
  console.error('usage: node scripts/generate.mjs --spec <seller.json>');
  process.exit(2);
}
const spec = JSON.parse(readFileSync(process.argv[argSpec + 1], 'utf8'));
const { operations, platforms } = JSON.parse(readFileSync(join(root, 'scripts/data/operations.json'), 'utf8'));
const events = JSON.parse(readFileSync(join(root, 'scripts/data/events.json'), 'utf8'));
const opByKey = Object.fromEntries(operations.map((o) => [o.key, o]));

// ---------------------------------------------------------------- spec helpers
const deref = (x) => {
  let n = 0;
  while (x && x.$ref && n++ < 20) x = x.$ref.replace(/^#\//, '').split('/').reduce((a, k) => a[k], spec);
  return x;
};
const props = (x) => {
  x = deref(x);
  if (!x) return {};
  if (x.allOf) return Object.assign({}, ...x.allOf.map(props));
  return x.properties || {};
};
const responseSchema = (op) => {
  const o = spec.paths[op.path]?.[op.method.toLowerCase()];
  if (!o) throw new Error(`operation not in spec: ${op.method} ${op.path}`);
  if (o.operationId !== op.operationId) throw new Error(`operationId drift for ${op.method} ${op.path}: ${o.operationId}`);
  const r = deref(o.responses['200'] || o.responses['201']);
  return r?.content?.['application/json']?.schema;
};
const schemaByName = (n) => {
  const s = spec.components.schemas[n];
  if (!s) throw new Error(`schema not in spec: ${n}`);
  return s;
};
const label = (k) =>
  k
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase())
    .replace(/\bId\b/g, 'ID')
    .replace(/\bUrl\b/g, 'URL')
    .replace(/\bSku\b/g, 'SKU');

function field(name, sch, depth = 0) {
  sch = deref(sch) || {};
  if (sch.allOf) sch = { type: 'object', properties: props(sch) };
  if (sch.anyOf || sch.oneOf) {
    const first = (sch.anyOf || sch.oneOf).map(deref).find((x) => x && x.type !== 'null') || {};
    sch = first;
  }
  const f = { name, label: label(name) };
  if (sch.description) f.help = sch.description.slice(0, 300);
  const t = sch.type;
  if (t === 'string' && sch.format === 'date-time') f.type = 'date';
  else if (t === 'string' || sch.enum) f.type = 'text';
  else if (t === 'number' || t === 'integer') f.type = 'number';
  else if (t === 'boolean') f.type = 'boolean';
  else if (t === 'array') {
    f.type = 'array';
    const it = deref(sch.items) || {};
    if ((it.type === 'object' || it.properties || it.allOf) && depth < 1) {
      const sub = Object.entries(props(it)).map(([k, v]) => field(k, v, depth + 1));
      if (sub.length) f.spec = sub;
    } else if (it.type && it.type !== 'object') {
      f.spec = { type: field('value', it, depth + 1).type };
    }
  } else if (t === 'object' || sch.properties) {
    f.type = 'collection';
    const sub = depth < 1 ? Object.entries(props(sch)).map(([k, v]) => field(k, v, depth + 1)) : [];
    if (sub.length) f.spec = sub;
  } else f.type = 'any';
  return f;
}
const fieldsOf = (sch) => Object.entries(props(sch)).map(([k, v]) => field(k, v));
const itemFields = (op, listKey = 'data') => {
  const s = props(responseSchema(op))[listKey];
  if (!s) throw new Error(`${op.key}: no ${listKey} in response`);
  return fieldsOf(deref(s).items);
};
const mergeFields = (...lists) => {
  const out = new Map();
  for (const l of lists) for (const f of l) out.set(f.name, f);
  return [...out.values()];
};

// infer interface fields from a sample payload (webhook events; no schema in the spec)
function inferField(name, v, depth = 0) {
  const f = { name, label: label(name) };
  if (v === null || v === undefined) f.type = /At$/.test(name) ? 'date' : 'text';
  else if (typeof v === 'number') f.type = 'number';
  else if (typeof v === 'boolean') f.type = 'boolean';
  else if (typeof v === 'string') f.type = /^\d{4}-\d\d-\d\dT/.test(v) ? 'date' : 'text';
  else if (Array.isArray(v)) {
    f.type = 'array';
    if (v.length && typeof v[0] === 'object' && v[0] !== null && depth < 1) f.spec = Object.entries(v[0]).map(([k, x]) => inferField(k, x, depth + 1));
    else if (v.length) f.spec = { type: inferField('value', v[0], depth + 1).type };
  } else {
    f.type = 'collection';
    f.spec = Object.entries(v).map(([k, x]) => inferField(k, x, depth + 1));
  }
  return f;
}

// ---------------------------------------------------------------- shared params
const platformOptions = platforms.map((p) => ({ label: label(p), value: p }));
const carrierOptions = [
  ['usps', 'USPS'], ['ups', 'UPS'], ['fedex', 'FedEx'], ['dhl', 'DHL'],
  ['canada_post', 'Canada Post'], ['royal_mail', 'Royal Mail'], ['australia_post', 'Australia Post'], ['other', 'Other'],
].map(([value, l]) => ({ label: l, value }));
const P = {
  listingId: { name: 'id', label: 'Listing', type: 'select', required: true, options: 'rpc://listListings', help: 'The Crossly listing ID (UUID).' },
  inventoryId: { name: 'id', label: 'Inventory item', type: 'select', required: true, options: 'rpc://listInventoryItems', help: 'The inventory item ID (UUID).' },
  orderId: { name: 'id', label: 'Order', type: 'select', required: true, options: 'rpc://listOrders', help: 'The Crossly order ID (UUID).' },
  offerId: { name: 'id', label: 'Offer', type: 'select', required: true, options: 'rpc://listPendingOffers', help: 'The offer ID (UUID).' },
  limit: { name: 'limit', label: 'Limit', type: 'uinteger', default: 100, help: 'Maximum number of records to return in one execution.' },
  updatedSince: { name: 'updatedSince', label: 'Updated since', type: 'date', help: 'Only rows created or changed at or after this time (ISO 8601).' },
};

const listingData = [
  { name: 'title', label: 'Title', type: 'text' },
  { name: 'description', label: 'Description', type: 'text', multiline: true },
  { name: 'price', label: 'Price', type: 'number', help: 'Listing price in your currency (dollars, not cents).' },
  { name: 'images', label: 'Images', type: 'array', spec: { type: 'url', label: 'Image URL' }, help: 'HTTPS image URLs; the first is the primary photo.' },
  { name: 'condition', label: 'Condition', type: 'select', options: ['new_with_tags', 'new_without_tags', 'like_new', 'good_used', 'fair'].map((v) => ({ label: label(v.replace(/_/g, ' ')), value: v })) },
  { name: 'brand', label: 'Brand', type: 'text' },
  { name: 'size', label: 'Size', type: 'text' },
  { name: 'sku', label: 'SKU', type: 'text' },
  { name: 'tags', label: 'Tags', type: 'array', spec: { type: 'text', label: 'Tag' } },
  { name: 'weightLb', label: 'Package weight (lb)', type: 'number' },
  { name: 'weightOz', label: 'Package weight (oz)', type: 'number' },
];
// No description or price: an inventory item has neither (migration 0196 dropped both columns and the API
// drops them). They belong to the listing.
const inventoryFields = [
  { name: 'originalPrice', label: 'Original price (MSRP)', type: 'number' },
  { name: 'brand', label: 'Brand', type: 'text' },
  { name: 'size', label: 'Size', type: 'text' },
  listingData[4],
  { name: 'color', label: 'Colors', type: 'array', spec: { type: 'text', label: 'Color' } },
  { name: 'tags', label: 'Tags', type: 'array', spec: { type: 'text', label: 'Tag' } },
  { name: 'sku', label: 'SKU', type: 'text' },
  { name: 'quantity', label: 'Quantity', type: 'uinteger' },
  listingData[3],
  { name: 'notes', label: 'Private notes', type: 'text', multiline: true },
];
const platformsMulti = (required) => ({ name: 'platforms', label: 'Platforms', type: 'select', multiple: true, required, options: platformOptions, help: 'Marketplace IDs. Only platforms you have connected in Crossly will publish.' });

// ---------------------------------------------------------------- module definitions
const interfaces = {
  listing: () => mergeFields(fieldsOf(responseSchema(opByKey['listing.get']))),
  inventory: () => mergeFields(itemFields(opByKey['inventory.list']), fieldsOf(responseSchema(opByKey['inventory.get']))),
  order: () => fieldsOf(responseSchema(opByKey['order.get'])),
};

const modules = [
  {
    name: 'getAccount', op: 'me.get', type: 'action', crud: 'read', label: 'Get my account', description: 'Returns the authenticated Crossly account, plan and token scopes.',
    params: [],
    comm: { url: '/v1/me', method: 'GET', response: { output: '{{body}}' } },
    iface: () => fieldsOf(responseSchema(opByKey['me.get'])),
  },
  // Listings
  {
    name: 'getListing', op: 'listing.get', type: 'action', crud: 'read', label: 'Get a listing', description: 'Gets one listing with its platform rows.',
    params: [P.listingId],
    comm: { url: '/v1/listings/{{parameters.id}}', method: 'GET', response: { output: '{{body}}' } },
    iface: interfaces.listing,
  },
  {
    name: 'createListing', op: 'listing.create', type: 'action', crud: 'create', label: 'Create a listing (crosspost)', description: 'Creates a listing and crossposts it to the chosen marketplaces.',
    params: [
      platformsMulti(true),
      { name: 'inventoryItemId', label: 'Inventory item', type: 'select', options: 'rpc://listInventoryItems', help: 'Recommended: the listing inherits the item defaults and sales cascade to it.' },
      { name: 'data', label: 'Listing fields', type: 'collection', required: true, spec: listingData, help: 'Merged on top of the inventory item defaults.' },
      { name: 'createInventoryItem', label: 'Also create the inventory item', type: 'boolean', help: 'With no inventory item selected, create one from the listing fields.' },
      { name: 'clientReferenceId', label: 'Client reference ID', type: 'text', help: 'Your own ID (<=100 chars). Repeating it returns the existing listing instead of creating a duplicate.' },
    ],
    comm: { url: '/v1/listings', method: 'POST', body: '{{parameters}}', response: { output: '{{body}}' } },
    iface: () => fieldsOf(responseSchema(opByKey['listing.create'])),
  },
  {
    name: 'updateListing', op: 'listing.update', type: 'action', crud: 'update', label: 'Update a listing', description: 'Edits a listing and pushes the change to its live marketplace copies.',
    params: [P.listingId, { name: 'changes', label: 'Changes', type: 'collection', required: true, spec: listingData }, { ...platformsMulti(false), help: 'Leave empty to push the edit everywhere the listing is live.' }],
    comm: { url: '/v1/listings/{{parameters.id}}', method: 'PATCH', body: "{{omit(parameters, 'id')}}", response: { output: '{{body}}' } },
    iface: () => fieldsOf(responseSchema(opByKey['listing.update'])),
  },
  {
    name: 'delistListing', op: 'listing.delist', type: 'action', crud: 'delete', label: 'Delist a listing', description: 'Delists a listing everywhere, or only on some platforms.',
    params: [P.listingId, { name: 'platforms', label: 'Only these platforms', type: 'text', help: 'Comma-separated platform IDs, e.g. "poshmark,mercari". Leave empty to delist everywhere.' }],
    comm: { url: '/v1/listings/{{parameters.id}}', method: 'DELETE', qs: { platforms: '{{parameters.platforms}}' }, response: { output: '{{body}}' } },
    iface: () => fieldsOf(responseSchema(opByKey['listing.delist'])),
  },
  {
    name: 'searchListings', op: 'listing.list', type: 'search', label: 'Search listings', description: 'Lists listings, filtered by platform, status, SKU, tag or change time.',
    params: [
      { name: 'platform', label: 'Platform', type: 'select', options: platformOptions },
      { name: 'status', label: 'Status', type: 'text' },
      { name: 'sku', label: 'SKU', type: 'text', help: 'Exact SKU match.' },
      { name: 'tag', label: 'Tag', type: 'text', help: 'Listings carrying any of these tags (comma-separated).' },
      P.updatedSince,
      { name: 'stillLive', label: 'Still live somewhere', type: 'boolean' },
      P.limit,
    ],
    list: { url: '/v1/listings', qs: ['platform', 'status', 'sku', 'tag', 'updatedSince', 'stillLive'] },
    iface: () => itemFields(opByKey['listing.list']),
  },
  // Inventory
  {
    name: 'getInventoryItem', op: 'inventory.get', type: 'action', crud: 'read', label: 'Get an inventory item', description: 'Gets one inventory item with its platform listings.',
    params: [P.inventoryId],
    comm: { url: '/v1/inventory/{{parameters.id}}', method: 'GET', response: { output: '{{body}}' } },
    iface: interfaces.inventory,
  },
  {
    name: 'createInventoryItem', op: 'inventory.create', type: 'action', crud: 'create', label: 'Create an inventory item', description: 'Adds an item to your Crossly inventory.',
    params: [{ name: 'defaultTitle', label: 'Title', type: 'text', required: true, help: '1-140 characters.' }, ...inventoryFields],
    comm: { url: '/v1/inventory', method: 'POST', body: '{{parameters}}', response: { output: '{{body}}' } },
    iface: interfaces.inventory,
  },
  {
    name: 'updateInventoryItem', op: 'inventory.update', type: 'action', crud: 'update', label: 'Update an inventory item', description: 'Partially updates an inventory item. Does not push to live listings; use Update a listing for that.',
    params: [P.inventoryId, { name: 'defaultTitle', label: 'Title', type: 'text' }, ...inventoryFields],
    comm: { url: '/v1/inventory/{{parameters.id}}', method: 'PATCH', body: "{{omit(parameters, 'id')}}", response: { output: '{{body}}' } },
    iface: interfaces.inventory,
  },
  {
    name: 'setStock', op: 'inventory.setQuantity', type: 'action', crud: 'update', label: 'Set stock', description: 'Sets, increases or decreases the available stock of one or more items; live listings follow (0 delists).',
    params: [
      { name: 'ids', label: 'Inventory items', type: 'array', required: true, spec: { type: 'text', label: 'Inventory item ID' } },
      { name: 'mode', label: 'Mode', type: 'select', required: true, default: 'set', options: [{ label: 'Set to', value: 'set' }, { label: 'Increase by', value: 'increase' }, { label: 'Decrease by', value: 'decrease' }] },
      { name: 'value', label: 'Quantity', type: 'uinteger', required: true, help: 'Available stock (reserved units of open orders are kept).' },
      { name: 'syncMarketplaces', label: 'Sync marketplaces', type: 'boolean', default: true },
    ],
    comm: { url: '/v1/inventory/bulk-quantity', method: 'POST', body: '{{parameters}}', response: { output: '{{body}}' } },
    iface: () => fieldsOf(responseSchema(opByKey['inventory.setQuantity'])),
  },
  {
    name: 'searchInventory', op: 'inventory.list', type: 'search', label: 'Search inventory', description: 'Lists inventory items, filtered by status, SKU, platform or change time.',
    params: [
      { name: 'status', label: 'Status', type: 'select', options: ['active', 'sold', 'archived'].map((v) => ({ label: label(v), value: v })) },
      { name: 'sku', label: 'SKU', type: 'text', help: 'Exact SKU match.' },
      { name: 'platforms', label: 'Live on platforms', type: 'text', help: 'Comma-separated, e.g. "ebay,vinted".' },
      { name: 'platformMode', label: 'Platform mode', type: 'select', options: [{ label: 'Listed on them', value: 'listed' }, { label: 'Not listed on them', value: 'not_listed' }] },
      P.updatedSince,
      P.limit,
    ],
    list: { url: '/v1/inventory', qs: ['status', 'sku', 'platforms', 'platformMode', 'updatedSince'] },
    iface: () => itemFields(opByKey['inventory.list']),
  },
  // Orders
  {
    name: 'getOrder', op: 'order.get', type: 'action', crud: 'read', label: 'Get an order', description: 'Gets one order with its sale price, fees, SKU and line items.',
    params: [P.orderId],
    comm: { url: '/v1/orders/{{parameters.id}}', method: 'GET', response: { output: '{{body}}' } },
    iface: interfaces.order,
  },
  {
    name: 'updateOrder', op: 'order.update', type: 'action', crud: 'update', label: 'Update an order', description: "Updates an order's status or notes.",
    params: [P.orderId, { name: 'status', label: 'Status', type: 'text', help: 'e.g. needs_fulfillment, shipped, delivered.' }, { name: 'notes', label: 'Notes', type: 'text', multiline: true }],
    comm: { url: '/v1/orders/{{parameters.id}}', method: 'PATCH', body: "{{omit(parameters, 'id')}}", response: { output: '{{body}}' } },
    iface: () => fieldsOf(responseSchema(opByKey['order.update'])),
  },
  {
    name: 'addTracking', op: 'order.addTracking', type: 'action', crud: 'update', label: 'Add tracking to an order', description: 'Submits a tracking number and carrier and notifies the marketplace.',
    params: [
      P.orderId,
      { name: 'carrier', label: 'Carrier', type: 'select', required: true, editable: true, options: carrierOptions, help: 'Pick a carrier or enter another carrier name.' },
      { name: 'trackingNumber', label: 'Tracking number', type: 'text', required: true, help: 'Spaces are removed.' },
      { name: 'labelCost', label: 'Label cost', type: 'number', help: 'What the label cost, in dollars; counted against the sale in net profit.' },
    ],
    // carrier is required by the API; trackingUrl is not part of it (it was dropped).
    comm: {
      url: '/v1/orders/{{parameters.id}}/tracking',
      method: 'POST',
      body: { trackingNumber: "{{replace(parameters.trackingNumber, '/ +/g', '')}}", carrier: '{{parameters.carrier}}', labelCost: '{{parameters.labelCost}}' },
      response: { output: '{{body}}' },
    },
    iface: () => fieldsOf(responseSchema(opByKey['order.addTracking'])),
  },
  {
    name: 'searchOrders', op: 'order.list', type: 'search', label: 'Search orders', description: 'Lists orders, filtered by status, platform, channel or change time.',
    params: [
      { name: 'status', label: 'Status', type: 'text', help: 'e.g. needs_fulfillment, shipped, delivered, refunded, disputed.' },
      { name: 'platform', label: 'Platform', type: 'select', options: platformOptions },
      { name: 'channel', label: 'Channel', type: 'select', options: ['retail', 'wholesale', 'auction', 'live', 'world', 'pos', 'rental'].map((v) => ({ label: label(v), value: v })) },
      P.updatedSince,
      P.limit,
    ],
    list: { url: '/v1/orders', qs: ['status', 'platform', 'channel', 'updatedSince'] },
    iface: () => itemFields(opByKey['order.list']),
  },
  // Sales
  {
    name: 'searchSales', op: 'sale.list', type: 'search', label: 'List sales', description: 'Lists sales, newest first.',
    params: [P.limit],
    list: { url: '/v1/sales', qs: [] },
    iface: () => itemFields(opByKey['sale.list']),
  },
  // Offers
  {
    name: 'searchOffers', op: 'offer.list', type: 'search', label: 'List offers', description: 'Lists buyer offers on your Crossly marketplace listings, including bundles.',
    params: [{ name: 'status', label: 'Status', type: 'select', options: ['pending', 'accepted', 'declined', 'countered', 'expired', 'withdrawn'].map((v) => ({ label: label(v), value: v })) }, P.limit],
    comm: { url: '/v1/offers', method: 'GET', qs: { status: '{{parameters.status}}', limit: '{{parameters.limit}}' }, response: { iterate: '{{body.offers}}', output: '{{item}}', limit: '{{parameters.limit}}' } },
    iface: () => itemFields(opByKey['offer.list'], 'offers'),
  },
  {
    name: 'respondToOffer', op: 'offer.respond', type: 'action', crud: 'update', label: 'Respond to an offer', description: 'Accepts, declines or counters a Crossly marketplace offer.',
    params: [
      P.offerId,
      { name: 'action', label: 'Action', type: 'select', required: true, options: [{ label: 'Accept', value: 'accept' }, { label: 'Decline', value: 'decline' }, { label: 'Counter', value: 'counter', nested: [{ name: 'counterCents', label: 'Counter amount (cents)', type: 'uinteger', required: true }] }] },
    ],
    comm: { url: '/v1/offers/{{parameters.id}}/respond', method: 'POST', body: "{{omit(parameters, 'id')}}", response: { output: '{{body}}' } },
    iface: () => fieldsOf(responseSchema(opByKey['offer.respond'])),
  },
  // Universal
  {
    name: 'makeApiCall', type: 'universal', label: 'Make an API call', description: 'Performs an arbitrary authorized call to the Crossly API (https://crossly.net/api).',
    params: [
      { name: 'url', label: 'URL', type: 'text', required: true, help: 'Path relative to https://crossly.net/api, e.g. /v1/listings. See https://crossly.net/openapi/seller.json.' },
      { name: 'method', label: 'Method', type: 'select', required: true, default: 'GET', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((v) => ({ label: v, value: v })) },
      { name: 'headers', label: 'Headers', type: 'array', spec: [{ name: 'key', label: 'Key', type: 'text' }, { name: 'value', label: 'Value', type: 'text' }] },
      { name: 'qs', label: 'Query string', type: 'array', spec: [{ name: 'key', label: 'Key', type: 'text' }, { name: 'value', label: 'Value', type: 'text' }] },
      { name: 'body', label: 'Body', type: 'any', help: 'JSON body.' },
    ],
    comm: { url: '{{parameters.url}}', method: '{{parameters.method}}', headers: '{{toCollection(parameters.headers, "key", "value")}}', qs: '{{toCollection(parameters.qs, "key", "value")}}', body: '{{parameters.body}}', response: { output: { body: '{{body}}', headers: '{{headers}}', statusCode: '{{statusCode}}' } } },
    iface: () => [{ name: 'body', label: 'Body', type: 'any' }, { name: 'headers', label: 'Headers', type: 'collection' }, { name: 'statusCode', label: 'Status code', type: 'number' }],
  },
];

// search communication with page/limit pagination (limit 100 = API max; stop on a short page)
for (const m of modules) {
  if (!m.list) continue;
  const qs = { limit: 100 };
  for (const k of m.list.qs) qs[k] = `{{parameters.${k}}}`;
  m.comm = {
    url: m.list.url,
    method: 'GET',
    qs,
    response: { iterate: '{{body.data}}', output: '{{item}}', limit: '{{parameters.limit}}' },
    pagination: { qs: { page: '{{pagination.page}}' }, condition: '{{length(body.data) == 100}}' },
  };
}

// instant triggers, one dedicated webhook per event
const camel = (e) => e.replace(/[._](\w)/g, (_, c) => c.toUpperCase());
const triggers = Object.values(events).map((ev) => {
  const base = camel(ev.event);
  return {
    event: ev.event,
    webhook: base,
    module: 'watch' + base.charAt(0).toUpperCase() + base.slice(1),
    label: `Watch ${ev.name.charAt(0).toLowerCase() + ev.name.slice(1)}`,
    description: `Triggers on the ${ev.event} webhook: ${ev.description}`,
    sample: ev.sample,
  };
});

// RPCs for dynamic selects
const rpcs = [
  { name: 'listListings', label: 'List listings', url: '/v1/listings', iterate: '{{body.data}}', labelExpr: '{{ifempty(item.title, item.name)}}' },
  { name: 'listInventoryItems', label: 'List inventory items', url: '/v1/inventory', iterate: '{{body.data}}', labelExpr: '{{item.defaultTitle}}' },
  { name: 'listOrders', label: 'List orders', url: '/v1/orders', iterate: '{{body.data}}', labelExpr: '{{item.platform}} {{ifempty(item.platformOrderId, item.id)}} ({{item.status}})' },
  { name: 'listPendingOffers', label: 'List pending offers', url: '/v1/offers', qs: { status: 'pending', limit: 100 }, iterate: '{{body.offers}}', labelExpr: '{{item.amountCents / 100}} ({{item.id}})' },
];

// ---------------------------------------------------------------- write
const out = {};
const put = (p, v) => (out[p] = typeof v === 'string' ? v : JSON.stringify(v, null, 4) + '\n');
const sanitize = ['request.headers.authorization'];

put('src/base.imljson', {
  baseUrl: 'https://crossly.net/api',
  headers: { Authorization: 'Bearer {{connection.apiKey}}', 'User-Agent': 'crossly-make/0.1.1' },
  response: {
    error: {
      type: 'RuntimeError',
      message: '[{{statusCode}}] {{ifempty(body.error.code, "error")}}: {{ifempty(body.error.message, body)}} (correlationId {{body.correlationId}})',
      '400': { type: 'DataError', message: '[400] {{body.error.code}}: {{body.error.message}}' },
      '401': { type: 'InvalidAccessTokenError', message: '[401] {{body.error.code}}: {{body.error.message}}' },
      '403': { type: 'InvalidAccessTokenError', message: '[403] {{body.error.code}}: {{body.error.message}}' },
      '404': { type: 'DataError', message: '[404] {{body.error.code}}: {{body.error.message}}' },
      '409': { type: 'DataError', message: '[409] {{body.error.code}}: {{body.error.message}}' },
      '422': { type: 'DataError', message: '[422] {{body.error.code}}: {{body.error.message}}' },
      '429': { type: 'RateLimitError', message: '[429] {{body.error.code}}: {{body.error.message}} Retry after {{headers["retry-after"]}}s.' },
    },
  },
  log: { sanitize },
});
put('src/common.json', {});
put(
  'src/readme.md',
  'Crossly is multi-marketplace crossposting for resellers. This app connects Make to the Crossly Seller API with a Personal Access Token from Crossly Settings -> API & webhooks.\n',
);

put('src/connections/crossly/crossly.communication.imljson', {
  url: 'https://crossly.net/api/v1/me',
  method: 'GET',
  headers: { Authorization: 'Bearer {{parameters.apiKey}}' },
  response: {
    metadata: { type: 'email', value: '{{body.email}}' },
    error: { message: '[{{statusCode}}] {{ifempty(body.error.message, "Invalid Personal Access Token")}}' },
  },
  log: { sanitize },
});
put('src/connections/crossly/crossly.params.imljson', [
  {
    name: 'apiKey',
    label: 'Personal Access Token',
    type: 'password',
    required: true,
    editable: true,
    help: 'Create one in Crossly Settings -> API & webhooks. It looks like crossly_pat_live_... Grant the scopes your scenarios need (listings, inventory, orders, sales, webhooks).',
  },
]);
put('src/connections/crossly/crossly.common.imljson', {});

const manifest = {
  fileVersion: 1,
  generalCodeFiles: { base: 'src/base.imljson', common: 'src/common.json', readme: 'src/readme.md', groups: 'src/groups.json' },
  components: {
    connection: {
      crossly: {
        label: 'Crossly',
        connectionType: 'basic',
        codeFiles: {
          communication: 'src/connections/crossly/crossly.communication.imljson',
          params: 'src/connections/crossly/crossly.params.imljson',
          common: 'src/connections/crossly/crossly.common.imljson',
        },
      },
    },
    webhook: {},
    module: {},
    rpc: {},
    function: {},
  },
  origins: [],
};

const moduleFiles = (n) => ({
  communication: `src/modules/${n}/${n}.communication.imljson`,
  staticParams: `src/modules/${n}/${n}.static-params.imljson`,
  mappableParams: `src/modules/${n}/${n}.mappable-params.imljson`,
  interface: `src/modules/${n}/${n}.interface.imljson`,
  samples: `src/modules/${n}/${n}.samples.imljson`,
  scope: `src/modules/${n}/${n}.scope.imljson`,
});

for (const m of modules) {
  const files = moduleFiles(m.name);
  put(files.communication, m.comm);
  put(files.staticParams, []);
  put(files.mappableParams, m.params);
  put(files.interface, m.iface());
  put(files.samples, {});
  put(files.scope, []);
  manifest.components.module[m.name] = {
    label: m.label,
    description: m.description,
    moduleType: m.type,
    ...(m.crud ? { actionCrud: m.crud } : {}),
    connection: 'crossly',
    codeFiles: files,
  };
}

for (const t of triggers) {
  const w = t.webhook;
  const wf = {
    communication: `src/webhooks/${w}/${w}.communication.imljson`,
    params: `src/webhooks/${w}/${w}.params.imljson`,
    attach: `src/webhooks/${w}/${w}.attach.imljson`,
    detach: `src/webhooks/${w}/${w}.detach.imljson`,
    scope: `src/webhooks/${w}/${w}.scope.imljson`,
  };
  // Incoming delivery: the Crossly envelope { id, type, created, data }, passed through as the bundle.
  put(wf.communication, { output: '{{body}}' });
  put(wf.params, []);
  put(wf.attach, {
    url: '/v1/webhooks',
    method: 'POST',
    body: { url: '{{webhook.url}}', events: [t.event], description: `Make.com scenario: ${t.label}` },
    response: { data: { externalHookId: '{{body.id}}' } },
  });
  // A 404 means the webhook is already gone (deleted in Crossly): the detach still succeeds.
  put(wf.detach, { url: '/v1/webhooks/{{webhook.externalHookId}}', method: 'DELETE', response: { valid: '{{statusCode < 300 || statusCode == 404}}' } });
  put(wf.scope, []);
  manifest.components.webhook[w] = { label: `Crossly ${t.event}`, webhookType: 'web', connection: 'crossly', codeFiles: wf };

  const files = moduleFiles(t.module);
  delete files.mappableParams;
  put(files.communication, {});
  put(files.staticParams, []);
  put(files.interface, [
    { name: 'id', label: 'Event ID', type: 'text', help: 'Same on every retry; dedupe on it.' },
    { name: 'type', label: 'Event type', type: 'text' },
    { name: 'created', label: 'Created', type: 'date' },
    { ...inferField('data', t.sample.data), label: 'Data' },
  ]);
  put(files.samples, t.sample);
  put(files.scope, []);
  manifest.components.module[t.module] = {
    label: t.label,
    description: t.description,
    moduleType: 'instant_trigger',
    connection: 'crossly',
    webhook: w,
    codeFiles: files,
  };
}

for (const r of rpcs) {
  const comm = {
    url: r.url,
    method: 'GET',
    qs: r.qs || { limit: 100 },
    response: { iterate: r.iterate, output: { label: r.labelExpr, value: '{{item.id}}' } },
  };
  if (!r.qs) comm.pagination = { qs: { page: '{{pagination.page}}' }, condition: `{{length(${r.iterate.slice(2, -2)}) == 100}}` };
  const files = { communication: `src/rpcs/${r.name}/${r.name}.communication.imljson`, params: `src/rpcs/${r.name}/${r.name}.params.imljson` };
  put(files.communication, comm);
  put(files.params, []);
  manifest.components.rpc[r.name] = { label: r.label, connection: 'crossly', codeFiles: files };
}

const groupOf = (m) => (m.op ? opByKey[m.op].resource : 'Other');
const groups = [];
const addGroup = (label, names) => names.length && groups.push({ label, modules: names });
addGroup('Triggers', triggers.map((t) => t.module));
for (const res of ['Listing', 'Inventory', 'Order', 'Sale', 'Offer', 'Account']) addGroup(res === 'Inventory' ? 'Inventory' : res + 's', modules.filter((m) => groupOf(m) === res).map((m) => m.name));
addGroup('Other', ['makeApiCall']);
put('src/groups.json', groups);
put('makecomapp.json', manifest);

rmSync(join(root, 'src'), { recursive: true, force: true });
for (const [p, c] of Object.entries(out)) {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), c);
}

// docs tables for the README (between markers)
const readmePath = join(root, 'README.md');
try {
  let readme = readFileSync(readmePath, 'utf8');
  const modRows = modules
    .map((m) => {
      const o = m.op && opByKey[m.op];
      return `| ${m.label} | \`${m.name}\` | ${m.type} | ${o ? `\`${o.method} ${o.path}\`` : 'any'} | ${o ? `\`${o.operationId}\`` : '-'} |`;
    })
    .join('\n');
  const trigRows = triggers.map((t) => `| ${t.label} | \`${t.module}\` | \`${t.event}\` | ${events[t.event].description} |`).join('\n');
  const tables =
    '| Module | Name | Type | Endpoint | operationId |\n| --- | --- | --- | --- | --- |\n' + modRows +
    '\n\n### Instant triggers\n\nEach trigger owns a dedicated Make webhook. Turning the scenario on registers a Crossly webhook (`POST /v1/webhooks`, operationId `createWebhook`) for that one event; deleting the Make webhook removes it (`DELETE /v1/webhooks/{id}`, `deleteWebhook`).\n\n| Trigger | Name | Crossly event | Fires when |\n| --- | --- | --- | --- |\n' + trigRows;
  readme = readme.replace(/<!-- tables:start -->[\s\S]*<!-- tables:end -->/, `<!-- tables:start -->\n${tables}\n<!-- tables:end -->`);
  writeFileSync(readmePath, readme);
} catch {}
console.log(`generated ${Object.keys(out).length} files: ${modules.length} modules, ${triggers.length} instant triggers, ${rpcs.length} rpcs`);
