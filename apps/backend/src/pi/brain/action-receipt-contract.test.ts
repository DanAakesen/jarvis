import { describePiActionReceiptContract } from '../../database/pi-action-receipt-contract.testkit.js';
import { memoryActionReceipts, memoryConversations } from './brain.testkit.js';

// The SQL pair runs the same cases in database/reply-notification-store.integration.test.ts.
describePiActionReceiptContract('memory stores', owner => {
  const receipts = memoryActionReceipts(owner);
  const conversations = memoryConversations({ receipts });
  return { open: () => ({ receipts, conversations: conversations.store }) };
});
