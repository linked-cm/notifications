import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {expect,it} from 'vitest';
const runner=fileURLToPath(new URL('../scripts/execution-closure.mjs',import.meta.url));
function audit(root:string){return spawnSync(process.execPath,[runner,root],{encoding:'utf8'});}
it('supported source has no obsolete execution files, declarations or type-only imports',()=>{
  const result=audit(fileURLToPath(new URL('../src',import.meta.url)));expect(result.status,result.stdout+result.stderr).toBe(0);expect(JSON.parse(result.stdout).errors).toEqual([]);
});
it.each([
  "export {LinkedGraphJobStore} from './backend/GraphJobStore.js';",
  "import type {DeliveryRequest} from './backend/NotificationRuntime.js';",
  "export type Request=import('./backend/NotificationRuntime.js').DeliveryRequest;",
  "void import('./backend/channels/receipts.js');",
])('audit catches obsolete module edge %s but accepts a business type neighbor',source=>{
  const root=mkdtempSync(join(tmpdir(),'notification-closure-'));
  try{
    writeFileSync(join(root,'entry.d.ts'),source);expect(audit(root).status).toBe(1);
    writeFileSync(join(root,'entry.d.ts'),"export type {ReceiptVerifier} from './backend/channels/receiptTypes.js';");expect(audit(root).status).toBe(0);
  }finally{rmSync(root,{recursive:true,force:true});}
});
it('audit refuses unreachable stale files and renamed execution declarations while preserving model vocabulary',()=>{
  const root=mkdtempSync(join(tmpdir(),'notification-closure-'));
  try{
    mkdirSync(join(root,'backend'));writeFileSync(join(root,'backend/GraphJobStore.js'),'export {};');expect(audit(root).status).toBe(1);
    rmSync(join(root,'backend/GraphJobStore.js'));writeFileSync(join(root,'renamed.d.ts'),'export declare class GraphReceiptLedger {}');expect(audit(root).status).toBe(1);
    writeFileSync(join(root,'renamed.d.ts'),'export declare class NotificationIntent {}\nexport declare class DeliveryJob {}');expect(audit(root).status).toBe(0);
  }finally{rmSync(root,{recursive:true,force:true});}
});
