#!/usr/bin/env node
// Zero-dependency structural validation of the Make custom app definition.
//   node scripts/validate.mjs
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const fail = (m) => errors.push(m);

function walk(dir, acc = []) {
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === '.git') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}
const rel = (p) => relative(root, p).split('\\').join('/');

// 1. every JSON / IML JSON file is strict JSON
const parsed = {};
for (const f of walk(root)) {
  if (!/\.(json|imljson)$/.test(f)) continue;
  try {
    parsed[rel(f)] = JSON.parse(readFileSync(f, 'utf8'));
  } catch (e) {
    fail(`${rel(f)}: invalid JSON (${e.message})`);
  }
}
const load = (p) => {
  if (!(p in parsed)) {
    fail(`missing file: ${p}`);
    return undefined;
  }
  return parsed[p];
};

const manifest = load('makecomapp.json');
const { operations } = load('scripts/data/operations.json') || { operations: [] };
const events = load('scripts/data/events.json') || {};
if (!manifest) {
  console.error(errors.join('\n'));
  process.exit(1);
}

if (manifest.fileVersion !== 1) fail('makecomapp.json: fileVersion must be 1');
for (const k of ['base', 'common', 'readme', 'groups']) {
  const p = manifest.generalCodeFiles?.[k];
  if (!p || !existsSync(join(root, p))) fail(`generalCodeFiles.${k} missing or not found: ${p}`);
}

// 2. components and their code files
const REQUIRED = {
  connection: ['communication', 'params'],
  module: ['communication', 'staticParams', 'interface', 'scope'],
  webhook: ['communication', 'params', 'attach', 'detach'],
  rpc: ['communication', 'params'],
};
const MODULE_TYPES = ['action', 'search', 'trigger', 'instant_trigger', 'universal', 'responder'];
const CRUD = ['read', 'create', 'update', 'delete'];
const comps = manifest.components || {};
const referenced = new Set(Object.values(manifest.generalCodeFiles || {}));
const allNames = new Map();

for (const [type, req] of Object.entries(REQUIRED)) {
  for (const [name, c] of Object.entries(comps[type] || {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9]{2,47}$/.test(name)) fail(`${type} ${name}: name must be alphanumeric camelCase, 3-48 chars`);
    const lower = name.toLowerCase();
    if (allNames.has(lower + type)) fail(`${type} ${name}: duplicate name`);
    allNames.set(lower + type, true);
    if (!c.label) fail(`${type} ${name}: missing label`);
    const need = [...req];
    if (type === 'module' && c.moduleType !== 'instant_trigger') need.push('mappableParams');
    for (const k of need) if (!c.codeFiles?.[k]) fail(`${type} ${name}: missing codeFiles.${k}`);
    for (const [k, p] of Object.entries(c.codeFiles || {})) {
      referenced.add(p);
      if (!existsSync(join(root, p))) fail(`${type} ${name}: codeFiles.${k} not found: ${p}`);
    }
    if (type !== 'connection' && c.connection && !comps.connection?.[c.connection]) fail(`${type} ${name}: unknown connection ${c.connection}`);
    if (type === 'module') {
      if (!MODULE_TYPES.includes(c.moduleType)) fail(`module ${name}: bad moduleType ${c.moduleType}`);
      if (c.moduleType === 'action' && !CRUD.includes(c.actionCrud)) fail(`module ${name}: action needs actionCrud`);
      if (!c.description) fail(`module ${name}: missing description`);
      if (c.moduleType === 'instant_trigger' && !comps.webhook?.[c.webhook]) fail(`module ${name}: unknown webhook ${c.webhook}`);
    }
  }
}

// no orphan source files
for (const f of walk(join(root, 'src'))) if (!referenced.has(rel(f))) fail(`orphan file not in makecomapp.json: ${rel(f)}`);

// 3. groups cover each module exactly once
const groups = load(manifest.generalCodeFiles.groups) || [];
const seen = new Map();
for (const g of groups) for (const m of g.modules || []) {
  if (!comps.module?.[m]) fail(`groups.json: unknown module ${m}`);
  seen.set(m, (seen.get(m) || 0) + 1);
}
for (const m of Object.keys(comps.module || {})) if (seen.get(m) !== 1) fail(`groups.json: module ${m} must appear exactly once (got ${seen.get(m) || 0})`);

// 4. auth: base uses the connection's apiKey; the connection has a password param; no token literals anywhere
const base = load(manifest.generalCodeFiles.base) || {};
if (base.baseUrl !== 'https://crossly.net/api') fail('base.imljson: baseUrl must be https://crossly.net/api');
if (base.headers?.Authorization !== 'Bearer {{connection.apiKey}}') fail('base.imljson: Authorization must be "Bearer {{connection.apiKey}}"');
if (!base.response?.error?.['429'] || base.response.error['429'].type !== 'RateLimitError') fail('base.imljson: 429 must map to RateLimitError');
if (!(base.log?.sanitize || []).includes('request.headers.authorization')) fail('base.imljson: must sanitize request.headers.authorization');
for (const [name, c] of Object.entries(comps.connection || {})) {
  const params = load(c.codeFiles.params) || [];
  const key = params.find((p) => p.name === 'apiKey');
  if (!key || key.type !== 'password' || !key.required) fail(`connection ${name}: apiKey must be a required password param`);
  const comm = load(c.codeFiles.communication) || {};
  if (!JSON.stringify(comm.headers || {}).includes('{{parameters.apiKey}}')) fail(`connection ${name}: validation call must send {{parameters.apiKey}}`);
  if (!(comm.log?.sanitize || []).includes('request.headers.authorization')) fail(`connection ${name}: must sanitize request.headers.authorization`);
}
for (const [p, v] of Object.entries(parsed)) {
  const s = JSON.stringify(v);
  if (/crossly_pat_[a-z]+_[a-z0-9]{6,}_[a-z0-9]{8,}/i.test(s)) fail(`${p}: looks like it contains a real Personal Access Token`);
  if (p.startsWith('src/') && p !== manifest.generalCodeFiles.base && /"Authorization"/.test(s) && !p.includes('/connections/') && !p.includes('makeApiCall')) fail(`${p}: must not override the Authorization header`);
}

