import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as path from 'path';
import { tmpdir } from 'os';
import { editionOf } from '../src/service/xhsDrafts/edition';
import { sha } from '../src/service/xhsDrafts/model';
const { snapshot } = require('../scripts/xhs-sources.cjs');

const day = new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const current = new Date().toISOString();
const prior = new Date(Date.now()-3600000).toISOString();
const published = '2025-01-01T00:00:00Z';
const source = {url:'https://www.nowcoder.com/discuss/1234',sourceHash:sha('fixture-source'),published,checkedAt:current};
const copy = {title:'真实选题',body:'一条独立观点。',tags:['求职'],sources:[],expected:1};
const scope = {day,channel:'traffic' as const,slot:1};
const pack=(selection:any,overrides:object={})=>({tool:'image_gen',prompts:[sha('prompt')],source:{...source,...(selection?.kind==='trend-board-v1'&&{sourceHash:selection.receiptHash}),selection,...overrides}});
const own={kind:'own-history-v1',views:1000,observedAt:prior,receiptHash:sha('owner-proof'),rankingHash:sha('ranking')};
const trend={kind:'trend-board-v1',rank:4,hotness:292,observedAt:prior,receiptHash:sha('trend-proof'),rankingHash:sha('trend-list')};

describe('XHS 独立选题证据（不降低完整讨论门）',()=> {
  it('接受两种明确来源，只保存有界事实字段；拒绝旧讨论不足、多类型、伪造数据、过期和日期越界',()=>{
    for(const selection of [own,trend]) assert.deepStrictEqual((editionOf(pack(selection),copy,scope).source as any).selection,selection);
    const discussion={count:15,observedAt:prior,hash:sha('discussion')};
    assert.deepStrictEqual(editionOf({tool:'image_gen',prompts:[sha('prompt')],source:{...source,discussion}},copy,scope).source.discussion,discussion);
    for(const invalid of [
      pack({...own,views:999}),pack({...own,views:'1000'}),pack({...own,receiptHash:'missing'}),pack({...own,owner:true}),
      pack({...trend,rank:0}),pack({...trend,hotness:-1}),pack({...trend,hotness:'292'}),pack({...trend,rank:1.5}),
      pack({...trend,observedAt:new Date(Date.now()-48*3600000).toISOString()}),
      pack(own,{discussion}),pack(own,{discussion:null}),pack(trend,{interview:{}}),pack(trend,{sourceHash:sha('different')}),pack(null),pack({kind:'unknown'}),
      {tool:'image_gen',prompts:[sha('prompt')],source:{...source,discussion:{...discussion,count:14}}},
    ]) assert.throws(()=>editionOf(invalid,copy,scope));
    assert.throws(()=>editionOf(pack(own),copy,{...scope,day:new Date(Date.parse(day)+8*86400000).toISOString().slice(0,10)}));
  });

  it('离线从既有发布回执和原榜SHA核实本人原帖，不信自称本人、低浏览、错排名或跨计划日', async()=>{
    const home=await fs.realpath(await fs.mkdtemp(path.join(tmpdir(),'xhs-selection-fixture-')));
    try {
      const ownRoot=path.join(home,'.data-collector/nowcoder-articles');
      const week=path.join(home,'Documents/Codex',day,'XHS-Week');
      const plan=path.join(week,day);await fs.mkdir(ownRoot,{recursive:true});await fs.mkdir(plan,{recursive:true});
      const ownFile=path.join(ownRoot,'article-fixture.json'), ranking=path.join(week,'own-metrics.json'), receipt=path.join(plan,'source-receipt.private.json');
      const author='fixture-account';
      const raw:any={status:'published',browser:'chrome',accountId:author,title:'真实原帖',body:'本人原文',contentHash:sha('copy'),
        preview:{identity:{userId:author},contentHash:sha('copy')},
        receipt:{url:source.url,title:'真实原帖',body:'本人原文',accountId:author,observedAt:published}};
      const metrics:any={observedAt:current,rows:[{url:source.url,title:'真实原帖',receiptTitle:'真实原帖',titleMatches:true,views:1000,comments:1,createdAt:Date.parse(published)}]};
      async function row() {
        const bytes=JSON.stringify(raw),rank=JSON.stringify(metrics);
        await fs.writeFile(ownFile,bytes);await fs.writeFile(ranking,rank);
        const proof={type:'own-public-post',sourceReceipt:ownFile,sourceSha:sha(bytes),rankingFile:ranking,rankingSha:sha(rank),rank:1,url:source.url,views:metrics.rows[0].views,comments:1,titleMatches:true,observedAt:current};
        const proofBytes=JSON.stringify(proof);await fs.writeFile(receipt,proofBytes);
        return {channel:'traffic',url:source.url,source:ownFile,sourceHash:sha(bytes),selectionType:'own-history-v1',evidenceDay:day,day,selectionReceipt:receipt,selectionHash:sha(proofBytes),ranking,rankingHash:sha(rank)};
      }
      const valid=await row(); const result=await snapshot(valid,home,day);
      assert.equal(result.source.selection.views,1000);
      raw.preview.identity.userId='different';await assert.rejects(snapshot(await row(),home,day));
      raw.preview.identity.userId=author;metrics.rows[0].views=999;await assert.rejects(snapshot(await row(),home,day));
      metrics.rows[0].views=1000;const validAgain=await row();
      await assert.rejects(snapshot({...validAgain,rankingHash:sha('forged')},home,day));
      await assert.rejects(snapshot(validAgain,home,new Date(Date.parse(day)+86400000).toISOString().slice(0,10)));
      const hotPath=path.join(week,'hot-current.json');
      const hotList={observedAt:prior,rows:[{url:'https://www.nowcoder.com/discuss/99',title:'其他',hot:9},
        {url:source.url,title:'榜单主题',hot:292,createdAt:null}]};
      async function hotRow(rank=2,heat=292,observedAt=current){
        const list=JSON.stringify(hotList);await fs.writeFile(hotPath,list);
        const proof={type:'public-hotlist-topic',title:'榜单主题',url:source.url,rank,heat,
          rawTitleMatchesHotList:true,rawVisibleText:'已读公开主题',createdAt:Date.parse(published),
          observedAt,listObservedAt:hotList.observedAt,listSha256:sha(list)};
        const bytes=JSON.stringify(proof);await fs.writeFile(receipt,bytes);
        return {channel:'traffic',url:source.url,source:receipt,sourceHash:sha(bytes),selectionType:'trend-board-v1',
          evidenceDay:day,day,selectionReceipt:receipt,selectionHash:sha(bytes),ranking:hotPath,rankingHash:sha(list)};
      }
      const hot=await snapshot(await hotRow(),home,day);assert.equal(hot.source.selection.rank,2);assert.equal(hot.source.selection.hotness,292);
      await assert.rejects(snapshot(await hotRow(1),home,day));
      await assert.rejects(snapshot(await hotRow(2,999),home,day));
      hotList.observedAt=new Date(Date.now()-48*3600000).toISOString();await assert.rejects(snapshot(await hotRow(),home,day));
    } finally {await fs.rm(home,{recursive:true,force:true});}
  });
});
