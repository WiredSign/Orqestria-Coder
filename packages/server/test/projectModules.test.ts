import { expect, it } from 'vitest';
import { extractAppTopology } from '../src/appTopology.ts';
import { parseProjectComponents } from '../src/security.ts';
const run = (files: Record<string,string>, sources: Record<string,string>) => extractAppTopology(Object.entries(files).map(([path,content])=>({path,content})),parseProjectComponents,Object.entries(sources).map(([path,content])=>({path,content})));
const linked = (t: ReturnType<typeof run>, a: string,b: string) => t.edges.some(e=>t.nodes.find(n=>n.id===e.from)?.source===a && t.nodes.find(n=>n.id===e.to)?.source===b);
it('maps modules without a framework or manifest, resolves imports but not string/comment lookalikes',()=>{
 const t=run({}, {'src/main.ts':"import {run} from './jobs'; run(); // import './fake'\nconst secret=\"import './fake'\";",'src/jobs.ts':'export function run() {}','src/fake.ts':''});
 expect(t.nodes.filter(n=>n.kind==='module')).toHaveLength(3);
 expect(linked(t,'src/main.ts','src/jobs.ts')).toBe(true);
 expect(linked(t,'src/main.ts','src/fake.ts')).toBe(false);
});
it.each([
 ['Python','app/main.py','from .store import load','app/store.py','def load(): pass'],
 ['PHP','src/Controller.php','<?php namespace App; use Data\\Store;','src/Store.php','<?php namespace Data; class Store {}'],
 ['Java','src/Main.java','package web; import data.Store;','src/Store.java','package data; public class Store {}'],
 ['C#','Web/Main.cs','using Data; class Main {}','Data/Store.cs','namespace Data; class Store {}'],
 ['Ruby','lib/main.rb',"require_relative 'store'",'lib/store.rb','class Store; end'],
 ['C++','src/main.cpp','#include "store.h"','src/store.h','class Store {};'],
 ['Rust','src/lib.rs','mod store;','src/store.rs','pub struct Store;'],
 ['Kotlin','src/Main.kt','package web\nimport data.Store','src/Store.kt','package data\nclass Store'],
])('maps %s local modules',(_lang,a,body,b,target)=>{
 const t=run({}, {[a]:body,[b]:target}); expect(linked(t,a,b)).toBe(true);
});
it('maps declared .NET project references without treating unrelated projects as dependencies',()=>{
 const t=run({'Web/Web.csproj':'<Project><ItemGroup><ProjectReference Include="../Data/Data.csproj" /></ItemGroup></Project>','Data/Data.csproj':'<Project />','Other/Other.csproj':'<Project />'},{});
 expect(linked(t,'Web/Web.csproj','Data/Data.csproj')).toBe(true);
 expect(linked(t,'Web/Web.csproj','Other/Other.csproj')).toBe(false);
});
it('maps npm workspace and composer local package dependencies without executing configs',()=>{
 for(const [name,a,b] of [
 ['package.json','{"name":"api","dependencies":{"shared":"workspace:*"}}','{"name":"shared"}'],
 ['composer.json','{"name":"app/api","require":{"app/shared":"*"}}','{"name":"app/shared"}'],
 ]) { const t=run({[`api/${name}`]:a!,[`shared/${name}`]:b!},{}); expect(linked(t,`api/${name}`,`shared/${name}`)).toBe(true); }
});
it('maps Go module-local imports and Cargo path dependencies',()=>{
 const go=run({'go.mod':'module example.com/shop\n\ngo 1.23'}, {'cmd/main.go':'package main\nimport "example.com/shop/store"','store/store.go':'package store'});
 expect(linked(go,'cmd/main.go','store/store.go')).toBe(true);
 const rust=run({'api/Cargo.toml':'[package]\nname="api"\n[dependencies]\nstore = { path = "../store" }','store/Cargo.toml':'[package]\nname="store"'},{});
 expect(linked(rust,'api/Cargo.toml','store/Cargo.toml')).toBe(true);
});
it('does not guess ambiguous file extensions or conditional project references',()=>{
 const t=run({'a/a.csproj':'<Project><ItemGroup Condition="x"><ProjectReference Include="../b/b.csproj" /></ItemGroup></Project>','b/b.csproj':'<Project />'}, {'main.ts':"import './store'",'store.ts':'','store.js':''});
 expect(linked(t,'main.ts','store.ts')).toBe(false);
 expect(linked(t,'a/a.csproj','b/b.csproj')).toBe(false);
 expect(t.issues.length).toBeGreaterThan(0);
});
it('resolves Python imported submodules and ordinary imports used by real router assemblies',()=>{
 const t=run({'backend/pyproject.toml':'[project]\nname="api"'}, {
 'backend/app/api/main.py':'from app.api.routes import items, users\nimport app.core.config',
 'backend/app/api/routes/items.py':'', 'backend/app/api/routes/users.py':'','backend/app/core/config.py':''});
 for(const p of ['backend/app/api/routes/items.py','backend/app/api/routes/users.py','backend/app/core/config.py']) expect(linked(t,'backend/app/api/main.py',p)).toBe(true);
});
it('does not connect C# namespaces across unrelated projects without a project reference',()=>{
 const t=run({'a/a.csproj':'<Project />','b/b.csproj':'<Project />'}, {'a/Main.cs':'using Data; class Main {}','b/Store.cs':'namespace Data; class Store {}'});
 expect(linked(t,'a/Main.cs','b/Store.cs')).toBe(false);
});
it('does not treat Go runtime strings following an import block as imports',()=>{
 const t=run({'go.mod':'module example.com/shop'}, {'main.go':'package main\nimport ("fmt")\nfunc main() { fmt.Println("example.com/shop/store") }','store/store.go':'package store'});
 expect(linked(t,'main.go','store/store.go')).toBe(false);
});
