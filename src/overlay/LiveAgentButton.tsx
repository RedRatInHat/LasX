import { useEffect, useLayoutEffect, useState } from "react";
import { Bot, Check, ChevronDown, FolderOpen, MessageSquare, PencilLine, X } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { useT } from "../i18n";
import { Button, Dialog, Select, Switch, Tooltip } from "../ui";
import { cn } from "../lib/utils";
import { cliAgentInfo, isCliAgent } from "../lib/cliAgents";
import { answerRunning, runYourAction } from "../lib/autoAnswer";
import { liveAgentCapabilities } from "../lib/ipc";
import { answerLiveAgentApproval, onLiveAgentApproval, onLiveAgentApprovalClosed, type LiveAgentApproval } from "../lib/events";
import { showMeetingOverlay } from "../lib/windows";
import {
  useLiveAgent, voiceTask,
  type AgentCapabilities, type AgentMode, type AgentPermission, type LiveAccess,
} from "../lib/liveAgent";
import type { LLMProviderType } from "../lib/types";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { useStreamStore } from "../stores/streamStore";
import { useTranscriptStore } from "../stores/transcriptStore";
import { showToast } from "../stores/toastStore";

type Mode = AgentMode | "interview";
const names = { interview: "Interview", assistant: "Assistant", autonomous: "Autonomous" };
const icons = { interview: MessageSquare, assistant: Bot, autonomous: PencilLine };

function useVoiceRequests(access: LiveAccess | null, online: boolean) {
  const t = useT("overlay");
  useEffect(() => {
    if (!access?.voice || !online) return;
    // A streaming engine can append many finals to one paragraph id. Remember
    // the confirmed prefix, not the interim hypothesis. Null consumes the first
    // confirmation of a phrase already in flight when consent was granted.
    const confirmed = new Map<string, string | null>();
    for (const line of useTranscriptStore.getState().segments) {
      if (line.speaker === "User") confirmed.set(line.id, line.is_final && !line.pending_text ? line.text : null);
    }
    return useTranscriptStore.subscribe((state, prev) => {
      if (state.segments === prev.segments || useLiveAgent.getState().access !== access) return;
      for (const line of state.segments) {
        if (line.speaker !== "User" || !line.is_final || line.pending_text) continue;
        const prefix = confirmed.get(line.id);
        // A temporary rollback to a shorter final must not replay a command
        // when the recognizer publishes its full paragraph again.
        if (prefix === line.text || (prefix && prefix.startsWith(line.text + " "))) continue;
        confirmed.set(line.id, line.text);
        // Edits and replacements only advance the baseline. Never scan an
        // arbitrary sentence for a wake word or replay the previous command.
        if (prefix === null || (prefix && !line.text.startsWith(prefix + " "))) continue;
        const question = voiceTask({ ...line, text: line.text.slice(prefix?.length ?? 0) });
        if (!question) continue;
        if (answerRunning()) {
          showToast(t("agent.busy"), "error");
          continue;
        }
        runYourAction("AskQuestion", question).catch(() => showToast(t("agent.failed"), "error"));
      }
    });
  }, [access, online, t]);
}

interface Props { meetingId: string; online: boolean; remember: boolean }

