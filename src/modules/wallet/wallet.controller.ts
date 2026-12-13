import { Request, Response, NextFunction } from 'express';
import { WalletService } from './wallet.service.js';
import { sendResponse } from '../../utils/response.js';

export class WalletController {
  static async getDetails(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const wallet = await WalletService.getWalletDetails(userId);
      sendResponse(res, {
        statusCode: 200,
        message: 'Wallet details and ledger retrieved successfully.',
        data: wallet,
      });
    } catch (error) {
      next(error);
    }
  }

  static async bkashCheckout(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const data = await WalletService.createBkashCheckout(userId, Number(req.body.amount));
      sendResponse(res, {
        statusCode: 200,
        message: 'Redirecting to secure bKash checkout.',
        data,
      });
    } catch (error) {
      next(error);
    }
  }

  static async bkashCallback(req: Request, res: Response, next: NextFunction) {
    try {
      const paymentId = typeof req.query.paymentID === 'string' ? req.query.paymentID : '';
      const status = typeof req.query.status === 'string' ? req.query.status : '';
      const result = paymentId
        ? await WalletService.handleBkashCallback(paymentId, status)
        : 'failed';
      res.redirect(303, WalletService.getBkashRedirectUrl(result));
    } catch (error) {
      next(error);
    }
  }
}
