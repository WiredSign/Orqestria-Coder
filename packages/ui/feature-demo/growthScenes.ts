import { m } from '@orqestria/i18n';
import { openProjectIntake } from '../app/projectIntake';
import { intakePlanSchema } from '../../server/src/projectIntakePlan';
import { renderWorkflowsPage, leaveWorkflows } from '../app/workflows';
import { DEFAULT_MODEL_LEVELS } from '../app/workflows/model';
import { renderDashboard } from '../app/dashboard';
import { QuotaStrip } from '../app/quotaStrip';
import type { DashboardData, OrqestriaClient, ProjectIntakeSession, ServerAgent, ServerWorkflow } from '../src/client/api';
import { orionPortrait, mayaPortrait } from './portraits';
const settle = async () => { for(let i=0;i<60;i++) await Promise.resolve(); };
const clientOf = (value: object) => value as OrqestriaClient;
const agents = (): ServerAgent[] => [
 { id:'orion',name:'Orion',provider:'codex',avatarUrl:orionPortrait,role:m.demo_agent_role(),active:true,persona:{},preferredModel:null,fallbackModels:[] }, // i18n-ignore: agent identity
 { id:'maya',name:'Maya',provider:'claude-code',avatarUrl:mayaPortrait,role:m.demo_reviewer_role(),active:true,persona:{},preferredModel:null,fallbackModels:[] }, // i18n-ignore: agent identity
];
export async function createIntakeDemo(host: HTMLElement) {
 let dialog: HTMLDialogElement | null = null;
 const close = () => { dialog?.close(); dialog?.remove(); dialog=null; };
 const show = async (phase: number) => {
  close();
  const session: ProjectIntakeSession = { id:'demo-intake',state:'discussing',messages: phase ? [
   {id:'idea',role:'user',text:m.demo_intake_idea()},
   {id:'question',role:'assistant',text:m.demo_intake_question(),options:[],agents:['orion','maya']},
   ...(phase>=2 ? [{id:'answer',role:'user' as const,text:m.demo_intake_answer()}] : []),
  ] : [], proposal: phase>=2 ? {name:m.demo_feature_project(),description:m.demo_intake_idea(),templateId:null} : null,
  ...(phase>=2 ? {plan:intakePlanSchema.parse({mission:m.demo_intake_idea(),firstVersion:[m.demo_feature_booking()],success:[m.demo_intake_success()],foundation:{strategy:'blank',reason:''},leader:{agentId:'orion',reason:m.demo_agent_role(),instructions:m.demo_team_rule()},team:[{agentId:'maya',responsibility:m.demo_reviewer_role()}],operations:{target:'local'}})} : {}) };
  const storageKey='orqestria.project-intake'; const saved=localStorage.getItem(storageKey); localStorage.removeItem(storageKey);
  if(phase===3) localStorage.setItem(storageKey,JSON.stringify({folder:{path:'/Users/demo/Projects/booking',inPlace:false}}));
  // Voice health stays pending: this read-only demo never starts the real health polling loop.
  const client=clientOf({startProjectIntake:async()=>session,projectIntake:async()=>session,team:async()=>agents(),request:()=>new Promise(()=>{}),providerHealth:async()=>[],setupState:async()=>({templates:[],projectsDir:'/Users/demo/Projects',platform:'darwin'})});
  openProjectIntake(client,()=>{},()=>{}); await settle();
  if(saved===null) localStorage.removeItem(storageKey);else localStorage.setItem(storageKey,saved);
  dialog=document.querySelector<HTMLDialogElement>('#project-intake');
  if(phase===3) { const task=dialog?.querySelector<HTMLInputElement>('[data-intake-task]'); if(task){task.checked=true;task.dispatchEvent(new Event('change'));} dialog?.querySelector('[data-intake-create]')?.scrollIntoView({block:'center'}); }
  else if(phase===2) dialog?.querySelector('.project-intake__proposal')?.scrollIntoView({block:'start'});
  if(dialog) dialog.inert=true;
 };
 await show(0);return {show,destroy:()=>{close();host.replaceChildren();}};
}
export async function createWorkflowDemo(host: HTMLElement) {
 const show=async(phase:number)=>{
  await leaveWorkflows();
  const workflow:ServerWorkflow={id:'demo-workflow',key:'task',name:m.demo_workflow_name(),builtIn:false,version:1,archivedAt:null,defaultFor:['task'],
   steps:[{type:'specification'},{type:'implementation',tdd:true,lead:'orion',reviewerIds:['maya']},{type:'testing',gate:phase>=2},{type:'documentation'}],automatic:{},layout:{}};
  const client=clientOf({workflows:async()=>[workflow],team:async()=>agents(),skills:async()=>[],modelLevels:async()=>DEFAULT_MODEL_LEVELS,providerModels:async()=>({models:[],source:'cache',checkedAt:new Date().toISOString()}),checkWorkflow:async()=>({problems:[],warnings:[]})});
  await renderWorkflowsPage(host,{client,route:'task'});await settle();
  if(phase>0) host.querySelector<HTMLElement>(`[data-card="${phase===1?'implementation':'testing'}"] [data-card-focus]`)?.click();
  if(phase===3) host.querySelector<HTMLElement>('[data-card="start"] [data-card-focus]')?.click();
  await settle();
 };
 await show(0);return {show,destroy:()=>{void leaveWorkflows();host.replaceChildren();}};
}
export async function createCapacityDemo(host: HTMLElement) {
 const strip=new QuotaStrip();
 const topbar=document.querySelector('.cai-topbar');
 const show=async(phase:number)=>{
  strip.close(false);
  const now=Date.now();
  const data:DashboardData={projects:[{id:'demo-capacity',name:m.demo_feature_project(),runningCount:phase===2?0:2,blockedCount:0,waitingApprovalCount:0,doneCount:1,total:3,pendingApprovals:0}],approvals:[],recent:[],agents:agents().map(agent=>({...agent,working:phase===2?null:{workItemId:'demo-'+agent.id,title:m.demo_feature_booking(),projectId:'demo-capacity',projectName:m.demo_feature_project(),phase:'implementation',role:'lead',since:new Date(now-120000).toISOString()}})),
   quota:['codex','claude-code'].map(provider=>({provider,window:'five_hour',usedPercent:provider==='codex'?(phase===2?98:phase===3?12:38):24,resetsAt:new Date(now+3600000).toISOString(),observedAt:new Date(now).toISOString(),source:'demo'})),
   providers:['codex','claude-code'].map(provider=>({provider,held:phase===2&&provider==='codex'?{until:new Date(now+3600000).toISOString(),reason:m.dashboard_hold_rate_limited()}:null,degraded:null,softLimited:false,running:phase===2?0:1,waiting:phase===2?2:0,limit:2}))};
  await renderDashboard(host,clientOf({dashboard:async()=>data,dashboardCode:async()=>[{projectId:'demo-capacity',name:m.demo_feature_project(),repo:null}]}),()=>{});await settle();
  (topbar??host).append(strip.el);strip.update(data);
  if(phase>0)strip.el.querySelector<HTMLButtonElement>('[data-provider="codex"]')?.click();
 };
 await show(0);return {show,destroy:()=>{strip.close(false);strip.el.remove();host.replaceChildren();}};
}
