import { Router } from 'express';
import { asyncHandler, allowOnlyKeys, HttpError, requireObject, requireText } from '../http.js';
import {
  authCookieOptions,
  createFirstAdmin,
  createSession,
  getSessionUserFromRequest,
  isDisabledRepSessionFromRequest,
  getTokenFromRequest,
  isSetupRequired,
  refreshRepPresence,
  revokeSession,
  authenticateUser,
  REP_ACCOUNT_DISABLED_MESSAGE,
} from './service.js';
import { USER_ROLES } from './roles.js';
import { env } from '../../config/env.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import {
  authenticateUserNeon,
  createFirstAdminNeon,
  createSessionNeon,
  getSessionUserFromRequestNeon,
  isDisabledRepSessionFromRequestNeon,
  isSetupRequiredNeon,
  refreshRepPresenceNeon,
  revokeSessionNeon,
} from './neon-service.js';
import { syncRepTracking } from '../rep/service.js';
import { loginRateLimiter } from './login-rate-limit.js';

const router = Router();

function setSessionCookie(req, res, token) {
  res.cookie(env.authCookieName, token, {
    ...authCookieOptions(req),
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

router.get('/status', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const user = await getSessionUserFromRequestNeon(req);
    const status = {
      authenticated: Boolean(user),
      user,
      setupRequired: await isSetupRequiredNeon(),
    };
    if (!user && (await isDisabledRepSessionFromRequestNeon(req))) status.message = REP_ACCOUNT_DISABLED_MESSAGE;
    res.json(status);
    return;
  }
  const user = getSessionUserFromRequest(req);
  const status = {
    authenticated: Boolean(user),
    user,
    setupRequired: isSetupRequired(),
  };
  if (!user && isDisabledRepSessionFromRequest(req)) status.message = REP_ACCOUNT_DISABLED_MESSAGE;
  res.json(status);
}));

router.post('/setup', asyncHandler(async (req, res) => {
  const useNeon = isNeonEnabled();
  const user = useNeon ? await createFirstAdminNeon(req.body) : await createFirstAdmin(req.body);
  const token = useNeon ? await createSessionNeon(user) : createSession(user);
  setSessionCookie(req, res, token);
  res.status(201).json({ authenticated: true, user, setupRequired: false });
}));

router.post('/login', loginRateLimiter, asyncHandler(async (req, res) => {
  const body = requireObject(req.body);
  allowOnlyKeys(body, ['username', 'password']);
  const username = requireText(body.username, 'Username', { minLength: 1, maxLength: 64 });
  const password = body.password;
  if (typeof password !== 'string' || !password || password.length > 1024) {
    throw new HttpError(400, 'Username and password are required.');
  }
  const result = isNeonEnabled()
    ? await authenticateUserNeon(username, password, { allowedRoles: USER_ROLES })
    : authenticateUser(username, password, undefined, { allowedRoles: USER_ROLES });
  if (result?.disabled) {
    res.clearCookie(env.authCookieName, authCookieOptions(req));
    res.status(403).json({ success: false, message: REP_ACCOUNT_DISABLED_MESSAGE });
    return;
  }
  if (!result) {
    res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    return;
  }
  const { user, token } = result;
  setSessionCookie(req, res, token);
  res.json({ ok: true, user, token, role: user.role });
}));

router.post('/logout', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const user = await getSessionUserFromRequestNeon(req);
    await revokeSessionNeon(getTokenFromRequest(req));
    if (user?.role === 'rep') await refreshRepPresenceNeon(user.id);
    res.clearCookie(env.authCookieName, authCookieOptions(req));
    res.json({ ok: true });
    return;
  }
  const user = getSessionUserFromRequest(req);
  if (user?.role === 'rep') syncRepTracking(user, { onDuty: false });
  revokeSession(getTokenFromRequest(req));
  if (user?.role === 'rep') refreshRepPresence(user.id);
  res.clearCookie(env.authCookieName, authCookieOptions(req));
  res.json({ ok: true });
}));

export default router;
