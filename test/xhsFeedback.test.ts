import * as assert from 'assert';
import { fixture, content } from './xhsDrafts.fixture';
import { issueWriter, writerActor } from '../src/service/xhsDrafts/writer';
const manual = { ...content, revision: 0, action: 'save', imageIds: [] };
const traffic = { ...manual, channel: 'traffic' };
const topic = {
  title: '一次面试后的取舍', conflict: '面试准备时间和工作实际要求产生冲突',
  url: 'https://www.nowcoder.com/discuss/12345', observedAt: '2026-12-28',
  heat: '公开来源，热度未核实',
};
const except = (s: any, ...fields: string[]) => {
  const copy = { ...s }; for (const f of fields) delete copy[f]; return copy;
};
describe('小红书人工喜好与候选池（与发布独立）', () => {
  it('管理员评价、改评、撤销与幂等；只改当前快照评价，不改变人工发布状态', async () => {
    const { service, memory } = fixture();
    await service.command(manual, 'admin');
    const first = memory.all[0];
    const immutable = { ...first.snapshot, publishedAt: '2026-12-25T08:00:00.000Z', reviewed: { at:'2026-12-25T07:00:00.000Z',actor:'admin',note:'核对' } };
    await memory.append({ ...first, revision: 2, action:'published', snapshot:immutable });
    const rate = (revision: number, taste: any) => service.command({ ...content, action:'feedback', revision, taste }, 'admin');
    const good: any = await rate(2,'good');
    assert.strictEqual(good.status,'published'); assert.strictEqual(good.tasteFeedback.taste,'good');
    assert.match(good.tasteFeedback.fingerprint,/^[a-f0-9]{64}$/);
    assert.deepStrictEqual(except(memory.all[0].snapshot,'tasteFeedback','tasteEvent'),immutable);
    const same: any = await rate(good.revision,'good'); assert.strictEqual(same.revision,good.revision);
    await assert.rejects(rate(2,'bad'), { status:409 });
    const bad:any=await rate(good.revision,'bad'); assert.strictEqual(bad.tasteFeedback.taste,'bad'); assert.strictEqual(bad.tasteFeedback.fingerprint,good.tasteFeedback.fingerprint);
    const none:any=await rate(bad.revision,null); assert.strictEqual(none.tasteFeedback,null);
    assert.strictEqual(none.status,'published');
    assert.strictEqual(memory.all[0].snapshot.tasteFeedback.taste,null);
    assert.deepStrictEqual(memory.all[0].snapshot.tasteEvent,{target:'draft',fingerprint:good.tasteFeedback.fingerprint,taste:null});
    const detail:any = await service.detail(content); assert.strictEqual(detail.tasteFeedback,null);
    assert.deepStrictEqual(detail.history.slice(0,3).map((h:any)=>[h.action,h.tasteTarget,h.taste,h.tasteFingerprint]),[['feedback','draft',null,good.tasteFeedback.fingerprint],['feedback','draft','bad',good.tasteFeedback.fingerprint],['feedback','draft','good',good.tasteFeedback.fingerprint]]);
    await assert.rejects(rate(none.revision,'unknown'),{ status:400 });
  });
  it('修改正文或封面后旧评价不继承；原审计记录仍保留', async () => {
    const { service, memory }=fixture();
    const row:any=await service.command(manual,'admin');
    const good:any=await service.command({...content,action:'feedback',revision:row.revision,taste:'good'},'admin');
    const edit:any=await service.command({...manual,revision:good.revision,body:'新内容'},'admin');
    assert.strictEqual(edit.tasteFeedback,null);
    assert.strictEqual(memory.all.find(r=>r.revision===good.revision).snapshot.tasteFeedback.taste,'good');
    const good2:any=await service.command({...content,action:'feedback',revision:edit.revision,taste:'good'},'admin');
    assert.notStrictEqual(good2.tasteFeedback.fingerprint,good.tasteFeedback.fingerprint);
    const before=memory.all[0];
    await memory.append({...before,revision:before.revision+1,action:'upload',snapshot:{...before.snapshot,images:[{id:'new',digest:'d',original:'o',format:'png',size:1,width:1,height:1}]}});
    const detail:any = await service.detail(content); assert.strictEqual(detail.tasteFeedback,null);
    assert.deepStrictEqual(detail.history.filter((h:any)=>h.action==='feedback').map((h:any)=>h.tasteFingerprint),[good2.tasteFeedback.fingerprint,good.tasteFeedback.fingerprint]);
  });
  it('候选仅挂已有流量slot1，严格真实链接/日期字段；不新建或覆盖正稿', async () => {
    const { service,memory }=fixture();
    const set = (revision:number, topics:any[], fields:any={}) => service.command({...traffic,revision,action:'setTopics',topics,...fields},'admin');
    await assert.rejects(set(0,[topic]),{status:404});
    const initial:any=await service.command(traffic,'admin');
    const original=memory.all[0].snapshot;
    await assert.rejects(set(initial.revision,[{...topic,url:'https://example.com/abc'}]),{status:400});
    await assert.rejects(set(initial.revision,[{...topic,observedAt:'2026-02-31'}]),{status:400});
    await assert.rejects(set(initial.revision,[topic,topic]),{status:400});
    const one:any=await set(initial.revision,[topic]);
    assert.strictEqual(one.topicCandidates.length,1);
    assert.deepStrictEqual(except(memory.all[0].snapshot,'topicCandidates'),original);
    assert.strictEqual(memory.all.filter(r=>r.slot!==1).length,0);
    const again:any=await set(one.revision,[topic]); assert.strictEqual(again.revision,one.revision);
    const id=one.topicCandidates[0].id;
    const vote=(revision:number,taste:any,topicId=id)=>service.command({...traffic,revision,action:'topicFeedback',topicId,taste},'admin');
    await assert.rejects(vote(one.revision,'good','f'.repeat(64)),{status:404});
    const good:any=await vote(one.revision,'good');
    assert.strictEqual(good.topicCandidates[0].tasteFeedback.taste,'good');
    const changed:any=await set(good.revision,[{...topic,heat:'另一次观察'}]);
    assert.strictEqual(changed.revision,good.revision);
    const added:any=await set(good.revision,[{...topic,title:'新角度'}]);
    assert.strictEqual(added.topicCandidates.length,2);
    assert.strictEqual(added.topicCandidates[0].tasteFeedback.taste,'good');
    assert.strictEqual(added.topicCandidates[1].tasteFeedback,null);
    const bad:any=await vote(added.revision,'bad');
    const none:any=await vote(bad.revision,null);
    assert.strictEqual(none.topicCandidates[0].tasteFeedback,null);
    assert.deepStrictEqual(except(memory.all[0].snapshot,'topicCandidates','tasteEvent'),original);
    assert.deepStrictEqual(memory.all[0].snapshot.tasteEvent,{target:'topic',fingerprint:id,taste:null,topicId:id});
    assert.strictEqual((await service.list({}) as any).items.length,1);
    const history=(await service.detail(traffic) as any).history.filter((h:any)=>h.action==='topicFeedback');
    assert.deepStrictEqual(history.map((h:any)=>[h.taste,h.topicId,h.tasteFingerprint]),[[null,id,id],['bad',id,id],['good',id,id]]);
  });
  it('候选标题不是发布标题；允许准确的完整标题及原观察微秒时间、辅证链接',async()=>{
    const {service}=fixture();
    const first:any=await service.command(traffic,'admin');
    const full='AI全栈实习一面，恨不得把整个研发部都面一遍';
    const observedAt='2026-12-28T14:43:22.446701+00:00';
    const supportingUrl='https://www.nowcoder.com/feed/main/detail/582b749dd02d43ab976cb1973a017546';
    const result:any=await service.command({...traffic,revision:first.revision,action:'setTopics',topics:[{...topic,title:full,observedAt,supportingUrl}]},'admin');
    assert.strictEqual(result.topicCandidates[0].title,full);
    assert.strictEqual(result.topicCandidates[0].observedAt,observedAt);
    assert.strictEqual(result.topicCandidates[0].supportingUrl,supportingUrl);
  });
  it('不喜欢理由可选，附着内容指纹；改理由留下事件，撤销不丢审计', async () => {
    const {service,memory}=fixture(); const d:any=await service.command(traffic,'admin');
    const bad:any=await service.command({...traffic,revision:d.revision,action:'feedback',taste:'bad',reason:'标题太像模板'},'admin');
    assert.strictEqual(bad.tasteFeedback.reason,'标题太像模板');
    const again:any=await service.command({...traffic,revision:bad.revision,action:'feedback',taste:'bad',reason:'标题太像模板'},'admin');
    assert.strictEqual(again.revision,bad.revision);
    const changed:any=await service.command({...traffic,revision:bad.revision,action:'feedback',taste:'bad',reason:'开头缺具体冲突'},'admin');
    assert.strictEqual(changed.tasteFeedback.fingerprint,bad.tasteFeedback.fingerprint);
    assert.strictEqual(changed.tasteFeedback.reason,'开头缺具体冲突');
    assert.strictEqual(changed.history[0].tasteReason,'开头缺具体冲突');
    await assert.rejects(service.command({...traffic,revision:changed.revision,action:'feedback',taste:'good',reason:'不允许给喜欢附不喜欢理由'},'admin'),{status:400});
    const none:any=await service.command({...traffic,revision:changed.revision,action:'feedback',taste:null},'admin');
    assert.strictEqual(none.tasteFeedback,null); assert.strictEqual(none.history[1].tasteReason,'开头缺具体冲突');
    const set:any=await service.command({...traffic,revision:none.revision,action:'setTopics',topics:[topic]},'admin');
    const topicId=set.topicCandidates[0].id;
    const disliked:any=await service.command({...traffic,revision:set.revision,action:'topicFeedback',topicId,taste:'bad',reason:'选题与求职太远'},'admin');
    assert.strictEqual(disliked.topicCandidates[0].tasteFeedback.reason,'选题与求职太远');
    const empty:any=await service.command({...traffic,revision:disliked.revision,action:'topicFeedback',topicId,taste:'bad',reason:''},'admin');
    assert.strictEqual(empty.topicCandidates[0].tasteFeedback.reason,undefined);
    assert.strictEqual(empty.history[1].tasteReason,'选题与求职太远');
    assert.strictEqual(memory.all[0].snapshot.publishedAt,undefined);
  });
  it('短时写入授权禁止全部人工反馈/候选动作及跨日访问',async()=>{
    const map=new Map<string,string>();
    const redis:any={set:async(k,v)=>map.set(k,v),get:async k=>map.get(k)};
    const lease=await issueWriter(redis,'admin');
    for(const action of ['feedback','setTopics','topicFeedback'])
      await assert.rejects(writerActor(redis,lease.token,'command',{day:lease.day,channel:'traffic',slot:1,action}),{status:403});
  });
});
