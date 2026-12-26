// 应用内自动检测更新、后台预下载就绪提示 & 一键应用并自动重启
const UPDATE_AUTO_KEY = 'qs-update-auto';
const UPDATE_IGNORED_KEY = 'qs-update-ignored-tag';

const updateDialog = $('updateDialog');
const updateBadge = $('updateBadge');
const updateTitle = $('updateTitle');
const updateVerPill = $('updateVerPill');
const updateStatus = $('updateStatus');
const updateProgress = $('updateProgress');
const updateNotesBox = $('updateNotesBox');
const updateNotes = $('updateNotes');
const updateMirrorBox = $('updateMirrorBox');
const installUpdate = $('installUpdate');
const downloadUpdate = $('downloadUpdate');
const ignoreUpdate = $('ignoreUpdate');
const dismissUpdate = $('dismissUpdate');
const closeUpdate = $('closeUpdate');
const updateReadyPill = $('updateReadyPill');

let checkingUpdate = false;
let installingUpdate = false;
let restartingUpdate = false;
let currentUpdateTag = null;
let updateSnapshot = null;
let lastReleaseUrl = 'https://github.com/qwe2017095180-tech/qingsong-rili/releases/latest';

function isRestartSupported() {
  return Boolean(updateSnapshot?.restartSupported ?? app.data?.desktop?.connected);
}

function setUpdateStatus(message, kind = 'normal') {
  updateStatus.textContent = message;
  updateStatus.classList.remove('update-error', 'update-ok');
  if (kind === 'error') updateStatus.classList.add('update-error');
  if (kind === 'ok') updateStatus.classList.add('update-ok');
}

function resetUpdateModalChrome() {
  updateBadge.classList.remove('ready');
  updateProgress.hidden = true;
  updateMirrorBox.hidden = true;
  ignoreUpdate.hidden = true;
  installUpdate.hidden = true;
  installUpdate.disabled = false;
  installUpdate.textContent = '立即一键更新';
  downloadUpdate.hidden = true;
  downloadUpdate.textContent = '前往发布页';
  dismissUpdate.disabled = false;
  dismissUpdate.textContent = '关闭';
  closeUpdate.disabled = false;
}

function renderUpdateReadyPill() {
  if (!updateReadyPill) return;
  const st = updateSnapshot;
  if (!st) {
    updateReadyPill.hidden = true;
    return;
  }
  if (st.state === 'installed' && st.restartRequired && st.latest) {
    updateReadyPill.textContent = `🔄 已更新 v${st.latest}，待重启`;
    updateReadyPill.title = `v${st.latest} 已安装完成，点击查看说明`;
    updateReadyPill.hidden = false;
    return;
  }
  if (st.state === 'ready' && st.latest && st.tag) {
    if (localStorage.getItem(UPDATE_IGNORED_KEY) === st.tag) {
      updateReadyPill.hidden = true;
      return;
    }
    updateReadyPill.textContent = `✨ 新版 v${st.latest} 已就绪`;
    updateReadyPill.title = `轻松日程 v${st.latest} 已在后台下载校验完成，点击一键更新`;
    updateReadyPill.hidden = false;
    return;
  }
  updateReadyPill.hidden = true;
}

function reportInstalledUpdate(version) {
  resetUpdateModalChrome();
  updateBadge.textContent = '更新完成';
  updateBadge.classList.add('ready');
  updateTitle.textContent = `已安装 v${version}`;
  updateVerPill.hidden = true;
  updateNotesBox.hidden = true;
  setUpdateStatus(`✓ 已成功更新至 v${version}！请退出并重新打开轻松日程生效。`, 'ok');
  if (!updateDialog.open) updateDialog.showModal();
}

