import { useEffect, useState } from 'react';
import { fetchAutoReplySettings, updateAutoReplySettings, fetchInboxActions } from '../api/telegram';
import { errorMessage } from '../api/client';
import { formatDate } from './StatusBadge';

// Variants of the private message are edited in one textarea, split by "===".
const VARIANT_SEPARATOR = '\n===\n';

const ACTION_STATUS = {
  pending: { label: 'у черзі', className: 'auth-blocked' },
  done: { label: 'виконано', className: 'auth-authorized' },
  requested: { label: 'заявка', className: 'auth-blocked' },
  already: { label: 'уже там', className: 'auth-unknown' },
  skipped: { label: 'пропущено', className: 'auth-unknown' },
  failed: { label: 'помилка', className: 'auth-failed' },
};
const EDGE = { done: 'success', requested: 'warning', pending: 'warning', failed: 'danger' };

function NumberField({ label, name, value, onChange, min = 0, max }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        value={value[name]}
        onChange={(e) => onChange({ [name]: e.target.value === '' ? '' : Number(e.target.value) })}
      />
    </label>
  );
}

function Check({ label, name, value, onChange }) {
  return (
    <label className="checkbox-item">
      <input type="checkbox" checked={Boolean(value[name])} onChange={(e) => onChange({ [name]: e.target.checked })} />
      {label}
    </label>
  );
}

// One settings card (groupReplyDm or autoJoin) saved on its own.
function useSection(accountId, field, toDraft, fromDraft) {
  const [stored, setStored] = useState(null);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);

  const apply = (res) => {
    setStored(res[field]);
    setDraft(toDraft(res[field]));
  };

  useEffect(() => {
    setStored(null);
    setDraft(null);
    setError(null);
    fetchAutoReplySettings(accountId)
      .then(apply)
      .catch((err) => setError(errorMessage(err, 'Не вдалося завантажити налаштування')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  const save = async (patch = {}) => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      apply(await updateAutoReplySettings(accountId, { [field]: fromDraft({ ...draft, ...patch }) }));
      setSaved(true);
    } catch (err) {
      setError(errorMessage(err, 'Не вдалося зберегти налаштування'));
    } finally {
      setSaving(false);
    }
  };

  const change = (patch) => {
    setSaved(false);
    setDraft((d) => ({ ...d, ...patch }));
  };
  return { stored, draft, saving, error, saved, save, change };
}

function CardHead({ title, enabled, saving, onToggle }) {
  return (
    <div className="card-title" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ flex: 1 }}>{title}</span>
      <button className={`btn${enabled ? ' btn-danger' : ' btn-primary'}`} disabled={saving} onClick={onToggle}>
        {enabled ? 'Вимкнути' : 'Увімкнути'}
      </button>
    </div>
  );
}

function Footer({ error, saved, saving, onSave }) {
  return (
    <>
      {error && <p className="error">{error}</p>}
      <div className="form-actions">
        {saved && <span className="muted">Збережено</span>}
        <button className="btn btn-primary" onClick={() => onSave()} disabled={saving}>
          {saving ? 'Збереження...' : 'Зберегти'}
        </button>
      </div>
    </>
  );
}

