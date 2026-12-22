import { createHash } from 'node:crypto';
import { canonicalJson } from '../approvals.ts';
import { isObject } from '../service/core.ts';
import type { DeploymentTarget } from '../types.ts';
import type { DoPermission, DoPolicy, DoSettings } from './types.ts';

export const DO_STEP_OPERATIONS:Readonly<Record<string,readonly string[]>>={
  'do.build':['do.publish'],'do.registry':['do.create_resources'],'do.push':['do.publish'],
  'do.create':['do.publish','do.create_resources'],'do.create_db':['do.publish','do.create_resources','do.database_changes'],
  'do.update':['do.publish'],'do.update_db':['do.publish','do.database_changes'],
  'do.update_create_db':['do.publish','do.database_changes','do.create_resources'],
  'do.verify':['do.inspect'],'do.rollback':['do.rollback'],
};
const operations:Record<string,keyof Omit<DoPolicy,'version'>|null>={
  'do.inspect':null,'do.publish':'publish','do.create_resources':'createResources','do.database_changes':'databaseChanges','do.rollback':'rollback',
};
export function defaultDoPolicy():DoPolicy { return {version:1,publish:'ask',createResources:'ask',databaseChanges:'ask',rollback:'ask'}; }
export function parseDoPolicy(value:unknown):DoPolicy|null {
  if(!isObject(value)||Object.keys(value).length!==5||!Number.isSafeInteger(value.version)||Number(value.version)<1
    ||!['publish','createResources','databaseChanges','rollback'].every(key=>['ask','allow','deny'].includes(String(value[key]))))return null;
  return {version:Number(value.version),publish:value.publish as DoPermission,createResources:value.createResources as DoPermission,databaseChanges:value.databaseChanges as DoPermission,rollback:value.rollback as DoPermission};
}
export function doSettings(target:DeploymentTarget):DoSettings {
  const settings=isObject(target.configuration)?target.configuration.digitalOcean:null;
  return isObject(settings)?structuredClone(settings) as unknown as DoSettings:{policy:defaultDoPolicy()};
}
export function doIdentity(target:DeploymentTarget):string {
  const s=doSettings(target);
  return createHash('sha256').update(canonicalJson({provider:target.provider,id:target.id,projectId:target.projectId,environment:target.environment,
    secretRefs:target.secretRefs,account:s.account?.id??null,grantId:s.auth?.grantId??null,selection:s.selection??null,policy:s.policy??null,policyConfirmed:s.policyConfirmed===true,ready:s.ready===true,
    reviewedQuote:s.quote?{appMonthlyUsd:s.quote.appMonthlyUsd,registryMonthlyUsd:s.quote.registryMonthlyUsd,totalMonthlyUsd:s.quote.totalMonthlyUsd,specHash:s.quote.specHash}:null})).digest('hex');
}
export function doPolicyDecision(target:DeploymentTarget,requested:readonly string[]):{decision:DoPermission;denied:string[];ask:string[];unknown:string[];requiresBackup:false} {
  const s=doSettings(target),policy=parseDoPolicy(s.policy),unique=[...new Set(requested)],unknown=unique.filter(op=>!Object.hasOwn(operations,op));
  const permission=(op:string):DoPermission=>op==='do.inspect'?'allow':policy?.[operations[op] as keyof Omit<DoPolicy,'version'>]??'deny';
  const denied=unique.filter(op=>permission(op)==='deny'),ask=unique.filter(op=>permission(op)==='ask');
  return {decision:!policy||!s.policyConfirmed||unknown.length||denied.length?'deny':ask.length?'ask':'allow',denied,ask,unknown,requiresBackup:false};
}