async function pollServerRestart(targetVersion) {
  let sawDisconnect = false;
  await new Promise((resolve) => setTimeout(resolve, 900));
  for (let i = 0; i < 45; i++) {
    try {
      const res = await fetch('/api/runtime', {
        cache: 'no-store',
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (sawDisconnect || (targetVersion && data?.version === targetVersion)) {
          location.reload();
          return;
        }
      } else {
        sawDisconnect = true;
      }
    } catch {
      sawDisconnect = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  restartingUpdate = false;
  installingUpdate = false;
  updateProgress.hidden = true;
  dismissUpdate.disabled = false;
  dismissUpdate.textContent = '关闭';
  closeUpdate.disabled = false;
  setUpdateStatus(`✓ v${targetVersion} 已完成安装。如窗口未自动重新打开，请手动重新启动轻松日程。`, 'ok');
}

function enterRestartingState(version) {
  if (restartingUpdate) return;
  restartingUpdate = true;
  installingUpdate = true;
  resetUpdateModalChrome();
  updateBadge.textContent = '正在重启';
  updateTitle.textContent = `正在重启进入 v${version}…`;
  updateVerPill.hidden = true;
  updateNotesBox.hidden = true;
  updateProgress.hidden = false;
  dismissUpdate.disabled = true;
  closeUpdate.disabled = true;
  setUpdateStatus(`更新已应用，正在重启进入 v${version}，服务恢复后页面会自动刷新…`, 'ok');
  if (!updateDialog.open) updateDialog.showModal();
  void pollServerRestart(version);
}

function bindUpdateSettings(checkButton, autoToggle) {
  if (checkButton) checkButton.onclick = () => checkForAppUpdate({ silent: false });
  if (autoToggle) {
    autoToggle.checked = localStorage.getItem(UPDATE_AUTO_KEY) !== 'off';
    autoToggle.onchange = () => {
      localStorage.setItem(UPDATE_AUTO_KEY, autoToggle.checked ? 'on' : 'off');
    };
  }
}

function populateAvailableRelease(result, { allowIgnore = false, prepared = false, restartSupported = isRestartSupported() } = {}) {
  currentUpdateTag = result.tag;
  if (result.url) lastReleaseUrl = result.url;
  updateBadge.textContent = prepared ? '已下载就绪' : '发现新版本';
  updateBadge.classList.toggle('ready', Boolean(prepared));
  updateTitle.textContent = `轻松日程 ${result.tag}`;
  updateVerPill.textContent = `v${result.current} → v${result.latest}`;
  updateVerPill.hidden = false;

  const notes = (result.notes || '').trim();
  updateNotes.textContent = notes || '常规功能优化与稳定性修复';
  updateNotesBox.hidden = false;

  if (prepared) {
    setUpdateStatus(
      restartSupported
        ? '新版本已在后台下载并校验完成，点击下方按钮立即更新并重启。'
        : '新版本已在后台下载并校验完成，点击下方按钮立即应用更新。',
      'ok',
    );
  } else {
    setUpdateStatus(
      result.canInstall !== false
        ? (restartSupported
            ? '点击下方按钮即可自动下载、校验本地数据并更新重启。'
            : '已准备就绪，点击下方「立即一键更新」即可自动下载并完成升级。')
        : '当前程序目录不可写，请点击下方按钮前往发布页下载新版安装包。',
    );
  }

  ignoreUpdate.hidden = !allowIgnore;
  ignoreUpdate.onclick = () => {
    if (result.tag) localStorage.setItem(UPDATE_IGNORED_KEY, result.tag);
    renderUpdateReadyPill();
    updateDialog.close();
  };
  dismissUpdate.textContent = '稍后再说';

  if (prepared || result.canInstall !== false) {
    installUpdate.hidden = false;
    installUpdate.textContent = prepared
      ? (restartSupported ? '立即更新并重启' : '立即应用更新')
      : (restartSupported ? '下载并更新重启' : '立即一键更新');
    installUpdate.onclick = () => applyAppUpdate(result.tag, { wasPrepared: prepared });
    downloadUpdate.href = lastReleaseUrl;
    downloadUpdate.textContent = '前往发布页';
    downloadUpdate.hidden = false;
  } else {
    downloadUpdate.href = lastReleaseUrl;
    downloadUpdate.textContent = '下载新版安装包';
    downloadUpdate.hidden = false;
  }
}

function openReadyUpdateDialog(st) {
  if (!st || installingUpdate || restartingUpdate) return;
  resetUpdateModalChrome();
  populateAvailableRelease(st, {
    allowIgnore: true,
    prepared: st.state === 'ready',
    restartSupported: Boolean(st.restartSupported ?? isRestartSupported()),
  });
  if (!updateDialog.open) updateDialog.showModal();
}

function handleUpdateSnapshot(next) {
  if (!next || typeof next !== 'object') return;
  updateSnapshot = { ...(updateSnapshot || {}), ...next };
  renderUpdateReadyPill();
  if (
    updateDialog.open
    && !installingUpdate
    && !restartingUpdate
    && !checkingUpdate
    && updateSnapshot.state === 'ready'
    && updateSnapshot.tag
    && updateSnapshot.tag === currentUpdateTag
  ) {
    resetUpdateModalChrome();
    populateAvailableRelease(updateSnapshot, {
      allowIgnore: true,
      prepared: true,
      restartSupported: Boolean(updateSnapshot.restartSupported ?? isRestartSupported()),
    });
  }
}

async function syncUpdateStatus() {
  try {
    const res = await api('/api/update/status');
    if (res && res.ok) handleUpdateSnapshot(res);
    return res;
  } catch {
    return null;
  }
}

async function checkForAppUpdate({ silent = false } = {}) {
  if (checkingUpdate || installingUpdate || restartingUpdate || (silent && updateDialog.open)) return;
  checkingUpdate = true;
  resetUpdateModalChrome();
  updateBadge.textContent = '应用更新';
  updateTitle.textContent = '检查更新';
  updateVerPill.hidden = true;
  updateNotesBox.hidden = true;
  updateNotes.textContent = '';

  if (!silent) {
    // 若本地已后台预下载完成，优先瞬间打开就绪态弹窗，同时仍在后台刷新一次状态
    if (updateSnapshot?.state === 'ready' && updateSnapshot.tag && updateSnapshot.latest) {
      checkingUpdate = false;
      openReadyUpdateDialog(updateSnapshot);
      void syncUpdateStatus();
      return;
    }
    setUpdateStatus('正在通过加速镜像检查最新版本…');
    updateProgress.hidden = false;
    updateDialog.showModal();
  }

  try {
    const result = await api('/api/update/check', { method: 'POST' });
    updateProgress.hidden = true;
    if (!result.ok) throw new Error(result.error || '检查更新失败');

    if (result.restartRequired) {
      handleUpdateSnapshot({ state: 'installed', latest: result.latest, restartRequired: true });
      if (silent) {
        ModalQueue.enqueue(1, 'update', () => reportInstalledUpdate(result.latest));
      } else {
        reportInstalledUpdate(result.latest);
      }
      return;
    }

    if (!result.hasUpdate) {
      if (!silent) {
        updateBadge.textContent = '已是最新';
        updateTitle.textContent = `当前 v${result.current}`;
        setUpdateStatus(result.latest
          ? `当前已是最新版本 v${result.current}`
          : `当前版本 v${result.current}，GitHub 暂无可用的稳定版`, 'ok');
      }
      return;
    }

    if (silent && localStorage.getItem(UPDATE_IGNORED_KEY) === result.tag) {
      return;
    }

    const prepared = Boolean(result.prepared || (updateSnapshot?.state === 'ready' && updateSnapshot.tag === result.tag));
    const restartSupported = Boolean(result.restartSupported ?? isRestartSupported());

    if (silent) {
      ModalQueue.enqueue(1, 'update', () => {
        if (document.body.classList.contains('onboarding-locked')) return;
        if (updateDialog.open) return;
        resetUpdateModalChrome();
        populateAvailableRelease(result, { allowIgnore: true, prepared, restartSupported });
        updateDialog.showModal();
      });
    } else {
      populateAvailableRelease(result, { allowIgnore: false, prepared, restartSupported });
    }
  } catch (error) {
    updateProgress.hidden = true;
    if (!silent) {
      updateBadge.textContent = '检查失败';
      updateTitle.textContent = '无法连接更新源';
      setUpdateStatus(error.message || '检查更新失败', 'error');
      installUpdate.hidden = false;
      installUpdate.textContent = '重试';
      installUpdate.onclick = () => checkForAppUpdate({ silent: false });
      downloadUpdate.href = lastReleaseUrl;
      downloadUpdate.hidden = false;
    }
  } finally {
    checkingUpdate = false;
  }
}

async function applyAppUpdate(tag, { mirror, wasPrepared = false } = {}) {
  if (installingUpdate || restartingUpdate) return;
  installingUpdate = true;
  currentUpdateTag = tag;

  installUpdate.disabled = true;
  dismissUpdate.disabled = true;
  closeUpdate.disabled = true;
  ignoreUpdate.hidden = true;
  downloadUpdate.hidden = true;
  updateMirrorBox.hidden = true;
  updateProgress.hidden = false;
  updateBadge.classList.remove('ready');
  updateBadge.textContent = '正在更新';
  setUpdateStatus(
    wasPrepared && mirror === undefined
      ? '正在校验并应用后台已下载的新版本（保留你的全部个人数据）…'
      : mirror !== undefined
        ? `正在通过 ${mirror === 'direct' ? '直连 GitHub' : (mirror || '默认镜像')} 下载并应用更新…`
        : '正在通过加速镜像下载更新并校验本地数据安全（失败会自动切换备用镜像或直连）…',
  );

  try {
    const payload = mirror !== undefined ? { tag, mirror, restart: true } : { tag, restart: true };
    const result = await api('/api/update/apply', { method: 'POST', body: JSON.stringify(payload) });
    if (!result.ok) throw new Error(result.error || '应用更新失败');
    handleUpdateSnapshot({ state: 'installed', latest: result.latest, tag, restartRequired: true });
    if (result.restarting) {
      installingUpdate = false;
      enterRestartingState(result.latest);
      return;
    }
    installingUpdate = false;
    reportInstalledUpdate(result.latest);
  } catch (error) {
    installingUpdate = false;
    updateProgress.hidden = true;
    updateBadge.textContent = '更新失败';
    setUpdateStatus(error.message || '应用更新失败，可点下方加速镜像一键重试', 'error');
    updateMirrorBox.hidden = false;
    installUpdate.hidden = false;
    installUpdate.disabled = false;
    installUpdate.textContent = '重试';
    installUpdate.onclick = () => applyAppUpdate(tag, { wasPrepared: false });
    downloadUpdate.href = lastReleaseUrl;
    downloadUpdate.hidden = false;
    dismissUpdate.disabled = false;
    closeUpdate.disabled = false;
  }
}

updateReadyPill?.addEventListener('click', () => {
  if (!updateSnapshot) return;
  if (updateSnapshot.state === 'installed' && updateSnapshot.restartRequired && updateSnapshot.latest) {
    reportInstalledUpdate(updateSnapshot.latest);
    return;
  }
  openReadyUpdateDialog(updateSnapshot);
});

$('updateDialogMirrors')?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-update-mirror]');
  if (!btn || !currentUpdateTag || installingUpdate || restartingUpdate) return;
  applyAppUpdate(currentUpdateTag, { mirror: btn.dataset.updateMirror, wasPrepared: false });
});