export function LiveAgentButton({ meetingId, online, remember }: Props) {
  const provider = useConfigStore((s) => s.llmProvider);
  const loaded = useConfigStore((s) => s._loaded);
  const access = useLiveAgent((s) => s.access);
  const [open, setOpen] = useState(false);
  const t = useT("overlay");
  const active = access?.request.meetingId === meetingId && access.request.provider === provider ? access : null;
  const selected = useMeetingStore((s) => s.assistModel?.provider === provider ? s.assistModel.selected : undefined);
  const config = useConfigStore((s) => isCliAgent(provider) ? s.cliAgentConfigs?.[provider] : undefined);
  const catalog = useConfigStore((s) => isCliAgent(provider) ? s.cliAgentModels?.[provider] : undefined);
  const [blocked, setBlocked] = useState(false);
  useVoiceRequests(active, online);
  useLayoutEffect(() => {
    setOpen(false);
    const saved = remember && isCliAgent(provider)
      ? useConfigStore.getState().liveAgentPreferences[provider] : undefined;
    if (saved) {
      // Bind before the first shortcut or automatic question. The backend checks
      // the effective rights on every turn, including while this probe is in flight.
      const restored: LiveAccess = { request: { ...saved, meetingId, provider }, voice: false };
      useLiveAgent.setState({ access: restored });
    }
    return () => { useLiveAgent.setState({ access: null, check: undefined }); };
  }, [meetingId, provider, remember, loaded]);
  const request = active?.request;
  useLayoutEffect(() => {
    setBlocked(false);
    if (!request) return;
    const probe = liveAgentCapabilities(provider, request.folder, selected).catch(() => null);
    const allowed = probe.then((caps) => !!caps?.[request.mode]?.includes(request.permission));
    const check = { request, selected, allowed };
    useLiveAgent.setState({ check });
    void allowed.then(async (ok) => {
      const caps = await probe;
      const state = useLiveAgent.getState();
      if (ok || state.check !== check || state.access?.request !== request) return;
      if (selected) {
        // The grant still applies to other actions. Never elevate it or
        // silently run the selected model as Interview.
        setBlocked(true);
        showToast(t("models:assist.permissions"), "error");
      } else {
        useLiveAgent.setState({ access: null });
        showToast(t(caps?.sandboxSetupRequired ? "agent.sandboxSetup" : "agent.restoreFailed"), "error");
      }
    });
    return () => {
      if (useLiveAgent.getState().check === check) useLiveAgent.setState({ check: undefined });
    };
  }, [provider, request, selected, config, catalog]);
  const mode = active?.request.mode ?? "interview";
  const Icon = icons[mode];
  return <>
    <Tooltip content={<div className="max-w-60 text-xs">
      <strong>{names[mode]}</strong>
      {blocked && <p>{t("models:assist.permissions")}</p>}
      <p>{t("agent." + mode)}</p>
      {active && <p>{t("agent." + active.request.permission, { harness: provider && isCliAgent(provider) ? cliAgentInfo(provider).name : provider })}</p>}
    </div>}>
    <button type="button" aria-haspopup="dialog" aria-expanded={open} aria-invalid={blocked}
      aria-label={t("agent.title") + " · " + names[mode]}
      className={cn("ui-focus flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium hover:bg-accent",
        mode === "autonomous" ? "bg-amber-500/15 text-amber-500" :
        mode === "assistant" ? "bg-primary/10 text-primary-text" : "text-muted-foreground")}
      onClick={() => setOpen(true)}>
      <Icon size={13} aria-hidden />
      {blocked && <span className="text-destructive" role="alert">{t("agent.select")}</span>}
      <span className="hidden sm:inline">{names[mode]}</span>
      <ChevronDown size={11} aria-hidden />
    </button>
    </Tooltip>
    {active && <ApprovalDialog key={meetingId} meetingId={meetingId} readOnly={mode === "assistant"} />}
    {open && <AccessDialog key={meetingId + provider} meetingId={meetingId} online={online} remember={remember}
      provider={provider} access={active} onClose={() => setOpen(false)} />}
  </>;
}

function ApprovalDialog({ meetingId, readOnly }: { meetingId: string; readOnly: boolean }) {
  const t = useT("overlay");
  const [requests, setRequests] = useState<LiveAgentApproval[]>([]);
  useEffect(() => {
    const listeners = [
      onLiveAgentApproval((request) => {
        if (request.meetingId !== meetingId) return;
        setRequests((current) => [...current, request]);
        void showMeetingOverlay().catch(() => {});
      }),
      onLiveAgentApprovalClosed((id) => setRequests((current) => current.filter((r) => r.id !== id))),
    ];
    return () => { for (const listener of listeners) void listener.then((off) => off()); };
  }, [meetingId]);
  const pending = requests[0];
  if (!pending) return null;
  function decide(allow: boolean) {
    setRequests((current) => current.filter((r) => r.id !== pending.id));
    void answerLiveAgentApproval(pending.id, allow).catch(() => showToast(t("agent.failed"), "error"));
  }
  return <Dialog open key={pending.id} title={t(readOnly ? "agent.read" : "agent.confirm")} role="alertdialog"
    onClose={() => decide(false)} footer={<>
      <Button onClick={() => decide(false)}>{t("agent.decline")}</Button>
      <Button variant="primary" onClick={() => decide(true)}>{t("agent.allow")}</Button>
    </>}>
    <pre className="select-text break-all whitespace-pre-wrap rounded-md bg-muted p-2 text-xs">
      {pending.details || t("agent.readContext")}
    </pre>
  </Dialog>;
}

