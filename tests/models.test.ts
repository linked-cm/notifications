import {describe,expect,it,vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {getPropertyShapes} from '@_linked/core/shapes/SHACL';
import {getShapeGraphs,setShapeGraphs} from '@_linked/core/utils/graphRouting';
import {NotificationPreference,DeliveryJob,DeliveryAttempt,scopedRecordId,scopeFields,parseInstant,serializeInstant,assertProviderId} from '../src/models.js';
import {NotificationModelProvider} from '../src/backend/models.js';
const ctx={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main',actorId:'worker-a'};
const root='https://example.test/data';
describe('notification graph models',()=>{
  it('host routing never pins a shared router to the last selected application',()=>{
    const dataset={} as IDataset;
    setShapeGraphs(dataset,{'https://example.test/host/Shape':'https://example.test/host/graph/kept'});
    for(const applicationId of ['app-a','app-b'])new NotificationModelProvider({dataset,dataRoot:'https://example.test/'+applicationId,
      scope:{...ctx,applicationId},graphRouting:'host',authorize:async()=>{}});
    expect(getShapeGraphs(dataset)).toEqual({'https://example.test/host/Shape':'https://example.test/host/graph/kept'});
    const standalone={} as IDataset;
    new NotificationModelProvider({dataset:standalone,dataRoot:root,scope:ctx,authorize:async()=>{}});
    expect(getShapeGraphs(standalone)[DeliveryJob.shape.id]).toBe(root+'/graph/notifications');
  });
  it('roundTrip uses native Date instants without accepting normalized invalid dates',()=>{
    const instant='2026-11-01T18:30:00.000Z';
    expect(serializeInstant(parseInstant(instant))).toBe(instant);
    expect(()=>parseInstant('2026-02-30T12:00:00Z')).toThrow();
    expect(()=>parseInstant('2026-11-01T18:30:00')).toThrow();
    expect(()=>serializeInstant(new Date(NaN))).toThrow();
  });
  it('idPrecision requires the original provider string and never coerces unsafe numbers',()=>{
    expect(assertProviderId('90071992547409931234')).toBe('90071992547409931234');
    expect(()=>assertProviderId(9007199254740993 as never)).toThrow();
  });
  it('tenantBinding produces different stable identities and rejects missing scope',()=>{
    const a=scopedRecordId(root,ctx,'job','same-key');
    const b=scopedRecordId(root,{...ctx,organizationId:'org-b'},'job','same-key');
    expect(a).not.toBe(b);expect(a).toBe(scopedRecordId(root,ctx,'job','same-key'));
    expect(()=>scopeFields({...ctx,applicationId:''})).toThrow();
    expect(()=>scopedRecordId('https://secret:password@example.test',ctx,'job','key')).toThrow();
  });
  it('registers queryable policy, dates, lease and relationship metadata',()=>{
    const preference=getPropertyShapes(NotificationPreference.shape,true).map(p=>p.label);
    expect(preference).toEqual(expect.arrayContaining(['organizationId','applicationId','environmentId','branchId','enabled','channel']));
    expect(getPropertyShapes(DeliveryJob.shape).map(p=>p.label)).toContain('leaseUntil');
    expect(getPropertyShapes(DeliveryAttempt.shape).find(p=>p.label==='job')?.valueShape?.id).toBe(DeliveryJob.shape.id);
    expect(JSON.stringify(DeliveryJob.selectAll().toJSON())).toContain('DeliveryJob');
  });
  it('scoped named queries enforce the host binding and permission before reading',async()=>{
    const readQuery=vi.fn(async(_query:unknown)=>[]);const authorize=vi.fn(async()=>{});
    const provider=new NotificationModelProvider({dataset:{readQuery} as unknown as IDataset,dataRoot:root,scope:ctx,authorize});
    await provider.preferences(ctx,'person-a');
    const query=JSON.stringify(readQuery.mock.calls[0]?.[0]);
    expect(query).toContain('org-a');expect(query).toContain('app-a');expect(query).toContain('main');
    await expect(provider.preferences({...ctx,organizationId:'org-b'},'person-a')).rejects.toThrow('access denied');
    expect(readQuery).toHaveBeenCalledTimes(1);
    authorize.mockRejectedValueOnce(new Error('read forbidden'));
    await expect(provider.preferences(ctx,'person-a')).rejects.toThrow('read forbidden');
    expect(readQuery).toHaveBeenCalledTimes(1);
  });
});
