'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  collectAgentFiles,
  computeAgentFingerprint,
  shortFingerprint,
} = require('../../shared/agent-fingerprint.js');
const { normalizeManifest } = require('../../shared/protocol.js');

test('代理代码指纹：稳定、覆盖关键文件、不含测试', () => {
  const root = path.resolve(__dirname, '..', '..');
  const fp1 = computeAgentFingerprint(root);
  const fp2 = computeAgentFingerprint(root);
  assert.match(fp1, /^[0-9a-f]{64}$/);
  assert.equal(fp1, fp2, '相同源码应得到相同指纹');
  const files = collectAgentFiles(root);
  assert.ok(files.includes('device-agent/agent.js'));
  assert.ok(files.includes('device-agent/cli-worker.js'));
  assert.ok(files.includes('device-agent/lib/executors.js'));
  assert.ok(files.includes('shared/protocol.js'));
  assert.ok(!files.some((f) => /(^|\/)tests?\//.test(f)), '不应把测试文件算进代理指纹');
  assert.equal(shortFingerprint(fp1), fp1.slice(0, 12));
});

test('代理代码指纹：源码变化会改变指纹', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fp-'));
  try {
    fs.mkdirSync(path.join(dir, 'device-agent', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'device-agent', 'agent.js'), 'console.log(1);\n');
    fs.writeFileSync(path.join(dir, 'shared', 'protocol.js'), 'module.exports = {};\n');
    const before = computeAgentFingerprint(dir);
    fs.writeFileSync(path.join(dir, 'device-agent', 'agent.js'), 'console.log(2);\n');
    const after = computeAgentFingerprint(dir);
    assert.notEqual(before, after);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest 规范化保留 agentFingerprint', () => {
  const fp = 'c'.repeat(64);
  const result = normalizeManifest({
    name: '测试机',
    platform: 'windows',
    kind: 'custom',
    agentVersion: '0.1.0',
    agentFingerprint: fp,
  });
  assert.equal(result.errors.length, 0);
  assert.equal(result.manifest.agentFingerprint, fp);
});
