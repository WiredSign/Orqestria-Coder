---
name: vue-components-typescript
description: Use when designing, implementing or reviewing Vue Single-File Components (SFCs), script setup macros (defineProps, defineEmits, defineModel, defineSlots, defineExpose), TypeScript prop and event contracts, parent-child data flow, template refs, or scoped provide/inject communication.
license: MIT
metadata:
  source: [https://github.com/vuejs-ai/skills/blob/main/skills/vue-best-practices/references/sfc.md, https://github.com/vuejs-ai/skills/blob/main/skills/vue-best-practices/references/component-data-flow.md, https://github.com/antfu/skills/blob/main/skills/vue/references/script-setup-macros.md]
---
# Vue Components & TypeScript

Build components with clear responsibilities, explicit TypeScript contracts, and predictable one-way data flow.

## 1. Component boundaries and `<script setup lang="ts">`
- Give each component one clear responsibility; split a component when it mixes unrelated concerns or grows hard to scan.
- Follow the project's SFC block ordering (`<script setup lang="ts">`, `<template>`, `<style scoped>`).
- Use **type-based declarations** for macros unless runtime checks are required:
  - **Props**: `const props = defineProps<{ user: User; status?: Status }>()`
  - **Defaults**: in Vue 3.5+, use reactive props destructuring (`const { status = 'idle' } = defineProps<Props>()`). In Vue 3.3–3.4, use `withDefaults(defineProps<Props>(), { status: 'idle' })` with factory functions for array/object defaults.
  - **Emits**: use Vue 3.3+ tuple syntax: `const emit = defineEmits<{ save: [payload: SaveInput]; cancel: [] }>()`.
  - **Two-way binding**: in Vue 3.4+, prefer `const model = defineModel<string>({ required: true })` (or named `defineModel<boolean>('open')`) over manual `modelValue` + `update:modelValue`.
  - **Generic components & slots**: use `<script setup lang="ts" generic="T extends Item">` with `defineSlots<{ default(props: { item: T }): any }>()` for typed lists, tables or selects.

## 2. Props Down, Events Up (never mutate props)
- Treat props as **read-only snapshots owned by the parent**. Never mutate a prop or a nested property of an object/array prop inside a child (`props.user.name = ...` or `props.items.push(...)`).
- When a child edits an initial value locally (such as a draft in a dialog), initialize a local `ref` (`const draft = ref(structuredClone(props.initialItem))`), reset it deliberately when the dialog opens or the source record changes, and emit the committed value on save.
- When passing a destructured reactive prop into a watcher or composable in Vue 3.5+, wrap it in a getter `() => id`.

## 3. Slots, `provide`/`inject` and template refs
- Prefer slots and scoped slots over deep configuration prop arrays when callers customize markup or item rendering.
- When state crosses 3+ levels of closely coupled components (tabs, accordions, form groups), use `provide` and `inject` typed with an exported `InjectionKey<T>`, providing `readonly(state)` alongside explicit mutation functions.
- Use `useTemplateRef<HTMLInputElement>('inputEl')` in Vue 3.5+ (or `ref<HTMLInputElement | null>(null)` in Vue <=3.4) and expose imperative child methods sparingly via `defineExpose({ focus })`.
- Never use unstable `:key` values (`index`, `Math.random()`) on lists whose order, filtering or items can change; always key by a stable unique ID (`item.id`).

## Before you finish
- [ ] Props, emits, models and slots are strictly typed with no unjustified `any` or unchecked type assertions.
- [ ] No direct mutation of props or nested prop objects/arrays.
- [ ] Lists use stable unique `:key`s, never array index on reorderable or filterable items.
- [ ] Semantic HTML, accessible labels, keyboard navigation and visible focus follow the accepted UI design.
