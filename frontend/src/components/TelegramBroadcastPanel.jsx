import { Fragment, useEffect, useRef, useState } from 'react';
import {
  fetchTelegramChats,
  fetchTelegramLimits,
  fetchBroadcastStatus,
  fetchBroadcastTasks,
  createBroadcastTask,
  updateBroadcastTask,
  deleteBroadcastTask,
  runBroadcastTask,
  fetchBroadcastLogs,
  validateBroadcastLinks,
  checkBroadcastLinks,
} from '../api/telegram';
import { errorMessage } from '../api/client';
import { formatDate } from './StatusBadge';
import Modal from './Modal';
import LinkCheck from './LinkCheck';

// Понеділок першим, значення як у Date#getDay (0 = неділя).
const WEEKDAYS = [
  { value: 1, label: 'Пн' },
  { value: 2, label: 'Вт' },
  { value: 3, label: 'Ср' },
  { value: 4, label: 'Чт' },
  { value: 5, label: 'Пт' },
  { value: 6, label: 'Сб' },
  { value: 0, label: 'Нд' },
];

const POLICIES = [
  {
    id: 'telegram',
    label: 'Лише Telegram-групи',
    hint: 'Повідомлення з посиланням на сторонній сайт не збережеться і не надішлеться',
  },
  {
    id: 'any',
    label: 'Будь-який сайт',
    hint: 'Дозволені й Telegram-групи, і сторонні сайти',
  },
];

const POLICY_LABEL = Object.fromEntries(POLICIES.map((p) => [p.id, p.label]));

const TYPE_LABELS = { channel: 'канал', supergroup: 'група', group: 'група' };

const LOG_STATUS = {
  sent: { label: 'надіслано', className: 'auth-authorized' },
  skipped: { label: 'пауза', className: 'auth-unknown' },
  failed: { label: 'не надіслано', className: 'auth-failed' },
};

const browserTimezone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Kyiv';
  } catch {
    return 'Europe/Kyiv';
  }
};

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};

function intervalText(minutes) {
  if (minutes < 60) return `${minutes} хв`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h % 24 === 0 && !m) return h === 24 ? 'добу' : `${h / 24} доби`;
  return m ? `${h} год ${m} хв` : `${h} год`;
}

function daysText(days) {
  if (days.length === 7) return 'щодня';
  return WEEKDAYS.filter((d) => days.includes(d.value))
    .map((d) => d.label)
    .join(', ');
}

function formatTime(date) {
  const d = new Date(date);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

// Скільки реально вийде за день: інтервал у межах робочого вікна, але не більше ліміту.
function perDayEstimate(schedule) {
  const from = toMinutes(schedule.activeFrom);
  const to = toMinutes(schedule.activeTo);
  const interval = Number(schedule.intervalMinutes);
  if (from === null || to === null || to <= from || !interval) return null;
  return Math.min(Number(schedule.maxPerDay) || 0, Math.floor((to - from) / interval) + 1);
}

function defaultForm(chat) {
  return {
    chatId: chat?.id || '',
    linkPolicy: 'telegram',
    messages: [''],
    enabled: true,
    intervalUnit: 'hour',
    schedule: {
      timezone: browserTimezone(),
      days: [0, 1, 2, 3, 4, 5, 6],
      activeFrom: '09:00',
      activeTo: '21:00',
      intervalMinutes: 180,
      jitterMinutes: 15,
      maxPerDay: 3,
    },
  };
}

function formFromTask(task) {
  return {
    chatId: task.chatId,
    linkPolicy: task.linkPolicy,
    messages: task.messages.length ? task.messages : [''],
    enabled: task.enabled,
    intervalUnit: task.schedule.intervalMinutes % 60 === 0 ? 'hour' : 'min',
    schedule: { ...task.schedule },
  };
}

function NumberField({ label, value, onChange, min, max, hint }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))}
      />
      {hint && <span className="muted" style={{ fontSize: 12 }}>{hint}</span>}
    </label>
  );
}

