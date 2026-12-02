import { useCallback, useEffect, useState } from 'react';
import {
  fetchRegistrations,
  createRegistration,
  deleteRegistration,
  startRegistration,
  submitRegistrationCode,
  cancelRegistration,
  setRegistrationStatus,
} from '../api/registrations';
import { androidPhones } from '../api/android';
import { errorMessage } from '../api/client';
import RegistrationForm from '../components/RegistrationForm';
import { formatDate } from '../components/StatusBadge';

const POLL_MS = 4000;
const MAX_ATTEMPTS = 3;

// Кольори беремо з наявних бейджів статусів, щоб сторінка виглядала як решта CRM.
const STATUS = {
  new: { label: 'Нова', badge: 'auth-unknown', edge: 'idle' },
  in_progress: { label: 'Реєструється', badge: 'post-status-active', edge: 'warning' },
  awaiting_code: { label: 'Чекає код', badge: 'post-status-active', edge: 'warning' },
  registered: { label: 'Зареєстровано', badge: 'auth-authorized', edge: 'success' },
  used: { label: 'Пошта використана', badge: 'auth-blocked', edge: 'warning' },
  failed: { label: 'Збій', badge: 'auth-failed', edge: 'danger' },
};

function deviceLabel(d) {
  const name = [d.manufacturer, d.model].filter(Boolean).join(' ') || d.serial;
  return name === d.serial ? name : `${name} (${d.serial})`;
}

function CodeEntry({ onSubmit, disabled }) {
  const [code, setCode] = useState('');
  const submit = (e) => {
    e.preventDefault();
    if (!code.trim()) return;
    onSubmit(code.trim());
    setCode('');
  };
  return (
    <form onSubmit={submit} style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' }}>
      <input
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="Код з листа"
        aria-label="Код підтвердження з листа"
        inputMode="numeric"
        autoComplete="one-time-code"
        style={{ width: 130 }}
      />
      <button className="btn btn-primary btn-sm" disabled={disabled || !code.trim()}>
        Передати код
      </button>
    </form>
  );
}

