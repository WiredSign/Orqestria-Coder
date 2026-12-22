# GDD, System Decomposition & Change Propagation Templates

Adapted from `Donchitos/Claude-Code-Game-Studios` (`05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418`, MIT License).

## 1. Proportional Rigor Selection Matrix

| Rigor Tier | When to Use | Required Deliverables |
| :--- | :--- | :--- |
| **Minimal** | Game jam, 48h prototype, single-mechanic greybox | 1-page Design Brief: Core Fantasy, 30s Verb Loop, Win/Lose State, Input Map, 3–5 Tunable Constants |
| **Standard** | Vertical slice, indie production milestone, new core subsystem | Pillars + Loop Spec, System Decomposition Table, Per-System State/Formula Specs, Canonical Entity Registry |
| **Full** | Multi-system commercial production, live economy, cross-team milestone | Master GDD Index, Versioned System Specs, Economy Source/Sink Ledger, Progression Curves, Change Propagation Matrix |

## 2. Core Loop & Pillar Template

```markdown
### Design Pillars (3–5 max)
1. **[Pillar Name]**: [One sentence defining what the player feels and what design tradeoff always wins]
   - *Accept*: [What we build to support this pillar]
   - *Reject*: [What we explicitly cut when it conflicts with this pillar]

### Core Gameplay Loops
- **Micro Loop (second-to-second)**: Perceive -> Decide -> Act -> Immediate Feedback (audio/visual/haptic + state delta)
- **Meso Loop (minute-to-minute)**: Encounter/Challenge -> Resource/Position Management -> Short-Term Reward/Checkpoints
- **Macro Loop (session-to-session)**: Goal Selection -> Run/Chapter Execution -> Permanent/Meta Progression -> New Tactical Options
```

## 3. Per-System Specification Template

```markdown
## System: [System Name] (`sys_[slug]`)
- **Purpose**: [Single responsibility in the core loop]
- **Dependencies**:
  - *Reads from*: [e.g., Input, CharacterStats, Time]
  - *Emits events to*: [e.g., CombatLog, HUD, AudioBus, VFXSpawner]
- **State Machine**:
  - States: `Idle`, `Windup`, `Active`, `Recovery`, `Interrupted`, `Cooldown`
  - Allowed Transitions & Guards: [Table of From -> To -> Trigger -> Cancel window]
- **Formulas & Tunable Parameters**:
  | Parameter | ID | Default | Min–Max | Unit | Formula / Role |
  | :--- | :--- | :--- | :--- | :--- | :--- |
  | Base Stamina Cost | `stamina_cost_base` | `18` | `5–50` | points | `finalCost = base * weightMultiplier * (1 - efficiencyBonus)` |
- **Edge Cases & Failure Modes**:
  - Simultaneous input / frame-perfect cancel
  - Zero/negative resource boundary
  - Save/load mid-state behavior
  - Network latency / authority resolution (if multiplayer)
```

## 4. Canonical Entity Registry Checklist

Before handing a GDD or system spec to engineering, verify every shared identifier is registered in one canonical table or data schema:
- **Entity / Archetype IDs**: player classes, enemy archetypes, interactables, projectiles.
- **Resource & Currency IDs**: health, stamina, mana, soft/hard currencies, crafting materials, cap rules.
- **Status Effects & Tags**: stacking rule (`refresh`, `stack_intensity`, `stack_duration`, `ignore`), immunity tags, dispel category.
- **Collision & Interaction Layers**: physics layers, hitboxes/hurtboxes, line-of-sight blockers, navigation areas.

## 5. Design Change Propagation Checklist

When any parameter, state rule, or mechanic changes:
1. **Systems**: Which upstream systems feed this rule and which downstream systems consume its output?
2. **Code & Data**: Which data tables, ScriptableObjects/Resources, or config files hold the old schema?
3. **UI / HUD**: Does a bar, tooltip, damage number, or menu screen display this state?
4. **AI & Level Design**: Do enemy behavior trees, encounter budgets, or jump/traversal distances assume the old values?
5. **Audio & VFX**: Do telegraph timings, hit-stop frames, or adaptive music thresholds depend on the old durations?
6. **Tests & Balance**: Which unit/integration tests and economy simulations must be updated?
