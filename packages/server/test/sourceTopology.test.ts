import { describe, expect, it } from 'vitest';
import { extractAppTopology } from '../src/appTopology.ts';
import { parseProjectComponents } from '../src/security.ts';

import { sourceFixtures as cases } from './fixtures/sourceTopologyFixtures.ts';

function extract(fixture: typeof cases[number]) {
  return extractAppTopology([{path: fixture.manifest[0]!, content: fixture.manifest[1]!}], parseProjectComponents,
    Object.entries(fixture.files).map(([path, content]) => ({path, content})));
}
describe('source-backed application layers', () => {
  for (const fixture of cases) it(`discovers ${fixture.framework} endpoints, logic, persistence and source references`, () => {
    const t = extract(fixture);
    const code = t.nodes.filter(n => n.source?.match(/:\d+$/));
    expect(code.map(n => n.kind)).toEqual(expect.arrayContaining(['endpoint', 'controller', 'logic', 'repository', 'model']));
    expect(code.every(n => n.parentId && n.tech === fixture.framework)).toBe(true);
    const has = (from: string, to: string) => t.edges.some(e => code.some(n => n.id === e.from && n.kind === from) && code.some(n => n.id === e.to && n.kind === to));
    expect(has('endpoint', 'controller')).toBe(true);
    expect(has('controller', 'logic')).toBe(true);
    expect(has('logic', 'repository')).toBe(true);
    expect(has('repository', 'model')).toBe(true);
    expect(JSON.stringify(t)).not.toContain('return ');
  });
  it('ignores comments, string literals, test/generated sources and ambiguous references', () => {
    const t = extractAppTopology([{path:'package.json', content:'{"dependencies":{"express":"4.0.0"}}'}], parseProjectComponents, [
      {path:'src/main.ts', content:`import express from 'express'; const app = express(); // app.get('/fake', FakeController.list);\nconst secret = "class SecretService {}"; app.get('/real', DuplicateController.list);`},
      {path:'src/a.ts', content:'export class DuplicateController {}'},
      {path:'src/b.ts', content:'export class DuplicateController {}'},
      {path:'tests/fake.ts', content:'class TestController {}'},
      {path:'node_modules/fake.ts', content:'class DependencyService {}'},
    ]);
    expect(t.nodes.filter(n => n.kind === 'endpoint')).toHaveLength(1);
    expect(JSON.stringify(t)).not.toMatch(/FakeController|SecretService|TestController|DependencyService/);
    expect(t.edges.some(e => t.nodes.find(n => n.id === e.to)?.name === 'DuplicateController')).toBe(false);
  });
  it('keeps monorepo symbols local to their owning service', () => {
    const t = extractAppTopology(['a','b'].map(dir => ({path:`${dir}/package.json`,content:'{"dependencies":{"express":"4.0.0"}}'})), parseProjectComponents, [
      {path:'a/OrderController.ts',content:'export class OrderController { run() { return OrderService.run(); } }'},
      {path:'b/OrderService.ts',content:'export class OrderService {}'},
    ]);
    expect(t.edges.some(e => e.from.includes('code:') && e.to.includes('code:'))).toBe(false);
  });
});

it('supports mixed Laravel/JS roots and imported router aliases', () => {
  const t = extractAppTopology([
    {path:'composer.json',content:'{"require":{"laravel/framework":"12.0.0"}}'},
    {path:'package.json',content:'{"dependencies":{"hono":"4.0.0"}}'},
  ], parseProjectComponents, [
    {path:'routes/api.php',content:"<?php Route::get('/php', fn()=>1);"},
    {path:'src/index.ts',content:"import { Hono as Web } from 'hono'; const app = new Web(); app.get('/js', c=>c.text('ok'));"},
  ]);
  expect(t.nodes.filter(n=>n.kind==='endpoint').map(n=>n.tech).sort()).toEqual(['Hono','Laravel']);
});

