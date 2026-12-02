import { useState } from 'react';

const initial = {
  email: '',
  password: '',
  firstName: '',
  lastName: '',
  username: '',
  birthDate: '',
  mailHost: '',
  mailPassword: '',
};

export default function RegistrationForm({ onCreate }) {
  const [form, setForm] = useState(initial);
  const [mailOpen, setMailOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleChange = (e) => {
    const { name, value } = e.target;
    setForm((prev) => ({ ...prev, [name]: value }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const { mailHost, mailPassword, ...rest } = form;
    setBusy(true);
    try {
      const saved = await onCreate({
        ...rest,
        mail: { host: mailHost.trim(), password: mailPassword },
      });
      if (saved !== false) setForm(initial);   // при помилці лишаємо введене
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <div className="form-grid">
        <label className="field">
          <span className="field-label">Пошта</span>
          <input name="email" type="email" value={form.email} onChange={handleChange} autoComplete="off" required />
        </label>
        <label className="field">
          <span className="field-label">Пароль акаунта</span>
          <input name="password" type="text" value={form.password} onChange={handleChange} autoComplete="off" minLength={6} required />
        </label>
        <label className="field">
          <span className="field-label">Ім'я</span>
          <input name="firstName" value={form.firstName} onChange={handleChange} required />
        </label>
        <label className="field">
          <span className="field-label">Прізвище</span>
          <input name="lastName" value={form.lastName} onChange={handleChange} />
        </label>
        <label className="field">
          <span className="field-label">Ім'я користувача (необов'язково)</span>
          <input name="username" value={form.username} onChange={handleChange} autoComplete="off" />
        </label>
        <label className="field">
          <span className="field-label">Дата народження (необов'язково)</span>
          <input name="birthDate" value={form.birthDate} onChange={handleChange} placeholder="1995-04-17" />
        </label>
      </div>

      <p className="muted" style={{ margin: '12px 0 4px' }}>
        {mailOpen ? (
          'Щоб код із листа вводився сам, дайте доступ до скриньки по IMAP. Без цього код вводиться вручну.'
        ) : (
          <>
            Код із листа можна отримувати автоматично.{' '}
            <button type="button" className="link-btn" onClick={() => setMailOpen(true)}>
              Налаштувати доступ до пошти
            </button>
          </>
        )}
      </p>
      {mailOpen && (
        <div className="form-grid">
          <label className="field">
            <span className="field-label">Пароль скриньки (для Gmail - пароль застосунку)</span>
            <input name="mailPassword" type="password" value={form.mailPassword} onChange={handleChange} autoComplete="new-password" />
          </label>
          <label className="field">
            <span className="field-label">IMAP-сервер (якщо пошта не Gmail, Outlook, Yahoo тощо)</span>
            <input name="mailHost" value={form.mailHost} onChange={handleChange} placeholder="imap.example.com" />
          </label>
        </div>
      )}

      <div style={{ marginTop: 12 }}>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Додаю...' : 'Додати пошту'}
        </button>
      </div>
    </form>
  );
}
