const WecomPicker = (() => {
  const html = `
    <div class="s-block">
      <div class="wc-flex"><div class="s-title">收录范围 <span id="wcCount"></span></div>
        <button type="button" class="btn ghost" id="wcRefresh">重新检测</button>
        <button type="button" class="btn primary" id="wcResults">查看企微日程</button></div>
      <p id="wcStatus" role="status">正在检测企微独立窗口…</p>
      <p id="wcHint"></p>
      ${chatKindTabs('wcKind','群聊与应用')}
      <div class="wc-flex">
        <input type="search" class="s-input" id="wcSearch" placeholder="搜索群聊或应用" aria-label="搜索企微会话" maxlength="128">
        <label><input type="checkbox" id="wcFilter"> 只看已选</label>
      </div>
      <div class="grp-list" id="wcList"></div>
      <div class="wc-flex" id="wcNew" hidden>
        <span>按搜索框中的完整名称添加</span>
        <button type="button" class="btn ghost" data-addwc="group">＋ 应用或群聊</button>
        <button type="button" class="btn ghost" data-addwc="single">＋ 联系人</button>
      </div>
      <p>检测只统计消息。保存后点「查看企微日程」→「整理企微」，也可以等下次定时整理。格式明确的课程提醒和学校通知在本机生成卡片，其余消息沿用当前 AI 渠道和手机联动设置。</p>
    </div>
    <div class="s-block">
      <div class="s-title">跟随微信一起整理</div>
      <p>在电脑端企业微信双击已选会话，让它单独打开。窗口可以最小化。退出企微或关闭窗口后，请重新双击打开，定时整理会自动补读。</p>
      <p>跨天时，如果窗口只显示时分且晚于当前时间，最小化窗口或凌晨 6 点前会按昨天估算。可还原窗口核对日期。</p>
      <p>「立即整理」和定时整理都会自动识别独立窗口当前显示的文字。只收录回溯范围内有时间标记的消息，无法翻页或打开详情。窗口按完整标题匹配，重名时请勿启用。识别可能有误，重要日期请核对原文。</p>
      <details><summary>粘贴选中会话的消息</summary>
        <select id="wcSource" class="s-select" aria-label="补录来源"></select>
        <textarea id="wcText" rows="4" class="s-input" maxlength="30000" placeholder="粘贴此会话中的通知，按补录时间计入下一次整理…" aria-label="企微消息"></textarea>
        <button type="button" class="btn ghost" id="wcPaste">加入待整理消息</button>
      </details>
    </div>`;
  function bind(d) {
    const items=new Map();
    const mine=()=>d.groups.filter(g=>g.wxid.startsWith('wecom:'));
    const keyList=()=>mine().map(g=>g.wxid).sort().join('\n');
    const mark=(id)=>({wxid:id,display:id.split(':').slice(2).join(':'),isGroup:id.startsWith('wecom:group:')});
    for(const g of mine()) items.set(g.wxid,mark(g.wxid));
    let state=null,loading=false,kind='group';
    const pinned = new Set(mine().map(g=>g.wxid));
    function draw() {
      const chosen=new Set(mine().map(g=>g.wxid));
      const q=$('wcSearch').value.trim().toLowerCase(),filter=$('wcFilter').checked;
      updateChatKinds('wcKind',kind,[...items.values()],mine());
      $('wcSearch').placeholder=kind==='group'?'搜索群聊或应用':'搜索联系人';
      for (const b of $('wcNew').querySelectorAll('[data-addwc]')) b.hidden=b.dataset.addwc!==kind;
      $('wcNew').hidden=!q;
      const shown=pinnedChats([...items.values()].filter(g=>g.display.toLowerCase().includes(q) &&
        g.isGroup===(kind==='group') && (!filter || chosen.has(g.wxid))),pinned);
      const counts=new Map((state?.status||[]).map(x=>[x.wxid,x]));
      $('wcCount').textContent='已选 '+chosen.size+' / '+items.size;
      $('wcList').innerHTML=shown.map(g=>{
        const s=counts.get(g.wxid);
        return `<label class="grp-row">
          <input type="checkbox" data-wcid="${esc(g.wxid)}" ${chosen.has(g.wxid)?'checked':''}>
          <span class="grp-name">${esc(g.display)}</span>
          <span class="grp-time" title="${esc(s?.error||'')}">${s?(s.error?'未读取':(s.minimized?'已最小化':'已连接')+' · '+s.count+' 条'):''}</span>
          <span class="tag">${s?.service?'应用通知':g.isGroup?'应用 / 群聊':'联系人'}</span></label>`;
      }).join('')||'<div class="grp-empty">没有匹配的会话，可输入完整名称添加</div>';
      const dirty=keyList()!==(state?.status||[]).map(g=>g.wxid).sort().join('\n');
      const disabled=!state||!chosen.size||dirty;
      $('wcPaste').disabled=$('wcSource').disabled=disabled;
      const old=$('wcSource').value;
      $('wcSource').innerHTML=mine().map(g=>`<option value="${esc(g.wxid)}">${esc(g.name)}</option>`).join('');
      if(chosen.has(old)) $('wcSource').value=old;
      if(old && old!==$('wcSource').value) $('wcText').value='';
      const info=state?.status||[], pending=info.filter(x=>x.error).length;
      const stamp=state?.checkedAt?new Date(state.checkedAt).toLocaleTimeString():'';
      const notes=info.filter(x=>x.error).map(x=>mark(x.wxid).display+'：'+x.error);
      $('wcStatus').textContent=!state?'正在检测企微独立窗口…':dirty?'请保存设置以更新收录范围。':!chosen.size?'勾选需要整理的企微会话。':
        [stamp+' 检测', '已读取 '+(info.length-pending)+' / '+info.length+' 个窗口',
         '回溯范围内 '+info.reduce((a,x)=>a+x.count,0)+' 条', ...notes].join(' · ');
    }
    function choose(id,on) {
      const g=items.get(id);
      if(!g) return;
      if(on && !mine().some(x=>x.wxid===id)) d.groups.push({wxid:id,name:'[企微·'+(g.isGroup?'会话':'联系人')+'] '+g.display});
      if(!on) d.groups=d.groups.filter(x=>x.wxid!==id);
      draw();
    }
    async function refresh() {
      if(loading || d!==app.draft) return;
      loading=true;
      $('wcRefresh').disabled=true;
      $('wcRefresh').textContent='检测中…';
      try {
        const result=await api('/api/wecom/list',{method:'POST'});
        if(d!==app.draft) return;
        if(!result.ok) throw Error(result.error||'未能读取企微列表');
        state=result;
        items.clear();
        for(const g of mine()) items.set(g.wxid,mark(g.wxid));
        for(const g of result.chats) items.set(g.wxid,g);
        $('wcHint').textContent=result.hint||'本机索引仅提供候选名称，可能不完整。请核对类型和全名，缺少时可在搜索框输入后添加。';
        draw();
      } catch(e) {if(app.draft===d) $('wcHint').textContent=e.message;}
      finally {loading=false;if(d===app.draft) { $('wcRefresh').disabled=false; $('wcRefresh').textContent='重新检测'; }}
    }
    $('wcList').onchange=e=>choose(e.target.dataset.wcid,e.target.checked);
    function redraw() {
      pinned.clear();
      for (const g of mine()) pinned.add(g.wxid);
      draw();
      $('wcList').scrollTop=0;
    }
    $('wcKind').onclick=e=>{
      const b=e.target.closest('[data-kind]');
      if(!b) return;
      kind=b.dataset.kind;
      $('wcSearch').value='';
      $('wcFilter').checked=false;
      redraw();
    };
    $('wcSearch').oninput=$('wcFilter').onchange=redraw;
    $('wcRefresh').onclick=refresh;
    $('wcResults').onclick=()=>{ if(d.isDirty()) return toast('请先保存或取消设置修改'); showWecomNotices(); };
    $('wcNew').onclick=e=>{
      const type=e.target.dataset.addwc, name=$('wcSearch').value.trim();
      if(!type||!name) return;
      const id='wecom:'+type+':'+name;
      items.set(id,mark(id));
      $('wcFilter').checked=false;
      $('wcSearch').value='';
      choose(id,true);
      redraw();
    };
    $('wcSource').onchange=()=>{$('wcText').value='';};
    $('wcPaste').onclick=async()=>{
      const wxid=$('wcSource').value,text=$('wcText').value;
      if(!text.trim()) return toast('请先粘贴消息');
      try {
        const r=await api('/api/wecom/paste',{method:'POST',body:JSON.stringify({wxid,text})});
        if(!r.ok) throw Error(r.error);
        if(d!==app.draft) return;
        if($('wcText').value===text) $('wcText').value='';
        toast(r.added?'已加入，下次整理时生效':'刚刚已补录过这条消息');
        await refresh();
      } catch(e) {toast(e.message);}
    };
    d.refreshWecom=()=>{
      $('wcSearch').value='';
      $('wcFilter').checked=false;
      redraw();
      return refresh();
    };
  }
  return {html,bind};
})();
