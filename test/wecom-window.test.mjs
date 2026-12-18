import test from 'node:test';
import assert from 'node:assert/strict';
import {stamp,parseWindow,collectWindows} from '../lib/wecom-window.mjs';
import {wecomFiles} from '../lib/wecom.mjs';
import {messagesToText} from '../lib/wechat.mjs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const now=new Date(2026,11,18,0,45);
const ts=(d,h,m)=>new Date(2026,11,d,h,m).getTime()/1000;
const row=(y,t,x=130,w=100)=>({y,t,x,w});
const frame={min:true,menu:true,width:640,height:449,lines:[
 row(5,'前一张被截断的消息'),row(136,'星 期 二 2 ： 02',290,57),
 row(190,'您 还 有 7 天 要 交 作 业'),row(262,'截 止 日 期 是 2026 年 1 2 月 22 日'),
 row(402,'详 情'),row(461,'菜单')
]};
test('WeCom OCR handles relative timestamps, new year and incomplete markers',()=>{
 assert.equal(stamp('昨 天 1 9 ： 07',now),ts(17,19,7));
 assert.equal(stamp('星期二 2:02',now),ts(15,2,2));
 assert.equal(stamp('周三 下午 1：22',now),ts(16,13,22));
 assert.equal(stamp('12月17日 19:07',now),ts(17,19,7));
 assert.equal(stamp('12月17日 19:07',new Date(2027,0,2)),ts(17,19,7));
 assert.equal(stamp('12月32日 10:00',now),null);
 assert.equal(stamp('32:00',now),null);
 assert.equal(stamp('无时间',now),null);
 assert.equal(stamp('11:43',now),ts(17,11,43));
 assert.equal(stamp('今天 11:43',now),null);
 assert.equal(stamp('00:40',now),ts(18,0,40));
});
test('A minimized clock remains on its original day across morning and noon runs',async()=>{
 const history=new Map(), id='wecom:group:学校';
 const check=async (day,hour,body='学校通知')=>{
   const scan=async()=>[{...frame,lines:[row(10,'11:43',290,60),row(88,body)]}];
   return (await collectWindows([id],scan,new Date(2026,11,day,hour),history)).get(id).messages[0]._ts;
 };
 assert.equal(await check(18,8),ts(17,11,43));
 assert.equal(await check(18,12),ts(17,11,43));
 assert.equal(await check(19,12),ts(17,11,43));
 assert.equal(await check(19,12,'新的通知'),ts(19,11,43));
 assert.ok(!JSON.stringify([...history]).includes('通知'));
});
test('WeCom minimized window strips cut off material, menu and OCR spaces',()=>{
 const result=parseWindow(frame,now);
 assert.equal(result.minimized,true);
 assert.deepEqual(result.messages,[{_ts:ts(15,2,2),content:'您还有7天要交作业\n截止日期是2026年12月22日',sender:'企微窗口'}]);
 assert.equal(messagesToText([{name:'课程助手',messages:result.messages}]).kept,1);
 const bad=parseWindow({...frame,lines:[row(30,'请输入回复')]},now);
 assert.equal(bad.messages.length,0);
 assert.ok(bad.error);
});
test('Read only selected titles, fail closed on ambiguity or unavailable window',async()=>{
 const ids=['wecom:group:甲','wecom:single:甲','wecom:group:乙','wecom:single:丙'];
 const results=await collectWindows(ids,async names=>{
   assert.deepEqual(names,['乙','丙']);return [frame,{error:'closed'}];
 },now);
 assert.match(results.get(ids[0]).error,/同名/);
 assert.match(results.get(ids[1]).error,/同名/);
 assert.equal(results.get(ids[2]).messages.length,1);
 assert.match(results.get(ids[3]).error,/双击/);
});
test('Live snapshot without sync files or external assistant supports WeChat coexistence and deselection',async()=>{
 const w=wecomFiles(path.join(tmpdir(),randomUUID()));
 const id='wecom:group:课程助手';
 const s={groups:[{wxid:'wechat-demo'},{wxid:id}]};
 let calls=0;
 const get=async names=>{calls++;assert.deepEqual(names,['课程助手']); return [{...frame,lines:[row(8,'昨天 09:30',290,60),row(80,'测试作业需于下周提交')]}];};
 const a=await w.liveSnapshot(s,get);
 assert.equal(a.read(id).messages[0].content,'测试作业需于下周提交');
 s.groups.pop();
 const b=await w.liveSnapshot(s,get);
 assert.throws(()=>b.read(id));
 assert.equal(calls,1);
});
