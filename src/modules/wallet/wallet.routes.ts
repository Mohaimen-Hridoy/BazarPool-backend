import { Router } from 'express';
import { WalletController } from './wallet.controller.js';
import { authenticateJWT } from '../../middleware/auth.js';

const router = Router();

router.get('/bkash/callback', WalletController.bkashCallback);
router.get('/', authenticateJWT, WalletController.getDetails);
router.post('/bkash/checkout', authenticateJWT, WalletController.bkashCheckout);

export default router;
