import { useEffect, useRef, useState, type FormEvent } from "react";
import { CircleAlert, Eye, EyeOff, LoaderCircle, Lock } from "lucide-react";
import { api } from "../api";
import { LogoMark, LogoWordmark } from "./Logo";

interface LoginProps {
  onAuthenticated: () => void;
}

export function Login({ onAuthenticated }: LoginProps) {
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    inputRef.current?.focus();
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      onAuthenticated();
    } catch (caught) {
      if (!aliveRef.current) return;
      setError(caught instanceof Error ? caught.message : "Sign in failed. Try again.");
      setBusy(false);
      setPassword("");
      inputRef.current?.focus();
    }
  };

  return (
    <div className="login-screen">
      <div className="login-glow" aria-hidden="true" />
      <div className="login-grid" aria-hidden="true" />
      <div className="login-card">
        <div className="login-brand">
          <LogoMark size={40} />
          <div>
            <LogoWordmark />
            <span className="login-brand-sub">Web Panel</span>
          </div>
        </div>
        <h1>Sign in to your panel</h1>
        <p className="login-sub">
          OpenCode runs privately on GitHub Actions. Enter the panel password to open the live stream, tool calls and logs.
        </p>

        <form onSubmit={submit} className="login-form">
          <label className="login-label" htmlFor="panel-password">
            Panel password
          </label>
          <div className="login-field">
            <Lock size={15} aria-hidden="true" />
            <input
              id="panel-password"
              ref={inputRef}
              type={show ? "text" : "password"}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="Enter password"
              autoComplete="current-password"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={busy}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "login-error" : undefined}
            />
            <button
              type="button"
              className="login-eye"
              onClick={() => setShow((value) => !value)}
              aria-label={show ? "Hide password" : "Show password"}
              title={show ? "Hide password" : "Show password"}
              tabIndex={-1}
            >
              {show ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>

          {error ? (
            <div className="login-error" id="login-error" role="alert">
              <CircleAlert size={14} />
              <span>{error}</span>
            </div>
          ) : null}

          <button type="submit" className="login-submit" disabled={busy || !password}>
            {busy ? <LoaderCircle size={16} className="spin" /> : null}
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>

        <div className="login-foot">
          <span className="login-foot-dot" />
          Your session stays on this device. Requests and logs never appear in public Actions output.
        </div>
      </div>
    </div>
  );
}
