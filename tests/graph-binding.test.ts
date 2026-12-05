import {describe, expect, it, vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {GraphDeliveryHistory} from '../src/backend/simple/GraphDeliveryHistory.js';
import {SimpleReceiptLedger} from '../src/backend/simple/SimpleReceiptLedger.js';
import {FixtureReceipts} from './fixtures/simple-runtime.js';

const ctx={organizationId:'org',applicationId:'app',environmentId:'test',branchId:'main',actorId:'service'};
const instant='2026-11-06T10:00:00.000Z',provider={kind:'provider',accountId:'account'};
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
type Row=Record<string,unknown>;
function matches(row:Row,expression:Row):boolean {
  if(expression.and)return (expression.and as Row[]).every(e=>matches(row,e));
  if(expression.or)return (expression.or as Row[]).some(e=>matches(row,e));
  if(expression.not)return !matches(row,expression.not as Row);
  return Object.entries(expression).every(([key,value])=>{
    if(key==='')return row.id===(value as Row)['@id'];
    if(value&&typeof value==='object'){
      if('not' in value)return row[key]!==value.not;
      throw new Error('Unsupported fixture expression');
    }
    return row[key]===value;
  });
}
/** Executes the actual history Query DSL; not a real graph/process proof. */
function fixture(){
  const rows:Row[]=[],queries:unknown[]=[],updates:unknown[]=[];
  let onSelect:((q:Row,result:Row[])=>Promise<void>)|undefined;
  const dataset={
    readQuery:vi.fn(async(query:{toJSON():Row})=>{
      const q=query.toJSON();queries.push(q);const result=rows.filter(row=>matches(row,q.where as Row)).map(row=>structuredClone(row));
      await onSelect?.(q,result);return q.one?(result[0]??null):result;
    }),
    updateQuery:vi.fn(async(query:{toJSON():Row})=>{
      const q=query.toJSON();updates.push(q);
      for(const row of rows.filter(row=>matches(row,q.where as Row)))for(const [key,value] of Object.entries(q.data as Row)){
        row[key]=value&&typeof value==='object'&&'@date' in value?new Date(String(value['@date'])):value;
      }
      return {};
    }),
  };
  const binding={scope:ctx,dataRoot:'https://example.test/data',dataset:dataset as unknown as IDataset,authorize:async()=>{}};
  const history=new GraphDeliveryHistory(binding),peer=new GraphDeliveryHistory(binding);
  for(const suffix of ['a','b'])rows.push({...ctx,id:history.attemptId(ctx,'op-'+suffix),idempotencyKey:'key-'+suffix,sourceRevision:'1',destinationId:'device-'+suffix,
    operationId:'op-'+suffix,providerKind:provider.kind,providerAccountId:provider.accountId,startedAt:new Date(instant),state:'uncertain'});
  return {history,peer,rows,queries,updates,dataset,setSelect:(fn:typeof onSelect)=>{onSelect=fn;}};
}
describe('shared actual graph business identifier binding',()=>{
  it.each([true,false])('revalidates stale callback ownership against concurrent HTTP (competing=%s)',async competing=>{
    const f=fixture(),entered=deferred(),release=deferred();let paused=false;
    f.setSelect(async q=>{if(!paused&&JSON.stringify(q.where).includes('providerReceiptId')&&JSON.stringify(q.where).includes('m-a')){paused=true;entered.resolve();await release.promise;}});
    const receipts=new FixtureReceipts(),ledger=new SimpleReceiptLedger({scope:ctx,history:f.history,receipts,authorize:async()=>{}});
    const event={eventId:'event',operationId:'op-a',providerMessageId:'m-a',state:'delivered' as const,observedAt:instant};
    const pending=ledger.handle(ctx,provider,{providerAccountId:provider.accountId,verify:async()=>[event]},{body:'synthetic',headers:{}});
    const outcome=pending.then(value=>({value,error:null}),error=>({value:null,error}));
    await entered.promise;
    await f.peer.observe(ctx,f.peer.attemptId(ctx,'op-b'),{outcome:'accepted',providerMessageId:competing?'m-a':'m-b',observedAt:instant});
    release.resolve();const result=await outcome;
    if(competing){
      expect(result.error).toBeInstanceOf(Error);expect(f.rows.filter(row=>row.providerReceiptId==='m-a')).toHaveLength(1);
      expect(f.rows[0]?.state).toBe('uncertain');expect(await receipts.pending(ctx,provider)).toHaveLength(1);
      expect(f.updates).toHaveLength(1);
    }else{
      expect(result.error).toBeNull();expect(result.value).toMatchObject({applied:1});
      expect(f.rows.map(row=>row.providerReceiptId)).toEqual(['m-a','m-b']);expect(f.updates).toHaveLength(2);
    }
    expect(f.queries.some(q=>JSON.stringify(q).includes('providerAccountId'))).toBe(true);
  });
  it('serializes binding effects across two ordinary history instances',async()=>{
    const f=fixture(),entered=deferred(),release=deferred();let paused=false;
    f.setSelect(async q=>{if(!paused&&JSON.stringify(q.where).includes('providerReceiptId')){paused=true;entered.resolve();await release.promise;}});
    const first=f.history.observe(ctx,f.history.attemptId(ctx,'op-a'),{outcome:'accepted',providerMessageId:'shared',observedAt:instant});
    await entered.promise;
    const second=f.peer.observe(ctx,f.peer.attemptId(ctx,'op-b'),{outcome:'delivered',providerMessageId:'shared',observedAt:instant});
    const results=Promise.allSettled([first,second]);release.resolve();
    expect((await results).map(result=>result.status)).toEqual(['fulfilled','rejected']);
    expect(f.rows.filter(row=>row.providerReceiptId==='shared')).toHaveLength(1);expect(f.updates).toHaveLength(1);
  });
  it('allows an independent receipt to persist while a related attempt is held',async()=>{
    const f=fixture(),entered=deferred(),release=deferred();
    const firstId=f.history.attemptId(ctx,'op-a'),secondId=f.peer.attemptId(ctx,'op-b');
    let held=false;
    f.setSelect(async q=>{
      if(held||!JSON.stringify(q.where).includes('"providerReceiptId":"m-a"'))return;
      held=true;entered.resolve();await release.promise;
    });
    const first=f.history.observe(ctx,firstId,{outcome:'accepted',providerMessageId:'m-a',observedAt:instant});
    await entered.promise;
    const sameAttempt=f.peer.observe(ctx,firstId,{outcome:'delivered',providerMessageId:'m-a',observedAt:instant});
    const independent=f.peer.observe(ctx,secondId,{outcome:'accepted',providerMessageId:'m-b',observedAt:instant});
    const independentDone=vi.fn();
    void independent.then(independentDone);
    try{
      await vi.waitFor(()=>expect(independentDone).toHaveBeenCalledOnce());
      expect(f.rows[0]).toMatchObject({state:'uncertain'});
      expect(f.rows[1]).toMatchObject({state:'accepted',providerReceiptId:'m-b'});
      expect(f.updates).toHaveLength(1);
    }finally{release.resolve();await Promise.allSettled([first,sameAttempt,independent]);}
    await Promise.all([first,sameAttempt,independent]);
    expect(f.rows[0]).toMatchObject({state:'delivered',providerReceiptId:'m-a'});
    expect(f.updates).toHaveLength(3);
  });
  it('failed ownership reads and foreign authority produce zero updates while a valid peer still works',async()=>{
    const f=fixture();f.setSelect(async q=>{if(JSON.stringify(q.where).includes('providerReceiptId'))throw new Error('ownership unavailable');});
    await expect(f.history.observe(ctx,f.history.attemptId(ctx,'op-a'),{outcome:'delivered',providerMessageId:'m-a',observedAt:instant})).rejects.toThrow('ownership unavailable');
    await expect(f.peer.observe({...ctx,applicationId:'foreign'},f.peer.attemptId(ctx,'op-b'),{outcome:'accepted',providerMessageId:'m-b',observedAt:instant})).rejects.toThrow('access denied');
    expect(f.updates).toHaveLength(0);f.setSelect(undefined);
    await f.peer.observe(ctx,f.peer.attemptId(ctx,'op-b'),{outcome:'accepted',providerMessageId:'m-b',observedAt:instant});expect(f.updates).toHaveLength(1);
  });
  it('allows the same provider ID in a distinct account and refuses corrupt duplicate operations',async()=>{
    const f=fixture();f.rows[1]!.providerAccountId='other-account';
    await f.history.observe(ctx,f.history.attemptId(ctx,'op-a'),{outcome:'accepted',providerMessageId:'same',observedAt:instant});
    await f.peer.observe(ctx,f.peer.attemptId(ctx,'op-b'),{outcome:'accepted',providerMessageId:'same',observedAt:instant});expect(f.updates).toHaveLength(2);
    f.rows.push({...f.rows[0],id:'duplicate-operation',providerReceiptId:undefined});
    await expect(f.history.observe(ctx,f.history.attemptId(ctx,'op-a'),{outcome:'delivered',providerMessageId:'same',observedAt:instant})).rejects.toThrow('operation binding ambiguous');
    expect(f.updates).toHaveLength(2);
  });
  it('does not treat a foreign application or branch row as a message owner',async()=>{
    const f=fixture();
    f.rows.push({...f.rows[0],id:'foreign-app',applicationId:'other-app',providerReceiptId:'same'});
    f.rows.push({...f.rows[0],id:'foreign-branch',branchId:'draft',providerReceiptId:'same'});
    await f.history.observe(ctx,f.history.attemptId(ctx,'op-a'),{outcome:'delivered',providerMessageId:'same',observedAt:instant});
    expect(f.rows[0]?.state).toBe('delivered');expect(f.updates).toHaveLength(1);
    expect(f.rows[2]?.state).toBe('uncertain');expect(f.rows[3]?.state).toBe('uncertain');
  });
});
