import { prisma } from '../../config/prisma.js';
import { randomBytes } from 'node:crypto';
import { BkashService, isVerifiedBkashPayment } from './bkash.service.js';
import { config } from '../../config/index.js';

export class WalletService {
  static async getWalletDetails(userId: string) {
    const wallet = await prisma.walletAccount.findUnique({
      where: { userId },
      include: {
        ledgerEntries: {
          orderBy: { createdAt: 'desc' },
          take: 50,
        },
      },
    });

    if (!wallet) {
      const error: any = new Error('Wallet account not found.');
      error.statusCode = 404;
      throw error;
    }

    return wallet;
  }

  static async createBkashCheckout(userId: string, rawAmount: number) {
    if (!Number.isFinite(rawAmount) || rawAmount < 50) {
      const error: any = new Error('Top-up amount must be at least ৳50.');
      error.statusCode = 400;
      throw error;
    }

    if (!BkashService.isConfigured()) {
      const error: any = new Error('bKash checkout is not configured. Please contact support.');
      error.statusCode = 503;
      throw error;
    }

    const amount = Math.round(rawAmount * 100) / 100;
    const wallet = await prisma.walletAccount.findUnique({ where: { userId } });
    if (!wallet) {
      const error: any = new Error('Wallet account not found.');
      error.statusCode = 404;
      throw error;
    }

    const invoiceNumber = `BP${Date.now()}${randomBytes(2).toString('hex').toUpperCase()}`;
    const attempt = await prisma.walletTopUp.create({
      data: {
        walletAccountId: wallet.id,
        invoiceNumber,
        amount,
      },
    });

    try {
      const checkout = await BkashService.createPayment({
        amount,
        invoiceNumber,
        payerReference: userId.slice(0, 255),
      });

      await prisma.walletTopUp.update({
        where: { id: attempt.id },
        data: { providerPaymentId: checkout.paymentId },
      });

      return { paymentId: checkout.paymentId, bkashURL: checkout.bkashURL };
    } catch (error) {
      await prisma.walletTopUp.update({
        where: { id: attempt.id },
        data: { status: 'FAILED' },
      });
      throw error;
    }
  }

  static async handleBkashCallback(paymentId: string, status: string) {
    const attempt = await prisma.walletTopUp.findUnique({
      where: { providerPaymentId: paymentId },
      include: { walletAccount: { select: { userId: true } } },
    });
    if (!attempt) return 'failed' as const;
    if (attempt.status === 'COMPLETED') return 'success' as const;
    if (attempt.status !== 'PENDING') return attempt.status.toLowerCase() as 'failed' | 'cancelled';

    if (!['success', 'failure', 'cancel'].includes(status)) return 'pending' as const;

    let payment;
    if (status === 'success') {
      try {
        payment = await BkashService.executePayment(paymentId);
      } catch {
        try {
          payment = await BkashService.queryPayment(paymentId);
        } catch {
          return 'pending' as const;
        }
      }
    } else {
      try {
        payment = await BkashService.queryPayment(paymentId);
      } catch {
        return status === 'cancel' ? 'cancelled' as const : 'failed' as const;
      }
    }

    if (
      !isVerifiedBkashPayment(payment, {
        paymentId,
        invoiceNumber: attempt.invoiceNumber,
        amount: attempt.amount,
      })
    ) {
      if (payment.transactionStatus === 'Completed') {
        await prisma.walletTopUp.updateMany({
          where: { id: attempt.id, status: 'PENDING' },
          data: { status: 'FAILED' },
        });
        return 'failed' as const;
      }
      return status === 'cancel' ? 'cancelled' as const : 'failed' as const;
    }

    const credited = await prisma.$transaction(async (tx) => {
      const claim = await tx.walletTopUp.updateMany({
        where: { id: attempt.id, status: 'PENDING' },
        data: {
          status: 'COMPLETED',
          providerTransactionId: payment.trxId,
          completedAt: new Date(),
        },
      });
      if (claim.count === 0) return false;

      const wallet = await tx.walletAccount.update({
        where: { id: attempt.walletAccountId },
        data: { availableBalance: { increment: attempt.amount } },
      });

      await tx.walletLedgerEntry.create({
        data: {
          walletAccountId: wallet.id,
          type: 'TOP_UP',
          amount: attempt.amount,
          balanceAfter: wallet.availableBalance,
          referenceId: attempt.id,
          notes: `Verified bKash top-up (TrxID: ${payment.trxId})`,
          idempotencyKey: `BKASH-${payment.trxId}`,
        },
      });

      await tx.notification.create({
        data: {
          userId: attempt.walletAccount.userId,
          title: 'bKash top-up successful',
          message: `৳${attempt.amount.toFixed(2)} has been credited to your wallet.`,
          type: 'WALLET_TOPUP',
        },
      });

      return true;
    });

    return credited ? 'success' as const : 'success' as const;
  }

  static getBkashRedirectUrl(status: string) {
    const allowedStatus = ['success', 'failed', 'cancelled', 'pending'].includes(status)
      ? status
      : 'pending';
    const url = new URL('/dashboard', config.clientUrl);
    url.searchParams.set('tab', 'wallet');
    url.searchParams.set('payment', allowedStatus);
    return url.toString();
  }
}
