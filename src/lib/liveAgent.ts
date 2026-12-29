import policy from "./liveActions.json";
import { create } from "zustand";
import type { LLMProviderType, TranscriptSegment } from "./types";

export type AgentMode = "assistant" | "autonomous";
export type AgentPermission = "inherit" | "ask" | "review" | "full";
export interface AgentCapabilities {
  assistant: AgentPermission[];
  autonomous: AgentPermission[];
  inherited: AgentPermission | null;
  sandboxSetupRequired?: boolean;
}

export interface AgentRequest {
  meetingId: string;
  provider: LLMProviderType;
  mode: AgentMode;
  permission: AgentPermission;
  folder: string | null;
}

// A working folder can change the harness policy. Keep it with the choice,
// but never carry a meeting id, voice activation or one-time approvals over.
export type AgentPreference = Pick<AgentRequest, "mode" | "permission" | "folder">;

export function readAgentPreference(value: unknown): AgentPreference | null {
  if (!value || typeof value !== "object") return null;
  const { mode, permission, folder } = value as Partial<AgentPreference>;
  if (mode !== "assistant" && mode !== "autonomous") return null;
  if (permission !== "inherit" && permission !== "ask" && permission !== "review" && permission !== "full") return null;
  if (folder !== null && (typeof folder !== "string" || !folder.trim())) return null;
  return { mode, permission, folder };
}

export interface LiveAccess {
  request: AgentRequest;
  voice: boolean;
}

// The active request belongs exclusively to the current meeting.
interface AccessCheck {
  request: AgentRequest;
  selected?: string;
  allowed: Promise<boolean>;
}

export const useLiveAgent = create<{ access: LiveAccess | null; check?: AccessCheck }>(() => ({ access: null }));

/** Live requests and capture controls use the same policy as Rust's
 * manager::tier_for and live_agent::Request::tier. */
export function liveTier(action: string, agent?: AgentRequest): "fast_model" | "deep_model" {
  const deep = agent ? policy.deepAgents.includes(agent.mode) : policy.deepActions.includes(action);
  return deep ? "deep_model" : "fast_model";
}

export function liveImageTier(access: LiveAccess | null = useLiveAgent.getState().access) {
  return liveTier("AskQuestion", access?.request);
}

export function targetsAnswer(action: string) {
  return policy.answerActions.includes(action);
}

/** Manual continuations may reuse the displayed turn, including its original frames. */
export function usesDisplayedContext(action: string) {
  return targetsAnswer(action) || policy.continuationActions.includes(action);
}

export function useLiveImageTier() {
  return useLiveAgent((s) => liveImageTier(s.access));
}

export function requestForAction(action: string): AgentRequest | undefined {
  if (!policy.agentActions.includes(action)) return;
  return useLiveAgent.getState().access?.request;
}

/** A voice command must be a new final microphone line, never loopback or an interim hypothesis. */
export function voiceTask(line: TranscriptSegment): string | undefined {
  if (line.speaker !== "User" || !line.is_final || line.pending_text) return;
  return /^(?:las\s*x|лас\s*икс|nex\s*q|некс\s*кью)[\s,:;.!?—、，-]+(.+)$/iu.exec(line.text.trim())?.[1]?.trim() || undefined;
}
