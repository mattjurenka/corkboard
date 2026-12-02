// A machine's first start (bridge/onboarding.ts), before Neovim: a new
// account here, joining one from a device already in it, or recovering one
// from its phrase. The page goes on to start Neovim once done is called.

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

type Join = { code?: string; expires?: number; sas?: string; accepted?: boolean; account?: string; name?: string; by?: string; error?: string } | null;
export type AccountCall = (path: string, body?: unknown) => Promise<{ error?: string; account?: string; phrase?: string; join?: Join }>;

type Step = { at: "choose" } | { at: "phrase"; words: string[] } | { at: "join"; join: Join } | { at: "recover" };

// The time left on a code, m:ss.
export const left = (expires: number, now: number) => {
  const s = Math.max(0, Math.ceil((expires - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const CHOICES = [
  ["create", "make a new account"],
  ["join", "join an account"],
  ["recover", "recover an account"],
] as const;

// The bridge didn't answer the start's question (main.tsx's welcome): what
// it said, and ⏎ to ask again, never an empty window.
export function NoAnswer({ error, again }: { error: string; again: () => void }) {
  return (
    <div className="fixed inset-0 flex items-center justify-center bg-background font-mono text-foreground">
      <div
        role="alertdialog"
        aria-label="corkboard"
        tabIndex={-1}
        ref={(el) => el?.focus()}
        onKeyDown={(e) => e.key === "Enter" && again()}
        className="flex w-[min(60ch,calc(100%-2ch))] flex-col border border-primary bg-background px-2ch pt-half pb-half outline-none"
      >
        <p className="text-primary">corkboard</p>
        <p className="mt-row">the bridge didn't answer</p>
        <p className="mt-half break-words text-blocked">{error}</p>
        <p className="mt-half flex justify-end border-t pt-half">
          <button type="button" onClick={again} className="cursor-pointer bg-primary px-half font-bold text-primary-foreground">
            ⏎ again
          </button>
        </p>
      </div>
    </div>
  );
}

// A join already under way (another tab's, or before a reload) is picked up.
export function Welcome({ call, done, resume }: { call: AccountCall; done: () => void; resume?: Join }) {
  const [step, setStep] = useState<Step>(resume ? { at: "join", join: resume } : { at: "choose" });
  const [pick, setPick] = useState(0);
  const [phrase, setPhrase] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The account's key, under a joined account's name, on d.
  const [details, setDetails] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // Bumped by back: an answer that comes after it is for a step left.
  const turn = useRef(0);
  // Bumped by each answer to a call: a poll asked before one is older news.
  const answered = useRef(0);

  useEffect(() => {
    if (step.at === "recover") field.current?.focus();
    else box.current?.focus();
  }, [step.at]);

  // The other device's approval comes to the bridge, and from it here.
  const joining = step.at === "join" && !step.join?.account && !step.join?.error;
  useEffect(() => {
    if (!joining) return;
    const at = turn.current;
    const t = setInterval(async () => {
      setNow(Date.now());
      const asked = answered.current;
      const r = await call("/account").catch(() => undefined);
      if (!r || at !== turn.current || asked !== answered.current) return;
      // A join seen and then gone was ended elsewhere (another tab's esc).
      setStep((s) => (r.join ? { at: "join", join: r.join } : s.at === "join" && s.join ? { at: "choose" } : s));
    }, 1000);
    return () => clearInterval(t);
  }, [joining, call]);

  const go = async (path: string, body?: unknown) => {
    const at = turn.current;
    setBusy(true);
    setError(undefined);
    const r = await call(path, body).catch((e: Error) => ({ error: e.message }) as Awaited<ReturnType<AccountCall>>);
    if (at !== turn.current) return {};
    answered.current++;
    setBusy(false);
    if (r.error) setError(r.error);
    return r;
  };

  const choose = async (i: number) => {
    const what = CHOICES[i][0];
    if (what === "recover") return setStep({ at: "recover" });
    if (what === "create") {
      const r = await go("/account/create");
      if (r.phrase) setStep({ at: "phrase", words: r.phrase.split(" ") });
      return;
    }
    setStep({ at: "join", join: null });
    const r = await go("/account/join");
    if (r.join) setStep({ at: "join", join: r.join });
  };
  const again = () => {
    turn.current++;
    void choose(CHOICES.findIndex(([what]) => what === "join"));
  };
  const back = () => {
    if (step.at === "join") void call("/account/join/cancel").catch(() => {});
    turn.current++;
    setBusy(false);
    setError(undefined);
    setStep({ at: "choose" });
  };
  const recover = async () => {
    const r = await go("/account/recover", { phrase });
    if (r.account) done();
  };
  const answer = async (ok: boolean) => {
    const r = await go("/account/join/confirm", { ok });
    if (r.join) setStep({ at: "join", join: r.join });
  };

  const join = step.at === "join" ? step.join : null;
  const sas = join?.sas && !join.account && !join.error;
  // The digits said to match: the join goes on, and esc doesn't leave it.
  const stay = !!join?.accepted && !join.error;

  const keys = (e: React.KeyboardEvent) => {
    if (busy) return;
    const k = e.key;
    if (step.at === "choose") {
      const n = Number(k);
      if (n >= 1 && n <= CHOICES.length) void choose(n - 1);
      else if (k === "ArrowDown" || k === "j") setPick((p) => (p + 1) % CHOICES.length);
      else if (k === "ArrowUp" || k === "k") setPick((p) => (p + CHOICES.length - 1) % CHOICES.length);
      else if (k === "Enter") void choose(pick);
      else return;
    } else if (step.at === "phrase") {
      if (k === "Enter") done();
      else return;
    } else if (step.at === "recover") {
      if (k === "Escape") back();
      else if (k === "Enter" && !e.shiftKey) void recover();
      else return;
    } else if (join?.account) {
      if (k === "Enter") done();
      else if (k === "d") setDetails((d) => !d);
      else return;
    } else if (sas) {
      if (k === "Enter" || k === "y") void answer(true);
      else if (k === "n") void answer(false);
      else if (k === "Escape") back();
      else return;
    } else if (join?.error && k === "Enter") again();
    else if (k === "Escape" && !stay) back();
    else return;
    e.preventDefault();
  };

  const hint = (k: string, what: string, act: () => void, main = false) => (
    <button
      type="button"
      onClick={act}
      disabled={busy}
      className={cn("cursor-pointer px-half", main ? "bg-primary font-bold text-primary-foreground" : "hover:bg-accent")}
    >
      {main ? (
        `${k} ${what}`
      ) : (
        <>
          <span className="text-primary">{k}</span> {what}
        </>
      )}
    </button>
  );

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-background font-mono text-foreground">
      <div
        ref={box}
        role="dialog"
        aria-label="corkboard"
        tabIndex={-1}
        onKeyDown={keys}
        className="flex w-[min(60ch,calc(100%-2ch))] flex-col border border-primary bg-background px-2ch pt-half pb-half outline-none"
      >
        <p className="text-primary">corkboard</p>
        {step.at === "choose" ? (
          <ol className="mt-row">
            {CHOICES.map(([, label], i) => (
              <li key={label}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void choose(i)}
                  onMouseEnter={() => setPick(i)}
                  className={cn("w-full cursor-pointer px-ch text-left", i === pick && "bg-selection")}
                >
                  <span className="text-primary">{i + 1}</span> {label}
                </button>
              </li>
            ))}
          </ol>
        ) : step.at === "phrase" ? (
          <>
            <p className="mt-row">recovery phrase</p>
            <ol className="mt-half grid grid-cols-2 gap-x-2ch sm:grid-cols-4">
              {step.words.map((w, i) => (
                <li key={i}>
                  <span className="text-muted-foreground">{String(i + 1).padStart(2)}.</span> {w}
                </li>
              ))}
            </ol>
          </>
        ) : step.at === "recover" ? (
          <>
            <p className="mt-row">recovery phrase</p>
            <textarea
              ref={field}
              value={phrase}
              onChange={(e) => setPhrase(e.target.value)}
              rows={4}
              spellCheck={false}
              autoComplete="off"
              aria-label="recovery phrase"
              className="mt-half w-full resize-none border bg-muted px-ch outline-none focus:border-primary"
            />
          </>
        ) : join?.account ? (
          <>
            <p className="mt-row">
              joined{join.name && <> as <span className="text-primary">{join.name}</span></>}
            </p>
            {join.by && (
              <p>
                approved by <span className="text-primary">{join.by}</span>
              </p>
            )}
            {details && <p className="mt-half break-words text-muted-foreground">account {join.account}</p>}
          </>
        ) : sas ? (
          <>
            <p className="mt-row">Pair a device</p>
            <p className="mt-half text-center text-large font-bold tracking-[0.3ch] text-primary">{`${join.sas!.slice(0, 3)} ${join.sas!.slice(3)}`}</p>
          </>
        ) : join?.code && !join.error ? (
          <>
            <p className="mt-row">Pair a device</p>
            <p className="mt-half text-center text-large font-bold tracking-[0.3ch] text-primary">{join.code}</p>
            <p className="mt-half">
              on a device in the account: <span className="text-primary">ctrl+shift+p</span> Pair a device, and type this code
            </p>
            <p className="text-muted-foreground">{stay ? "joining…" : `waiting for it${join.expires ? ` · ${left(join.expires, now)}` : ""}`}</p>
          </>
        ) : !join?.error ? (
          <p className="mt-row text-muted-foreground">…</p>
        ) : null}
        {(error ?? join?.error) && <p className="mt-half break-words text-blocked">{error ?? join?.error}</p>}
        <p className="mt-half flex flex-wrap items-baseline justify-end gap-x-2ch border-t pt-half">
          {step.at === "choose" ? (
            hint("⏎", "choose", () => void choose(pick), true)
          ) : step.at === "phrase" ? (
            hint("⏎", "written down", done, true)
          ) : step.at === "recover" ? (
            <>
              {hint("esc", "back", back)}
              {hint("⏎", "recover", () => void recover(), true)}
            </>
          ) : join?.account ? (
            <>
              {hint("d", details ? "hide details" : "details", () => setDetails((d) => !d))}
              {hint("⏎", "start", done, true)}
            </>
          ) : sas ? (
            <>
              {hint("esc", "back", back)}
              {hint("n", "no", () => void answer(false))}
              {hint("⏎", "they match", () => void answer(true), true)}
            </>
          ) : join?.error ? (
            <>
              {hint("esc", "back", back)}
              {hint("⏎", "new code", again, true)}
            </>
          ) : stay ? null : (
            hint("esc", "back", back)
          )}
        </p>
      </div>
    </div>
  );
}
