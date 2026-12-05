import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const retiredFiles=new Set(['backend/GraphJobStore','backend/NotificationWorker','backend/NotificationRuntime','backend/channels/receipts','backend/channels/router','backend/channels/repository','contracts/jobs','contracts/delivery']);
const retiredSymbols=new Set(['GraphJobStore','LinkedGraphJobStore','NotificationWorker','LinkedNotificationRuntime','GraphReceiptLedger','GraphChannelRepository','NotificationChannelRouter','InAppAdapter','pushDeviceIntents','NotificationRuntimeOptions','DeliveryRequest']);
const stem=value=>value.replace(/\.d\.ts$|\.(?:m?js|ts)$/,'');
/** Audit every source/emitted module, including unreachable residual files and type-only edges. */
export function auditTree(base){
  const root=path.resolve(base),errors=[],files=[];
  function walk(directory){for(const entry of fs.readdirSync(directory,{withFileTypes:true})){const file=path.join(directory,entry.name);if(entry.isSymbolicLink())throw new Error('Closure input must not contain symlinks');if(entry.isDirectory())walk(file);else if(/\.(?:m?js|ts)$/.test(entry.name))files.push(file);}}
  walk(root);
  for(const file of files){
    const relative=path.relative(root,file).split(path.sep).join('/');
    if(retiredFiles.has(stem(relative)))errors.push(relative+': obsolete file remains');
    const source=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
    const edge=specifier=>{
      if(!specifier.startsWith('.'))return;
      const target=stem(path.posix.normalize(path.posix.join(path.posix.dirname(relative),specifier)));
      if(retiredFiles.has(target))errors.push(relative+': obsolete module edge '+specifier);
    };
    function visit(node){
      if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier))edge(node.moduleSpecifier.text);
      if(ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument)&&ts.isStringLiteral(node.argument.literal))edge(node.argument.literal.text);
      if(ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword){const argument=node.arguments[0];if(argument&&ts.isStringLiteral(argument))edge(argument.text);else errors.push(relative+': dynamic module target cannot be audited');}
      if((ts.isClassDeclaration(node)||ts.isInterfaceDeclaration(node)||ts.isTypeAliasDeclaration(node)||ts.isFunctionDeclaration(node))&&node.name&&retiredSymbols.has(node.name.text))errors.push(relative+': obsolete declaration '+node.name.text);
      ts.forEachChild(node,visit);
    }
    visit(source);
  }
  return {files:files.length,errors};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const result=auditTree(process.argv[2]??'src');console.log(JSON.stringify(result,null,2));if(result.errors.length)process.exitCode=1;
}
