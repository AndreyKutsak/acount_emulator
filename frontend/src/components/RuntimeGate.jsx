import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { activate, fetchRuntime, resetRuntime, syncRuntime } from '../api/runtime';

// Конфігурація застосунку. Поки вона недійсна, замість застосунку показується
// екран активації. Стан приходить з /api/runtime/state; сервер сам звіряє ключ
// із джерелом і перевіряє підпис відповіді.

const RuntimeContext = createContext(null);
export const useRuntime = () => useContext(RuntimeContext);

const RESYNC_MS = 5 * 60 * 1000;

function humanDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? `${m[3]}.${m[2]}.${m[1]}` : '';
}

function days(n) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return `${n} днів`;
  if (b === 1) return `${n} день`;
  if (b >= 2 && b <= 4) return `${n} дні`;
  return `${n} днів`;
}

export default function RuntimeGate({ children }) {
  const [state, setState] = useState(null);
  const [loadError, setLoadError] = useState(null);

  const refresh = useCallback(async () => {
    try {
      setState(await fetchRuntime());
      setLoadError(null);
    } catch {
      setLoadError('Сервер застосунку не відповідає. Перевірте, що backend запущено, і оновіть сторінку.');
    }
  }, []);

  useEffect(() => {
    refresh();
    const onEvent = (e) => (e.detail ? setState(e.detail) : refresh());
    window.addEventListener('treds:runtime', onEvent);
    const timer = setInterval(refresh, RESYNC_MS);
    return () => {
      window.removeEventListener('treds:runtime', onEvent);
      clearInterval(timer);
    };
  }, [refresh]);

  const reset = async () => setState(await resetRuntime());

  if (!state) {
    return (
      <div className="rc-screen">
        <div className="rc-panel">
          <Brand />
          {loadError ? (
            <div className="rc-state is-danger" role="alert">
              {loadError}
            </div>
          ) : (
            <p className="muted">Хвилинку...</p>
          )}
        </div>
      </div>
    );
  }

  if (!state.ready) return <ActivateScreen state={state} onState={setState} />;

  return <RuntimeContext.Provider value={{ state, reset }}>{children}</RuntimeContext.Provider>;
}

function Brand() {
  return (
    <div className="rc-brand">
      <span className="brand-mark" aria-hidden="true">
        T
      </span>
      <div>
        <div className="brand-name">Treds</div>
        <div className="brand-tag">пульт керування</div>
      </div>
    </div>
  );
}

function ActivateScreen({ state, onState }) {
  const [login, setLogin] = useState(state.login || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(null); // 'activate' | 'sync'
  const [shown, setShown] = useState(state);

  useEffect(() => setShown(state), [state]);

  const configured = state.reason !== 'not_configured';
  const problem = shown.reason && shown.reason !== 'setup_required' ? shown : null;
  const canResync = configured && state.login && ['offline', 'clock', 'expired', 'not_started', 'inactive'].includes(state.reason);

  const submit = async (e) => {
    e.preventDefault();
    setBusy('activate');
    try {
      const s = await activate(login.trim(), password);
      if (s.ready) onState(s);
      else setShown(s);
    } catch {
      setShown({ reason: 'network', message: 'Сервер застосунку не відповідає. Перевірте, що backend запущено.' });
    } finally {
      setBusy(null);
    }
  };

  const resync = async () => {
    setBusy('sync');
    try {
      const s = await syncRuntime();
      onState(s);
      setShown(s.lastCheckError ? { ...s, message: s.lastCheckError } : s);
    } catch {
      setShown({ reason: 'network', message: 'Сервер застосунку не відповідає. Перевірте, що backend запущено.' });
    } finally {
      setBusy(null);
    }
  };

  const tone = ['offline', 'clock', 'network', 'not_started'].includes(problem?.reason) ? 'is-warning' : 'is-danger';

  return (
    <main className="rc-screen">
      <form className="rc-panel" onSubmit={submit} noValidate>
        <Brand />
        <div className="rc-heading">
          <h1>Активація застосунку</h1>
          <p className="muted">Логін і ключ видає адміністратор.</p>
        </div>

        {problem && (
          <div className={`rc-state ${tone}`} role="alert">
            <strong>{problem.message}</strong>
            {problem.contact && <span>Щоб отримати доступ, напишіть: {problem.contact}</span>}
          </div>
        )}

        {configured && (
          <>
            <label className="rc-field">
              <span>Логін</span>
              <input
                value={login}
                onChange={(e) => setLogin(e.target.value)}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus={!login}
                required
              />
            </label>
            <label className="rc-field">
              <span>Ключ</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                autoFocus={Boolean(login)}
                required
              />
            </label>
            <button type="submit" className="btn btn-primary rc-submit" disabled={Boolean(busy) || !login.trim() || !password}>
              {busy === 'activate' ? 'Перевіряю...' : 'Активувати'}
            </button>
            {canResync && (
              <button type="button" className="btn rc-submit" onClick={resync} disabled={Boolean(busy)}>
                {busy === 'sync' ? 'Оновлюю...' : `Оновити для ${state.login}`}
              </button>
            )}
          </>
        )}

        {state.deviceId && (
          <p className="rc-device">
            Код цього встановлення: <code>{state.deviceId}</code>
          </p>
        )}
      </form>
    </main>
  );
}

// Смуга вгорі: термін добігає кінця або немає зв'язку із джерелом.
export function RuntimeBanner() {
  const ctx = useRuntime();
  const s = ctx?.state;
  if (!s || s.owner || !s.ready || (!s.warn && !s.offline)) return null;
  const until = humanDate(s.until);
  return (
    <div className="rc-banner" role="status">
      {s.warn && (
        <span>
          {s.daysLeft <= 0
            ? `Сьогодні останній день (${until}).`
            : `Термін дії до ${until}: лишилось ${days(s.daysLeft)}.`}{' '}
          Щоб продовжити, зверніться до адміністратора{s.contact ? `: ${s.contact}` : ''}.
        </span>
      )}
      {s.offline && <span>Немає зв'язку із джерелом конфігурації. Без нього застосунок працюватиме не довше доби.</span>}
    </div>
  );
}

// Низ бічної панелі: активний логін, термін і кнопка виходу.
export function RuntimeFooter() {
  const ctx = useRuntime();
  const s = ctx?.state;
  if (!s) return null;
  if (s.owner) return <div className="rc-footer muted">Локальна конфігурація</div>;
  return (
    <div className="rc-footer">
      <div>
        <div className="rc-footer-login">{s.login}</div>
        <div className="muted">до {humanDate(s.until)}</div>
      </div>
      <button type="button" className="link-btn" onClick={ctx.reset}>
        Вийти
      </button>
    </div>
  );
}
