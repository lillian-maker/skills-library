import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLock, checkSpecTree, validateSchema } from '../trial-home/screening/skill-record-check.mjs';

const specRoot = fileURLToPath(new URL('../../docs/skill-spec-v1/', import.meta.url));
const daily = 'records/S3/ads-daily-monitor';

async function withCopy(mutate) {
  const dir = await mkdtemp(join(tmpdir(), 'skill-spec-'));
  try {
    await cp(specRoot, dir, { recursive: true });
    await mutate(dir);
    return await checkSpecTree(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const editJson = async (path, edit) => {
  const value = JSON.parse(await readFile(path, 'utf8'));
  edit(value);
  await writeFile(path, JSON.stringify(value, null, 2));
};
const editText = async (path, edit) => writeFile(path, edit(await readFile(path, 'utf8')));
const codes = report => [...new Set(report.findings.map(f => f.code))].sort();

test('the committed spec tree passes check A', async () => {
  const report = await checkSpecTree(specRoot);
  assert.deepEqual(report.findings, []);
  assert.equal(report.ok, true);
  assert.deepEqual(report.skills.map(s => s.skill_id).sort(), ['SKL-ADS-001', 'SKL-ADS-002', 'SKL-ADS-003']);
  assert.deepEqual(report.items, ['EVL-ADS-001', 'EVL-ADS-002', 'EVL-ADS-003']);
});

test('a missing required field fails the schema', async () => {
  const report = await withCopy(dir => editJson(join(dir, daily, 'skill.json'), r => { delete r.stop_conditions; }));
  assert.deepEqual(codes(report), ['SCHEMA']);
  assert.match(report.findings[0].detail, /stop_conditions/);
});

test('a held-out item in the public tree is rejected', async () => {
  const report = await withCopy(async dir => {
    const item = JSON.parse(await readFile(join(dir, 'evalsets/S3/items/EVL-ADS-001.json'), 'utf8'));
    await writeFile(join(dir, 'evalsets/S3/items/EVL-ADS-H01.json'), JSON.stringify({ ...item, item_id: 'EVL-ADS-H01', purpose: '留出' }));
  });
  assert.deepEqual(codes(report), ['HELDOUT_IN_PUBLIC']);
  assert.equal(report.findings.length, 2, 'flagged both as a public held-out item and against the record that registers it');
});

test('a level ahead of its checks is rejected', async () => {
  const report = await withCopy(dir => editJson(join(dir, daily, 'skill.json'), r => { r.level = 'L1'; r.checks.A.status = '通过'; }));
  assert.deepEqual(codes(report), ['LEVEL_AHEAD']);
});

test('check B marked passed below the gate is rejected', async () => {
  const report = await withCopy(dir => editJson(join(dir, daily, 'skill.json'), r => {
    Object.assign(r.checks.B, { status: '通过', trigger_rate: 0.9, near_miss_rate: 0 });
  }));
  assert.deepEqual(codes(report), ['CHECK_B_GATE']);
});

test('check D marked passed with a delta under 5 points is rejected', async () => {
  const report = await withCopy(dir => editJson(join(dir, daily, 'skill.json'), r => {
    Object.assign(r.checks.D, { status: '通过', delta: 3, ci_low: 0.5, heldout_delta: 1, runs: 3 });
  }));
  assert.deepEqual(codes(report), ['CHECK_D_GATE']);
});

test('"已验证" below L3 is rejected', async () => {
  const report = await withCopy(dir => editJson(join(dir, daily, 'skill.json'), r => { r.verification = '已验证'; }));
  assert.deepEqual(codes(report), ['VERIFICATION_AHEAD']);
});

test('body defects are found: brand term, section order, description markers', async () => {
  const report = await withCopy(dir => editText(join(dir, daily, 'SKILL.md'), text => text
    .replace('何时不用：', '不要用于：')
    .replace('## 依据', '## 参考')
    .replace('## 步骤', '## 步骤\n\n示例店铺 Momcozy 的做法')));
  assert.deepEqual(codes(report), ['BODY_SECTIONS', 'BRAND_TERM', 'DESCRIPTION_DRIFT', 'DESCRIPTION_NOT_THREE_PART']);
});

test('secrets and oversize files are found', async () => {
  const report = await withCopy(async dir => {
    await writeFile(join(dir, daily, 'references.md'), `api_key = "${'x'.repeat(16)}"\n`);
    await writeFile(join(dir, daily, 'big.txt'), 'a'.repeat(65537));
  });
  assert.deepEqual(codes(report), ['FILE_TOO_LARGE', 'SECRET_PATTERN']);
});

test('a folder not named after the skill is rejected', async () => {
  const report = await withCopy(dir => editJson(join(dir, daily, 'skill.json'), r => { r.name = 'ads-daily-check'; }));
  assert.ok(codes(report).includes('FOLDER_MISMATCH'));
  assert.ok(codes(report).includes('NAME_MISMATCH'));
});

test('a trigger set with too few statements for one skill is rejected', async () => {
  const report = await withCopy(dir => editJson(join(dir, 'evalsets/S3/triggers.json'), set => {
    for (const t of set.should_trigger) if (t.expected_skill === 'SKL-ADS-003') t.expected_skill = 'SKL-ADS-002';
  }));
  assert.deepEqual(codes(report), ['TOO_FEW_TRIGGERS']);
});

test('a public item that names an unknown skill is rejected', async () => {
  const report = await withCopy(dir => editJson(join(dir, 'evalsets/S3/items/EVL-ADS-003.json'), item => { item.skill_ids = ['SKL-ADS-099']; }));
  assert.deepEqual(codes(report), ['ITEM_SKILL_MISMATCH', 'UNKNOWN_SKILL']);
});

test('buildLock pins the commit and file digests', async () => {
  const commit = 'a'.repeat(40);
  const lock = await buildLock(specRoot, { repo: 'zjgulai/skills-library', commit });
  assert.equal(lock.source.commit, commit);
  const entry = lock.skills.find(s => s.skill_id === 'SKL-ADS-001');
  assert.equal(entry.path, 'S3/ads-daily-monitor');
  const digest = createHash('sha256').update(await readFile(join(specRoot, daily, 'SKILL.md'))).digest('hex');
  assert.equal(entry.body_sha256, digest);
  await assert.rejects(buildLock(specRoot, { repo: 'x/y', commit: 'abc' }), /40/);
});

test('validateSchema covers the keywords the schemas use', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'string', pattern: '^x' }, b: { enum: [1, 2] } } };
  assert.deepEqual(validateSchema(schema, { a: 'xy' }), []);
  assert.equal(validateSchema(schema, { a: 'y', b: 3, c: 0 }).length, 3);
  assert.equal(validateSchema(schema, {}).length, 1);
});
