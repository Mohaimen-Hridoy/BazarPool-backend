import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isVerifiedBkashPayment } from '../src/modules/wallet/bkash.service.js';

const attempt = {
  paymentId: 'PAYMENT-123',
  invoiceNumber: 'BP123456',
  amount: 250.5,
};

const completedPayment = {
  paymentId: 'PAYMENT-123',
  trxId: 'TRX-123',
  transactionStatus: 'Completed',
  amount: '250.50',
  currency: 'BDT',
  intent: 'sale',
  merchantInvoiceNumber: 'BP123456',
};

describe('bKash wallet top-up verification', () => {
  it('accepts a completed payment matching the stored amount and invoice', () => {
    assert.equal(isVerifiedBkashPayment(completedPayment, attempt), true);
  });

  it('accepts the invoice field returned by query-payment', () => {
    const { merchantInvoiceNumber, ...queryPayment } = completedPayment;
    assert.equal(
      isVerifiedBkashPayment({ ...queryPayment, merchantInvoice: merchantInvoiceNumber }, attempt),
      true
    );
  });

  it('rejects incomplete or mismatched provider transactions', () => {
    assert.equal(
      isVerifiedBkashPayment({ ...completedPayment, transactionStatus: 'Initiated' }, attempt),
      false
    );
    assert.equal(isVerifiedBkashPayment({ ...completedPayment, amount: '250.49' }, attempt), false);
    assert.equal(
      isVerifiedBkashPayment({ ...completedPayment, merchantInvoiceNumber: 'OTHER' }, attempt),
      false
    );
    assert.equal(isVerifiedBkashPayment({ ...completedPayment, paymentId: 'OTHER' }, attempt), false);
    assert.equal(isVerifiedBkashPayment({ ...completedPayment, currency: 'USD' }, attempt), false);
    assert.equal(isVerifiedBkashPayment({ ...completedPayment, trxId: '' }, attempt), false);
  });
});
