"use client";

import { useEffect, useRef, useState } from "react";
import type { CameraState, GalaxyEngine, Hover } from "@/lib/engine";
import {
  isOnline,
  loadContributions,
  saveContribution,
  subscribe,
} from "@/lib/contributions";
import { DEFAULT_TEXT, MAX_MESSAGE_LENGTH } from "@/lib/glyphs";

type Mode = "mirror" | "explore";

export default function Galaxy() {
  const mountRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<GalaxyEngine | null>(null);
  const [camera, setCamera] = useState<CameraState>("off");
  const [mode, setMode] = useState<Mode>("mirror");
  const [count, setCount] = useState(0);
  const [online, setOnline] = useState(1);
  const [releasing, setReleasing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [hover, setHover] = useState<Hover>(null);

  useEffect(() => {
    let disposed = false;
    let unsubscribe = () => {};
    let toastTimer: ReturnType<typeof setTimeout>;
    const flash = (msg: string) => {
      setToast(msg);
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => setToast(null), 3500);
    };

    (async () => {
      // three.js touches window at import time, so load it client-side only
      const { GalaxyEngine } = await import("@/lib/engine");
      if (disposed || !mountRef.current) return;
      const engine = new GalaxyEngine(mountRef.current);
      engineRef.current = engine;
      engine.onCountChange = setCount;
      engine.onHover = setHover;

      const existing = await loadContributions();
      if (disposed) return;
      existing.forEach((c) => engine.addContribution(c, false));

      unsubscribe = subscribe({
        onInsert: (c) => {
          if (engine.has(c.id)) return;
          engine.addContribution(c, true);
          flash(c.message ? `“${c.message}” just joined the galaxy ✦` : "Someone just joined the galaxy ✦");
        },
        onPresence: setOnline,
      });
    })();

    return () => {
      disposed = true;
      unsubscribe();
      clearTimeout(toastTimer);
      engineRef.current?.dispose();
      engineRef.current = null;
    };
  }, []);

  const startCamera = async () => {
    const engine = engineRef.current;
    if (!engine) return;
    setCamera("starting");
    setCamera(await engine.startCamera());
  };

  const changeText = (value: string) => {
    setText(value);
    engineRef.current?.setText(value);
  };

  const release = async () => {
    const engine = engineRef.current;
    if (!engine || releasing) return;
    const result = engine.release();
    if (!result) return;
    setReleasing(true);
    saveContribution(result.contribution);
    await result.landed;
    setReleasing(false);
  };

  const switchMode = (next: Mode) => {
    setMode(next);
    engineRef.current?.setMode(next);
  };

  const live = camera === "live";

  return (
    <main className="relative h-dvh w-full overflow-hidden bg-[#020107] text-white select-none">
      <div ref={mountRef} className="absolute inset-0" />

      {/* top bar */}
      <header className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between p-5 sm:p-7">
        <div>
          <h1 className="text-sm font-medium tracking-[0.35em] text-white/90 uppercase">
            Galaxy of Us
          </h1>
          <p className="mt-1 text-xs text-white/45">
            {count.toLocaleString()} {count === 1 ? "person" : "people"} in the galaxy
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-white/55">
          <span
            className={`h-1.5 w-1.5 rounded-full ${isOnline ? "bg-emerald-400 shadow-[0_0_8px_#34d399]" : "bg-amber-400"}`}
          />
          {isOnline ? `${online} here now` : "Local mode"}
        </div>
      </header>

      {/* intro */}
      {!live && mode === "mirror" && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-[radial-gradient(ellipse_at_center,rgba(2,1,7,0.6)_0%,rgba(2,1,7,0.3)_30%,transparent_55%)] px-6 text-center">
          <p className="max-w-md text-2xl font-light leading-snug text-white/90 sm:text-3xl">
            Become words of light.
          </p>
          <p className="mt-3 max-w-sm text-sm text-white/50">
            Turn on your camera to see yourself written in letters, then release yourself
            into a galaxy made of everyone who came before you.
          </p>
          <button
            onClick={startCamera}
            disabled={camera === "starting"}
            className="mt-8 rounded-full border border-white/20 bg-white/10 px-6 py-3 text-sm backdrop-blur transition hover:bg-white/20 disabled:opacity-50"
          >
            {camera === "starting" ? "Starting…" : "Turn on camera"}
          </button>
          {camera === "denied" && (
            <p className="mt-4 text-xs text-rose-300/80">
              Camera access was blocked. Allow it in your browser settings and try again.
            </p>
          )}
          <button
            onClick={() => switchMode("explore")}
            className="mt-4 text-xs text-white/40 underline-offset-4 hover:text-white/70 hover:underline"
          >
            or just explore the galaxy
          </button>
        </div>
      )}

      {/* controls */}
      {(live || mode === "explore") && (
        <footer className="absolute inset-x-0 bottom-0 flex flex-col items-center gap-3 p-6 sm:p-8">
          {mode === "mirror" ? (
            <>
              <input
                value={text}
                onChange={(e) => changeText(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && release()}
                maxLength={MAX_MESSAGE_LENGTH}
                placeholder={`Your words (optional) — default: “${DEFAULT_TEXT}”`}
                aria-label="Your words"
                className="w-full max-w-md rounded-full border border-white/15 bg-black/40 px-5 py-2.5 text-center text-sm text-white placeholder:text-white/35 backdrop-blur outline-none focus:border-white/40"
              />
              <button
                onClick={release}
                disabled={releasing}
                className="rounded-full bg-white px-7 py-3 text-sm font-medium text-black shadow-[0_0_40px_rgba(180,160,255,0.45)] transition hover:scale-[1.03] disabled:scale-100 disabled:opacity-40"
              >
                {releasing ? "Drifting into the galaxy…" : "Release yourself ✦"}
              </button>
              <button
                onClick={() => switchMode("explore")}
                className="text-xs text-white/45 hover:text-white/80"
              >
                Explore the galaxy
              </button>
            </>
          ) : (
            <>
              <p className="text-xs text-white/40">
                Drag to orbit · scroll to zoom · hover a portrait to read it
              </p>
              <button
                onClick={() => switchMode("mirror")}
                className="rounded-full border border-white/20 bg-white/10 px-6 py-2.5 text-sm backdrop-blur hover:bg-white/20"
              >
                Back to mirror
              </button>
            </>
          )}
        </footer>
      )}

      {/* message of the portrait under the pointer */}
      {hover && mode === "explore" && (
        <div
          className="pointer-events-none fixed z-10 max-w-xs -translate-x-1/2 -translate-y-full rounded-xl border border-white/15 bg-black/60 px-3 py-2 text-sm text-white/90 backdrop-blur"
          style={{ left: hover.x, top: hover.y - 14 }}
        >
          {hover.message ? `“${hover.message}”` : <span className="text-white/50">{DEFAULT_TEXT}</span>}
        </div>
      )}

      {toast && (
        <div className="pointer-events-none absolute left-1/2 top-20 max-w-[90vw] -translate-x-1/2 truncate rounded-full border border-white/15 bg-white/10 px-4 py-2 text-xs text-white/80 backdrop-blur">
          {toast}
        </div>
      )}
    </main>
  );
}
