import { beforeEach, describe, expect, it, vi } from 'vitest';
import { leaveCatalogPage, renderCatalogPage } from '../app/catalog';
import { m } from '@orqestria/i18n';
import type { CatalogPreview, OrqestriaClient } from '../src/client/api';
const preview: CatalogPreview = {previewId: 'preview-1', package: {id:'example', version:'1.0.0',kind:'project',root:'p',name:'Example',description:'<script>bad</script>',readme:'Read this',requirements:['Node']}, counts:{projects:1,files:1},files:[{entityId:'p',path:'README.md',bytes:10,executable:false}],warnings:[],installed:false};
function mock() { return {catalogLibrary:vi.fn().mockResolvedValue({teams:[],installations:[]}), agents:vi.fn().mockResolvedValue([{id:'a',name:'Alice'}]),skills:vi.fn().mockResolvedValue([{id:'s',name:'Skill'}]),workflows:vi.fn().mockResolvedValue([{id:'database-id',key:'workflow-key',name:'Workflow'}]),projects:vi.fn().mockResolvedValue([{id:'p',name:'Project'}]),catalogPreview:vi.fn().mockResolvedValue(structuredClone(preview)),catalogExport:vi.fn().mockResolvedValue({}),catalogTeam:vi.fn().mockResolvedValue({id:'t',name:'My team',description:'',agentIds:['a']}),catalogAssignTeam:vi.fn().mockResolvedValue({}),catalogInstall:vi.fn().mockResolvedValue({id:'r',origin:'example',version:'1.0.0',kind:'project',installedAt:new Date().toISOString()})}; }
const settle = () => new Promise(resolve => setTimeout(resolve,0));
function openExport(root: HTMLElement) {
 root.querySelector<HTMLButtonElement>('[role=tab][data-catalog-view=export]')!.click();
 return root.querySelector<HTMLFormElement>('#catalog-panel-export form')!;
}
describe('catalog', () => {
 let root: HTMLElement;
 beforeEach(() => {leaveCatalogPage();root=document.createElement('main');document.body.replaceChildren(root);});
 it('keeps a newer approval open when an older catalog load fails late', async () => {
 const oldClient=mock();let rejectOld!:(reason:Error)=>void;
 oldClient.catalogLibrary.mockImplementationOnce(()=>new Promise((_resolve,reject)=>{rejectOld=reject;}));
 const oldRender=renderCatalogPage(root,{client:oldClient as unknown as OrqestriaClient,route:'#/catalog?package=old&version=1.0.0'});
 await settle();
 const current=mock();await renderCatalogPage(root,{client:current as unknown as OrqestriaClient,route:'#/catalog?package=current&version=1.0.0'});
 const dialog=root.querySelector('dialog');expect(dialog).not.toBeNull();
 rejectOld(new Error('late load failure'));await oldRender;
 expect(root.querySelector('dialog')).toBe(dialog);expect(dialog?.isConnected).toBe(true);
 expect(current.catalogInstall).not.toHaveBeenCalled();
 });
 it('shows online browsing first and preserves export drafts while switching catalog views',async () => {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 const tabs=[...root.querySelectorAll<HTMLButtonElement>('[role=tab]')];
 expect(tabs.map(tab=>tab.dataset.catalogView)).toEqual(['browse','install','library','export']);
 const panel=(view:string)=>root.querySelector<HTMLElement>(`#catalog-panel-${view}`)!;
 const select=(view:string)=>tabs.find(tab=>tab.dataset.catalogView===view)!.click();
 expect(panel('browse').hidden).toBe(false);expect(panel('install').hidden).toBe(true);expect(panel('library').hidden).toBe(true);expect(panel('export').hidden).toBe(true);
 for(const tab of tabs){expect(tab.getAttribute('aria-controls')).toBe(panel(tab.dataset.catalogView!).id);expect(panel(tab.dataset.catalogView!).getAttribute('role')).toBe('tabpanel');}
 for(const selector of ['.catalog-remote-details','.catalog-export-details','.catalog-team-create'])expect(root.querySelector<HTMLDetailsElement>(selector)?.open).toBe(false);
 select('export');expect(panel('install').hidden).toBe(true);expect(panel('export').hidden).toBe(false);
 const nameLabel=[...panel('export').querySelectorAll('label')].find(label=>label.textContent===m.catalog_name())!;
 const name=root.querySelector<HTMLInputElement>(`#${nameLabel.htmlFor}`)!;name.value='My draft package';name.dispatchEvent(new Event('input',{bubbles:true}));
 select('library');expect(panel('library').hidden).toBe(false);expect(panel('export').hidden).toBe(true);
 expect([...panel('library').querySelectorAll('h2')].map(heading=>heading.textContent)).toEqual(expect.arrayContaining([m.catalog_teams(),m.catalog_templates(),m.catalog_receipts()]));
 select('export');expect(panel('export').hidden).toBe(false);expect(name.isConnected).toBe(true);expect(name.value).toBe('My draft package');
 expect(client.catalogExport).not.toHaveBeenCalled();expect(client.catalogInstall).not.toHaveBeenCalled();expect(client.catalogLibrary).toHaveBeenCalledTimes(1);
 });
 it('supports keyboard catalog navigation with one selected tab and one tab stop',async () => {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 const tabs=[...root.querySelectorAll<HTMLButtonElement>('[role=tab]')];expect(tabs).toHaveLength(4);tabs[0]!.focus();
 const selected=(index:number)=>{tabs.forEach((tab,i)=>{expect(tab.getAttribute('aria-selected')).toBe(String(i===index));expect(tab.tabIndex).toBe(i===index?0:-1);expect(root.querySelector<HTMLElement>(`#${tab.getAttribute('aria-controls')}`)!.hidden).toBe(i!==index);});expect(document.activeElement).toBe(tabs[index]);};
 selected(0);
 for(const [key,index] of [['ArrowRight',1],['ArrowRight',2],['ArrowRight',3],['ArrowRight',0],['ArrowLeft',3],['Home',0],['End',3]] as const){document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));selected(index);}
 });
 it('opens a cancellable approval dialog with package counts and a selectable destination before installing',async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'team'},counts:{agents:2,skills:1,teams:1}});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0',activeProjectId:'p'});
 const dialog=root.querySelector<HTMLDialogElement>('dialog')!;expect(dialog?.open).toBe(true);
 expect(dialog.textContent).toContain('Example');expect(dialog.textContent).toContain('1.0.0');
 expect([...dialog.querySelectorAll('.catalog-counts dd')].map(el=>el.textContent)).toEqual(['2','1','1']);
 const destination=dialog.querySelector<HTMLSelectElement>('select')!;expect(destination.value).toBe('p');expect([...destination.options].map(o=>o.value)).toEqual(['','p']);
 expect(client.catalogInstall).not.toHaveBeenCalled();
 dialog.querySelector<HTMLButtonElement>('button[data-catalog-dismiss]')!.click();expect(root.querySelector('dialog')).toBeNull();expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it('submits the selected existing project only after confirmation',async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'team'},counts:{agents:2,skills:1,teams:1}});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const dialog=root.querySelector('dialog')!;const destination=dialog.querySelector('select')!;destination.value='p';destination.dispatchEvent(new Event('change'));
 const confirm=dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!;confirm.checked=true;confirm.dispatchEvent(new Event('change'));
 confirm.closest('form')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 expect(client.catalogInstall).toHaveBeenCalledWith({previewId:'preview-1',confirm:true,projectId:'p'});
 });
 it.each(['skill','agent','team','workflow'] as const)('shows installed %s content without offering another installation or project destination',async kind => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind},installed:true});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0',activeProjectId:'p'});
 const dialog=root.querySelector<HTMLDialogElement>('dialog')!;expect(dialog.open).toBe(true);
 expect(dialog.textContent).toContain(m.catalog_installed());
 expect(dialog.querySelector('form,input[type=checkbox],select,button[type=submit]')).toBeNull();
 expect(client.catalogInstall).not.toHaveBeenCalled();
 dialog.querySelector<HTMLButtonElement>('button[data-catalog-dismiss]')!.click();
 expect(root.querySelector('dialog')).toBeNull();expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it.each(['team','project'] as const)('omits requirements from the %s approval while retaining confirmation for new content',async kind => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind,requirements:['UNIQUE REQUIREMENT TO OMIT']}});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const dialog=root.querySelector('dialog')!;
 expect(dialog.textContent).not.toContain(m.catalog_requirements_heading());
 expect(dialog.textContent).not.toContain('UNIQUE REQUIREMENT TO OMIT');
 const confirm=dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!;
 const install=dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
 expect(confirm.checked).toBe(false);expect(install.disabled).toBe(true);
 confirm.closest('form')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it('summarizes only nonzero entity counts rather than file totals or byte sizes',async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'team'},counts:{agents:2,skills:1,teams:1,workflows:0,projects:0,files:7,bytes:32000}});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const counts=Object.fromEntries([...root.querySelectorAll('dialog .catalog-counts dt')].map(label=>[label.textContent,label.nextElementSibling?.textContent]));
 expect(counts).toEqual({[m.catalog_agents()]:'2',[m.catalog_skills()]:'1',[m.catalog_count_teams()]:'1'});
 expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it('keeps versions short in saved templates and installation history while retaining the exact build',async () => {
 const client=mock(), version='1.2.3-rc.1+37450ced3b6ac5e0471f54b7';
 client.catalogLibrary.mockResolvedValue({teams:[],templates:[{id:'template-1',package:{...preview.package,version}}],installations:[{id:'receipt-1',origin:'example',version,kind:'project',installedAt:'2026-10-31T10:00:00Z'}]});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 root.querySelector<HTMLButtonElement>('[data-catalog-view=library]')!.click();
 const library=root.querySelector('#catalog-panel-library')!;
 expect(library.textContent).not.toContain('+37450ced3b6ac5e0471f54b7');
 const versions=[...library.querySelectorAll(`[title="${version}"]`)];
 expect(versions).toHaveLength(2);expect(versions.map(node=>node.textContent)).toEqual(['1.2.3-rc.1','1.2.3-rc.1']);
 expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it('keeps the complete package identity and exact build version in collapsed package details',async () => {
 const client=mock();const id='orqestria-team-specialized-crm',version='1.2.3-rc.1+build.77';
 client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,id,version,kind:'team'}});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:`#/catalog?package=${id}&version=${encodeURIComponent(version)}`});
 const dialog=root.querySelector('dialog')!;const details=dialog.querySelector<HTMLDetailsElement>('.catalog-package-details')!;
 expect(details.open).toBe(false);expect(details.textContent).toContain(id);expect(details.textContent).toContain(version);
 const overview=dialog.cloneNode(true) as HTMLElement;overview.querySelector('.catalog-package-details')!.remove();
 expect(overview.textContent).not.toContain(id);expect(overview.textContent).not.toContain(version);
 expect(client.catalogPreview).toHaveBeenCalledWith({slug:id,version});expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it('installs a workflow-only package without a project destination even when a project is active',async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'workflow'},counts:{agents:0,skills:0,teams:0,workflows:1,projects:0,files:0,bytes:0}});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0',activeProjectId:'p'});
 const dialog=root.querySelector('dialog')!;expect(dialog.querySelector('select')).toBeNull();
 const confirm=dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!;expect(confirm.checked).toBe(false);
 expect(client.catalogInstall).not.toHaveBeenCalled();confirm.checked=true;confirm.dispatchEvent(new Event('change'));
 confirm.closest('form')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 expect(client.catalogInstall).toHaveBeenCalledWith({previewId:'preview-1',confirm:true});
 });
 it('does not resurrect a cancelled pending deep-link preview',async () => {
 const client=mock();let resolvePreview!:(value:CatalogPreview)=>void;client.catalogPreview.mockImplementation(()=>new Promise(resolve=>{resolvePreview=resolve;}));
 const rendering=renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});await settle();
 const dialog=root.querySelector<HTMLDialogElement>('dialog')!;expect(dialog?.open).toBe(true);dialog.dispatchEvent(new Event('cancel',{cancelable:true}));
 resolvePreview(structuredClone(preview));await rendering;expect(root.querySelector('dialog')).toBeNull();expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it('releases the catalog immediately when cancelling a preview that has not returned',async () => {
 const client=mock();let resolvePreview!:(value:CatalogPreview)=>void;client.catalogPreview.mockImplementationOnce(()=>new Promise(resolve=>{resolvePreview=resolve;}));
 const rendering=renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});await settle();
 root.querySelector<HTMLDialogElement>('dialog')!.dispatchEvent(new Event('cancel',{cancelable:true}));await settle();
 const button=[...root.querySelectorAll('button')].find(b=>b.textContent===m.catalog_preview())!;expect(button.disabled).toBe(false);
 button.closest('form')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogPreview).toHaveBeenCalledTimes(2);expect(root.querySelector('dialog')?.textContent).toContain('Example');
 resolvePreview(structuredClone(preview));await rendering;expect(root.querySelectorAll('dialog')).toHaveLength(1);
 });
 it('keeps preview errors visible in the approval dialog and retries without installing',async () => {
 const client=mock();client.catalogPreview.mockRejectedValueOnce(new Error('network unavailable'));
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const dialog=root.querySelector<HTMLDialogElement>('dialog')!;expect(dialog?.open).toBe(true);expect(dialog.querySelector('[role=alert]')?.textContent).toBe(m.catalog_error());
 dialog.querySelector<HTMLButtonElement>('button[data-catalog-retry]')!.click();await settle();expect(dialog.textContent).toContain('Example');expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it('allows closing a successful installation while library refresh is still pending',async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'team'},counts:{agents:2,skills:1,teams:1}});
 let refresh!:(value:{teams:never[];installations:never[]})=>void;client.catalogLibrary.mockResolvedValueOnce({teams:[],installations:[]}).mockImplementationOnce(()=>new Promise(resolve=>{refresh=resolve;}));
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const dialog=root.querySelector('dialog')!;const confirm=dialog.querySelector<HTMLInputElement>('input[type=checkbox]')!;confirm.checked=true;confirm.dispatchEvent(new Event('change'));confirm.closest('form')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 const dismiss=dialog.querySelector<HTMLButtonElement>('button[data-catalog-dismiss]')!;expect(dismiss.disabled).toBe(false);dismiss.click();expect(root.querySelector('dialog')).toBeNull();expect(client.catalogInstall).toHaveBeenCalledTimes(1);
 refresh({teams:[],installations:[]});await settle();
 });
 it('does not duplicate installation history when a confirmed fresh preview reuses a receipt and refresh fails',async () => {
 const client=mock();const receipt={id:'r',origin:'example',version:'1.0.0',kind:'team',installedAt:new Date().toISOString()};
 client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'team'},installed:false});client.catalogInstall.mockResolvedValue(receipt);client.catalogLibrary.mockResolvedValueOnce({teams:[],installations:[receipt]}).mockRejectedValue(new Error('read failed'));
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0',activeProjectId:'p'});
 const confirm=root.querySelector<HTMLInputElement>('dialog input[type=checkbox]')!;confirm.checked=true;confirm.dispatchEvent(new Event('change'));confirm.closest('form')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 const history=[...root.querySelectorAll('section')].find(s=>s.querySelector('h2')?.textContent===m.catalog_receipts())!;expect(history.querySelectorAll('article')).toHaveLength(1);
 expect(client.catalogInstall).toHaveBeenCalledTimes(1);expect(root.querySelector('dialog')?.textContent).toContain(m.catalog_refresh_failed());
 });
 it('offers all five exports and their existing local choices',async () => {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 const form=openExport(root);expect(form.querySelector('button')?.textContent).toBe(m.catalog_prepare_export());
 expect([...root.querySelectorAll('button')].every(button=>button.classList.contains('cai-button'))).toBe(true);
 const kind=form.querySelector('select')!;expect([...kind.options].map(o=>o.value)).toEqual(['skill','agent','team','workflow','project']);
 for(const [value,source] of [['skill','Skill'],['agent','Alice'],['workflow','Workflow'],['project','Project']] as const) {kind.value=value;kind.dispatchEvent(new Event('change'));expect(form.querySelectorAll('select')[1]!.textContent).toBe(source);}
 });
 it('persists named team memberships and assigns the saved team to an existing project',async () => {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 const panel=[...root.querySelectorAll('section')].find(s=>s.querySelector('h2')?.textContent===m.catalog_teams())!;
 const form=panel.querySelector('form')!;form.querySelector('input')!.value='My team';const member=form.querySelector<HTMLInputElement>('input[type=checkbox]')!;member.checked=true;
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogTeam).toHaveBeenCalledWith({name:'My team',description:'',agentIds:['a']});
 panel.querySelector('.catalog-team')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogAssignTeam).toHaveBeenCalledWith('t','p');
 });
 it('reads a local bundle file into a preview without installing it', async () => {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 const file=root.querySelector<HTMLInputElement>('input[type=file]')!;
 Object.defineProperty(file,'files',{value:[{size:20,text:async()=>JSON.stringify({format:'orqestria.bundle'})}]});
 file.dispatchEvent(new Event('change'));await settle();
 expect(client.catalogPreview).toHaveBeenCalledWith({bundle:{format:'orqestria.bundle'}});expect(client.catalogInstall).not.toHaveBeenCalled();expect(root.textContent).toContain('README.md');
 });
 it('exports only to a reviewable manifest before offering a manual download', async () => {
 const client=mock();vi.stubGlobal('URL',class extends URL {static override createObjectURL(){return 'blob:catalog';} static override revokeObjectURL(){}});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 const form=openExport(root);const fields=form.querySelectorAll<HTMLInputElement>('input[type=text]');fields[0]!.value='example';fields[2]!.value='Example';
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 expect(client.catalogExport).toHaveBeenCalled();
 const panel=root.querySelector<HTMLElement>('#catalog-panel-export')!;expect(panel.hidden).toBe(false);expect(panel.querySelector('.catalog-manifest')?.textContent).toContain('README.md');expect(panel.querySelector('a[download]')?.getAttribute('href')).toBe('blob:catalog');expect(root.querySelector('#catalog-panel-install a[download]')).toBeNull();expect(client.catalogInstall).not.toHaveBeenCalled();vi.unstubAllGlobals();
 });
 it('refreshes the installed named team and project choices immediately', async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'team'},counts:{agents:2,skills:1,teams:1}});
 client.catalogLibrary.mockResolvedValueOnce({teams:[],installations:[]}).mockResolvedValue({teams:[{id:'installed-team',name:'Installed team',description:'',agentIds:['a']}],installations:[]});
 client.projects.mockResolvedValueOnce([{id:'p',name:'Project'}]).mockResolvedValue([{id:'p',name:'Project'},{id:'new',name:'Installed project'}]);
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const button=[...root.querySelectorAll('button')].find(b=>b.textContent===m.catalog_install())!;const form=button.closest('form')!;const confirm=form.querySelector<HTMLInputElement>('input[type=checkbox]')!;confirm.checked=true;confirm.dispatchEvent(new Event('change'));form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 expect(root.textContent).toContain('Installed team');expect(root.textContent).toContain('Installed project');expect(client.catalogLibrary).toHaveBeenCalledTimes(2);
 });
 it('exports workflow keys for standalone and project choices', async () => {
 const client=mock();vi.stubGlobal('URL',class extends URL {static override createObjectURL(){return 'blob:workflow';} static override revokeObjectURL(){}});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});const form=openExport(root);const kind=form.querySelector('select')!;
 kind.value='workflow';kind.dispatchEvent(new Event('change'));form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogExport.mock.calls[0]![0]).toMatchObject({kind:'workflow',id:'workflow-key'});
 kind.value='project';kind.dispatchEvent(new Event('change'));const workflow=form.querySelector<HTMLInputElement>('input[value="workflow-key"]')!;workflow.checked=true;form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogExport.mock.calls[1]![0]).toMatchObject({kind:'project',workflowIds:['workflow-key']});leaveCatalogPage();vi.unstubAllGlobals();
 });
 it('keeps a committed installation locked and its receipt visible when refresh fails', async () => {
 const client=mock();client.catalogLibrary.mockResolvedValueOnce({teams:[],installations:[]}).mockRejectedValue(new Error('read failure'));
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const button=[...root.querySelectorAll('button')].find(b=>b.textContent===m.catalog_install())!;const form=button.closest('form')!;const confirm=form.querySelector<HTMLInputElement>('input[type=checkbox]')!;confirm.checked=true;confirm.dispatchEvent(new Event('change'));const fields=form.querySelectorAll<HTMLInputElement>('input[type=text]');fields[1]!.value='/tmp/new';form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 expect(button.disabled).toBe(true);expect(button.textContent).toBe(m.catalog_installed());expect(root.textContent).toContain(m.catalog_refresh_failed());expect(root.textContent).toContain('example');form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogInstall).toHaveBeenCalledTimes(1);
 });
 it('shows entity-qualified manifest sizes and permissions plus safe avatar bytes',async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),assets:[{entityId:'agent-a',mediaType:'image/png',base64:'aGVsbG8='},{entityId:'unsafe',mediaType:'image/svg+xml',base64:'aGVsbG8='}]});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 expect(root.querySelector('.catalog-manifest')?.textContent).toContain('p: README.md');expect(root.querySelector('.catalog-manifest')?.textContent).toContain(m.catalog_not_executable());expect(root.querySelectorAll('.catalog-assets img')).toHaveLength(1);expect(root.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=');
 });
 it('revokes retained export URLs when replaced and when leaving',async () => {
 const revoke=vi.fn();vi.stubGlobal('URL',class extends URL {static override createObjectURL(){return 'blob:retained';} static override revokeObjectURL(url:string){revoke(url);}});
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});const form=openExport(root);form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(revoke).not.toHaveBeenCalled();form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(revoke).toHaveBeenCalledTimes(1);leaveCatalogPage();expect(revoke).toHaveBeenCalledTimes(2);vi.unstubAllGlobals();
 });
 it('removes the previous download immediately while a replacement export is pending', async () => {
 const revoke=vi.fn();vi.stubGlobal('URL',class extends URL {static override createObjectURL(){return 'blob:export';} static override revokeObjectURL(url:string){revoke(url);}});
 try {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});const form=openExport(root);
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(root.querySelector('a[download]')).not.toBeNull();
 let resolveExport!:(bundle:unknown)=>void;client.catalogExport.mockImplementationOnce(()=>new Promise(resolve=>{resolveExport=resolve;}));
 form.dispatchEvent(new Event('submit',{cancelable:true}));expect(root.querySelector('a[download]')).toBeNull();expect(revoke).toHaveBeenCalledWith('blob:export');
 resolveExport({});await settle();expect(root.querySelector('a[download]')).not.toBeNull();
 } finally {leaveCatalogPage();vi.unstubAllGlobals();}
 });
 it('invalidates downloads on export changes and does not resurrect an outdated pending result', async () => {
 const revoke=vi.fn();vi.stubGlobal('URL',class extends URL {static override createObjectURL(){return 'blob:export';} static override revokeObjectURL(url:string){revoke(url);}});
 try {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});const form=openExport(root);
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();const kind=form.querySelector('select')!;kind.value='project';kind.dispatchEvent(new Event('change',{bubbles:true}));expect(root.querySelector('a[download]')).toBeNull();expect(revoke).toHaveBeenCalledWith('blob:export');
 let resolveExport!:(bundle:unknown)=>void;client.catalogExport.mockImplementationOnce(()=>new Promise(resolve=>{resolveExport=resolve;}));
 form.dispatchEvent(new Event('submit',{cancelable:true}));const name=form.querySelector<HTMLInputElement>('input[type=text]')!;name.value='changed';name.dispatchEvent(new Event('input',{bubbles:true}));resolveExport({});await settle();
 expect(root.querySelector('a[download]')).toBeNull();expect(client.catalogPreview).toHaveBeenCalledTimes(1);
 } finally {leaveCatalogPage();vi.unstubAllGlobals();}
 });
 it('associates every field with an explicit text-only label',async () => {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 const fields=[...root.querySelectorAll('.catalog-field')];expect(fields.length).toBeGreaterThan(10);
 for(const field of fields){const label=field.querySelector('label')!;const control=field.querySelector<HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement>('input,select,textarea')!;expect(label.htmlFor).toBe(control.id);expect(control.labels?.length).toBe(1);expect(label.querySelector('select,input,textarea')).toBeNull();}
 const typeLabel=[...root.querySelectorAll('label')].find(label=>label.textContent===m.catalog_kind())!;
 expect(root.querySelector(`#${typeLabel.htmlFor}`)?.tagName).toBe('SELECT');expect(typeLabel.textContent).toBe(m.catalog_kind());
 });
 it('remote deep link only previews and requires confirmation plus new project destination',async () => {
 const client=mock();await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 expect(client.catalogPreview).toHaveBeenCalledWith({slug:'example',version:'1.0.0'});expect(client.catalogInstall).not.toHaveBeenCalled();expect(root.querySelector('script')).toBeNull();expect(root.textContent).toContain('<script>bad</script>');
 const button=[...root.querySelectorAll('button')].find(b=>b.textContent===m.catalog_install())!;expect(button.disabled).toBe(true);
 const form=button.closest('form')!;const confirm=form.querySelector<HTMLInputElement>('input[type=checkbox]')!;confirm.checked=true;confirm.dispatchEvent(new Event('change'));expect(button.disabled).toBe(false);
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogInstall).not.toHaveBeenCalled();
 const fields=form.querySelectorAll<HTMLInputElement>('input[type=text]');fields[0]!.value='New project';fields[1]!.value='/tmp/catalog-parent';
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogInstall).toHaveBeenCalledWith({previewId:'preview-1',confirm:true,project:{name:'New project',parentPath:'/tmp/catalog-parent'}});expect(button.disabled).toBe(true);
 });
 it('previews a retained installed template and requires a destination plus fresh confirmation for every new project', async () => {
 const client=mock();client.catalogLibrary.mockResolvedValue({teams:[],installations:[],templates:[{id:'saved-template',package:preview.package}]});
 client.catalogPreview.mockResolvedValue({...structuredClone(preview),installed:true});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient});
 const panel=[...root.querySelectorAll('section')].find(s=>s.querySelector('h2')?.textContent===m.catalog_templates())!;
 expect(panel.textContent).toContain('Example');expect(panel.textContent).toContain('example · 1.0.0');
 for (const name of ['First project','Second project']) {
 panel.querySelector('button')!.click();await settle();expect(client.catalogPreview).toHaveBeenLastCalledWith({templateId:'saved-template'});
 const button=[...root.querySelectorAll('button')].find(b=>b.textContent===m.catalog_install())!;const form=button.closest('form')!;
 expect(button.disabled).toBe(true);const fields=form.querySelectorAll<HTMLInputElement>('input[type=text]');fields[0]!.value=name;fields[1]!.value='/tmp/templates';
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogInstall).toHaveBeenCalledTimes(name==='First project'?0:1);
 const confirm=form.querySelector<HTMLInputElement>('input[type=checkbox]')!;confirm.checked=true;confirm.dispatchEvent(new Event('change'));expect(button.disabled).toBe(false);
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();expect(client.catalogInstall).toHaveBeenLastCalledWith({previewId:'preview-1',confirm:true,project:{name,parentPath:'/tmp/templates'}});expect(button.disabled).toBe(true);
 }
 expect(client.catalogInstall).toHaveBeenCalledTimes(2);
 });
 it('keeps skill trust attention visible for installed content without offering reinstallation', async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'skill'},existing:{installed:1,total:1,attention:1},installed:true});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const dialog=root.querySelector('dialog')!;
 expect(dialog.textContent).toContain(m.catalog_installed());
 expect([...dialog.querySelectorAll('[role=note]')].some(note=>note.textContent===m.catalog_existing_attention())).toBe(true);
 expect(dialog.querySelector('form,input[type=checkbox],select,button[type=submit]')).toBeNull();
 expect(client.catalogInstall).not.toHaveBeenCalled();
 });
 it('explains partial reuse while still requiring a fresh installation confirmation', async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),package:{...preview.package,kind:'team'},existing:{installed:7,total:9},installed:false});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 expect(root.querySelector('.catalog-existing')?.textContent).toBe(m.catalog_existing_partial({installed:'7',total:'9'}));
 const button=[...root.querySelectorAll('button')].find(b=>b.textContent===m.catalog_install())!;
 expect(button.disabled).toBe(true);expect(client.catalogInstall).not.toHaveBeenCalled();
 const form=button.closest('form')!;const confirm=form.querySelector<HTMLInputElement>('input[type=checkbox]')!;
 confirm.checked=true;confirm.dispatchEvent(new Event('change'));expect(button.disabled).toBe(false);
 form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 expect(client.catalogInstall).toHaveBeenCalledWith({previewId:'preview-1',confirm:true});
 });
 it('refreshes retained templates after the initial project installation', async () => {
 const client=mock();client.catalogLibrary.mockResolvedValueOnce({teams:[],installations:[],templates:[]}).mockResolvedValue({teams:[],installations:[],templates:[{id:'saved-template',package:preview.package}]});
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const button=[...root.querySelectorAll('button')].find(b=>b.textContent===m.catalog_install())!;const form=button.closest('form')!;
 const confirm=form.querySelector<HTMLInputElement>('input[type=checkbox]')!;confirm.checked=true;confirm.dispatchEvent(new Event('change'));form.querySelectorAll<HTMLInputElement>('input[type=text]')[1]!.value='/tmp/first';form.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
 const panel=[...root.querySelectorAll('section')].find(s=>s.querySelector('h2')?.textContent===m.catalog_templates())!;expect(panel.textContent).toContain('Example');expect(panel.querySelector('button')?.textContent).toBe(m.catalog_template_preview());
 });
});


