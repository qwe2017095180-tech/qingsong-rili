// Handle structured campus app cards without sending those notices to the model.
// Leave ordinary chats, incomplete assignments and unfamiliar templates alone.
const pad=n=>String(n).padStart(2,'0');
const local=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+pad(d.getHours())+':'+pad(d.getMinutes());

export function serviceNotice(group,m,now=new Date()) {
  if(!group?.startsWith('[企微·应用] ') || m.sender!=='企微窗口' || !(m._ts>0))return null;
  const sourceTime=local(new Date(m._ts*1000));
  const lines=m.content.split('\n').map(s=>s.trim()).filter(Boolean);
  const text=lines.join('\n');
  const date=text.match(/截止日期(?:是|为|[:：])?(\d{4})年(\d{1,2})月(\d{1,2})日/);
  const time=text.match(/到期[:：](\d{1,2})[:：](\d{2})\s*(AM|PM)?/i);
  const tasks=[...text.matchAll(/^[*＊•·]\s*(.+?)在课程\s*\n([^\n]+)/gm)];
  if(date && time && tasks.length===1 && /作业/.test(text)) {
    let hour=+time[1];
    const min=+time[2],meridian=time[3]?.toUpperCase();
    if(meridian && (hour<1 || hour>12))return null;
    if(meridian)hour=hour%12+(meridian==='PM'?12:0);
    const due=new Date(+date[1],+date[2]-1,+date[3],hour,min);
    if(hour>23||min>59||due.getDate()!==+date[3]||due.getMonth()!==+date[2]-1||due<=now)return null;
    const task=tasks[0][1],course=tasks[0][2].replace(/[（(][^（(]*\d{2}.*学期[）)]$/,'');
    const deadline=local(due);
    const hint=hour===0&&min===0?'（当天零点）':'';
    return {group,sourceTime,category:'作业',title:course+' · '+task,
      summary:'请在'+(+date[2])+'月'+(+date[3])+'日 '+deadline.slice(-5)+hint+'前提交'+task+'。',
      detail:'课程：'+course+'\n作业：'+task+'\n截止时间：'+deadline+hint+'。请在课程平台核对提交要求。',
      deadline,action:'在课程平台提交'+task};
  }
  const label=lines.findIndex(s=>/^(学校|部处|学院|校园)通知$/.test(s));
  if(label>0 && label===lines.length-1){
    const subject=lines.slice(0,label).join('');
    if(!/^关于.{3,80}的通知$/.test(subject))return null;
    const title=subject.slice(2,-3).replace(/^.{2,15}大学(?=\d{4}年)/,'');
    return {group,sourceTime,category:'通知',title,deadline:null,
      summary:'请在'+group.slice('[企微·应用] '.length)+'查看通知详情，预览中未注明具体时间。',
      detail:subject+'\n窗口仅显示通知标题，请在企业微信打开原通知核对具体安排。',
      action:'查看原通知，确认时间和适用范围'};
  }
  return null;
}

export function separateCards(chats,now=new Date()){
  const cards=[];
  const remaining=chats.map(chat=>({...chat,messages:chat.messages.filter(m=>{
    const item=serviceNotice(chat.name,m,now);
    if(!item)return true;
    cards.push(item);
    return false;
  })})).filter(chat=>chat.messages.length);
  return {cards,remaining};
}
