import type {RuntimeContext} from '../../contracts/context.js';

export interface InboxBodyStore {
  /** Host-owned private/encrypted content store; same key returns one immutable reference. */
  put(ctx:RuntimeContext,key:string,body:{title:string;text:string}):Promise<string>;
}
