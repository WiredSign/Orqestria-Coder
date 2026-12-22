import { afterEach, expect, it, vi } from 'vitest';
import { openDocument, renderKnowledgePage } from '../app/knowledge';
import type { OrqestriaClient } from '../src/client/api';
const fixture = (id: string, purpose: string) => ({ id, projectId:'reliability', canonicalKey:id, docType:'note',title:id,status:'approved',currentVersion:1,humanProtected:false,workItemId:null,createdAt:'2026-11-08',updatedAt:'2026-11-08', reliability:{purpose,freshness:'unknown',sources:[],scope:{kind:'project'},owner:'knowledge',verifiedAt:null,verifiedBy:null,changedSources:[]} });
function setup(doc = fixture('Reference', 'reference')) {
  const root=document.createElement('div'); document.body.append(root);
  const client={ knowledge:vi.fn(async()=>[fixture('History','observation'),doc]), knowledgeGraph:vi.fn(async()=>({documents:0,nodes:[],edges:[]})), document:vi.fn(async()=>({document:doc,reliability:doc.reliability,revisions:[],proposals:[]})), registerKnowledgeSource:vi.fn(async()=>({document:doc})), documentDevelopments:vi.fn(async()=>null) };
  const deps={client:client as unknown as OrqestriaClient,projectId:'reliability',openWorkItem:vi.fn(),openConversation:vi.fn(),openAgent:vi.fn()}; return {root,deps,client};
}
afterEach(()=>document.body.replaceChildren());
it('puts references first, separates freshness from approval and filters history using a labelled select',async()=>{
  const {root,deps}=setup(); await renderKnowledgePage(root,deps);
  expect([...root.querySelectorAll('.kb-title')].map(n=>n.textContent)).toEqual(['Reference','History']);
  expect(root.textContent).toContain('Freshness unknown'); expect(root.textContent).toContain('Approved');
  const filter=root.querySelector<HTMLSelectElement>('[data-knowledge-purpose]')!; expect(filter.getAttribute('aria-label')).toBeTruthy();
  filter.value='history';filter.dispatchEvent(new Event('change'));await new Promise(r=>setTimeout(r,0));
  expect([...root.querySelectorAll('.kb-title')].map(n=>n.textContent)).toEqual(['History']);
});
it('shows source ownership and refresh instead of a second editor',async()=>{
  const doc=fixture('Contract','reference'); Object.assign(doc.reliability,{verifiedAt:'2026-11-08T00:00:00Z',owner:'repository',sources:[{kind:'repository',path:'docs/contract.md',commit:'a'.repeat(40),blob:'b'.repeat(40)}]});
  const {root,deps}=setup(doc);openDocument('reliability','Contract');await renderKnowledgePage(root,deps);
  expect(root.textContent).toContain('docs/contract.md');
  expect(root.textContent).not.toContain('[object ');
  expect([...root.querySelectorAll('button')].some(b=>b.textContent==='Edit')).toBe(false);
  expect([...root.querySelectorAll('button')].some(b=>b.textContent?.includes('Refresh from repository'))).toBe(true);
});
it('opens a requested historical revision without offering an editor for it',async()=>{
 const {root,deps,client}=setup();client.document.mockResolvedValueOnce({document:fixture('Reference','reference'),reliability:fixture('Reference','reference').reliability,revisions:[{id:'v2',version:2,content:'CURRENT',contentHash:'two',provenance:{},createdAt:'2026-11-08'},{id:'v1',version:1,content:'HISTORICAL SOURCE',contentHash:'one',provenance:{},createdAt:'2026-11-07'}],proposals:[]} as never);
 openDocument('reliability','Reference',1);await renderKnowledgePage(root,deps);
 expect(client.document).toHaveBeenCalledWith('Reference',1);
 expect(root.querySelector('[role="tabpanel"]')!.textContent).toContain('HISTORICAL SOURCE');
 expect(root.querySelector('[role="tabpanel"]')!.textContent).not.toContain('CURRENT');
 expect([...root.querySelectorAll('button')].some(b=>b.textContent==='Edit')).toBe(false);
});
it('shows the current lifecycle and authority of logged decisions with an exact successor source',async()=>{
 const {root,deps,client}=setup();client.document.mockResolvedValueOnce({document:fixture('Decisions','decision_record'),revisions:[],proposals:[],decisions:[{id:'old',documentId:'Decisions',documentVersion:5,choice:'Two editors',why:'Old rule',authority:'person',lifecycle:'superseded',currentLifecycle:'superseded',version:2,successors:[{id:'new',documentId:'new-log',documentVersion:7,choice:'Three editors'}]}]} as never);
 openDocument('reliability','Decisions');await renderKnowledgePage(root,deps);
 expect(root.textContent).toContain('Superseded');expect(root.textContent).toContain('Person');
 expect(root.querySelector('a[href="#/knowledge/doc/new-log/v/7"]')).not.toBeNull();
});
