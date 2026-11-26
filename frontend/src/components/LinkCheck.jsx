// Посилання в тексті повідомлення: куди кожне веде і чи підходить під примітку
// чату. Смуга зліва - вердикт: зелена можна, жовта варто глянути, червона не піде.
const LEVEL_STATE = { ok: 'success', warning: 'warning', error: 'danger' };
const LEVEL_TEXT = { ok: 'Підходить', warning: 'Увага', error: 'Не підходить' };

export default function LinkCheck({ result, pending }) {
  if (!result) {
    return pending ? <p className="link-check-empty muted">Перевіряю посилання...</p> : null;
  }
  if (!result.links.length) return <p className="link-check-empty muted">Посилань у тексті немає</p>;
  return (
    <ul className="link-check" aria-live="polite">
      {result.links.map((link, i) => (
        <li key={`${link.start}-${i}`} className="link-check-item state-edge" data-state={LEVEL_STATE[link.level]}>
          <span className="link-check-url">
            <span className="visually-hidden">{LEVEL_TEXT[link.level]}: </span>
            {link.raw}
          </span>
          <span className="link-check-label">{link.label}</span>
          {link.message && <span className={`link-check-note link-check-${link.level}`}>{link.message}</span>}
        </li>
      ))}
    </ul>
  );
}