function closeUpdateDialog() {
  if (!installingUpdate && !restartingUpdate && updateDialog.open) updateDialog.close();
}

dismissUpdate?.addEventListener('click', closeUpdateDialog);
closeUpdate?.addEventListener('click', closeUpdateDialog);
updateDialog?.addEventListener('cancel', (event) => {
  if (installingUpdate || restartingUpdate) event.preventDefault();
});
ModalQueue.bindBackdropClose(updateDialog, { canClose: () => !installingUpdate && !restartingUpdate });

// 监听服务端 SSE 推送的更新状态与重启事件（与托盘快捷更新、后台静默预下载联动）
if (typeof noticeEvents !== 'undefined' && noticeEvents?.addEventListener) {
  noticeEvents.addEventListener('update', (event) => {
    try {
      handleUpdateSnapshot(JSON.parse(event.data));
    } catch {}
  });
  noticeEvents.addEventListener('restart', (event) => {
    try {
      const data = JSON.parse(event.data);
      enterRestartingState(data?.version || updateSnapshot?.latest || '新版');
    } catch {}
  });
}

// 启动时同步后台更新状态；若尚未预下载且用户关闭了后台预下载但保留了启动检查，仍执行静默检查
setTimeout(async () => {
  const st = await syncUpdateStatus();
  if (st?.state === 'ready' || st?.state === 'installed') return;
  if (st?.autoBackgroundUpdate !== false) return;
  if (localStorage.getItem(UPDATE_AUTO_KEY) !== 'off') {
    if (document.body.classList.contains('onboarding-locked') || app.data?.settings?.onboardingDone === false) return;
    checkForAppUpdate({ silent: true });
  }
}, 800);
