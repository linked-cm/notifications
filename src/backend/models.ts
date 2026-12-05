import type {IDataset} from '@_linked/core/interfaces/IDataset';
import {setShapeGraphs} from '@_linked/core/utils/graphRouting';
import type {RuntimeContext,RuntimeScope} from '../contracts/context.js';
import {assertRuntimeScope,scopeFields} from '../modelValues.js';
import {notificationsModelShapes,NotificationPreference,DeliveryAttempt,NotificationReceipt} from '../shapes/models.js';

export interface ModelBinding {
  dataset:IDataset;
  dataRoot:string;
  scope:RuntimeScope;
  /** A routing host installs validated routes on its child datasets; never pin its shared router to one app. */
  graphRouting?:'package'|'host';
  /** Physical host execution branch; kept out of stable copied domain IDs/record scope. */
  executionBranchId?:string;
  /** Trusted host authorization; do not derive permissions from client-provided context. */
  authorize(ctx:RuntimeContext,operation:'read'|'write'):Promise<void>;
}

/** Bound to a host-selected dataset/branch. Never selects storage from the UI workspace. */
export class NotificationModelProvider {
  readonly binding:ModelBinding;
  constructor(binding:ModelBinding) {
    this.binding=Object.freeze({...binding,scope:Object.freeze({...binding.scope})});
    scopeFields(binding.scope);
    const root=new URL(binding.dataRoot);
    if (!['https:','http:'].includes(root.protocol)||root.username||root.password||root.search||root.hash) throw new TypeError('Invalid data root');
    if(binding.graphRouting!==undefined&&!['package','host'].includes(binding.graphRouting))throw new TypeError('Invalid graph routing owner');
    if(binding.executionBranchId!==undefined&&!binding.executionBranchId.trim())throw new TypeError('Invalid host execution branch');
    if(binding.graphRouting!=='host')setShapeGraphs(binding.dataset,Object.fromEntries(notificationsModelShapes.map(shape =>
      [shape.shape.id,binding.dataRoot.replace(/\/+$/,'')+'/graph/notifications'])));
  }
  async check(ctx:RuntimeContext,operation:'read'|'write'):Promise<void> {
    assertRuntimeScope(ctx,this.binding.scope);
    await this.binding.authorize(ctx,operation);
  }
  async preferences(ctx:RuntimeContext,personId:string) {
    await this.check(ctx,'read');
    const scope=scopeFields(ctx);
    return NotificationPreference.selectAll().where(p=>p.organizationId.equals(scope.organizationId)
      .and(p.applicationId.equals(scope.applicationId)).and(p.environmentId.equals(scope.environmentId))
      .and(p.branchId.equals(scope.branchId)).and(p.personId.equals(personId))).exec(this.binding.dataset);
  }
  async attempts(ctx:RuntimeContext,jobId:string) {
    await this.check(ctx,'read');
    const scope=scopeFields(ctx);
    return DeliveryAttempt.selectAll().where(p=>p.organizationId.equals(scope.organizationId)
      .and(p.applicationId.equals(scope.applicationId)).and(p.environmentId.equals(scope.environmentId))
      .and(p.branchId.equals(scope.branchId)).and(p.job.equals({id:jobId}))).exec(this.binding.dataset);
  }
  async receipts(ctx:RuntimeContext,attemptId:string) {
    await this.check(ctx,'read');
    const scope=scopeFields(ctx);
    return NotificationReceipt.selectAll().where(p=>p.organizationId.equals(scope.organizationId)
      .and(p.applicationId.equals(scope.applicationId)).and(p.environmentId.equals(scope.environmentId))
      .and(p.branchId.equals(scope.branchId)).and(p.attempt.equals({id:attemptId}))).exec(this.binding.dataset);
  }
}
