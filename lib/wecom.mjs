// The Windows search index is used only for name suggestions. No message DB access.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { collectWindows } from './wecom-window.mjs';

export const isWecom = id => typeof id === 'string' && id.startsWith('wecom:');
export function target(id) {
  const m = /^wecom:(group|single):([^\x00-\x1f\x7f]{1,128})$/u.exec(id);
  if (!m || m[2].trim() !== m[2]) throw Error('企微会话名称无效，请重新选择');
  return { chat_type: m[1], chat_name: m[2] };
}
function selected(s) {
  return [...new Set((s.groups || []).map(g => g.wxid).filter(isWecom))].sort();
}
export async function suggestions(root = path.join(os.homedir(), 'Documents', 'WXWork')) {
  const files = fs.readdirSync(root, {withFileTypes:true})
    .filter(d=>d.isDirectory() && /^\d+$/.test(d.name))
    .map(d=>path.join(root,d.name,'Index','data_index.db')).filter(f=>fs.existsSync(f));
  if(files.length !== 1) throw Error('未找到唯一的企微账号索引，请手动添加群聊或联系人。');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(files[0], {readOnly:true});
  const entries = new Map();
  try {
    for (const [type,table] of [['group','idx_conversation_content'],['single','idx_user_content']]) {
      for(const row of db.prepare('SELECT CAST(c0 AS BLOB) AS data FROM '+table+' LIMIT 10000').iterate()) {
        // FTS stores phonetic hints alongside names, separated by non-UTF8 bytes.
        const parts = Buffer.from(row.data || []).toString('utf8').split('\ufffd');
        const name = (type==='group' ? parts.findLast(x=>/\p{Script=Han}/u.test(x)) : parts[3])?.trim();
        if (!name || name.length>128 || /[\x00-\x1f\x7f]/.test(name) || /^\d+$/.test(name)) continue;
        const wxid = 'wecom:'+type+':'+name;
        entries.set(wxid,{wxid,display:name,isGroup:type==='group'});
      }
    }
    return [...entries.values()];
  } finally { db.close(); }
}

