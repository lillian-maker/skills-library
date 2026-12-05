import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 技能规范 v1 的检验 A（静态检查）：校验技能记录、技能正文、发题和触发集。
 *
 * 只读、零模型请求。门槛取自 docs/skill-spec-v1/README.md；这里任何常量改动都要同步规范正文。
 */
export const limits = Object.freeze({ maxFiles: 16, maxFileChars: 65536, maxTotalChars: 262144 });
export const bodySections = Object.freeze(['何时使用', '输入', '步骤', '交付物', '停止与回滚', '依据']);
export const descriptionMarkers = Object.freeze(['做什么：', '何时用：', '何时不用：']);
export const universalRubric = Object.freeze(['U1', 'U2', 'U3', 'U4', 'U5']);
export const gates = Object.freeze({
  triggerRateMin: 0.95, nearMissRateMax: 0.05, minShouldTriggerPerSkill: 3,
  sampleGroupsMin: 3, sampleScoreMin: 90,
  pairedDeltaMin: 5, pairedRunsMin: 3, l3ItemsMin: 5, l3HeldoutMin: 2,
});

const secretPatterns = [
  { label: 'openai-style key', pattern: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { label: 'github token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { label: 'aws access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'assigned secret', pattern: /\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*["'][^"'\s]{12,}["']/i },
];
const levelRank = { L0: 0, L1: 1, L2: 2, L3: 3 };

// JSON Schema 子集（本规范三份 schema 只用到这些关键字）；不引入依赖，保持仓库零 npm 运行时。
export function validateSchema(schema, value, at = '$', root = schema, out = []) {
  if (schema.$ref) {
    const target = schema.$ref.replace(/^#\//, '').split('/').reduce((node, key) => node?.[key], root);
    if (!target) throw new Error(`unresolved $ref ${schema.$ref}`);
    return validateSchema(target, value, at, root, out);
  }
  if ('const' in schema && value !== schema.const) out.push(`${at}: 应为 ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) out.push(`${at}: 不在 ${JSON.stringify(schema.enum)} 中`);
  if (schema.type) {
    const types = [].concat(schema.type);
    if (!types.some(type => matchesType(type, value))) { out.push(`${at}: 类型应为 ${types.join('|')}`); return out; }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) out.push(`${at}: 长度少于 ${schema.minLength}`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) out.push(`${at}: 不符合 ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${at}: 小于 ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${at}: 大于 ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${at}: 少于 ${schema.minItems} 项`);
    if (schema.items) value.forEach((item, i) => validateSchema(schema.items, item, `${at}[${i}]`, root, out));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) if (!(key in value)) out.push(`${at}: 缺少 ${key}`);
    for (const [key, sub] of Object.entries(value)) {
      if (schema.properties?.[key]) validateSchema(schema.properties[key], sub, `${at}.${key}`, root, out);
      else if (schema.additionalProperties === false) out.push(`${at}: 不允许字段 ${key}`);
    }
  }
  return out;
}

function matchesType(type, value) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return Number.isInteger(value);
  return typeof value === type;
}

export function parseFrontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return null;
  const fields = {};
  const lines = match[1].split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let val = kv[2].trim();
    if (/^[>|]-?$/.test(val)) {
      const block = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) block.push(lines[++i].trim());
      val = block.join(' ');
    }
    fields[kv[1]] = val.replace(/^["']|["']$/g, '');
  }
  return { fields, body: text.slice(match[0].length) };
}

export function checkBody(text, name, brandTerms = []) {
  const findings = [];
  const fm = parseFrontmatter(text);
  if (!fm) return [{ code: 'MISSING_FRONTMATTER', detail: 'SKILL.md 缺少 frontmatter' }];
  if (fm.fields.name !== name) findings.push({ code: 'NAME_MISMATCH', detail: `frontmatter name=${fm.fields.name}，记录 name=${name}` });
  const description = fm.fields.description ?? '';
  const positions = descriptionMarkers.map(marker => description.indexOf(marker));
  if (positions.some(p => p < 0) || positions.some((p, i) => i > 0 && p < positions[i - 1])) {
    findings.push({ code: 'DESCRIPTION_NOT_THREE_PART', detail: `description 须依次包含 ${descriptionMarkers.join('、')}` });
  }
  const headings = [...fm.body.replace(/```[\s\S]*?```/g, '').matchAll(/^## (.+)$/gm)].map(m => m[1].trim());
  if (JSON.stringify(headings) !== JSON.stringify(bodySections)) {
    findings.push({ code: 'BODY_SECTIONS', detail: `二级标题应为 ${bodySections.join(' / ')}，实际 ${headings.join(' / ') || '无'}` });
  }
  const lower = text.toLowerCase();
  for (const term of brandTerms) {
    if (new RegExp(`(^|[^a-z0-9])${escapeRegExp(term.toLowerCase())}([^a-z0-9]|$)`, 'u').test(lower)) {
      findings.push({ code: 'BRAND_TERM', detail: `正文出现品牌词 ${term}` });
    }
  }
  return findings;
}

export function scanSecrets(text) {
  return secretPatterns.filter(({ pattern }) => pattern.test(text)).map(({ label }) => label);
}

// 层级与状态必须由检验结果推出，不能手填超前。
export function checkLevel(record) {
  const findings = [];
  const { checks: c, level, verification } = record;
  const rank = levelRank[level];
  const need = (cond, code, detail) => { if (!cond) findings.push({ code, detail }); };
  if (c.B.status === '通过') {
    need(typeof c.B.trigger_rate === 'number' && c.B.trigger_rate >= gates.triggerRateMin, 'CHECK_B_GATE', `检验 B 通过须调用率 ≥ ${gates.triggerRateMin}`);
    need(typeof c.B.near_miss_rate === 'number' && c.B.near_miss_rate <= gates.nearMissRateMax, 'CHECK_B_GATE', `检验 B 通过须近邻误调用率 ≤ ${gates.nearMissRateMax}`);
  }
  if (c.C.status === '通过') {
    need((c.C.groups ?? 0) >= gates.sampleGroupsMin && (c.C.min_score ?? 0) >= gates.sampleScoreMin, 'CHECK_C_GATE', `检验 C 通过须 ≥ ${gates.sampleGroupsMin} 组且每组 ≥ ${gates.sampleScoreMin} 分`);
  }
  if (c.D.status === '通过') {
    need((c.D.delta ?? -Infinity) >= gates.pairedDeltaMin, 'CHECK_D_GATE', `检验 D 通过须提升 ≥ ${gates.pairedDeltaMin}`);
    need((c.D.ci_low ?? -Infinity) > 0, 'CHECK_D_GATE', '检验 D 通过须置信区间下限 > 0');
    need((c.D.heldout_delta ?? -Infinity) > 0, 'CHECK_D_GATE', '检验 D 通过须留出题提升 > 0');
    need((c.D.runs ?? 0) >= gates.pairedRunsMin, 'CHECK_D_GATE', `检验 D 通过须每组 ≥ ${gates.pairedRunsMin} 次`);
  }
  if (rank >= 1) need(c.A.status === '通过' && c.B.status === '通过', 'LEVEL_AHEAD', `${level} 需要检验 A、B 通过`);
  if (rank >= 2) need(c.C.status === '通过', 'LEVEL_AHEAD', `${level} 需要检验 C 通过`);
  if (rank >= 3) {
    need(c.D.status === '通过' && c.E.status === '通过', 'LEVEL_AHEAD', 'L3 需要检验 D、E 通过');
    const heldout = record.eval_items.filter(item => item.purpose === '留出').length;
    need(record.eval_items.length >= gates.l3ItemsMin && heldout >= gates.l3HeldoutMin, 'LEVEL_AHEAD', `L3 需要 ≥ ${gates.l3ItemsMin} 道题且 ≥ ${gates.l3HeldoutMin} 道留出`);
  }
  if (verification === '已验证') need(level === 'L3', 'VERIFICATION_AHEAD', '"已验证" 只能用于 L3');
  if (level === 'L3') need(['已验证', '下架'].includes(verification), 'VERIFICATION_MISMATCH', 'L3 的状态应为 已验证（或下架）');
  return findings;
}

async function listFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

async function readJson(path, findings, rel) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) {
    findings.push({ code: 'INVALID_JSON', path: rel, detail: error.message });
    return null;
  }
}

async function exists(path) { try { await stat(path); return true; } catch { return false; } }

export async function checkSpecTree(root, { brandTerms } = {}) {
  const findings = [];
  const add = (code, path, detail) => findings.push({ code, path, detail });
  const rel = path => relative(root, path).split(sep).join('/');
  const schemas = {};
  for (const name of ['skill', 'eval-item', 'trigger-set']) {
    schemas[name] = JSON.parse(await readFile(join(root, 'schemas', `${name}.schema.json`), 'utf8'));
  }
  const terms = brandTerms ?? ((await exists(join(root, 'brand-terms.json')))
    ? JSON.parse(await readFile(join(root, 'brand-terms.json'), 'utf8')).terms : []);

  const allFiles = await listFiles(root);
  for (const file of allFiles) {
    const hits = scanSecrets(await readFile(file, 'utf8'));
    if (hits.length) add('SECRET_PATTERN', rel(file), hits.join(', '));
  }

  const records = new Map();
  const recordsRoot = join(root, 'records');
  for (const domain of (await exists(recordsRoot)) ? await readdir(recordsRoot) : []) {
    const domainDir = join(recordsRoot, domain);
    if (!(await stat(domainDir)).isDirectory()) continue;
    for (const folder of await readdir(domainDir)) {
      const dir = join(domainDir, folder);
      if (!(await stat(dir)).isDirectory()) continue;
      const recordPath = join(dir, 'skill.json');
      if (!(await exists(recordPath))) { add('MISSING_RECORD', rel(dir), '缺少 skill.json'); continue; }
      const record = await readJson(recordPath, findings, rel(recordPath));
      if (!record) continue;
      for (const message of validateSchema(schemas.skill, record)) add('SCHEMA', rel(recordPath), message);
      if (record.name !== folder) add('FOLDER_MISMATCH', rel(dir), `目录名应为技能 name（${record.name}）`);
      if (record.domain !== domain) add('DOMAIN_MISMATCH', rel(dir), `记录 domain=${record.domain}，所在目录 ${domain}`);
      if (records.has(record.skill_id)) add('DUPLICATE_SKILL_ID', rel(recordPath), record.skill_id);
      records.set(record.skill_id, { record, dir });

      const files = await listFiles(dir);
      let total = 0;
      for (const file of files) {
        const chars = [...await readFile(file, 'utf8')].length;
        total += chars;
        if (chars > limits.maxFileChars) add('FILE_TOO_LARGE', rel(file), `${chars} > ${limits.maxFileChars}`);
      }
      if (files.length > limits.maxFiles) add('TOO_MANY_FILES', rel(dir), `${files.length} > ${limits.maxFiles}`);
      if (total > limits.maxTotalChars) add('TOTAL_TOO_LARGE', rel(dir), `${total} > ${limits.maxTotalChars}`);

      const bodyPath = join(dir, 'SKILL.md');
      if (!(await exists(bodyPath))) { add('MISSING_BODY', rel(dir), '缺少 SKILL.md'); continue; }
      const body = await readFile(bodyPath, 'utf8');
      for (const f of checkBody(body, record.name, terms)) add(f.code, rel(bodyPath), f.detail);
      const fmDescription = parseFrontmatter(body)?.fields.description;
      if (fmDescription && record.trigger?.description !== fmDescription) {
        add('DESCRIPTION_DRIFT', rel(recordPath), 'trigger.description 与 SKILL.md 的 description 不一致');
      }
      if (record.checks && record.eval_items) for (const f of checkLevel(record)) add(f.code, rel(recordPath), f.detail);
    }
  }

  const items = new Map();
  const evalRoot = join(root, 'evalsets');
  for (const domain of (await exists(evalRoot)) ? await readdir(evalRoot) : []) {
    const itemsDir = join(evalRoot, domain, 'items');
    for (const file of (await exists(itemsDir)) ? await listFiles(itemsDir) : []) {
      const item = await readJson(file, findings, rel(file));
      if (!item) continue;
      for (const message of validateSchema(schemas['eval-item'], item)) add('SCHEMA', rel(file), message);
      if (basename(file) !== `${item.item_id}.json`) add('ITEM_FILENAME', rel(file), `文件名应为 ${item.item_id}.json`);
      if (item.purpose === '留出') add('HELDOUT_IN_PUBLIC', rel(file), '留出题不得放进公开仓库');
      for (const u of universalRubric) if (!item.universal_rubric?.includes(u)) add('MISSING_UNIVERSAL', rel(file), `缺通用评分标准 ${u}`);
      const ids = (item.rubric ?? []).map(r => r.id);
      if (new Set(ids).size !== ids.length) add('DUPLICATE_RUBRIC_ID', rel(file), ids.join(','));
      for (const r of item.rubric ?? []) {
        if (r.veto && (!r.veto_reason || r.veto_reason === '否')) add('VETO_REASON', rel(file), `${r.id} 标为一票否决但没写原因`);
      }
      for (const id of item.skill_ids ?? []) if (!records.has(id)) add('UNKNOWN_SKILL', rel(file), id);
      items.set(item.item_id, item);
    }
    const triggerPath = join(evalRoot, domain, 'triggers.json');
    if (await exists(triggerPath)) {
      const set = await readJson(triggerPath, findings, rel(triggerPath));
      if (set) {
        for (const message of validateSchema(schemas['trigger-set'], set)) add('SCHEMA', rel(triggerPath), message);
        const counts = Object.fromEntries((set.candidate_skills ?? []).map(id => [id, 0]));
        for (const t of set.should_trigger ?? []) {
          if (!(t.expected_skill in counts)) add('TRIGGER_UNKNOWN_SKILL', rel(triggerPath), `${t.id} → ${t.expected_skill}`);
          else counts[t.expected_skill] += 1;
        }
        for (const [id, n] of Object.entries(counts)) {
          if (!records.has(id)) add('UNKNOWN_SKILL', rel(triggerPath), id);
          if (n < gates.minShouldTriggerPerSkill) add('TOO_FEW_TRIGGERS', rel(triggerPath), `${id} 只有 ${n} 条该调用语句`);
        }
        const ids = [...(set.should_trigger ?? []), ...(set.near_miss ?? [])].map(t => t.id);
        if (new Set(ids).size !== ids.length) add('DUPLICATE_TRIGGER_ID', rel(triggerPath), '语句编号重复');
      }
    }
  }

  for (const { record, dir } of records.values()) {
    for (const ref of record.eval_items ?? []) {
      const present = items.has(ref.item_id);
      if (ref.purpose === '留出') {
        if (present || allFiles.some(f => basename(f).includes(ref.item_id))) add('HELDOUT_IN_PUBLIC', rel(dir), `${ref.item_id} 是留出题，不得出现在公开目录`);
      } else if (!present) {
        add('MISSING_ITEM', rel(dir), `${ref.item_id}（${ref.purpose}）不在 evalsets 中`);
      } else if (!items.get(ref.item_id).skill_ids.includes(record.skill_id)) {
        add('ITEM_SKILL_MISMATCH', rel(dir), `${ref.item_id} 的 skill_ids 不含 ${record.skill_id}`);
      }
    }
  }

  return {
    ok: findings.length === 0,
    root,
    skills: [...records.values()].map(({ record, dir }) => ({ skill_id: record.skill_id, name: record.name, path: rel(dir), level: record.level, verification: record.verification })),
    items: [...items.keys()].sort(),
    findings,
  };
}

const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');

export async function buildLock(root, { repo, commit, recordsRoot = 'docs/skill-spec-v1/records' }) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('--commit 须为 40 位提交号');
  const report = await checkSpecTree(root);
  if (!report.ok) throw new Error('检验 A 未通过，不生成 skills.lock');
  const skills = [];
  for (const skill of report.skills) {
    const dir = join(root, skill.path);
    const relPath = skill.path.replace(/^records\//, '');
    skills.push({ skill_id: skill.skill_id, path: relPath, record_sha256: await sha256(join(dir, 'skill.json')), body_sha256: await sha256(join(dir, 'SKILL.md')), level: skill.level, verification: skill.verification });
  }
  return { lock_version: 1, source: { repo, commit, records_root: recordsRoot }, skills };
}

async function main(argv) {
  const args = argv.slice(2);
  const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const root = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
  if (!root) {
    console.error('用法: node skill-record-check.mjs <规范目录> [--emit-lock --repo owner/name --commit <40位>] [--out 文件]');
    return 2;
  }
  const result = args.includes('--emit-lock')
    ? await buildLock(root, { repo: opt('--repo') ?? 'zjgulai/skills-library', commit: opt('--commit') })
    : await checkSpecTree(root);
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (opt('--out')) await writeFile(opt('--out'), text);
  else process.stdout.write(text);
  return result.ok === false ? 1 : 0;
}

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
