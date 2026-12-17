const $ = id => document.getElementById(id);
const flags = ['bridgeEnabled', 'bridgeRelayEnabled', 'bridgePushOnNewNotices', 'phonePushEnabled'];
const labels = { connected: '已连接', connecting: '连接中', disabled: '未开启', error: '重连中' };
const when = at => new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
let info, timer, revision = 0;

function feedback(text) {
  clearTimeout(timer);
  $('feedback').textContent = text;
  timer = setTimeout(() => $('feedback').textContent = '', 3400);
}

async function request(path, data) {
  const response = await fetch('/api/bridge/' + path, data ? { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {});
  const result = await response.json();
  if (!result.ok) throw Error(result.error || '操作失败');
  return result;
}

function render(s) {
  if (!info) {
    Theme.apply(s.themeColor);
    for (const key of ['bridgeRelayUrl', 'externalPushUrl']) $(key).value = s[key];
  }
  if (s.pairingUri !== info?.pairingUri) $('qr').innerHTML = QR.svg(s.pairingUri);
  info = s;
  for (const key of flags) $(key).checked = key === 'bridgeEnabled' ? s.enabled : s[key];
  $('relay').dataset.state = s.relayStatus;
  $('relay').textContent = '跨网加密通道 · ' + labels[s.relayStatus];
  $('seen').textContent = s.relayError || '校园网 / 4G / 5G' + (s.lastPhoneSeenAt ? ' · 手机最近在线 ' + when(s.lastPhoneSeenAt) : '');
  $('lan').dataset.state = s.listening ? 'connected' : 'disabled';
  $('lan').textContent = '局域网直连 · ' + (s.listening ? '正在监听 ' : '未开启 · ') + s.port;
  $('local').textContent = s.lastError || (s.lastClientAt ? '最近直连 ' + when(s.lastClientAt) : '同一 Wi-Fi 下可直接同步');
  $('token').textContent = s.token;
  $('lanInfo').textContent = s.addresses.map(a => a.address + ':' + s.port).join(' / ') || '暂无局域网地址';
  $('phonePushDays').value = s.phonePushDays;
  $('times').replaceChildren(...s.phonePushTimes.map(time => {
    const button = document.createElement('button');
    button.textContent = time + '  ×';
    button.setAttribute('aria-label', '删除 ' + time);
    button.onclick = () => save({ phonePushTimes: s.phonePushTimes.filter(t => t !== time) });
    return button;
  }));
  const at = s.phoneDigestScheduler.nextRunAt;
  $('next').textContent = !s.enabled || !s.relayEnabled ? '开启手机联动和跨网加密后即可推送' :
    !s.phonePushEnabled ? '定时汇总已关闭' :
    s.phoneDigestScheduler.status === 'grace' ? '即将补发错过的汇总' :
    s.phoneDigestScheduler.status === 'retry_wait' ? '下次重试　' + when(s.phoneDigestScheduler.nextWakeAt) : at ? '下次推送　' + when(at) : '请添加推送时刻';
  $('test').disabled = $('digest').disabled = !(s.enabled && s.relayEnabled);
}

async function refresh() {
  const id = revision;
  try {
    const s = await request('info');
    if (id === revision) render(s);
  } catch (error) { feedback(error.message); }
}

async function save(data, path = 'settings') {
  const id = ++revision;
  try {
    const s = await request(path, data);
    if (id === revision) render(s);
    feedback(path === 'settings' ? '设置已保存' : '重置成功，请重新配对');
  } catch (error) { feedback(error.message); await refresh(); }
}

for (const key of flags) $(key).onchange = () => save({ [key]: $(key).checked });
$('phonePushDays').onchange = e => save({ phonePushDays: e.target.value });
$('add').onclick = () => save({ phonePushTimes: [...info.phonePushTimes, $('time').value] });
$('save').onclick = () => save({ bridgeRelayUrl: $('bridgeRelayUrl').value.trim(), externalPushUrl: $('externalPushUrl').value.trim() });
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(info.pairingUri); feedback('配对口令已复制'); }
  catch { feedback('无法复制，请用手机扫码'); }
};
for (const key of ['reset', 'resetSecret']) $(key).onclick = () => {
  if (confirm('重置后需要重新配对，确定继续？')) save({}, key === 'reset' ? 'reset' : 'reset-secret');
};
for (const key of ['test', 'digest']) $(key).onclick = async () => {
  $(key).disabled = true;
  try {
    const result = await request(key === 'test' ? 'push-test' : 'digest-now', {});
    feedback(result.silent ? '暂无待办，已静默同步' : '已发送到加密信箱');
  } catch (error) { feedback(error.message); }
  await refresh();
};
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 8000);
