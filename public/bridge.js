function mountPhoneSettings(root, notify) {
  const $ = id => root.querySelector('#' + id);
  const flags = ['bridgeEnabled', 'bridgeRelayEnabled', 'bridgePushOnNewNotices', 'phonePushEnabled'];
  const labels = { connected: '已连接', connecting: '连接中', disabled: '未开启', error: '重连中' };
  const when = at => new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  let info, timer, revision = 0;

  function feedback(text) {
    if (notify) return notify(text);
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

  function dirtyAddresses() {
    return info && ($('bridgeRelayUrl').value !== info.relayUrl || $('externalPushUrl').value !== info.externalPushUrl);
  }

  function render(s) {
    if (!info || !dirtyAddresses()) {
      if (!notify && !info) Theme.apply(s.themeColor);
      $('bridgeRelayUrl').value = s.relayUrl;
      $('externalPushUrl').value = s.externalPushUrl;
    }
    if (s.pairingUri !== info?.pairingUri) {
      try { $('qr').innerHTML = QR.svg(s.pairingUri); }
      catch { $('qr').textContent = '无法生成二维码，请复制配对口令'; }
    }
    info = s;
    for (const key of flags) $(key).checked = key === 'bridgeEnabled' ? s.enabled : key === 'bridgeRelayEnabled' ? s.relayEnabled : s[key];
    $('relay').dataset.state = s.relayStatus;
    $('relay').textContent = '跨网加密通道 · ' + labels[s.relayStatus];
    $('seen').classList.toggle('is-error', Boolean(s.relayError));
    $('seen').textContent = s.relayError || '校园网 / 4G / 5G' + (s.lastPhoneSeenAt ? ' · 手机最近在线 ' + when(s.lastPhoneSeenAt) : '');
    if (s.lastPhoneVersion && !s.relayError) $('seen').textContent += ' · v' + s.lastPhoneVersion;
    if (s.lastPeerSyncAt) {
      $('seen').textContent += ' · 另一台电脑同步于 ' + when(s.lastPeerSyncAt)
        + (s.lastPeerDeviceName ? '（' + s.lastPeerDeviceName + '）' : '');
    }
    if (s.relayError && /429/.test(s.relayError)) {
      const adv = root.querySelector('details.advanced');
      if (adv && !adv.dataset.autoOpened) { adv.open = true; adv.dataset.autoOpened = '1'; }
    }
    for (const btn of root.querySelectorAll('[data-relay-preset]')) {
      btn.classList.toggle('on', btn.dataset.relayPreset === s.relayUrl);
    }
    $('lan').dataset.state = s.listening ? 'connected' : 'disabled';
    $('lan').textContent = '局域网直连 · ' + (s.listening ? '正在监听 ' : '未开启 · ') + s.port;
    $('local').textContent = s.lastError || (s.lastClientAt ? '最近直连 ' + when(s.lastClientAt) : '同一 Wi-Fi 下可直接同步');
    $('token').textContent = s.token;
    $('lanInfo').textContent = s.addresses.map(a => a.address + ':' + s.port).join(' / ') || '暂无局域网地址';
    $('phonePushDays').value = s.phonePushDays;
    if ($('times').dataset.values !== s.phonePushTimes.join()) $('times').replaceChildren(...s.phonePushTimes.map(time => {
      const button = document.createElement('button');
      button.textContent = time + '  ×';
      button.setAttribute('aria-label', '删除 ' + time);
      button.onclick = () => save({ phonePushTimes: s.phonePushTimes.filter(t => t !== time) });
      return button;
    }));
    $('times').dataset.values = s.phonePushTimes.join();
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

  async function save(data, path = 'settings', doneMessage) {
    const id = ++revision;
    try {
      const s = await request(path, data);
      if (id === revision) {
        render(s);
        if (Object.hasOwn(data, 'bridgeRelayUrl')) {
          $('bridgeRelayUrl').value = s.relayUrl;
          $('externalPushUrl').value = s.externalPushUrl;
        }
      }
      feedback(doneMessage || (path === 'settings' ? '设置已保存' : '重置成功，请重新配对'));
    } catch (error) { feedback(error.message); await refresh(); }
  }

  for (const key of flags) $(key).onchange = () => save({ [key]: $(key).checked });
  $('phonePushDays').onchange = e => save({ phonePushDays: e.target.value });
  $('add').onclick = () => info && save({ phonePushTimes: [...info.phonePushTimes, $('time').value] });
  $('save').onclick = () => save({ bridgeRelayUrl: $('bridgeRelayUrl').value.trim(), externalPushUrl: $('externalPushUrl').value.trim() });
  for (const btn of root.querySelectorAll('[data-relay-preset]')) {
    btn.onclick = () => {
      const url = btn.dataset.relayPreset;
      $('bridgeRelayUrl').value = url;
      save({ bridgeRelayUrl: url }, 'settings', '已切换中继服务器，请用手机重新扫码配对');
    };
  }
  $('copy').onclick = async () => {
    try { await navigator.clipboard.writeText(info.pairingUri); feedback('配对口令已复制'); }
    catch { feedback('无法复制，请用手机扫码'); }
  };
  $('importPairing').onclick = async () => {
    const input = $('pairingUri');
    const uri = input.value.trim();
    if (!uri) { feedback('请先粘贴另一台电脑的配对口令'); input.focus(); return; }
    $('importPairing').disabled = true;
    ++revision;
    try {
      const s = await request('import-pairing', { uri });
      ++revision;
      input.value = '';
      render(s);
      $('bridgeRelayUrl').value = s.relayUrl;
      feedback('已加入多设备同步，正在与另一台电脑和手机合并日程');
      await refresh();
    } catch (error) { feedback(error.message); }
    finally { $('importPairing').disabled = false; }
  };
  $('pairingUri').onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('importPairing').click(); }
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
  const poll = setInterval(() => { if (!document.hidden && !root.hidden) refresh(); }, 8000);
  return { destroy: () => clearInterval(poll), dirtyAddresses, refresh };

}

if (document.getElementById('bridgeEnabled')) mountPhoneSettings(document);
