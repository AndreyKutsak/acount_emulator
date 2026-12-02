import api from './client';

export const fetchRegistrations = () => api.get('/registrations').then((res) => res.data);

export const createRegistration = (data) => api.post('/registrations', data).then((res) => res.data);

export const updateRegistration = (id, data) =>
  api.put(`/registrations/${id}`, data).then((res) => res.data);

export const deleteRegistration = (id) => api.delete(`/registrations/${id}`).then((res) => res.data);

// Без id беретися наступна вільна пошта (нова або з невдалою спробою).
export const startRegistration = ({ id, serial } = {}) =>
  api.post('/registrations/start', { id, serial: serial || undefined }).then((res) => res.data);

export const submitRegistrationCode = (id, code) =>
  api.post(`/registrations/${id}/code`, { code }).then((res) => res.data);

export const cancelRegistration = (id) =>
  api.post(`/registrations/${id}/cancel`).then((res) => res.data);

export const setRegistrationStatus = (id, status) =>
  api.patch(`/registrations/${id}/status`, { status }).then((res) => res.data);
