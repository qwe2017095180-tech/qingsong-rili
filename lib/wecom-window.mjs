import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const reader=fileURLToPath(new URL('./WecomReader.exe',import.meta.url));
// The desktop integration is installed per user. Only run that copy when it
// matches the build shipped with this version of the application byte for byte.
function installedReader(){
  const local=process.env.LOCALAPPDATA;
  if(local && path.isAbsolute(local)){
    const exe=path.join(local,'QingsongRili','WecomReader.exe');
    try{
      const stat=fs.lstatSync(exe);
      if(stat.isFile() && stat.size===fs.statSync(reader).size && fs.readFileSync(exe).equals(fs.readFileSync(reader)))return exe;
    }catch{}
  }
  return reader;
}
const failures={
  closed:'请在企微双击此会话，打开独立窗口',
  desktop:'未找到企微独立窗口，请在同一桌面登录并双击此会话',
  session:'无法确认企微和轻松日程在同一登录会话',
  access:'无法查询企微进程，请确认两个程序以相同用户权限运行',
  identity:'未能验证企微窗口归属，请以相同用户权限启动企微和轻松日程',
  duplicate:'存在同名会话，已跳过。请只保留目标窗口',
  render:'企微未返回窗口画面，请还原独立窗口',
  window:'企微窗口尺寸或标题已变化，请放大独立窗口',
  layout:'未识别出消息区，请检查窗口布局',
  size:'请放大企微独立窗口',
  capture:'窗口读取失败，请还原窗口后重试',
  unavailable:'未能启动本机识别，请检查 Windows 中文 OCR 组件',
  changed:'会话已切换，已跳过',
};
export function readWindows(names) {
  if (!names.length) return Promise.resolve([]);
  return new Promise((resolve,reject)=>{
    const child=execFile(installedReader(),[],{windowsHide:true,encoding:'utf8',timeout:20000,maxBuffer:4*1024*1024},
      (err,out)=>{
        if(err) return reject(new Error('unavailable'));
        try{
          const rows=JSON.parse(out);
          if(!Array.isArray(rows)||rows.length!==names.length) throw Error();
          resolve(rows);
        }catch{reject(new Error('unavailable'));}
      });
    child.stdin.on('error',()=>{});
    // Keep titles independent of the code page of a scheduled Windows process.
    child.stdin.end(JSON.stringify(names).replace(/[^\x20-\x7e]/g,
      c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')),'ascii');
  });
}

// Interpret the Chinese client in the user's local time zone, never substitute
// the time of an OCR scan for a message timestamp.
export function stamp(text,now=new Date(),minimized=false) {
  const s=text.normalize('NFKC').replace(/\s/g,'');
  const m=/^(?:(今天|昨天|前天|(?:星期|周)[一二三四五六日天])|(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})日?(?:(?:星期|周)[一二三四五六日天])?)?(上午|中午|下午|晚上|凌晨)?(\d{1,2}):(\d{2})$/.exec(s);
  if(!m)return null;
  let hour=Number(m[6]),minute=Number(m[7]);
  if(hour>23||minute>59)return null;
  if(/下午|晚上/.test(m[5]) && hour<12) hour+=12;
  if(m[5]==='中午' && hour<6) hour+=12;
  if(/凌晨|上午/.test(m[5]) && hour===12) hour=0;
  const date=new Date(now);
  date.setHours(hour,minute,0,0);
  if(m[3]){
    date.setFullYear(Number(m[2]||now.getFullYear()),Number(m[3])-1,Number(m[4]));
    if(!m[2] && date>now) date.setFullYear(date.getFullYear()-1);
    if(date.getMonth()+1!==Number(m[3]) || date.getDate()!==Number(m[4]))return null;
  }else if(m[1]==='昨天'||m[1]==='前天') date.setDate(date.getDate()-(m[1]==='昨天'?1:2));
  else if(m[1] && m[1]!=='今天'){
    const day='日一二三四五六'.indexOf(m[1].replace('天','日').at(-1));
    const gap=(now.getDay()-day+7)%7;
    date.setDate(date.getDate()-(gap||7));
  }
  // A window left open at midnight can keep yesterday's clock-only label.
  // A minimized window can still show that label at the next morning run.
  if (!m[1] && !m[3] && (minimized || now.getHours()<6) && date.getTime()>now.getTime()+60000)
    date.setDate(date.getDate()-1);
  return date.getTime()>now.getTime()+60000 ? null : Math.floor(date.getTime()/1000);
}

export function parseWindow(frame,now=new Date()) {
  if(frame?.error||!Array.isArray(frame?.lines)){
    const code=/^[A-Za-z]+Exception-[0-9A-F]{8}$/.test(frame?.diagnostic)?' ('+frame.diagnostic+')':'';
    return {messages:[],error:(failures[frame?.error]||failures.capture)+code};
  }
  const lines=frame.lines.slice().sort((a,b)=>a.y-b.y||a.x-b.x);
  let ts=null, parts=[];
  const messages=[];
  function finish(){
    if(ts && parts.length){
      const content=parts.join('\n');
      if(content.length>=2)messages.push({_ts:ts,content,sender:'企微窗口'});
    }
    parts=[];
  }
  for(const {t,x,y,w} of lines){
    if(y<0||y>=frame.height-5||!t)continue;
    const str=t.trim().replace(/(?<![a-zA-Z])\s+|\s+(?![a-zA-Z])/g,'');
    const isCentered=Math.abs(x+w/2-frame.width/2)<Math.max(20,frame.width*.055);
    if(isCentered && /\d[：:]\d{2}$/.test(str)){
      finish();
      ts=stamp(str,now,!!frame.min);
      continue;
    }
    if(!ts || !str || /^(?:详情|点击查看详情|查看详情|以下为新消息|查看更多消息|加载更多|已读|未读|更多)$/.test(str))continue;
    if(frame.menu && /^(?:嗨|你好|您好)[,，、!！]?[\p{Script=Han}]{2,5}[,，!！]$/u.test(str))continue;
    parts.push(str);
  }
  finish();
  if(!messages.length)return {messages:[],error:lines.length?'当前画面没有带时间的完整消息，请放大窗口或滚到最新位置':'窗口无可识别文字，请还原后重试'};
  return {messages,error:'',minimized:frame.min,service:frame.menu};
}

export async function collectWindows(ids,scan=readWindows,now=new Date(),history) {
  const keys=[...new Set(ids)];
  const labels=keys.map(id=>id.split(':').slice(2).join(':'));
  const unique=labels.filter(name=>labels.indexOf(name)===labels.lastIndexOf(name));
  const frames=new Map();
  if(unique.length){
    try{
      const results=await scan(unique);
      unique.forEach((name,i)=>frames.set(name,results[i]));
    }catch{
      unique.forEach(name=>frames.set(name,{error:'unavailable'}));
    }
  }
  return new Map(keys.map((id,i)=>{
    const frame=frames.get(labels[i])||{error:'duplicate'};
    let reference=now;
    if(history && frame.lines?.length && !frame.error){
      // Do not turn a frozen "yesterday" or clock label into a fresh message
      // on each new day. Keep only a signature and the first observation time.
      const signature=createHash('sha256').update(JSON.stringify(frame.lines.map(line=>line.t))).digest('hex');
      const previous=history.get(id);
      if(previous?.signature===signature && previous.at<=now) reference=previous.at;
      else history.set(id,{signature,at:new Date(now)});
    }
    return [id,parseWindow(frame,reference)];
  }));
}
