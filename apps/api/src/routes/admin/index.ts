import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { staffAuth } from '../../middleware/staff-auth';
import { adminApplicationRoutes } from './applications';
import { adminRoundRoutes } from './rounds';
import { adminProgramRoutes } from './programs';
import { adminAuditRoutes } from './audit';
import { adminInboxRoutes } from './inbox';
import { adminDemoRoutes } from './demo';
import { adminDashboardRoutes } from './dashboard';

/**
 * Everything under /api/admin: a valid Access JWT of a staff member is required for every path
 * (including unknown ones, so nothing is probe-able); admin-only sub-routes add staffAuth('admin').
 */
export const adminRoutes = new Hono<AppEnv>();

adminRoutes.use('*', staffAuth('reviewer'));
for (const p of ['/rounds', '/rounds/*', '/programs', '/programs/*', '/audit', '/inbox', '/demo/*']) {
  adminRoutes.use(p, staffAuth('admin'));
}

adminRoutes.get('/me', (c) => c.json(c.get('staff')));
adminRoutes.route('/', adminApplicationRoutes);
adminRoutes.route('/', adminRoundRoutes);
adminRoutes.route('/', adminProgramRoutes);
adminRoutes.route('/', adminAuditRoutes);
adminRoutes.route('/', adminInboxRoutes);
adminRoutes.route('/', adminDemoRoutes);
adminRoutes.route('/', adminDashboardRoutes);