export default function RegistrationsPage() {
  const [items, setItems] = useState(null);
  const [phones, setPhones] = useState([]);
  const [serial, setSerial] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    try {
      setItems(await fetchRegistrations());
    } catch (err) {
      setError(errorMessage(err, 'Не вдалося завантажити записи реєстрації'));
      setItems((prev) => prev || []);
    }
  }, []);

  useEffect(() => {
    load();
    androidPhones()
      .then((r) => setPhones((r.devices || []).filter((d) => d.state !== 'absent' && d.ready !== false)))
      .catch(() => setPhones([]));
  }, [load]);

  // Поки хтось реєструється, оновлюємо стан (етап, очікування коду, результат).
  const anyRunning = (items || []).some((r) => r.running || r.status === 'in_progress' || r.status === 'awaiting_code');
  useEffect(() => {
    if (!anyRunning) return undefined;
    const t = setInterval(() => {
      if (!document.hidden) load();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [anyRunning, load]);

  const run = async (id, fn, okMessage) => {
    setError(null);
    setNotice(null);
    setBusyId(id);
    try {
      await fn();
      if (okMessage) setNotice(okMessage);
      await load();
      return true;
    } catch (err) {
      setError(errorMessage(err, 'Дія не вдалася'));
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (data) => {
    setError(null);
    try {
      await createRegistration(data);
      setNotice('Пошту додано');
      setAdding(false);
      load();
      return true;
    } catch (err) {
      setError(errorMessage(err, 'Не вдалося додати пошту'));
      return false;
    }
  };

  const handleDelete = (r) => {
    if (!window.confirm(`Видалити ${r.email}? Створений акаунт, якщо він є, залишиться.`)) return;
    run(r._id, () => deleteRegistration(r._id));
  };

  const available = (items || []).filter((r) => r.canStart).length;
  const working = (items || []).some((r) => r.running);
  const counts = (items || []).reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});

  return (
    <div>
      <div className="page-header">
        <div>
          <h2>Реєстрація акаунтів</h2>
          <p className="page-subtitle">Агент сам заповнює форму Threads, вводить код з пошти й позначає результат</p>
        </div>
        <button className="btn btn-primary" onClick={() => setAdding((v) => !v)}>
          {adding ? 'Закрити форму' : 'Додати пошту'}
        </button>
      </div>

      {error && <p className="error">{error}</p>}
      {notice && <p className="muted">{notice}</p>}

      {adding && (
        <div className="card">
          <div className="card-title">Нова пошта для реєстрації</div>
          <RegistrationForm onCreate={handleCreate} />
        </div>
      )}

      <div className="card">
        <div className="card-title-row">
          <div className="card-title">Запуск</div>
        </div>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <label className="field" style={{ minWidth: 240 }}>
            <span className="field-label">Пристрій</span>
            <select value={serial} onChange={(e) => setSerial(e.target.value)}>
              <option value="">Пристрій за замовчуванням</option>
              {phones.map((d) => (
                <option key={d.serial} value={d.serial}>
                  {deviceLabel(d)}
                </option>
              ))}
            </select>
          </label>
          <button
            className="btn btn-primary"
            disabled={!available || busyId === 'next'}
            onClick={() =>
              run('next', () => startRegistration({ serial }), 'Реєстрацію запущено: береться перша нова пошта')
            }
          >
            Зареєструвати наступну
          </button>
        </div>
        <p className="muted" style={{ margin: '10px 0 0' }}>
          {available
            ? `Вільних пошт: ${available}. Беруться лише ще не зареєстровані: нові й ті, де збій стався до запиту коду (до ${MAX_ATTEMPTS} спроб).`
            : 'Вільних пошт немає: додайте нову або поверніть використану в «Нові».'}
          {working ? ' Один пристрій виконує одну реєстрацію.' : ''}
        </p>
      </div>

      {items === null ? (
        <div className="card">
          <p className="muted">Завантаження...</p>
        </div>
      ) : items.length === 0 ? (
        <div className="empty-state">
          Пошт для реєстрації ще немає.{' '}
          <button type="button" className="link-btn" onClick={() => setAdding(true)}>
            Додати першу
          </button>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="vpn-table">
            <thead>
              <tr>
                <th>Пошта</th>
                <th>Ім'я</th>
                <th>Стан</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => {
                const st = STATUS[r.status] || STATUS.new;
                const isBusy = busyId === r._id;
                return (
                  <tr key={r._id} className="state-edge" data-state={st.edge}>
                    <td data-label="Пошта">
                      <div className="cell-title">{r.email}</div>
                      <div className="cell-sub">
                        {r.username && <>@{r.username} </>}
                        <span className="tag">{r.mail?.passwordSet ? 'код з пошти автоматично' : 'код вручну'}</span>
                      </div>
                    </td>
                    <td data-label="Ім'я">{[r.firstName, r.lastName].filter(Boolean).join(' ') || '-'}</td>
                    <td data-label="Стан">
                      <span className={`status-badge ${st.badge}`}>{st.label}</span>
                      {r.stage && <div className="cell-sub">{r.stage}</div>}
                      {r.status === 'awaiting_code' && r.running && (
                        <CodeEntry
                          disabled={isBusy}
                          onSubmit={(code) => run(r._id, () => submitRegistrationCode(r._id, code), 'Код передано агенту')}
                        />
                      )}
                      {r.lastError && ['failed', 'used'].includes(r.status) && (
                        <div className="cell-sub" title={r.lastError}>
                          {r.lastError}
                        </div>
                      )}
                      {r.status === 'registered' && (
                        <div className="cell-sub">Акаунт створено у «Акаунти» · {formatDate(r.finishedAt)}</div>
                      )}
                      {r.status === 'failed' && (
                        <div className="cell-sub">
                          Спроб: {r.attempts} з {MAX_ATTEMPTS}
                        </div>
                      )}
                    </td>
                    <td className="vpn-actions">
                      {r.running ? (
                        <button className="btn btn-sm" disabled={isBusy} onClick={() => run(r._id, () => cancelRegistration(r._id))}>
                          Скасувати
                        </button>
                      ) : (
                        <>
                          {r.canStart && (
                            <button
                              className="btn btn-primary btn-sm"
                              disabled={isBusy}
                              onClick={() => run(r._id, () => startRegistration({ id: r._id, serial }), 'Реєстрацію запущено')}
                            >
                              Запустити
                            </button>
                          )}
                          {['used', 'failed'].includes(r.status) && (
                            <button
                              className="btn btn-sm"
                              disabled={isBusy}
                              title="Скинути спроби й знову дозволити автореєстрації брати цю пошту"
                              onClick={() => run(r._id, () => setRegistrationStatus(r._id, 'new'))}
                            >
                              У нові
                            </button>
                          )}
                          <button className="btn btn-danger btn-sm" disabled={isBusy} onClick={() => handleDelete(r)}>
                            Видалити
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {items && items.length > 0 && (
        <p className="muted" style={{ marginTop: 10 }}>
          Усього {items.length}: нових {counts.new || 0}, зареєстровано {counts.registered || 0}, пошта використана{' '}
          {counts.used || 0}, збоїв {counts.failed || 0}.
        </p>
      )}
    </div>
  );
}
