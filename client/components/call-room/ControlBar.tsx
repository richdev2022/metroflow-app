import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import {
  Mic,
  MicOff,
  Video,
  VideoOff,
  MonitorUp,
  MonitorX,
  MessageSquare,
  Users,
  Captions,
  Circle,
  Square,
  MoreVertical,
  PhoneOff,
  PictureInPicture2,
  SwitchCamera,
  Volume2,
  Bluetooth,
  Headphones,
  Phone,
  Check,
  Smile,
  Hand,
  Maximize,
  Minimize,
  ChevronDown,
  Info,
} from "lucide-react";
import type { AudioOutputDevice } from "@/lib/calling";

/** Metricorex meeting-room palette (see the redesign spec). */
export const ROOM_COLORS = {
  deep: "#050D24",
  surface: "#0B1735",
  card: "#111D3A",
  primary: "#216BFA",
  danger: "#EF2929",
  muted: "#AAB6CC",
};

interface ControlButtonSpec {
  key: string;
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  disabled?: boolean;
  danger?: boolean;
  /** Danger while ACTIVE (e.g. mic muted, recording on) — red fill, white icon. */
  dangerWhenActive?: boolean;
  badge?: number;
  /** Not rendered at all (e.g. screen share on devices without getDisplayMedia). */
  hidden?: boolean;
  /** Collapse into the More menu on narrow screens instead of the main row. */
  overflow?: boolean;
  onClick: () => void;
}

interface ControlBarProps {
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  chatOpen: boolean;
  participantsOpen: boolean;
  captionsEnabled: boolean;
  captionsSupported: boolean;
  /** When getDisplayMedia is missing (mobile browsers) the share button is hidden. */
  screenShareSupported?: boolean;
  unreadChat: number;
  onToggleAudio: () => void;
  onToggleVideo: () => void;
  onToggleScreenShare: () => void;
  onToggleChat: () => void;
  onToggleParticipants: () => void;
  onToggleCaptions: () => void;
  onMore?: () => void;
  /** Collapse the call into a floating bubble (call keeps running). */
  onMinimize?: () => void;
  onLeave: () => void;
  leaveLabel?: string;
  /** Mobile: swap video between front/back camera. */
  onSwitchCamera?: () => void;
  showSwitchCamera?: boolean;
  /** Audio-only room — camera control disabled. */
  audioOnlyRoom?: boolean;
  /** Audio output routing (speaker / earpiece / bluetooth). */
  speakerDevices?: AudioOutputDevice[];
  selectedSinkId?: string;
  sinkSupported?: boolean;
  onSelectSpeaker?: (deviceId: string) => void;
  /** Host-only room recording — button renders only when a handler is given. */
  recordingActive?: boolean;
  onToggleRecording?: () => void;
  /** Reactions + raise hand (call-room socket features). */
  reactionsOpen?: boolean;
  onToggleReactions?: () => void;
  raiseHandActive?: boolean;
  onToggleRaiseHand?: () => void;
  /** Fullscreen stage toggle (layout/display control). */
  fullscreenActive?: boolean;
  onToggleFullscreen?: () => void;
}

/**
 * One circular dock control: dark translucent rest, blue active state, red
 * danger states, white icons — consistent with the Metricorex meeting design.
 */
function CtrlButton({
  spec,
  small,
  compact,
}: {
  spec: ControlButtonSpec;
  small?: boolean;
  compact?: boolean;
}) {
  const size = compact ? "h-10 w-10" : "h-12 w-12 sm:h-12 sm:w-12";
  return (
    <button
      type="button"
      onClick={spec.onClick}
      disabled={spec.disabled}
      title={spec.label}
      aria-label={spec.label}
      aria-pressed={spec.active}
      className={cn(
        "relative flex shrink-0 items-center justify-center rounded-full transition-all duration-150 active:scale-95",
        small ? "h-9 w-9" : size,
        "bg-white/[0.08] text-white hover:bg-white/[0.16]",
        spec.active &&
          (spec.dangerWhenActive
            ? "bg-[#EF2929] text-white hover:bg-[#d91f1f]"
            : "bg-[#216BFA] text-white hover:bg-[#1d5fe0]"),
        spec.danger && !spec.active && "bg-[#EF2929] text-white hover:bg-[#d91f1f]",
        spec.disabled && "cursor-not-allowed opacity-40 hover:bg-white/[0.08]",
      )}
    >
      {spec.icon}
      {spec.badge ? (
        <span className="absolute -right-0.5 -top-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-[#EF2929] px-1 text-[10px] font-bold text-white ring-2 ring-[#0B1735]">
          {spec.badge > 9 ? "9+" : spec.badge}
        </span>
      ) : null}
    </button>
  );
}

