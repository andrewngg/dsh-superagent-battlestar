'use strict';

/**
 * 设备详情「网络与网页服务」链接的打开方式。
 *
 * 背景：母机上的网页服务（ComfyUI 8188、DSH Web 53032 等）和 Hub 是同一台机器、
 * 不同端口。APK 的 WebView 只应承载与 Hub 完全同源的页面；其它端口/主机的地址
 * 必须交给系统浏览器打开，不能在 APK 里内嵌打开。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('设备网页服务链接：APK 内走系统浏览器，浏览器端仍新标签打开', () => {
  const app = read('hub/web/assets/app.js');

  assert.match(app, /function openServiceUrl\(url\)/, '应有统一的「打开服务地址」函数');
  assert.match(app, /typeof bridge\.openExternal === 'function'/, '应优先调用 APK 的 openExternal 桥');
  assert.match(app, /window\.open\(target, '_blank', 'noopener'\)/, '非 APK 环境回退浏览器新标签');
  assert.match(app, /function serviceLinkHandler\(url\)/, '地址链接应拦截点击');
  assert.match(app, /event\.preventDefault\(\)[\s\S]{0,200}bridge\.openExternal/, 'APK 内阻止 WebView 导航并改走系统浏览器');

  const linkUses = app.match(/onclick: serviceLinkHandler\(url\)/g) || [];
  assert.equal(linkUses.length, 2, '自动申报与手动登记两处地址都应走 serviceLinkHandler');
  const openUses = app.match(/text: '打开', onclick: \(\) => openServiceUrl\(url\)/g) || [];
  assert.equal(openUses.length, 2, '两处「打开」按钮都应走 openServiceUrl');
  assert.doesNotMatch(app, /window\.open\(url, '_blank', 'noopener'\)/, '服务链接不应再直接 window.open');
});

test('APK：只有与 Hub 同源（host + 端口）的页面留在 WebView，其它 http(s) 交系统浏览器', () => {
  const java = read('android/src/com/superbutler/app/MainActivity.java');

  assert.match(java, /private static final String APP_VERSION = "0\.1\.10";/);
  assert.match(java, /private boolean isHubOrigin\(Uri uri\)/, '应有同源（含端口）判断');
  assert.match(java, /int hubPort = effectivePort\(Uri\.parse\(hub\)\);/, 'Hub 端口参与比较');
  assert.match(java, /int targetPort = effectivePort\(uri\);/, '目标地址端口参与比较');
  assert.match(java, /if \(isHubOrigin\(uri\)\) \{[\s\S]{0,120}syncBridgeForUrl\(url\);[\s\S]{0,80}return false;/, '同源页面留在 WebView');
  assert.match(java, /if \(isHubOrigin\(uri\)\) \{[\s\S]{0,200}openExternally\(uri\);/, '其它地址交系统浏览器');
  assert.match(java, /@JavascriptInterface\s+public void openExternal\(String url\)/, 'JS 桥提供 openExternal');
  assert.match(java, /runOnUiThread\(new Runnable\(\) \{[\s\S]{0,200}openExternally\(target\);/, '桥调用在主线程打开外部浏览器');
});

test('APK 版本号与构建产物名同步升级到 0.1.10', () => {
  const manifest = read('android/AndroidManifest.xml');
  assert.match(manifest, /android:versionCode="11"/);
  assert.match(manifest, /android:versionName="0\.1\.10"/);

  const build = read('android/build-apk.ps1');
  assert.match(build, /BattleStar-0\.1\.10\.apk/);
});
