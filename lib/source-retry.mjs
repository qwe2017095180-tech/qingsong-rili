import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isWecom } from './wecom.mjs';

const exec = promisify(execFile);
export const probeInterval = 5 * 60_000;

// An offline desktop client can leave a perfectly readable but stale cache.
// If the process list itself is unavailable, rely on the ordinary sync result.
export async function wechatOffline() {
  if (process.platform !== 'win32') return false;
  try {
    const {stdout} = await exec(process.env.SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoProfile','-NonInteractive','-Command',
       '$session = (Get-Process -Id $PID).SessionId; $clients = Get-Process -Name Weixin,WeChat -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session }; if ($clients) { "online" } elseif (Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session }) { "offline" }'],
      { windowsHide: true, timeout: 8000 });
    return stdout.trim() === 'offline';
  } catch { return false; }
}

export function pendingGroups(groups, pending) {
  const ids = new Set(pending || []);
  return (groups || []).filter(g => ids.has(g.wxid));
}

export function readReport(groups, chats, stale = false) {
  const missed = [];
  const counts = { wechat: 0, wecom: 0 };
  groups.forEach(({wxid}, index) => {
    const chat = chats[index];
    const enterprise = isWecom(wxid);
    if (!chat || chat.error || chat.windowError || (!enterprise && stale)) missed.push(wxid);
    counts[enterprise ? 'wecom' : 'wechat'] += chat?.messages?.length || 0;
  });
  return { missed, counts };
}

// Only a completed run can clear a prior failure. Never re-add a deselected chat.
export function reconcile(selected, pending, attempted, missed, completed) {
  const next = new Set(pending || []);
  if (completed) for (const g of attempted) next.delete(g.wxid);
  for (const id of missed) next.add(id);
  return [...new Set(pendingGroups(selected, next).map(g => g.wxid))];
}

export function readyIds(groups, snapshot, offline) {
  return groups.filter(({wxid}) => {
    if (!isWecom(wxid)) return !offline;
    const item = snapshot?.byId.get(wxid);
    return item && !item.windowError && !item.error;
  }).map(g => g.wxid);
}
