import { m } from '@orqestria/i18n';

// Curated from catalog/projectFoundationDefinitions.ts and gameFoundationDefinitions.ts.
// These start discussions; they do not select a repository or promise installed agents.
export function projectIntakeIdeas() {
  return [
    { id: 'crm', icon: 'bx-group', label: m.intake_idea_crm(), prompt: m.intake_idea_crm_prompt() },
    { id: 'erp', icon: 'bx-buildings', label: m.intake_idea_erp(), prompt: m.intake_idea_erp_prompt() },
    { id: 'platformer', icon: 'bx-joystick', label: m.intake_idea_platformer(), prompt: m.intake_idea_platformer_prompt() },
    { id: 'game3d', icon: 'bx-cube', label: m.intake_idea_game3d(), prompt: m.intake_idea_game3d_prompt() },
    { id: 'mobile', icon: 'bx-mobile-alt', label: m.intake_idea_mobile(), prompt: m.intake_idea_mobile_prompt() },
    { id: 'business', icon: 'bx-briefcase', label: m.intake_idea_business(), prompt: m.intake_idea_business_prompt() },
    { id: 'inventory', icon: 'bx-package', label: m.intake_idea_inventory(), prompt: m.intake_idea_inventory_prompt() },
    { id: 'booking', icon: 'bx-calendar', label: m.intake_idea_booking(), prompt: m.intake_idea_booking_prompt() },
    { id: 'shop', icon: 'bx-store', label: m.intake_idea_shop(), prompt: m.intake_idea_shop_prompt() },
    { id: 'learning', icon: 'bx-book-open', label: m.intake_idea_learning(), prompt: m.intake_idea_learning_prompt() },
    { id: 'projects', icon: 'bx-task', label: m.intake_idea_projects(), prompt: m.intake_idea_projects_prompt() },
    { id: 'support', icon: 'bx-support', label: m.intake_idea_support(), prompt: m.intake_idea_support_prompt() },
    { id: 'documents', icon: 'bx-file', label: m.intake_idea_documents(), prompt: m.intake_idea_documents_prompt() },
    { id: 'portal', icon: 'bx-window', label: m.intake_idea_portal(), prompt: m.intake_idea_portal_prompt() },
  ];
}
