import {Shape} from '@_linked/core/shapes/Shape';
import {literalProperty,objectProperty} from '@_linked/core/shapes/SHACL';
import {xsd} from '@_linked/core/ontologies/xsd';
import type {ShapeSet} from '@_linked/core/collections/ShapeSet';
import {linkedShape} from '../package.js';
import {ns} from '@linked.cm/notifications-ont';

// Explicit metadata works in runtimes without decorator transforms.
function literals(type: typeof Shape, fields:Record<string,string>):void {
  for (const [name,kind] of Object.entries(fields)) {
    const datatype = kind==='Date'?xsd.dateTime:kind==='number'?xsd.integer:kind==='boolean'?xsd.boolean:xsd.string;
    literalProperty({path:ns(name),datatype,...(kind.endsWith('[]')?{}:{maxCount:1})})(type.prototype,name,{});
  }
}

/** Every backend query also enforces these fields; metadata is not auth. */
export class NotificationRecord extends Shape {
  static targetClass = ns('NotificationRecord');
  declare readonly organizationId:string;
  declare readonly applicationId:string;
  declare readonly environmentId:string;
  declare readonly branchId:string;
}
literals(NotificationRecord,{organizationId:'string',applicationId:'string',environmentId:'string',branchId:'string'});
linkedShape(NotificationRecord);

export class NotificationPreference extends NotificationRecord {
  static targetClass = ns('NotificationPreference');
  declare readonly personId:string;
  declare readonly channel:string;
  declare readonly enabled:boolean;
  declare readonly language:string;
  declare readonly permissionReference:string;
  declare readonly initialized:ShapeSet<InitializationMarker>;
}
literals(NotificationPreference,{"personId":"string","channel":"string","enabled":"boolean","language":"string","permissionReference":"string"});
objectProperty({path:ns('initialized'),shape:['@linked.cm/notifications','InitializationMarker']})(NotificationPreference.prototype,'initialized',{});
linkedShape(NotificationPreference);

export class NotificationDestination extends NotificationRecord {
  static targetClass = ns('NotificationDestination');
  declare readonly personId:string;
  declare readonly channel:string;
  declare readonly privateDestinationReference:string;
  declare readonly verified:boolean;
  declare readonly enabled:boolean;
  declare readonly locale:string;
  declare readonly permission:string;
  declare readonly platform:string;
  declare readonly revokedAt:Date;
  declare readonly initialized:ShapeSet<InitializationMarker>;
}
literals(NotificationDestination,{"personId":"string","channel":"string","privateDestinationReference":"string","verified":"boolean"});
literals(NotificationDestination,{enabled:'boolean',locale:'string',permission:'string',platform:'string',revokedAt:'Date'});
objectProperty({path:ns('initialized'),shape:['@linked.cm/notifications','InitializationMarker']})(NotificationDestination.prototype,'initialized',{});
linkedShape(NotificationDestination);

export class NotificationTemplate extends NotificationRecord {
  static targetClass = ns('NotificationTemplate');
  declare readonly templateKey:string;
  declare readonly version:string;
  declare readonly language:string;
  declare readonly bodyReference:string;
  declare readonly initialized:ShapeSet<InitializationMarker>;
}
literals(NotificationTemplate,{"templateKey":"string","version":"string","language":"string","bodyReference":"string"});
objectProperty({path:ns('initialized'),shape:['@linked.cm/notifications','InitializationMarker']})(NotificationTemplate.prototype,'initialized',{});
linkedShape(NotificationTemplate);

export class NotificationIntent extends NotificationRecord {
  static targetClass = ns('NotificationIntent');
  declare readonly sourceId:string;
  declare readonly sourceRevision:string;
  declare readonly recipientId:string;
  declare readonly destinationId:string;
  declare readonly idempotencyKey:string;
  declare readonly channel:string;
  declare readonly templateKey:string;
  declare readonly templateVersion:string;
  declare readonly templateData:string;
  declare readonly payloadVersion:number;
  declare readonly dueAt:Date;
  declare readonly expiresAt:Date;
  declare readonly state:string;
  declare readonly logicalKey:string;
  declare readonly initialized:ShapeSet<InitializationMarker>;
}
literals(NotificationIntent,{"sourceId":"string","sourceRevision":"string","recipientId":"string","channel":"string","templateKey":"string","templateVersion":"string","templateData":"string","payloadVersion":"number","dueAt":"Date","expiresAt":"Date","state":"string","logicalKey":"string"});
literals(NotificationIntent,{idempotencyKey:'string'});
objectProperty({path:ns('initialized'),shape:['@linked.cm/notifications','InitializationMarker']})(NotificationIntent.prototype,'initialized',{});
literals(NotificationIntent,{destinationId:'string'});
linkedShape(NotificationIntent);

export class InitializationMarker extends NotificationRecord {
  static targetClass = ns('InitializationMarker');
  declare readonly flag:boolean;
}
literals(InitializationMarker,{"flag":"boolean"});
linkedShape(InitializationMarker);

