import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {expect,it} from 'vitest';
const runner=fileURLToPath(new URL('../scripts/pending-is-proof.mjs',import.meta.url));
it.each(['graph','runtime','channels'])('%s proof is explicitly pending even with old opt-ins, while help remains informational',mode=>{
  const help=spawnSync(process.execPath,[runner,mode,'--help'],{encoding:'utf8',env:{}});
  expect(help.status).toBe(0);expect(help.stdout).toContain('pending sessions IS-S2');expect(help.stdout).toContain('not proof evidence');
  for(const args of [[],['--check']]){
    const actual=spawnSync(process.execPath,[runner,mode,...args],{encoding:'utf8',env:{LINKED_GRAPH_PROOF_OPT_IN:'yes',LINKED_RUNTIME_PROOF_OPT_IN:'yes',LINKED_CHANNEL_PROOF_OPT_IN:'yes',LINKED_PROOF_DATASET_URL:'http://127.0.0.1:4998/linked-zoom-test-owned'}});
    expect(actual.status).not.toBe(0);expect(actual.stderr).toContain('NOT IMPLEMENTED');expect(actual.stderr).toContain('Legacy queue proofs are retired');
  }
});
