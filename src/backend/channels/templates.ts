import type {TemplateRef,RenderedMessage} from '../../contracts/channels.js';

export interface UtilityTemplate {
  name:string;languageCode:string;category:'UTILITY';approval:'approved';
  bodyVariables:readonly string[];
}
export interface LocalizedNotificationTemplate {
  title:string;text:string;subject?:string;html?:string;
  requiredVariables:readonly string[];
  whatsapp?:UtilityTemplate;
}
export interface NotificationTemplateDefinition {
  key:string;version:string;
  locales:Readonly<Record<string,LocalizedNotificationTemplate>>;
}
export interface TemplateRender {
  locale:string;title:string;text:string;subject?:string;html?:string;
  whatsapp?:UtilityTemplate;variables:Readonly<Record<string,string>>;
}
const names=(value:string)=>[...value.matchAll(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g)].map(match=>match[1]!);
const escapeHtml=(value:string)=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
function canonicalLocale(value:string):string {
  return Intl.getCanonicalLocales(value.replaceAll('_','-'))[0]??'en';
}

/** Application-scoped catalog supplied by the host/CDN adapter, no network on import. */
export class NotificationTemplates {
  private readonly templates:ReadonlyMap<string,NotificationTemplateDefinition>;
  constructor(definitions:readonly NotificationTemplateDefinition[]) {
    const map=new Map<string,NotificationTemplateDefinition>();
    for(const definition of definitions){
      const id=JSON.stringify([definition.key,definition.version]);
      if(!definition.key.trim()||!definition.version.trim()||map.has(id)||!definition.locales.en)throw new TypeError('Unique template and English fallback required');
      const contract=[...definition.locales.en.requiredVariables].sort();
      if(new Set(contract).size!==contract.length||contract.some(name=>!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)))throw new TypeError('Invalid template variable contract');
      for(const value of Object.values(definition.locales)){
        if(JSON.stringify([...value.requiredVariables].sort())!==JSON.stringify(contract))throw new TypeError('Translated template variable contract differs from English');
        for(const text of [value.title,value.text,value.subject??'',value.html??'']){
          const tokens=[...text.matchAll(/\{\{([^}]*)\}\}/g)].map(match=>match[1]!);
          if(tokens.some(name=>!/^[A-Za-z][A-Za-z0-9_]*$/.test(name))||names(text).some(name=>!contract.includes(name)))throw new TypeError('Undeclared template variable');
        }
        if(value.whatsapp && (value.whatsapp.category!=='UTILITY'||value.whatsapp.approval!=='approved'||
          !value.whatsapp.name.trim()||!value.whatsapp.languageCode.trim()||value.whatsapp.bodyVariables.some(name=>!contract.includes(name)))) {
          throw new TypeError('WhatsApp requires an approved utility template');
        }
      }
      // A host catalog update is a new instance; renders cannot observe external mutation.
      const locales:Record<string,LocalizedNotificationTemplate>=Object.create(null);
      for(const [key,value]of Object.entries(definition.locales)){
        const locale=canonicalLocale(key);if(locales[locale])throw new TypeError('Duplicate canonical template locale');
        locales[locale]=structuredClone(value);
      }
      map.set(id,{key:definition.key,version:definition.version,locales});
    }
    this.templates=map;
  }
  render(ref:TemplateRef,requestedLocale:string,data:unknown,channel?:string):TemplateRender {
    const definition=this.templates.get(JSON.stringify([ref.key,ref.version]));
    if(!definition)throw new Error('Notification template unavailable');
    let normalized:string;try{normalized=canonicalLocale(requestedLocale);}catch{normalized='en';}
    const candidates=[normalized,normalized.split('-')[0]??'en','en'];
    const locale=candidates.find(locale=>{
      const candidate=definition.locales[locale];
      return !!candidate&&(channel==='whatsapp'?!!candidate.whatsapp:channel==='email'?candidate.subject!==undefined&&candidate.html!==undefined:true);
    });
    if(!locale)throw new Error('English notification template unavailable for channel');
    const value=definition.locales[locale]!;
    if(!data||typeof data!=='object'||Array.isArray(data))throw new TypeError('Template variables must be an object');
    const variables:Record<string,string>={};
    for(const name of value.requiredVariables){
      const raw=(data as Record<string,unknown>)[name];
      if(!['string','number','boolean'].includes(typeof raw)||(typeof raw==='number'&&!Number.isFinite(raw)))throw new TypeError('Required notification variable missing: '+name);
      variables[name]=String(raw);
    }
    const interpolate=(text:string,html=false)=>text.replace(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g,(_match,name:string)=>html?escapeHtml(variables[name]!):variables[name]!);
    return {locale,title:interpolate(value.title),text:interpolate(value.text),variables,
      ...(value.subject!==undefined?{subject:interpolate(value.subject)}:{}),...(value.html!==undefined?{html:interpolate(value.html,true)}:{}),
      ...(value.whatsapp?{whatsapp:structuredClone(value.whatsapp)}:{})};
  }
  message(ref:TemplateRef,locale:string,data:unknown,channel?:string):RenderedMessage {
    const rendered=this.render(ref,locale,data,channel);
    return {destinationId:'',template:{...ref},locale:rendered.locale,content:rendered as unknown as Record<string,unknown>};
  }
}
