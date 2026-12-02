#!/usr/bin/env node
/**
 * Release gate for the newest uploaded oncology-trial batch.
 * Checks identity, source-link integrity, metadata, duplicated sections,
 * numeric chart defects and consistency of displayed absolute-effect claims.
 * It deliberately does not claim to validate clinical truth; primary-source
 * review remains a separate editorial requirement.
 */
const fs = require('node:fs');
const path = require('node:path');
const root = process.cwd();

function resolveExpectedBatchSize(roster, latestDate, envOverride = process.env.ATLAS_EXPECTED_BATCH_SIZE) {
  const activeBatch = roster.active_batch || {};
  const activeDate = String(activeBatch.date || activeBatch.batch_date || '').trim();
  if (activeDate && latestDate && activeDate !== latestDate) {
    throw new Error(`active_batch date ${activeDate} does not match latest roster batch ${latestDate}`);
  }
  const configured = [
    activeBatch.expected_new_unique_pages,
    activeBatch.expected_new_unique_trials,
    activeBatch.expected_batch_size,
    activeBatch.batch_target_unique_trials,
    envOverride
  ].find(value => value !== undefined && value !== null && value !== '');
  const expected = Number(configured === undefined ? 30 : configured);
  if (!Number.isSafeInteger(expected) || expected < 1) {
    throw new Error(`expected batch size must be a positive integer; received ${String(configured)}`);
  }
  return expected;
}

