import {vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import type {RuntimeContext} from '../../src/contracts/context.js';
import {SimpleChannelRepository} from '../../src/backend/simple/SimpleChannelRepository.js';

type Row=Record<string,unknown>;
type Query={toJSON():Row};
function matches(row:Row,expression:Row):boolean {
  if(expression.and)return (expression.and as Row[]).every(value=>matches(row,value));
  if(expression.or)return (expression.or as Row[]).some(value=>matches(row,value));
  if(expression.not)return !matches(row,expression.not as Row);
  return Object.entries(expression).every(([key,value])=>{
    if(key==='')return row.id===(value as Row)['@id'];
    if(value&&typeof value==='object')throw new Error('Unsupported business fixture expression');
    return row[key]===value;
  });
}
function values(data:Row):Row {
  return Object.fromEntries(Object.entries(data).filter(([key])=>key!=='__id').map(([key,value])=>
    [key,value&&typeof value==='object'&&'@date' in value?new Date(String(value['@date'])):value]));
}
/** Runs the actual repository Query DSL in memory; not real-store acceptance. */
export function businessRepository(context:RuntimeContext,instant:string) {
  const rows=new Map<string,{shape:unknown;row:Row}>();
  const select=(q:Row)=>[...rows.values()].filter(value=>value.shape===q.shape&&matches(value.row,q.where as Row));
  const dataset={
    readQuery:vi.fn(async(query:Query)=>{const q=query.toJSON(),result=select(q).map(value=>structuredClone(value.row));return q.one?(result[0]??null):result;}),
    createQuery:vi.fn(async(query:Query)=>{const q=query.toJSON(),data=q.data as Row,id=String(data.__id);if(rows.has(id))throw new Error('Duplicate fixture create');rows.set(id,{shape:q.shape,row:{id,...values(data)}});return {};}),
    updateQuery:vi.fn(async(query:Query)=>{const q=query.toJSON();for(const value of select(q))Object.assign(value.row,values(q.data as Row));return {};}),
  };
  let allowed=true;
  const authorizePerson=vi.fn(async(_ctx:RuntimeContext,person:string)=>{if(!allowed||person!=='person-a')throw new Error('Person access denied');});
  const repository=new SimpleChannelRepository({binding:{dataset:dataset as unknown as IDataset,scope:context,dataRoot:'https://example.test/business',authorize:async()=>{}},
    authorizePerson,privateValue:async()=>({kind:'in-app'}),clock:()=>new Date(instant)});
  return {repository,rows,dataset,authorizePerson,allow:(value:boolean)=>{allowed=value;}};
}