it('recognizes .NET minimal APIs, EF data access and conventional model roles without assigning a database', () => {
  const t = extractAppTopology([{path:'Shop.csproj',content:'<Project Sdk="Microsoft.NET.Sdk.Web" />'}],parseProjectComponents,[
    {path:'Program.cs',content:'using Microsoft.AspNetCore.Builder; app.MapGet("/orders", (OrderContext db) => db.Orders.ToList());'},
    {path:'Data/OrderContext.cs',content:'using Microsoft.EntityFrameworkCore; public class OrderContext : DbContext { public DbSet<Order> Orders {get;set;} }'},
    {path:'Models/Order.cs',content:'public class Order { public int Id {get;set;} }'},
  ]);
  expect(t.nodes.some(n=>n.kind==='endpoint')).toBe(true);
  expect(t.nodes.some(n=>n.kind==='repository' && n.name==='OrderContext')).toBe(true);
  expect(t.nodes.some(n=>n.kind==='model' && n.name==='Order' && n.evidence==='inferred')).toBe(true);
  expect(t.nodes.some(n=>n.kind==='database')).toBe(false);
});

it('does not detect frameworks solely from manifest scripts or descriptions', () => {
  const t = extractAppTopology([{path:'package.json',content:'{"description":"express", "scripts":{"hint":"hono"}}'}],parseProjectComponents,[
    {path:'src/demo.ts',content:"const app = express(); app.get('/fake',handler); class ExampleService {}"},
  ]);
  expect(t.nodes.some(n=>n.id.includes('/code:'))).toBe(false);
});

it('resolves aliased relative imports and chooses the imported symbol when names collide', () => {
  const t = extractAppTopology([{path:'package.json',content:'{"dependencies":{"express":"4.0.0"}}'}],parseProjectComponents,[
    {path:'src/OrderController.ts',content:"import { randomUUID } from 'node:crypto'; import { OrderService as Orders } from './billing/OrderService'; export class OrderController { run() {return Orders.run();} }"},
    {path:'src/billing/OrderService.ts',content:'export class OrderService {}'},
    {path:'src/shipping/OrderService.ts',content:'export class OrderService {}'},
  ]);
  const controller=t.nodes.find(n=>n.name==='OrderController')!;
  const edges=t.edges.filter(e=>e.from===controller.id);
  expect(edges).toHaveLength(1);
  expect(t.nodes.find(n=>n.id===edges[0]!.to)?.source).toBe('src/billing/OrderService.ts:1');
});

it('bounds code analysis and does not expose strings or commented route declarations', () => {
  const t=extractAppTopology([{path:'requirements.txt',content:'fastapi==0.115.0'}],parseProjectComponents,[
    {path:'app/huge.py',content:'x'.repeat(128001)},
    {path:'app/main.py',content:`from fastapi import FastAPI\napp=FastAPI()\n"""\n@app.get('/fake')\ndef secret_handler(): pass\n"""\n@app.get('/real')\ndef real_handler():\n    secret='NEVER-PERSIST-THIS'\n    return secret`},
  ]);
  expect(t.nodes.filter(n=>n.kind==='endpoint')).toHaveLength(1);
  expect(t.issues).toContainEqual({source:'app/huge.py',code:'limit'});
  expect(JSON.stringify(t)).not.toMatch(/NEVER-PERSIST|secret_handler/);
});

it('limits source symbols per service without losing the coverage warning', () => {
  const t=extractAppTopology([{path:'package.json',content:'{"dependencies":{"express":"4.0.0"}}'}],parseProjectComponents,[
    {path:'src/services.ts',content:Array.from({length:240},(_,i)=>`export class Service${i}Service {}`).join('\n')},
  ]);
  expect(t.nodes.filter(n=>n.id.includes('/code:'))).toHaveLength(200);
  expect(t.issues).toContainEqual({source:'src/services.ts',code:'limit'});
});

