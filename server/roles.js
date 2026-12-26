import { Bad } from './security.js';
// Team roles for the Admin Portal. Super Admin (admin) can do everything. Every other role gets only what its job needs,
// and the server checks each request, so hiding a button is never the only protection.
export const ROLES = {
  admin: ['overview', 'sales', 'shows', 'live', 'announce', 'demos', 'people', 'block', 'orders', 'money', 'reports', 'promos', 'settings', 'team', 'audit'],
  ops: ['overview', 'shows', 'live', 'announce'],
  reviewer: ['overview', 'demos'],
  finance: ['overview', 'sales', 'orders', 'money'],
  support: ['overview', 'people', 'orders'],
  mod: ['overview', 'reports'],
  analyst: ['overview', 'sales'],
};
export const STAFF = Object.keys(ROLES);
export const INVITABLE = STAFF.filter(r => r !== 'admin');
export const LABEL = { admin: 'Super Admin', ops: 'Operations Manager', reviewer: 'Demo Reviewer', finance: 'Finance Officer', support: 'Support Agent', mod: 'Moderator', analyst: 'Read-only analyst' };
export const can = (role, p) => (ROLES[role] || []).includes(p);
export const perm = p => (req, _res, next) => { if (!can(req.user?.role, p)) throw new Bad(403, 'Your role does not include this.'); next(); };
