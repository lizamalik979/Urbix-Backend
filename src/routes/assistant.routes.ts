import { Router } from 'express';
import { chat, claimSession, createSession, getSession, status } from '../controllers/assistant.controller.js';
import authUser, { optionalUser } from '../middlewares/auth.js';
import { assistantChatLimiter, assistantSessionLimiter } from '../middlewares/rateLimiter.middleware.js';
import { v, validateBody } from '../utils/validate.js';
import { assistantConfig } from '../services/assistant/config.js';

// Shopping assistant: guests and signed-in shoppers (see controllers/assistant.controller.ts)
const router = Router();

const chatBody = validateBody({ message: v.string({ required: true, min: 1, max: assistantConfig.maxMessageLength }) });

router.route('/status').get(status);
router.route('/session').post(optionalUser, assistantSessionLimiter, createSession).get(optionalUser, getSession);
router.route('/session/claim').post(authUser, claimSession);
router.route('/chat').post(optionalUser, assistantChatLimiter, chatBody, chat);

export default router;
