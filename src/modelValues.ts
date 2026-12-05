import type {RuntimeContext,RuntimeScope} from './contracts/context.js';

export function scopeFields(scope:RuntimeScope) {
  for (const key of ['organizationId','applicationId','environmentId'] as const) {
    if (typeof scope[key] !== 'string' || !scope[key].trim()) throw new TypeError('Missing runtime '+key);
  }
  if (scope.branchId !== undefined && (typeof scope.branchId !== 'string' || !scope.branchId.trim())) {
    throw new TypeError('Invalid runtime branchId');
  }
  return {organizationId:scope.organizationId,applicationId:scope.applicationId,
    environmentId:scope.environmentId,branchId:scope.branchId??''};
}

export function assertRuntimeScope(ctx:RuntimeContext, binding:RuntimeScope):void {
  const actual=scopeFields(ctx), expected=scopeFields(binding);
  if (!ctx.actorId?.trim() || Object.keys(expected).some(key =>
    actual[key as keyof typeof actual] !== expected[key as keyof typeof expected])) {
    throw new Error('Session or notification access denied');
  }
}

/** Stable graph identifier. Keys are opaque identifiers, never emails or secrets. */
export function scopedRecordId(dataRoot:string,scope:RuntimeScope,kind:string,key:string):string {
  const root=new URL(dataRoot);
  if (!['https:','http:'].includes(root.protocol) || root.username || root.password || root.search || root.hash) {
    throw new TypeError('Invalid data root');
  }
  if (!/^[a-z][a-z0-9-]*$/.test(kind) || typeof key !== 'string' || !key.trim()) {
    throw new TypeError('Record kind and opaque key required');
  }
  const s=scopeFields(scope);
  return dataRoot.replace(/\/+$/,'')+'/records/'+
    [s.organizationId,s.applicationId,s.environmentId,s.branchId,kind,key].map(encodeURIComponent).join('/');
}

export function parseInstant(value:string):Date {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) {
    throw new TypeError('UTC ISO instant required');
  }
  const date=new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid UTC instant');
  // Date silently normalizes February 30; reject that as an invalid input.
  if (date.toISOString().slice(0,19)!==value.slice(0,19)) throw new TypeError('Invalid UTC instant');
  return date;
}
export function serializeInstant(value:Date):string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new TypeError('Valid native Date required');
  return value.toISOString();
}
export function assertProviderId(value:string):string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Provider identifiers must remain exact strings');
  return value;
}
export function assertTimeZone(value:string):string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('IANA time zone required');
  try {new Intl.DateTimeFormat('en',{timeZone:value}).format(0);}
  catch {throw new TypeError('Invalid IANA time zone');}
  return value;
}