// 5. every endpoint used is one of the agreed operations (from the public OpenAPI spec)
const allowed = new Set(operations.map((o) => `${o.method} ${o.path}`));
const norm = (u) => u.replace(/\{\{[^}]+\}\}/g, '{id}');
function checkComm(where, comm, defaultMethod = 'GET') {
  const list = Array.isArray(comm) ? comm : [comm];
  for (const c of list) {
    if (!c || typeof c !== 'object' || !c.url) continue;
    let url = c.url;
    if (url.startsWith('https://crossly.net/api')) url = url.slice('https://crossly.net/api'.length);
    else if (/^https?:/.test(url)) {
      fail(`${where}: absolute URL outside https://crossly.net/api: ${url}`);
      continue;
    }
    const key = `${(c.method || defaultMethod).toUpperCase()} ${norm(url)}`;
    if (!allowed.has(key)) fail(`${where}: ${key} is not an agreed operation from the spec`);
  }
}
for (const [name, m] of Object.entries(comps.module || {})) {
  if (m.moduleType === 'universal' || m.moduleType === 'instant_trigger') continue;
  checkComm(`module ${name}`, load(m.codeFiles.communication));
}
for (const [name, r] of Object.entries(comps.rpc || {})) checkComm(`rpc ${name}`, load(r.codeFiles.communication));
for (const [name, c] of Object.entries(comps.connection || {})) checkComm(`connection ${name}`, load(c.codeFiles.communication));
for (const [name, w] of Object.entries(comps.webhook || {})) {
  const attach = load(w.codeFiles.attach) || {};
  const detach = load(w.codeFiles.detach) || {};
  checkComm(`webhook ${name} attach`, attach);
  checkComm(`webhook ${name} detach`, detach);
  if (attach.body?.url !== '{{webhook.url}}') fail(`webhook ${name}: attach must register {{webhook.url}}`);
  for (const e of attach.body?.events || []) if (!events[e]) fail(`webhook ${name}: unknown Crossly event ${e}`);
  if (!attach.response?.data?.externalHookId) fail(`webhook ${name}: attach must store externalHookId`);
  if (!String(detach.url).includes('{{webhook.externalHookId}}')) fail(`webhook ${name}: detach must use {{webhook.externalHookId}}`);
}
for (const e of Object.keys(events)) {
  if (!Object.values(comps.webhook || {}).some((w) => (load(w.codeFiles.attach)?.body?.events || []).includes(e))) fail(`event ${e} has no instant trigger`);
}

// 6. parameters and interfaces are well-formed
const PARAM_TYPES = ['text', 'number', 'uinteger', 'integer', 'boolean', 'date', 'select', 'array', 'collection', 'url', 'email', 'password', 'any', 'buffer', 'filename', 'hidden', 'time', 'timestamp', 'color', 'path', 'filter', 'json'];
function checkFields(where, list, isParams) {
  if (!Array.isArray(list)) return fail(`${where}: must be an array`);
  const names = new Set();
  for (const f of list) {
    if (!f.name) fail(`${where}: field without name`);
    if (names.has(f.name)) fail(`${where}: duplicate field ${f.name}`);
    names.add(f.name);
    if (!PARAM_TYPES.includes(f.type)) fail(`${where}.${f.name}: unknown type ${f.type}`);
    if (isParams && typeof f.options === 'string' && f.options.startsWith('rpc://') && !comps.rpc?.[f.options.slice(6)]) fail(`${where}.${f.name}: unknown rpc ${f.options}`);
    if (isParams && f.type === 'select' && !f.options) fail(`${where}.${f.name}: select needs options`);
    if (Array.isArray(f.spec)) checkFields(`${where}.${f.name}`, f.spec, isParams);
    if (Array.isArray(f.options)) for (const o of f.options) if (o.nested) checkFields(`${where}.${f.name}.${o.value}`, o.nested, isParams);
  }
}
for (const [name, m] of Object.entries(comps.module || {})) {
  if (m.codeFiles.mappableParams) checkFields(`module ${name} params`, load(m.codeFiles.mappableParams), true);
  checkFields(`module ${name} static params`, load(m.codeFiles.staticParams), true);
  checkFields(`module ${name} interface`, load(m.codeFiles.interface), false);
}

if (errors.length) {
  console.error(`${errors.length} problem(s):\n- ` + errors.join('\n- '));
  process.exit(1);
}
const count = (t) => Object.keys(comps[t] || {}).length;
console.log(`ok: ${Object.keys(parsed).length} JSON files, ${count('module')} modules, ${count('webhook')} webhooks, ${count('rpc')} rpcs, ${count('connection')} connection`);
