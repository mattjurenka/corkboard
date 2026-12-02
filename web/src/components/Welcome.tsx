// A machine's first start (bridge/onboarding.ts), before Neovim: a new
// account here, joining one from a device already in it, or recovering one
// from its phrase. The page goes on to start Neovim once done is called.

import { useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import { cn } from "@/lib/utils";

type Join = { code?: string; qr?: string; expires?: number; sas?: string; accepted?: boolean; account?: string; name?: string; by?: string; error?: string } | null;
export type AccountCall = (
  path: string,
  body?: unknown,
) => Promise<{ error?: string; account?: string; phrase?: string; join?: Join; invite?: boolean; offline?: boolean }>;

// A new account wants an invite from the relay, or the relay wasn't reached
// (then it can be made on this machine only); its phrase, then three of its
// words said back.
type Step =
  | { at: "choose" }
  | { at: "invite" }
  | { at: "offline" }
  | { at: "phrase"; words: string[] }
  | { at: "check"; words: string[]; ask: number[] }
  | { at: "join"; join: Join }
  | { at: "recover" };

// Three of the phrase's words, by place, in order.
export const pickThree = (n: number, random = Math.random) => {
  const at = new Set<number>();
  while (at.size < Math.min(3, n)) at.add(Math.floor(random() * n));
  return [...at].sort((a, b) => a - b);
};

// The time left on a code, m:ss.
export const left = (expires: number, now: number) => {
  const s = Math.max(0, Math.ceil((expires - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

// What the bridge says of a code that ended (bridge/onboarding.ts's EXPIRED).
const EXPIRED = "that code expired";

const CHOICES = [
  ["create", "make a new account"],
  ["join", "join an account"],
  ["recover", "recover an account"],
] as const;

// The join's code and this machine's key (pairing.ts's qrPayload), for a
// phone to scan: dark on light, whatever the theme, with its quiet border.
export function Qr({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const qr = encode(text, { ecc: "M", border: 2 });
    let d = "";
    qr.data.forEach((row, y) => row.forEach((dark, x) => dark && (d += `M${x} ${y}h1v1h-1z`)));
    return { size: qr.size, path: d };
  }, [text]);
  return (
    <svg role="img" aria-label="pairing code" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="mx-auto mt-half block w-[24ch] max-w-full bg-white">
      <path d={path} fill="black" />
    </svg>
  );
}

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
  const [invite, setInvite] = useState("");
  const [said, setSaid] = useState(["", "", ""]);
  // What c or s did with the phrase: "copied" or "saved".
  const [kept, setKept] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The account's key, under a joined account's name, on d.
  const [details, setDetails] = useState(false);
  // The code on show is a new one, the one before having expired.
  const [renewed, setRenewed] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const line = useRef<HTMLInputElement>(null);
  const words = useRef<(HTMLInputElement | null)[]>([]);
  // Bumped by back: an answer that comes after it is for a step left.
  const turn = useRef(0);
  // Bumped by each answer to a call: a poll asked before one is older news.
  const answered = useRef(0);

  useEffect(() => {
    if (step.at === "recover") field.current?.focus();
    else if (step.at === "invite") line.current?.focus();
    else if (step.at === "check") words.current[0]?.focus();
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
    if (what === "create") return create();
    setStep({ at: "join", join: null });
    const r = await go("/account/join");
    if (r.join) setStep({ at: "join", join: r.join });
  };
  const create = async (body?: { invite?: string; local?: true }) => {
    const r = await go("/account/create", body);
    if (r.phrase) setStep({ at: "phrase", words: r.phrase.split(" ") });
    else if (r.invite) setStep({ at: "invite" });
    else if (r.offline) setStep({ at: "offline" });
  };
  const keep = async (how: "copy" | "save", text: string) => {
    try {
      if (how === "copy") await navigator.clipboard.writeText(text);
      else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([`${text}\n`], { type: "text/plain" }));
        a.download = "corkboard-recovery-phrase.txt";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      }
      setKept(how === "copy" ? "copied" : "saved");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  // The three words, or the first one not said yet.
  const check = (s: Extract<Step, { at: "check" }>) => {
    const empty = said.findIndex((w) => !w.trim());
    if (empty >= 0) return words.current[empty]?.focus();
    if (s.ask.every((at, i) => said[i].trim().toLowerCase() === s.words[at].toLowerCase())) return done();
    setError("those aren't the words");
  };
  const renewals = useRef(0);
  const renew = () => {
    turn.current++;
    void choose(CHOICES.findIndex(([what]) => what === "join"));
  };
  // The user's own ask for a new code: it starts the count of automatic ones over.
  const again = () => {
    renewals.current = 0;
    renew();
  };
  // A code that expired: a new one at once, and a line saying so, rather
  // than the relay's words and a key to press. Not more than a few in a
  // row, so a relay that keeps ending them says so. The count starts over only
  // with the user's own ask (again), not with a new code on screen.
  const expired = step.at === "join" && step.join?.error === EXPIRED;
  useEffect(() => {
    if (!expired || renewals.current >= 3) return;
    renewals.current++;
    setRenewed(true);
    renew();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expired]);
  const back = () => {
    if (step.at === "join") void call("/account/join/cancel").catch(() => {});
    turn.current++;
    setBusy(false);
    setError(undefined);
    setRenewed(false);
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
  const showPhrase = (w: string[]) => {
    setError(undefined);
    setStep({ at: "phrase", words: w });
  };
  const toCheck = (w: string[]) => {
    setSaid(["", "", ""]);
    setError(undefined);
    setStep({ at: "check", words: w, ask: pickThree(w.length) });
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
    } else if (step.at === "invite") {
      if (k === "Escape") back();
      else if (e.ctrlKey && k === "l") void create({ local: true });
      else if (k === "Enter" && invite.trim()) void create({ invite: invite.trim() });
      else return;
    } else if (step.at === "offline") {
      if (k === "Escape") back();
      else if (k === "l") void create({ local: true });
      else if (k === "Enter") void create();
      else return;
    } else if (step.at === "phrase") {
      const text = step.words.join(" ");
      if (k === "Enter") toCheck(step.words);
      else if (k === "c") void keep("copy", text);
      else if (k === "s") void keep("save", text);
      else return;
    } else if (step.at === "check") {
      if (k === "Escape") showPhrase(step.words);
      else if (k === "Enter") check(step);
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
        ) : step.at === "invite" ? (
          <>
            <p className="mt-row">invite</p>
            <input
              ref={line}
              value={invite}
              onChange={(e) => setInvite(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              aria-label="invite"
              className="mt-half w-full border bg-muted px-ch outline-none focus:border-primary"
            />
          </>
        ) : step.at === "offline" ? null : step.at === "check" ? (
          <>
            <p className="mt-row">recovery phrase</p>
            <ol className="mt-half">
              {step.ask.map((at, i) => (
                <li key={at} className="flex gap-ch">
                  <label htmlFor={`word-${at}`} className="text-muted-foreground">
                    {String(at + 1).padStart(2)}.
                  </label>
                  <input
                    id={`word-${at}`}
                    ref={(el) => void (words.current[i] = el)}
                    value={said[i]}
                    onChange={(e) => setSaid((s) => s.map((w, j) => (j === i ? e.target.value : w)))}
                    spellCheck={false}
                    autoComplete="off"
                    className="flex-1 border bg-muted px-ch outline-none focus:border-primary"
                  />
                </li>
              ))}
            </ol>
          </>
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
            {renewed && <p className="text-center text-muted-foreground">the last code expired; this one is new</p>}
            {join.qr && !stay && <Qr text={join.qr} />}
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
          ) : step.at === "invite" ? (
            <>
              {hint("esc", "back", back)}
              {hint("^l", "on this machine only", () => void create({ local: true }))}
              {hint("⏎", "make it", () => invite.trim() && void create({ invite: invite.trim() }), true)}
            </>
          ) : step.at === "offline" ? (
            <>
              {hint("esc", "back", back)}
              {hint("l", "on this machine only", () => void create({ local: true }))}
              {hint("⏎", "again", () => void create(), true)}
            </>
          ) : step.at === "phrase" ? (
            <>
              {hint("c", kept === "copied" ? "copied" : "copy", () => void keep("copy", step.words.join(" ")))}
              {hint("s", kept === "saved" ? "saved" : "save", () => void keep("save", step.words.join(" ")))}
              {hint("⏎", "written down", () => toCheck(step.words), true)}
            </>
          ) : step.at === "check" ? (
            <>
              {hint("esc", "back", () => showPhrase(step.words))}
              {hint("⏎", "done", () => check(step), true)}
            </>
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
