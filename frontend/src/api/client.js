import axios from 'axios';

const api = axios.create({
  baseURL: '/api',
});

// Конфігурація застала недійсною посеред роботи (сервер відповів activation_required)
// - показати екран активації (RuntimeGate слухає цю подію).
api.interceptors.response.use(undefined, (err) => {
  const body = err?.response?.data;
  if (err?.response?.status === 403 && body?.code === 'activation_required') {
    window.dispatchEvent(new CustomEvent('treds:runtime', { detail: body.config }));
  }
  return Promise.reject(err);
});

export function errorMessage(err, fallback) {
  return err?.response?.data?.message || fallback;
}

export default api;
