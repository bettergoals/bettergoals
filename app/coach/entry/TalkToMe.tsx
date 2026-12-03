"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { columnHref, type Coaching } from "@/lib/coaching";
import type { Run } from "@/lib/triage";
import { MOOD_OPTIONS, columnNote, landAnswer, moodBrief, turnFor } from "@/lib/voiceColumn";
import { CoachFace } from "./CoachFace";

/**
 * "◉ Talk to me" — the coach itself, on the phone. Idea #124.
 *
 * Until now, pressing it bought you the browser's own voice reading the printed
 * question out and the browser's own ears listening for one answer back
 * (`SayIt`). Nothing was coaching: the run went exactly where tapping would
 * have sent it. The goal jam, meanwhile, has had a real voice coach all along.
 * This is that same coach, moved to the front door — and here the canvas is the
 * board, so there is no second artefact to keep in step.
 *
 * How it hangs together, and why it is this way round:
 *
 *  - the browser talks to the OpenAI Realtime API directly over WebRTC, using a
 *    short-lived client secret from `/api/jam/session` with `flow: "column"`.
 *    The real key never leaves the server. Audio goes both ways on the peer
 *    connection; the coach's answers arrive as function calls on the data
 *    channel.
 *  - the column is still the source of truth. The coach does not hold the
 *    conversation in its head and write it out at the end: every answer is an
 *    `answer` tool call that becomes the same link a tap would have followed,
 *    and the server re-renders the column from the query string exactly as
 *    before. The canvas fills itself because it already did.
 *  - so answering by hand keeps working, at any moment, mid-sentence. When the
 *    reader taps or types, the props change under this component and the coach
 *    is told where the column went.
 *  - and nothing is stored. No transcript, no recording, no board — the run is
 *    in the address bar and closing the tab ends it.
 *
 * It only ever mounts inside speaking mode with the session configured, which
 * only a press on "◉ Talk to me" can reach — so nothing here can make a sound
 * on arrival (PRINCIPLES.md, "Accessible to everyone"; WCAG 2.0 AA 1.4.2).
 * There are two visible ways to stop it — the control below and the run's own
 * `voice=off` switch — and the coach will do it if asked out loud.
 */

type Status = "connecting" | "live" | "ended" | "error";

type RealtimeEvent = {
  type: string;
  name?: string;
  call_id?: string;
  arguments?: string;
  transcript?: string;
  delta?: string;
  item?: { type?: string; name?: string; call_id?: string; arguments?: string; phase?: string };
  response?: { status?: string };
  error?: { code?: string; message?: string };
};

/** How long the coach gets to finish its last sentence before the mic closes. */
const LAST_WORD_MS = 3500;

/** The same quiet switch the column's own mode and voice controls wear. */
const SWITCH = "rounded-full border border-ink/15 px-3 py-1.5 text-sm text-ink-soft hover:bg-ink/5";

/**
 * Where the column stands, as one string. The mood is left out: changing how
 * hard the coach pushes is not an answer, and must not read as one.
 */
const where = (r: Run, c: Coaching) => columnHref(r, c, { mood: null }, "");

