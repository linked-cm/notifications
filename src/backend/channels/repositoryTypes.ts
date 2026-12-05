import type {RuntimeContext} from '../../contracts/context.js';
import type {Destination} from '../../contracts/channels.js';
import type {ModelBinding} from '../models.js';
import type {PrivateDestination} from './types.js';

export interface ChannelRepositoryOptions {
  binding:ModelBinding;
  /** Host account/automation policy. This does not add or change login credentials. */
  authorizePerson(ctx:RuntimeContext,personId:string,operation:'read'|'write'):Promise<void>;
  privateValue(ctx:RuntimeContext,reference:string):Promise<PrivateDestination>;
  clock?:()=>Date;
}
export interface DestinationSummary {id:string;channel:string;platform:string;enabled:boolean;verified:boolean;locale:string;revoked:boolean}
export interface RegisterDestination {
  opaqueId:string;personId:string;channel:string;privateReference:string;
  verified:boolean;enabled:boolean;permission:Destination['permission'];locale:string;platform?:string;
}