it('does not turn Express setting reads, Django URL includes or Spring class prefixes into endpoints', () => {
  const fixtures = [
    {manifest:{path:'package.json',content:'{"dependencies":{"express":"4.0.0"}}'},source:{path:'src/main.ts',content:"import express from 'express'; const app=express(); const env=app.get('env'); app.get('/real',handler);"}},
    {manifest:{path:'requirements.txt',content:'Django==5.2.0'},source:{path:'shop/urls.py',content:"from django.urls import path, include\nurlpatterns=[path('shop/',include('shop.api')), path('real/',real)]"}},
    {manifest:{path:'pom.xml',content:'<project>org.springframework.boot</project>'},source:{path:'src/OrderController.java',content:'@RestController @RequestMapping("/orders") public class OrderController { @GetMapping public Object list() {return null;} }'}},
  ];
  for (const f of fixtures) {
    const t=extractAppTopology([f.manifest],parseProjectComponents,[f.source]);
    expect(t.nodes.filter(n=>n.kind==='endpoint')).toHaveLength(1);
  }
});

it('does not assign a previous FastAPI decorator to a later unrelated helper', () => {
  const t=extractAppTopology([{path:'requirements.txt',content:'fastapi==0.115.0'}],parseProjectComponents,[
    {path:'main.py',content:"from fastapi import FastAPI\napp=FastAPI()\n@app.get('/orders')\ndef orders():\n    return []\n\ndef helper():\n    return []"},
  ]);
  expect(t.nodes.some(n=>n.name==='helper' && n.kind==='controller')).toBe(false);
});

it('recognizes a workspace framework declared at the monorepo root without inventing a root service', () => {
  const t=extractAppTopology([
    {path:'package.json',content:'{"workspaces":["apps/*"],"dependencies":{"@nestjs/core":"11.0.0"}}'},
    {path:'apps/api/package.json',content:'{"name":"api"}'},
  ],parseProjectComponents,[
    {path:'apps/api/OrderController.ts',content:"import {Controller,Get} from '@nestjs/common'; @Controller('orders') export class OrderController { @Get() list(){return [];} }"},
  ]);
  expect(t.nodes.some(n=>n.kind==='endpoint' && n.parentId==='package:apps%2Fapi')).toBe(true);
  expect(t.nodes.some(n=>n.id==='package:.')).toBe(false);
});

it.each([
 ['.NET','Shop.csproj','<Project Sdk="Microsoft.NET.Sdk.Web" />','cs','services.AddScoped<IOrderService, OrderService>();','public interface IOrderService {}','public class OrderService : IOrderService {}'],
 ['Laravel','composer.json','{"require":{"laravel/framework":"12.0.0"}}','php','<?php $this->app->bind(IOrderService::class, OrderService::class);','<?php interface IOrderService {}','<?php class OrderService implements IOrderService {}'],
 ['NestJS','package.json','{"dependencies":{"@nestjs/core":"11.0.0"}}','ts','const providers=[{provide: IOrderService, useClass: OrderService}];','export interface IOrderService {}','export class OrderService implements IOrderService {}'],
])('captures explicit %s interface-to-implementation registrations',(_framework,manifest,content,ext,registration,contract,implementation)=>{
 const t=extractAppTopology([{path:manifest,content}],parseProjectComponents,[{path:`bootstrap.${ext}`,content:registration},{path:`services/IOrderService.${ext}`,content:contract},{path:`services/OrderService.${ext}`,content:implementation}]);
 const a=t.nodes.find(n=>n.name==='IOrderService')!,b=t.nodes.find(n=>n.name==='OrderService')!;
 expect(t.edges).toContainEqual(expect.objectContaining({from:a.id,to:b.id,kind:'reference',source:`bootstrap.${ext}:1`,evidence:'declared'}));
});
it('does not choose one implementation when a binding has multiple registrations',()=>{
 const t=extractAppTopology([{path:'Shop.csproj',content:'<Project />'}],parseProjectComponents,[
 {path:'Program.cs',content:'services.AddScoped<IOrderService, FirstService>(); services.AddScoped<IOrderService, SecondService>();'},
 {path:'Services.cs',content:'interface IOrderService {} class FirstService {} class SecondService {}'}]);
 const contract=t.nodes.find(n=>n.name==='IOrderService')!;
 expect(t.edges.some(e=>e.from===contract.id)).toBe(false);
 expect(t.issues).toContainEqual({source:'Program.cs',code:'unsupported'});
});
