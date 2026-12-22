/** A project-bound draft. Changing the active project cannot retarget an in-flight save. */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type DynamicSettings, type DynamicWorkflowState, type OrqestriaClient } from '../../src/client/api';
import { h, icon } from '../../src/dom';

let panelCount=0;

export class DynamicSettingsPanel {
  private readonly fieldPrefix=`dynamic-limit-${++panelCount}`;
  readonly projectId:string;
  private readonly client:OrqestriaClient;
  private state:DynamicWorkflowState|null=null;
  private draft:DynamicSettings|null=null;
  private host:HTMLElement|null=null;
  private form:HTMLFormElement|null=null;
  private loading=false;
  private error:string|null=null;
  private status='';
  saving=false;
  onChange:()=>void=()=>undefined;
  constructor(client:OrqestriaClient,projectId:string){this.client=client;this.projectId=projectId;}
  get busy():boolean{return this.saving||this.loading;}
  get dirty():boolean{return !!this.draft&&JSON.stringify(this.draft)!==JSON.stringify(this.state?.settings);}
  mount(host:HTMLElement):void{host.dataset.projectId=this.projectId;if(this.host!==host||!host.childNodes.length){this.host=host;this.render();}if(!this.dirty&&!this.loading)void this.reload();}
  discardLocal():void{this.draft=this.state?structuredClone(this.state.settings):null;this.error=null;this.status='';this.render();this.onChange();}
  async reload():Promise<void>{
    if(this.loading||this.saving)return;this.loading=true;this.error=null;this.render();this.onChange();
    try{this.state=await this.client.dynamicWorkflow(this.projectId);this.draft=structuredClone(this.state.settings);this.status='';}
    catch(error){this.error=error instanceof ApiError?error.message:String(error);}
    finally{this.loading=false;this.render();this.onChange();}
  }
  async save(reset=false):Promise<void>{
    if(!this.state||!this.draft||this.busy)return;
    if(!reset&&!this.form?.reportValidity()){this.error=m.dynamic_invalid();this.render();return;}
    const revision=this.state.revision;const patch=structuredClone(this.draft);
    this.saving=true;this.error=null;this.render();this.onChange();
    try{
      this.state=reset?await this.client.resetDynamicWorkflow(this.projectId,{expectedRevision:revision,reason:m.dynamic_reset_reason()})
        :await this.client.updateDynamicWorkflow(this.projectId,{expectedRevision:revision,patch,reason:m.dynamic_save_reason()});
      this.draft=structuredClone(this.state.settings);this.status=m.dynamic_saved();
    }catch(error){this.error=error instanceof ApiError?error.message:String(error);}
    finally{this.saving=false;this.render();this.onChange();}
  }
  private render():void{
    const host=this.host;if(!host)return;
    const error=this.error?h('div',{class:'cai-error',role:'alert'},this.error):null;
    const reload=h('button',{type:'button',class:'cai-button cai-button--small'},m.workflow_reload());reload.disabled=this.loading||this.saving;reload.onclick=()=>void this.reload();
    if(!this.state||!this.draft){host.replaceChildren(h('p',{},this.loading?m.dynamic_loading():m.dynamic_name()),...(error?[error,reload]:[]));return;}
    const save=h('button',{type:'button',class:'cai-button cai-button--dark cai-button--small'},icon('bx-save'),m.workflow_save());save.disabled=this.busy||!this.dirty;save.onclick=()=>void this.save();
    const changed=()=>{this.status='';save.disabled=this.busy||!this.dirty;this.onChange();};
    const d=this.draft,b=this.state.bounds;
    const rules=h('textarea',{name:'ownRules',rows:7,maxlength:b.ownRules.maxLength,'aria-label':m.dynamic_own_rules()});rules.value=d.ownRules;rules.oninput=()=>{d.ownRules=rules.value;changed();};
    let closeHelp=()=>undefined as void;
    const field=(name:string,label:string,explanation:string,value:number,min:number,max:number,step:number,update:(value:number)=>void)=>{
      const id=`${this.fieldPrefix}-${name}`,helpId=`${id}-help`;
      const input=h('input',{id,type:'number',name,min,max,step,required:true,'aria-label':label,'aria-describedby':helpId});input.value=String(value);
      input.oninput=()=>{update(input.valueAsNumber);changed();};
      const bubble=h('span',{id:helpId,class:'dynamic-help__bubble',role:'tooltip',hidden:true},explanation);
      const help=h('button',{type:'button',class:'dynamic-help__button','data-limit-help':name,'aria-label':m.dynamic_limit_help({name:label}),'aria-describedby':helpId,'aria-controls':helpId,'aria-expanded':'false'},icon('bx-info-circle'));
      const wrap=h('span',{class:'dynamic-help'},help,bubble);
      const heading=h('div',{class:'dynamic-field__label'},h('label',{for:id},label),wrap);
      let pinned=false,hovered=false;
      const close=()=>{bubble.hidden=true;help.setAttribute('aria-expanded','false');pinned=false;};
      const open=()=>{
        if(!bubble.hidden)return;
        closeHelp();closeHelp=close;bubble.hidden=false;help.setAttribute('aria-expanded','true');
        bubble.dataset.placement=heading.getBoundingClientRect().top>=bubble.offsetHeight+8?'above':'below';
      };
      // Keep the explanation under the pointer and keyboard focus; no document listeners survive a redraw.
      wrap.onpointerenter=()=>{hovered=true;open();};
      wrap.onpointerleave=()=>{hovered=false;if(!pinned&&document.activeElement!==help)close();};
      help.onfocus=open;
      help.onblur=()=>{pinned=false;if(!hovered)close();};
      help.onclick=()=>{if(pinned){close();return;}help.focus({preventScroll:true});open();pinned=true;};
      help.onkeydown=event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}};
      return h('div',{class:'dynamic-field'},heading,input);
    };
    const reset=h('button',{type:'button',class:'cai-button cai-button--small'},m.dynamic_reset());reset.disabled=this.busy;reset.onclick=()=>void this.save(true);
    const fields=h('fieldset',{disabled:this.busy,class:'dynamic-fields'},
      h('label',{class:'dynamic-field'},h('span',{},m.dynamic_own_rules()),rules),h('p',{class:'dynamic-hint'},m.dynamic_rules_hint()),
      h('h3',{},m.dynamic_limits()),h('div',{class:'dynamic-limits'},
        field('maxRoundsPerQuestion',m.dynamic_rounds(),m.dynamic_rounds_hint(),d.maxRoundsPerQuestion,b.maxRoundsPerQuestion.min,b.maxRoundsPerQuestion.max,1,v=>d.maxRoundsPerQuestion=v),
        field('consults-light',m.dynamic_consults_light(),m.dynamic_consults_light_hint(),d.consultsByWeight.light,b.consultsByWeight.min,b.consultsByWeight.max,1,v=>d.consultsByWeight.light=v),
        field('consults-normal',m.dynamic_consults_normal(),m.dynamic_consults_normal_hint(),d.consultsByWeight.normal,b.consultsByWeight.min,b.consultsByWeight.max,1,v=>d.consultsByWeight.normal=v),
        field('consults-heavy',m.dynamic_consults_heavy(),m.dynamic_consults_heavy_hint(),d.consultsByWeight.heavy,b.consultsByWeight.min,b.consultsByWeight.max,1,v=>d.consultsByWeight.heavy=v),
        field('reserveShare',m.dynamic_reserve(),m.dynamic_reserve_hint(),d.reserveShare*100,b.reserveShare.min*100,b.reserveShare.max*100,1,v=>d.reserveShare=v/100)));
    this.form=h('form',{class:'dynamic-form'},fields);this.form.onsubmit=e=>{e.preventDefault();void this.save();};
    host.replaceChildren(renderSummary(this.state),
      this.form,h('div',{class:'dynamic-actions'},save,reset,reload),...(error?[error]:[]),h('p',{role:'status','aria-live':'polite'},this.status));
  }
}

