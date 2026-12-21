// Local interactive design preview. All catalogue changes last for this page session.
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[ch]))
const library = []
const spaces = ['售后运营','测试']
let space = 0, libraryPage = 1, bulk = false, chosen = new Set(), pendingPackage
const pageSize = 15
const byId = id => document.getElementById(id)
const cancel = () => btn('取消','panel.close()')
const action = (label, handler, disabled=false) => '<button '+(disabled?'disabled ':'')+'onclick="'+handler+'">'+label+'</button>'
const keyOf = (id,version) => JSON.stringify([id,version])
function sampleGraph(id,name,child){
  const chain = [['start','开始',{url:''}], ...(child ? [['call-subflow','调用 登录 PMS',{workflowId:'demo-2',workflowVersion:1,inputMappings:[]}]] : []), ['end','结束',{}]]
  const nodes = chain.map(([type,name,config],i)=>({id:type,type,name,config:{type,...config},inputBindings:{},position:{x:100+i*220,y:120},execution:{maxAttempts:1,timeoutMs:30000,onError:'fail-run'}}))
  const edges = nodes.slice(1).map((node,i)=>({id:'edge-'+i,sourceNodeId:nodes[i].id,sourcePort:'default',targetNodeId:node.id}))
  return {workflowId:id,name,version:1,entryNodeId:'start',nodes,edges,context:{inputs:[],variables:[]},llm:null}
}
function makeItem(graph,kind,number,dirty=false){
  const draft=structuredClone(graph)
  const snapshots=new Map()
  if(number){draft.version=number;snapshots.set(number,structuredClone(draft))}
  return {draft,kind,number,dirty,scope:space,archived:false,snapshots,updated:new Date().toLocaleDateString('zh-CN')}
}
flows.forEach((name,i)=>library.push(makeItem(sampleGraph('demo-'+i,name,i<2),i<2?'main':'reusable',Number(ver[i].slice(1)),i===1)))
function calls(graph){
  return graph.nodes.flatMap(({config})=>config.type==='call-subflow'?[config]:config.type==='parallel-tasks'?config.tasks.flatMap(t=>t.graph?calls(t.graph):[t]):[])
}
function parents(i){return library.filter(w=>w&&calls(w.draft).some(c=>c.workflowId===library[i].draft.workflowId))}
function resetLibrary(){libraryPage=1;bulk=false;chosen.clear()}
function addItem(item){
  const i=library.length
  library.push(item); flows[i]=item.draft.name; ver[i]=item.number?'v'+item.number:''
  return i
}
function libraryView(){
  tab=tab||'进行中'
  const createActions='<div class="heading-actions">'+action('导入流程包',"byId('pkgFile').click()")+btn('＋ 新建流程','draftForm(-1)','primary')+'</div>'
  const selectionActions='<div class="library-operations"><span id="exportSlot"></span>'
    +(tab==='进行中'?action('批量归档','bulk=!bulk;chosen.clear();libraryList()'):'')+'</div>'
  view.innerHTML=header('流程管理','<span id="libraryOverview"></span>',createActions)
    +'<div class="library-scopes">'+tabs(['进行中','已归档'],1)+selectionActions+'</div>'
    +'<div class="library-tools"><input type="search" aria-label="搜索流程名称" placeholder="搜索流程名称…" oninput="q=this.value;libraryPage=1;libraryList()">'
    +'<select aria-label="所属空间" onchange="space=Number(this.value);resetLibrary();libraryList()">'+spaces.map((s,i)=>'<option value="'+i+'" '+(i===space?'selected':'')+'>'+s+'</option>').join('')+'</select>'
    +'<select aria-label="发布状态" onchange="status=this.value;libraryPage=1;libraryList()"><option value="">全部状态</option><option>已发布</option><option>草稿</option></select>'
    +'<input type="file" id="pkgFile" accept=".json,application/json" hidden onchange="readPackage(this.files[0]);this.value=\'\'">'
    +btn('刷新','libraryList()','refresh-library')+'</div><div id="rows"></div>'
  libraryList()
}
function visibleItems(){
  return library.map((w,i)=>i).filter(i=>{
    const w=library[i]
    return w&&w.scope===space&&w.archived===(tab==='已归档')&&flows[i].includes(q)&&(!status||status===(w.dirty?'草稿':'已发布'))
  })
}
function libraryList(){
  const active=library.filter(w=>w&&w.scope===space&&!w.archived)
  byId('libraryOverview').textContent=active.length+' 个进行中的流程　·　'+active.filter(w=>w.dirty).length+' 个草稿待发布'
  const all=visibleItems(),pages=Math.max(1,Math.ceil(all.length/pageSize))
  libraryPage=Math.min(libraryPage,pages)
  const visible=all.slice((libraryPage-1)*pageSize,libraryPage*pageSize)
  byId('exportSlot').innerHTML=action('导出已选'+(!bulk&&chosen.size?'（'+chosen.size+'）':''),'previewExport()',bulk||!chosen.size)
  const bar=bulk?'<div class="lib-bulk"><b>批量归档</b><span>已选 '+chosen.size+' 个</span>'+action('全选本页','selectVisible()',!visible.length)+action('清空选择','chosen.clear();libraryList()',!chosen.size)+action('归档已选','archivePrompt([...chosen])',!chosen.size)+btn('退出','bulk=false;chosen.clear();libraryList()')+'</div>':''
  const cards=visible.length
    ? '<div class="tiles">'+visible.map(libraryCard).join('')+'</div>'
    : '<div class="card empty">'+(q?'没有匹配的流程':tab==='已归档'?'暂无已归档流程':'暂无符合条件的流程')+'</div>'
  rows.innerHTML=bar+cards
    +'<div class="lib-page"><span>'+all.length+' 个流程</span>'+(pages>1?action('上一页','libraryPage--;libraryList()',libraryPage===1)+libraryPage+' / '+pages+action('下一页','libraryPage++;libraryList()',libraryPage===pages):'')+'</div>'
}
function selectVisible(){visibleItems().slice((libraryPage-1)*pageSize,libraryPage*pageSize).forEach(i=>chosen.add(i));libraryList()}
function toggleChoice(i,on){if(on)chosen.add(i);else chosen.delete(i);libraryList()}
function libraryCard(i){
  const w=library[i], name=escapeHtml(flows[i])
  const menu=action('版本历史','historyView('+i+')')+action('查看依赖','dependencies('+i+')')
    +(w.archived?'':action('复制流程','copyDraft('+i+')')+action('移动到空间','movePrompt('+i+')')+action(w.dirty?(w.number?'发布更新':'发布流程'):'已发布 '+ver[i],'publishPrompt('+i+')',!w.dirty)+action('归档','archivePrompt(['+i+'])'))
    +'<button class="danger" onclick="deletePrompt('+i+')">永久删除（含记录）</button>'
  const edit=w.archived?btn('版本历史','historyView('+i+')'):btn('编辑流程 →','draftForm('+i+')')
  const menuButton='<details name="workflow-actions" class="lib-menu"><summary aria-label="'+name+'的更多操作">···</summary><div>'+menu+'</div></details>'
  const select='<label class="lib-check"><input type="checkbox" '+(chosen.has(i)?'checked ':'')+(!bulk&&!w.number?'disabled ':'')+'onchange="toggleChoice('+i+',this.checked)">'+(bulk?'归档':'导出')+'</label>'
  const state=pill(w.archived?'已归档':w.dirty?'草稿':'已发布')
  const glyph=w.dirty?'修改草稿':'流程文件'
  const symbol=w.dirty?'<path d="m7 16 .7-3.8L16 4l3 3-8.3 8.3L7 16Z M14 6l3 3 M5 20h14"/>':icons[1]
  return '<article class="tile library-card"><div class="lib-info"><div class="lib-title">'
    +'<span class="file-glyph '+(w.dirty?'draft':'')+'" title="'+glyph+'" aria-hidden="true"><svg viewBox="0 0 24 24">'+symbol+'</svg></span>'
    +'<div class="flow-identity"><h3>'+name+'</h3><div class="flow-release">'+state+'<span>'+(w.number?'运行版本 '+ver[i]:'尚未发布')+'</span></div></div>'+menuButton+'</div>' 
    +'<div class="flow-relations"><span>调用 <b>'+calls(w.draft).length+'</b></span><span>被引用 <b>'+parents(i).length+'</b></span></div>'
    +'<details class="lib-audit"><summary>更新于 '+w.updated+'</summary><small>编辑：陈琳 · 发布：'+(w.number?'陈琳':'—')+'</small></details></div>'
    +'<footer>'+select+edit+'</footer></article>'

}
function closeList(){panel.close();chosen.clear();bulk=false;libraryList()}
function draftForm(i){
  const w=library[i]
  modal(w?'编辑流程草稿':'新建流程','<form class="form" id="draftForm"><label>流程名称<input id="draftName" required maxlength="120" value="'+escapeHtml(w?.draft.name)+'"></label><label>类型<select id="draftKind"><option value="main">主流程</option><option value="reusable" '+(w?.kind==='reusable'?'selected':'')+'>可复用流程</option></select></label></form>'+graphView(w?.draft||sampleGraph('','',false)),cancel()+btn('保存草稿','saveDraft('+i+')','primary'))
}
function graphView(g){return '<div class="flow">'+g.nodes.map(n=>'<span>'+escapeHtml(n.name)+'</span>').join(' → ')+'</div>'}
function saveDraft(i){
  const name=byId('draftName').value.trim(),kind=byId('draftKind').value
  if(!name){byId('draftName').focus();return}
  if(i<0)addItem(makeItem(sampleGraph(crypto.randomUUID(),name,false),kind,0,true))
  else{const w=library[i];w.draft.name=flows[i]=name;w.dirty=true;w.kind=kind;w.updated=new Date().toLocaleDateString('zh-CN')}
  panel.close();go(1)
}
function copyDraft(i){
  const w=library[i],g=structuredClone(w.draft)
  g.workflowId=crypto.randomUUID();g.name+='（副本）'
  addItem(makeItem(g,w.kind,0,true));closeList()
}
function publish(i){
  const w=library[i]
  w.number++;w.draft.version=w.number;w.snapshots.set(w.number,structuredClone(w.draft));w.dirty=false;ver[i]='v'+w.number
}
function publishPrompt(i){modal('发布流程','将「'+escapeHtml(flows[i])+'」的当前草稿发布为 v'+(library[i].number+1)+'。',cancel()+btn('确认发布','publish('+i+');closeList()','primary'))}
function historyView(i,v){
  const w=library[i],versions=[...w.snapshots.keys()].reverse()
  modal('版本历史 · '+flows[i],v?'<h3>v'+v+' · 只读</h3>'+graphView(w.snapshots.get(v)):table(['版本','发布人','操作'],versions.map(n=>['v'+n,'陈琳',btn('查看版本','historyView('+i+','+n+')')])),v?btn('返回版本列表','historyView('+i+')'):btn('关闭','panel.close()'))
}
function dependencies(i){
  const w=library[i],refs=calls(w.draft),ps=parents(i)
  modal('流程依赖 · '+flows[i],'<div class="stack"><h3>调用的流程</h3><p>'+ (refs.map(c=>escapeHtml(library.find(x=>x?.draft.workflowId===c.workflowId)?.draft.name||c.workflowId)+' · v'+Number(c.workflowVersion)).join('、')||'没有调用其他流程')+'</p><h3>被以下流程引用</h3><p>'+(ps.map(p=>escapeHtml(p.draft.name)).join('、')||'尚未被其他流程引用')+'</p></div>'
    +(ps.length&&w.number?'<label>目标版本 <select id="targetVersion">'+[...w.snapshots.keys()].reverse().map(n=>'<option value="'+n+'">v'+n+'</option>').join('')+'</select></label>':''),ps.length&&w.number?btn('预览父流程引用更新','parentPreview('+i+',Number(byId(\'targetVersion\').value))'):btn('关闭','panel.close()'))
}
function parentPreview(i,v){
  const id=library[i].draft.workflowId
  const pending=parents(i).filter(w=>!w.archived&&calls(w.draft).some(c=>c.workflowId===id&&c.workflowVersion!==v))
  modal('批量更新父流程引用版本',pending.length?'<div class="form">'+pending.map(w=>'<label><span><input type="checkbox" name="parent" checked value="'+library.indexOf(w)+'"> '+escapeHtml(w.draft.name)+' · 更新并发布</span></label>').join('')+'</div>':'父流程均已引用目标版本。',cancel()+(pending.length?btn('更新并发布所选父流程','updateParents('+i+','+v+')','primary'):''))
}
function updateParents(i,v){
  for(const el of dc.querySelectorAll('[name="parent"]:checked')){
    const p=Number(el.value)
    for(const c of calls(library[p].draft))if(c.workflowId===library[i].draft.workflowId)c.workflowVersion=v
    publish(p)
  }
  closeList()
}
function movePrompt(i){modal('移动流程','<label>目标空间 <select id="dest">'+spaces.map((s,n)=>n!==space?'<option value="'+n+'">'+s+'</option>':'').join('')+'</select></label>',cancel()+btn('确认移动','library['+i+'].scope=Number(byId(\'dest\').value);closeList()','primary'))}
function archivePrompt(ids){modal('归档流程','<p>将归档以下 '+ids.length+' 个流程，保留执行记录和日志。</p><ul>'+ids.map(i=>'<li>'+escapeHtml(flows[i])+'</li>').join('')+'</ul>',cancel()+btn('确认归档','archiveItems(['+ids.join(',')+'])','primary'))}
function archiveItems(ids){ids.forEach(i=>library[i].archived=true);closeList()}
function deletePrompt(i){
  const used=parents(i).length>0
  modal('永久删除流程',used?'该流程仍被其他流程引用，请先处理依赖。':'<div class="form"><p>草稿、发布版本、执行记录、日志与审批记录都将删除。</p><label>请输入流程名称「'+escapeHtml(flows[i])+'」确认<input id="deleteName" oninput="df.lastElementChild.disabled=this.value!==flows['+i+']"></label></div>',cancel()+(used?'':action('确认永久删除','removeItem('+i+')',true)))
}
function removeItem(i){if(byId('deleteName').value===flows[i]&&!parents(i).length){library[i]=null;closeList()}}
function selectedPackage(){
  const entries=new Map()
  function include(id,v){
    const key=keyOf(id,v)
    if(entries.has(key))return
    const w=library.find(item=>item?.draft.workflowId===id),graph=w?.snapshots.get(v)
    if(!graph)throw Error('缺少依赖流程或对应发布版本。')
    entries.set(key,{sourceId:id,sourceVersion:v,name:graph.name,kind:w.kind,graph})
    calls(graph).forEach(c=>include(c.workflowId,c.workflowVersion))
  }
  const roots=[...chosen].map(i=>({sourceId:library[i].draft.workflowId,sourceVersion:library[i].number}))
  roots.forEach(r=>include(r.sourceId,r.sourceVersion))
  return {format:'rpa-workflow-package',formatVersion:1,exportedAt:new Date().toISOString(),roots,workflows:[...entries.values()]}
}
function packageSummary(pkg){
  const roots=new Set(pkg.roots.map(r=>keyOf(r.sourceId,r.sourceVersion)))
  return '<p>选中 '+roots.size+' 个流程，含依赖共 '+pkg.workflows.length+' 个流程版本。</p><ul class="lib-package">'+pkg.workflows.map(w=>'<li>'+escapeHtml(w.name)+'<small>'+(roots.has(keyOf(w.sourceId,w.sourceVersion))?'选中流程':'依赖子流程')+' · v'+w.sourceVersion+'</small></li>').join('')+'</ul>'
}
function previewExport(){
  try{modal('导出已选流程',packageSummary(selectedPackage())+'<small>流程包可能包含密钥和接口地址，请妥善保存。</small>',cancel()+btn('下载 JSON 流程包','downloadPackage()','primary'))}
  catch(e){modal('无法导出',escapeHtml(e.message))}
}
function downloadPackage(){
  const url=URL.createObjectURL(new Blob([JSON.stringify(selectedPackage(),null,2)],{type:'application/json'}))
  const link=document.createElement('a')
  link.href=url;link.download='rpa-workflows-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json'
  document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);closeList()
}
function validatePackage(pkg){
  if(pkg?.format!=='rpa-workflow-package'||pkg.formatVersion!==1||!Array.isArray(pkg.roots)||!pkg.roots.length||!Array.isArray(pkg.workflows)||!pkg.workflows.length)throw Error('请选择导出的 RPA 流程包 JSON。')
  const keys=new Set()
  for(const w of pkg.workflows){
    const key=keyOf(w.sourceId,w.sourceVersion)
    if(!w.sourceId||!Number.isInteger(w.sourceVersion)||w.sourceVersion<1||typeof w.name!=='string'||!Array.isArray(w.graph?.nodes)||!Array.isArray(w.graph.edges)||keys.has(key))throw Error('流程包缺少流程信息或包含重复版本。')
    keys.add(key)
  }
  const required=pkg.roots.map(r=>keyOf(r.sourceId,r.sourceVersion))
  for(const w of pkg.workflows)for(const c of calls(w.graph))required.push(keyOf(c.workflowId,c.workflowVersion))
  if(required.some(key=>!keys.has(key)))throw Error('流程包缺少选中流程或其依赖版本。')
}
async function readPackage(file){
  pendingPackage=undefined
  if(!file)return
  try{
    if(file.size>18*1024*1024)throw Error('流程包超过 18 MB，请拆分导出。')
    const pkg=JSON.parse(await file.text())
    validatePackage(pkg);pendingPackage=pkg
    modal('导入流程包','<p class="muted">'+escapeHtml(file.name)+' · 目标空间：'+spaces[space]+'</p>'+packageSummary(pkg)+'<small>确认后在设计稿中新增流程，重建子流程引用并发布为 v1。</small>',cancel()+btn('确认导入并发布','finishImport()','primary'))
  }catch(e){modal('无法导入流程包',e instanceof SyntaxError?'文件内容不是有效的 JSON。':escapeHtml(e.message))}
}
function finishImport(){
  const pkg=pendingPackage
  if(!pkg)return
  const ids=new Map(pkg.workflows.map(w=>[keyOf(w.sourceId,w.sourceVersion),crypto.randomUUID()]))
  const items=pkg.workflows.map(w=>{
    const graph=structuredClone(w.graph)
    graph.workflowId=ids.get(keyOf(w.sourceId,w.sourceVersion));graph.name=w.name
    for(const c of calls(graph)){c.workflowId=ids.get(keyOf(c.workflowId,c.workflowVersion));c.workflowVersion=1}
    return makeItem(graph,w.kind,1)
  })
  items.forEach(addItem);pendingPackage=undefined;panel.close();go(1)
}
