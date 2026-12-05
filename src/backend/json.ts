/** JSON payloads are explicit versioned exceptions to queryable policy fields. */
export function portableJson(value:unknown):string {
  try {
    const text=JSON.stringify(value,(_key,item:unknown)=>{
      if(typeof item==='undefined'||typeof item==='function'||typeof item==='symbol'||typeof item==='bigint'||
        (typeof item==='number'&&!Number.isFinite(item)))throw new Error('not-json');
      return item;
    });
    if(!text)throw new Error('not-json');return text;
  } catch {throw new TypeError('Durable payloads must be portable JSON');}
}
