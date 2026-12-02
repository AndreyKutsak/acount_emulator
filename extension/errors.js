// Помилки deepseek-driver -> зрозумілий текст. Недійсний токен драйвер показує як TypeError про biz_data
// (сервер віддає data: null) або HTTP 401/403, тому розпізнаємо обидва випадки.
const AUTH_RE = /biz_data|\b40[0-9]{3}\b|\b40[13]\b|token|auth/i

export function isAuthError(err) {
  return AUTH_RE.test(String(err?.message || err))
}

export function explainError(err) {
  const msg = String(err?.message || err)
  return isAuthError(err)
    ? 'DeepSeek не прийняв токен (недійсний або прострочений). Відкрийте chat.deepseek.com, увійдіть і надішліть там повідомлення. Деталі: ' + msg
    : msg
}