function routeIcon(kind: AudioOutputDevice["kind"]) {
  if (kind === "bluetooth") return <Bluetooth className="h-4 w-4 shrink-0" />;
  if (kind === "headset") return <Headphones className="h-4 w-4 shrink-0" />;
  if (kind === "earpiece") return <Phone className="h-4 w-4 shrink-0" />;
  return <Volume2 className="h-4 w-4 shrink-0" />;
}

/**
 * Speaker-route popover. Falls back to a friendly system-routing notice on
 * browsers without setSinkId (iOS Safari).
 */
function SpeakerRouteControl({
  devices,
  selectedSinkId,
  sinkSupported,
  onSelect,
  compact,
}: {
  devices: AudioOutputDevice[];
  selectedSinkId: string;
  sinkSupported: boolean;
  onSelect: (deviceId: string) => void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown, { capture: true });
    return () => window.removeEventListener("pointerdown", onDown, { capture: true } as any);
  }, [open]);

  const activeDevice = useMemo(
    () => devices.find((d) => (d.deviceId || "") === (selectedSinkId || "")),
    [devices, selectedSinkId],
  );

  if (!sinkSupported) {
    return (
      <div
        title="Audio routing follows the system — connect Bluetooth from Control Center"
        aria-label="Audio routing follows the system"
        className={cn(
          "relative flex shrink-0 cursor-help items-center justify-center rounded-full bg-white/[0.08] text-white/60",
          compact ? "h-10 w-10" : "h-12 w-12",
        )}
      >
        <Volume2 className="h-5 w-5" />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={activeDevice ? `Audio output: ${activeDevice.label}` : "Audio output"}
        aria-label="Audio output"
        aria-expanded={open}
        className={cn(
          "relative flex shrink-0 items-center justify-center rounded-full transition-all duration-150 active:scale-95",
          compact ? "h-10 w-10" : "h-12 w-12",
          "bg-white/[0.08] text-white hover:bg-white/[0.16]",
          open && "bg-[#216BFA] text-white hover:bg-[#1d5fe0]",
        )}
      >
        <span className="relative">
          {activeDevice ? routeIcon(activeDevice.kind) : <Volume2 className="h-5 w-5" />}
        </span>
        <ChevronDown className={cn("ml-0.5 h-3 w-3 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Audio output devices"
          className="absolute bottom-[calc(100%+0.75rem)] left-1/2 z-40 w-60 max-w-[80vw] -translate-x-1/2 overflow-hidden rounded-2xl border border-white/10 bg-[#111D3A]/95 p-1.5 shadow-2xl shadow-black/50 backdrop-blur-xl animate-in fade-in slide-in-from-bottom-2 duration-150"
        >
          <p className="px-2.5 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-white/40">
            Audio output
          </p>
          {(devices.length > 0 ? devices : [{ deviceId: "", label: "System default", kind: "default" as const }]).map((d) => {
            const active = (d.deviceId || "") === (selectedSinkId || "");
            return (
              <button
                key={d.deviceId || "system-default"}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                onClick={() => {
                  onSelect(d.deviceId);
                  setOpen(false);
                }}
                className={cn(
                  "flex min-h-10 w-full items-center gap-2 rounded-xl px-2.5 text-left text-sm transition-colors",
                  active ? "bg-[#216BFA]/25 text-white" : "text-white/75 hover:bg-white/10",
                )}
              >
                {routeIcon(d.kind)}
                <span className="min-w-0 flex-1 truncate">{d.label}</span>
                {active && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Items surfaced inside the "More" menu. */
function MoreMenuItem({
  icon,
  label,
  onClick,
  active,
  danger,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  active?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={cn(
        "flex min-h-10 w-full items-center gap-2.5 rounded-xl px-3 text-left text-sm transition-colors",
        active ? "bg-[#216BFA]/25 text-white" : "text-white/80 hover:bg-white/10",
        danger && "text-red-300 hover:bg-red-500/15",
      )}
    >
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {active && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
    </button>
  );
}

/**
 * The meeting control dock — a centered, rounded pill of circular controls.
 * On narrow screens the secondary actions collapse into the "More" menu so
 * nothing ever overflows horizontally; End stays visually separated.
 */
export function ControlBar(props: ControlBarProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && window.innerWidth < 640);

  useEffect(() => {
    const onResize = () => setCompact(window.innerWidth < 640);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false);
    };
    window.addEventListener("pointerdown", onDown, { capture: true });
    return () => window.removeEventListener("pointerdown", onDown, { capture: true } as any);
  }, [moreOpen]);

  const specs: ControlButtonSpec[] = [
    {
      key: "mic",
      icon: props.audioEnabled ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />,
      label: props.audioEnabled ? "Mute microphone" : "Unmute microphone",
      active: !props.audioEnabled,
      dangerWhenActive: true,
      onClick: props.onToggleAudio,
    },
    {
      key: "cam",
      icon: props.videoEnabled ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />,
      label: props.videoEnabled ? "Turn camera off" : "Turn camera on",
      active: !props.videoEnabled && !props.audioOnlyRoom,
      dangerWhenActive: true,
      disabled: props.audioOnlyRoom,
      onClick: props.onToggleVideo,
    },
    {
      key: "share",
      icon: props.screenSharing ? <MonitorX className="h-5 w-5" /> : <MonitorUp className="h-5 w-5" />,
      label: props.screenSharing ? "Stop sharing" : "Share screen",
      active: props.screenSharing,
      ...(props.screenShareSupported === false ? { hidden: true as const } : {}),
      onClick: props.onToggleScreenShare,
    },
    {
      key: "captions",
      icon: <Captions className="h-5 w-5" />,
      label: props.captionsEnabled ? "Hide captions" : "Live captions",
      active: props.captionsEnabled,
      disabled: !props.captionsSupported,
      overflow: true,
      onClick: props.onToggleCaptions,
    },
    {
      key: "chat",
      icon: <MessageSquare className="h-5 w-5" />,
      label: "Chat",
      active: props.chatOpen,
      badge: props.unreadChat,
      onClick: props.onToggleChat,
    },
    {
      key: "participants",
      icon: <Users className="h-5 w-5" />,
      label: "Participants",
      active: props.participantsOpen,
      onClick: props.onToggleParticipants,
    },
    ...(props.onToggleReactions
      ? [
          {
            key: "reactions",
            icon: <Smile className="h-5 w-5" />,
            label: "Reactions",
            active: props.reactionsOpen,
            overflow: true,
            onClick: props.onToggleReactions,
          } as ControlButtonSpec,
        ]
      : []),
    ...(props.onToggleRaiseHand
      ? [
          {
            key: "raise-hand",
            icon: <Hand className="h-5 w-5" />,
            label: props.raiseHandActive ? "Lower hand" : "Raise hand",
            active: props.raiseHandActive,
            overflow: true,
            onClick: props.onToggleRaiseHand,
          } as ControlButtonSpec,
        ]
      : []),
  ];

  const recordSpec: ControlButtonSpec | null = props.onToggleRecording
    ? {
        key: "record",
        icon: props.recordingActive ? <Square className="h-4.5 w-4.5" /> : <Circle className="h-4.5 w-4.5" />,
        label: props.recordingActive ? "Stop recording" : "Start recording",
        active: props.recordingActive,
        danger: props.recordingActive,
        overflow: true,
        onClick: props.onToggleRecording,
      }
    : null;

  // Compact screens: primary row is mic / cam / chat / participants + More.
  const primarySpecs = compact
    ? specs.filter((s) => !s.overflow && !s.hidden && ["mic", "cam", "chat", "participants"].includes(s.key))
    : specs.filter((s) => !s.hidden);
  const overflowSpecs = compact
    ? specs.filter((s) => (s.overflow || (!["mic", "cam", "chat", "participants"].includes(s.key) && !s.hidden)))
    : [];

  return (
    <div
      className={cn(
        "pointer-events-auto flex w-fit max-w-[calc(100vw-1.5rem)] items-center justify-center gap-1.5 rounded-full border border-white/10 bg-[#0B1735]/90 px-2.5 py-2 shadow-xl shadow-black/30 backdrop-blur-xl sm:gap-2 sm:px-3",
      )}
    >
      {primarySpecs.map((spec) => (
        <CtrlButton key={spec.key} spec={spec} compact={compact} />
      ))}

      {recordSpec && !compact && <CtrlButton spec={recordSpec} compact={compact} />}

      {/* Speaker routing — always visible; caret popover */}
      {props.onSelectSpeaker && (
        <SpeakerRouteControl
          devices={props.speakerDevices || []}
          selectedSinkId={props.selectedSinkId || ""}
          sinkSupported={props.sinkSupported !== false}
          onSelect={props.onSelectSpeaker}
          compact={compact}
        />
      )}

      {props.showSwitchCamera && !compact && (
        <CtrlButton
          compact={compact}
          spec={{
            key: "flip",
            icon: <SwitchCamera className="h-5 w-5" />,
            label: "Switch camera",
            onClick: props.onSwitchCamera || (() => {}),
          }}
        />
      )}

      {props.onMinimize && !compact && (
        <CtrlButton
          compact={compact}
          spec={{
            key: "minimize",
            icon: <PictureInPicture2 className="h-5 w-5" />,
            label: "Minimize call",
            onClick: props.onMinimize,
          }}
        />
      )}

      {props.onToggleFullscreen && !compact && (
        <CtrlButton
          compact={compact}
          spec={{
            key: "fullscreen",
            icon: props.fullscreenActive ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />,
            label: props.fullscreenActive ? "Exit fullscreen" : "Fullscreen",
            active: props.fullscreenActive,
            onClick: props.onToggleFullscreen,
          }}
        />
      )}

      {/* More — collapsed actions on compact screens, extra options otherwise */}
      {(compact || props.onMore) && (
        <div ref={moreRef} className="relative shrink-0">
          <CtrlButton
            compact={compact}
            spec={{
              key: "more",
              icon: <MoreVertical className="h-5 w-5" />,
              label: "More options",
              active: moreOpen,
              onClick: () => {
                if (compact) setMoreOpen((v) => !v);
                else props.onMore?.();
              },
            }}
          />
          {compact && moreOpen && (
            <div
              role="menu"
              aria-label="More options"
              className="absolute bottom-[calc(100%+0.75rem)] right-0 z-40 w-56 max-w-[80vw] overflow-hidden rounded-2xl border border-white/10 bg-[#111D3A]/95 p-1.5 shadow-2xl shadow-black/50 backdrop-blur-xl animate-in fade-in slide-in-from-bottom-2 duration-150"
            >
              {overflowSpecs
                .filter((s) => !s.hidden)
                .map((s) => (
                  <MoreMenuItem
                    key={s.key}
                    icon={s.icon}
                    label={s.label}
                    active={s.active}
                    danger={s.danger}
                    onClick={() => {
                      setMoreOpen(false);
                      s.onClick();
                    }}
                  />
                ))}
              {props.showSwitchCamera && (
                <MoreMenuItem
                  icon={<SwitchCamera className="h-5 w-5" />}
                  label="Switch camera"
                  onClick={() => {
                    setMoreOpen(false);
                    props.onSwitchCamera?.();
                  }}
                />
              )}
              {props.onMinimize && (
                <MoreMenuItem
                  icon={<PictureInPicture2 className="h-5 w-5" />}
                  label="Minimize call"
                  onClick={() => {
                    setMoreOpen(false);
                    props.onMinimize?.();
                  }}
                />
              )}
              {props.onToggleFullscreen && (
                <MoreMenuItem
                  icon={props.fullscreenActive ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}
                  label={props.fullscreenActive ? "Exit fullscreen" : "Fullscreen"}
                  onClick={() => {
                    setMoreOpen(false);
                    props.onToggleFullscreen?.();
                  }}
                />
              )}
              {props.onMore && (
                <MoreMenuItem
                  icon={<Info className="h-5 w-5" />}
                  label="Meeting details"
                  onClick={() => {
                    setMoreOpen(false);
                    props.onMore?.();
                  }}
                />
              )}
              {recordSpec && (
                <MoreMenuItem
                  icon={recordSpec.icon}
                  label={recordSpec.label}
                  active={recordSpec.active}
                  onClick={() => {
                    setMoreOpen(false);
                    recordSpec.onClick();
                  }}
                />
              )}
            </div>
          )}
        </div>
      )}

      {/* End / Leave — visually separated, prominent red */}
      <div className="mx-0.5 h-8 w-px shrink-0 bg-white/15 sm:mx-1" />
      <button
        type="button"
        onClick={props.onLeave}
        title={props.leaveLabel || "Leave"}
        aria-label={props.leaveLabel || "Leave"}
        className={cn(
          "flex h-12 min-h-[44px] shrink-0 items-center justify-center whitespace-nowrap rounded-full bg-[#EF2929] px-4 text-white transition-all hover:bg-[#d91f1f] active:scale-95 sm:h-12 sm:px-5",
        )}
      >
        <PhoneOff className="h-5 w-5" />
        <span className="ml-1.5 hidden text-sm font-semibold sm:inline">{props.leaveLabel || "Leave"}</span>
      </button>
    </div>
  );
}