export function GroupReplyDmCard({ accountId }) {
  const s = useSection(
    accountId,
    'groupReplyDm',
    (v) => ({ ...v, text: (v.messages || []).join(VARIANT_SEPARATOR) }),
    ({ text, ...rest }) => ({
      ...rest,
      messages: String(text || '')
        .split(/^\s*===\s*$/m)
        .map((t) => t.trim())
        .filter(Boolean),
    }),
  );
  if (!s.draft) {
    return <div className="card">{s.error ? <p className="error">{s.error}</p> : <p className="muted">Завантаження...</p>}</div>;
  }
  const { draft, change } = s;
  return (
    <div className="card">
      <CardHead
        title="Відповідь в особисті тим, хто відповів у групі"
        enabled={s.stored.enabled}
        saving={s.saving}
        onToggle={() => s.save({ enabled: !s.stored.enabled })}
      />
      <p className="muted" style={{ fontSize: 12.5, marginBottom: 12 }}>
        Коли хтось у групі відповідає на ваше повідомлення, акаунт через паузу пише цій людині в особисті. Боти й
        відповіді іншим людям не враховуються. Пропущені відповіді підхоплюються під час перевірки непрочитаного.
      </p>
      <label className="field">
        <span className="field-label">Текст повідомлення</span>
        <textarea
          rows={5}
          value={draft.text}
          onChange={(e) => change({ text: e.target.value })}
          placeholder={'Привіт, {name}! Бачив твою відповідь у групі, підписався на тебе.\n===\n{Привіт|Вітаю}, {name}! Дякую за відповідь'}
        />
      </label>
      <p className="muted" style={{ fontSize: 12.5, margin: '4px 0 12px' }}>
        Рядок «===» розділяє варіанти, щоразу береться випадковий. Рядок «---» ділить текст на кілька повідомлень.
        {' {name}'} підставляє ім&apos;я, {'{Привіт|Вітаю}'} обирає випадкове слово.
      </p>
      <div className="form-grid">
        <NumberField label="Написати через, від (с)" name="delayMinSec" value={draft} onChange={change} />
        <NumberField label="до (с)" name="delayMaxSec" value={draft} onChange={change} />
        <NumberField label="Не більше повідомлень на день" name="maxPerDay" value={draft} onChange={change} min={1} />
        <NumberField label="Писати тій самій людині знову через (днів, 0 = ніколи)" name="repeatAfterDays" value={draft} onChange={change} />
      </div>
      <div className="account-checkboxes" style={{ margin: '10px 0' }}>
        <Check label="Не писати тим, з ким уже є особисте листування" name="skipExistingChats" value={draft} onChange={change} />
      </div>
      <p className="muted" style={{ fontSize: 12.5 }}>
        Повідомлення незнайомим людям Telegram рахує суворіше за інші: якщо на них часто скаржаться, акаунт отримує
        обмеження на особисті (PEER_FLOOD). Ліміти активності акаунта діють і тут.
      </p>
      <Footer error={s.error} saved={s.saved} saving={s.saving} onSave={s.save} />
    </div>
  );
}

export function AutoJoinCard({ accountId }) {
  const s = useSection(accountId, 'autoJoin', (v) => ({ ...v }), (v) => v);
  if (!s.draft) {
    return <div className="card">{s.error ? <p className="error">{s.error}</p> : <p className="muted">Завантаження...</p>}</div>;
  }
  const { draft, change } = s;
  return (
    <div className="card">
      <CardHead
        title="Вступ у канали за надісланими посиланнями"
        enabled={s.stored.enabled}
        saving={s.saving}
        onToggle={() => s.save({ enabled: !s.stored.enabled })}
      />
      <p className="muted" style={{ fontSize: 12.5, marginBottom: 12 }}>
        Посилання t.me/назва, t.me/+запрошення і посилання на пост каналу стають у чергу, і акаунт вступає в канали по
        одному з паузою. Згадки @назва, боти й сторонні сайти пропускаються. Те саме посилання обробляється лише раз.
      </p>
      <div className="account-checkboxes" style={{ margin: '0 0 10px' }}>
        <Check label="Посилання з особистих повідомлень" name="fromPrivate" value={draft} onChange={change} />
        <Check label="Посилання з відповідей на ваші повідомлення в групах" name="fromGroupReplies" value={draft} onChange={change} />
        <Check label="Вступати й у групи, не лише в канали" name="includeGroups" value={draft} onChange={change} />
      </div>
      <div className="form-grid">
        <NumberField label="Не більше вступів на день" name="maxPerDay" value={draft} onChange={change} min={1} />
        <NumberField label="Пауза між вступами, від (с)" name="gapMinSec" value={draft} onChange={change} min={10} />
        <NumberField label="до (с)" name="gapMaxSec" value={draft} onChange={change} min={10} />
        <NumberField label="Посилань з одного повідомлення" name="maxLinksPerMessage" value={draft} onChange={change} min={1} max={10} />
        <NumberField label="Відписатися через (днів, 0 = не відписуватись)" name="leaveAfterDays" value={draft} onChange={change} max={365} />
      </div>
      <p className="muted" style={{ fontSize: 12.5, margin: '4px 0 0' }}>
        Акаунт виходить лише з каналів, у які вступив сам за посиланням. З каналів, де він був раніше, не виходить.
        Виходи йдуть по одному, з тією самою паузою, що й вступи, і тривають, навіть коли вступ вимкнено.
      </p>
      <label className="field" style={{ marginTop: 10 }}>
        <span className="field-label">Відповідь, якщо акаунт уже в цьому каналі</span>
        <input
          type="text"
          value={draft.alreadyText || ''}
          onChange={(e) => change({ alreadyText: e.target.value })}
          placeholder="Уже подписана"
        />
      </label>
      <p className="muted" style={{ fontSize: 12.5, margin: '4px 0 0' }}>
        Коли всі посилання в повідомленні ведуть у канали, де акаунт уже був, повторного вступу немає, а замість
        звичайної відповіді (в особистих чи після відповіді в групі) надсилається цей текст. Порожнє поле означає
        звичайну відповідь.
      </p>
      <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>
        Telegram дозволяє бути щонайбільше в 500 каналах і групах. Якщо вступати занадто часто, він ставить паузу
        (FLOOD_WAIT), і вступ відкладається до її кінця.
      </p>
      <Footer error={s.error} saved={s.saved} saving={s.saving} onSave={s.save} />
    </div>
  );
}

