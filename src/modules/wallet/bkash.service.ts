import { prisma } from '../../config/prisma.js';
import { config } from '../../config/index.js';

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const TOKEN_REQUEST_TIMEOUT_MS = 8_000;
const BKASH_TOKEN_LOCK_ID = 724_091_27n;
const DEFAULT_BKASH_BASE_URL = 'https://tokenized.sandbox.bka.sh/v2';

type BkashTokenResponse = {
  id_token?: string;
  refresh_token?: string;
  expires_in?: string | number;
  statusCode?: string;
  statusMessage?: string;
};

export type BkashPaymentResponse = {
  paymentId?: string;
  trxId?: string;
  transactionStatus?: string;
  amount?: string | number;
  currency?: string;
  intent?: string;
  merchantInvoiceNumber?: string;
  merchantInvoice?: string;
};

export type TopUpVerificationDetails = {
  paymentId: string;
  invoiceNumber: string;
  amount: number;
};

export function isVerifiedBkashPayment(
  payment: BkashPaymentResponse,
  attempt: TopUpVerificationDetails
) {
  const providerInvoice = payment.merchantInvoiceNumber ?? payment.merchantInvoice;
  const amount = Number(payment.amount);

  return (
    payment.transactionStatus === 'Completed' &&
    payment.paymentId === attempt.paymentId &&
    providerInvoice === attempt.invoiceNumber &&
    Number.isFinite(amount) &&
    Math.round(amount * 100) === Math.round(attempt.amount * 100) &&
    payment.currency === 'BDT' &&
    payment.intent === 'sale' &&
    typeof payment.trxId === 'string' &&
    payment.trxId.length > 0
  );
}

export class BkashService {
  static isConfigured() {
    const hasCredentials = Boolean(
      process.env.BKASH_USERNAME &&
        process.env.BKASH_PASSWORD &&
        process.env.BKASH_APP_KEY &&
        process.env.BKASH_APP_SECRET &&
        process.env.BKASH_CALLBACK_URL
    );
    if (!hasCredentials) return false;

    try {
      const callback = new URL(process.env.BKASH_CALLBACK_URL!);
      return (
        callback.pathname.endsWith('/api/v1/wallet/bkash/callback') &&
        (config.nodeEnv !== 'production' || callback.protocol === 'https:')
      );
    } catch {
      return false;
    }
  }

  private static get baseUrl() {
    return (process.env.BKASH_BASE_URL || DEFAULT_BKASH_BASE_URL).replace(/\/+$/, '');
  }

  private static get callbackUrl() {
    return process.env.BKASH_CALLBACK_URL!;
  }

  private static async request<T>(
    path: string,
    body: Record<string, string>,
    headers: Record<string, string> = {}
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl}/tokenized-checkout/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });

    const payload = (await response.json()) as T & {
      errorMessageEn?: string;
      statusMessage?: string;
      statusCode?: string;
      externalCode?: string;
    };

    if (
      !response.ok ||
      payload.errorMessageEn ||
      payload.externalCode ||
      (payload.statusCode && payload.statusCode !== '0000') ||
      (payload.statusMessage && payload.statusMessage !== 'Successful')
    ) {
      throw new Error(
        payload.errorMessageEn ||
          payload.statusMessage ||
          `bKash request failed (${response.status}).`
      );
    }

    return payload;
  }

  private static async accessToken() {
    if (!this.isConfigured()) {
      const error: any = new Error('bKash checkout is not configured. Please contact support.');
      error.statusCode = 503;
      throw error;
    }

    return prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(${BKASH_TOKEN_LOCK_ID})`;
        const stored = await tx.bkashAuthToken.findUnique({ where: { id: 'BKASH' } });
        const now = new Date();

        if (stored && stored.expiresAt.getTime() > now.getTime() + TOKEN_REFRESH_MARGIN_MS) {
          return stored.accessToken;
        }

        const canRefresh =
          stored && stored.refreshExpiresAt.getTime() > now.getTime();
        const tokenResponse = await this.request<BkashTokenResponse>(
          canRefresh
            ? 'auth/refresh-token'
            : 'auth/grant-token',
          canRefresh
            ? {
                app_key: process.env.BKASH_APP_KEY!,
                app_secret: process.env.BKASH_APP_SECRET!,
                refresh_token: stored.refreshToken,
              }
            : {
                app_key: process.env.BKASH_APP_KEY!,
                app_secret: process.env.BKASH_APP_SECRET!,
              },
          {
            username: process.env.BKASH_USERNAME!,
            password: process.env.BKASH_PASSWORD!,
          }
        );

        if (!tokenResponse.id_token || !tokenResponse.refresh_token) {
          throw new Error('bKash did not return valid authorization tokens.');
        }

        const expiresInSeconds = Number(tokenResponse.expires_in) || 3600;
        const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);
        const refreshExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

        await tx.bkashAuthToken.upsert({
          where: { id: 'BKASH' },
          create: {
            id: 'BKASH',
            accessToken: tokenResponse.id_token,
            refreshToken: tokenResponse.refresh_token,
            expiresAt,
            refreshExpiresAt,
          },
          update: {
            accessToken: tokenResponse.id_token,
            refreshToken: tokenResponse.refresh_token,
            expiresAt,
            refreshExpiresAt,
          },
        });

        return tokenResponse.id_token;
      },
      { maxWait: 5_000, timeout: 10_000 }
    );
  }

  private static async authorizedRequest<T>(path: string, body: Record<string, string>) {
    const accessToken = await this.accessToken();
    return this.request<T>(path, body, {
      Authorization: accessToken,
      'X-App-Key': process.env.BKASH_APP_KEY!,
    });
  }

  static async createPayment(input: {
    amount: number;
    invoiceNumber: string;
    payerReference: string;
  }) {
    const payment = await this.authorizedRequest<{
      paymentId?: string;
      bKashURL?: string;
      amount?: string;
      currency?: string;
      intent?: string;
      merchantInvoiceNumber?: string;
    }>('payment/create', {
      payerReference: input.payerReference,
      callbackURL: this.callbackUrl,
      amount: input.amount.toFixed(2),
      currency: 'BDT',
      intent: 'sale',
      merchantInvoiceNumber: input.invoiceNumber,
    });

    if (
      !payment.paymentId ||
      !payment.bKashURL ||
      payment.amount !== input.amount.toFixed(2) ||
      payment.currency !== 'BDT' ||
      payment.intent !== 'sale' ||
      payment.merchantInvoiceNumber !== input.invoiceNumber
    ) {
      throw new Error('bKash returned an invalid checkout response.');
    }
    const checkoutUrl = new URL(payment.bKashURL);
    if (checkoutUrl.protocol !== 'https:' || !checkoutUrl.hostname.endsWith('.bkash.com')) {
      throw new Error('bKash returned an untrusted checkout URL.');
    }

    return { paymentId: payment.paymentId, bkashURL: checkoutUrl.toString() };
  }

  static async executePayment(paymentId: string) {
    return this.authorizedRequest<BkashPaymentResponse>('payment/execute', { paymentId });
  }

  static async queryPayment(paymentId: string) {
    return this.authorizedRequest<BkashPaymentResponse>('query/payment', { paymentId });
  }
}
