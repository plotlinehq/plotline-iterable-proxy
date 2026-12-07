// Email -> userId lookup table (DynamoDB, in the customer's own account).
// Iterable returns list members as emails for some projects; this table lets
// the proxy answer with user IDs instead. Emails are stored only as SHA-256
// hashes, and nothing in this table is ever sent to Plotline except user IDs.

import { createHash } from 'node:crypto';

import { BatchGetItemCommand, BatchWriteItemCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';

const READ_BATCH = 100; // DynamoDB BatchGetItem limit
const WRITE_BATCH = 25; // DynamoDB BatchWriteItem limit
const MAX_ATTEMPTS = 5;

export const hashEmail = (email) => createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');

const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createIdentityStore(tableName, client = new DynamoDBClient({})) {
  // Returns Map(email -> userId) for the emails found in the table.
  async function lookup(emails) {
    const found = new Map();
    for (const batch of chunk([...new Set(emails)], READ_BATCH)) {
      const byHash = new Map(batch.map((email) => [hashEmail(email), email]));
      let keys = [...byHash.keys()].map((hash) => ({ emailHash: { S: hash } }));
      for (let attempt = 0; keys.length > 0 && attempt < MAX_ATTEMPTS; attempt += 1) {
        if (attempt > 0) await pause(100 * 2 ** attempt);
        const response = await client.send(new BatchGetItemCommand({ RequestItems: { [tableName]: { Keys: keys } } }));
        for (const item of response.Responses?.[tableName] || []) {
          found.set(byHash.get(item.emailHash.S), item.userId.S);
        }
        keys = response.UnprocessedKeys?.[tableName]?.Keys || [];
      }
    }
    return found;
  }

  // pairs: [{ email, userId }]
  async function save(pairs) {
    const unique = new Map(pairs.filter((p) => p.email && p.userId).map((p) => [hashEmail(p.email), String(p.userId)]));
    for (const batch of chunk([...unique.entries()], WRITE_BATCH)) {
      let requests = batch.map(([hash, userId]) => ({
        PutRequest: { Item: { emailHash: { S: hash }, userId: { S: userId } } },
      }));
      for (let attempt = 0; requests.length > 0 && attempt < MAX_ATTEMPTS; attempt += 1) {
        if (attempt > 0) await pause(100 * 2 ** attempt);
        const response = await client.send(new BatchWriteItemCommand({ RequestItems: { [tableName]: requests } }));
        requests = response.UnprocessedItems?.[tableName] || [];
      }
      if (requests.length > 0) throw new Error('identity table write did not complete');
    }
  }

  return Object.freeze({ lookup, save });
}