export function TalkToMe({ run, coaching }: { run: Run; coaching: Coaching }) {
  const router = useRouter();
  const [status, setStatus] = useState<Status>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [blocked, setBlocked] = useState(false);
  /** The coach's last line, in print. What it says is always also readable. */
  const [caption, setCaption] = useState("");
  /** The coach's voice as it arrives, and whether it is sounding — for the face. Idea #179. */
  const [voice, setVoice] = useState<MediaStream | null>(null);
  const [speaking, setSpeaking] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const micRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const mountedRef = useRef(true);
  const responseActive = useRef(false);
  const responseQueued = useRef(false);
  const toolsThisResponse = useRef(false);
  const answeredThisResponse = useRef(false);
  const captionRef = useRef("");
  const handledCalls = useRef(new Set<string>());
  /** Asked to hand back to the page, once the coach has finished its sentence. */
  const leavingRef = useRef(false);

  /** The run, as of the last render — the handlers below outlive the render. */
  const stateRef = useRef({ run, coaching });
  useEffect(() => {
    stateRef.current = { run, coaching };
  });

  /** Where the column stands, as one string. Changes when anything is answered. */
  const signature = where(run, coaching);
  /** The last state the coach was told about, and the last move it made itself. */
  const toldRef = useRef<string | null>(null);
  const ownMoveRef = useRef<string | null>(null);
  /** The mood the coach was last told about — idea #188. Undefined until the call is live. */
  const moodToldRef = useRef<Run["mood"] | undefined>(undefined);

  const send = useCallback((event: Record<string, unknown>) => {
    const dc = dcRef.current;
    if (dc && dc.readyState === "open") dc.send(JSON.stringify(event));
  }, []);

  /** One response at a time — the API rejects a second while one is active. */
  const requestResponse = useCallback(() => {
    if (responseActive.current) {
      responseQueued.current = true;
      return;
    }
    responseActive.current = true;
    send({ type: "response.create" });
  }, [send]);

  const tell = useCallback(
    (text: string) => {
      send({
        type: "conversation.item.create",
        item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      });
    },
    [send],
  );

  const stop = useCallback((next: Status = "ended") => {
    dcRef.current?.close();
    dcRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    micRef.current?.getTracks().forEach((t) => t.stop());
    micRef.current = null;
    if (audioRef.current) audioRef.current.srcObject = null;
    responseActive.current = false;
    responseQueued.current = false;
    handledCalls.current.clear();
    toldRef.current = null;
    moodToldRef.current = undefined;
    setMuted(false);
    setHearing(false);
    setSpeaking(false);
    setVoice(null);
    if (mountedRef.current) setStatus(next);
  }, []);

  /** Hand the column back. Everything said stays exactly where it is. */
  const handOver = useCallback(() => {
    if (!leavingRef.current) return;
    leavingRef.current = false;
    const { run: r, coaching: c } = stateRef.current;
    stop();
    router.push(columnHref(r, c, { voice: "off" }));
  }, [router, stop]);

  const runToolCall = useCallback(
    (name?: string, callId?: string, rawArgs?: string) => {
      if (!name || !callId || handledCalls.current.has(callId)) return;
      handledCalls.current.add(callId);
      toolsThisResponse.current = true;

      const reply = (result: Record<string, unknown>) =>
        send({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: callId, output: JSON.stringify(result) },
        });

      if (name === "hand_over") {
        leavingRef.current = true;
        reply({ ok: true, note: "The column is yours again. Say goodbye in one sentence and stop." });
        window.setTimeout(handOver, LAST_WORD_MS);
        return;
      }
      if (name !== "answer") {
        reply({ ok: false, error: `unknown tool ${name}` });
        return;
      }

      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(rawArgs || "{}") as Record<string, unknown>;
      } catch {
        args = {};
      }
      const field = typeof args.field === "string" ? args.field : "";
      const value = typeof args.value === "string" ? args.value : "";
      const { run: r, coaching: c } = stateRef.current;
      const landed = landAnswer(r, c, field, value);
      /* Either way the coach has something to say next — the question it should
         have asked, or the one the column has just moved on to. It is mid-turn
         as this arrives, so this queues rather than interrupts, and a reader who
         talked over it cancels the turn and gets the next word instead. */
      requestResponse();
      if (!landed.ok) {
        reply({ ok: false, error: landed.error, next: columnNote(r, c) });
        return;
      }

      /* The column is about to move because the coach moved it. Remember that,
         so the note that would otherwise follow the navigation isn't sent
         twice — the answer's own result already carries the next question,
         which is what keeps the conversation from stalling for a round trip. */
      const moved = where(landed.run, landed.coaching);
      ownMoveRef.current = moved;
      toldRef.current = moved;
      reply({ ok: true, next: columnNote(landed.run, landed.coaching) });
      // No jump to #live: while the coach is talking, the page follows the lit
      // box instead (decision 0008, below).
      router.push(landed.href, { scroll: false });
    },
    [handOver, requestResponse, router, send],
  );

  const handleEvent = useCallback(
    (ev: RealtimeEvent) => {
      switch (ev.type) {
        case "response.created":
          responseActive.current = true;
          toolsThisResponse.current = false;
          answeredThisResponse.current = false;
          captionRef.current = "";
          break;
        case "response.done": {
          responseActive.current = false;
          // Speak first, then move the column: if the coach only moved it — or
          // only said a preamble before doing so — ask it to say the next
          // question now. A response the reader talked over gets no follow-up;
          // their answer is the next turn.
          const cancelled = ev.response?.status === "cancelled";
          const followUp =
            !cancelled && (responseQueued.current || (toolsThisResponse.current && !answeredThisResponse.current));
          responseQueued.current = false;
          toolsThisResponse.current = false;
          if (followUp && !leavingRef.current) requestResponse();
          break;
        }
        case "response.output_item.added":
          if (ev.item?.type === "message" && ev.item.phase !== "commentary") answeredThisResponse.current = true;
          break;
        // The same call arrives twice — as its arguments finish, and as the
        // completed output item. Whichever lands first runs it.
        case "response.function_call_arguments.done":
          runToolCall(ev.name, ev.call_id, ev.arguments);
          break;
        case "response.output_item.done":
          if (ev.item?.type === "function_call") runToolCall(ev.item.name, ev.item.call_id, ev.item.arguments);
          if (ev.item?.type === "message" && ev.item.phase !== "commentary") answeredThisResponse.current = true;
          break;
        case "response.output_audio_transcript.delta":
          captionRef.current += ev.delta ?? "";
          setCaption(captionRef.current);
          break;
        case "response.output_audio_transcript.done":
          if (ev.transcript) setCaption(ev.transcript);
          break;
        case "output_audio_buffer.started":
          setSpeaking(true);
          break;
        case "output_audio_buffer.stopped":
        case "output_audio_buffer.cleared":
          setSpeaking(false);
          if (leavingRef.current) handOver();
          break;
        case "input_audio_buffer.speech_started":
          setHearing(true);
          break;
        case "input_audio_buffer.speech_stopped":
          setHearing(false);
          break;
        case "error":
          if (ev.error?.code === "conversation_already_has_active_response") {
            // The server started a response itself just as we asked for one.
            responseActive.current = true;
            responseQueued.current = true;
            break;
          }
          // A failed response never sends response.done; don't wait for one.
          responseActive.current = false;
          responseQueued.current = false;
          toolsThisResponse.current = false;
          setError(ev.error?.message ?? "The coach hit an error.");
          break;
      }
    },
    [handOver, requestResponse, runToolCall],
  );

  const start = useCallback(async () => {
    try {
      const res = await fetch("/api/jam/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flow: "column", mood: stateRef.current.run.mood }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || "Couldn't reach the coach.");
      }
      const { clientSecret } = (await res.json()) as { clientSecret: string };
      if (!mountedRef.current) return;

      let mic: MediaStream;
      try {
        mic = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch {
        throw new Error(
          "I need your microphone to hear you. Allow it in the browser and try again — or type your answers instead, it's the same conversation.",
        );
      }
      if (!mountedRef.current) {
        // Navigated away while the permission prompt was up — don't leave a hot mic.
        mic.getTracks().forEach((t) => t.stop());
        return;
      }
      micRef.current = mic;

      const pc = new RTCPeerConnection();
      pcRef.current = pc;
      pc.ontrack = (e) => {
        const el = audioRef.current;
        if (!el) return;
        el.srcObject = e.streams[0];
        setVoice(e.streams[0]);
        // A browser that won't play audio it wasn't asked for by hand gets a
        // button rather than a coach nobody can hear.
        el.play().catch(() => setBlocked(true));
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") {
          setError("The connection to the coach dropped.");
          stop("error");
        }
      };
      mic.getTracks().forEach((t) => pc.addTrack(t, mic));

      const dc = pc.createDataChannel("oai-events");
      dcRef.current = dc;
      dc.onmessage = (e) => {
        try {
          handleEvent(JSON.parse(e.data) as RealtimeEvent);
        } catch {
          // Ignore anything that isn't an event.
        }
      };
      dc.onopen = () => {
        setStatus("live");
        const { run: r, coaching: c } = stateRef.current;
        toldRef.current = where(r, c);
        // The session was briefed in whatever mood was current when it was asked for.
        moodToldRef.current = r.mood;
        tell(columnNote(r, c));
        responseActive.current = true;
        /* Only the first hello is a hello. Typing an answer reloads the page,
           and stopping and starting again is allowed at any point — neither is
           a new conversation, and being greeted twice would say it was. */
        const opening = r.who
          ? "You're picking a conversation back up that was already under way — they've answered some of this already, and it's all still on screen. Don't greet them again and don't recap. Ask the question the [column] note gives you, in its words, and nothing else."
          : "They have just asked you to talk. Say hello in one short sentence — you help turn a goal into an outcome worth chasing — and then ask the question the [column] note gives you, in its words. Nothing else: no preamble about how this works, no list of what you're going to do.";
        send({ type: "response.create", response: { instructions: opening } });
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const sdpRes = await fetch("https://api.openai.com/v1/realtime/calls", {
        method: "POST",
        headers: { Authorization: `Bearer ${clientSecret}`, "Content-Type": "application/sdp" },
        body: offer.sdp,
      });
      if (!sdpRes.ok) throw new Error(`OpenAI didn't accept the call (HTTP ${sdpRes.status}).`);
      await pc.setRemoteDescription({ type: "answer", sdp: await sdpRes.text() });
    } catch (err) {
      stop("error");
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [handleEvent, send, stop, tell]);

  /** Trying again by hand, after the coach was stopped or couldn't be reached. */
  const restart = useCallback(() => {
    setError(null);
    setBlocked(false);
    setCaption("");
    setStatus("connecting");
    void start();
  }, [start]);

  /**
   * The press on "◉ Talk to me" is what starts this, and it happened one
   * navigation ago — so connecting on arrival here is that press being
   * honoured, not a page that makes a noise by itself. It runs once; `start`
   * and `stop` are the only things this depends on and neither changes.
   *
   * The call is kicked off out of band rather than from the effect body: the
   * connection is an external system, and everything it eventually puts on
   * screen belongs to the socket rather than to this render.
   */
  useEffect(() => {
    mountedRef.current = true;
    const kickoff = window.setTimeout(() => void start(), 0);
    return () => {
      window.clearTimeout(kickoff);
      mountedRef.current = false;
      leavingRef.current = false;
      stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * The reader answered by hand — tapped an answer, typed one, or took a link
   * back. The column has already moved; tell the coach where it went and let it
   * pick the conversation up from there, rather than re-asking a question that
   * has an answer sitting above it.
   */
  useEffect(() => {
    if (status !== "live") return;
    if (toldRef.current === signature) return;
    toldRef.current = signature;
    if (ownMoveRef.current === signature) return;
    const { run: r, coaching: c } = stateRef.current;
    tell(`They answered on the page rather than out loud.\n\n${columnNote(r, c)}`);
    requestResponse();
  }, [signature, status, requestResponse, tell]);

  /**
   * Voice mode follows the lit box — `docs/decisions/0008-voice-follows-the-lit-box.md`.
   * While the coach is live you are listening, not reading the column, so the
   * canvas is the thing to watch: each time the column moves, bring the box
   * the coach is now filling into view. Only while live, only when there is a
   * lit box, and instant under reduced motion. Typing mode is untouched and
   * still follows decision 0001 to the letter.
   */
  useEffect(() => {
    if (status !== "live") return;
    let frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        const lit = document.querySelector<HTMLElement>("[data-lit-box]");
        if (!lit) return;
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        lit.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [signature, status]);

  /**
   * They picked a different mood mid-conversation — idea #188. It is a link
   * like every other control here, so the column moves; tell the coach, and
   * let it carry on from its next sentence rather than stopping to say so.
   */
  const mood = run.mood;
  useEffect(() => {
    if (status !== "live" || moodToldRef.current === undefined) return;
    if (moodToldRef.current === mood) return;
    moodToldRef.current = mood;
    tell(`[mood] ${moodBrief(mood)}`);
  }, [mood, status, tell]);

  function toggleMute() {
    const next = !muted;
    micRef.current?.getAudioTracks().forEach((t) => (t.enabled = !next));
    setMuted(next);
  }

  const turn = turnFor(run, coaching);
  const live = status === "live";


  return (
    <div className="rounded-2xl border border-dashed border-ink/25 bg-white/60 px-5 py-4">
      <audio ref={audioRef} autoPlay hidden />

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-3 text-sm font-semibold text-ink">
          {/* Idea #179: the coach has a face. It takes the place of the status
              dot and wears the same colours, so the panel gains no extra line. */}
          <CoachFace
            stream={voice}
            state={
              status === "live"
                ? hearing
                  ? "listening"
                  : speaking
                    ? "speaking"
                    : "idle"
                : status === "error"
                  ? "error"
                  : status === "connecting"
                    ? "connecting"
                    : "idle"
            }
          />
          {status === "connecting" && "Connecting to the coach…"}
          {live && (muted ? "Muted — I can't hear you" : hearing ? "I'm listening…" : "We're talking. Just answer.")}
          {status === "ended" && "We've stopped talking. The column is still here."}
          {status === "error" && "I couldn't get my voice working"}
        </span>

        {live ? (
          <>
            <button type="button" onClick={toggleMute} aria-pressed={muted} className={SWITCH}>
              {muted ? "◉ unmute" : "◼ mute"}
            </button>
            <button type="button" onClick={() => stop()} className={SWITCH}>
              ◼ stop talking
            </button>
          </>
        ) : (
          <button type="button" onClick={restart} className={SWITCH}>
            ◉ {status === "connecting" ? "connecting…" : "talk to me again"}
          </button>
        )}
      </div>

      {/* Idea #188: how hard the coach pushes, for the mood you're in. Three
          links, so it works like every other answer here; changing it mid-call
          changes the coach's manner from its next sentence, and nothing else. */}
      <nav aria-label="How hard should I push?" className="mt-3 flex flex-wrap items-center gap-2">
        <span className="text-sm text-ink-soft">How hard should I push?</span>
        {MOOD_OPTIONS.map((m) => (
          <Link
            key={m.label}
            href={columnHref(run, coaching, { mood: m.value })}
            scroll={false}
            replace
            aria-current={m.value === run.mood ? "true" : undefined}
            title={m.aside}
            className={
              m.value === run.mood ? "rounded-full border border-ink bg-ink px-3 py-1.5 text-sm text-chalk" : SWITCH
            }
          >
            {m.label}
          </Link>
        ))}
      </nav>

      {/* Whatever the coach says is also in print, quietly, here by the
          controls — one line, small, out of the way of the question above it.
          It is the only readable record of a spoken turn, so it matters to
          anyone who cannot hear it or is sitting somewhere they can't listen;
          it is deliberately not the question, and never the size of one. */}
      <p aria-live="polite" className="mt-2 min-h-6 text-sm text-ink-soft">
        {error ?? (live && caption ? `“${caption}”` : null)}
      </p>

      {blocked ? (
        <button
          type="button"
          onClick={() => {
            void audioRef.current?.play().then(() => setBlocked(false));
          }}
          className="mt-1 rounded-full border border-ink/20 bg-white px-4 py-2 text-sm font-medium hover:border-ink/40"
        >
          ♪ Let me speak — your browser is holding the sound back
        </button>
      ) : null}

      <p className="mt-2 text-sm text-ink-soft/75">
        {/* Idea #134: this panel sits between the canvas and the question, so
            every line in it is a line pushing the two apart. What was three
            sentences is one — the disclosure is still whole, because it has to
            be, and the rest was said before the press. */}
        {live && turn.kind === "ask" ? <>Answer out loud, or tap and type below. </> : null}
        {status === "error" || status === "ended" ? (
          <>
            <Link href={columnHref(run, coaching, { voice: "off" })} className="underline underline-offset-2">
              Carry on without me talking
            </Link>{" "}
            and the questions below still work exactly as they are.{" "}
          </>
        ) : null}
        Your voice goes to OpenAI while we talk; nothing is recorded or kept.{" "}
        <Link href="/privacy" className="underline underline-offset-2">Privacy</Link>.
      </p>
    </div>
  );
}
