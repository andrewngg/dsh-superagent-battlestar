'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseNetstatListeners,
  parseTasklistCsv,
  titleFromHtml,
  nameFromProbe,
  discoverWebServices,
} = require('../lib/web-services');

const NETSTAT = [
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:53032          0.0.0.0:0              LISTENING       1234',
  '  TCP    127.0.0.1:7317         0.0.0.0:0              LISTENING       5678',
  '  TCP    [::]:8188              [::]:0                 LISTENING       9012',
  '  TCP    192.168.1.5:445        0.0.0.0:0              LISTENING       42',
  '  TCP    127.0.0.1:6000         127.0.0.1:50000        ESTABLISHED     43',
  '',
].join('\r\n');

const TASKLIST = [
  '"node.exe","5678","Console","1","180,000 K"',
  '"python.exe","9012","Console","1","90,000 K"',
  '"System","42","Services","0","100 K"',
].join('\r\n');

test('parseNetstatListeners 只保留本机监听端口并去重', () => {
  assert.deepEqual(parseNetstatListeners(NETSTAT), [
    { host: '0.0.0.0', port: 53032, pid: 1234 },
    { host: '127.0.0.1', port: 7317, pid: 5678 },
    { host: '::', port: 8188, pid: 9012 },
  ]);
  // 同一个端口绑定 v4/v6 两次时只保留一条
  const dup = [
    '  TCP    0.0.0.0:9000           0.0.0.0:0              LISTENING       7',
    '  TCP    [::]:9000              [::]:0                 LISTENING       7',
  ].join('\n');
  assert.deepEqual(parseNetstatListeners(dup), [{ host: '0.0.0.0', port: 9000, pid: 7 }]);
});

test('parseTasklistCsv 解析进程名', () => {
  const map = parseTasklistCsv(TASKLIST);
  assert.equal(map.get(5678), 'node.exe');
  assert.equal(map.get(9012), 'python.exe');
  assert.equal(map.get(42), 'System');
});

test('titleFromHtml / nameFromProbe 依次回退', () => {
  assert.equal(titleFromHtml('<html><head><title> DSH Web </title></head></html>'), 'DSH Web');
  assert.equal(titleFromHtml('<html><body>hi</body></html>'), null);
  assert.equal(nameFromProbe(53032, { body: '<title>DSH Web</title>' }, 'node.exe'), 'DSH Web');
  assert.equal(nameFromProbe(11434, { body: 'Ollama is running' }, 'ollama.exe'), 'Ollama');
  assert.equal(nameFromProbe(8188, { body: 'ComfyUI' }, 'python.exe'), 'ComfyUI');
  assert.equal(nameFromProbe(12345, { body: 'hello' }, 'node.exe'), 'node :12345');
});

test('discoverWebServices 只保留 HTTP 可访问的端口（注入命令与探测）', async () => {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args].join(' '));
    if (command === 'netstat') return NETSTAT;
    if (command === 'tasklist') return TASKLIST;
    throw new Error(`unexpected command ${command}`);
  };
  const probe = async (port) => {
    if (port === 53032) return { statusCode: 200, body: '<title>DSH Web</title>' };
    if (port === 7317) return { statusCode: 200, body: '<title>BattleStar Hub</title>' };
    if (port === 8188) return { statusCode: 200, body: 'ComfyUI' };
    return null;
  };
  const services = await discoverWebServices({ platform: 'win32', run, probe });
  assert.deepEqual(services, [
    { name: 'BattleStar Hub', port: 7317, scheme: 'http', path: '' },
    { name: 'ComfyUI', port: 8188, scheme: 'http', path: '' },
    { name: 'DSH Web', port: 53032, scheme: 'http', path: '' },
  ]);
  assert.ok(calls.some((line) => line.startsWith('netstat -ano')));
  assert.ok(calls.some((line) => line.startsWith('tasklist /FO CSV')));
});

test('discoverWebServices 在非 Windows 平台直接返回空数组', async () => {
  const services = await discoverWebServices({
    platform: 'linux',
    run: async () => {
      throw new Error('should not run');
    },
  });
  assert.deepEqual(services, []);
});