async function main() {
const roster = JSON.parse(fs.readFileSync(path.join(root, 'data/master-trial-roster.json'), 'utf8'));
const trials = roster.trials || [];
const dates = [...new Set(trials.map(t => t.batch_date).filter(Boolean))].sort();
const latestDate = dates.at(-1);
const batch = trials.filter(t => t.batch_date === latestDate);
const errors = [];
const norm = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const fail = (id, issue) => errors.push({ id, issue });
const rendererPath = path.join(root, 'assets/trial-page-layout.js');
const rendererSource = fs.readFileSync(rendererPath, 'utf8');
if (/\.card \[data-absolute-effect\]\s*\{\s*display\s*:\s*none/i.test(rendererSource)) {
  fail('renderer', 'Shared renderer hides absolute-effect pictograms inside trial cards');
}
if (!rendererSource.includes('dataset.outcomeStatic="true"')) {
  fail('renderer', 'Generated outcome visualizations are not guarded against duplicate auto-rendering');
}
if (!latestDate) fail('roster', 'No batch_date found on roster entries');
let expectedBatchSize = 30;
try {
  expectedBatchSize = resolveExpectedBatchSize(roster, latestDate);
} catch (error) {
  fail('roster', `Invalid active_batch release configuration: ${error.message}`);
}
if (batch.length !== expectedBatchSize) fail('roster', `Latest batch ${latestDate} has ${batch.length} entries; expected exactly ${expectedBatchSize}`);
const activeBatch = roster.active_batch || {};
const activeBatchDate = String(activeBatch.date || activeBatch.batch_date || '').trim();
const stagedCount = activeBatch.staged_new_page_count ?? activeBatch.staged_new_unique_count;
if (activeBatchDate === latestDate && stagedCount !== undefined && stagedCount !== null && Number(stagedCount) !== batch.length) {
  fail('roster', `active_batch staged count (${stagedCount}) does not match latest batch count (${batch.length})`);
}
if (new Set(trials.map(t => t.id)).size !== trials.length) fail('roster', 'Duplicate trial IDs');
if (new Set(batch.map(t => t.path)).size !== batch.length) fail('roster', 'Duplicate paths in latest batch');

const canonicalName = s => norm(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const extractDoi = s => { const m = String(s || '').match(/10\.\d{4,9}\/[A-Za-z0-9()._-]+/i); return m ? m[0].replace(/[.,;]+$/, '').toLowerCase() : ''; };
const identifiers = x => [...new Set([x.registry_id, x.registry, x.pmid, ...(x.aliases || [])].map(v => String(v || '').trim().replace(/^PMID\s*/i, '').toUpperCase()).filter(v => /^(?:NCT\d{8}|CHICTR\d{10,}|JRCTS\d{9,}|ISRCTN\d{8}|\d{7,8})$/.test(v)))];
const allNames = trials.map(t => canonicalName(t.trial)).filter(Boolean);
if (new Set(allNames).size !== allNames.length) fail('roster', 'Duplicate normalized trial names in master roster');
const allDois = trials.map(t => extractDoi(t.primary)).filter(Boolean);
if (new Set(allDois).size !== allDois.length) fail('roster', 'Duplicate primary DOI in master roster');
const priorTrials = trials.filter(t => t.batch_date !== latestDate);
for (const t of batch) {
  const doi = extractDoi(t.primary);
  const ids = identifiers(t);
  for (const old of priorTrials) {
    if (canonicalName(old.trial) === canonicalName(t.trial)) fail(t.id, 'Duplicate trial name in prior master roster: ' + old.trial);
    if (doi && doi === extractDoi(old.primary)) fail(t.id, 'Duplicate primary DOI in prior master roster: ' + doi);
    const oldIds = identifiers(old);
    for (const id of ids) if (oldIds.includes(id)) fail(t.id, 'Duplicate PMID/registry identifier in prior master roster: ' + id);
  }
}
const dataDir = path.join(root, 'data');
const oldDailyFiles = fs.readdirSync(dataDir).filter(f => f.startsWith('daily-evidence-') && f.endsWith('.json') && !f.includes('recovery'));
for (const fileName of oldDailyFiles) {
  let rows = [];
  try { const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, fileName), 'utf8')); rows = Array.isArray(parsed) ? parsed : [parsed]; }
  catch (error) { fail(fileName, 'Could not parse daily-evidence JSON: ' + String(error)); continue; }
  for (const row of rows) {
    for (const t of batch) {
      const rowDisposition = String(row.disposition || row.final_disposition || row.status || '').toLowerCase().replace(/[^a-z]+/g, '_');
      const priorPublishedOrDuplicate = row.published === true || row.uploaded === true || row.merged === true ||
        ['published', 'uploaded', 'committed', 'merged', 'duplicate_excluded'].includes(rowDisposition) ||
        row.identity === 'duplicate' || (row.duplicate_of !== undefined && row.duplicate_of !== null);
      const sameBatchEvidence = fileName.includes(latestDate) &&
        (row.page_id === t.id || row.trial_id === t.id) &&
        row.identity === 'new_unique';
      if (row.duplicate_of === t.id || sameBatchEvidence || !priorPublishedOrDuplicate) continue;
      const rowName = canonicalName(row.trial || row.title);
      if (rowName && rowName === canonicalName(t.trial)) fail(t.id, 'Duplicate trial reference in ' + fileName + ': ' + (row.trial || row.title));
      const rowDoi = extractDoi(row.primary) || extractDoi(row.doi) || extractDoi(row.url);
      if (rowDoi && rowDoi === extractDoi(t.primary)) fail(t.id, 'Duplicate DOI in ' + fileName + ': ' + rowDoi);
      const rowIds = identifiers(row);
      for (const id of identifiers(t)) if (rowIds.includes(id)) fail(t.id, 'Duplicate PMID/registry identifier in ' + fileName + ': ' + id);
      if (row.path && t.path && (String(row.path).endsWith('/') ? String(row.path).slice(0, -1) : String(row.path)) === (String(t.path).endsWith('/') ? String(t.path).slice(0, -1) : String(t.path))) fail(t.id, 'Duplicate canonical path in ' + fileName);
    }
  }
}
try {
  const archive = JSON.parse(fs.readFileSync(path.join(dataDir, 'trial-archive.json'), 'utf8'));
  for (const row of (Array.isArray(archive) ? archive : [archive])) {
    for (const t of batch) {
      if (row.duplicate_of === t.id) continue;
      const rowName = canonicalName(row.trial || row.title || row.name);
      if (rowName && rowName === canonicalName(t.trial)) fail(t.id, 'Duplicate trial reference in trial-archive.json');
      const rowDoi = extractDoi(row.primary) || extractDoi(row.doi) || extractDoi(row.url);
      if (rowDoi && rowDoi === extractDoi(t.primary)) fail(t.id, 'Duplicate DOI in trial-archive.json: ' + rowDoi);
      const rowIds = identifiers(row);
      for (const id of identifiers(t)) if (rowIds.includes(id)) fail(t.id, 'Duplicate PMID/registry identifier in trial-archive.json: ' + id);
    }
  }
} catch (error) { fail('archive', 'Could not parse trial-archive.json: ' + String(error)); }