/** The main path stays separate from optional consultation and blocker recovery. */
function renderSummary(state:DynamicWorkflowState):HTMLElement {
  const number=new Intl.NumberFormat(getLocale());
  const step=(index:number,title:string,body:string)=>h('li',{class:'dynamic-flow__step'},
    h('span',{class:'dynamic-flow__number','aria-hidden':'true'},number.format(index)),
    h('div',{},h('h3',{},title),h('p',{},body)));
  const support=(title:string,body:string)=>h('div',{},h('dt',{},title),h('dd',{},body));
  return h('section',{class:'dynamic-summary'},h('h2',{},m.dynamic_how()),
    h('ol',{class:'dynamic-flow',role:'list'},
      step(1,m.dynamic_plan_title(),m.dynamic_plan_body()),
      step(2,m.dynamic_build_title(),m.dynamic_build_body()),
      step(3,m.dynamic_check_title(),m.dynamic_check_body()),
      step(4,m.dynamic_done_title(),m.dynamic_done_body())),
    h('dl',{class:'dynamic-support'},
      support(m.dynamic_consult_title(),m.dynamic_consult_body({rounds:number.format(state.settings.maxRoundsPerQuestion)})),
      support(m.dynamic_blocked_title(),m.dynamic_blocked_body())),
    h('p',{class:'dynamic-future'},icon('bx-info-circle'),m.dynamic_future()),
    h('details',{class:'dynamic-details'},h('summary',{},m.dynamic_details()),
      h('ul',{class:'dynamic-details__rules'},
        h('li',{},m.dynamic_detail_experts()),h('li',{},m.dynamic_detail_decisions()),
        h('li',{},m.dynamic_detail_approval()),h('li',{},m.dynamic_detail_existing())),
      h('div',{class:'dynamic-details__meta'},
        h('span',{},m.dynamic_active_contracts({count:number.format(state.activeContracts.length)})),
        h('span',{},m.dynamic_revision({revision:number.format(state.revision)})))));
}
