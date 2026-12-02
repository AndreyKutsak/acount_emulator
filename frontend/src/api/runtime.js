import api from './client';

// Відповіді 401/403 тут - звичайний стан конфігурації, а не збій запиту.
const data = (p) => p.then((r) => r.data).catch((err) => {
  if (err?.response?.data && typeof err.response.data.ready === 'boolean') return err.response.data;
  throw err;
});

export const fetchRuntime = () => data(api.get('/runtime/state'));
export const activate = (login, password) => data(api.post('/runtime/activate', { login, password }));
export const syncRuntime = () => data(api.post('/runtime/sync'));
export const resetRuntime = () => data(api.post('/runtime/reset'));
