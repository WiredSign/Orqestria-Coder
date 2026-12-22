/**
 * Primary-Hub capability for project Dynamic settings and Board switches; neither tool arguments nor the words of the
 * person's message mint authority. Under the project lead's current autonomous mandate the write tools apply the
 * change; otherwise they put it on the reply as a card the person applies or dismisses (settingsProposal.ts).
 */
import { toolInputSchema } from '../mcpSchema.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { BoardSettingsService } from '../boardSettings.ts';
import type { Agent } from '../agents.ts';
import { transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { JsonRpcResponse } from '../internalMcp.ts';
import type { ProjectLeadService } from '../projectLead.ts';
import type { RoadmapRunScope, RoadmapRunAccess } from '../roadmap/agentMcp.ts';
import { DEFAULT_DYNAMIC_SETTINGS, dynamicResetSchema, dynamicUpdateSchema } from './dynamic.ts';
import type { DynamicWorkflowService, DynamicWorkflowUpdate } from './dynamicSettings.ts';
import { proposeSettings, type BoardSwitches, type SettingsProposal } from './settingsProposal.ts';

export const DYNAMIC_CONFIG_MCP_NAME = 'orqestria_dynamic';
export const DYNAMIC_CONFIG_MCP_PATH = '/api/mcp/dynamic-workflow';
export const DYNAMIC_CONFIG_RUN_TOKEN_ENV = 'ORQESTRIA_DYNAMIC_CONFIG_RUN_TOKEN';
export interface DynamicConfigRunScope extends RoadmapRunScope {
  dynamicConfigChat?: { primary: boolean; autonomy: 'approval'|'auto'|'autonomous'; humanUserMessageId?: string; projectLeadRevision: number; signal?: AbortSignal };
}
export interface DynamicConfigContext {
  readonly projectId: string; readonly conversationId: string; readonly messageId: string;
  readonly agentId: string; readonly provider: ProviderId; readonly cortex: boolean;
  readonly autonomy: 'approval'|'auto'|'autonomous'; readonly projectLeadRevision: number;
  readonly humanUserMessageId: string | null; readonly sourceHash: string | null;
}
interface Source { id:string; content:string; author:string }
interface Session { ctx:DynamicConfigContext; expires:number; signal?:AbortSignal; release:()=>void }
const record = (value:unknown):value is Record<string,unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new DomainError('validation_error', m.srv_dynamic_invalid_settings());
const unauthorized = () => new DomainError('unauthorized', m.srv_dynamic_unauthorized());
const sourceHash = (source:Source|null) => source ? createHash('sha256').update(JSON.stringify(source)).digest('hex') : null;

const boardUpdateSchema = z.object({ reviewColumn: z.boolean().optional(), deployColumn: z.boolean().optional() }).strict();
const invalidBoard = () => new DomainError('validation_error', m.srv_mcp_board_invalid());

/** What a write tool tells the agent when the change waits for the person (model input, not shown to the person). */
const proposed = (proposal: SettingsProposal) => ({
  applied: false, waitingFor: 'person', proposal,
  note: 'Not applied. The exact change is on your reply as a card; nothing changes until the person applies it there. Tell the person so, in their language.',
});

const WAITS = 'Under the project lead’s current autonomous mandate the change is applied. Otherwise nothing changes yet: the exact change goes on this reply as a card the person applies or dismisses with one click, and a later call in this reply replaces it.';

export function dynamicConfigTools(board: boolean) {
  const tool = (name:string,description:string,schema:z.ZodType,readOnly:boolean) => ({name,description,inputSchema:toolInputSchema(schema),annotations:{readOnlyHint:readOnly,destructiveHint:false}});
  const tools = [
    tool('get_dynamic_workflow','Read this project’s effective Dynamic rules, limits, revision and active immutable contracts. Project identity is bound to this reply.',z.object({}).strict(),true),
    tool('update_dynamic_workflow',`Change this project’s Dynamic configuration. Read first; pass expectedRevision, only the editable patch fields and a concrete reason. ${WAITS} Changes affect future tasks only; never raise active task limits or weaken required checks. A conflict requires reading again, not an unconditional overwrite.`,dynamicUpdateSchema,false),
    tool('reset_dynamic_workflow',`Reset this project’s Dynamic settings to the built-in defaults, with the expectedRevision guard and a reason. ${WAITS} Active contracts remain unchanged.`,dynamicResetSchema,false),
  ];
  if (board) tools.push(
    tool('get_board_settings', 'Read this project’s Board switches. Review off automatically merges completed Board tasks into the default branch after checks; Deploy off automatically publishes merged work through the existing production workflow and its rules. The project is bound to this reply.', z.object({}).strict(), true),
    tool('update_board_settings', `Change the Board Review/Deploy switches. Read first. reviewColumn=false means automatic merge into the default branch; deployColumn=false means automatic production publishing when a production workflow exists. Checks and deployment rules remain enforced. Offer turning Review on when people already rely on the project: it is live or maintained, it was added with existing code, or a whole planned project has just been delivered and work turns to changes; then nothing reaches the default branch before the person approves it. Offer Deploy on in the same cases once a production workflow exists, so nothing is published before the person approves it. Say why in one sentence. ${WAITS}`, boardUpdateSchema, false),
  );
  return tools;
}

export class DynamicConfigBroker {
  private readonly sessions = new Map<string,Session>();
  private port:number|null = null;
  private readonly d:{db:Db;settings:DynamicWorkflowService;projectLead:Pick<ProjectLeadService,'get'>;boardSettings?:()=>Pick<BoardSettingsService,'get'|'save'>;now?:()=>number;tokenTtlMs?:number};
  constructor(deps:DynamicConfigBroker['d']) { this.d=deps; }
  private now():number { return this.d.now?.() ?? Date.now(); }
  listening(port:number):void { if (!Number.isInteger(port)||port<1||port>65535) throw invalid(); this.port=port; }
  availableFor(provider:ProviderId):boolean { return this.port!==null && ['codex','claude-code','antigravity'].includes(provider); }
  close():void { for(const s of [...this.sessions.values()]) s.release(); this.port=null; }
  runAccess(agent:Agent,projectId:string,_cwd:string,scope:DynamicConfigRunScope):RoadmapRunAccess|null {
    const binding=scope.dynamicConfigChat;
    if (!this.availableFor(agent.provider)||scope.owner.type!=='chat_reply'||scope.mode!=='read_only'||!binding?.primary||binding.signal?.aborted) return null;
    const source=this.source(projectId,scope.owner.conversationId,scope.owner.messageId);
    if (!source || (binding.humanUserMessageId && source.id!==binding.humanUserMessageId)) return null;
    const ctx:DynamicConfigContext=Object.freeze({projectId,conversationId:scope.owner.conversationId,messageId:scope.owner.messageId,agentId:agent.id,provider:agent.provider,cortex:agent.system==='cortex',autonomy:binding.autonomy,projectLeadRevision:binding.projectLeadRevision,humanUserMessageId:source?.id??null,sourceHash:sourceHash(source)});
    if (!this.active(ctx,false)) return null;
    for(const session of [...this.sessions.values()]) if(session.expires<=this.now()||(session.ctx.projectId===projectId&&session.ctx.conversationId===ctx.conversationId&&session.ctx.messageId===ctx.messageId)) session.release();
    const token=randomBytes(32).toString('base64url');
    const release=()=>{this.sessions.delete(token);binding.signal?.removeEventListener('abort',release);};
    this.sessions.set(token,{ctx,expires:this.now()+(this.d.tokenTtlMs??6*60*60*1000),signal:binding.signal,release});
    binding.signal?.addEventListener('abort',release,{once:true});
    const url=`http://127.0.0.1:${this.port}${DYNAMIC_CONFIG_MCP_PATH}`;
    const tools=dynamicConfigTools(Boolean(this.d.boardSettings)).map(tool=>tool.name);
    return {
      server:{name:DYNAMIC_CONFIG_MCP_NAME,builtin:true,tools,instruction:'Use get_board_settings for Review/Deploy switches and update_board_settings to change them. Review off means automatic Board merge to the default branch; Deploy off means automatic production publishing through the configured workflow, subject to checks and deployment rules. Use get_dynamic_workflow for this project’s effective Dynamic settings, update_dynamic_workflow or reset_dynamic_workflow to change them. Only the designated project lead’s current autonomous mandate applies a change; otherwise the tool puts the exact change on this reply as a card the person applies or dismisses, and nothing changes until they apply it: say so, never that it is done. For Dynamic changes, give the reason, use the observed revision, and report the returned revision and future_tasks scope. For Board changes, report the returned switches; they apply to subsequent completion and publishing decisions. Own rules cannot disable runtime guarantees. Never request owner credentials or use general project/workflow tools to bypass this boundary.'},
      claude:{type:'http',url,headers:{Authorization:`Bearer ${token}`}}, // i18n-ignore: protocol header
      codex:{define:{[DYNAMIC_CONFIG_MCP_NAME]:{url,bearerTokenEnvVar:DYNAMIC_CONFIG_RUN_TOKEN_ENV,approveTools:tools}},env:{[DYNAMIC_CONFIG_RUN_TOKEN_ENV]:token}},
      antigravity:{servers:{[DYNAMIC_CONFIG_MCP_NAME]:{definition:{serverUrl:url,headers:{Authorization:`Bearer ${token}`}},tools}}}, // i18n-ignore: protocol header
      release,
    };
  }
  private source(projectId:string,conversationId:string,messageId:string):Source|null {
    return this.d.db.prepare(`SELECT u.id,u.content,u.author FROM chat_messages u JOIN chat_messages a ON a.conversation_id=u.conversation_id
      WHERE u.conversation_id=? AND a.id=? AND u.role='user' AND u.kind='message' AND u.status='done' AND u.agent_id IS NULL
        AND u.invited_by IS NULL AND u.task_id IS NULL AND u.round IS NULL AND u.rowid<a.rowid
        AND NOT EXISTS (SELECT 1 FROM chat_messages newer WHERE newer.conversation_id=u.conversation_id AND newer.role='user' AND newer.rowid>u.rowid AND newer.rowid<a.rowid)
        AND EXISTS (SELECT 1 FROM events e WHERE e.project_id=? AND e.type='chat.message_posted'
          AND json_extract(e.payload,'$.conversationId')=u.conversation_id AND json_extract(e.payload,'$.userMessageId')=u.id
          AND json_extract(e.payload,'$.messageId')=a.id AND json_extract(e.payload,'$.agentId') IS a.agent_id)
      ORDER BY u.rowid DESC LIMIT 1`).get(conversationId,messageId,projectId) as Source|undefined ?? null;
  }
  private active(ctx:DynamicConfigContext,provider=true):boolean {
    if(!this.d.db.isOpen) return false;
    const row=this.d.db.prepare(`SELECT m.agent_id,m.author,m.provider,m.round,c.agent_id AS conversation_agent,g.active,g.system,p.settings FROM chat_messages m
      JOIN chat_conversations c ON c.id=m.conversation_id JOIN projects p ON p.id=c.project_id LEFT JOIN agents g ON g.id=m.agent_id
      WHERE m.id=? AND c.id=? AND c.project_id=? AND p.status='active' AND m.role='assistant' AND m.kind='message' AND m.status='running'
        AND m.invited_by IS NULL AND m.task_id IS NULL`).get(ctx.messageId,ctx.conversationId,ctx.projectId) as {agent_id:string|null;author:string;provider:string;round:string|null;conversation_agent:string|null;active:number|null;system:string|null;settings:string}|undefined;
    if(!row||(provider&&row.provider!==ctx.provider)||row.conversation_agent!==row.agent_id||(row.agent_id!==ctx.agentId&&!(row.agent_id===null&&ctx.cortex&&row.author==='Cortex'))||(row.agent_id&&row.active!==1)) return false;
    try {
      if(row.round !== null) return false;
      const inactive=(JSON.parse(row.settings) as {inactiveAgentIds?:string[]}).inactiveAgentIds;
      if(!row.system&&inactive?.includes(ctx.agentId)) return false;
      if(this.d.projectLead.get(ctx.projectId).policy.revision!==ctx.projectLeadRevision) return false;
      return sourceHash(this.source(ctx.projectId,ctx.conversationId,ctx.messageId))===ctx.sourceHash;
    } catch { return false; }
  }
  /** The designated, available project lead acting under its current autonomous mandate: its changes apply. */
  private mandate(ctx:DynamicConfigContext):boolean {
    const lead=this.d.projectLead.get(ctx.projectId);
    return ctx.autonomy==='autonomous'&&lead.policy.autonomy==='autonomous'&&lead.available&&lead.policy.agentId===ctx.agentId&&lead.policy.revision===ctx.projectLeadRevision;
  }
  /** Without the mandate: the Dynamic change, checked as the write checks it, goes on the reply; one that changes nothing does not. */
  private proposeDynamic(ctx:DynamicConfigContext,input:DynamicWorkflowUpdate,reset:boolean):object {
    const {current,settings}=this.d.settings.preview(ctx.projectId,input);
    if(JSON.stringify(settings)===JSON.stringify(current.settings)) return {...current,effectiveFor:'future_tasks'};
    return proposed(proposeSettings(this.d.db,ctx.messageId,{dynamic:{reset,expectedRevision:input.expectedRevision,reason:input.reason,before:current.settings,after:settings}}));
  }
  private valid(session:Session):boolean {
    if(session.expires<=this.now()||session.signal?.aborted||!this.active(session.ctx)){session.release();return false;} return true;
  }
  contextFor(token:string):DynamicConfigContext|null {const session=this.sessions.get(token);return session&&this.valid(session)?session.ctx:null;}
  private session(ctx:DynamicConfigContext):Session {const session=[...this.sessions.values()].find(value=>value.ctx===ctx);if(!session||!this.valid(session))throw unauthorized();return session;}
  async call(ctx:DynamicConfigContext,name:string,input:unknown):Promise<object> {
    this.session(ctx);
    if(!record(input)||JSON.stringify(input).length>24_000) throw invalid();
    if (name === 'get_board_settings' || name === 'update_board_settings') {
      if (!this.d.boardSettings) throw invalidBoard();
      if (name === 'get_board_settings') {
        if (Object.keys(input).length) throw invalidBoard();
        return this.d.boardSettings().get(ctx.projectId);
      }
      const parsed = boardUpdateSchema.safeParse(input);
      if (!parsed.success || !Object.keys(parsed.data).length) throw invalidBoard();
      return transaction(this.d.db, () => {
        this.session(ctx);
        const board = this.d.boardSettings!();
        if (this.mandate(ctx)) return board.save(ctx.projectId, parsed.data, `agent:${ctx.agentId}`);
        const view = board.get(ctx.projectId);
        const keys = Object.keys(parsed.data) as Array<keyof BoardSwitches>;
        if (keys.every((key) => view.options[key] === parsed.data[key])) return view;
        return proposed(proposeSettings(this.d.db, ctx.messageId, { board: { changes: parsed.data, before: Object.fromEntries(keys.map((key) => [key, view.options[key]])) } }));
      });
    }
    if(name==='get_dynamic_workflow'){if(Object.keys(input).length)throw invalid();return this.d.settings.get(ctx.projectId);}
    if(name==='update_dynamic_workflow'){
      const parsed=dynamicUpdateSchema.safeParse(input);if(!parsed.success)throw invalid();
      return transaction(this.d.db,()=>{this.session(ctx);return this.mandate(ctx)?this.d.settings.update(ctx.projectId,parsed.data,`agent:${ctx.agentId}`):this.proposeDynamic(ctx,parsed.data,false);});
    }
    if(name==='reset_dynamic_workflow'){
      const parsed=dynamicResetSchema.safeParse(input);if(!parsed.success)throw invalid();
      return transaction(this.d.db,()=>{this.session(ctx);return this.mandate(ctx)?this.d.settings.reset(ctx.projectId,parsed.data,`agent:${ctx.agentId}`):this.proposeDynamic(ctx,{...parsed.data,patch:structuredClone(DEFAULT_DYNAMIC_SETTINGS)},true);});
    }
    throw invalid();
  }
  async handle(ctx:DynamicConfigContext,body:unknown):Promise<JsonRpcResponse|null> {
    this.session(ctx);
    if(!record(body)||body.jsonrpc!=='2.0'||typeof body.method!=='string')return {jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid Request'}}; // i18n-ignore: protocol text
    const id=typeof body.id==='string'||typeof body.id==='number'?body.id:null;
    if(body.id===undefined&&body.method.startsWith('notifications/'))return null;
    const params=record(body.params)?body.params:{};
    if(body.method==='initialize'){const versions=['2024-11-05','2025-03-26','2025-06-18','2025-11-25'];return {jsonrpc:'2.0',id,result:{protocolVersion:versions.includes(String(params.protocolVersion))?params.protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:DYNAMIC_CONFIG_MCP_NAME,version:'1.0.0'}}};}
    if(body.method==='ping')return {jsonrpc:'2.0',id,result:{}};
    if(body.method==='tools/list')return {jsonrpc:'2.0',id,result:{tools:dynamicConfigTools(Boolean(this.d.boardSettings))}};
    if(body.method==='tools/call'){
      try{const result=await this.call(ctx,typeof params.name==='string'?params.name:'',params.arguments??{});return {jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result}};}
      catch(error){return {jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:error instanceof DomainError?error.message:m.srv_dynamic_failed()}]}};}
    }
    return {jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}}; // i18n-ignore: protocol text
  }
}