function save(file,obj) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const tmp = file+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(obj,null,2),{flag:'wx', mode:0o600});
  fs.renameSync(tmp,file);
}
function load(file, fallback) {
  if(!fs.existsSync(file)) return fallback;
  const stat=fs.lstatSync(file);
  if(!stat.isFile() || stat.size>16*1024*1024) throw Error('企微同步文件不是普通文件或超过 16 MB');
  try {return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}
  catch {throw Error('企微同步文件尚未写完或格式错误，请重新同步');}
}
function parseLine(line) {
  if(typeof line!=='string') return null;
  const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (.{1,160}?)[：:]\s*([\s\S]+)$/u.exec(line);
  if(!m) return null;
  const ts=Date.parse(m[1]+'T'+m[2]+'+08:00')/1000;
  if(!Number.isFinite(ts)||ts>Date.now()/1000+300||!m[4].trim()) return null;
  return {_ts:ts,sender:m[3],content:m[4].trim()};
}
export function wecomFiles(dir) {
  const history=new Map();
  const folder=path.join(dir,'wecom');
  const selection=path.join(folder,'targets.json');
  const inbox=path.join(folder,'messages.json');
  const manual=path.join(folder,'pasted.json');
  function syncSettings(s) {
    const ids=selected(s);
    for (const id of history.keys()) if (!ids.includes(id)) history.delete(id);
    if(!ids.length && !fs.existsSync(selection)) return;
    const chats=ids.map(target);
    const hours=Number(s.lookbackHours)||24;
    const prev=load(selection,null);
    if(prev && JSON.stringify(chats)===JSON.stringify(prev.chats) && prev.hours===hours) return;
    // Rotate on every scope change. An older task cannot re-enable a removed chat.
    save(selection,{revision:randomUUID(),hours,chats});
    const pasted=load(manual,[]);
    if(Array.isArray(pasted) && pasted.some(m=>!ids.includes(m.wxid))) save(manual,pasted.filter(m=>ids.includes(m.wxid)));
  }
  function paste(s,wxid,text) {
    if(!selected(s).includes(wxid)) throw Error('请先勾选并保存该企微会话');
    if(typeof text!=='string'||!text.trim()||text.length>30000) throw Error('请粘贴 1 至 30000 字的消息');
    const items=load(manual,[]);
    if(!Array.isArray(items)) throw Error('企微补录文件格式有误');
    const content=text.trim();
    const now=Math.floor(Date.now()/1000);
    if(items.some(m=>m.wxid===wxid && m.content===content && now-m._ts<300)) return false;
    items.push({wxid,_ts:now,content,sender:'手动补录'});
    const keep=items.filter(m=>m._ts>now-30*86400 && selected(s).includes(m.wxid)).slice(-500);
    if(Buffer.byteLength(JSON.stringify(keep,null,2))>15000000) throw Error('补录内容过多，请减少字数');
    save(manual,keep);
    return true;
  }
  function snapshot(s) {
    const ids=selected(s);
    const byId=new Map(ids.map(id=>[id,{messages:[],error:'还没有同步该企微会话，请在设置中同步或补录'}]));
    let warning='', syncedAt=0;
    if(ids.length) {
      try {
        const config=load(selection,null);
        const payload=load(inbox,null);
        if(payload) {
          if(!config?.revision || payload.revision!==config.revision) throw Error('收录范围已改变，请重新同步企微');
          if(!Array.isArray(payload.chats)) throw Error('企微同步文件缺少会话列表');
          const seen=new Set();
          for(const c of payload.chats) {
            if(typeof c?.chat_name!=='string'||!['single','group'].includes(c.chat_type)) continue;
            const id='wecom:'+c.chat_type+':'+c.chat_name;
            if(!byId.has(id)) continue;
            const item=byId.get(id);
            if(seen.has(id)) {item.messages=[];item.error='企微会话重名，已跳过，请核实后补录';continue;}
            seen.add(id);
            if(!Array.isArray(c.messages)) continue;
            const msgs=[...new Set(c.messages)].map(parseLine).filter(Boolean);
            if(c.messages.length && !msgs.length) {item.error='企微消息格式有误，请重新同步';continue;}
            item.messages=msgs;
            item.error='';
          }
          syncedAt=fs.statSync(inbox).mtimeMs;
          if(syncedAt<Date.now()-Number(config.hours)*3600000) warning='企微同步文件已超出回溯范围，请重新同步';
        }
      } catch(e) {warning=e.message;}
      if(warning) for(const item of byId.values()) item.error=warning;
      for(const m of load(manual,[])) {
        const item=byId.get(m.wxid);
        if(item && Number.isFinite(m._ts) && typeof m.content==='string') {
          item.messages.push(m); item.error='';
        }
      }
      for(const item of byId.values()) item.messages.sort((a,b)=>a._ts-b._ts);
    }
    return {syncedAt,warning,byId,read(id,limit=400) {
      const item=byId.get(id);
      if(!item || item.error) throw Error(item?.error || '未选择此企微会话');
      return {messages:item.messages.slice(-limit)};
    }};
  }
  async function liveSnapshot(s,scan) {
    const view=snapshot(s);
    const live=await collectWindows(selected(s),scan,new Date(),history);
    for(const [id,source] of live){
      const item=view.byId.get(id);
      const fallback=item.error?[]:item.messages;
      const all=[...source.messages,...fallback];
      const unique=new Map(all.map(m=>[m._ts+'|'+m.content.replace(/\s+/g,''),m]));
      item.messages=[...unique.values()].sort((a,b)=>a._ts-b._ts);
      item.windowError=source.error;
      item.service=!!source.service;
      item.minimized=!!source.minimized;
      item.error=item.messages.length?'':source.error;
    }
    return view;
  }
  return {syncSettings,snapshot,paste,liveSnapshot};
}
