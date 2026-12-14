/**
 * Growth v2 / P8: docelowy przepływ firmy (model; brak automatycznego wykonania).
 *
 *   DISCOVER → IDENTIFY → VERIFY → DEDUPLICATE → CLASSIFY_PRESENCE → LINKARO → TIDYROW_AUDIT → SCORE
 *   → RECOMMEND_SERVICE → PRICE → HUMAN_APPROVAL → OUTREACH
 *
 * Zasady:
 *  - przejścia tylko o jeden etap naprzód (albo do stanu końcowego REJECTED / ON_HOLD z powodem);
 *  - HUMAN_APPROVAL jest obowiązkowy i nie da się go pominąć: wejście do OUTREACH wymaga zapisanej decyzji człowieka
 *    (kto, kiedy), a decyzja nie może pochodzić od systemu;
 *  - OUTREACH oznacza tylko „dopuszczone do kontaktu” – wysyłka nadal zależy od auto_send i osobnych zabezpieczeń.
 */

export const PIPELINE_STAGES = [
  'DISCOVER',
  'IDENTIFY',
  'VERIFY',
  'DEDUPLICATE',
  'CLASSIFY_PRESENCE',
  'LINKARO',
  'TIDYROW_AUDIT',
  'SCORE',
  'RECOMMEND_SERVICE',
  'PRICE',
  'HUMAN_APPROVAL',
  'OUTREACH',
] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];
export type TerminalState = 'REJECTED' | 'ON_HOLD';

export interface Approval {
  approvedBy: string;
  approvedAt: string;
  note?: string;
}

export interface PipelineState {
  stage: PipelineStage | TerminalState;
  history: Array<{ from: PipelineStage | TerminalState; to: PipelineStage | TerminalState; at: string; actor: string; reason?: string }>;
  approval: Approval | null;
}

/** Aktorzy systemowi nie mogą zatwierdzać ani wejść do OUTREACH. */
const SYSTEM_ACTORS = /^(system|n8n|cron|worker|auto|bot)(:|$)/i;

export class PipelineError extends Error {}

export function initialState(): PipelineState {
  return { stage: 'DISCOVER', history: [], approval: null };
}

export function advance(state: PipelineState, to: PipelineStage | TerminalState, context: { actor: string; at: string; reason?: string; approval?: Approval }): PipelineState {
  if (state.stage === 'REJECTED') throw new PipelineError('firma odrzucona – brak dalszych przejść');
  if (to === 'REJECTED' || to === 'ON_HOLD') {
    if (!context.reason) throw new PipelineError(`${to} wymaga powodu`);
    return { ...state, stage: to, history: [...state.history, { from: state.stage, to, at: context.at, actor: context.actor, reason: context.reason }] };
  }
  if (state.stage === 'ON_HOLD') {
    const last = [...state.history].reverse().find((entry) => entry.to === 'ON_HOLD');
    if (!last || last.from !== to) throw new PipelineError('z ON_HOLD wolno wrócić tylko do etapu sprzed wstrzymania');
    return { ...state, stage: to, history: [...state.history, { from: 'ON_HOLD', to, at: context.at, actor: context.actor }] };
  }
  const current = PIPELINE_STAGES.indexOf(state.stage);
  const next = PIPELINE_STAGES.indexOf(to);
  if (next !== current + 1) throw new PipelineError(`niedozwolone przejście ${state.stage} → ${to}`);

  let approval = state.approval;
  if (state.stage === 'HUMAN_APPROVAL' && to === 'OUTREACH') {
    const given = context.approval;
    if (!given || !given.approvedBy.trim() || !given.approvedAt) throw new PipelineError('OUTREACH wymaga decyzji człowieka (approvedBy, approvedAt)');
    if (SYSTEM_ACTORS.test(given.approvedBy) || SYSTEM_ACTORS.test(context.actor)) throw new PipelineError('zatwierdzenie nie może pochodzić od systemu');
    approval = given;
  }
  return { stage: to, approval, history: [...state.history, { from: state.stage, to, at: context.at, actor: context.actor, reason: context.reason }] };
}

export function canContact(state: PipelineState): boolean {
  return state.stage === 'OUTREACH' && state.approval !== null;
}