export class DeliveryJob extends NotificationRecord {
  static targetClass = ns('DeliveryJob');
  declare readonly logicalKey:string;
  declare readonly handlerKind:string;
  declare readonly payloadVersion:number;
  declare readonly payloadJson:string;
  declare readonly sourceId:string;
  declare readonly sourceRevision:string;
  declare readonly dueAt:Date;
  declare readonly expiresAt:Date;
  declare readonly leaseUntil:Date;
  declare readonly ownerToken:string;
  declare readonly generation:number;
  declare readonly state:string;
  declare readonly outcomeJson:string;
  declare readonly deliveryOwnerId:string;
  declare readonly deliveryEpoch:number;
  declare readonly ownership:DeliveryOwnership;
  declare readonly initialized:ShapeSet<InitializationMarker>;
}
literals(DeliveryJob,{"logicalKey":"string","handlerKind":"string","payloadVersion":"number","payloadJson":"string","sourceId":"string","sourceRevision":"string","dueAt":"Date","expiresAt":"Date","leaseUntil":"Date","ownerToken":"string","generation":"number","state":"string","outcomeJson":"string","deliveryOwnerId":"string","deliveryEpoch":"number"});
objectProperty({path:ns('initialized'),shape:InitializationMarker})(DeliveryJob.prototype,'initialized',{});
objectProperty({path:ns('ownership'),shape:['@linked.cm/notifications','DeliveryOwnership'],maxCount:1})(DeliveryJob.prototype,'ownership',{});
linkedShape(DeliveryJob);

export class DeliveryAttempt extends NotificationRecord {
  static targetClass = ns('DeliveryAttempt');
  /** Simple runtime business evidence; legacy coordination fields below are transitional. */
  declare readonly idempotencyKey:string;
  declare readonly sourceRevision:string;
  declare readonly destinationId:string;
  declare readonly job:DeliveryJob;
  declare readonly startedAt:Date;
  declare readonly completedAt:Date;
  declare readonly operationId:string;
  declare readonly state:string;
  declare readonly providerReceiptId:string;
  declare readonly actorId:string;
  declare readonly ownerId:string;
  declare readonly epoch:number;
  declare readonly generation:number;
  declare readonly destination:NotificationDestination;
  declare readonly channel:string;
  declare readonly providerKind:string;
  declare readonly providerAccountId:string;
  declare readonly receiptObservedAt:Date;
}
literals(DeliveryAttempt,{idempotencyKey:'string',sourceRevision:'string',destinationId:'string'});
literals(DeliveryAttempt,{"startedAt":"Date","completedAt":"Date","operationId":"string","state":"string","providerReceiptId":"string"});
objectProperty({path:ns('job'),shape:DeliveryJob,maxCount:1})(DeliveryAttempt.prototype,'job',{});
literals(DeliveryAttempt,{actorId:'string',ownerId:'string',epoch:'number',generation:'number'});
objectProperty({path:ns('destination'),shape:NotificationDestination,maxCount:1})(DeliveryAttempt.prototype,'destination',{});
literals(DeliveryAttempt,{channel:'string',providerKind:'string',providerAccountId:'string',receiptObservedAt:'Date'});
linkedShape(DeliveryAttempt);

export class NotificationReceipt extends NotificationRecord {
  static targetClass = ns('NotificationReceipt');
  declare readonly attempt:DeliveryAttempt;
  declare readonly operationId:string;
  declare readonly providerReceiptId:string;
  declare readonly state:string;
  declare readonly observedAt:Date;
  declare readonly providerKind:string;
  declare readonly providerAccountId:string;
  declare readonly eventId:string;
  declare readonly processingState:string;
  declare readonly initialized:ShapeSet<InitializationMarker>;
}
literals(NotificationReceipt,{"operationId":"string","providerReceiptId":"string","state":"string","observedAt":"Date"});
objectProperty({path:ns('attempt'),shape:DeliveryAttempt,maxCount:1})(NotificationReceipt.prototype,'attempt',{});
literals(NotificationReceipt,{providerKind:'string',providerAccountId:'string',eventId:'string',processingState:'string'});
objectProperty({path:ns('initialized'),shape:InitializationMarker})(NotificationReceipt.prototype,'initialized',{});
linkedShape(NotificationReceipt);

export class InboxItem extends NotificationRecord {
  static targetClass = ns('InboxItem');
  declare readonly idempotencyKey:string;
  declare readonly intent:NotificationIntent;
  declare readonly recipientId:string;
  declare readonly readAt:Date;
  declare readonly bodyReference:string;
  declare readonly createdAt:Date;
  declare readonly initialized:ShapeSet<InitializationMarker>;
}
literals(InboxItem,{idempotencyKey:'string'});
literals(InboxItem,{"recipientId":"string","readAt":"Date","bodyReference":"string"});
objectProperty({path:ns('intent'),shape:NotificationIntent,maxCount:1})(InboxItem.prototype,'intent',{});
literals(InboxItem,{createdAt:'Date'});
objectProperty({path:ns('initialized'),shape:InitializationMarker})(InboxItem.prototype,'initialized',{});
linkedShape(InboxItem);

export class DeliveryOwnership extends NotificationRecord {
  static targetClass = ns('DeliveryOwnership');
  declare readonly ownerId:string;
  declare readonly epoch:number;
  declare readonly active:boolean;
  declare readonly heartbeatAt:Date;
  declare readonly initialized:ShapeSet<InitializationMarker>;
}
literals(DeliveryOwnership,{"ownerId":"string","epoch":"number","active":"boolean","heartbeatAt":"Date"});
objectProperty({path:ns('initialized'),shape:InitializationMarker})(DeliveryOwnership.prototype,'initialized',{});
linkedShape(DeliveryOwnership);

export const notificationsModelShapes = [NotificationRecord,NotificationPreference,NotificationDestination,NotificationTemplate,NotificationIntent,InitializationMarker,DeliveryJob,DeliveryAttempt,NotificationReceipt,InboxItem,DeliveryOwnership] as const;
