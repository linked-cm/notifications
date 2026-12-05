import {createHmac} from 'node:crypto';
import {vi} from 'vitest';
import {NotificationTemplates} from '../../src/channels.js';
import type {Destination} from '../../src/contracts/channels.js';
import type {NotificationTemplateDefinition,PrivateDestination} from '../../src/channels.js';

export const ctx={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main',actorId:'automation-a'};
export const now='2026-10-29T10:00:00.000Z';
export const definition:NotificationTemplateDefinition={key:'call.reminder',version:'1',locales:{
  en:{title:'{{title}} starts soon',subject:'Your {{title}}',text:'Hi {{name}}, join {{title}}: {{url}}',html:'<p>Hi {{name}}, <a href="{{url}}">{{title}}</a></p>',requiredVariables:['name','title','url'],
    whatsapp:{name:'registered_call_reminder',languageCode:'en_US',category:'UTILITY',approval:'approved',bodyVariables:['name','title','url']}},
  es:{title:'{{title}} empieza pronto',subject:'Su {{title}}',text:'Hola {{name}}: {{title}} {{url}}',html:'<p>Hola {{name}}: {{title}} {{url}}</p>',requiredVariables:['name','title','url'],
    whatsapp:{name:'registered_call_reminder',languageCode:'es',category:'UTILITY',approval:'approved',bodyVariables:['name','title','url']}},
}};
export const ref={key:'call.reminder',version:'1'},data={name:'A & B',title:'Test call',url:'https://app.example.test/calls/one'};
export function fixture(channel:string,privateValue:PrivateDestination){
  const destination:Destination={id:'dest-a',applicationId:ctx.applicationId,personId:'person-a',channel,privateReference:'private:one',enabled:true,permission:'granted',locale:'en'};
  const resolver={resolve:vi.fn(async()=>destination),privateValue:vi.fn(async()=>privateValue)};
  return {destination,resolver,options:{context:ctx,templates:new NotificationTemplates([definition]),destinations:resolver,providerAccountId:'provider-a',clock:()=>new Date(now)}};
}
export function signedMeta(operationId='operation-a',account='waba-a'){
  const body=JSON.stringify({object:'whatsapp_business_account',entry:[{id:account,changes:[{value:{metadata:{phone_number_id:'phone-a'},statuses:[{id:'wamid.one',status:'delivered',timestamp:String(Date.parse(now)/1000),biz_opaque_callback_data:operationId}]}}]}]});
  return {body,headers:{'x-hub-signature-256':'sha256='+createHmac('sha256',Buffer.from('fixture-secret')).update(body).digest('hex')}};
}