const canonicalTitle = s => norm(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const doiTitleCacheFile = path.join(dataDir, 'doi-title-verification-cache.json');
let doiTitleCache = new Map();
try {
  const cache = JSON.parse(fs.readFileSync(doiTitleCacheFile, 'utf8'));
  doiTitleCache = new Map((cache.entries || []).map(entry => [String(entry.doi || '').toLowerCase(), entry]));
} catch (error) {
  fail('doi-title-verification-cache.json', 'Could not read PubMed/publisher DOI title cache: ' + String(error));
}
for (const t of batch) {
  const doi = String(t.primary || '').trim();
  if (!doi.startsWith('10.') || !doi.includes('/')) { fail(t.id, 'Missing or malformed primary DOI'); continue; }
  if (!t.primary_title) { fail(t.id, 'Primary publication title missing from roster'); continue; }
  const cached = doiTitleCache.get(doi.toLowerCase());
  if (cached) {
    if (cached.title_match !== true || canonicalTitle(cached.primary_title) !== canonicalTitle(t.primary_title)) {
      fail(t.id, 'Cached PubMed/publisher primary DOI/title mismatch');
    } else if (!cached.verification_url || !/PubMed|publisher/i.test(cached.verified_by || '')) {
      fail(t.id, 'Cached DOI verification lacks an authoritative PubMed/publisher source');
    }
    continue;
  }
  try {
    let response = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      response = await fetch('https://api.crossref.org/works/' + encodeURIComponent(doi), { headers: { 'User-Agent': 'TheAbsoluteEffectReleaseQA/1.0 (https://theabsoluteeffect.pages.dev)' } });
      if (response.status !== 429 || attempt === 3) break;
      await new Promise(resolve => setTimeout(resolve, 2500 * (attempt + 1)));
    }
    if (!response || !response.ok) { fail(t.id, 'Crossref could not resolve primary DOI and no verified PubMed/publisher cache entry exists: HTTP ' + (response?.status || 'network error')); continue; }
    const payload = await response.json();
    const resolvedTitle = payload?.message?.title?.[0] || '';
    if (!resolvedTitle) fail(t.id, 'Crossref returned no publication title for primary DOI');
    else if (canonicalTitle(resolvedTitle) !== canonicalTitle(t.primary_title)) {
      fail(t.id, 'Primary DOI/title mismatch: Crossref="' + resolvedTitle + '" roster="' + t.primary_title + '"');
    }
    await new Promise(resolve => setTimeout(resolve, 1200));
  } catch (error) {
    fail(t.id, 'Primary DOI verification request failed and no verified cache entry exists: ' + String(error));
  }
}
const announcedRaw = roster.audit?.new_trials_added_today;
const announcedNames = Array.isArray(announcedRaw) ? announcedRaw : (Array.isArray(roster.audit?.new_trials_added_today_names) ? roster.audit.new_trials_added_today_names : []);
const announcedCount = typeof announcedRaw === 'number' ? announcedRaw : announcedNames.length;
const expected = batch.map(t => t.trial).sort();
if (announcedCount !== batch.length) fail('roster', `new_trials_added_today count (${announcedCount}) does not match latest batch (${batch.length})`);
if (!Array.isArray(announcedNames) || JSON.stringify([...announcedNames].sort()) !== JSON.stringify(expected)) {
  fail('roster', 'new_trials_added_today_names does not exactly match the latest batch trial names');
}
for (const t of batch) {
  const raw = (t.path || '').split('#')[0];
  const file = path.join(root, raw.endsWith('.html') ? raw : path.posix.join(raw.replace(/\/$/, ''), 'index.html'));
  if (!fs.existsSync(file)) { fail(t.id, 'Missing canonical HTML page: ' + path.relative(root, file)); continue; }
  const html = fs.readFileSync(file, 'utf8');
  const title = norm((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [,''])[1]).replace(/\s*\|\s*The Absolute Effect$/i,'');
  const h1 = norm((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [,''])[1]);
  if (title !== t.trial) fail(t.id, `HTML title mismatch: "${title}"`);
  if (h1 !== t.trial) fail(t.id, `H1 mismatch: "${h1}"`);
  if (/width\s*:\s*(?:NaN|undefined|Infinity)/i.test(html)) fail(t.id, 'Non-finite chart width in HTML');
  if (/href=["'](?:10\.|doi:)/i.test(html)) fail(t.id, 'Malformed bare DOI hyperlink');
  if (/DOI:\s*;|PMID\s*NCT|DOI:\s*NCT|PMID\s*10\./i.test(html)) fail(t.id, 'DOI/PMID/registry metadata appears misassigned');
  const primarySection = (html.match(/<section[^>]*>[\s\S]*?<h2[^>]*>\s*(?:Primary source|Primary sources|Primary sources and registry|Primary publications and authoritative sources)\s*<\/h2>[\s\S]*?<\/section>/i) || [''])[0];
  if (!primarySection) fail(t.id, 'Primary source section missing');
  else {
    const hrefs = [...primarySection.matchAll(/href=["']([^"']+)["']/gi)].map(m => m[1]);
    const doi = String(t.primary || '').trim();
    if (/^10\./.test(doi) && !hrefs.includes('https://doi.org/' + doi) && !hrefs.includes('https://www.doi.org/' + doi)) {
      fail(t.id, 'Primary DOI link does not match roster primary: ' + doi);
    }
    if (!hrefs.some(h => /^https?:\/\//i.test(h))) fail(t.id, 'No absolute external primary-source link');
  }
  const designSection = (html.match(/<section[^>]*>[\s\S]*?<h2[^>]*>\s*(?:Design, population and treatment|Study identity and design)\s*<\/h2>[\s\S]*?<\/section>/i) || [''])[0];
  const designContent = norm(designSection.replace(/<h2[^>]*>[\s\S]*?<\/h2>/i, ''));
  if (t.setting_detail && designContent.includes(norm(t.setting_detail))) fail(t.id, 'Efficacy summary duplicated in design section');
  const heads = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map(m => norm(m[1]).toLowerCase());
  const dup = heads.find((h, i) => heads.indexOf(h) !== i);
  if (dup) fail(t.id, 'Duplicate section heading: ' + dup);
  const requiredHeadingGroups = [
    ['design, population and treatment', 'study identity and design'],
    ['key efficacy outcome'],
    ['safety and absolute effect'],
    ['interpretation and limitations'],
    ['primary source', 'primary sources', 'primary sources and registry', 'primary publications and authoritative sources']
  ];
  for (const group of requiredHeadingGroups) if (!group.some(heading => heads.includes(heading))) fail(t.id, 'Required section missing: ' + group.join(' OR '));
  const visibleText = norm(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' '));
  if (!(/current[- ]practice context|current practice|clinical currency/i.test(visibleText) && /202[4-6]/.test(visibleText))) fail(t.id, 'Dated current-practice review status missing');
  if (html.length < 3500) fail(t.id, 'Trial page is too short to contain the required evidence summary');
  const detailNnt = String(t.setting_detail || '').match(/\bNNT\s*(?:of\s*)?(\d+(?:\.\d+)?)/i);
  if (detailNnt) {
    const pageNnts = [...html.matchAll(/\bNNT\s*(?:of\s*)?(\d+(?:\.\d+)?)/gi)].map(m => m[1]);
    if (pageNnts.some(n => Number(n) !== Number(detailNnt[1]))) fail(t.id, `NNT mismatch: roster ${detailNnt[1]}, page ${pageNnts.join(', ')}`);
  }
  const absolute = t.absolute_effect || null;
  const structuredEffects = absolute ? [absolute, ...(absolute.additional_endpoints || [])] : [];
  const pageNntClaims = [...html.matchAll(/\bNNT\s*(?:of\s*)?(\d+(?:\.\d+)?)/gi)].map(m => Number(m[1]));
  const pageNnhClaims = [...html.matchAll(/\bNNH\s*(?:of\s*)?(\d+(?:\.\d+)?)/gi)].map(m => Number(m[1]));
  if ((pageNntClaims.length || pageNnhClaims.length) && !structuredEffects.length) fail(t.id, 'Numeric NNT/NNH claim exists without structured absolute_effect metadata');
  if (t.descriptive_outcome && /data-absolute-effect/i.test(html)) fail(t.id, 'Non-comparative descriptive outcome must not be rendered as an absolute treatment-effect pictogram');
  if (t.descriptive_outcome && !/no NNT (?:is )?calculated/i.test(html)) fail(t.id, 'Non-comparative descriptive outcome must explicitly state why NNT is not calculated');
  const aeMarkups = [...html.matchAll(/<div\b[^>]*data-absolute-effect[^>]*>/gi)].map(m => m[0]);
  const attr = (markup, name) => { const m = markup.match(new RegExp('data-' + name + '="([^"]*)"', 'i')); return m ? m[1] : ''; };
  const hasValue = value => value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value));
  const unspecified = value => value === '' || /^not quantifiable$/i.test(value);
  const normEndpoint = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const structuredNnts = structuredEffects.filter(e => hasValue(e.nnt)).map(e => Number(e.nnt));
  const structuredNnhs = structuredEffects.filter(e => hasValue(e.nnh)).map(e => Number(e.nnh));
  if (pageNntClaims.some(n => !structuredNnts.includes(n))) fail(t.id, 'NNT text does not match any structured primary/additional endpoint');
  if (pageNnhClaims.some(n => !structuredNnhs.includes(n))) fail(t.id, 'NNH text does not match any structured primary/additional endpoint');
  if (detailNnt && !structuredNnts.includes(Number(detailNnt[1]))) fail(t.id, `NNT mismatch: setting detail ${detailNnt[1]} is not present in structured endpoints`);
  if (structuredEffects.length) {
    const effectsWithPictograms = structuredEffects.filter(e => hasValue(e.nnt) || hasValue(e.nnh));
    if (effectsWithPictograms.length && aeMarkups.length < effectsWithPictograms.length) fail(t.id, 'One or more structured NNT/NNH endpoints lack pictogram markup');
    if (!aeMarkups.length) fail(t.id, 'Structured absolute_effect exists but pictogram markup is missing');
    const matched = new Set();
    const normHorizon = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    aeMarkups.forEach((markup, index) => {
      const endpointLabel = attr(markup, 'nnt-endpoint') || attr(markup, 'nnh-endpoint') || attr(markup, 'endpoint');
      const horizonLabel = attr(markup, 'nnt-horizon') || attr(markup, 'nnh-horizon') || attr(markup, 'horizon');
      const benefitLabel = attr(markup, 'benefit');
      const harmLabel = attr(markup, 'harm');
      const nntLabel = attr(markup, 'nnt');
      const nnhLabel = attr(markup, 'nnh');
      const candidates = structuredEffects.filter(e =>
        (!endpointLabel || normEndpoint(e.endpoint) === normEndpoint(endpointLabel)) &&
        (!horizonLabel || normHorizon(e.horizon) === normHorizon(horizonLabel)) &&
        (!hasValue(benefitLabel) || (hasValue(e.benefit_percentage_points) && Math.abs(Number(e.benefit_percentage_points) - Number(benefitLabel)) <= 0.11)) &&
        (!hasValue(harmLabel) || (hasValue(e.harm_percentage_points) && Math.abs(Number(e.harm_percentage_points) - Number(harmLabel)) <= 0.11)) &&
        (!hasValue(nntLabel) || (hasValue(e.nnt) && Number(e.nnt) === Number(nntLabel))) &&
        (!hasValue(nnhLabel) || (hasValue(e.nnh) && Number(e.nnh) === Number(nnhLabel)))
      );
      const effect = candidates.find(e => !matched.has(e)) || structuredEffects[index] || structuredEffects[0];
      if (!effect) { fail(t.id, `Pictogram ${index + 1} has no matching structured endpoint`); return; }
      matched.add(effect);
      const benefitAttr = attr(markup, 'benefit');
      const harmAttr = attr(markup, 'harm');
      if (effect.benefit_percentage_points !== undefined) {
        const benefit = Number(benefitAttr);
        const expected = Number(effect.benefit_percentage_points);
        if (!Number.isFinite(benefit) || Math.abs(benefit - expected) > 0.11) fail(t.id, `Absolute benefit mismatch for ${effect.endpoint}: expected ${expected}, page ${benefitAttr}`);
      } else if (benefitAttr !== '') fail(t.id, `Page shows a benefit percentage without a structured endpoint: ${effect.endpoint}`);
      if (effect.harm_percentage_points !== undefined) {
        const harm = Number(harmAttr);
        const expected = Number(effect.harm_percentage_points);
        if (!Number.isFinite(harm) || Math.abs(harm - expected) > 0.11) fail(t.id, `Absolute harm mismatch for ${effect.endpoint}: expected ${expected}, page ${harmAttr}`);
      } else if (harmAttr !== '') fail(t.id, `Page shows a harm percentage without a structured endpoint: ${effect.endpoint}`);
      if (hasValue(effect.nnt)) { if (Number(attr(markup, 'nnt')) !== Number(effect.nnt)) fail(t.id, `NNT markup mismatch for ${effect.endpoint}: expected ${effect.nnt}, page ${attr(markup, 'nnt')}`); }
      else if (!unspecified(attr(markup, 'nnt'))) fail(t.id, `Page displays an NNT without a defensible value for ${effect.endpoint}`);
      if (hasValue(effect.nnh)) { if (Number(attr(markup, 'nnh')) !== Number(effect.nnh)) fail(t.id, `NNH markup mismatch for ${effect.endpoint}: expected ${effect.nnh}, page ${attr(markup, 'nnh')}`); }
      else if (!unspecified(attr(markup, 'nnh'))) fail(t.id, `Page displays an NNH without a defensible value for ${effect.endpoint}`);
    });
    for (const effect of effectsWithPictograms) {
      if (!effect.endpoint || !effect.horizon) fail(t.id, 'Every pictorial absolute-effect endpoint must include endpoint and time horizon');
      if (!matched.has(effect)) fail(t.id, `Structured endpoint lacks a matching pictogram: ${effect.endpoint}`);
    }
  }
  if (absolute?.nnt_not_calculated_reason && !/no NNT (?:is )?calculated/i.test(html)) fail(t.id, 'NNT not-calculated rationale is missing from page');
  if (!html.includes('assets/trial-page-layout.js')) fail(t.id, 'Shared trial-page renderer missing');
}
const report = { generated_at: new Date().toISOString(), latest_batch_date: latestDate, latest_batch_count: batch.length, errors };
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
fs.writeFileSync(path.join(root, 'data/trial-release-validation.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ latest_batch_date: latestDate, latest_batch_count: batch.length, error_count: errors.length, errors }, null, 2));
if (errors.length) process.exitCode = 1;
}
if (require.main === module) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { resolveExpectedBatchSize };