it('installs a verified first-party catalog package without a review checkbox, including after changing destination', async () => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),source:'catalog',package:{...preview.package,kind:'team'},counts:{agents:2,skills:1}});
 const root=document.createElement('main');document.body.replaceChildren(root);
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0'});
 const dialog=root.querySelector('dialog')!;
 expect(dialog.querySelector('input[type=checkbox]')).toBeNull();
 const button=dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
 expect(button.disabled).toBe(false);expect(client.catalogInstall).not.toHaveBeenCalled();
 const destination=dialog.querySelector('select')!;destination.value='p';destination.dispatchEvent(new Event('change'));
 expect(button.disabled).toBe(false);
 button.click();await settle();
 expect(client.catalogInstall).toHaveBeenCalledWith({previewId:'preview-1',confirm:true,projectId:'p'});
 expect(button.disabled).toBe(true);
 leaveCatalogPage();
});

it.each([true, false])('adds an installed team without reinstalling (active project: %s)', async hasActiveProject => {
 const client=mock();client.catalogPreview.mockResolvedValue({...structuredClone(preview),installed:true,package:{...preview.package,kind:'team'},counts:{agents:6,skills:7,teams:1}});
 const root=document.createElement('main');document.body.replaceChildren(root);
 await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?package=example&version=1.0.0',activeProjectId:hasActiveProject ? 'p' : null});
 const dialog=root.querySelector('dialog')!;
 const destination=dialog.querySelector<HTMLSelectElement>('select');
 expect(destination).not.toBeNull();expect(destination!.value).toBe(hasActiveProject ? 'p' : '');
 expect(dialog.querySelector('input[type=checkbox]')).toBeNull();
 const submit=dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
 if (!hasActiveProject) {
   expect(submit.disabled).toBe(true);
   dialog.querySelector('form')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
   expect(client.catalogInstall).not.toHaveBeenCalled();
   destination!.value='p';destination!.dispatchEvent(new Event('change'));
 }
 expect(submit.disabled).toBe(false);submit.click();await settle();
 expect(client.catalogInstall).toHaveBeenCalledWith({previewId:'preview-1',confirm:true,projectId:'p'});
 expect(submit.disabled).toBe(true);
 leaveCatalogPage();
});