function ChatSelect({ chats, value, onChange, presetChat }) {
  if (chats === null) {
    return (
      <select disabled>
        <option>Завантаження чатів...</option>
      </select>
    );
  }
  const list = presetChat && !chats.some((c) => c.id === presetChat.id) ? [presetChat, ...chats] : chats;
  const writable = list.filter((c) => c.canWrite !== false);
  const readOnly = list.filter((c) => c.canWrite === false);
  const option = (c) => (
    <option key={c.id} value={c.id} disabled={c.canWrite === false}>
      {c.title}
      {c.username ? ` (@${c.username})` : ''}, {TYPE_LABELS[c.type] || c.type}
      {c.canWrite === false ? `: ${c.writeBlock}` : ''}
    </option>
  );
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} required>
      <option value="">Оберіть групу або канал</option>
      {writable.length > 0 && <optgroup label="Можна писати">{writable.map(option)}</optgroup>}
      {readOnly.length > 0 && <optgroup label="Лише читання">{readOnly.map(option)}</optgroup>}
    </select>
  );
}

function BroadcastForm({ account, task, presetChat, onClose, onSaved }) {
  const [form, setForm] = useState(task ? formFromTask(task) : defaultForm(presetChat));
  const [chats, setChats] = useState(task ? [] : null);
  const [quotas, setQuotas] = useState(null);
  const [checks, setChecks] = useState([]);
  const [checking, setChecking] = useState(false);
  const [telegramChecked, setTelegramChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const validateGen = useRef(0);

  useEffect(() => {
    fetchTelegramLimits(account._id)
      .then((data) => setQuotas(data.quotas))
      .catch(() => setQuotas(null));
    if (!task) {
      fetchTelegramChats(account._id)
        .then(setChats)
        .catch((err) => {
          setError(errorMessage(err, 'Не вдалося завантажити чати акаунта'));
          setChats([]);
        });
    }
  }, [account._id, task]);

  // Перевірка посилань під кожним варіантом, поки текст набирається.
  useEffect(() => {
    const gen = ++validateGen.current;
    const timer = setTimeout(() => {
      validateBroadcastLinks(form.messages, form.linkPolicy)
        .then((data) => gen === validateGen.current && setChecks(data.results))
        .catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
  }, [form.messages, form.linkPolicy]);

  const setSchedule = (patch) => setForm((f) => ({ ...f, schedule: { ...f.schedule, ...patch } }));
  const setMessage = (index, text) =>
    setForm((f) => ({ ...f, messages: f.messages.map((m, i) => (i === index ? text : m)) }));
  const addMessage = () => setForm((f) => ({ ...f, messages: [...f.messages, ''] }));
  const removeMessage = (index) => setForm((f) => ({ ...f, messages: f.messages.filter((_, i) => i !== index) }));

  const toggleDay = (day) =>
    setSchedule({
      days: form.schedule.days.includes(day)
        ? form.schedule.days.filter((d) => d !== day)
        : [...form.schedule.days, day],
    });

  const unit = form.intervalUnit === 'hour' ? 60 : 1;
  const intervalValue = form.schedule.intervalMinutes === '' ? '' : form.schedule.intervalMinutes / unit;
  const setIntervalValue = (value) => setSchedule({ intervalMinutes: value === '' ? '' : Math.round(value * unit) });

  const checkInTelegram = async () => {
    setChecking(true);
    setError(null);
    try {
      const data = await checkBroadcastLinks(account._id, form.messages, form.linkPolicy);
      validateGen.current += 1; // відповідь живої перевірки, що ще в дорозі, вже застаріла
      setChecks(data.results);
      setTelegramChecked(true);
    } catch (err) {
      setError(errorMessage(err, 'Не вдалося перевірити посилання в Telegram'));
    } finally {
      setChecking(false);
    }
  };

  const filled = form.messages.filter((m) => m.trim());
  const linkErrors = checks.reduce((n, r, i) => n + (form.messages[i]?.trim() ? r.errors.length : 0), 0);
  const hasTelegramLinks = checks.some((r) => r.links.some((l) => l.kind.startsWith('tg_')));
  const withLinks = checks.some((r) => r.links.length);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const { intervalUnit, chatId, ...rest } = form;
      const payload = { ...rest, messages: filled };
      if (task) await updateBroadcastTask(task._id, payload);
      else await createBroadcastTask(account._id, { ...payload, chatId });
      onSaved();
    } catch (err) {
      // Сервер перевіряв лише заповнені варіанти: результати повертаються на їхні місця.
      const linkCheck = err?.response?.data?.linkCheck;
      if (linkCheck) {
        const positions = form.messages.map((m, i) => (m.trim() ? i : -1)).filter((i) => i >= 0);
        const placed = [];
        linkCheck.forEach((result, j) => {
          placed[positions[j]] = result;
        });
        validateGen.current += 1;
        setChecks(placed);
      }
      setError(errorMessage(err, 'Не вдалося зберегти розсилку'));
    } finally {
      setSaving(false);
    }
  };

  const s = form.schedule;
  const estimate = perDayEstimate(s);
  const perChatQuota = quotas?.enabled ? quotas.chatMessagesPerChatPerDay : null;
  const linkQuota = quotas?.enabled ? quotas.chatLinksPerDay : null;

  return (
    <Modal
      title={task ? `Розсилка: ${task.chatTitle}` : 'Нова розсилка в чат'}
      onClose={onClose}
      className="broadcast-dialog"
    >
      <form onSubmit={handleSubmit}>
        {!task && (
          <label className="field field-wide" style={{ marginBottom: 12 }}>
            <span className="field-label">Куди надсилати</span>
            <ChatSelect
              chats={chats}
              value={form.chatId}
              presetChat={presetChat}
              onChange={(chatId) => setForm({ ...form, chatId })}
            />
            <span className="muted" style={{ fontSize: 12 }}>
              Групи й канали, у яких є цей акаунт. У канал можна писати, лише якщо акаунт його адміністратор.
            </span>
          </label>
        )}

        <fieldset className="broadcast-fieldset">
          <legend className="card-title">Примітка: які посилання дозволені в чаті</legend>
          <div className="broadcast-policy">
            {POLICIES.map((p) => (
              <label key={p.id} className={`broadcast-policy-option${form.linkPolicy === p.id ? ' is-selected' : ''}`}>
                <input
                  type="radio"
                  name="linkPolicy"
                  checked={form.linkPolicy === p.id}
                  onChange={() => setForm({ ...form, linkPolicy: p.id })}
                />
                <span>
                  <strong>{p.label}</strong>
                  <span className="muted">{p.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="broadcast-fieldset">
          <legend className="card-title">Текст повідомлення</legend>
          <p className="muted" style={{ fontSize: 12.5, margin: '0 0 8px' }}>
            Кожного разу йде інший варіант, ніж минулого. Spintax <code>{'{Привіт|Вітаю}'}</code> і{' '}
            <code>{'{привітання}'}</code> щоразу розгортаються по-новому.
          </p>
          {form.messages.map((text, i) => (
            <div key={i} className="broadcast-variant">
              <label className="field field-wide">
                <span className="field-label">
                  {form.messages.length > 1 ? `Варіант ${i + 1}` : 'Текст'}
                  {text.length > 0 && <span className="muted"> ({text.length} симв.)</span>}
                </span>
                <textarea rows={4} value={text} onChange={(e) => setMessage(i, e.target.value)} />
              </label>
              {text.trim() && <LinkCheck result={checks[i]} pending />}
              {form.messages.length > 1 && (
                <button type="button" className="btn btn-sm" onClick={() => removeMessage(i)}>
                  Прибрати варіант
                </button>
              )}
            </div>
          ))}
          <div className="account-checkboxes" style={{ marginTop: 8 }}>
            {form.messages.length < 20 && (
              <button type="button" className="btn btn-sm" onClick={addMessage}>
                Додати варіант
              </button>
            )}
            {hasTelegramLinks && (
              <button type="button" className="btn btn-sm" onClick={checkInTelegram} disabled={checking}>
                {checking ? 'Перевіряю в Telegram...' : 'Перевірити посилання в Telegram'}
              </button>
            )}
          </div>
          {hasTelegramLinks && (
            <p className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>
              {telegramChecked
                ? 'Telegram підтвердив, чим є кожне посилання. Під час збереження перевірка повториться.'
                : 'З тексту не видно, група за посиланням, канал чи людина. Перевірка в Telegram це покаже, і вона ж повториться під час збереження.'}
            </p>
          )}
        </fieldset>

        <fieldset className="broadcast-fieldset">
          <legend className="card-title">Як часто</legend>
          <div className="form-grid">
            <label className="field">
              <span className="field-label">Надсилати кожні</span>
              <div className="broadcast-interval">
                <input
                  type="number"
                  min={form.intervalUnit === 'hour' ? 1 : 5}
                  step={form.intervalUnit === 'hour' ? 0.5 : 1}
                  value={intervalValue}
                  onChange={(e) => setIntervalValue(e.target.value === '' ? '' : Number(e.target.value))}
                />
                <select
                  value={form.intervalUnit}
                  onChange={(e) => setForm({ ...form, intervalUnit: e.target.value })}
                  aria-label="Одиниця інтервалу"
                >
                  <option value="min">хв</option>
                  <option value="hour">год</option>
                </select>
              </div>
            </label>
            <NumberField
              label="Випадковий зсув, ± хв"
              value={s.jitterMinutes}
              min={0}
              max={720}
              onChange={(v) => setSchedule({ jitterMinutes: v })}
              hint="Щоб повідомлення не йшли рівно щогодини"
            />
            <NumberField
              label="Не більше на добу"
              value={s.maxPerDay}
              min={1}
              max={100}
              onChange={(v) => setSchedule({ maxPerDay: v })}
            />
          </div>
          <div className="account-checkboxes" style={{ margin: '10px 0 8px' }}>
            {WEEKDAYS.map((d) => (
              <label key={d.value} className="checkbox-item">
                <input type="checkbox" checked={s.days.includes(d.value)} onChange={() => toggleDay(d.value)} />
                {d.label}
              </label>
            ))}
          </div>
          <div className="form-grid">
            <label className="field">
              <span className="field-label">Надсилати з</span>
              <input type="time" value={s.activeFrom} onChange={(e) => setSchedule({ activeFrom: e.target.value })} />
            </label>
            <label className="field">
              <span className="field-label">до</span>
              <input type="time" value={s.activeTo} onChange={(e) => setSchedule({ activeTo: e.target.value })} />
            </label>
            <label className="field">
              <span className="field-label">Часовий пояс</span>
              <input value={s.timezone} onChange={(e) => setSchedule({ timezone: e.target.value })} />
            </label>
          </div>
          {estimate !== null && (
            <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
              Вийде до {estimate} повідомлень на день.
              {perChatQuota !== null && estimate > perChatQuota && (
                <span className="error-inline">
                  {' '}
                  Ліміт акаунта пропустить лише {perChatQuota} в один чат на добу, решта стане на паузу.
                </span>
              )}
              {withLinks && linkQuota !== null && (
                <>
                  {' '}
                  Повідомлень із посиланнями акаунт надсилає до {linkQuota} на добу в усі чати разом.
                </>
              )}{' '}
              Ліміти змінюються у вкладці «Ліміти й безпека».
            </p>
          )}
        </fieldset>

        <label className="checkbox-item" style={{ margin: '4px 0 12px' }}>
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          Розсилка увімкнена
        </label>

        {linkErrors > 0 && (
          <p className="error">
            Посилання з червоною позначкою не підходять під примітку чату. Виправте текст або змініть примітку.
          </p>
        )}
        {error && <p className="error">{error}</p>}
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>
            Скасувати
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || linkErrors > 0 || !filled.length || (!task && !form.chatId)}
          >
            {saving ? 'Збереження...' : 'Зберегти розсилку'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function BroadcastLog({ task }) {
  const [logs, setLogs] = useState(null);

  useEffect(() => {
    fetchBroadcastLogs(task._id, 30)
      .then(setLogs)
      .catch(() => setLogs([]));
  }, [task._id, task.updatedAt]);

  if (logs === null) return <p className="muted">Завантаження журналу...</p>;
  if (!logs.length) return <p className="muted">Ще нічого не надсилалось</p>;
  return (
    <ul className="broadcast-log">
      {logs.map((log) => {
        const st = LOG_STATUS[log.status];
        return (
          <li key={log._id}>
            <span className={`status-badge ${st.className}`}>{st.label}</span>{' '}
            <span className="muted" style={{ fontSize: 12 }}>
              {formatDate(log.createdAt)}
              {log.trigger === 'manual' && ', вручну'}
            </span>
            {log.messageUrl && (
              <>
                {' '}
                <a href={log.messageUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>
                  відкрити в Telegram
                </a>
              </>
            )}
            {log.text && <div style={{ whiteSpace: 'pre-wrap' }}>{log.text}</div>}
            {log.links?.length > 0 && (
              <div className="muted" style={{ fontSize: 12 }}>
                Посилання: {log.links.map((l) => l.label).join('; ')}
              </div>
            )}
            {log.reason && (
              <div className={log.status === 'failed' ? 'error-inline' : 'muted'} style={{ fontSize: 12 }}>
                {log.reason}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function taskState(task) {
  if (!task.enabled) return 'idle';
  if (task.lastError) return task.lastError.startsWith('Пауза') ? 'warning' : 'danger';
  return 'success';
}

export default function TelegramBroadcastPanel({ accounts, preset, onPresetUsed }) {
  const authorized = accounts.filter((a) => a.authStatus === 'authorized');
  const [accountId, setAccountId] = useState(preset?.accountId || authorized[0]?._id || '');
  const [tasks, setTasks] = useState(null);
  const [status, setStatus] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  const [formState, setFormState] = useState(null); // { task?, presetChat? }
  const [busyId, setBusyId] = useState(null);
  const [notice, setNotice] = useState(null);
  const [error, setError] = useState(null);

  const account = authorized.find((a) => a._id === accountId);

  const load = async () => {
    if (!accountId) return;
    try {
      setTasks(await fetchBroadcastTasks(accountId));
    } catch (err) {
      setError(errorMessage(err, 'Не вдалося завантажити розсилки'));
      setTasks([]);
    }
  };

  useEffect(() => {
    fetchBroadcastStatus()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  useEffect(() => {
    if (!accountId && authorized[0]) setAccountId(authorized[0]._id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts]);

  useEffect(() => {
    setTasks(null);
    setExpandedId(null);
    load();
    // Час наступного надсилання і лічильники рухаються самі.
    const timer = setInterval(load, 60 * 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  // Прийшли з кнопки «Розсилка» біля чату: одразу форма для нього.
  useEffect(() => {
    if (!preset) return;
    setAccountId(preset.accountId);
    setFormState({ presetChat: preset.chat });
    onPresetUsed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset]);

  const act = async (task, fn, fallback) => {
    setBusyId(task._id);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusyId(null);
    }
  };

  const sendNow = (task) => {
    if (!window.confirm(`Надіслати повідомлення в «${task.chatTitle}» просто зараз?`)) return;
    act(
      task,
      async () => {
        const res = await runBroadcastTask(task._id);
        setNotice(
          res.status === 'sent'
            ? `«${task.chatTitle}»: повідомлення надіслано`
            : `«${task.chatTitle}»: ${res.reason || 'не надіслано'}`
        );
      },
      'Не вдалося надіслати'
    );
  };

  const remove = (task) => {
    if (!window.confirm(`Видалити розсилку в «${task.chatTitle}»?`)) return;
    act(task, () => deleteBroadcastTask(task._id), 'Не вдалося видалити розсилку');
  };

  if (authorized.length === 0) {
    return (
      <div className="card">
        <p className="empty-state">
          Немає авторизованих Telegram-акаунтів. Увійдіть в акаунт у вкладці «Акаунти й чати», і тут можна буде обрати
          його групи для розсилки.
        </p>
      </div>
    );
  }

  return (
    <div>
      <div className="card">
        <div className="account-checkboxes" style={{ alignItems: 'flex-end' }}>
          <label className="field" style={{ flex: '1 1 240px' }}>
            <span className="field-label">Акаунт</span>
            <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              {authorized.map((a) => (
                <option key={a._id} value={a._id}>
                  {a.displayName || a.phone}
                  {a.profile?.username ? ` (@${a.profile.username})` : ''}
                </option>
              ))}
            </select>
          </label>
          <button className="btn btn-primary" onClick={() => setFormState({})} disabled={!account}>
            Нова розсилка
          </button>
        </div>
        {status && !status.enabled && (
          <p className="error" style={{ marginTop: 8 }}>
            Розсилка за розкладом вимкнена на сервері (SCHEDULER_ENABLED або TELEGRAM_BROADCAST_ENABLED = false).
            Працює лише кнопка «Надіслати зараз».
          </p>
        )}
        {status?.enabled && (
          <p className="muted" style={{ marginTop: 8, fontSize: 12.5 }}>
            Розклад перевіряється кожні {Math.round(status.intervalMs / 1000)} с. Між двома повідомленнями розсилки
            одного акаунта щонайменше {status.accountGapSec} с, навіть у різні чати.
          </p>
        )}
      </div>

      <div className="card">
        <div className="card-title">Розсилки в чати</div>
        {notice && <p className="muted">{notice}</p>}
        {error && <p className="error">{error}</p>}
        {tasks === null ? (
          <p className="muted">Завантаження...</p>
        ) : tasks.length === 0 ? (
          <p className="empty-state">
            Розсилок ще немає. Натисніть «Нова розсилка» або кнопку «Розсилка» біля чату у вкладці «Акаунти й чати».
          </p>
        ) : (
          <div className="table-wrap">
            <table className="vpn-table">
              <thead>
                <tr>
                  <th>Чат</th>
                  <th>Примітка</th>
                  <th>Текст</th>
                  <th>Як часто</th>
                  <th>Сьогодні</th>
                  <th>Наступне</th>
                  <th>Стан</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((task) => {
                  const s = task.schedule;
                  return (
                    <Fragment key={task._id}>
                      <tr className="state-edge" data-state={taskState(task)}>
                        <td data-label="Чат">
                          <span className="cell-title">{task.chatTitle}</span>
                          <div className="muted" style={{ fontSize: 12 }}>
                            {TYPE_LABELS[task.chatType] || task.chatType}
                            {task.chatUsername ? `, @${task.chatUsername}` : ''}
                          </div>
                        </td>
                        <td data-label="Примітка">
                          <span className="policy-badge">{task.linkPolicyLabel || POLICY_LABEL[task.linkPolicy]}</span>
                        </td>
                        <td data-label="Текст" className="post-text-cell" title={task.messages[0]}>
                          {task.messages[0]}
                          {task.messages.length > 1 && (
                            <div className="muted" style={{ fontSize: 12 }}>
                              і ще варіантів: {task.messages.length - 1}
                            </div>
                          )}
                        </td>
                        <td data-label="Як часто" style={{ fontSize: 13 }}>
                          кожні {intervalText(s.intervalMinutes)}
                          {s.jitterMinutes > 0 && ` ±${s.jitterMinutes} хв`}
                          <div className="muted" style={{ fontSize: 12 }}>
                            {daysText(s.days)} {s.activeFrom}–{s.activeTo}
                          </div>
                        </td>
                        <td data-label="Сьогодні">
                          {task.sentToday} з {s.maxPerDay}
                        </td>
                        <td data-label="Наступне">
                          {task.enabled && task.nextRunAt ? formatTime(task.nextRunAt) : <span className="muted">-</span>}
                        </td>
                        <td data-label="Стан">
                          <label className="checkbox-item">
                            <input
                              type="checkbox"
                              checked={task.enabled}
                              disabled={busyId === task._id}
                              onChange={(e) =>
                                act(
                                  task,
                                  () => updateBroadcastTask(task._id, { enabled: e.target.checked }),
                                  'Не вдалося змінити стан'
                                )
                              }
                            />
                            {task.enabled ? 'увімкнена' : 'вимкнена'}
                          </label>
                          {task.lastError && (
                            <div className={task.lastError.startsWith('Пауза') ? 'muted' : 'error-inline'} style={{ fontSize: 12 }}>
                              {task.lastError}
                            </div>
                          )}
                        </td>
                        <td className="vpn-actions">
                          <button
                            className={`btn btn-sm${expandedId === task._id ? ' btn-primary' : ''}`}
                            onClick={() => setExpandedId(expandedId === task._id ? null : task._id)}
                          >
                            Журнал
                          </button>
                          <button className="btn btn-sm" disabled={busyId === task._id} onClick={() => sendNow(task)}>
                            {busyId === task._id ? 'Надсилаю...' : 'Надіслати зараз'}
                          </button>
                          <button className="btn btn-sm" onClick={() => setFormState({ task })}>
                            Змінити
                          </button>
                          <button className="btn btn-sm btn-danger" disabled={busyId === task._id} onClick={() => remove(task)}>
                            Видалити
                          </button>
                        </td>
                      </tr>
                      {expandedId === task._id && (
                        <tr className="vpn-row-expanded">
                          <td colSpan={8}>
                            <BroadcastLog task={task} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {formState && account && (
        <BroadcastForm
          account={account}
          task={formState.task}
          presetChat={formState.presetChat}
          onClose={() => setFormState(null)}
          onSaved={() => {
            setFormState(null);
            load();
          }}
        />
      )}
    </div>
  );
}