function AccessDialog({ meetingId, online, remember, provider, access, onClose }: Props & {
  provider: LLMProviderType; access: LiveAccess | null; onClose: () => void;
}) {
  const t = useT("overlay");
  const assist = useMeetingStore((s) => s.assistModel?.provider === provider ? s.assistModel.selected : undefined);
  const busy = useStreamStore((s) => s.isStreaming || s.phase === "sending");
  const [mode, setMode] = useState<Mode>(access?.request.mode ?? "interview");
  const [permission, setPermission] = useState<AgentPermission>(access?.request.permission ?? "inherit");
  const [folder, setFolder] = useState(access?.request.folder ?? null);
  const [voice, setVoice] = useState(!!access?.voice);
  const [caps, setCaps] = useState<AgentCapabilities | null>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const harness = isCliAgent(provider) ? cliAgentInfo(provider).name : provider;
  useEffect(() => {
    let stale = false;
    setFailed(false);
    setCaps(undefined);
    liveAgentCapabilities(provider, folder, assist).then(
      (value) => { if (!stale) setCaps(value); },
      () => { if (!stale) { setFailed(true); setCaps(null); } },
    );
    return () => { stale = true; };
  }, [provider, folder, assist, attempt]);

  const options = mode === "interview" ? [] : caps?.[mode] ?? [];
  const valid = mode === "interview" || options.includes(permission);
  const effective = permission === "inherit" ? caps?.inherited : permission;
  const full = mode === "autonomous" && effective === "full";
  const chooseFolder = async () => {
    try {
      const chosen = await open({ directory: true, title: t("agent.choose") });
      if (typeof chosen === "string") { setFolder(chosen); setPermission("inherit"); setCaps(undefined); }
    } catch { showToast(t("agent.failed"), "error"); }
  };
  function apply() {
    if (busy || !valid) return;
    const preference = mode === "interview" ? null : { mode, permission, folder };
    useLiveAgent.setState({ access: preference && {
      // Applying unchanged rights or changing the voice switch must not invalidate a waiting question.
      request: access && access.request.mode === mode && access.request.permission === permission
        && access.request.folder === folder ? access.request : { ...preference, provider, meetingId },
      voice: online && voice,
    } });
    if (remember && isCliAgent(provider)) {
      void useConfigStore.getState().rememberLiveAgent(provider, preference)
        .catch(() => showToast(t("agent.saveFailed"), "error"));
    }
    onClose();
  }

  return <Dialog open onClose={onClose} title={t("agent.title")} size="md"
    description={t("agent.scope", { harness })}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t("agent.cancel")}</Button>
      <Button disabled={busy || !valid} onClick={apply} variant={full ? "danger" : "primary"}>
        {full ? t("agent.enableFull") : t("agent.apply")}
      </Button>
    </>}>
    <div className="flex flex-col gap-3 text-sm">
      <div className="grid gap-1.5">
        {(["interview", "assistant", "autonomous"] as const).map((id) => {
          if (id !== "interview" && !caps?.[id].length) return null;
          const Icon = icons[id];
          return <button type="button" key={id} aria-pressed={mode === id}
            className={cn("ui-focus flex gap-3 items-center rounded-lg border p-2.5 text-left",
              mode === id ? "bg-primary/10 border-primary/60" : "border-border/40 hover:bg-accent/60")}
            onClick={() => { if (mode !== id) { setMode(id); setPermission("inherit"); setVoice(false); } }}>
            <Icon size={17} className="shrink-0" />
            <span className="min-w-0 flex-1"><span className="block font-medium">{names[id]}</span>
              <span className="block text-xs text-muted-foreground">{t("agent." + id)}</span></span>
            {mode === id && <Check size={16} aria-hidden />}
          </button>;
        })}
      </div>
      {caps?.sandboxSetupRequired && <p role="status">{t("agent.sandboxSetup", { harness })}</p>}
      {caps === undefined && <p role="status">{t("agent.checking")}</p>}
      {caps === null && (failed
        ? <Button onClick={() => setAttempt((n) => n + 1)}>{t("agent.retry")}</Button>
        : <p className="text-xs text-muted-foreground">{t("agent.unsupported", { harness })}</p>)}
      {mode !== "interview" && <>
        {caps && <div className="space-y-1.5">
          <div className="font-medium">{t("agent.permissions")}</div>
          <Select label={t("agent.permissions")} value={valid ? permission : null}
            placeholder={t("agent.select")}
            onChange={(value) => setPermission(value as AgentPermission)}
            options={options.map((value) => ({
              value, label: t("agent." + value, { harness }) +
                (value === "inherit" && caps.inherited ? " · " + t("agent." + caps.inherited) : ""),
            }))} />
          <p role="status" className={cn("text-xs", full ? "text-destructive" : "text-muted-foreground")}>
            {mode === "assistant" ? t("agent.ceiling") : full ? t("agent.warning") :
              effective === "review" ? t("agent.auto") : effective === "ask" ? t("agent.manual") : t("agent.harness")}
          </p>
        </div>}
        <div className="flex items-center gap-1">
          <Button size="sm" onClick={chooseFolder}><FolderOpen size={14} />{t("agent.choose")}</Button>
          <span className="min-w-0 break-all text-xs text-muted-foreground">{folder ?? t("agent.noFolder")}</span>
          {folder && <Button size="sm" variant="ghost" aria-label={t("agent.clear")} onClick={() => {
            setFolder(null); setPermission("inherit"); setCaps(undefined);
          }}><X size={14} /></Button>}
        </div>
        {online && <Switch label={t("agent.voice")} description={t("agent.wake")} checked={voice} onChange={setVoice} />}
        <p className="text-xs text-muted-foreground">{t("agent.data")}</p>
      </>}
      {remember && isCliAgent(provider) && <p className="text-xs text-muted-foreground">{t("agent.remember")}</p>}
      {busy && <p role="status">{t("agent.busy")}</p>}
    </div>
  </Dialog>;
}
