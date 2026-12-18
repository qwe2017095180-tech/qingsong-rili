import test from 'node:test';
import assert from 'node:assert/strict';
import {serviceNotice,separateCards} from '../lib/wecom-cards.mjs';

const name='[企微·应用] 课程助手';
const now=new Date(2026,11,18,1,0);
const message={_ts:now.getTime()/1000,sender:'企微窗口',content:'您还有7天要交作业\n以下作业的截止日期是2026年12月22日星期二\n*实验7在课程\n课程A（校区26-27第一学期）\n到期：12：00AM'};
test('Local cards use midnight for 12 AM, noon for PM, no deadline guessed for school announcements',()=>{
 const item=serviceNotice(name,message,now);
 assert.equal(item.deadline,'2026-12-22 00:00');
 assert.equal(item.title,'课程A · 实验7');
 assert.equal(item.sourceTime,'2026-12-18 01:00');
 assert.equal(serviceNotice(name,{...message,content:message.content.replace('AM','PM')},now).deadline,'2026-12-22 12:00');
 const announcement=serviceNotice(name,{...message,content:'关于补测安排的通知\n学校通知'},now);
 assert.equal(announcement.title,'补测安排');assert.equal(announcement.deadline,null);
});
test('Local cards skip unsupported formats and preserve other messages for standard processing',()=>{
 const ordinary={...message,content:'明天上午来开会'};
 const batch=separateCards([{name,messages:[message,ordinary]},{name:'普通微信群',messages:[message]}],now);
 assert.equal(batch.cards.length,1);assert.equal(batch.remaining.length,2);
 assert.deepEqual(batch.remaining[0].messages,[ordinary]);
 assert.equal(serviceNotice(name,{...message,content:message.content.replace('22日','32日')},now),null);
 assert.equal(serviceNotice(name,message,new Date(2026,11,23)),null);
});