// Leaving the channel of a join: done, planned, or why it failed.
function LeaveState({ row }) {
  const line = (text, className = 'muted') => (
    <div className={className} style={{ fontSize: 12 }}>
      {text}
    </div>
  );
  if (row.leaveStatus === 'left') return line(`Відписався ${formatDate(row.leftAt)}`);
  if (row.leaveStatus === 'not_member') return line(`Не відписувався: ${row.leaveReason}`);
  if (row.leaveStatus === 'failed') return line(row.leaveReason, 'error-inline');
  if (row.leaveAt) {
    return (
      <>
        {line(`Відпишеться ${formatDate(row.leaveAt)}`)}
        {row.leaveReason && line(row.leaveReason)}
      </>
    );
  }
  return null;
}

export function InboxActionsLog({ accountId }) {
  const [rows, setRows] = useState(null);
  const [kind, setKind] = useState('');

  const load = () =>
    fetchInboxActions(accountId, { kind: kind || undefined, limit: 50 })
      .then(setRows)
      .catch(() => setRows([]));

  useEffect(() => {
    setRows(null);
    load();
    const timer = setInterval(load, 20 * 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, kind]);

  return (
    <div className="card">
      <div className="card-title" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ flex: 1 }}>Журнал: особисті й вступи</span>
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">Усе</option>
          <option value="group_dm">Повідомлення в особисті</option>
          <option value="join">Вступ у канали</option>
        </select>
        <button className="btn btn-sm" onClick={load}>
          Оновити
        </button>
      </div>
      {rows === null ? (
        <p className="muted">Завантаження...</p>
      ) : rows.length === 0 ? (
        <p className="empty-state">
          Записів ще немає. Вони з&apos;являться, коли хтось відповість на ваше повідомлення в групі або надішле посилання.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="vpn-table">
            <thead>
              <tr>
                <th>Час</th>
                <th>Дія</th>
                <th>Людина</th>
                <th>Що написали</th>
                <th>Результат</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const st = ACTION_STATUS[row.status] || ACTION_STATUS.skipped;
                const isJoin = row.kind === 'join';
                return (
                  <tr key={row._id} className="state-edge" data-state={EDGE[row.status] || ''}>
                    <td data-label="Час" style={{ fontSize: 13 }}>
                      {formatDate(row.doneAt || row.createdAt)}
                      {row.status === 'pending' && row.runAt && (
                        <div className="muted" style={{ fontSize: 12 }}>
                          заплановано на {formatDate(row.runAt)}
                        </div>
                      )}
                    </td>
                    <td data-label="Дія">
                      {isJoin ? 'Вступ' : 'В особисті'}
                      <div className="muted" style={{ fontSize: 12 }}>
                        {isJoin ? (
                          <a href={row.link} target="_blank" rel="noreferrer">
                            {row.chatTitle || row.link}
                          </a>
                        ) : (
                          <>з групи «{row.chatTitle || row.chatId}»</>
                        )}
                      </div>
                    </td>
                    <td data-label="Людина">
                      {row.peerName || row.peerId || <span className="muted">-</span>}
                      {row.peerUsername && (
                        <div className="muted" style={{ fontSize: 12 }}>
                          @{row.peerUsername}
                        </div>
                      )}
                    </td>
                    <td data-label="Що написали" className="post-text-cell" title={row.incomingText} style={{ whiteSpace: 'pre-wrap' }}>
                      {row.incomingText || <span className="muted">-</span>}
                    </td>
                    <td data-label="Результат">
                      <span className={`status-badge ${st.className}`}>{st.label}</span>
                      {row.text && (
                        <div className="post-text-cell" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }} title={row.text}>
                          {row.text}
                        </div>
                      )}
                      {row.reason && (
                        <div className={row.status === 'failed' ? 'error-inline' : 'muted'} style={{ fontSize: 12 }}>
                          {row.reason}
                        </div>
                      )}
                      {isJoin && <LeaveState row={row} />}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
